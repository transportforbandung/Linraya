#!/usr/bin/env node
// Builds a first draft of config/networks.json from the TfB main site's
// route-data/routes.json (the only input).
//
// Run once to bootstrap, then edit config/networks.json by hand.
// Re-running overwrites the file; use --merge to keep hand edits and only add
// routes that are new in routes.json.
//
// Usage:
//   node tools/build-networks-config.mjs <tfb-site-dir> [--out config/networks.json] [--merge]

import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const siteDir = args.find((a, i) => !a.startsWith('--') && !(outIdx >= 0 && i === outIdx + 1));
if (!siteDir) {
  console.error('Usage: node tools/build-networks-config.mjs <tfb-site-dir> [--out file] [--merge]');
  process.exit(1);
}
const outFile = outIdx >= 0 ? args[outIdx + 1] : 'config/networks.json';
const merge = args.includes('--merge');

const readJson = p => JSON.parse(fs.readFileSync(p, 'utf-8'));
const routesJson = readJson(path.join(siteDir, 'route-data', 'routes.json'));

// ---------- defaults per mode (proposed values from the spec; TfB to tune) ----------
const modeDefaults = {
  angkot: {
    virtualStops: { enabled: true, spacingM: 200 },
    headwayMin: 10,
    firstDeparture: '05:00',
    lastDeparture: '21:00',
    durationFactor: 1.4,
    terminalDwellMin: 5,
    priority: 1.0
  },
  minibus: {
    virtualStops: { enabled: true, spacingM: 250 },
    headwayMin: 20,
    firstDeparture: '05:00',
    lastDeparture: '20:00',
    durationFactor: 1.4,
    terminalDwellMin: 10,
    priority: 1.0
  },
  bus: {
    virtualStops: { enabled: false },
    headwayMin: 15,
    firstDeparture: '05:00',
    lastDeparture: '21:00',
    durationFactor: 1.25,
    stopDwellSec: 30,
    terminalDwellMin: 5,
    priority: 1.0
  },
  shuttle: {
    virtualStops: { enabled: false },
    headwayMin: 60,
    firstDeparture: '06:00',
    lastDeparture: '20:00',
    durationFactor: 1.2,
    stopDwellSec: 60,
    terminalDwellMin: 10,
    priority: 1.0
  },
  train: {
    virtualStops: { enabled: false },
    schedule: 'timetable',
    priority: 1.0
  }
};

// Category name in routes.json -> mode.
function modeForCategory(name) {
  const n = name.toLowerCase();
  if (n.includes('kereta')) return 'train';
  if (n.includes('shuttle')) return 'shuttle';
  if (n.includes('elf')) return 'minibus';
  if (n.includes('angkot')) return 'angkot';
  if (n.includes('metro jabar') || n.includes('trans metro') || n.includes('damri') || n.includes('bus')) return 'bus';
  return null;
}

const slug = s => s.toLowerCase()
  .normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/\(([^)]*)\)/g, ' $1 ')
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-|-$/g, '');

// "Koridor 1: Leuwipanjang → Soreang" -> { line: "Koridor 1", ends: ["Leuwipanjang", "Soreang"] }
function parseName(name) {
  const [prefix, rest] = name.includes(':') ? [name.slice(0, name.indexOf(':')), name.slice(name.indexOf(':') + 1)] : [null, name];
  const stops = rest.split('→').map(s => s.trim()).filter(Boolean);
  return { line: prefix?.trim() || null, ends: stops.length >= 2 ? [stops[0], stops[stops.length - 1]] : null };
}

// Route group: the two directions of one line. Uses ref when present;
// otherwise the name prefix plus the unordered pair of end points, because a
// prefix without a ref can be generic ("Elf: A → B" and "Elf: C → D" are
// different lines).
function groupKey(netId, route) {
  if (route.ref) return `${netId}:${slug(String(route.ref))}`;
  const { line, ends } = parseName(route.name);
  const endsKey = ends ? [...ends].map(slug).sort().join('--') : null;
  if (line && endsKey) return `${netId}:${slug(line)}:${endsKey}`;
  if (line) return `${netId}:${slug(line)}`;
  if (endsKey) return `${netId}:${endsKey}`;
  return `${netId}:${route.relationId}`;
}

// ---------- build ----------
// With --merge, new routes follow the hand-edited mode defaults, not the ones above.
const current = merge && fs.existsSync(outFile) ? readJson(outFile) : null;
const effectiveDefaults = current?.modeDefaults ?? modeDefaults;
const warnings = [];
const networks = {};
const routes = {};
const groupSizes = new Map();

for (const cat of routesJson.categories) {
  const netId = slug(cat.name);
  let mode = modeForCategory(cat.name);
  if (!mode) {
    warnings.push(`Category "${cat.name}": mode unknown, defaulted to angkot`);
    mode = 'angkot';
  }

  networks[netId] = { name: cat.name, mode, fareProduct: netId, reason: '' };
  if (mode === 'shuttle') {
    warnings.push(`Network "${cat.name}" runs to a fixed schedule; v1 treats it as frequency-based until it has a timetable`);
  }

  for (const r of cat.routes) {
    const id = String(r.relationId);
    if (routes[id]) {
      warnings.push(`Relation ${id} is listed in more than one category; kept "${routes[id].network}"`);
      continue;
    }
    const routeGroup = groupKey(netId, r);
    groupSizes.set(routeGroup, (groupSizes.get(routeGroup) || 0) + 1);

    const entry = {
      network: netId,
      name: r.name,
      ...(r.ref ? { ref: String(r.ref) } : {}),
      ...(r.color ? { colours: [r.color.toUpperCase()] } : {}),
      routeGroup
    };

    // "ways_with_points" = stops are mapped; "ways" = no mapped stops, so hail anywhere.
    const md = effectiveDefaults[mode] ?? modeDefaults[mode];
    const modeVirtual = md.virtualStops?.enabled ?? false;
    const routeVirtual = r.type === 'ways';
    if (mode !== 'train' && routeVirtual !== modeVirtual) {
      entry.virtualStops = routeVirtual
        ? { enabled: true, spacingM: md.virtualStops?.spacingM ?? 200 }
        : { enabled: false };
    }

    routes[id] = entry;
  }
}

for (const [g, n] of groupSizes) {
  if (n > 2) warnings.push(`Route group ${g} has ${n} relations (variants or two lines sharing a ref?); check by hand`);
}

let output = {
  schemaVersion: 1,
  generatedFrom: {
    routesJson: 'route-data/routes.json',
    note: 'Draft generated by tools/build-networks-config.mjs. Edit by hand; values resolve route > network > modeDefaults. Service data never comes from OSM tags.'
  },
  modeDefaults,
  networks,
  routes
};

if (current) {
  const added = Object.keys(routes).filter(id => !current.routes?.[id]);
  for (const id of added) current.routes[id] = routes[id];
  for (const [nid, n] of Object.entries(networks)) if (!current.networks?.[nid]) current.networks[nid] = n;
  const removed = Object.keys(current.routes || {}).filter(id => !routes[id]);
  if (removed.length) warnings.push(`In networks.json but no longer in routes.json: ${removed.join(', ')}`);
  output = current;
  console.log(`Merge: added ${added.length} routes`);
}

fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(output, null, 2) + '\n');

console.log(`Wrote ${outFile}: ${Object.keys(output.networks).length} networks, ${Object.keys(output.routes).length} routes, ${groupSizes.size} route groups`);
if (warnings.length) {
  console.log(`\n${warnings.length} warnings:`);
  for (const w of warnings) console.log(`- ${w}`);
}
