# Linraya — briefing for Claude Code

Linraya is Transport for Bandung's (TfB) free public transport navigator for
Cekungan Bandung. It is a from-scratch rebuild of the old Linraya (Vue + an
OpenTripPlanner server on Oracle Cloud, now abandoned). Keep the Linraya name
and brand; reuse none of the old OTP/GTFS workflow.

Full specification: `docs/SPEC.md` (exported from the Claude Docs spec, which
stays the source of truth until this repo replaces it:
https://claude.ai/artifact/VbZh56Azh6XWi1JTvVcYEE). Read it before designing
anything; this file is the short version.

## Hard constraints

- Static hosting only: Cloudflare Pages (GitHub Pages as backup). No runtime
  server, no paid API, no API key shipped to the browser.
- All routing runs in the browser, in a Web Worker. Must work on entry-level
  Android phones (Helio G81 / Unisoc T612 class, 4 GB RAM): search < 300 ms
  there, < 100 ms on Helio G99 class; first load < 2 MB compressed excluding
  map tiles.
- UI in Indonesian only (v1). Scope: whole Cekungan Bandung.
- Owner: Naufal (TfB). He decides data, config values and policy (priorities,
  fares). Ask before inventing real-world values; placeholders must be marked.

## Decisions already made (do not reopen without asking)

- **Routing:** custom round-based search with RAPTOR's techniques (rounds =
  vehicles, max 4; scan only improved points; typed arrays). Written from
  scratch; minotor (MIT) may be read for reference, copied code keeps its MIT
  notice. No code from GPL implementations (planarnetwork/raptor).
- **Road modes are schedule-free:** availability from first/last departure,
  wait = headway / 2, durations shown as ranges, never vehicle ETAs.
  Exception (Naufal, 14 Dec 2026): TMB runs to its terminal departure timetable
  (config/tmb-timetable.csv, every day). Only terminal departures are kept;
  times at later stops = departure + estimated ride time, shown as estimates
  ("perkiraan lewat ±"), rider at the stop `boardMarginMin` (5) before.
- **Trains use exact timetables** (KA Bandung Raya, Garut, Siliwangi only),
  with station entrances, `minBeforeDepartureMin`, and a road-leg buffer.
- **Scoring:** generalized cost with a per-route `priority` multiplier on ride
  time; 4 weight profiles (Seimbang, Paling sedikit ganti, Paling sedikit
  jalan, Paling murah), deduplicated, 3–5 options with badges.
- **Service quality standard** (config/quality.json, BRT Standard style,
  chosen by Naufal 13 Dec 2026): elements with described levels and points,
  score 0-100 and rating per service; the score sets routing priority and
  each suggested trip gets a score. Scores are processing only, never shown
  in the UI. Guideline matrix: docs/quality-standard.md; quality.json and
  networks.json hold numbers only (allowed points; points per service).
  Element structure agreed 14 Dec 2026, IDs in English; leg-length (rated in
  km: shortest ride the service is preferred for, e.g. elf 10) is a trial. Remaining
  points and all service ratings are drafts until Naufal sets them.
- **Fares:** separate rule engine run on finished itineraries (products,
  flat/distance/station-table pricing, `timeWindow` and `payEachBoarding`
  transfers, passenger classes, payment methods). MJT: free boardings within
  120 min of first TOB payment, all MJT routes.
- **Through-running:** OSM splits MJT lines at termini; `continuesAs` in config
  links relations so riding through the terminus is one leg, no transfer.
  Never allow alighting and reboarding the same relation at the same stop;
  other-direction and walk-to-another-stop transfers on the same route are fine.
- **Virtual stops** for hail-anywhere routes, every `spacingM` along the line,
  not on motorway/bridge/tunnel/roundabout ways. Routes drawn as `ways` on the
  TfB map (no mapped stops) get virtual stops.
- **Service data only from Linraya config**, never from OSM tags (`interval`,
  `opening_hours` are incomplete in OSM). OSM supplies geometry, stops, member
  order, names, colour. Resolution: route entry > network > `modeDefaults`.
- **No Overpass from Linraya.** Route data comes from the TfB main site repo
  (`transportforbandung/transportforbandung.github.io`, `route-data/osm/` raw
  files + `route-data/routes.json`). `routes-new.json` there is an experiment:
  never a pipeline input.
- **Ride durations** computed locally from OSM `maxspeed` / `highway` speed
  table × `durationFactor`. **Walking transfers**: openrouteservice matrix at
  build time, cached in the repo. **Walking paths shown on the map**: FOSSGIS
  OSRM foot profile on demand, then FOSSGIS Valhalla, then a dashed line.
- **Map:** MapLibre + OpenFreeMap (not MapTiler, not tile.openstreetmap.org).
- **Stop names:** OSM way name + nearest cross street; Nominatim only for
  unnamed ways, cached, max 4 requests/min in scheduled jobs.
- **No trip logging in v1** (future, after TfB becomes a legal entity and a
  legal review). v1 sends nothing about searches to TfB.

## Repo layout (current)

```
CLAUDE.md, README.md, docs/SPEC.md
config/            networks, routing, fares, quality, stations, overrides, aliases, site (.json),
                   train-timetable.csv, schemas/*.schema.json
pipeline/          import-tfb, import-gapeka (manual), validate-config, build-network
shared/geo.mjs     geometry shared by pipeline and browser
router/            network loader, search (round-based), fares, plan, worker.js
app/               MapLibre PWA: index.html, app.js, placesearch.js, walkpath.js, sw.js
tools/             build-networks-config, build-site, serve, make-icons,
                   fill-nominatim, fill-ors-cache (slow cache jobs)
tests/             node:test unit tests, bench.mjs
.github/workflows/ build-and-deploy.yml (weekly/push/PR), fill-caches.yml (manual)
```

Language: plain JavaScript ES modules, no build step, no runtime dependency
except MapLibre GL JS and the self-hosted Urbanist font (chosen Dec 2026 over
TypeScript so router code runs unchanged in Node tests and the browser; the
spec's "One TypeScript repo" and the cloud doc's "Python pipeline" paragraphs
are superseded). Node >= 22.5. No UI framework: vanilla JS, Preact + htm
(no build) is the upgrade path if the UI grows a lot.

UI design follows the legacy Linraya (Vue, ../Linraya-legacy): white header
with the "Linraya by TfB" logo, left sidebar (search form, "Pilihan Rute"
accordion with legs), map on the right; sidebar above the map at <= 1024px.
Colours #0985AB (actions, origin pin), #00A64F (TfB button, destination pin),
#3B82F6 (open route). Logos and pins in app/icons/ are the legacy files.

## State on 13 Dec 2026

- Full chain works locally: import 283/283 routes (13 on 29 Nov data after
  export failures), build 275 road + 10 train patterns, ~14k stops, 68k
  walking transfers, 50 GAPEKA trains; app tested in headless Chrome.
  Desktop plan time p50 ~20 ms, p95 ~40 ms; not yet measured on a phone.
- 3 routes dropped for real OSM gaps on Jl. Jenderal Sudirman (see README).
- Placeholders still in use: all fares (0), routing weights/speeds/walking
  limits, station entrances and margins, service values in networks.json
  (headway/hours in modeDefaults were edited by hand; unconfirmed whether
  those are TfB's values), quality ratings (priority now comes only from the
  quality score), report form URL, site bbox.
- Repo: github.com/transportforbandung/Linraya (LICENSE AGPL-3.0, Dec 2026;
  package.json still says UNLICENSED). Hosting: Cloudflare Pages Git
  integration, build command `bash tools/cf-build.sh`; the GitHub workflow
  only checks and, weekly, commits new routes or calls the deploy hook.
- Not done: Cloudflare Pages project + CF_DEPLOY_HOOK secret, first
  Nominatim/ORS cache runs, continuesAs links, real-phone test, Geofabrik
  extract (cross streets and search index currently come only from route ways).

## Next steps

1. Naufal: confirm or replace placeholder values (fares, service values,
   priorities + reasons, routing weights, station entrances); set continuesAs.
2. Cloudflare Pages project `linraya` connected to the GitHub repo, deploy
   hook secret CF_DEPLOY_HOOK, ORS_API_KEY for the cache job.
3. Test on a floor-tier phone (Helio G81 / Unisoc T612): search time, first load.
4. Geofabrik Java extract (osmium crop) for cross-street names, a fuller
   search index and the coverage map. No Overpass.
5. Test trip set (30–50 OD pairs locals agree on) checked on every build.

Open questions are listed at the end of `docs/SPEC.md`.

## Working conventions

- Prefer small, testable scripts; test against real data from the TfB repo.
- Mark every placeholder value as a placeholder.
- Keep data licences: outputs derived from OSM are ODbL; attribute OSM,
  OpenFreeMap, OSRM/FOSSGIS.
- Commit messages and code comments in English; user-facing text in Indonesian.
