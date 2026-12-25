#!/usr/bin/env node
// Exports the train timetable for Linraya from the Gapeka parser's database
// (separate TfB project, github.com/transportforbandung/Gapeka-parser) and
// adds any new station to config/stations.json.
//
//   config/train-timetable.csv   trip_id,line,station,arr,dep (one row per stop)
//   config/stations.json         existing entries are kept as they are
//
// Run by hand after a new GAPEKA, not in CI (gapeka.db is not in this repo).
//
// Usage:
//   node pipeline/import-gapeka.mjs --db ../Tools/Gapeka-parser/gapeka.db [--osm data/tfb/osm]

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const dbPath = opt('--db');
const osmDir = opt('--osm', 'data/tfb/osm');
const csvOut = opt('--csv', 'config/train-timetable.csv');
const stationsOut = opt('--stations', 'config/stations.json');
if (!dbPath) { console.error('Usage: node pipeline/import-gapeka.mjs --db <gapeka.db>'); process.exit(1); }

// Gapeka service name -> Linraya line id. Only these three run in Cekungan Bandung.
const LINES = {
  'Commuter Line Bandung Raya': 'bandung-raya',
  'Commuter Line Garut': 'garut',
  'Siliwangi': 'siliwangi'
};

const slug = s => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const hhmm = s => {
  const m = Math.round(s / 60);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

const db = new DatabaseSync(dbPath, { readOnly: true });
const stationNames = new Map(db.prepare('select code, name from stations').all().map(r => [r.code, r.name]));
const trains = db.prepare(`select no, service from trains where service in (${Object.keys(LINES).map(() => '?').join(',')}) order by cast(no as integer)`).all(...Object.keys(LINES));
const stopsQ = db.prepare(`select station, kind, arr_s, dep_s, estimated from schedule where train_no = ? and kind in ('stop', 'halt', 'origin_or_end') order by seq`);

// Station coordinates from the OSM train relations in the TfB data (stop positions, by name).
const osmStations = new Map();
if (fs.existsSync(osmDir)) {
  for (const f of fs.readdirSync(osmDir)) {
    const raw = JSON.parse(fs.readFileSync(path.join(osmDir, f), 'utf-8'));
    const rel = raw.elements.find(e => e.type === 'relation');
    if (rel?.tags?.route !== 'train') continue;
    const nodes = new Map(raw.elements.filter(e => e.type === 'node').map(n => [n.id, n]));
    for (const m of rel.members) {
      if (m.type !== 'node' || !m.role.startsWith('stop')) continue;
      const n = nodes.get(m.ref);
      if (n?.tags?.name && !osmStations.has(slug(n.tags.name))) osmStations.set(slug(n.tags.name), n);
    }
  }
}

const rows = ['# Source: GAPEKA 2026 via Gapeka-parser (gapeka.db, schedule view). Halt times marked estimated there are estimates.',
  `# Exported ${new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date())} by pipeline/import-gapeka.mjs. Do not edit by hand; re-export instead.`,
  'trip_id,line,station,arr,dep,estimated'];
const used = new Map();
for (const t of trains) {
  for (const s of stopsQ.all(t.no)) {
    const name = stationNames.get(s.station) ?? s.station;
    const key = slug(name);
    used.set(key, { code: s.station, name });
    const arr = s.arr_s ?? s.dep_s, dep = s.dep_s ?? s.arr_s;
    rows.push([t.no, LINES[t.service], key, hhmm(arr), hhmm(dep), s.estimated ? 1 : 0].join(','));
  }
}
fs.writeFileSync(csvOut, rows.join('\n') + '\n');

const stations = fs.existsSync(stationsOut) ? JSON.parse(fs.readFileSync(stationsOut, 'utf-8')) : {
  schemaVersion: 1,
  note: 'Train stations for Linraya. Entrances default to the OSM stop position and are PLACEHOLDERS until TfB maps the real entrances. minBeforeDepartureMin and toPlatformMin are PLACEHOLDERS.',
  stations: {}
};
let added = 0;
const noCoords = [];
for (const [key, { code, name }] of used) {
  if (stations.stations[key]) continue;
  const n = osmStations.get(key);
  if (!n) noCoords.push(`${name} (${code})`);
  stations.stations[key] = {
    name: `Stasiun ${name}`,
    gapekaCode: code,
    ...(n ? { osmStopNode: n.id } : {}),
    minBeforeDepartureMin: 5,
    entrances: n ? [{ id: 'utama', name: 'Pintu utama', lat: n.lat, lon: n.lon, toPlatformMin: 2 }] : [],
    placeholder: ['minBeforeDepartureMin', 'entrances']
  };
  added++;
}
fs.writeFileSync(stationsOut, JSON.stringify(stations, null, 2) + '\n');

console.log(`Wrote ${csvOut}: ${trains.length} trains, ${rows.length - 3} stop rows`);
console.log(`${stationsOut}: ${added} stations added, ${Object.keys(stations.stations).length} in total`);
if (noCoords.length) console.log(`No OSM coordinates (left without entrances, skipped by the build): ${noCoords.join(', ')}`);
