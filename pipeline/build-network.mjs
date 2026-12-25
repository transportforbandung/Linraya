#!/usr/bin/env node
// Steps 2–8 of the Linraya data pipeline: validate the imported OSM route data
// and the config, build patterns, virtual stops, stop names, ride durations,
// train timetables and walking transfers, and emit the static data files.
//
// Inputs:  data/tfb/osm/*.json (from pipeline/import-tfb.mjs), config/*.json,
//          config/train-timetable.csv, data/cache/*.json (API result caches)
// Outputs: build/data/<version>/{network,fares,shapes,search-index}.json,
//          build/data/manifest.json, build/report/{index.html,report.json}
//
// Usage: node pipeline/build-network.mjs [--date YYYY-MM-DD] [--out build]

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { haversine, GridIndex, simplify, encodePolyline, parseTime, formatTime, projectOnSegment } from '../shared/geo.mjs';
import { validateConfigDir } from './validate-config.mjs';
import { walkEnds, walkKey, expandEntrances } from '../shared/walkends.mjs';

export const SCHEMA_VERSION = 1;

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const OUT = opt('--out', 'build');
const OSM_DIR = opt('--osm', 'data/tfb/osm');
const CONFIG = opt('--config', 'config');
// Dates are Bandung dates (WIB, UTC+7).
const BUILD_DATE = opt('--date', new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date()));

const readJson = p => JSON.parse(fs.readFileSync(p, 'utf-8'));
const readJsonIf = (p, d) => fs.existsSync(p) ? readJson(p) : d;

// ---------------------------------------------------------------- report
const report = { builtAt: new Date().toISOString(), buildDate: BUILD_DATE, errors: [], warnings: [], routes: {}, stats: {} };
const routeIssue = (id, level, msg) => {
  const r = (report.routes[id] ??= { errors: [], warnings: [] });
  (level === 'error' ? r.errors : r.warnings).push(msg);
};

// ---------------------------------------------------------------- config
const schemaErrors = validateConfigDir(CONFIG);
for (const e of schemaErrors) report.errors.push(`Config: ${e}`);

const networksCfg = readJson(path.join(CONFIG, 'networks.json'));
const routing = readJson(path.join(CONFIG, 'routing.json'));
const stationsCfg = readJsonIf(path.join(CONFIG, 'stations.json'), { stations: {} });
const faresCfg = readJson(path.join(CONFIG, 'fares.json'));
const overridesCfg = readJsonIf(path.join(CONFIG, 'overrides.json'), { overrides: [] });
const aliasesCfg = readJsonIf(path.join(CONFIG, 'aliases.json'), { aliases: [] });
const siteCfg = readJsonIf(path.join(CONFIG, 'site.json'), {});
const qualityCfg = readJsonIf(path.join(CONFIG, 'quality.json'), null);
const nominatimCache = readJsonIf('data/cache/nominatim.json', {});
const orsCache = readJsonIf('data/cache/ors-walk.json', {});

/** Resolves a service value: route entry > network > modeDefaults. */
function resolve(routeId, key) {
  const r = networksCfg.routes[routeId];
  if (r && r[key] !== undefined) return r[key];
  const n = networksCfg.networks[r?.network];
  if (n && n[key] !== undefined) return n[key];
  const md = networksCfg.modeDefaults[n?.mode];
  return md ? md[key] : undefined;
}

// ---------- service quality (config/quality.json, BRT Standard style) ----------
// Each element allows a few point values (their meaning: docs/quality-standard.md).
// Services are rated with points in networks.json, merged per element:
// route > network > modeDefaults. Score = points / maximum x 100; it sets
// routing priority unless a route or network gives an explicit priority.
// Elements rated as minRideKm (leg-length) take a distance instead of points:
// the shortest ride (km) the service is preferred for. A ride at least that
// long earns the element's highest points, a shorter one its lowest; the
// router applies the difference per ride (lengthPriority).
// Scores are for processing only and never shown in the app.
const qElements = new Map(Object.entries(qualityCfg?.elements ?? {}).map(([id, e]) => [id, { allowed: new Set(e.points), max: Math.max(...e.points), min: Math.min(...e.points), minKm: e.ratedAs === 'minRideKm' }]));
const qMax = [...qElements.values()].reduce((a, e) => a + e.max, 0);
const qRatings = [...(qualityCfg?.ratings ?? [])].sort((a, b) => b.minScore - a.minScore);
const qSlope = qualityCfg ? (qualityCfg.priority.atScore100 - qualityCfg.priority.atScore0) / qMax : 0; // priority per point
function checkQuality(where, q) {
  for (const [el, v] of Object.entries(q ?? {})) {
    const e = qElements.get(el);
    if (!e) report.errors.push(`networks.json: ${where} rates unknown quality element "${el}" (not in quality.json)`);
    else if (e.minKm ? !(v >= 0) : !e.allowed.has(v)) report.errors.push(`networks.json: ${where} gives "${el}" ${v}; allowed: ${e.minKm ? 'a distance in km, 0 or more' : [...e.allowed].join(', ')}`);
  }
}
for (const [m, md] of Object.entries(networksCfg.modeDefaults)) checkQuality(`modeDefaults.${m}`, md.quality);
for (const [nid, n] of Object.entries(networksCfg.networks)) checkQuality(`network ${nid}`, n.quality);
for (const [rid, r] of Object.entries(networksCfg.routes)) checkQuality(`route ${rid}`, r.quality);
/** Merged points for a network (and optionally one of its routes). */
function qualityLevels(networkId, routeId) {
  const n = networksCfg.networks[networkId];
  return { ...networksCfg.modeDefaults[n?.mode]?.quality, ...n?.quality, ...(routeId ? networksCfg.routes[routeId]?.quality : null) };
}
/**
 * Fixed points, distance bands from a minRideKm element (as [[upToKm or null,
 * points]], null when the service is preferred at any length) and the
 * score/rating at the lowest band; null when not every element is rated.
 */
function qualityScore(points) {
  if (!qElements.size) return null;
  let fixed = 0, bands = null;
  for (const [el, e] of qElements) {
    const v = points[el];
    if (e.minKm) {
      if (!(v >= 0)) return null;
      if (v === 0) fixed += e.max;
      else if (bands) return null; // one distance element at most
      else bands = [[v - 1e-6, e.min], [null, e.max]]; // shorter than v km: lowest points
    } else if (e.allowed.has(v)) fixed += v;
    else return null;
  }
  const minBand = bands ? Math.min(...bands.map(b => b[1])) : 0;
  const score = Math.round(100 * (fixed + minBand) / qMax);
  return { points: fixed, bands, score, rating: qRatings.find(r => score >= r.minScore)?.id ?? null };
}
/** Priority from points: the straight line in quality.json. */
const qPriority = q => q && qualityCfg ? Math.round((qualityCfg.priority.atScore0 + qSlope * (q.points + (q.bands ? Math.min(...q.bands.map(b => b[1])) : 0))) * 1000) / 1000 : undefined;
const hasExplicitPriority = (networkId, routeId) => (routeId && networksCfg.routes[routeId]?.priority !== undefined) || networksCfg.networks[networkId]?.priority !== undefined;
/** Per-ride priority change by ride length, relative to the lowest band: [[upToKm or null, delta]]. */
function lengthPriority(networkId, routeId) {
  if (hasExplicitPriority(networkId, routeId)) return null;
  const q = qualityScore(qualityLevels(networkId, routeId));
  if (!q?.bands) return null;
  const lo = Math.min(...q.bands.map(b => b[1]));
  return q.bands.map(([km, pts]) => [km, Math.round(qSlope * (pts - lo) * 1000) / 1000]);
}
/** Priority: route > network explicit value, then the quality score, else neutral 1. */
function priorityFor(networkId, routeId) {
  const r = routeId ? networksCfg.routes[routeId] : null, n = networksCfg.networks[networkId];
  return r?.priority ?? n?.priority ?? qPriority(qualityScore(qualityLevels(networkId, routeId))) ?? 1;
}
for (const nid of Object.keys(networksCfg.networks)) {
  if (qElements.size && !qualityScore(qualityLevels(nid))) report.warnings.push(`Kualitas layanan jaringan ${nid} belum dinilai lengkap: prioritas netral 1,0`);
}

for (const [id, r] of Object.entries(networksCfg.routes)) {
  if (!networksCfg.networks[r.network]) report.errors.push(`networks.json: route ${id} names unknown network "${r.network}"`);
  if (r.fareProduct && !faresCfg.products[r.fareProduct]) report.errors.push(`networks.json: route ${id} uses fare product "${r.fareProduct}" missing from fares.json`);
  if (r.continuesAs && !networksCfg.routes[r.continuesAs]) report.errors.push(`networks.json: route ${id} continuesAs unknown route ${r.continuesAs}`);
}
for (const [nid, n] of Object.entries(networksCfg.networks)) {
  if (!faresCfg.products[n.fareProduct]) report.errors.push(`networks.json: network ${nid} uses fare product "${n.fareProduct}" missing from fares.json`);
  if (!networksCfg.modeDefaults[n.mode]) report.errors.push(`networks.json: network ${nid} has unknown mode "${n.mode}"`);
}
for (const [pid, pr] of Object.entries(faresCfg.products)) {
  if (pr.pricing.type !== 'trainService') continue;
  for (const st of [...(pr.pricing.services ?? []).map(s => s.ifTrainServes), ...(pr.pricing.zones ?? []).flatMap(z => z.stations)])
    if (!stationsCfg.stations[st]) report.errors.push(`fares.json: product ${pid} names station "${st}" missing from stations.json`);
}

// ---------------------------------------------------------------- OSM data
const rawByRoute = new Map();
const wayById = new Map();
const nodeById = new Map();
let osmBase = '';
for (const id of Object.keys(networksCfg.routes)) {
  const p = path.join(OSM_DIR, `${id}.json`);
  if (!fs.existsSync(p)) { routeIssue(id, 'error', 'Tidak ada data OSM (file mentah tidak diimpor)'); continue; }
  const raw = readJson(p);
  if (raw.meta?.timestamp_osm_base > osmBase) osmBase = raw.meta.timestamp_osm_base;
  rawByRoute.set(id, raw);
  for (const e of raw.elements) {
    if (e.type === 'way') wayById.set(e.id, e);
    else if (e.type === 'node') nodeById.set(e.id, e);
  }
}
// Extra relations (detours for replaceGeometry overrides), not in the TfB list.
const EXTRA_DIR = 'data/extra-osm';
if (fs.existsSync(EXTRA_DIR)) {
  for (const f of fs.readdirSync(EXTRA_DIR)) {
    const raw = readJson(path.join(EXTRA_DIR, f));
    const rel = raw.elements.find(e => e.type === 'relation');
    if (!rel) continue;
    rawByRoute.set(String(rel.id), raw);
    for (const e of raw.elements) {
      if (e.type === 'way') wayById.set(e.id, e);
      else if (e.type === 'node') nodeById.set(e.id, e);
    }
  }
}

// Node -> ways through it, and a "street key" per way to find real junctions
// (two ways of the same street joined end to end are not a junction).
const nodeWays = new Map();
const nodeCoord = new Map();
for (const w of wayById.values()) {
  if (!w.nodes) continue;
  w.nodes.forEach((n, i) => {
    let s = nodeWays.get(n);
    if (!s) nodeWays.set(n, (s = new Set()));
    s.add(w.id);
    if (!nodeCoord.has(n)) nodeCoord.set(n, w.geometry[i]);
  });
}
const streetKey = w => w.tags?.name || `#${w.id}`;
function isJunction(nodeId) {
  const ws = nodeWays.get(nodeId);
  if (!ws || ws.size < 2) return false;
  const keys = new Set();
  for (const wid of ws) {
    const w = wayById.get(wid);
    if (['rail', 'platform'].includes(w.tags?.railway)) continue;
    keys.add(streetKey(w));
  }
  return keys.size >= 2;
}

// ---------------------------------------------------------------- chaining
/** Orders member ways into one polyline. Returns null when nothing usable. */
function chainRoute(id, rel) {
  const ways = rel.members
    .filter(m => m.type === 'way' && !m.role.startsWith('platform'))
    .map(m => wayById.get(m.ref))
    .filter(w => w && w.nodes?.length >= 2);
  if (!ways.length) return null;
  const seq = [], lats = [], lons = [], segWay = [];
  const push = (w, idxs) => {
    for (const i of idxs) {
      const n = w.nodes[i];
      if (seq.length && seq[seq.length - 1] === n) continue;
      if (seq.length) segWay.push(w.id);
      seq.push(n); lats.push(w.geometry[i].lat); lons.push(w.geometry[i].lon);
    }
  };
  const range = (a, b) => { const r = []; if (a <= b) for (let i = a; i <= b; i++) r.push(i); else for (let i = a; i >= b; i--) r.push(i); return r; };
  const closed = w => w.nodes[0] === w.nodes[w.nodes.length - 1];
  const gaps = [], strays = [];

  // First way: orient towards the second.
  const w0 = ways[0], w1 = ways[1];
  let rev0 = false;
  if (w1 && !closed(w0)) {
    const e1 = [w1.nodes[0], w1.nodes[w1.nodes.length - 1]];
    if (!e1.includes(w0.nodes[w0.nodes.length - 1]) && (e1.includes(w0.nodes[0]) || (closed(w1) && w1.nodes.includes(w0.nodes[0])))) rev0 = true;
  }
  push(w0, rev0 ? range(w0.nodes.length - 1, 0) : range(0, w0.nodes.length - 1));

  for (let k = 1; k < ways.length; k++) {
    const w = ways[k], next = ways[k + 1];
    const end = seq[seq.length - 1];
    const last = w.nodes.length - 1;
    if (closed(w) && w.nodes.includes(end)) {
      // Roundabout or loop way: go round in node order from entry to the exit
      // where the next way starts.
      const entry = w.nodes.indexOf(end);
      let exit = -1;
      if (next) {
        const ends = [next.nodes[0], next.nodes[next.nodes.length - 1]];
        for (let s = 1; s < w.nodes.length; s++) {
          const i = (entry + s) % (w.nodes.length - 1);
          if (ends.includes(w.nodes[i]) || (closed(next) && next.nodes.includes(w.nodes[i]))) { exit = i; break; }
        }
      }
      const idxs = [];
      const steps = exit < 0 ? w.nodes.length - 1 : ((exit - entry + w.nodes.length - 1) % (w.nodes.length - 1));
      for (let s = 0; s <= steps; s++) idxs.push((entry + s) % (w.nodes.length - 1));
      push(w, idxs);
    } else if (w.nodes[0] === end) push(w, range(0, last));
    else if (w.nodes[last] === end) push(w, range(last, 0));
    else if (w.nodes.includes(end)) {
      // Joined in the middle of a way (not PTv2): take the part towards the next way.
      const i = w.nodes.indexOf(end);
      const toEnd = next && [next.nodes[0], next.nodes[next.nodes.length - 1]].includes(w.nodes[last]);
      push(w, toEnd ? range(i, last) : range(i, 0));
      routeIssue(id, 'warning', `Way ${w.id} disambung di tengah, bukan di ujung`);
    } else {
      const eLat = lats[lats.length - 1], eLon = lons[lons.length - 1];
      const dFirst = haversine(eLat, eLon, w.geometry[0].lat, w.geometry[0].lon);
      const dLast = haversine(eLat, eLon, w.geometry[last].lat, w.geometry[last].lon);
      const d = Math.min(dFirst, dLast);
      // A way far away that the line does not continue from is usually a split
      // piece an editor appended at the wrong place (often the end of the
      // relation). Skip it when it is the last member or the next way still
      // connects to where we are.
      const nextConnects = next && (next.nodes[0] === end || next.nodes[next.nodes.length - 1] === end || (closed(next) && next.nodes.includes(end)));
      if (d > 300 && (!next || nextConnects)) {
        strays.push({ way: w.id, m: Math.round(d), last: !next });
        continue;
      }
      gaps.push({ afterWay: ways[k - 1].id, way: w.id, m: Math.round(d) });
      push(w, dFirst <= dLast ? range(0, last) : range(last, 0));
    }
  }
  const cumM = new Float64Array(seq.length);
  for (let i = 1; i < seq.length; i++) cumM[i] = cumM[i - 1] + haversine(lats[i - 1], lons[i - 1], lats[i], lons[i]);
  return { seq, lats, lons, segWay, cumM, gaps, strays };
}

// ---------------------------------------------------------------- helpers
const noVS = routing.noVirtualStops;
function excludedWay(wid) {
  const t = wayById.get(wid)?.tags || {};
  return noVS.highway.includes(t.highway) || (noVS.bridge && t.bridge && t.bridge !== 'no') ||
    (noVS.tunnel && t.tunnel && t.tunnel !== 'no') || noVS.junction.includes(t.junction);
}
function wayKmh(wid, mode) {
  const t = wayById.get(wid)?.tags || {};
  const ms = parseFloat(t.maxspeed);
  if (Number.isFinite(ms) && ms > 0) return /mph/.test(t.maxspeed) ? ms * 1.609 : ms;
  if (mode === 'train' || t.railway) return routing.speedsKmh.rail;
  return routing.speedsKmh[t.highway] ?? routing.speedsKmh.default;
}
const shortStreet = n => n.replace(/^Jalan\s+/i, 'Jl. ').replace(/^Gang\s+/i, 'Gg. ');

// ---------------------------------------------------------------- global stops
const stops = []; // { key, lat, lon, kind (0 virtual, 1 real, 2 station), name, osm }
const stopByKey = new Map();
function stopFor(key, lat, lon, kind, nameFn, osm) {
  let i = stopByKey.get(key);
  if (i === undefined) {
    i = stops.length;
    stops.push({ key, lat, lon, kind, name: null, osm: osm ?? 0, nameFn });
    stopByKey.set(key, i);
  } else if (kind > stops[i].kind) {
    stops[i].kind = kind; stops[i].nameFn = nameFn;
  }
  return i;
}

const unnamedStops = new Map(); // OSM node -> [lat, lon], for tools/fill-nominatim.mjs
/** Name for a point on a road route: real stop name, else street + cross street. */
function roadStopName(chain, vi, realNode) {
  if (realNode?.tags?.name) return realNode.tags.name;
  const wid = chain.segWay[Math.min(vi, chain.segWay.length - 1)];
  const w = wayById.get(wid);
  let street = w?.tags?.name;
  if (!street) street = nominatimCache[chain.seq[vi]]?.name ?? null;
  if (!street) unnamedStops.set(chain.seq[vi], [chain.lats[vi], chain.lons[vi]]);
  // Nearest named cross street at a junction within 150 m along the line.
  let cross = null, bestD = 151;
  for (const dir of [-1, 1]) {
    for (let j = vi; j >= 0 && j < chain.seq.length; j += dir) {
      const d = Math.abs(chain.cumM[j] - chain.cumM[vi]);
      if (d > 150 || d >= bestD) break;
      for (const ow of nodeWays.get(chain.seq[j]) || []) {
        const nm = wayById.get(ow)?.tags?.name;
        if (nm && nm !== street && !wayById.get(ow).tags.railway) { cross = nm; bestD = d; break; }
      }
      if (cross && bestD === d) break;
    }
  }
  if (!street) return cross ? `Dekat ${shortStreet(cross)}` : 'Jalan tanpa nama';
  return cross ? `${shortStreet(street)} dekat ${shortStreet(cross)}` : shortStreet(street);
}

// ---------------------------------------------------------------- road patterns
const routesOut = [];      // route records for the app
const routeIndex = new Map();
const networkIds = Object.keys(networksCfg.networks);
const patterns = [];       // see emit for fields

function routeRecord(id, extra = {}) {
  if (routeIndex.has(id)) return routeIndex.get(id);
  const r = networksCfg.routes[id] || {};
  const rec = {
    id, name: r.name ?? extra.name ?? id, ref: r.ref ?? extra.ref ?? null,
    network: networkIds.indexOf(r.network ?? extra.network),
    // Fare product: route entry, else (train lines) the line's OSM relation entry, else its network's.
    fareProduct: r.fareProduct ?? extra.fareProduct ?? networksCfg.networks[r.network ?? extra.network]?.fareProduct ?? null,
    colours: r.colours ?? extra.colours ?? null,
    osm: /^\d+$/.test(id) ? Number(id) : null,
    group: r.routeGroup ?? null,
    quality: qualityScore(qualityLevels(r.network ?? extra.network, networksCfg.routes[id] ? id : null)),
    lengthPriority: lengthPriority(r.network ?? extra.network, networksCfg.routes[id] ? id : null)
  };
  routeIndex.set(id, routesOut.length);
  routesOut.push(rec);
  return routesOut.length - 1;
}

function buildRoadPattern(id, rel, chain) {
  const network = networksCfg.routes[id]?.network;
  const mode = networksCfg.networks[network]?.mode;
  const memberNodes = rel.members.filter(m => m.type === 'node');
  const stopRoles = memberNodes.filter(m => /^stop(_entry_only|_exit_only)?$/.test(m.role));
  const platRoles = memberNodes.filter(m => /^platform(_entry_only|_exit_only)?$/.test(m.role));

  // Real boarding points along the line, in order.
  const points = []; // { vi, node, board, alight, real }
  let from = 0;
  const useMembers = stopRoles.length ? stopRoles : platRoles;
  if (!stopRoles.length && platRoles.length) routeIssue(id, 'warning', 'Tidak ada stop_position; halte diproyeksikan dari platform');
  for (const m of useMembers) {
    const n = nodeById.get(m.ref);
    if (!n) { routeIssue(id, 'warning', `Node ${m.ref} (${m.role}) tidak ada di data`); continue; }
    let vi = stopRoles.length ? chain.seq.indexOf(m.ref, from) : -1;
    if (vi < 0 && stopRoles.length && chain.seq.indexOf(m.ref) >= 0) {
      routeIssue(id, 'warning', `Urutan halte salah: ${n.tags?.name ?? m.ref} (node ${m.ref})`);
      continue;
    }
    if (vi < 0) {
      // Not on the line (platform, or stop_position off the way): nearest vertex ahead.
      let best = -1, bestD = stopRoles.length ? 30 : 80;
      for (let j = from; j < chain.seq.length; j++) {
        const d = haversine(n.lat, n.lon, chain.lats[j], chain.lons[j]);
        if (d < bestD) { bestD = d; best = j; }
      }
      if (best < 0) { routeIssue(id, 'warning', `Halte di luar rute: ${n.tags?.name ?? m.ref} (node ${m.ref})`); continue; }
      if (stopRoles.length) routeIssue(id, 'warning', `stop_position tidak di way rute: ${n.tags?.name ?? m.ref} (node ${m.ref}), dipakai titik terdekat`);
      vi = best;
    }
    if (points.length && points[points.length - 1].vi === vi) continue;
    points.push({ vi, node: n, board: !m.role.endsWith('_exit_only'), alight: !m.role.endsWith('_entry_only'), real: true });
    from = vi;
  }

  // Virtual stops between anchors.
  const vs = resolve(id, 'virtualStops') || { enabled: false };
  if (vs.enabled) {
    const spacing = vs.spacingM || 200;
    const last = chain.seq.length - 1;
    const eligible = vi => !(vi > 0 && excludedWay(chain.segWay[vi - 1])) && !(vi < last && excludedWay(chain.segWay[vi]));
    const anchors = points.map(p => p.vi);
    if (!anchors.length || chain.cumM[anchors[0]] > spacing / 2) anchors.unshift(0);
    if (chain.cumM[last] - chain.cumM[anchors[anchors.length - 1]] > spacing / 2) anchors.push(last);
    const anchorSet = new Set(points.map(p => p.vi));
    const virt = [];
    for (const a of anchors) if (!anchorSet.has(a)) virt.push(a);
    for (let k = 0; k + 1 < anchors.length; k++) {
      const a = anchors[k], b = anchors[k + 1];
      const gap = chain.cumM[b] - chain.cumM[a];
      const n = Math.round(gap / spacing) - 1;
      if (n < 1) continue;
      const step = gap / (n + 1);
      let lo = a + 1;
      for (let s = 1; s <= n; s++) {
        const target = chain.cumM[a] + s * step;
        let best = -1, bestScore = Infinity;
        for (let j = lo; j < b; j++) {
          const off = chain.cumM[j] - target;
          if (off < -0.4 * step) continue;
          if (off > 0.4 * step) break;
          if (!eligible(j)) continue;
          const score = Math.abs(off) - (isJunction(chain.seq[j]) ? step : 0);
          if (score < bestScore) { bestScore = score; best = j; }
        }
        if (best >= 0) { virt.push(best); lo = best + 1; }
      }
    }
    for (const vi of virt) points.push({ vi, node: null, board: true, alight: true, real: false });
    points.sort((p, q) => p.vi - q.vi);
  }
  if (points.length < 2) { routeIssue(id, 'error', 'Kurang dari 2 titik naik/turun: rute tidak dipakai'); return null; }
  points[0].alight = false;
  points[points.length - 1].board = false;

  // Ride durations: per segment from maxspeed / highway class, × durationFactor, + dwell.
  const factor = resolve(id, 'durationFactor') ?? 1.3;
  const dwell = resolve(id, 'stopDwellSec') ?? 0;
  const segSec = new Float64Array(chain.seq.length);
  for (let i = 1; i < chain.seq.length; i++) {
    const kmh = wayKmh(chain.segWay[i - 1], mode);
    segSec[i] = segSec[i - 1] + (chain.cumM[i] - chain.cumM[i - 1]) / (kmh / 3.6);
  }
  let dwellSum = 0;
  const pStops = [], cumSec = [], cumM = [], flags = [], vertex = [];
  points.forEach((p, k) => {
    if (k > 0 && points[k - 1].real) dwellSum += k > 1 ? dwell : 0;
    const key = p.real ? `n${p.node.id}` : `n${chain.seq[p.vi]}`;
    const lat = p.real && !chain.seq.includes(p.node.id) ? chain.lats[p.vi] : chain.lats[p.vi];
    const lon = chain.lons[p.vi];
    const vi = p.vi, realNode = p.node;
    const si = stopFor(key, lat, lon, p.real ? 1 : 0, () => roadStopName(chain, vi, realNode), p.real ? p.node.id : chain.seq[p.vi]);
    pStops.push(si);
    cumSec.push(Math.round(segSec[p.vi] * factor + dwellSum));
    cumM.push(Math.round(chain.cumM[p.vi]));
    flags.push((p.board ? 1 : 0) | (p.alight ? 2 : 0) | (p.real ? 4 : 0));
    vertex.push(p.vi);
  });
  return { routeId: id, mode, stops: pStops, cumSec, cumM, flags, vertex, chain };
}

function serviceFor(id) {
  const first = resolve(id, 'firstDeparture') ?? '05:00';
  const last = resolve(id, 'lastDeparture') ?? '21:00';
  return {
    headwaySec: Math.round((resolve(id, 'headwayMin') ?? 15) * 60),
    firstSec: parseTime(first), lastSec: parseTime(last),
    priority: priorityFor(networksCfg.routes[id]?.network, id),
    terminalDwellSec: Math.round((resolve(id, 'terminalDwellMin') ?? 0) * 60)
  };
}

const roadPatternByRoute = new Map();
let osmChecked = 0;
for (const [id, cfg] of Object.entries(networksCfg.routes)) {
  const raw = rawByRoute.get(id);
  if (!raw) continue;
  const rel = raw.elements.find(e => e.type === 'relation' && String(e.id) === id);
  if (!rel) { routeIssue(id, 'error', 'Relasi tidak ada di file mentah'); continue; }
  osmChecked++;
  for (const t of ['name', 'route']) if (!rel.tags?.[t]) routeIssue(id, 'warning', `Tag wajib hilang: ${t}`);
  if (rel.tags?.['public_transport:version'] !== '2') routeIssue(id, 'warning', 'Bukan PTv2 (public_transport:version≠2)');
  const mode = networksCfg.networks[cfg.network]?.mode;
  const chain = chainRoute(id, rel);
  if (!chain) { routeIssue(id, 'error', 'Tidak ada way yang bisa dipakai'); continue; }
  for (const s of chain.strays) routeIssue(id, 'warning', `Way ${s.way} tidak tersambung (${s.m} m dari ujung rute${s.last ? ', anggota terakhir relasi' : ''}): diabaikan, kemungkinan potongan way yang salah tempat`);
  for (const g of chain.gaps) routeIssue(id, g.m > 1000 ? 'error' : 'warning', `Celah ${g.m} m antara way ${g.afterWay} dan ${g.way}`);
  if (mode === 'train') { roadPatternByRoute.set(id, { routeId: id, chain, trainOnly: true }); continue; }
  if (chain.gaps.some(g => g.m > 1000)) { routeIssue(id, 'error', 'Celah lebih dari 1 km: rute tidak dipakai'); continue; }
  const p = buildRoadPattern(id, rel, chain);
  if (!p) continue;
  Object.assign(p, serviceFor(id));
  p.route = routeRecord(id);
  roadPatternByRoute.set(id, p);
  patterns.push(p);
}

// Through-running: a pattern for "stay seated" from P into Q (continuesAs).
for (const [id, cfg] of Object.entries(networksCfg.routes)) {
  if (!cfg.continuesAs) continue;
  const P = roadPatternByRoute.get(id), Q = roadPatternByRoute.get(cfg.continuesAs);
  if (!P || !Q || P.trainOnly || Q.trainOnly) { report.warnings.push(`continuesAs ${id} -> ${cfg.continuesAs}: salah satu rute tidak terbangun`); continue; }
  const lastP = P.stops[P.stops.length - 1];
  const qStart = Q.stops[0] === lastP ? 1 : 0;
  const d = haversine(stops[lastP].lat, stops[lastP].lon, stops[Q.stops[0]].lat, stops[Q.stops[0]].lon);
  if (d > 300) report.warnings.push(`continuesAs ${id} -> ${cfg.continuesAs}: akhir dan awal berjarak ${Math.round(d)} m`);
  const baseSec = P.cumSec[P.cumSec.length - 1] + Q.terminalDwellSec;
  const baseM = P.cumM[P.cumM.length - 1];
  const tp = {
    ...P, through: true, continuesRoute: Q.route, continueFrom: P.stops.length,
    stops: [...P.stops, ...Q.stops.slice(qStart)],
    cumSec: [...P.cumSec, ...Q.cumSec.slice(qStart).map(s => s + baseSec)],
    cumM: [...P.cumM, ...Q.cumM.slice(qStart).map(m => m + baseM)],
    // Boarding only on the P part; alighting anywhere. P's last stop becomes a pass-through.
    flags: [...P.flags.map((f, i) => i === P.flags.length - 1 ? (f | 2) : f), ...Q.flags.slice(qStart).map(f => f & ~1)],
    vertex: [...P.vertex, ...Q.vertex.slice(qStart)], shapeOf: [P, Q], qStart
  };
  patterns.push(tp);
}

// Report likely through-running pairs that have no continuesAs.
{
  const byGroup = new Map();
  for (const p of roadPatternByRoute.values()) {
    if (p.trainOnly) continue;
    const g = networksCfg.routes[p.routeId]?.routeGroup;
    if (!g) continue;
    if (!byGroup.has(g)) byGroup.set(g, []);
    byGroup.get(g).push(p);
  }
  for (const list of byGroup.values()) for (const a of list) for (const b of list) {
    if (a === b || networksCfg.routes[a.routeId].continuesAs) continue;
    if (networksCfg.networks[networksCfg.routes[a.routeId].network]?.mode !== 'bus') continue;
    const s = stops[a.stops[a.stops.length - 1]], t = stops[b.stops[0]];
    if (haversine(s.lat, s.lon, t.lat, t.lon) < 100) {
      report.warnings.push(`Mungkin satu bus terus jalan: ${a.routeId} (${networksCfg.routes[a.routeId].name}) berakhir di awal ${b.routeId} (${networksCfg.routes[b.routeId].name}); continuesAs belum diisi`);
    }
  }
}

// ---------------------------------------------------------------- trains
const stationList = [];
const stationStop = new Map();
for (const [key, st] of Object.entries(stationsCfg.stations)) {
  if (!st.entrances?.length) { report.warnings.push(`Stasiun ${st.name}: belum ada pintu masuk, tidak dipakai`); continue; }
  if (st.osmStopNode && !nodeById.has(st.osmStopNode)) report.warnings.push(`Stasiun ${st.name}: osmStopNode ${st.osmStopNode} tidak ada di data OSM rute kereta`);
  for (const [what, list] of [['pintu', st.entrances], ['gerbang', st.gates ?? []]]) {
    const ids = list.map(e => e.id);
    if (new Set(ids).size !== ids.length) report.errors.push(`stations.json: stasiun ${key} punya id ${what} yang sama dua kali`);
  }
  // Street points + fare gates -> one router entrance per usable pair.
  const { entrances, problems } = expandEntrances(st, routing.walking);
  for (const p of problems) report.warnings.push(`Stasiun ${st.name}: ${p}`);
  if (!entrances.length) { report.warnings.push(`Stasiun ${st.name}: tidak ada pintu yang bisa dipakai, tidak dipakai`); continue; }
  if (!entrances.some(e => e.use !== 'exit')) report.warnings.push(`Stasiun ${st.name}: tidak ada pintu masuk (semua "use": "exit"), tidak bisa naik di sini`);
  if (!entrances.some(e => e.use !== 'entry')) report.warnings.push(`Stasiun ${st.name}: tidak ada pintu keluar (semua "use": "entry"), tidak bisa turun di sini`);
  // The station's stop is the platform: the OSM stop position, else the middle of
  // its entrances. Walks end at an entrance; entrance-to-platform is toPlatformMin.
  const node = st.osmStopNode && nodeById.get(st.osmStopNode);
  const sLat = node?.lat ?? st.entrances.reduce((a, e) => a + e.lat, 0) / st.entrances.length;
  const sLon = node?.lon ?? st.entrances.reduce((a, e) => a + e.lon, 0) / st.entrances.length;
  const si = stopFor(`st:${key}`, sLat, sLon, 2, () => st.name, st.osmStopNode ?? 0);
  stationStop.set(key, si);
  stationList.push({
    key, stop: si, name: st.name, minBeforeDepartureMin: st.minBeforeDepartureMin ?? 5,
    entrances
  });
}

const timetables = [];
{
  const csvPath = path.join(CONFIG, 'train-timetable.csv');
  const lines = fs.existsSync(csvPath) ? fs.readFileSync(csvPath, 'utf-8').split(/\r?\n/).filter(l => l && !l.startsWith('#')) : [];
  const header = lines.shift()?.split(',') ?? [];
  const col = n => header.indexOf(n);
  const trips = new Map();
  const missingStations = new Set();
  for (const l of lines) {
    const c = l.split(',');
    const trip = c[col('trip_id')], line = c[col('line')], st = c[col('station')];
    if (!stationsCfg.stations[st]) { report.errors.push(`train-timetable.csv: stasiun "${st}" tidak ada di stations.json`); continue; }
    if (!stationStop.has(st)) { missingStations.add(st); continue; }
    if (!trips.has(trip)) trips.set(trip, { line, rows: [] });
    trips.get(trip).rows.push({ st, arr: parseTime(c[col('arr')]), dep: parseTime(c[col('dep')]) });
  }
  if (missingStations.size) report.warnings.push(`Jadwal kereta: ${missingStations.size} stasiun tanpa pintu masuk dilewati (${[...missingStations].join(', ')})`);

  // Line -> route record (name, ref, colour from the OSM train relations in config).
  const LINE_NAMES = { 'bandung-raya': 'Commuter Line Bandung Raya', garut: 'Commuter Line Garut', siliwangi: 'Siliwangi' };
  // Network of a timetable line: the train network listing it in timetableLines,
  // else the first train network.
  const trainNets = networkIds.filter(n => networksCfg.networks[n].mode === 'train');
  const netOfLine = line => trainNets.find(n => networksCfg.networks[n].timetableLines?.includes(line)) ?? trainNets[0];
  const lineRoute = line => {
    const name = LINE_NAMES[line] ?? line, net = netOfLine(line);
    // OSM relation for ref/colour/fare: one in the line's network whose name
    // contains the line name, else (a network with one line) any in that network.
    const inNet = Object.entries(networksCfg.routes).filter(([, r]) => r.network === net);
    const osmRoute = inNet.find(([, r]) => r.name.includes(name)) ?? (trainNets.length > 1 && net !== trainNets[0] ? inNet[0] : undefined);
    return routeRecord(`train:${line}`, { name, ref: osmRoute?.[1].ref, network: net, colours: osmRoute?.[1].colours, fareProduct: osmRoute?.[1].fareProduct });
  };
  const byPattern = new Map();
  for (const [tripId, t] of trips) {
    if (t.rows.length < 2) continue;
    const key = `${t.line}|${t.rows.map(r => r.st).join(',')}`;
    if (!byPattern.has(key)) byPattern.set(key, { line: t.line, stations: t.rows.map(r => r.st), trips: [] });
    byPattern.get(key).trips.push({ id: tripId, rows: t.rows });
  }
  const trainChains = [...roadPatternByRoute.values()].filter(p => p.trainOnly);
  for (const tp of byPattern.values()) {
    tp.trips.sort((a, b) => a.rows[0].dep - b.rows[0].dep);
    const pStops = tp.stations.map(s => stationStop.get(s));
    // Shape: an OSM train relation passing all these stations in order, else straight lines.
    let chain = null, vertex = null;
    for (const c of trainChains) {
      const vis = []; let from = 0, ok = true;
      for (const si of pStops) {
        let best = -1, bestD = 600;
        for (let j = from; j < c.chain.seq.length; j++) {
          const d = haversine(stops[si].lat, stops[si].lon, c.chain.lats[j], c.chain.lons[j]);
          if (d < bestD) { bestD = d; best = j; }
        }
        if (best < 0) { ok = false; break; }
        vis.push(best); from = best;
      }
      if (ok) { chain = c.chain; vertex = vis; break; }
    }
    if (!chain) {
      chain = { lats: pStops.map(s => stops[s].lat), lons: pStops.map(s => stops[s].lon) };
      chain.cumM = [0];
      for (let i = 1; i < pStops.length; i++) chain.cumM.push(chain.cumM[i - 1] + haversine(chain.lats[i - 1], chain.lons[i - 1], chain.lats[i], chain.lons[i]));
      vertex = pStops.map((_, i) => i);
      report.warnings.push(`Kereta ${tp.line} (${tp.stations[0]} → ${tp.stations.at(-1)}): tidak ada geometri OSM yang cocok, digambar garis lurus`);
    }
    const ttIndex = timetables.length;
    timetables.push({
      trips: tp.trips.map(t => t.id),
      dep: tp.trips.flatMap(t => t.rows.map(r => r.dep)),
      arr: tp.trips.flatMap(t => t.rows.map(r => r.arr))
    });
    patterns.push({
      routeId: `train:${tp.line}`, route: lineRoute(tp.line), mode: 'train', stops: pStops,
      cumSec: tp.trips[0].rows.map(r => r.arr - tp.trips[0].rows[0].dep),
      cumM: vertex.map(v => Math.round(chain.cumM[v])),
      flags: pStops.map((_, i) => (i < pStops.length - 1 ? 1 : 0) | (i > 0 ? 2 : 0) | 4),
      vertex, chain, timetable: ttIndex,
      headwaySec: 0, firstSec: tp.trips[0].rows[0].dep, lastSec: tp.trips.at(-1).rows[0].dep,
      priority: priorityFor(netOfLine(tp.line)), terminalDwellSec: 0
    });
  }
}

// ---------------------------------------------------------------- road timetables (TMB)
// A road route with a `timetable` link runs to terminal departures only (e.g.
// config/tmb-timetable.csv); the time at a later stop is the departure plus the
// estimated ride time (cumSec), so no per-stop schedule is maintained. The rider
// should be at the stop boardMarginMin before that estimate.
{
  const csvCache = new Map();
  const readTimetableCsv = file => {
    if (csvCache.has(file)) return csvCache.get(file);
    const fp = path.join(CONFIG, file);
    let rows = null;
    if (fs.existsSync(fp)) {
      const lines = fs.readFileSync(fp, 'utf-8').split(/\r?\n/).filter(l => l && !l.startsWith('#'));
      const head = lines.shift().split(',');
      const col = n => head.indexOf(n);
      rows = lines.map(l => { const c = l.split(','); return { corridor: c[col('corridor')], from: c[col('from')], to: c[col('to')], bus: c[col('bus')], dep: parseTime(c[col('departure')]) }; });
    }
    csvCache.set(file, rows);
    return rows;
  };
  for (const p of patterns) {
    if (p.mode === 'train' || p.through || p.detourOf) continue;
    const link = networksCfg.routes[p.routeId]?.timetable;
    if (!link) continue;
    const all = readTimetableCsv(link.file);
    if (!all) { report.errors.push(`networks.json: rute ${p.routeId} memakai jadwal ${link.file} yang tidak ada`); continue; }
    const rows = all.filter(r => r.corridor === link.corridor && r.from === link.from).sort((x, y) => x.dep - y.dep);
    if (!rows.length) { report.errors.push(`networks.json: rute ${p.routeId}: tidak ada keberangkatan ${link.corridor} dari ${link.from} di ${link.file}`); continue; }
    const c0 = p.cumSec[0];
    p.timetable = timetables.length;
    timetables.push({
      trips: rows.map(r => `${link.corridor} bus ${r.bus} ${formatTime(r.dep)}`),
      dep: rows.flatMap(r => p.cumSec.map(c => r.dep + c - c0)),
      arr: rows.flatMap(r => p.cumSec.map(c => r.dep + c - c0)),
      marginSec: Math.round((resolve(p.routeId, 'boardMarginMin') ?? 0) * 60),
      origin: link.from
    });
    p.firstSec = rows[0].dep; p.lastSec = rows.at(-1).dep; p.headwaySec = 0;
    // Check: a numbered bus leaving here departs again from the other end; the
    // estimated one-way time should fit in that gap.
    const estMin = Math.round((p.cumSec.at(-1) - c0) / 60);
    let minGap = Infinity, gapBus = null;
    for (const r of rows) {
      const back = all.filter(o => o.corridor === link.corridor && o.bus === r.bus && o.from === r.to && o.dep > r.dep).sort((x, y) => x.dep - y.dep)[0];
      if (back && back.dep - r.dep < minGap) { minGap = back.dep - r.dep; gapBus = r; }
    }
    if (gapBus && estMin * 60 > minGap) report.warnings.push(`Jadwal ${link.corridor} ${link.from} → ${gapBus.to} (rute ${p.routeId}): perkiraan tempuh ${estMin} menit, tetapi bus ${gapBus.bus} (${formatTime(gapBus.dep)}) sudah berangkat lagi dari ${gapBus.to} ${Math.round(minGap / 60)} menit kemudian; perkiraan kecepatan mungkin terlalu lambat (durationFactor)`);
    report.timetabledRoads ??= [];
    report.timetabledRoads.push({ route: p.routeId, corridor: link.corridor, from: link.from, departures: rows.length, estimatedMin: estMin, minTurnaroundGapMin: Number.isFinite(minGap) ? Math.round(minGap / 60) : null });
  }
}

// ---------------------------------------------------------------- overrides
const overridesOut = [];
for (const o of overridesCfg.overrides) {
  const ids = o.routes ?? (o.route ? [o.route] : []);
  const pats = patterns.map((p, i) => ids.includes(p.routeId) ? i : -1).filter(i => i >= 0);
  if (!pats.length) { report.warnings.push(`Override ${o.id}: rute ${ids.join(', ')} tidak terbangun`); continue; }
  // days: weekdays it applies on (sun..sat), on top of the from/to dates; null = every day.
  const rec = { id: o.id, type: o.type, from: o.from ?? null, to: o.to ?? null, days: o.days ?? null, note: o.note ?? '', patterns: pats };
  if (o.type === 'shortTurn') {
    // The route runs only between two of its stops: the full route is closed and a
    // copy cut to fromStop..toStop runs instead (detour mechanism).
    const P = roadPatternByRoute.get(String(o.route));
    if (!P || P.trainOnly || P.timetable != null) { report.errors.push(`Override ${o.id}: shortTurn hanya untuk rute jalan tanpa jadwal (${o.route})`); continue; }
    // A stop is named by its OSM node (stop or platform): same node, else the pattern's real stop within 50 m.
    const posOf = (node, after) => {
      let pos = P.stops.findIndex((s, i) => i >= after && stops[s].osm === node);
      if (pos < 0) {
        const n = nodeById.get(node);
        let best = 50;
        if (n) P.stops.forEach((s, i) => {
          if (i < after || !(P.flags[i] & 4)) return;
          const d = haversine(n.lat, n.lon, stops[s].lat, stops[s].lon);
          if (d < best) { best = d; pos = i; }
        });
      }
      return pos;
    };
    const a = posOf(Number(o.fromStop), 0), b = a >= 0 ? posOf(Number(o.toStop), a + 1) : -1;
    if (a < 0 || b < 0) { report.errors.push(`Override ${o.id}: halte ${a < 0 ? o.fromStop : o.toStop} tidak ada di rute ${o.route} (atau urutannya terbalik)`); continue; }
    const sl = arr => arr.slice(a, b + 1);
    const flags = sl(P.flags).map((f, i, all) => i === 0 ? (f | 1) & ~2 : i === all.length - 1 ? (f | 2) & ~1 : f);
    const dp = {
      ...P, stops: sl(P.stops), cumSec: sl(P.cumSec).map(s => s - P.cumSec[a]), cumM: sl(P.cumM).map(m => m - P.cumM[a]),
      // Buses start at the short terminus: the route's first/last departure apply there
      // (change with a changeHours override on the same days).
      flags, vertex: sl(P.vertex), detourOf: o.id, through: false
    };
    rec.detourPatterns = [patterns.length]; // rec.patterns (all of the route, through-running too) close
    patterns.push(dp);
  }
  if (o.type === 'changeHours') { rec.firstSec = o.firstDeparture ? parseTime(o.firstDeparture) : null; rec.lastSec = o.lastDeparture ? parseTime(o.lastDeparture) : null; }
  if (o.type === 'changeHeadway') rec.headwaySec = Math.round(o.headwayMin * 60);
  if (o.type === 'replaceGeometry') {
    const raw = rawByRoute.get(String(o.withRelation));
    const rel = raw?.elements.find(e => e.type === 'relation');
    const chain = rel && chainRoute(o.withRelation, rel);
    const dp = chain && buildRoadPattern(String(o.withRelation), rel, chain);
    if (!dp) { report.errors.push(`Override ${o.id}: relasi pengalihan ${o.withRelation} tidak ada di data/extra-osm`); continue; }
    Object.assign(dp, serviceFor(String(o.route)), { routeId: String(o.route), route: patterns[pats[0]].route, detourOf: o.id });
    rec.detourPatterns = [patterns.length];
    patterns.push(dp);
  }
  overridesOut.push(rec);
}

// ---------------------------------------------------------------- names
for (const s of stops) s.name = s.nameFn ? s.nameFn() : (s.name ?? '');
report.unnamedStops = [...unnamedStops].map(([node, [lat, lon]]) => ({ node, lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6 }));

// ---------------------------------------------------------------- transfers
const stopPatterns = stops.map(() => []);
patterns.forEach((p, pi) => p.stops.forEach(s => stopPatterns[s].push(pi)));
const grid = new GridIndex(stops.map(s => s.lat), stops.map(s => s.lon), 250);
const W = routing.walking;
// Walks to and from a station run between a stop and one of the station's
// entrances (exits when leaving it, entries when going to board); the
// entrance with the shortest walk + entrance-to-platform time is kept.
const tOffset = [0], tTo = [], tWalkM = [], tFromE = [], tToE = [];
let orsUsed = 0;
const stationAt = new Map(stationList.map(st => [st.stop, st]));
const speedMs = W.speedKmh / 3.6;
// Entrances can lie away from the station's stop: widen the search by the largest spread.
let spread = 0;
for (const st of stationList) for (const e of st.entrances) spread = Math.max(spread, haversine(stops[st.stop].lat, stops[st.stop].lon, e.lat, e.lon));
const maxTol = Math.max(...Object.values(W.toleranceFactors));
for (let s = 0; s < stops.length; s++) {
  const isStation = stops[s].kind === 2;
  const maxM = (isStation ? W.station.hardM : W.transfer.hardM) * maxTol;
  const fromEnds = walkEnds(stops[s], stationAt.get(s), 'out');
  if (!fromEnds.length) { tOffset.push(tTo.length); continue; }
  const bestPerPattern = new Map();
  const radius = maxM / W.detourFactor + (isStation ? spread : 0);
  grid.within(stops[s].lat, stops[s].lon, Math.max(radius, W.station.hardM * maxTol / W.detourFactor + spread), (n, d) => {
    if (n === s) return;
    const toStation = stops[n].kind === 2;
    if (!isStation && !toStation && d > maxM / W.detourFactor) return;
    const limit = (isStation || toStation ? W.station.hardM : W.transfer.hardM) * maxTol;
    let best = null;
    for (const a of fromEnds) {
      for (const b of walkEnds(stops[n], stationAt.get(n), 'in')) {
        // Cached openrouteservice distance, used only if neither point moved more than 10 m.
        const c = orsCache[walkKey(a, b)];
        const fresh = c && haversine(c.a[0], c.a[1], a.lat, a.lon) < 10 && haversine(c.b[0], c.b[1], b.lat, b.lon) < 10;
        const walkM = fresh ? c.m : (a.e < 0 && b.e < 0 ? d : haversine(a.lat, a.lon, b.lat, b.lon)) * W.detourFactor;
        if (walkM > limit) continue;
        const sec = walkM / speedMs + a.platSec + b.platSec;
        if (!best || sec < best.sec) best = { walkM, sec, fromE: a.e, toE: b.e, fresh };
      }
    }
    if (!best) return;
    if (best.fresh) orsUsed++;
    for (const p of stopPatterns[n]) {
      const cur = bestPerPattern.get(p);
      if (!cur || best.sec < cur.sec) bestPerPattern.set(p, { n, ...best });
    }
  });
  const keep = new Map();
  for (const b of bestPerPattern.values()) keep.set(b.n, b);
  for (const b of [...keep.values()].sort((x, y) => x.sec - y.sec)) { tTo.push(b.n); tWalkM.push(Math.round(b.walkM)); tFromE.push(b.fromE); tToE.push(b.toE); }
  tOffset.push(tTo.length);
}

// ---------------------------------------------------------------- shapes
const shapes = patterns.map(p => {
  if (p.shapeOf) return null; // through patterns reuse their parts' shapes
  const c = p.chain;
  // Simplify between consecutive stops so every stop stays a vertex.
  const coords = [], stopVertex = [];
  for (let k = 0; k < p.vertex.length; k++) {
    if (k === 0) { coords.push([c.lats[p.vertex[0]], c.lons[p.vertex[0]]]); stopVertex.push(0); continue; }
    const a = p.vertex[k - 1], b = p.vertex[k];
    const part = [];
    for (let j = a; j <= b; j++) part.push([c.lats[j], c.lons[j]]);
    const simp = simplify(part, 4);
    for (let j = 1; j < simp.length; j++) coords.push(simp[j]);
    stopVertex.push(coords.length - 1);
  }
  // Tail beyond the last stop / before the first is not drawn: legs run stop to stop.
  return { line: encodePolyline(coords), stopVertex };
});
patterns.forEach((p, i) => {
  if (!p.shapeOf) return;
  const [P, Q] = p.shapeOf;
  shapes[i] = { through: [patterns.indexOf(P), patterns.indexOf(Q)], qStart: p.qStart };
});

// ---------------------------------------------------------------- search index
const search = [];
{
  const seen = new Set();
  const add = (name, lat, lon, type) => {
    const k = `${type}|${name}|${lat.toFixed(3)}|${lon.toFixed(3)}`;
    if (!name || seen.has(k)) return;
    seen.add(k); search.push([name, Math.round(lat * 1e5), Math.round(lon * 1e5), type]);
  };
  for (const s of stops) if (s.kind >= 1 && s.name) add(s.name, s.lat, s.lon, s.kind === 2 ? 'stasiun' : 'halte');
  for (const a of aliasesCfg.aliases) { add(a.name, a.lat, a.lon, 'tempat'); for (const alt of a.alt ?? []) add(alt, a.lat, a.lon, 'tempat'); }
  // Streets on the route network: one entry per 1.5 km cluster of the same name.
  const byName = new Map();
  for (const w of wayById.values()) {
    const nm = w.tags?.name;
    if (!nm || w.tags.railway || !w.geometry?.length) continue;
    const mid = w.geometry[Math.floor(w.geometry.length / 2)];
    if (!byName.has(nm)) byName.set(nm, []);
    byName.get(nm).push(mid);
  }
  for (const [nm, pts] of byName) {
    const clusters = [];
    for (const p of pts) {
      const c = clusters.find(c => haversine(c.lat, c.lon, p.lat, p.lon) < 1500);
      if (c) c.n++; else clusters.push({ lat: p.lat, lon: p.lon, n: 1 });
    }
    for (const c of clusters) add(nm, c.lat, c.lon, 'jalan');
  }
}

// ---------------------------------------------------------------- emit
const failed = report.errors.length > 0;
const roadCount = patterns.filter(p => p.mode !== 'train').length;
if (!roadCount) report.errors.push('Tidak ada pola rute yang terbangun');

const flat = (key) => patterns.flatMap(p => p[key]);
const offsets = [0];
for (const p of patterns) offsets.push(offsets[offsets.length - 1] + p.stops.length);
const names = [], nameIdx = new Map();
const nameOf = n => { if (!nameIdx.has(n)) { nameIdx.set(n, names.length); names.push(n); } return nameIdx.get(n); };

const network = {
  schemaVersion: SCHEMA_VERSION,
  builtAt: report.builtAt,
  osmBase,
  placeholders: {
    routing: !!routing.placeholder, fares: !!faresCfg.placeholder,
    service: true, quality: !!qualityCfg?.placeholder, stations: Object.values(stationsCfg.stations).some(s => s.placeholder?.length)
  },
  routing: {
    walking: routing.walking, weights: routing.weights, profiles: routing.profiles, maxVehicles: routing.maxVehicles,
    closingSoonMin: routing.closingSoonMin, maxEarlyWaitMin: routing.maxEarlyWaitMin,
    preferredNetworkPriorityFactor: routing.preferredNetworkPriorityFactor, train: routing.train, durationRange: routing.durationRange
  },
  networks: networkIds.map(id => {
    const n = networksCfg.networks[id];
    const levels = qualityLevels(id);
    return { id, name: n.name, shortName: n.shortName ?? null, mode: n.mode, fareProduct: n.fareProduct, priority: priorityFor(id), reason: n.reason ?? '', colours: n.colours ?? null, quality: qualityScore(levels) && { ...qualityScore(levels), points: levels } };
  }),
  // What the router needs to score trips; scores are for processing only, never shown in the UI.
  quality: qualityCfg && { placeholder: !!qualityCfg.placeholder, maxPoints: qMax, ratings: qualityCfg.ratings, trip: qualityCfg.trip },
  routes: routesOut,
  stops: {
    lat: stops.map(s => Math.round(s.lat * 1e6)),
    lon: stops.map(s => Math.round(s.lon * 1e6)),
    kind: stops.map(s => s.kind),
    name: stops.map(s => nameOf(s.name)),
    osm: stops.map(s => s.osm)
  },
  names,
  stations: stationList,
  patterns: {
    route: patterns.map(p => p.route),
    continuesRoute: patterns.map(p => p.continuesRoute ?? -1),
    continueFrom: patterns.map(p => p.continueFrom ?? -1),
    timetable: patterns.map(p => p.timetable ?? -1),
    headwaySec: patterns.map(p => p.headwaySec),
    firstSec: patterns.map(p => p.firstSec),
    lastSec: patterns.map(p => p.lastSec),
    priority: patterns.map(p => Math.round(p.priority * 1000)),
    terminalDwellSec: patterns.map(p => p.terminalDwellSec),
    detour: patterns.map(p => p.detourOf ? 1 : 0),
    offset: offsets,
    stops: flat('stops'),
    cumSec: flat('cumSec'),
    cumM: flat('cumM'),
    flags: flat('flags')
  },
  timetables,
  // fromEntrance / toEntrance: entrance index at a station end of the walk, else -1.
  transfers: { offset: tOffset, to: tTo, walkM: tWalkM, fromEntrance: tFromE, toEntrance: tToE },
  overrides: overridesOut
};

const fares = { schemaVersion: SCHEMA_VERSION, placeholder: !!faresCfg.placeholder, paymentMethods: faresCfg.paymentMethods, passengerClasses: faresCfg.passengerClasses, products: faresCfg.products };
const shapesOut = { schemaVersion: SCHEMA_VERSION, patterns: shapes };
const searchOut = { schemaVersion: SCHEMA_VERSION, entries: search };

const files = { network, fares, shapes: shapesOut, 'search-index': searchOut };
const texts = Object.fromEntries(Object.entries(files).map(([k, v]) => [k, JSON.stringify(v)]));
const hash = crypto.createHash('sha256');
for (const t of Object.values(texts)) hash.update(t);
const version = `${BUILD_DATE.replaceAll('-', '')}-${hash.digest('hex').slice(0, 8)}`;

report.stats = {
  routesInConfig: Object.keys(networksCfg.routes).length, routesChecked: osmChecked,
  patterns: patterns.length, roadPatterns: roadCount, trainPatterns: patterns.length - roadCount, timetabledTrips: timetables.reduce((s, t) => s + t.trips.length, 0),
  stops: stops.length, virtualStops: stops.filter(s => s.kind === 0).length, realStops: stops.filter(s => s.kind === 1).length, stations: stationList.length,
  transfers: tTo.length, transfersFromOrsCache: orsUsed, searchEntries: search.length,
  routesWithErrors: Object.values(report.routes).filter(r => r.errors.length).length,
  routesWithWarnings: Object.values(report.routes).filter(r => r.warnings.length).length
};

if (failed) {
  console.error(`Build failed with ${report.errors.length} errors:`);
  for (const e of report.errors) console.error(`- ${e}`);
}

const dataDir = path.join(OUT, 'data', version);
fs.mkdirSync(dataDir, { recursive: true });
const manifest = { schemaVersion: SCHEMA_VERSION, version, builtAt: report.builtAt, buildDate: BUILD_DATE, osmBase, site: siteCfg, files: {} };
for (const [k, t] of Object.entries(texts)) {
  fs.writeFileSync(path.join(dataDir, `${k}.json`), t);
  manifest.files[k] = { path: `data/${version}/${k}.json`, bytes: Buffer.byteLength(t), sha256: crypto.createHash('sha256').update(t).digest('hex').slice(0, 16) };
}
fs.writeFileSync(path.join(OUT, 'data', 'manifest.json'), JSON.stringify(manifest, null, 2));

// ---------------------------------------------------------------- report page
fs.mkdirSync(path.join(OUT, 'report'), { recursive: true });
fs.writeFileSync(path.join(OUT, 'report', 'report.json'), JSON.stringify(report, null, 2));
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const routeRows = Object.entries(report.routes)
  .sort((a, b) => b[1].errors.length - a[1].errors.length || b[1].warnings.length - a[1].warnings.length)
  .map(([id, r]) => {
    const c = networksCfg.routes[id];
    const link = /^\d+$/.test(id) ? `<a href="https://www.openstreetmap.org/relation/${id}">${id}</a>` : esc(id);
    return `<tr class="${r.errors.length ? 'err' : 'warn'}"><td>${link}</td><td>${esc(c?.name ?? '')}</td><td>${esc(networksCfg.networks[c?.network]?.name ?? '')}</td><td><ul>${[...r.errors.map(e => `<li class="e">${esc(e)}</li>`), ...r.warnings.map(w => `<li>${esc(w)}</li>`)].join('')}</ul></td></tr>`;
  }).join('\n');
fs.writeFileSync(path.join(OUT, 'report', 'index.html'), `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Laporan validasi data Linraya</title><style>body{font:14px/1.45 system-ui,sans-serif;margin:1.5rem;color:#222}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd;padding:.4rem;vertical-align:top;text-align:left}tr.err td:first-child{border-left:4px solid #c62828}tr.warn td:first-child{border-left:4px solid #f9a825}li.e{color:#c62828;font-weight:600}ul{margin:0;padding-left:1.1rem}.stats{display:flex;flex-wrap:wrap;gap:.5rem 1.5rem}</style></head><body>
<h1>Laporan validasi data Linraya</h1>
<p>Dibuat ${esc(report.builtAt)} · data OSM ${esc(osmBase)} · versi data ${esc(version)}${failed ? ' · <strong style="color:#c62828">BUILD GAGAL</strong>' : ''}</p>
<div class="stats">${Object.entries(report.stats).map(([k, v]) => `<span>${esc(k)}: <b>${v}</b></span>`).join('')}</div>
${report.errors.length ? `<h2>Galat</h2><ul>${report.errors.map(e => `<li class="e">${esc(e)}</li>`).join('')}</ul>` : ''}
${report.warnings.length ? `<h2>Peringatan umum</h2><ul>${report.warnings.map(e => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}
<h2>Per rute (${Object.keys(report.routes).length})</h2>
<table><tr><th>Relasi</th><th>Nama</th><th>Jaringan</th><th>Masalah</th></tr>${routeRows}</table>
<p>Data © kontributor OpenStreetMap (ODbL).</p></body></html>`);

console.log(`Data version ${version} -> ${dataDir}`);
for (const [k, v] of Object.entries(manifest.files)) console.log(`  ${k}.json  ${(v.bytes / 1024).toFixed(0)} KB`);
console.log(Object.entries(report.stats).map(([k, v]) => `${k}=${v}`).join('  '));
console.log(`Report: ${path.join(OUT, 'report', 'index.html')} (${report.errors.length} errors, ${report.warnings.length} general warnings)`);
if (failed) process.exit(1);
