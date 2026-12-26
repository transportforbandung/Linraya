# Linraya

Free public transport navigator for Cekungan Bandung by Transport for Bandung
(TfB). Everything is static: a weekly pipeline turns OSM route data and TfB's
config into compact JSON files, and the browser does all routing in a Web
Worker. No server, no paid API, no key in the page.

Full design: `docs/SPEC.md`. Short briefing: `CLAUDE.md`.

- [Quick start](#quick-start)
- [Repo layout](#repo-layout)
- [Pipeline](#pipeline)
- [Config files](#config-files)
- [Router](#router)
- [App](#app)
- [Deploy](#deploy)
- [Slow cache jobs](#slow-cache-jobs)
- [Configuration reference: networks.json](#configuration-reference-networksjson)
- [Known data issues](#known-data-issues)

## Quick start

Needs Node.js 22.5 or newer (built-in `node:sqlite` and `node:test`) and a
clone of the TfB site repo next to this one.

```
npm ci
node pipeline/import-tfb.mjs --from-dir ../transportforbandung.github.io
npm run build          # build/data + build/report, then dist/
npm test               # unit tests (router, fares, validator, geometry)
npm run bench          # search timing on the real network
npm run serve          # http://localhost:8080/
```

Open `build/report/index.html` for the validation report (in Indonesian, for
mappers).

## Repo layout

```
config/                     hand-maintained inputs (+ schemas/ with JSON Schemas)
pipeline/import-tfb.mjs     copy TfB route data, check every raw file is complete
pipeline/import-gapeka.mjs  train timetable from the Gapeka parser's gapeka.db (manual)
pipeline/validate-config.mjs  JSON Schema check for every config file
pipeline/build-network.mjs  validate OSM data, build patterns, stops, times, transfers
shared/geo.mjs              geometry used by pipeline and browser
router/                     search (round-based), fare engine, planner, Web Worker
app/                        MapLibre PWA (index.html, app.js, sw.js, icons)
tools/build-networks-config.mjs  routes.json -> draft networks.json (--merge keeps edits)
tools/build-site.mjs        assemble dist/ for Cloudflare Pages
tools/fill-nominatim.mjs    slow job: names for stops on unnamed roads
tools/fill-ors-cache.mjs    slow job: walking transfer distances (openrouteservice)
tools/make-icons.mjs        app icons from the Linraya mark
tests/                      node:test unit tests + bench.mjs
data/tfb/import-report.json last import (committed); raw files are not
data/cache/                 API result caches (committed)
```

Code is plain JavaScript ES modules with no build step and no runtime
dependency except MapLibre GL JS and the Urbanist font (SIL OFL, self-hosted
from `@fontsource-variable/urbanist`), so the same router code runs in Node
tests and the browser. The UI follows the legacy Linraya design.

## Pipeline

1. **Import** (`pipeline/import-tfb.mjs`): copies `route-data/routes.json` and
   `route-data/osm/<id>.json` from the TfB site repo. A raw file is accepted
   only with the relation, every member way (node IDs + geometry) and every
   member stop/platform node. Routes whose export failed last run keep the
   previous file and are listed as such with their OSM date.
2. **Validate** (`pipeline/build-network.mjs`): config against JSON Schemas and
   cross-references (networks, fare products, continuesAs, stations); per
   relation: gaps between ways, stray ways (a split piece appended in the
   wrong place is skipped and reported), stops off the line or out of order,
   missing tags. A gap over 1 km drops that route; config errors fail the build.
3. **Patterns and stops**: each relation becomes one pattern. Real stops are
   OSM `stop` members (platforms projected when a route has none). Virtual
   stops are placed every `spacingM`, preferring junction nodes so routes on
   the same street share boarding points, never on motorway, bridge, tunnel or
   roundabout ways.
4. **Stop names**: OSM name for real stops; otherwise the street plus the
   nearest named cross street within 150 m (*Jl. Astana Anyar dekat Jl.
   Cibadak*); Nominatim cache for unnamed roads.
5. **Ride times**: `maxspeed` or the `highway` speed table in
   `config/routing.json`, × `durationFactor`, + `stopDwellSec` per real stop;
   `terminalDwellMin` is added as wait when boarding at the first stop.
6. **Trains**: patterns from `config/train-timetable.csv`, stations and
   entrances from `config/stations.json`, shapes from the OSM train relations.
7. **Through-running**: `continuesAs` adds a stay-seated pattern (board on
   the first part only). The report lists MJT/DAMRI direction pairs that meet
   at a terminus without `continuesAs`.
8. **Transfers**: walking links up to the hard limits, keeping the nearest stop
   of each other pattern; openrouteservice distances from the cache when both
   points are unchanged, else straight line × 1.3.
9. **Output**: `build/data/<version>/{network,fares,shapes,search-index}.json`
   (columnar arrays) and `build/data/manifest.json`.

Train timetable (by hand, after a new GAPEKA):

```
node --no-warnings pipeline/import-gapeka.mjs --db ../Tools/Gapeka-parser/gapeka.db
```

## Config files

| File | What | Status |
| --- | --- | --- |
| `networks.json` | networks, routes, service values (see reference below) | service values and priorities unconfirmed; `reason` empty |
| `routing.json` | weights, profiles, walking limits, speed table | all PLACEHOLDER (spec proposals) |
| `fares.json` | products, pricing, transfer rules, classes, methods | set by TfB Dec 2026; train fares (Commuter Line Bandung Raya, Garut, Siliwangi) set 14 Dec 2026 (pricing `trainService`, below); Shuttle and the Elf fallback still `placeholder` (shown as *Tarif belum tersedia*) |
| `stations.json` | stations, entrances (`use`: entry / exit / both; `toPlatformMin` each), platform margins | entrances being mapped by TfB (Dec 2026); the rest still at the OSM stop position; margins PLACEHOLDER |
| `train-timetable.csv` | trips from GAPEKA 2026 | real; halt times partly estimated by the Gapeka parser |
| `tmb-timetable.csv` | TMB terminal departures (Koridor 1-5, Feeder 1-2), every day | from TMB's timetable PDF, 14 Dec 2026; undated source |
| `overrides.json` | dated closures, detours, hour/headway changes, short turns; `days` for weekly rules | MJT K3 Sunday short turns (Dec 2026) |
| `aliases.json` | local names missing from OSM | empty |
| `site.json` | report form URL, Photon URL, start view, search box | form URL not set; bbox PLACEHOLDER |

Detour relations for `replaceGeometry` go in `data/extra-osm/<id>.json` (raw
Overpass JSON with `out geom`), since they are not in the TfB list.

## Router

`router/search.mjs` is a round-based search written from scratch with
RAPTOR's techniques (one round per vehicle, max 4; only improved stops
scanned; typed arrays). It minimises one generalised cost per stop and round:

```
cost = Σ ride·priority + 1.5·wait + 2·walk (+ double past the soft limit) + T·transfers + fare/V
```

`priority` comes from the service quality score (`config/quality.json`) and,
for services with a `leg-length` rating, from the length of each ride.

Road routes are boardable between first and last departure shifted by the
ride time to the stop, wait = headway/2. Trains take the first departure the
rider can make: entrance → platform (`toPlatformMin`) + `minBeforeDepartureMin`
+ 20% of road time so far. Each walk to a station uses the entry (`use`
`entry`/`both`) with the lowest walk + `toPlatformMin`, each walk away from it
the best exit (`exit`/`both`); walking transfers store which entrance
(`transfers.fromEntrance` / `toEntrance`), and changing trains inside a station
adds no entrance time. Stations with fare gates apart from the street doors list
`gates` (with coordinates); `shared/walkends.mjs` expands each entrance–gate pair
into one router entrance (see `docs/SPEC.md`, stations.json). The ORS cache keys an entrance as `st:<station>:<id>`. Waiting for a first train (before any vehicle) is
weighted `initialWait` (0.5, placeholder) instead of 1.5: the rider can leave
later, so riding another train back to catch the same one earlier is not
cheaper; the card's *Berangkat* then shows when to leave for that train. Alighting and reboarding the same relation at the
same stop is never allowed. `router/plan.mjs` runs the four profiles
(Seimbang, Paling sedikit ganti, Paling sedikit jalan, Paling murah), adds up to
three searches without the main route when fewer than 3 options exist,
prices every option with `router/fares.mjs`, drops clearly dominated options
(also one that arrives no earlier than another that lets the rider leave 10+ min
later with no more transfers, walking or fare) and labels the rest. Duration is a range: ride + walk to ride × 1.2 + walk +
full headway.

Timing on a desktop (`npm run bench`, 200 random pairs): p50 ≈ 20 ms, p95 ≈
40 ms per full plan. Not yet measured on a floor-tier phone.

## App

`app/` is a mobile-first PWA in Indonesian: GPS, map tap, draggable pins and
offline search (search-index.json; optional Photon lookup only when the user
taps it), 3–5 options with badges and flags, step-by-step instructions,
walking paths on demand (FOSSGIS OSRM → Valhalla → dashed line, 1 request/s,
cached), share links (`?dari=lat,lon&ke=lat,lon&jam=HH:MM&tgl=YYYY-MM-DD`),
settings in localStorage, about page, coverage layer, and a service worker for
offline use. *Laporkan* appears once `site.json` has `reportFormUrl`.

First load (brotli, as served by Cloudflare): data ≈ 520 KB, MapLibre ≈
225 KB, app ≈ 25 KB; map tiles extra.

## Deploy

Cloudflare Pages builds the site itself (Git integration, project `linraya`):
build command `bash tools/cf-build.sh`, output directory `dist`, environment
variable `NODE_VERSION=22`. The script fetches only TfB's route data (sparse
clone), merges new routes, imports, validates, tests and builds; every push to
main is deployed, every pull request gets a preview URL.

`.github/workflows/build-and-deploy.yml` runs the same checks on push, on pull
requests, weekly (after TfB's export) and by hand. The weekly run commits new
routes and the import report; that push makes Cloudflare rebuild. When nothing
changed in the config it calls the Pages deploy hook instead (repository
secret `CF_DEPLOY_HOOK`), so changed route geometry is still picked up.
`dist/_headers` makes data files immutable and the manifest
uncached. For GitHub Pages as a backup, publish the same `dist/`.

## Slow cache jobs

`.github/workflows/fill-caches.yml` (manual): Nominatim names for stops on
unnamed roads (4 requests/min, 200 per run by default; about 1,800 points
today) and openrouteservice walking distances (needs secret `ORS_API_KEY`;
free plan 500 matrix requests/day). Results go to `data/cache/` and are used
by the next build.

## Configuration reference: networks.json

A value is resolved in this order: **route entry → network → `modeDefaults`**.
Service data never comes from OSM tags such as `interval` or `opening_hours`.

### Top level

| Field | Meaning |
| --- | --- |
| `schemaVersion` | Format version of this file. The app refuses data with a version it does not know. |
| `generatedFrom` | Where the draft came from. Informational. |
| `modeDefaults` | Default settings per mode. |
| `networks` | One entry per network (a `routes.json` category), keyed by ID. |
| `routes` | One entry per OSM route relation, keyed by relation ID. |

### Settings usable in `modeDefaults`, a network, or a route

| Field | Type | Meaning | Generator default (the file's own `modeDefaults` win) |
| --- | --- | --- | --- |
| `virtualStops.enabled` | true/false | Generate boarding points along the line (hail anywhere). | angkot, minibus: true; bus, shuttle, train: false |
| `virtualStops.spacingM` | metres | Distance between virtual stops. | angkot 200, minibus 250 |
| `headwayMin` | minutes | Time between vehicles. Expected wait = half of this. | angkot 10, minibus 20, bus 15, shuttle 60 |
| `firstDeparture` | `HH:MM` | First departure from the first stop. | angkot, minibus, bus 05:00; shuttle 06:00 |
| `lastDeparture` | `HH:MM` | Last departure from the first stop. Later stops shift by the ride time to them. | angkot, bus 21:00; minibus, shuttle 20:00 |
| `durationFactor` | number | Multiplies free-flow ride time from OSM road speeds, for traffic and slow driving. 1.4 = 40% slower. | angkot, minibus 1.4; bus 1.25; shuttle 1.2 |
| `stopDwellSec` | seconds | Time added at each real stop. | bus 30, shuttle 60 |
| `terminalDwellMin` | minutes | Time added at the first stop (ngetem, layover). | angkot, bus 5; minibus, shuttle 10 |
| `quality` | object | Service quality points per element, e.g. `{"operation": 9}`; `leg-length` takes a distance instead: the shortest ride in km the service is preferred for (`0` = any length, `10` = rides of 10 km or more); allowed values in `config/quality.json`, meanings in `docs/quality-standard.md`. Merged per element: route > network > modeDefaults. The score sets the routing priority. | draft ratings per mode, MJT, TMB |
| `priority` | number | Network and route only, not in modeDefaults. Overrides the priority the quality score gives (ranking weight on ride time: lower = preferred; never changes the displayed duration). For exceptions the rubric does not capture; say why in `reason`. | not set |
| `schedule` | `"timetable"` | Use exact departures from `config/train-timetable.csv` instead of a headway. | train only |

Priority normally comes from the quality score, on the line from
`priority.atScore0` (1.4) to `priority.atScore100` (0.4) in
`config/quality.json`. An explicit `priority` override should stay within
that range. A service that is not fully rated falls back to 1.0, and the
build report warns about it.

### Service quality standard (`config/quality.json`)

Scored like the ITDP BRT Standard. The rater's guideline, with the matrix
of elements, levels, points and the current rating of every network, is
[docs/quality-standard.md](docs/quality-standard.md). `quality.json` is its
machine copy: each element's allowed points, the rating thresholds, the
score-to-priority line and the trip deductions. A test fails if the two
disagree.

- Services are rated with points in `networks.json` (`quality`, see above).
  A rating with points that `quality.json` does not allow stops the build.
- Score = points ÷ maximum × 100. It sets routing priority on the line from
  `priority.atScore0` to `priority.atScore100`, unless a route or network
  has an explicit `priority`.
- `leg-length` is rated in km (shortest preferred ride): each ride shorter
  than that earns the low points, so its priority depends on how far it goes
  (the search adds the change while scanning).
- Each suggested trip also gets a score (services' scores weighted by ride
  time, minus `trip` deductions). It does not reorder the options.
- Scores are for processing only: never shown in the app.

### Network fields

| Field | Meaning |
| --- | --- |
| `name` | Display name, from the `routes.json` category. |
| `mode` | `angkot`, `minibus`, `bus`, `shuttle` or `train`; picks the `modeDefaults`. |
| `shortName` | Optional short name the app shows instead of the mode name, e.g. `MJT` → "MJT K1" instead of "Bus K1". Set for MJT, TMB and DAMRI. |
| `timetableLines` | Train networks only: timetable lines (`line` column of `train-timetable.csv`) in this network, e.g. `siliwangi` in `kereta-api-lokal` (label KAI). Lines not listed go to the first train network. |
| `fareProduct` | Key of the fare product in `config/fares.json`. |
| `reason` | One line explaining the network's score or `priority`, shown on the about page. |
| `agencyId`, `agencyUrl` | Optional operator info. |
| any setting from the table above | Overrides the mode default for every route in this network. |

How the generator picks `mode` from the category name: contains "kereta" →
train; "shuttle" → shuttle; "elf" → minibus; "angkot" → angkot; "metro jabar",
"trans metro", "damri" or "bus" → bus. Change `mode` by hand if a category is
classified wrongly.

### Route fields

| Field | Meaning |
| --- | --- |
| `network` | Network ID this route belongs to. |
| `name`, `ref` | From `routes.json`. |
| `colours` | One or two hex colours for icons and map lines, e.g. `["#00A651", "#FFF200"]` for two-tone angkot. Falls back to OSM `colour`. |
| `routeGroup` | Groups the directions of one line (same ref, same name prefix, or same two end points). Used for display. |
| `reason` | Optional one-line note for a route-level override. |
| `fareProduct` | Fare product for this route only, e.g. one product per DAMRI fare level. Falls back to the network's `fareProduct`. Must exist in `config/fares.json`. |

Train lines take their fare product from `fareProduct` on their OSM train
relations here (both directions of B and C), since train patterns are built from
the timetable. A line without such an entry (Siliwangi) uses the train network's
`fareProduct`, `siliwangi`.

**Train fares (`trainService` pricing in `fares.json`).** The fare depends on
the train run boarded, not only on the passenger's stations. `prices` holds the
default run's fare; `services` replace it for runs that serve a station
(`ifTrainServes`). A ride wholly inside a `zone` pays only the zone price; a ride
passing through 2+ stations of a zone and out of it pays the run fare plus the
zone price. Current values:

| Line | Run | Fare |
|---|---|---|
| B | Padalarang – Cicalengka | Rp5.000 flat |
| B | runs serving Purwakarta | Rp7.000 flat |
| C | inside Cibatu – Garut | Rp6.000 |
| C | Garut/Cibatu – Padalarang runs | Rp7.000, +Rp6.000 when the ride passes Cibatu – Garut |
| C | runs serving Purwakarta | Rp8.000, +Rp6.000 when the ride passes Cibatu – Garut |
| Siliwangi | inside Cipatat – Cianjur / Cianjur – Sukabumi | Rp2.000 / Rp3.000 |
| Siliwangi | through Cianjur | Rp5.000 (both zones; base price 0) |

Tickets: KAI sells them in the Access by KAI app (`nontunai`); cash (`tunai`)
only for the `lansia` and `difabel` classes. The product's `ticketNote` says so
on every train fare line, in place of the generic "hanya Non-tunai" note.
| `continuesAs` | Relation ID the same vehicle continues as after its last stop (through-running at a terminus). Riding through counts as one leg, no transfer or fare. |
| `timetable` | `{ "file": "tmb-timetable.csv", "corridor": "K3", "from": "Cicaheum" }`: the route runs to these terminal departures instead of a headway. Time at a later stop = departure + estimated ride time (no per-stop schedule to maintain); the app shows the terminal time as exact and stop times as *perkiraan*. The build warns when the estimated one-way time is longer than the gap before the same numbered bus leaves the other terminal (speeds too slow for that corridor). |
| `boardMarginMin` | Network or route, with `timetable`: minutes the rider should be at the stop before the estimated passing time. TMB: 5. |
| any setting from the table above | Overrides the network and mode defaults for this route only. |

Example:

```json
"routes": {
  "14365267": {
    "network": "metro-jabar-trans",
    "name": "Koridor 1: Leuwipanjang → Soreang",
    "ref": "1",
    "colours": ["#00A64F"],
    "routeGroup": "metro-jabar-trans:1",
    "headwayMin": 10,
    "firstDeparture": "04:30",
    "lastDeparture": "18:00",
    "continuesAs": "18765871"
  }
}
```

The values in this example are placeholders, not real MJT service data.


## Known data issues

See `build/report/index.html` after a build. As of 13 Dec 2026:

- **3 routes dropped for gaps over 1 km** on Jl. Jenderal Sudirman: MJT
  Koridor 2 Alun-Alun Bandung → Kota Baru Parahyangan (18766205), TMB Koridor
  2 Cicaheum → Cibeureum (15520324) and angkot 21 Cikudapateuh → Ciroyom
  (16644335). A stretch of ways is missing from the relations; fix in OSM.
- **Stray split ways** (skipped, reported) in several angkot relations, e.g.
  way 1570155634 (Jl. Dr. Setiabudi) at the end of 4 relations.
- **Through-running not set**: the report lists MJT and DAMRI direction pairs
  that meet at a terminus; set `continuesAs` where the bus really runs through.
- **5 route groups share a ref across 2 lines** (KA line B, angkot 22, 25, 30,
  35): give separate lines different `routeGroup` values.
- **Siliwangi line** (Cipatat–Sukabumi) has no station coordinates in the TfB
  data, so it is not routed.
- **Shuttle Berjadwal** runs to a fixed schedule but is frequency-based until
  it has a timetable.
- `routes-new.json` on the main site is an experiment and is never read.
