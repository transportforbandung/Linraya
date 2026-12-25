#!/usr/bin/env node
// Step 1 of the Linraya data pipeline: take route data from the TfB main site
// instead of querying Overpass again.
//
// Source is either a local checkout of the TfB site repo (CI uses a sparse
// checkout) or the published site over HTTPS. Copies into data/tfb/:
//   routes.json                           (route list and metadata)
//   osm/<relationId>.json                 (raw Overpass response per route)
//   import-report.json                    (what was copied, what is missing)
//
// Only routes listed in config/networks.json are imported.
//
// Usage:
//   node pipeline/import-tfb.mjs --from-dir ../transportforbandung.github.io
//   node pipeline/import-tfb.mjs --from-url https://transportforbandung.org

import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const fromDir = opt('--from-dir');
const fromUrl = opt('--from-url')?.replace(/\/$/, '');
const configPath = opt('--config') ?? 'config/networks.json';
const outDir = opt('--out') ?? 'data/tfb';

if (!fromDir === !fromUrl) {
  console.error('Give exactly one of --from-dir <tfb-site-dir> or --from-url <https://site>');
  process.exit(1);
}

const USER_AGENT = 'Linraya-data-pipeline (+https://linraya.transportforbandung.org)';

async function read(rel) {
  if (fromDir) {
    const p = path.join(fromDir, rel);
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : null;
  }
  const res = await fetch(`${fromUrl}/${rel}`, { headers: { 'User-Agent': USER_AGENT } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${rel}: HTTP ${res.status}`);
  return res.text();
}

// A raw file is usable for routing only if it has the relation with ordered
// members, and every member way has its node IDs and geometry.
function checkRaw(text, relationId) {
  let raw;
  try { raw = JSON.parse(text); } catch { return 'not valid JSON'; }
  const els = raw.elements || [];
  const rel = els.find(e => e.type === 'relation' && String(e.id) === relationId);
  if (!rel) return 'relation missing';
  if (!Array.isArray(rel.members) || rel.members.length === 0) return 'relation has no members';
  const ways = new Map(els.filter(e => e.type === 'way').map(w => [w.id, w]));
  const memberWays = rel.members.filter(m => m.type === 'way');
  if (memberWays.length === 0) return 'relation has no member ways';
  const broken = memberWays.filter(m => {
    const w = ways.get(m.ref);
    return !w || !Array.isArray(w.nodes) || !Array.isArray(w.geometry) || w.nodes.length !== w.geometry.length;
  });
  if (broken.length) return `${broken.length} member ways missing node IDs or geometry`;
  // Stops and platforms are needed for validation and stop names. Files from the
  // old export (before Nov 2026) have none.
  const nodes = new Set(els.filter(e => e.type === 'node').map(n => n.id));
  const missingNodes = rel.members.filter(m => m.type === 'node' && !nodes.has(m.ref));
  if (missingNodes.length) return `${missingNodes.length} member nodes (stops/platforms) missing`;
  return null;
}

async function main() {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  const wanted = Object.keys(config.routes);
  // Start clean so a route that is now missing does not keep an old copy.
  fs.rmSync(path.join(outDir, 'osm'), { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, 'osm'), { recursive: true });

  const routesText = await read('route-data/routes.json');
  if (routesText === null) throw new Error('route-data/routes.json not found at source');
  fs.writeFileSync(path.join(outDir, 'routes.json'), routesText);

  // The export run's own report (written by the TfB site's update-routes.js), if present.
  let exportReport = null;
  const exportText = await read('route-data/update-report.json');
  if (exportText) { try { exportReport = JSON.parse(exportText); } catch { /* ignore */ } }
  const exportFailed = new Map((exportReport?.failed || []).map(f => [String(f.relationId), f.errors || []]));

  const tfbRoutes = JSON.parse(routesText).categories.flatMap(c =>
    c.routes.map(r => ({ id: String(r.relationId), name: r.name, category: c.name })));
  const tfbById = new Map(tfbRoutes.map(r => [r.id, r]));
  const describe = id => {
    const c = config.routes[id] || {};
    const t = tfbById.get(id) || {};
    return { id, name: c.name || t.name || '(unknown)', network: c.network || t.category || '(unknown)' };
  };

  const report = {
    source: fromDir ?? fromUrl,
    importedAt: new Date().toISOString(),
    exportRun: exportReport ? { startedAt: exportReport.startedAt, finishedAt: exportReport.finishedAt } : null,
    copied: [], stale: [], missing: [], unusable: [], notInConfig: []
  };

  for (const id of wanted) {
    const text = await read(`route-data/osm/${id}.json`);
    if (text === null) {
      const reason = exportFailed.has(id)
        ? `export failed on last run: ${exportFailed.get(id).at(-1) || 'unknown error'}`
        : (exportReport ? 'no raw file but not failed in the last export run: added to routes.json after that run, or not pulled' : 'no raw file at source');
      report.missing.push({ ...describe(id), reason });
      continue;
    }
    const problem = checkRaw(text, id);
    if (problem) { report.unusable.push({ ...describe(id), problem }); continue; }
    fs.writeFileSync(path.join(outDir, 'osm', `${id}.json`), text);
    report.copied.push(id);
    // The export keeps the previous file when a route fails; say how old it is.
    if (exportFailed.has(id)) {
      const osmBase = JSON.parse(text).meta?.timestamp_osm_base ?? 'unknown';
      report.stale.push({ ...describe(id), osmBase, reason: `export failed on last run (${exportFailed.get(id).at(-1) || 'unknown error'}); using the previous file` });
    }
  }

  // Routes in the TfB list that networks.json does not know yet.
  report.notInConfig = tfbRoutes.filter(r => !config.routes[r.id]).map(r => describe(r.id));

  fs.writeFileSync(path.join(outDir, 'import-report.json'), JSON.stringify(report, null, 2) + '\n');

  // ---------- console summary ----------
  const byNetwork = list => {
    const groups = new Map();
    for (const r of list) {
      if (!groups.has(r.network)) groups.set(r.network, []);
      groups.get(r.network).push(r);
    }
    return groups;
  };
  const printList = (title, list, detail) => {
    if (!list.length) return;
    console.log(`\n${title} (${list.length}):`);
    for (const [network, items] of byNetwork(list)) {
      console.log(`  ${network}`);
      for (const r of items) console.log(`    ${r.id}  ${r.name}${detail ? `  -- ${detail(r)}` : ''}`);
    }
  };

  console.log(`Copied ${report.copied.length}/${wanted.length} routes from ${report.source}`);
  if (exportReport) {
    console.log(`Last TfB export run: ${exportReport.startedAt} to ${exportReport.finishedAt}`);
  } else {
    console.log('No route-data/update-report.json at source: the new export has not run there yet, or it has not been pulled.');
  }
  const allMissing = report.missing.length === wanted.length;
  if (allMissing) {
    console.log(`\nAll ${wanted.length} routes are missing their raw file: run the TfB site's "Update Route Data" workflow, then pull.`);
  } else {
    printList('Missing raw OSM file', report.missing, r => r.reason);
  }
  printList('Unusable raw file', report.unusable, r => r.problem);
  printList('Previous raw file kept (export failed on last run)', report.stale, r => `OSM data from ${r.osmBase}`);
  printList('In TfB routes.json but not in networks.json (run tools/build-networks-config.mjs --merge)', report.notInConfig);
  console.log('\nFull details: ' + path.join(outDir, 'import-report.json'));

  if (report.copied.length === 0) process.exit(1);
}

main().catch(err => { console.error(err.message); process.exit(1); });