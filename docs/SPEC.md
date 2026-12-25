# Bandung Transit Navigator — Technical Specification

Exported from the Claude Docs spec on Nov 26, 2026. The doc is the source of truth until this file replaces it.

## Goals and constraints

A free, backend-less public transport navigator for Cekungan Bandung: all routing runs in the user's browser on static files built from OSM PTv2 data. It carries the Linraya name and brand but is rebuilt from scratch; the old Linraya OTP backend and GTFS workflow are not reused.

**Hard constraints**

- Static hosting only (Cloudflare Pages, GitHub Pages as backup). No runtime server, no paid API at runtime.
- Routing computed client-side and reliable on mid-range Android phones.
- Scope v1: whole Cekungan Bandung area; UI in Indonesian only.
- OSM is the single source for route geometry and stops; anything OSM cannot hold lives in project config files.

**Functional requirements**

1. Virtual stops generated at a set spacing for selected (hail-anywhere) routes, which will be most routes.
2. Schedule-free routing for road modes: options ranked by scores (frequency, manual priority, transfers, walking, fare). Results show estimated trip duration, never vehicle arrival times at a stop. Exception (14 Dec 2026): Trans Metro Bandung uses its terminal departure timetable (`config/tmb-timetable.csv`); times at later stops are departure + estimated ride time, shown as estimates, and the rider is told to be at the stop 5 minutes before (`boardMarginMin`).
3. Exception: trains (KA Bandung Raya, Garut, Siliwangi) use exact timetables.
4. Fare calculation with network-specific rules that do not fit GTFS fares (time-window free transfers, pay-per-boarding, distance-based, passenger classes, payment methods).

## Architecture

```
BUILD (GitHub Actions, weekly + on demand)
  Inputs (TfB route-data/osm + routes.json, config JSON + CSV)
    -> Validate (gaps, order, refs; fails on errors)
    -> Build network (patterns, virtual stops, stop names)
    -> Travel times (rides: OSM speeds; walks: ORS matrix, cached)
        | publish new version
        v
CLOUDFLARE PAGES (static, versioned)
  network.json · fares.json · shapes.json · search-index.json · manifest.json
        | download once, then cache
        v
BROWSER (PWA on the user's phone)
  Service Worker (cache, offline) -> Web Worker (round-based search + fare engine) <-> UI (MapLibre, search, results)
```

Everything expensive (validation, virtual stops, travel times) happens once per build; the phone only downloads compact files and runs the search and fare engine locally.

## Data inputs

Five inputs feed the build: OSM data plus four hand-maintained files. All config is JSON, each with a JSON Schema so CI rejects typos and editors autocomplete fields.

| File | Content | Maintained by |
| --- | --- | --- |
| OSM PTv2 relations (Overpass JSON) | Route geometry, member order, stops, platforms, route tags, route masters, street names | OSM contributors |
| `config/networks.json` | Network groups with default parameters and colours; per-route overrides keyed by relation ID | TfB |
| `config/stations.json` | Train station entrances, entrance-to-platform time, minimum arrival time before departure | TfB |
| `config/train-timetable.csv` | Train trips, one row per trip per station | Gapeka parser (separate project) |
| `config/fares.json` | Fare products, pricing, transfer rules, passenger classes, payment methods | TfB |
| `config/overrides.json` | Dated temporary changes: detours, closed routes, suspended service | TfB |
| `config/aliases.json` | Local place names missing from OSM | TfB |

### networks.json

Each network group sets defaults for every route it matches; a route entry overrides only the fields it names. A value is resolved in this order: route entry, then network, then mode default. Service data (headway, hours, priority, fares) comes only from Linraya's own config; OSM tags such as `interval` and `opening_hours` are ignored because they are incomplete in OSM. OSM supplies geometry, stops, member order, names and colour.

```json
{
  "networks": {
    "angkot-bandung": {
      "name": "Angkot Kota Bandung",
      "match": { "network": "Angkot Kota Bandung" },
      "mode": "angkot",
      "virtualStops": { "enabled": true, "spacingM": 200 },
      "headwayMin": 10,
      "hours": "05:00-21:00",
      "durationFactor": 1.4,
      "terminalDwellMin": 5,
      "priority": 1.0,
      "fareProduct": "angkot-bandung"
    },
    "mjt": {
      "name": "Metro Jabar Trans",
      "match": { "network": "Metro Jabar Trans" },
      "mode": "bus",
      "virtualStops": { "enabled": false },
      "headwayMin": 15,
      "durationFactor": 1.25,
      "stopDwellSec": 30,
      "priority": 0.85,
      "fareProduct": "mjt"
    }
  },
  "routes": {
    "1234567": { "headwayMin": 20, "priority": 1.1 }
  }
}
```

In the implemented file, defaults sit in `modeDefaults` (angkot, minibus, bus, shuttle, train), each network maps one routes.json category, and each route names its network explicitly instead of matching by tag. Service hours are `firstDeparture` and `lastDeparture` at the first stop; availability at a later stop shifts by the ride time to it. The draft is generated by `tools/build-networks-config.mjs` and then edited by hand.

Virtual stops are per route only: no route is known to be hail-anywhere on some sections and fixed-stop on others. Real stops on a hail-anywhere route are kept and virtual ones fill the gaps.

### stations.json

OSM places train stops at the platform end, so entrances come from this file instead. Users walk to an entrance, never to the stop position.

```json
{
  "stations": {
    "kiaracondong": {
      "name": "Stasiun Kiaracondong",
      "osmStopArea": 1234567,
      "minBeforeDepartureMin": 10,
      "entrances": [
        { "id": "selatan", "name": "Pintu Selatan", "lat": -6.9255, "lon": 107.6461, "toPlatformMin": 3 },
        { "id": "keluar-utara", "name": "Pintu Keluar Utara", "use": "exit", "lat": -6.9249, "lon": 107.6463, "toPlatformMin": 2 }
      ]
    }
  }
}
```

The coordinates above are placeholders. A station can have several entrances; `use` is `entry` (boarding only), `exit` (leaving only) or `both` (default). `toPlatformMin` is the time between that entrance and the platform, gates and stairs included (no indoor routing). Walks to a station end at the entry with the lowest walk + `toPlatformMin`, walks away from it start at the best exit; changing trains inside a station adds no entrance time.

Where the street points (doors open to the public) are not the fare gates, list the gates separately: `gates: [{ id, name, use, lat, lon, toPlatformMin }]` (gate to platform, paid area), and give each entrance `gates: [{ id, min? }]` instead of `toPlatformMin`. The build makes one router entrance per entrance–gate pair usable in a direction both allow; its time = walk to the gate (`min`, else distance × detourFactor at walking speed) + the gate's `toPlatformMin`. The card names both ("Masuk lewat Pintu Selatan, lalu Gerbang 2"); the map draws the walk from the street point to the gate. Entrances without `gates` work as before. The station's own stop (the platform) is the OSM stop position (`osmStopNode`), else the middle of its entrances. `osmStopArea` links the station to its OSM stop area so the build can check every station in the timetable exists in OSM.

### train-timetable.csv

Columns: `trip_id, line, station, arr, dep`. `station` is a key from stations.json; times are HH:MM and may pass 24:00 for overnight trips. One calendar for all days, since schedules do not differ by day type.

### overrides.json

Temporary changes with a start and end date, applied at build time and again in the browser by date, so an expired override stops applying even before the next build.

```json
{
  "overrides": [
    { "id": "tutup-asia-afrika-2026-12", "type": "closeRoute", "routes": ["1234567"], "from": "2026-12-01", "to": "2026-12-07", "note": "Penutupan Jl. Asia Afrika" },
    { "id": "pengalihan-mjt-k1", "type": "replaceGeometry", "route": "2345678", "withRelation": "3456789", "from": "2026-11-20", "to": null }
  ]
}
```

Types for v1: `closeRoute`, `replaceGeometry` (use a detour relation mapped in OSM, as on the pengalihan site), `changeHours`, `changeHeadway`, `shortTurn` (the route runs only from `fromStop` to `toStop`, OSM node IDs of a stop or platform; a copy of the route cut to that stretch replaces it). Any override can take `days` (`sun`…`sat`) to apply only on those weekdays, with `from`/`to` null for a standing weekly rule, e.g. MJT Koridor 3 on Sundays:

```json
{ "id": "mjt-k3-minggu-baleendah-bec", "type": "shortTurn", "route": "18766208", "days": ["sun"], "from": null, "to": null,
  "fromStop": "12626499677", "toStop": "5825243776", "note": "Hari Minggu Koridor 3 hanya melayani Matahari Land – BEC." }
```

Active overrides are shown on affected results as *Ada perubahan layanan* with their `note`.

### aliases.json

Local place names that OSM may lack (*BIP*, *Gasibu*, *Simpang Dago*), each mapped to a coordinate and merged into the search index:

```json
{ "aliases": [ { "name": "BIP", "alt": ["Bandung Indah Plaza"], "lat": -6.9087, "lon": 107.6105 } ] }
```

Coordinates above are placeholders.

### Route colours

Many angkot have two-tone liveries, but OSM `colour` holds one value. networks.json accepts `"colours": ["#00a651", "#fff200"]` per network or route; icons and map lines use both. Without it, the OSM `colour` tag is used.

## Build pipeline

All heavy work runs once per build in GitHub Actions. Ride durations are computed locally from OSM road tags; only walking transfers use an external API (openrouteservice), and only at build time. The browser never calls a routing API.

1. **Import from TfB.** No Overpass query of its own: the pipeline copies route-data/routes.json and the raw per-route Overpass files (route-data/osm/\<relationId>.json) from the TfB main site repo with a sparse checkout. The main site's weekly export saves these raw files, with member order, roles, relation tags and node IDs, using one Overpass request per route.
2. **Validate.** Check each relation for gaps between ways, wrong way order, stops off the route, stops in the wrong order, and missing required tags. Check that config references exist: relation IDs in networks.json, station keys in the timetable, `osmStopArea` IDs. Serious errors fail the build; everything is written to a validation report page.
3. **Build patterns.** Each directed route relation becomes one pattern: an ordered polyline plus its boarding points.
4. **Generate virtual stops** for routes with `virtualStops.enabled`: one point every `spacingM` metres along the line, snapped to the nearest OSM node, keeping real stops and filling the gaps. No virtual stops on ways tagged `highway=motorway`, `bridge=yes`, `tunnel=yes` or `junction=roundabout`. Each point stores its cumulative distance along the pattern.
5. **Compute ride durations locally.** Each way of the route gets a speed from `maxspeed` when tagged, otherwise from a speed table per `highway` class in config. Durations are summed between consecutive boarding points, multiplied by the network's `durationFactor`, plus `stopDwellSec` per real stop and `terminalDwellMin` at the first stop. No API is needed: the route path is already known from OSM, and free routing APIs only add free-flow road speeds without Bandung traffic.
6. **Compute walking transfers with openrouteservice.** The foot-walking Matrix API gives walking times between boarding points on different patterns within the transfer radius, and between station entrances and nearby boarding points. Pairs not yet computed fall back to straight line × 1.3.
7. **Attach service data.** Resolve headway, hours, priority and fare product per pattern (route entry, then network, then mode default; never from OSM tags). Compile the train timetable against station keys.
8. **Emit outputs** and a `manifest.json` with a version hash per file.

### Stop names

Every boarding point gets a readable name at build time, so instructions say *turun di Jl. Dipatiukur dekat Simpang Dago*, not a point number.

1. **Real stops** keep their OSM `name`.
2. **Virtual stops** take the `name` of the OSM way they sit on (already in the Overpass data, no API call), plus the nearest named cross street at the closest junction when one is within 150 m: *Jl. Setiabudi dekat Jl. Sukajadi*.
3. **Only when the way has no name,** the build asks Nominatim reverse geocoding. Results are cached in the data repo permanently, so each point is requested once.

Nominatim's policy allows at most 1 request per second, and scripts run on a regular schedule are limited to 4 requests per minute, so the first fill of unnamed points runs as a separate slow job, not inside the weekly build. Requests carry a User-Agent identifying the TfB app.

**API use and caching:** matrix requests are batched (up to 50 × 50 locations each) and results are cached in the data repo, keyed by point pair and coordinates. The first full run may take several days within the daily quota; weekly builds after that request only new or moved points. The API key is a GitHub Actions secret and is never shipped to the browser.

### Routing API options and limits (free tiers)

| Option | Free limits | Notes |
| --- | --- | --- |
| [openrouteservice Standard](https://openrouteservice.org/plans/) (recommended) | Matrix 500 requests/day, 40/min; Directions 2,000/day, 40/min; max 3,500 locations per matrix request (e.g. 50 × 50) | Free key; the daily window resets 24 h after the first request; repeated overuse gets the key temporarily blocked; OSM attribution required |
| [openrouteservice Collaborative](https://openrouteservice.org/plans/) | Directions 10,000/day, 60/min | For non-profit, academic, humanitarian or government use; needs an application, and TfB is not yet a legal entity |
| [FOSSGIS Valhalla / OSRM](https://www.fossgis.de/arbeitsgruppen/osm-server/nutzungsbedingungen/) | Max 1 request per second | One volunteer-run server per service, no availability guarantee; ask before bulk batch jobs |
| [GraphHopper Free](https://docs.graphhopper.com/openapi/section/plans-and-rate-limits) | 500 credits/day; max 5 locations per routing request | Non-commercial only, limited profiles; too small for transfer matrices |

Matrix limits from [openrouteservice restrictions](https://openrouteservice.org/restrictions/). Limits checked 25 Nov 2026.

**Outputs** (static, versioned, brotli-compressed by Cloudflare):

| File | Content | Loaded |
| --- | --- | --- |
| `network.json` | Patterns, boarding points, ride durations, transfers, service data, station entrances, compiled timetable | On start, in the worker |
| `fares.json` | Compiled fare rules | On start, in the worker |
| `shapes.json` | Simplified route geometry for drawing | Lazily |
| `search-index.json` | Place, street, station and landmark names | Lazily |
| `manifest.json` | Current version and file hashes | Every start |
| `report/index.html` | Validation report for mappers | Never by the app |

`network.json` uses columnar arrays (parallel integer arrays, not arrays of objects) so the worker can turn them straight into typed arrays. Switch to a binary format only if parsing measures slow on low-end phones.

Every data file carries a `schemaVersion`. The app knows which schema versions it can read; when the data is newer than the app understands (an old cached app meeting new data), it reloads itself to fetch the new app instead of failing silently or showing wrong results.

Builds run weekly on a schedule plus a manual trigger.

## Routing

A custom round-based search (RAPTOR's structure, written from scratch, minotor used as a reference only) runs in a Web Worker. Each round adds one vehicle, up to 4 vehicles (3 transfers). Target: under 100 ms per search on a mid-range Android.

### Road modes: frequency-based

A boarding point reached at estimated time *t* can board a route only if *t* is inside the route's hours. Wait = headway ÷ 2; arrival downstream = *t* + wait + precomputed ride duration. If the route closes within 30 minutes of *t*, the option is kept and flagged *hampir tutup*.

### Through-running at termini

Some MJT routes run through a terminus without passengers having to alight, but OSM maps them as separate relations split at each terminus (e.g. A→B and B→A). Without extra information the router would see two different buses and suggest *turun di B, naik lagi di B*, with a wait and a transfer penalty that do not exist.

- **Through-running with `continuesAs`.** A route entry names the relation the same vehicle continues as after its last stop. The router treats the continuation as staying seated: no transfer, no wait, no extra fare and no transfer penalty, only the terminus layover (`terminalDwellMin`). The result shows one leg, e.g. *Naik K1 di A, tetap di bus melewati terminal B, turun di C*. This is the same idea as a stay-seated transfer (`block_id`) in GTFS.
- **No running in circles.** A continuation chain may not pass the rider's boarding stop again, so A→B→A links cannot produce endless loops.
- **Validation help.** The build report lists relation pairs in the same `route_master` where one ends at the stop where the other starts and no `continuesAs` is set, so missing links are easy to spot. Linking is always explicit in config, never guessed.
- **No reboarding the same pattern at the same stop.** Alighting and boarding the same relation again at the same boarding point is never allowed. Everything else stays allowed: the same route in the other direction, the same direction after walking to a different stop, and a different variant of the same route at the same stop.

```json
"routes": {
  "2345678": { "continuesAs": "2345679" },
  "2345679": { "continuesAs": "2345678" }
}
```

### Trains: exact timetable

The user walks to a station entrance, then takes `toPlatformMin` to the platform. They must be on the platform `minBeforeDepartureMin` before departure, plus a buffer for road-leg uncertainty: 20% of the estimated road time so far. The first scheduled departure that meets this is taken; its arrival time is exact, and later legs start from it. The next departure is shown as a fallback, and a tight connection is flagged *koneksi ketat*.

### Scoring

Each search minimizes one generalized cost per boarding point per round:

```latex
\text{cost} = \sum(\text{ride} \cdot p_r) + 1.5\,\text{wait} + 2\,\text{walk} + T\cdot n_{\text{transfers}} + \frac{\text{fare}}{V}
```

Here *p\_r* is the route's priority, *T* the transfer penalty in minutes and *V* the value of time in rupiah per minute. Times are in minutes. Fare in the search is a per-leg estimate; exact fares come from the fare engine afterwards and options are re-ranked.

Priority is one combined number set by TfB per network, overridable per route. Guideline range:

| Priority | Meaning |
| --- | --- |
| 0.7–0.85 | Strongly preferred: dedicated lane, high reliability |
| 0.85–1.0 | Preferred |
| 1.0 | Neutral (default) |
| 1.0–1.15 | Less preferred: irregular service, frequent ngetem |
| 1.15–1.3 | Use only when nothing better exists |

The value and a one-line reason for each network are public in networks.json and shown on the app's about page.

### Result set

The same search runs with four weight profiles, then duplicates (same sequence of routes) are removed and each option is labelled with what it is best at:

| Profile | Changed weight |
| --- | --- |
| Seimbang | Defaults |
| Paling sedikit ganti | High *T* |
| Paling sedikit jalan | Walk × 4 |
| Paling murah | Low *V* (fare dominates) |

The user sees 3 to 5 options with transfers, walking distance, fare and duration side by side.

### User preferences

Settings change the weights, not the data: avoid a mode or network (excluded from the search), prefer a network (its priority × 0.8), walking tolerance, passenger class and payment method (for fares).

### Duration shown

Road legs are estimates, so duration is shown as a range: low = ride + walk with no wait; high = ride × 1.2 + walk + full headway wait. Train legs add their exact times to both ends. Example: *±45–60 mnt*.

## Fare engine

Fares are computed by a rule engine that runs on finished itineraries, not inside the search. It walks the legs in order, keeping state for open transfer windows, and returns a total plus a per-leg breakdown.

**Concepts**

- **Product:** one fare system, e.g. MJT, Angkot Kota Bandung, KA Bandung Raya. Every network maps to one product via `fareProduct`.
- **Pricing:** `flat`, `distance` (base + per km on on-board distance, with minimum, maximum and rounding), `distanceBands` (base price for the first band, a fixed addition per later band, then a price per started km; used for angkot: Rp3.000 to 1.5 km, Rp4.000 to 2 km, +Rp1.000 per started km) `stationTable` (origin-destination table) or `trainService` (fare by the train run boarded plus zones; used for Commuter Line Bandung Raya and Garut, see README).
- **Prices** vary by passenger class and payment method, both defined per product. The user picks their class and method in settings; a product without the chosen class falls back to its default class.
- **Transfer rule:** `payEachBoarding` (pay on every vehicle) or `timeWindow` (pay once, then free boardings within a window).
- **Estimate flag:** products marked `estimate` show a range, e.g. Rp5.000–8.000.

**MJT rule as specified:** the window opens at first payment on the TOB machine, i.e. at boarding of the first MJT leg. Any MJT route boarded within 120 minutes of that is free.

```json
{
  "products": {
    "mjt": {
      "name": "Metro Jabar Trans",
      "pricing": { "type": "flat" },
      "prices": {
        "umum":    { "nontunai": 0, "tunai": 0 },
        "pelajar": { "nontunai": 0 }
      },
      "defaultClass": "umum",
      "transfer": { "type": "timeWindow", "windowMin": 120, "opensAt": "firstPayment", "freeIf": "boardWithinWindow", "products": ["mjt"] }
    },
    "angkot-bandung": {
      "name": "Angkot Kota Bandung",
      "estimate": true,
      "pricing": { "type": "distance", "baseKm": 3, "perKm": 0, "min": 0, "max": 0, "roundTo": 1000 },
      "prices": { "umum": { "tunai": 0 } },
      "transfer": { "type": "payEachBoarding" }
    }
  }
}
```

All rupiah values above are zeros as placeholders; TfB fills in real fares.

**In the search,** each leg uses a cheap estimate: the product's default-class price for that leg alone, ignoring windows. After the search, the engine prices each candidate exactly and the result set is re-ranked, so an MJT trip with free transfers is not undervalued.

New rule types are added as new `transfer` or `pricing` types in code, each with a test, rather than as ever more fields on existing ones.

## Walking

The 500–600 m figure becomes a soft limit: walking cost rises steeply past it, with a hard cut further out. One flat cutoff would hide a good option that needs 650 m of walking.

| Walk type | Soft limit | Hard limit | Distance source |
| --- | --- | --- | --- |
| Origin to first boarding, last alighting to destination | 600 m | 1,000 m | Straight line × 1.3, computed in the browser |
| Transfer between road routes | 300 m | 500 m | openrouteservice foot-walking matrix, at build time (cached) |
| To or from a train station entrance | 800 m | 1,500 m | openrouteservice matrix for transfers; straight line × 1.3 for origin and destination |

- Beyond the soft limit, each extra metre costs double in the score.
- Walking speed: 4.5 km/h (proposed; Bandung sidewalks and heat make the usual 5 km/h optimistic).
- User setting *Jarak jalan kaki*: Sedikit (limits × 0.7), Normal, Banyak (limits × 1.5).
- Opposite-side stops are not merged; crossing the road counts as a transfer walk between the two boarding points.

### Walking paths on the map

Transit legs are drawn from the OSM route geometry, cut between the boarding and alighting points. Walking legs use the public FOSSGIS OSRM server with the foot profile (`routing.openstreetmap.de/routed-foot`), called from the browser.

- **On demand:** a walking path is requested only when the user opens an option, never for the whole result list.
- **Cached:** responses are stored in the Service Worker cache, keyed by rounded start and end coordinates.
- **Fallback chain:** OSRM foot, then FOSSGIS Valhalla pedestrian (`valhalla1.openstreetmap.de`), then a dashed straight line with distance and time. A request that fails or takes over 3 s moves to the next step.
- **Limits:** at most 1 request per second; no scraping or heavy use; one volunteer-run server, no availability guarantee; routing data refreshed about every two days.
- **Attribution:** OSRM, FOSSGIS and OSM credit plus a “fix the map” link to openstreetmap.org/fixthemap on the about page.
- **Exit plan:** if traffic grows, switch to a walking graph built from OSM footways and loaded as tiles in the browser (no external service). The UI does not change.

## Frontend

A mobile-first PWA in Indonesian: pick origin and destination, get 3 to 5 labelled options, tap one to see it on the map with step-by-step instructions.

- **Map:** MapLibre GL with OpenFreeMap vector tiles: free, no API key, no limits on map views or requests, no cookies, provided as-is without warranty. Fallback: a self-hosted Cekungan Bandung PMTiles extract on Cloudflare if OpenFreeMap changes terms or goes down. Not MapTiler (TfB's quota already runs out at month end) and not tile.openstreetmap.org (heavy app use is forbidden).
- **Origin and destination:** GPS, map tap, or offline search (MiniSearch over `search-index.json`), with optional online Photon when local results are weak; never a request per keystroke.
- **Result card:** route names with OSM `colour`, transfers, walking metres, fare (range when estimated), duration range, badges (*Paling sedikit ganti*, *Paling murah*, ...) and flags (*hampir tutup*, *koneksi ketat*, *Ada perubahan layanan*).
- **Walk-only and no-route cases:** a walk under 1.5 km is offered as *Jalan kaki saja*; when no transit option exists, the app says why (outside service hours, too far from any route).
- **Leg instructions:** e.g. *Naik angkot Kalapa–Ledeng (hijau) di Jl. Setiabudi, turun setelah ±4,2 km di dekat ...*; train legs give the exact departure, the entrance to use and the next departure.
- **Share links:** origin, destination and time are encoded in the URL, so a result can be shared on WhatsApp or Instagram and opens the same search.
- **Report a problem:** each result has *Laporkan*, which sends the query and the chosen option to a Google Apps Script form for TfB to review.
- **Settings:** passenger class, payment method, walking tolerance, avoided and preferred networks. Stored in localStorage, wrapped in try/catch.
- **PWA:** the Service Worker caches the app shell and the current data version; `manifest.json` triggers a background update when data changes. Works offline once loaded.
- **Load order:** app shell, then map, then network and fares in the worker (*memuat data rute…*), then shapes and search index lazily.
- **About page:** data sources with links to the OSM relations, OSM and tile attribution, licenses, the priority value and reason for each network, privacy statement.

* **Manual pin:** besides GPS, map tap and search, the user can drag a pin to set origin or destination precisely.
* **Data date:** results show *Data rute diperbarui …* with the build date from `manifest.json`.
* **Coverage page:** a map of where route data exists, so a missing route is understood as outside coverage rather than a broken app.

## Hosting, repo and licensing

One repo. As built: plain JavaScript ES modules with no build step, so the router code runs unchanged in Node (tests, benchmark) and in the browser Web Worker; the only runtime dependency is MapLibre GL JS. Node ≥ 22.5 for the pipeline. `network.json` (schemaVersion 1) is the contract between pipeline and router.

```
/pipeline   import, validate, build outputs
/shared     geometry utilities (pipeline + browser)
/router     round-based search + fare engine + planner (Web Worker)
/app        MapLibre UI, PWA
/tools      config draft, site assembly, slow cache jobs
/config     networks, routing, fares, stations, overrides, aliases, site, train-timetable.csv, JSON Schemas
```

- **Hosting:** app and data on Cloudflare Pages; data at versioned URLs (e.g. `/data/<version>/network.json`) with long cache headers; GitHub Pages as backup.
- **CI:** GitHub Actions runs the pipeline weekly and on demand, publishes data and the validation report.
- **Licensing:** app code under a license of TfB's choice (MIT suggested). Credit minotor and the RAPTOR paper (Delling et al., 2012) in the README; any code copied from minotor keeps its MIT notice. No code copied from GPL implementations.
- **Data licence:** `network.json` and the other outputs are derived from OSM, so they are published under the ODbL with “© OpenStreetMap contributors”. The map shows OSM and tile attribution. The train timetable notes its source and last-checked date.

**Config changes go through pull requests.** CI validates every config file against its JSON Schema and runs the build; Cloudflare Pages gives each pull request its own preview site to test fares, priorities and overrides before merging.

## Privacy (v1)

v1 logs no trips. Route searches run entirely on the phone and nothing about them is sent to TfB.

- **Third parties, listed in the privacy statement:** FOSSGIS (walking-path coordinates for OSRM and Valhalla, only when the user opens an option), OpenFreeMap (map tile requests reveal the area viewed), Photon (search text, only when local search falls back online).
- **Analytics:** cookie-free Cloudflare Web Analytics, page views only.
- **Reports:** *Laporkan* sends the query and chosen option only when the user taps it.

## Trip logging (future development)

Not in v1. Planned once TfB's legal standing is settled and the legal review below is done. Trip data for transport study is collected only after the user taps *Setuju*, and coordinates are rounded to zones on the phone before anything is sent.

**What a logged trip contains**

| Field | Value | Example |
| --- | --- | --- |
| Origin zone | 1 km grid cell ID | `C0412R0318` |
| Destination zone | 1 km grid cell ID | `C0455R0290` |
| Time | Day type + hour bucket, plus ISO week | Weekday, 07:00–08:00, 2026-W48 |
| Chosen option | Networks, modes, number of transfers | MJT + angkot, 1 transfer |
| App version | Data and app version | 2026.11.25 |

Not sent or stored: exact coordinates, exact timestamp, IP address, device or user identifiers.

**Zones.** A fixed grid of roughly 1 km × 1 km squares, defined by formula from one corner of the Cekungan Bandung area, so the phone computes a cell ID from coordinates in one step and IDs never change between versions. Points outside the area are logged as `LUAR`. Exact definition still open: true 1 km in UTM 48S metres, or a 30 arc-second grid (about 0.92 km at Bandung) that lines up with global population grids.

**Main protection: no linking.** Each record is one trip with no device or user ID, so no one, TfB included, can join a person's trips into a trace. Studies of mobility data show that linked traces stay identifiable even at coarse resolution, so this matters more than cell size.

**Consent.** A short notice under the *Cari rute* button with two buttons, *Setuju* and *Jangan catat*, shown until the user picks one and hidden after. Searching works either way, and nothing is logged until *Setuju* is tapped. The choice, the date and the notice version are stored on the phone, the notice version is sent with every record as proof, and the choice can be changed in *Pengaturan* and from the privacy page. The text avoids the word “anonim”, because rounded trip data still counts as personal data under UU PDP. Needs a legal check before launch.

> Bantu riset angkutan umum: izinkan kami mencatat perkiraan asal–tujuan pencarianmu (±1 km), tanpa identitasmu. Selengkapnya
>
> **\[Setuju\]** \[Jangan catat\]

*Selengkapnya* opens the full privacy statement. After either button the notice disappears; the choice can still be changed in *Pengaturan*.

The choice is saved in `localStorage` as `{ choice, noticeVersion, date }`, so the line shows once per browser. It shows again only when: the notice version changes; the user clears site data or uses incognito; the link opens in another browser or an in-app browser (WhatsApp, Instagram), which has its own storage; or storage is unavailable, in which case nothing is logged until the user chooses. No cookie is used.

**Storage.** A Cloudflare Worker or Google Apps Script endpoint writes to a store TfB controls; the app sends with `navigator.sendBeacon` so logging never slows a search. Raw records are kept for a fixed period (proposed 12 months), then only aggregates remain.

**Data access.** Raw records are never published. Small counts are not suppressed in the raw data; protection comes from who can access it.

| Data | Who | Conditions |
| --- | --- | --- |
| Raw trip records | Named TfB analysts | Access-controlled store; access logged |
| Raw trip records | External researchers | Permission letter from their institution. They may publish any analysis built on the data, including OD desire lines, maps and tables, credited to TfB. They keep the raw records to themselves (no redistribution of the record files) and do not try to identify individuals. |
| Analyses (maps, reports) | Public | Produced by TfB from aggregated data |

TfB keeps a register of every raw-data release (recipient, purpose, date, deletion date). The consent text says that anonymised trip records may be shared with research institutions under such an agreement.

When logging launches, the privacy statement in Privacy (v1) is extended to cover it.

## Delivery plan and target devices

**First milestone: a vertical slice.** Build the full chain (pipeline, search, fares, UI) for MJT including at least one loop route, 5–10 angkot routes that cross MJT, and KA Bandung Raya with 3 stations and their entrances. This exercises every rule: virtual stops, frequency routing, same-line reboarding, loop ride-through, timetabled trains, the MJT 120-minute window and pay-per-boarding angkot fares. Test on real phones, then add the remaining networks.

**Target devices.** Indonesian demand is concentrated in entry-level phones under $150, and in early 2026 rising memory prices pushed entry-level buyers to delay upgrades or buy used phones ([Counterpoint Q2 2025](https://counterpointresearch.com/en/insights/indonesia-smartphone-market-q2-2025), [Counterpoint Q1 2026](https://counterpointresearch.com/cn/insights/indonesia-smartphone-market-q1-2026)). So the app is built for two tiers:

| Tier | Example phones | Chipset class | RAM | Budget |
| --- | --- | --- | --- | --- |
| Floor: must work | Redmi 14C, Realme C61, older or used phones | Helio G81, Unisoc T612 | 4 GB | Search under 300 ms; first load under 8 s on slow 4G |
| Typical: must feel fast | Samsung Galaxy A07 4G, Infinix Hot 60i | Helio G99 | 6–8 GB | Search under 100 ms; first load under 5 s on 4G |

- **Data budget:** first full load under 2 MB compressed excluding map tiles; later visits download only changed files.
- **Browsers:** current Chrome for Android and Samsung Internet, plus the in-app browsers of WhatsApp and Instagram, since shared links open there.
- **Test lab:** one floor-tier phone owned by the team, plus Chrome DevTools CPU throttling and a slow-4G profile in CI.

Phone examples are from [VIVA](https://techno.viva.co.id/smartphone/26244-murah-tapi-ngebut-ini-5-hp-ram-8gb-harga-rp1-jutaan-di-indonesia) and [Qoo10](https://www.qoo10.co.id/gadget/387395/5-hp-samsung-paling-laris-di-dunia-awal-2026-dari-rp-1-jutaan-dengan-fitur-yang-tak-main-main/) listings, checked 25 Nov 2026.

## Future development

v1 uses public FOSSGIS servers for walking paths and openrouteservice for walking transfers. These are the planned alternatives if traffic, quotas or availability become a problem, best first.

### Walking path display

| Alternative | Cost and limits | When to use |
| --- | --- | --- |
| FOSSGIS Valhalla, pedestrian (`valhalla1.openstreetmap.de`) | Free; same terms as FOSSGIS OSRM (1 request/s, one server, no guarantee) | Already in v1 as step 2 of the fallback chain; a separate server from OSRM |
| Own walking graph in the browser | No API, no quota; build turns OSM footways and streets into a compact graph split into grid tiles, the phone runs A\* on nearby tiles only | Long-term default once traffic grows or the public servers become unreliable; most work, fully independent after |
| openrouteservice behind a Cloudflare Worker | Directions 2,000/day, 40/min on the free key, shared by all users; the Worker hides the key and caches repeated walks | Middle step if a provider with an account is preferred before the own graph exists |
| GraphHopper Free | 500 credits/day, non-commercial only, key visible in the page | Not recommended |
| Dashed straight line | Free | Always the last fallback, so a result never breaks |

### Other planned improvements

- **Trip logging for transport research:** see Trip logging (future development); starts after TfB's legal standing is settled and the legal review is done.
- **Turun sebentar lagi alerts:** during a trip the phone's GPS tracks progress along the leg and warns before the stop to get off. Runs offline, needs no server, sends no location anywhere.
- **Tiba sebelum (arrive-by) search:** plan backwards from a required arrival time; most useful for train connections, work and school.
- **Technical error counts:** counts of failed searches and app errors with no coordinates or search text, to see where the router fails without logging trips.
- **Hail-anywhere wording in the UI:** for virtual-stop routes, say *Angkot bisa diberhentikan di sepanjang Jl. …* instead of pointing at one exact spot.
- **Test trip set:** 30–50 origin–destination pairs with answers locals agree on, checked on every build, to tune scores, speeds and priorities without regressions.
- **Own pedestrian graph in the build pipeline:** the same graph as the browser walking router replaces the openrouteservice matrix for walking transfers, removing the last external routing dependency.
- **openrouteservice Collaborative plan** (Directions 10,000/day, 60/min) once TfB is a legal entity, if openrouteservice is still in use.
- **Binary data format** for `network.json` if JSON parsing measures slow on low-end phones.
- **Per-road or peak-hour speeds** for ride durations if estimates prove off against real trips.
- **More passenger classes and discounts** beyond v1's per-network classes.

## Open questions

Proposed values in this spec are marked as such; these need a decision before or during the build.

- [ ] Speed table per `highway` class (km/h) for ride durations.
- [ ] Apply for the openrouteservice Collaborative plan once TfB is a legal entity?
- [ ] Starting values per network: headway, hours, `durationFactor`, dwell, priority and its one-line reason.
- [ ] Is `minBeforeDepartureMin` the same for all stations, or set per station?
- [ ] Real fares, passenger classes and payment methods per product.
- [ ] Road-leg buffer before trains: 20% of road time (proposed) or a fixed number of minutes?
- [ ] Walking speed 4.5 km/h and the soft/hard limits in Walking (proposed).
- [ ] Default virtual stop spacing per mode (200 m proposed for angkot).
- [ ] Cekungan Bandung bounding box or boundary polygon used for the Overpass query.
- [ ] Trip-log grid: true 1 km (UTM 48S) or 30 arc-second cells; coarser blocks in sparse outskirts or not.
- [ ] Which event is logged: every search, or only the option the user opens.
- [ ] Trip-log storage: Cloudflare Worker or Google Apps Script, server location, and the retention period.
- [ ] Researcher terms form attached to the permission letter.
- [ ] Legal review before launch: who is the data controller while TfB is not yet a legal entity; whether the one-line notice counts as explicit consent; storage on servers outside Indonesia; users under 18; data-subject requests (access, deletion, withdrawal); breach response.
- [ ] Which MJT routes, angkot routes and stations go into the vertical slice.

* [ ] Domain: keep linraya.transportforbandung.org as the main address, or add a short own domain (linraya.id preferred over .com) that redirects to it.
