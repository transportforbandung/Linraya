// Runs the search with the four weight profiles, prices each candidate with
// the fare engine, removes duplicates and labels each option with what it is
// best at. Returns plain objects the UI can render (Indonesian labels).

import { createSearchState, searchOnce } from './search.mjs';
import { activeOverrides, lengthDelta } from './network.mjs';
import { priceItinerary } from './fares.mjs';
import { haversine } from '../shared/geo.mjs';

const BADGES = {
  seimbang: 'Rekomendasi',
  'sedikit-ganti': 'Paling sedikit ganti',
  'sedikit-jalan': 'Paling sedikit jalan',
  murah: 'Paling murah'
};

export class Planner {
  constructor(net, fares) {
    this.net = net;
    this.fares = fares;
    this.state = createSearchState(net);
  }

  /**
   * q: { from:{lat,lon}, to:{lat,lon}, timeSec, date, prefs:{ walking:'normal', cls, method,
   *      avoidNetworks:[id], avoidModes:[mode], preferNetworks:[id] } }
   */
  plan(q) {
    const t0 = now();
    const net = this.net, R = net.routing, W = R.walking;
    const prefs = q.prefs ?? {};
    const netIdx = id => net.networks.findIndex(n => n.id === id);
    const base = {
      from: q.from, to: q.to, timeSec: q.timeSec,
      ov: activeOverrides(net, q.date),
      walkFactor: W.toleranceFactors?.[prefs.walking ?? 'normal'] ?? 1,
      excludedNetworks: new Set((prefs.avoidNetworks ?? []).map(netIdx).filter(i => i >= 0)),
      excludedModes: new Set(prefs.avoidModes ?? []),
      preferredNetworks: new Set((prefs.preferNetworks ?? []).map(netIdx).filter(i => i >= 0)),
      fares: this.fares
    };

    const candidates = new Map(); // signature -> option
    let reach = null;
    const run = (profileId, extra = {}) => {
      const weights = { ...R.weights, ...R.profiles[profileId] };
      const query = { ...base, ...extra, weights, _allowed: extra.bannedRoutes ? undefined : base._allowedCache?.[profileId] };
      const res = searchOnce(net, this.state, query);
      reach ??= res;
      for (const r of res.results) {
        const opt = this.describe(r, q, prefs);
        const sig = opt.signature;
        const prevOpt = candidates.get(sig);
        if (!prevOpt) candidates.set(sig, (opt.profiles = new Set([profileId]), opt));
        else { prevOpt.profiles.add(profileId); if (opt.rawCost < prevOpt.rawCost) Object.assign(prevOpt, { ...opt, profiles: prevOpt.profiles }); }
      }
      return res;
    };
    for (const pid of Object.keys(R.profiles)) run(pid);

    // Diversity: when few distinct options, search again without the main route of the best one.
    const banned = new Set();
    for (let extra = 0; extra < 3 && candidates.size < 3 && candidates.size > 0; extra++) {
      const best = [...candidates.values()].sort((a, b) => a.score.seimbang - b.score.seimbang)[0];
      const main = best.legs.filter(l => l.type === 'ride').sort((a, b) => b.rideSec - a.rideSec)[0];
      if (!main || banned.has(main.routeIdx)) break;
      banned.add(main.routeIdx);
      run('seimbang', { bannedRoutes: new Set(banned) });
    }

    let options = [...candidates.values()];
    for (const o of options) this.score(o);
    // Drop options that another option beats or ties on duration, walking, transfers and fare.
    const worseOrEqual = (a, b) => a.durationHighMin >= b.durationHighMin && a.durationLowMin >= b.durationLowMin &&
      a.walkM >= b.walkM && a.transfers >= b.transfers && a.fare.high >= b.fare.high;
    // Near-equal alternatives stay (another route to choose from); clearly worse ones go.
    const clearlyWorse = (a, b) => a.durationHighMin - b.durationHighMin >= 5 || a.walkM - b.walkM >= 200 || a.transfers > b.transfers;
    // Also drop an option when another arrives no later but lets the rider leave
    // 10+ min later (e.g. riding line B back to Cimahi to catch the same C train
    // one could board at Bandung), without more transfers, walking or fare.
    const leavesLater = (a, b) => b.arriveSec <= a.arriveSec + 120 && b.leaveSec >= a.leaveSec + 600 &&
      b.transfers <= a.transfers && b.walkM <= a.walkM + 100 && b.fare.high <= a.fare.high;
    options = options.filter(a => !options.some(b => b !== a && ((worseOrEqual(a, b) && !worseOrEqual(b, a) && clearlyWorse(a, b)) || leavesLater(a, b))));
    // Badges: the best option per profile, plus Tercepat.
    for (const [pid, label] of Object.entries(BADGES)) {
      const best = options.slice().sort((a, b) => a.score[pid] - b.score[pid])[0];
      if (best) best.badges.push(label);
    }
    const fastest = options.slice().sort((a, b) => a.durationHighMin - b.durationHighMin)[0];
    if (fastest && options.length > 1) fastest.badges.push('Tercepat');
    options.sort((a, b) => (b.badges.length > 0) - (a.badges.length > 0) || a.score.seimbang - b.score.seimbang);
    options = options.slice(0, 5);

    // Walk only.
    const direct = haversine(q.from.lat, q.from.lon, q.to.lat, q.to.lon) * W.detourFactor;
    let walkOnly = null;
    if (direct <= (W.walkOnlyMaxM ?? 1500)) {
      walkOnly = { m: Math.round(direct), min: Math.round(direct / (W.speedKmh / 3.6) / 60) };
    }

    let noRouteReason = null;
    if (!options.length) {
      if (!reach.accessCount) noRouteReason = 'Titik asal terlalu jauh dari rute angkutan umum mana pun.';
      else if (!reach.egressCount) noRouteReason = 'Titik tujuan terlalu jauh dari rute angkutan umum mana pun.';
      else noRouteReason = this.outsideHours(q) ? 'Di luar jam layanan rute di sekitar titik asal.' : 'Tidak ada rute yang tersambung dalam 4 kendaraan.';
    }
    return { options, walkOnly, noRouteReason, ms: Math.round(now() - t0) };
  }

  outsideHours(q) {
    const net = this.net, W = net.routing.walking;
    let any = false, open = false;
    net.grid.within(q.from.lat, q.from.lon, W.access.hardM, s => {
      for (let j = net.spOffset[s]; j < net.spOffset[s + 1]; j++) {
        const pi = net.spPattern[j];
        any = true;
        const k = net.patterns.offset[pi] + net.spPos[j];
        if (q.timeSec <= net.patterns.lastSec[pi] + net.patterns.cumSec[k]) open = true;
      }
    });
    return any && !open;
  }

  /** Turns a raw search result into a displayable option. */
  describe(r, q, prefs) {
    const net = this.net, p = net.patterns, R = net.routing, W = R.walking;
    const pt = s => ({ lat: net.lat[s], lon: net.lon[s], name: net.stopName(s), stop: s });
    const legs = [];
    let walkM = 0, rideLow = 0, rideHigh = 0, waitHigh = 0, walkSec = 0, trainSec = 0;
    const fareLegs = [];
    const flags = new Set();
    const walkSecOf = m => m / (W.speedKmh / 3.6);
    // Walk end at a stop; at a station, the entrance used (index e) instead.
    const end = (s, e) => {
      const stn = net.stationByStop.get(s), en = stn && e >= 0 ? stn.entrances[e] : null;
      // gate: fare gate between the street point and the platform ({name, lat, lon}), if mapped.
      return en ? { lat: en.lat, lon: en.lon, name: `${stn.name}, ${en.name}`, stop: s, entrance: en.name, gate: en.gate ?? null, platformSec: en.platSec } : pt(s);
    };
    // A walk leg; sec includes entrance-to-platform time at station ends (platformSec).
    const walk = (kind, from, to, m) => {
      const plat = (from.platformSec ?? 0) + (to.platformSec ?? 0);
      const sec = walkSecOf(m) + plat;
      legs.push({ type: 'walk', kind, from, to, m: Math.round(m), sec: Math.round(sec), platformSec: plat });
      walkM += m; walkSec += sec;
    };
    let entered = null; // station entrance the last walk went in through
    let clock = q.timeSec;
    for (const l of r.legs) {
      if (l.type === 'access') {
        const to = end(l.stop, l.entrance);
        walk('access', { ...q.from, name: 'Titik asal' }, to, l.m);
        entered = to.entrance ? to : null;
      } else if (l.type === 'transfer') {
        const j = l.transfer, T = net.transfers;
        const to = end(l.toStop, j >= 0 ? T.toE[j] : -1);
        walk('transfer', end(l.fromStop, j >= 0 ? T.fromE[j] : -1), to, l.m);
        entered = to.entrance ? to : null;
      } else if (l.type === 'egress') {
        walk('egress', end(l.stop, l.entrance), { ...q.to, name: 'Titik tujuan' }, l.m);
      } else if (l.type === 'ride') {
        const pi = l.pattern, off = p.offset[pi];
        const routeIdx = p.route[pi], route = net.routes[routeIdx];
        const nw = net.networks[route.network];
        const km = (p.cumM[off + l.alightPos] - p.cumM[off + l.boardPos]) / 1000;
        const through = p.continueFrom[pi] >= 0 && l.alightPos >= p.continueFrom[pi];
        const leg = {
          type: 'ride', mode: nw.mode, network: nw.name, networkId: nw.id, routeIdx, route: route.name, ref: route.ref,
          colours: route.colours ?? nw.colours ?? null, osm: route.osm,
          continuesAs: through ? net.routes[p.continuesRoute[pi]].name : null,
          pattern: pi, boardPos: l.boardPos, alightPos: l.alightPos,
          board: pt(l.boardStop), alight: pt(l.alightStop), km: Math.round(km * 10) / 10,
          // Real (mapped) stops passed; virtual stops are not announced.
          stopsBetween: (() => { let c = 0; for (let k = off + l.boardPos + 1; k < off + l.alightPos; k++) if (p.flags[k] & 4) c++; return c; })(),
          notes: q && this._ovNotes(q, pi)
        };
        if (p.timetable[pi] >= 0) {
          const tt = net.timetables[p.timetable[pi]];
          const n = tt.nStops;
          leg.timetabled = true;
          leg.trip = tt.trips[l.trip];
          leg.departSec = tt.dep[l.trip * n + l.boardPos];
          leg.arriveSec = tt.arr[l.trip * n + l.alightPos];
          leg.rideSec = leg.arriveSec - leg.departSec;
          leg.waitSec = Math.round(l.waitSec);
          const nextTrip = l.trip + 1 < tt.nTrips ? l.trip + 1 : -1;
          leg.nextDepartSec = nextTrip >= 0 ? tt.dep[nextTrip * n + l.boardPos] : null;
          const stn = net.stationByStop.get(l.boardStop);
          if (!stn) {
            // Road route on a timetable (TMB): exact terminal departure, estimated
            // times at stops; lateness grows with distance from the terminal.
            const hi = R.durationRange?.rideHighFactor ?? 1.2;
            const fromTerm = leg.arriveSec - tt.dep[l.trip * n];
            leg.roadTimetable = true;
            leg.origin = tt.origin;
            leg.terminalDepartSec = tt.dep[l.trip * n];
            leg.nextTerminalDepartSec = nextTrip >= 0 ? tt.dep[nextTrip * n] : null;
            leg.marginSec = tt.marginSec;
            leg.arriveHighSec = Math.round(leg.terminalDepartSec + fromTerm * hi);
            if (leg.departSec - (l.reachSec + tt.marginSec) < (R.train?.tightConnectionMin ?? 5) * 60 + (R.train?.roadBufferFraction ?? 0.2) * l.roadBeforeSec) { leg.tight = true; flags.add('koneksi ketat'); }
            trainSec += leg.rideSec + leg.waitSec;
            waitHigh += leg.arriveHighSec - leg.arriveSec;
            fareLegs.push({ product: net.fareProductOfPattern[pi], boardSec: leg.departSec, km });
            if (leg.notes?.length) flags.add('Ada perubahan layanan');
            legs.push(leg);
            clock = l.alightSec;
            continue;
          }
          // Entered from the street (the walk before ended at this station), or
          // already inside after another train (entrance null).
          const inBy = entered?.stop === l.boardStop ? entered : null;
          const toPlat = inBy?.platformSec ?? 0;
          // reachSec is already on the platform (the walk in included toPlat).
          const slack = leg.departSec - (l.reachSec + (stn.minBeforeDepartureMin ?? 0) * 60);
          leg.station = { name: stn.name, entrance: inBy?.entrance ?? null, gate: inBy?.gate?.name ?? null, exit: null, exitGate: null, minBeforeDepartureMin: stn.minBeforeDepartureMin, toPlatformSec: toPlat };
          leg.alightStation = net.stationByStop.get(l.alightStop)?.name ?? null;
          if (slack < (R.train?.tightConnectionMin ?? 5) * 60 + (R.train?.roadBufferFraction ?? 0.2) * l.roadBeforeSec) { leg.tight = true; flags.add('koneksi ketat'); }
          trainSec += leg.rideSec + leg.waitSec;
          fareLegs.push({ product: net.fareProductOfPattern[pi], boardSec: leg.departSec, km, fromStation: stn.key, toStation: net.stationByStop.get(l.alightStop)?.key,
            stations: net.stationsOfPattern[pi].slice(l.boardPos, l.alightPos + 1).filter(Boolean), serves: net.stationsOfPattern[pi].filter(Boolean) });
        } else {
          const hw = p.headwaySec[pi];
          leg.rideSec = p.cumSec[off + l.alightPos] - p.cumSec[off + l.boardPos];
          leg.waitSec = Math.round(l.waitSec);
          leg.headwayMin = Math.round(hw / 60);
          leg.boardSec = Math.round(l.boardSec);
          const closes = p.lastSec[pi] + p.cumSec[off + l.boardPos];
          if (closes - l.reachSec < (R.closingSoonMin ?? 30) * 60) { leg.closingSoon = true; flags.add('hampir tutup'); }
          leg.lastBoardSec = closes;
          rideLow += leg.rideSec;
          rideHigh += leg.rideSec * (R.durationRange?.rideHighFactor ?? 1.2);
          waitHigh += hw + (l.boardPos === 0 ? p.terminalDwellSec[pi] : 0) + Math.max(0, l.waitSec - hw / 2 - (l.boardPos === 0 ? p.terminalDwellSec[pi] : 0));
          fareLegs.push({ product: net.fareProductOfPattern[pi], boardSec: leg.boardSec, km });
        }
        if (leg.notes?.length) flags.add('Ada perubahan layanan');
        legs.push(leg);
        clock = l.alightSec;
        entered = null;
      }
    }
    // Exit used after each train: the start of the walk that follows it.
    legs.forEach((l, i) => {
      const w = legs[i + 1];
      if (l.station && w?.type === 'walk') { l.station.exit = w.from.entrance ?? null; l.station.exitGate = w.from.gate?.name ?? null; }
    });
    const rides = legs.filter(l => l.type === 'ride');
    for (const l of rides) l.quality = legQuality(net.quality, net.routes[l.routeIdx].quality, l.km);
    const fare = priceItinerary(this.fares, fareLegs, { cls: prefs.cls ?? 'umum', method: prefs.method ?? 'tunai' });
    rides.forEach((l, i) => { l.fare = fare.legs[i]; });
    // When the rider has to leave: for a first train, in time for it (not at the
    // search time, then waiting at the station); otherwise at the search time.
    const first = rides[0];
    const accessSec = legs[0]?.kind === 'access' ? legs[0].sec : 0;
    const leaveSec = !first?.timetabled ? q.timeSec
      : first.roadTimetable ? Math.max(q.timeSec, first.departSec - first.marginSec - accessSec)
      : Math.max(q.timeSec, first.departSec - (first.station.minBeforeDepartureMin ?? 0) * 60 - accessSec); // accessSec includes toPlatform
    const lowMin = (rideLow + walkSec + trainSec) / 60;
    const highMin = (rideHigh + walkSec + waitHigh + trainSec) / 60;
    return {
      signature: rides.map(l => `${l.routeIdx}${l.continuesAs ? '+' : ''}`).join('>'),
      vehicles: rides.length, transfers: Math.max(0, rides.length - 1),
      walkM: Math.round(walkM), legs, fare,
      durationLowMin: Math.round(lowMin), durationHighMin: Math.round(highMin),
      arriveSec: Math.round(clock), leaveSec: Math.round(leaveSec),
      flags: [...flags], badges: [], rawCost: r.cost, score: {},
      quality: tripQuality(net.quality, rides, Math.max(0, rides.length - 1), walkM)
    };
  }

  _ovNotes(q, pi) {
    this._ov ??= new Map();
    if (!this._ov.has(q.date)) this._ov.set(q.date, activeOverrides(this.net, q.date));
    return this._ov.get(q.date).notes.get(pi) ?? [];
  }

  /** Re-scores an option per profile with its exact fare (spec: re-rank after pricing). */
  score(o) {
    const R = this.net.routing;
    for (const pid of Object.keys(R.profiles)) {
      const w = { ...R.weights, ...R.profiles[pid] };
      let c = 0, firstRide = true;
      for (const l of o.legs) {
        if (l.type === 'walk') c += w.walk * l.sec / 60;
        else {
          const pr = this.net.patterns.priority[l.pattern] + lengthDelta(this.net.lenBands[l.pattern], l.km);
          const wW = firstRide && l.timetabled ? (w.initialWait ?? w.wait) : w.wait;
          c += pr * l.rideSec / 60 + wW * l.waitSec / 60;
          firstRide = false;
        }
      }
      c += w.transferPenaltyMin * o.transfers + o.fare.total / w.valueOfTimeRpPerMin;
      o.score[pid] = c;
    }
  }
}

/** A ride's quality score: the route's fixed points plus its leg-length band for this ride. */
export function legQuality(std, rq, km) {
  if (!std || !rq) return null;
  let pts = rq.points;
  if (rq.bands) pts += (rq.bands.find(b => b[0] === null || km <= b[0] + 1e-9) ?? rq.bands.at(-1))[1];
  const score = Math.round(100 * pts / std.maxPoints);
  const rating = [...std.ratings].sort((a, b) => b.minScore - a.minScore).find(r => score >= r.minScore);
  return { score, rating: rating?.id ?? null };
}

/**
 * Score of a suggested trip under the service quality standard (config/quality.json):
 * ride-time-weighted average of its services' scores, minus deductions for
 * transfers, walking and waiting. Null when a service is unrated.
 */
export function tripQuality(std, rides, transfers, walkM) {
  if (!std || !rides.length || rides.some(l => !l.quality)) return null;
  const T = std.trip ?? {};
  let w = 0, sum = 0, waitMin = 0;
  for (const l of rides) { const k = Math.max(60, l.rideSec); w += k; sum += k * l.quality.score; waitMin += (l.waitSec ?? 0) / 60; }
  const base = sum / w;
  const deductions = {
    transfer: transfers * (T.perTransfer ?? 0),
    walk: Math.max(0, walkM - (T.walkFreeM ?? 0)) / 100 * (T.walkPer100m ?? 0),
    wait: Math.max(0, waitMin - (T.waitFreeMin ?? 0)) * (T.waitPerMin ?? 0)
  };
  for (const k of Object.keys(deductions)) deductions[k] = Math.round(deductions[k]);
  const score = Math.max(0, Math.min(100, Math.round(base - deductions.transfer - deductions.walk - deductions.wait)));
  const rating = [...std.ratings].sort((a, b) => b.minScore - a.minScore).find(r => score >= r.minScore);
  return { score, rating: rating?.id ?? null, ratingLabel: rating?.label ?? '', base: Math.round(base), deductions };
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
