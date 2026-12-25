#!/usr/bin/env node
// Slow job: names boarding points on unnamed roads with Nominatim reverse
// geocoding and caches the result in data/cache/nominatim.json (committed).
// Each point is requested once. Policy: scheduled scripts at most 4 requests
// per minute (one every 15 s), with an identifying User-Agent.
//
// Usage: node tools/fill-nominatim.mjs [--max 200]   (reads build/report/report.json)
import fs from 'node:fs';

const args = process.argv.slice(2);
const max = Number(args[args.indexOf('--max') + 1] || 200);
const CACHE = 'data/cache/nominatim.json';
const UA = 'Linraya/1.0 (Transport for Bandung; +https://linraya.transportforbandung.org)';
const report = JSON.parse(fs.readFileSync('build/report/report.json', 'utf-8'));
const cache = fs.existsSync(CACHE) ? JSON.parse(fs.readFileSync(CACHE, 'utf-8')) : {};
const todo = (report.unnamedStops ?? []).filter(s => !(s.node in cache)).slice(0, max);
console.log(`${todo.length} points to look up (${Object.keys(cache).length} cached); about ${Math.ceil(todo.length / 4)} min`);
fs.mkdirSync('data/cache', { recursive: true });
for (const [i, s] of todo.entries()) {
  if (i) await new Promise(r => setTimeout(r, 15000));
  try {
    const u = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=17&accept-language=id&lat=${s.lat}&lon=${s.lon}`;
    const res = await fetch(u, { headers: { 'User-Agent': UA } });
    if (res.status === 429 || res.status === 403) { console.error(`Stopped: HTTP ${res.status}`); break; }
    const j = await res.json();
    const a = j.address ?? {};
    const name = a.road ?? a.pedestrian ?? a.footway ?? a.neighbourhood ?? a.hamlet ?? a.village ?? a.suburb ?? null;
    cache[s.node] = { name, lat: s.lat, lon: s.lon, at: new Date().toISOString().slice(0, 10) };
    fs.writeFileSync(CACHE, JSON.stringify(cache, null, 1) + '\n');
    console.log(`${s.node}: ${name ?? '(tanpa nama)'}`);
  } catch (e) { console.error(`${s.node}: ${e.message}`); }
}
