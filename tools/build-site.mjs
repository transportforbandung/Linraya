#!/usr/bin/env node
// Assembles the static site in dist/ for Cloudflare Pages (or GitHub Pages):
//   app/*            -> dist/
//   router/, shared/ -> dist/router/, dist/shared/ (ES modules, no bundler)
//   maplibre-gl      -> dist/vendor/
//   build/data, build/report -> dist/data, dist/report
// and writes _headers (cache rules) and the service worker's shell list.
//
// Usage: node tools/build-site.mjs [--out dist] [--build build]

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const OUT = opt('--out', 'dist');
const BUILD = opt('--build', 'build');

if (!fs.existsSync(path.join(BUILD, 'data', 'manifest.json'))) {
  console.error(`No ${BUILD}/data/manifest.json: run node pipeline/build-network.mjs first`);
  process.exit(1);
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const copyDir = (src, dst, filter = () => true) => {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d, filter);
    else if (filter(s)) fs.copyFileSync(s, d);
  }
};
copyDir('app', OUT);
copyDir('router', path.join(OUT, 'router'), f => /\.(mjs|js)$/.test(f));
copyDir('shared', path.join(OUT, 'shared'), f => /\.(mjs|js)$/.test(f));
fs.mkdirSync(path.join(OUT, 'vendor'), { recursive: true });
for (const f of ['maplibre-gl.js', 'maplibre-gl.css']) fs.copyFileSync(path.join('node_modules', 'maplibre-gl', 'dist', f), path.join(OUT, 'vendor', f));
fs.copyFileSync(path.join('node_modules', 'maplibre-gl', 'LICENSE.txt'), path.join(OUT, 'vendor', 'maplibre-gl.LICENSE.txt'));
// Urbanist (SIL OFL 1.1), self-hosted so the app makes no request to a font CDN.
const FONT = path.join('node_modules', '@fontsource-variable', 'urbanist');
fs.mkdirSync(path.join(OUT, 'vendor', 'fonts'), { recursive: true });
for (const f of ['urbanist-latin-wght-normal.woff2', 'urbanist-latin-ext-wght-normal.woff2']) fs.copyFileSync(path.join(FONT, 'files', f), path.join(OUT, 'vendor', 'fonts', f));
fs.copyFileSync(path.join(FONT, 'LICENSE'), path.join(OUT, 'vendor', 'fonts', 'urbanist.LICENSE.txt'));

// MapLibre is a classic script that defines the global maplibregl; load it before app.js.
const indexPath = path.join(OUT, 'index.html');
fs.writeFileSync(indexPath, fs.readFileSync(indexPath, 'utf-8').replace('<script type="module" src="app.js"></script>', '<script src="vendor/maplibre-gl.js"></script>\n  <script type="module" src="app.js"></script>'));

// Data: only the current version (older versions stay cached on phones, not on the site).
const manifest = JSON.parse(fs.readFileSync(path.join(BUILD, 'data', 'manifest.json'), 'utf-8'));
copyDir(path.join(BUILD, 'data', manifest.version), path.join(OUT, 'data', manifest.version));
fs.copyFileSync(path.join(BUILD, 'data', 'manifest.json'), path.join(OUT, 'data', 'manifest.json'));
if (fs.existsSync(path.join(BUILD, 'report'))) copyDir(path.join(BUILD, 'report'), path.join(OUT, 'report'));

// Service worker: version = hash of the shell files.
const shell = [];
const walk = dir => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) { if (!['data', 'report'].includes(e.name)) walk(p); } else if (!['sw.js', '_headers'].includes(e.name) && !e.name.endsWith('.LICENSE.txt')) shell.push(p); } };
walk(OUT);
const h = crypto.createHash('sha256');
for (const f of shell.sort()) h.update(fs.readFileSync(f));
const appVersion = h.digest('hex').slice(0, 10);
const shellUrls = ['./', ...shell.map(f => path.relative(OUT, f).split(path.sep).join('/')).filter(f => f !== 'index.html' && !f.startsWith('icons/icon-maskable'))];
const swPath = path.join(OUT, 'sw.js');
fs.writeFileSync(swPath, fs.readFileSync(swPath, 'utf-8').replace('__APP_VERSION__', appVersion).replace('__SHELL_FILES__', JSON.stringify(shellUrls)));

// Cache rules must not overlap: Cloudflare joins the values of every matching rule.
fs.writeFileSync(path.join(OUT, '_headers'), `/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: geolocation=(self), camera=(), microphone=()

/data/manifest.json
  Cache-Control: no-cache

/data/${manifest.version}/*
  Cache-Control: public, max-age=31536000, immutable

/sw.js
  Cache-Control: no-cache

/index.html
  Cache-Control: no-cache
`);

let total = 0;
const sizes = [];
const du = dir => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) du(p); else { const s = fs.statSync(p).size; total += s; sizes.push([path.relative(OUT, p), s]); } } };
du(OUT);
console.log(`Site in ${OUT}/: app ${appVersion}, data ${manifest.version}, ${sizes.length} files, ${(total / 1024 / 1024).toFixed(1)} MB uncompressed`);
