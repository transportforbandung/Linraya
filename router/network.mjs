// Turns network.json (columnar arrays) into typed arrays and indexes for the
// search. Runs in the Web Worker and in Node (tests).

import { GridIndex, haversine } from '../shared/geo.mjs';

export const SUPPORTED_SCHEMA = 1;

export function loadNetwork(json) {
  if (json.schemaVersion !== SUPPORTED_SCHEMA) {
    const err = new Error(`network.json schemaVersion ${json.schemaVersion}, app reads ${SUPPORTED_SCHEMA}`);
    err.code = json.schemaVersion > SUPPORTED_SCHEMA ? 'DATA_NEWER' : 'DATA_OLDER';
    throw err;
  }
  const S = json.stops.lat.length;
  const lat = Float64Array.from(json.stops.lat, v => v / 1e6);
  const lon = Float64Array.from(json.stops.lon, v => v / 1e6);
  const kind = Uint8Array.from(json.stops.kind);
  const nameIdx = Int32Array.from(json.stops.name);

  const pj = json.patterns;
  const P = pj.route.length;
  const p = {
    route: Int32Array.from(pj.route),
    continuesRoute: Int32Array.from(pj.continuesRoute),
    continueFrom: Int32Array.from(pj.continueFrom),
    timetable: Int32Array.from(pj.timetable),
    headwaySec: Int32Array.from(pj.headwaySec),
    firstSec: Int32Array.from(pj.firstSec),
    lastSec: Int32Array.from(pj.lastSec),
    priority: Float64Array.from(pj.priority, v => v / 1000),
    terminalDwellSec: Int32Array.from(pj.terminalDwellSec),
    detour: Uint8Array.from(pj.detour),
    offset: Int32Array.from(pj.offset),
    stops: Int32Array.from(pj.stops),
    cumSec: Int32Array.from(pj.cumSec),
    cumM: Int32Array.from(pj.cumM),
    flags: Uint8Array.from(pj.flags),
    network: new Int32Array(P)
  };
  for (let i = 0; i < P; i++) p.network[i] = json.routes[p.route[i]].network;

  // Stop -> (pattern, position) index.
  const count = new Int32Array(S + 1);
  for (let i = 0; i < p.stops.length; i++) count[p.stops[i] + 1]++;
  for (let s = 0; s < S; s++) count[s + 1] += count[s];
  const spOffset = count.slice();
  const spPattern = new Int32Array(p.stops.length);
  const spPos = new Int32Array(p.stops.length);
  const fill = spOffset.slice(0, S);
  for (let pi = 0; pi < P; pi++) {
    for (let k = p.offset[pi]; k < p.offset[pi + 1]; k++) {
      const s = p.stops[k];
      spPattern[fill[s]] = pi;
      spPos[fill[s]] = k - p.offset[pi];
      fill[s]++;
    }
  }

  const timetables = json.timetables.map((t, i) => {
    const pi = p.timetable.indexOf(i);
    const n = p.offset[pi + 1] - p.offset[pi];
    // marginSec / origin: road timetables (TMB): be at the stop marginSec before the
    // estimated time; origin is the terminal the departures are from.
    return { pattern: pi, nStops: n, nTrips: t.trips.length, trips: t.trips, dep: Int32Array.from(t.dep), arr: Int32Array.from(t.arr), marginSec: t.marginSec ?? 0, origin: t.origin ?? null };
  });

  // Priority change by ride length (quality element leg-length), per pattern:
  // null, or { upTo: km limits (Infinity for the last band), delta }.
  const lenBands = Array.from(p.route, r => {
    const lp = json.routes[r].lengthPriority;
    return lp ? { upTo: Float64Array.from(lp, b => b[0] ?? Infinity), delta: Float64Array.from(lp, b => b[1]) } : null;
  });
  const stationByStop = new Map(json.stations.map(st => [st.stop, st]));
  // Entrances usable to go in (board) and to come out (alight), per station.
  for (const st of json.stations) {
    st.entrances.forEach((e, i) => { e.index = i; e.platSec = (e.toPlatformMin ?? 0) * 60; });
    st.entries = st.entrances.filter(e => (e.use ?? 'both') !== 'exit');
    st.exits = st.entrances.filter(e => (e.use ?? 'both') !== 'entry');
  }
  // Farthest entrance from its station's stop: widens searches around a point.
  let entranceSpreadM = 0;
  for (const st of json.stations) for (const e of st.entrances) entranceSpreadM = Math.max(entranceSpreadM, haversine(lat[st.stop], lon[st.stop], e.lat, e.lon));
  // Walking transfers: entrance used at a station end (-1 for a road stop or
  // older data) and the entrance-to-platform time the walk adds.
  const tj = json.transfers, nT = tj.to.length;
  const fromE = tj.fromEntrance ? Int16Array.from(tj.fromEntrance) : new Int16Array(nT).fill(-1);
  const toE = tj.toEntrance ? Int16Array.from(tj.toEntrance) : new Int16Array(nT).fill(-1);
  const platSec = new Int32Array(nT);
  for (let s = 0; s + 1 < tj.offset.length; s++) {
    for (let j = tj.offset[s]; j < tj.offset[s + 1]; j++) {
      const a = stationByStop.get(s), b = stationByStop.get(tj.to[j]);
      if (a) platSec[j] += fromE[j] >= 0 ? a.entrances[fromE[j]].platSec : minPlat(a.exits);
      if (b) platSec[j] += toE[j] >= 0 ? b.entrances[toE[j]].platSec : minPlat(b.entries);
    }
  }
  // Fare product per pattern: the route's own (route entry in networks.json), else its network's.
  const fareProductOfPattern = Array.from(p.route, r => json.routes[r].fareProduct ?? json.networks[json.routes[r].network].fareProduct);
  // Station keys per timetabled pattern, in order (null for road patterns): train fares by run.
  const stationsOfPattern = Array.from(p.timetable, (t, pi) => t < 0 ? null
    : Array.from(p.stops.subarray(p.offset[pi], p.offset[pi + 1]), s => stationByStop.get(s)?.key ?? null));

  return {
    raw: json, S, P, lat, lon, kind, nameIdx, names: json.names,
    stopName: s => json.names[nameIdx[s]],
    patterns: p, lenBands, spOffset, spPattern, spPos, timetables, stationByStop,
    transfers: { offset: Int32Array.from(tj.offset), to: Int32Array.from(tj.to), walkM: Int32Array.from(tj.walkM), fromE, toE, platSec },
    entranceSpreadM, routes: json.routes, networks: json.networks, quality: json.quality ?? null, fareProductOfPattern, stationsOfPattern,
    overrides: json.overrides, routing: json.routing,
    grid: new GridIndex(lat, lon, 250)
  };
}

const minPlat = list => list.length ? Math.min(...list.map(e => e.platSec)) : 0;

/** Priority change for riding km on a pattern's route (0 without length bands). */
export function lengthDelta(lb, km) {
  if (!lb) return 0;
  for (let i = 0; i < lb.upTo.length; i++) if (km <= lb.upTo[i] + 1e-9) return lb.delta[i];
  return lb.delta[lb.delta.length - 1];
}

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** Overrides in force on a date (YYYY-MM-DD), resolved per pattern. */
export function activeOverrides(net, date) {
  const closed = new Uint8Array(net.P);
  const headway = new Int32Array(net.P).fill(-1);
  const first = new Int32Array(net.P).fill(-1);
  const last = new Int32Array(net.P).fill(-1);
  const notes = new Map(); // pattern -> [note]
  const detourOn = new Uint8Array(net.P);
  const day = WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
  for (const o of net.overrides) {
    const on = (!o.from || date >= o.from) && (!o.to || date <= o.to) && (!o.days || o.days.includes(day));
    if (!on) continue;
    for (const pi of o.patterns) {
      if (!notes.has(pi)) notes.set(pi, []);
      notes.get(pi).push(o.note || o.id);
      if (o.type === 'closeRoute' || o.type === 'replaceGeometry' || o.type === 'shortTurn') closed[pi] = 1;
      if (o.type === 'changeHeadway') headway[pi] = o.headwaySec;
      if (o.type === 'changeHours') { if (o.firstSec != null) first[pi] = o.firstSec; if (o.lastSec != null) last[pi] = o.lastSec; }
    }
    for (const pi of o.detourPatterns ?? []) { detourOn[pi] = 1; if (!notes.has(pi)) notes.set(pi, []); notes.get(pi).push(o.note || o.id); }
  }
  for (let pi = 0; pi < net.P; pi++) if (net.patterns.detour[pi] && !detourOn[pi]) closed[pi] = 1;
  return { closed, headway, first, last, notes };
}
