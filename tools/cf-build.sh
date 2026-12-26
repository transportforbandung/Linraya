#!/usr/bin/env bash
# Cloudflare Pages build (Git integration). Build command: bash tools/cf-build.sh
# Output directory: dist. Environment variable NODE_VERSION=22.
# Cloudflare installs npm dependencies before running this.
#
# Fetches only the route data from the TfB site repo (not the whole site:
# route-data alone is ~240 MB with zips and SHP), then imports, checks and
# builds like .github/workflows/build-and-deploy.yml.
set -euo pipefail
cd "$(dirname "$0")/.."

rm -rf tfb
git clone --quiet --depth 1 --filter=blob:none --sparse \
  https://github.com/transportforbandung/transportforbandung.github.io tfb
git -C tfb sparse-checkout set --no-cone \
  /route-data/routes.json /route-data/update-report.json /route-data/osm/

# New TfB routes are added for this build only; the weekly GitHub Action commits them.
node tools/build-networks-config.mjs tfb --merge
node pipeline/import-tfb.mjs --from-dir tfb
npm run validate
npm test
npm run build:data
npm run build:site
