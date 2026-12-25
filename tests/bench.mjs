#!/usr/bin/env node
// Search timing on the real network (build/ must exist): random OD pairs between
// stops, full plan (4 profiles + diversity runs). Desktop numbers; a floor-tier
// phone (Helio G81 / Unisoc T612) is roughly 6-10x slower.
import fs from 'node:fs';
import { loadNetwork } from '../router/network.mjs';
import { Planner } from '../router/plan.mjs';

const m = JSON.parse(fs.readFileSync('build/data/manifest.json', 'utf-8'));
let t = performance.now();
const net = loadNetwork(JSON.parse(fs.readFileSync(`build/${m.files.network.path}`, 'utf-8')));
console.log(`load ${(performance.now() - t).toFixed(0)} ms, ${net.S} stops, ${net.P} patterns`);
const pl = new Planner(net, JSON.parse(fs.readFileSync(`build/${m.files.fares.path}`, 'utf-8')));
let seed = 42;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
const N = Number(process.argv[2] ?? 200);
const times = [];
let found = 0;
for (let i = 0; i < N; i++) {
  const a = Math.floor(rnd() * net.S), b = Math.floor(rnd() * net.S);
  t = performance.now();
  const r = pl.plan({ from: { lat: net.lat[a] + 0.002, lon: net.lon[a] }, to: { lat: net.lat[b], lon: net.lon[b] + 0.002 }, timeSec: 7 * 3600 + Math.floor(rnd() * 12 * 3600), date: '2026-12-15', prefs: {} });
  times.push(performance.now() - t);
  if (r.options.length) found++;
}
times.sort((x, y) => x - y);
const q = f => times[Math.floor(f * (times.length - 1))].toFixed(1);
console.log(`${N} plans: p50 ${q(0.5)} ms, p95 ${q(0.95)} ms, max ${q(1)} ms; ${found} with options`);
