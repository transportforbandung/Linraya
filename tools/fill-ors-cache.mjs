#!/usr/bin/env node
// Slow job: walking distances for transfers from the openrouteservice
// foot-walking Matrix API, cached in data/cache/ors-walk.json (committed) by
// end-point pair (OSM node of a stop, or station entrance st:<station>:<id>)
// plus coordinates. The build uses a cached distance only while
// both points stay within 10 m; everything else is straight line × 1.3.
//
// Free plan: 500 matrix requests/day, 40/min, sources × destinations <= 3500.
// The key comes from the ORS_API_KEY environment variable (a GitHub Actions
// secret); it is never written anywhere or shipped to the browser.
//
// Usage: ORS_API_KEY=... node tools/fill-ors-cache.mjs [--max 450]
import fs from 'node:fs';
import { walkEnds, walkKey } from '../shared/walkends.mjs';

const args = process.argv.slice(2);
const maxReq = Number(args[args.indexOf('--max') + 1] || 450);
const KEY = process.env.ORS_API_KEY;
if (!KEY) { console.error('Set ORS_API_KEY'); process.exit(1); }
const CACHE = 'data/cache/ors-walk.json';
const m = JSON.parse(fs.readFileSync('build/data/manifest.json', 'utf-8'));
const net = JSON.parse(fs.readFileSync(`build/${m.files.network.path}`, 'utf-8'));
const cache = fs.existsSync(CACHE) ? JSON.parse(fs.readFileSync(CACHE, 'utf-8')) : {};
const near = (p, q) => Math.abs(p[0] - q[0]) < 1e-4 && Math.abs(p[1] - q[1]) < 1e-4;

// Walk end points (a road stop, or each usable entrance of a station; same keys
// as the build), registered by key.
const stationAt = new Map(net.stations.map(st => [st.stop, st]));
const ends = new Map();
const endsOf = (s, dir) => walkEnds({ lat: net.stops.lat[s] / 1e6, lon: net.stops.lon[s] / 1e6, osm: net.stops.osm[s] }, stationAt.get(s), dir)
  .map(e => (ends.set(e.key, e), e));
const ll = k => [ends.get(k).lat, ends.get(k).lon];
const key = (a, b) => walkKey({ key: a }, { key: b });

// Missing pairs grouped by source end point. At a station every usable entrance
// is fetched, so the build can pick the best one with real distances.
const bySource = new Map();
const { offset, to } = net.transfers;
for (let s = 0; s + 1 < offset.length; s++) {
  for (let j = offset[s]; j < offset[s + 1]; j++) {
    for (const a of endsOf(s, 'out')) for (const b of endsOf(to[j], 'in')) {
      const c = cache[walkKey(a, b)];
      if (c && near(c.a, [a.lat, a.lon]) && near(c.b, [b.lat, b.lon])) continue;
      if (!bySource.has(a.key)) bySource.set(a.key, new Set());
      bySource.get(a.key).add(b.key);
    }
  }
}
const sources = [...bySource.keys()].sort((a, b) => ends.get(a).lat - ends.get(b).lat || ends.get(a).lon - ends.get(b).lon);
console.log(`${[...bySource.values()].reduce((x, s) => x + s.size, 0)} pairs missing from ${sources.length} points`);

// Pack neighbouring sources into requests with |S| × |D| <= 3500.
const batches = [];
let cur = { src: [], dst: new Set() };
for (const s of sources) {
  const dst = new Set([...cur.dst, ...bySource.get(s)]);
  if (cur.src.length && ((cur.src.length + 1) * dst.size > 3500 || cur.src.length >= 50)) { batches.push(cur); cur = { src: [], dst: new Set() }; }
  cur.src.push(s);
  for (const d of bySource.get(s)) cur.dst.add(d);
}
if (cur.src.length) batches.push(cur);
console.log(`${batches.length} requests needed; doing up to ${maxReq} now`);

fs.mkdirSync('data/cache', { recursive: true });
for (const [i, b] of batches.slice(0, maxReq).entries()) {
  if (i) await new Promise(r => setTimeout(r, 1600)); // 40/min
  const dst = [...b.dst];
  const locs = [...b.src, ...dst].map(s => { const [lat, lon] = ll(s); return [lon, lat]; });
  const res = await fetch('https://api.openrouteservice.org/v2/matrix/foot-walking', {
    method: 'POST',
    headers: { Authorization: KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ locations: locs, sources: b.src.map((_, k) => k), destinations: dst.map((_, k) => b.src.length + k), metrics: ['distance'] })
  });
  if (res.status === 429) { console.error('Quota reached; stopping. Run again tomorrow.'); break; }
  if (!res.ok) { console.error(`HTTP ${res.status}: ${await res.text()}`); break; }
  const j = await res.json();
  b.src.forEach((s, si) => {
    for (const n of bySource.get(s)) {
      const v = j.distances[si][dst.indexOf(n)];
      if (v != null) cache[key(s, n)] = { m: Math.round(v), a: ll(s), b: ll(n) };
    }
  });
  fs.writeFileSync(CACHE, JSON.stringify(cache) + '\n');
  console.log(`request ${i + 1}/${Math.min(maxReq, batches.length)} ok`);
}
