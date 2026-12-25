// Round-based transit search for Linraya, written from scratch using the
// techniques of RAPTOR (Delling, Pajor, Werneck 2012): one round per vehicle,
// only stops improved in the previous round are scanned, typed arrays.
//
// Road modes are schedule-free: a route can be boarded while it runs
// (firstSec..lastSec shifted by the ride time to the stop), the wait is
// headway / 2, and ride times are precomputed. Trains use exact timetables; road
// routes with a timetable (TMB) use terminal departures + estimated ride time.
// Each round minimises one generalised cost per stop:
//   cost = Σ ride·priority + wWait·wait + wWalk·walk + T·transfers + fare / V   (minutes)

import { estimateLeg } from './fares.mjs';
import { lengthDelta } from './network.mjs';

const NONE = 0, ACCESS = 1, RIDE = 2, TRANSFER = 3;

/** Reusable per-network search state (allocated once). */
export function createSearchState(net) {
  const K = (net.routing.maxVehicles ?? 4) + 1;
  const n = K * net.S;
  return {
    K,
    cost: new Float64Array(n), time: new Float64Array(n), road: new Float64Array(n),
    type: new Uint8Array(n), pat: new Int32Array(n), bPos: new Int32Array(n), aPos: new Int32Array(n),
    from: new Int32Array(n), trip: new Int32Array(n), boardT: new Float64Array(n), wait: new Float64Array(n),
    walkM: new Float64Array(n),
    // ACCESS: entrance index at a station (-1 otherwise); TRANSFER: transfer index.
    ent: new Int32Array(n),
    best: new Float64Array(net.S),
    egress: new Float64Array(net.S), egressM: new Float64Array(net.S), egressE: new Int32Array(net.S),
    marked: new Uint8Array(net.S), rideImproved: new Uint8Array(net.S),
    queuePos: new Int32Array(net.P).fill(-1)
  };
}

const walkSecOf = (m, w) => m / (w.speedKmh / 3.6);

/** Walking cost in minutes for m metres with a soft limit: metres past it count double (walkExcess). */
function walkCost(m, soft, W, wt) {
  const t = walkSecOf(m, W) / 60;
  const ex = Math.max(0, m - soft);
  return wt.walk * (t + (wt.walkExcess - 1) * walkSecOf(ex, W) / 60);
}

/**
 * One search.
 * q: { from:{lat,lon}, to:{lat,lon}, timeSec, ov (activeOverrides), walkFactor,
 *      excludedNetworks:Set, preferredNetworks:Set, fares, weights }
 * Returns candidate journeys (one per round that reaches the destination).
 */
export function searchOnce(net, st, q) {
  const { S, patterns: p } = net;
  const W = net.routing.walking, wt = q.weights, R = net.routing;
  const wf = q.walkFactor ?? 1;
  const K = st.K;
  const T = wt.transferPenaltyMin, V = wt.valueOfTimeRpPerMin;
  st.cost.fill(Infinity); st.best.fill(Infinity); st.egress.fill(Infinity);
  st.type.fill(NONE);

  // Per-pattern allowance and effective service values.
  const allowed = q._allowed ?? (q._allowed = buildAllowed(net, q));
  const fareBase = q._fareBase ?? (q._fareBase = buildFareBase(net, q.fares));

  // Egress: stops near the destination. A station is left through its best exit
  // (walk + exit-to-platform time); its stop is the platform.
  const egressList = [];
  const egressMax = Math.max(W.access.hardM, W.station.hardM) * wf;
  const spread = net.entranceSpreadM ?? 0;
  net.grid.within(q.to.lat, q.to.lon, egressMax / W.detourFactor + spread, (s, d) => {
    const w = bestWalk(net, s, d, q.to, 'out', W, wt, wf);
    if (!w) return;
    st.egress[s] = w.cost; st.egressM[s] = w.m; st.egressE[s] = w.e;
    egressList.push(s);
  });

  // Round 0: access walks; a station is entered through its best entry.
  let markedList = [];
  const t0 = q.timeSec;
  net.grid.within(q.from.lat, q.from.lon, egressMax / W.detourFactor + spread, (s, d) => {
    const w = bestWalk(net, s, d, q.from, 'in', W, wt, wf);
    if (!w) return;
    st.cost[s] = w.cost; st.time[s] = t0 + w.sec; st.road[s] = 0;
    st.type[s] = ACCESS; st.walkM[s] = w.m; st.ent[s] = w.e; st.best[s] = w.cost;
    markedList.push(s);
  });
  const accessCount = markedList.length;

  let destBest = Infinity;
  const results = [];
  const queued = [];
  for (let k = 1; k < K && markedList.length; k++) {
    const prev = (k - 1) * S, cur = k * S;
    // Queue patterns through marked stops, from the earliest marked position.
    for (const s of markedList) {
      for (let j = net.spOffset[s]; j < net.spOffset[s + 1]; j++) {
        const pi = net.spPattern[j];
        if (!allowed.ok[pi]) continue;
        const pos = net.spPos[j];
        if (st.queuePos[pi] < 0) { st.queuePos[pi] = pos; queued.push(pi); } else if (pos < st.queuePos[pi]) st.queuePos[pi] = pos;
      }
    }
    const improved = [];
    for (const pi of queued) {
      const startPos = st.queuePos[pi];
      st.queuePos[pi] = -1;
      if (p.timetable[pi] >= 0) scanTimetable(net, st, q, pi, startPos, k, prev, cur, improved, allowed, fareBase, destBest);
      else scanFrequency(net, st, q, pi, startPos, k, prev, cur, improved, allowed, fareBase, destBest);
    }
    queued.length = 0;

    // Walking transfers from stops improved by a ride in this round.
    const next = improved.slice();
    for (const s of improved) st.rideImproved[s] = 1;
    for (const s of improved) {
      const tr = net.transfers;
      const sc = st.cost[cur + s], stime = st.time[cur + s];
      for (let j = tr.offset[s]; j < tr.offset[s + 1]; j++) {
        const n = tr.to[j];
        if (st.rideImproved[n]) continue; // keep ride labels that may be parents
        const m = tr.walkM[j];
        const stationWalk = net.kind[s] === 2 || net.kind[n] === 2;
        const lim = stationWalk ? W.station : W.transfer;
        if (m > lim.hardM * wf) continue;
        // platSec: entrance-to-platform time at station ends, walked too.
        const plat = tr.platSec[j];
        const c = sc + walkCost(m, lim.softM * wf, W, wt) + wt.walk * plat / 60;
        if (c >= st.best[n] || c >= destBest) continue;
        const ci = cur + n;
        if (st.type[ci] === NONE) next.push(n);
        st.cost[ci] = c; st.time[ci] = stime + walkSecOf(m, W) + plat; st.road[ci] = st.road[cur + s];
        st.type[ci] = TRANSFER; st.from[ci] = s; st.walkM[ci] = m; st.ent[ci] = j;
        st.best[n] = c;
      }
    }
    for (const s of improved) st.rideImproved[s] = 0;

    // Destination check for this round.
    let bestS = -1, bestC = destBest;
    for (const s of egressList) {
      if (st.type[cur + s] === NONE) continue;
      const c = st.cost[cur + s] + st.egress[s];
      if (c < bestC) { bestC = c; bestS = s; }
    }
    if (bestS >= 0) {
      destBest = bestC;
      results.push(reconstruct(net, st, k, bestS, q, bestC));
    }
    markedList = next;
  }
  return { results, accessCount, egressCount: egressList.length };
}

/**
 * Walk between point pt and stop s (dir 'in': to it, 'out': away from it), or
 * null past the walking limit. At a station: through the entry (in) or exit (out)
 * with the lowest walk + entrance-to-platform cost; e is that entrance's index.
 */
function bestWalk(net, s, d, pt, dir, W, wt, wf) {
  const stn = net.kind[s] === 2 ? net.stationByStop.get(s) : null;
  if (!stn) {
    const m = d * W.detourFactor;
    if (m > W.access.hardM * wf) return null;
    return { m, e: -1, sec: walkSecOf(m, W), cost: walkCost(m, W.access.softM * wf, W, wt) };
  }
  let best = null;
  for (const e of dir === 'in' ? stn.entries : stn.exits) {
    const m = quickDist(pt.lat, pt.lon, e.lat, e.lon) * W.detourFactor;
    if (m > W.station.hardM * wf) continue;
    const cost = walkCost(m, W.station.softM * wf, W, wt) + wt.walk * e.platSec / 60;
    if (!best || cost < best.cost) best = { m, e: e.index, sec: walkSecOf(m, W) + e.platSec, cost };
  }
  return best;
}
function quickDist(lat1, lon1, lat2, lon2) {
  const k = Math.PI / 180, R = 6371008.8;
  const dy = (lat2 - lat1) * k * R, dx = (lon2 - lon1) * k * R * Math.cos(lat1 * k);
  return Math.hypot(dx, dy);
}

function buildAllowed(net, q) {
  const ok = new Uint8Array(net.P), prio = new Float64Array(net.P), factor = new Float64Array(net.P);
  const headway = new Int32Array(net.P), first = new Int32Array(net.P), last = new Int32Array(net.P);
  const ov = q.ov;
  for (let pi = 0; pi < net.P; pi++) {
    const nw = net.patterns.network[pi];
    const mode = net.networks[nw].mode;
    ok[pi] = !(ov?.closed[pi]) && !q.excludedNetworks?.has(nw) && !q.excludedModes?.has(mode) && !q.bannedRoutes?.has(net.patterns.route[pi]) ? 1 : 0;
    factor[pi] = q.preferredNetworks?.has(nw) ? (net.routing.preferredNetworkPriorityFactor ?? 0.8) : 1;
    prio[pi] = net.patterns.priority[pi] * factor[pi];
    headway[pi] = ov && ov.headway[pi] >= 0 ? ov.headway[pi] : net.patterns.headwaySec[pi];
    first[pi] = ov && ov.first[pi] >= 0 ? ov.first[pi] : net.patterns.firstSec[pi];
    last[pi] = ov && ov.last[pi] >= 0 ? ov.last[pi] : net.patterns.lastSec[pi];
  }
  return { ok, prio, factor, headway, first, last };
}

function buildFareBase(net, fares) {
  const base = new Float64Array(net.P);
  const products = [];
  for (let pi = 0; pi < net.P; pi++) {
    const prod = fares?.products[net.fareProductOfPattern[pi]];
    products.push(prod);
    base[pi] = estimateLeg(prod, 0, net.stationsOfPattern?.[pi]);
  }
  return { base, products };
}

/** True when the label at stop index li came from alighting the same route there. */
function sameRouteReboard(net, st, li, pi) {
  if (st.type[li] !== RIDE) return false;
  const p = net.patterns;
  const r = p.route[st.pat[li]], r2 = p.route[pi];
  return r === r2 || p.continuesRoute[st.pat[li]] === r2;
}

function scanFrequency(net, st, q, pi, startPos, k, prev, cur, improved, al, fb, destBest) {
  const p = net.patterns, wt = q.weights, R = net.routing;
  const off = p.offset[pi], end = p.offset[pi + 1];
  const pr = al.prio[pi], hw = al.headway[pi], first = al.first[pi], last = al.last[pi];
  const contFrom = p.continueFrom[pi];
  const T = wt.transferPenaltyMin, V = wt.valueOfTimeRpPerMin;
  const maxEarly = (R.maxEarlyWaitMin ?? 60) * 60;
  const prod = fb.products[pi];
  const perKm = prod?.pricing?.type === 'distance' ? (prod.pricing.perKm ?? 0) : 0;
  const baseKm = prod?.pricing?.baseKm ?? 0;
  const lb = net.lenBands[pi], fac = al.factor[pi];
  let key = Infinity, tBase = 0, bPos = -1, bWait = 0, roadB = 0, bStopIdx = -1, bTime = 0;
  for (let k2 = off + startPos; k2 < end; k2++) {
    const pos = k2 - off;
    const s = p.stops[k2], f = p.flags[k2];
    if (bPos >= 0 && (f & 2) && pos > bPos) {
      let c = key + pr * p.cumSec[k2] / 60;
      if (perKm) c += perKm * Math.max(0, (p.cumM[k2] - p.cumM[off + bPos]) / 1000 - baseKm) / V;
      // Priority depends on ride length (quality element leg-length).
      if (lb) c += fac * lengthDelta(lb, (p.cumM[k2] - p.cumM[off + bPos]) / 1000) * (p.cumSec[k2] - p.cumSec[off + bPos]) / 60;
      if (c < st.best[s] && c < destBest) {
        const li = cur + s;
        if (st.type[li] === NONE) improved.push(s);
        st.cost[li] = c; st.best[s] = c;
        st.time[li] = tBase + p.cumSec[k2];
        st.road[li] = roadB + bWait + (p.cumSec[k2] - p.cumSec[off + bPos]);
        st.type[li] = RIDE; st.pat[li] = pi; st.bPos[li] = bPos; st.aPos[li] = pos;
        st.from[li] = bStopIdx; st.trip[li] = -1; st.boardT[li] = bTime; st.wait[li] = bWait;
      }
    }
    if ((f & 1) && (contFrom < 0 || pos < contFrom)) {
      const li = prev + s;
      if (st.type[li] === NONE) continue;
      if (sameRouteReboard(net, st, li, pi)) continue;
      const tReach = st.time[li];
      const startAt = first + p.cumSec[k2], endAt = last + p.cumSec[k2];
      if (tReach > endAt) continue;
      const early = Math.max(0, startAt - tReach);
      if (early > maxEarly) continue;
      const wait = early + hw / 2 + (pos === 0 ? p.terminalDwellSec[pi] : 0);
      const cand = st.cost[li] + wt.wait * wait / 60 + (k > 1 ? T : 0) + fb.base[pi] / V - pr * p.cumSec[k2] / 60;
      if (cand < key) {
        key = cand; bPos = pos; bWait = wait; roadB = st.road[li]; bStopIdx = s;
        bTime = tReach + wait; tBase = tReach + wait - p.cumSec[k2];
      }
    }
  }
}

function scanTimetable(net, st, q, pi, startPos, k, prev, cur, improved, al, fb, destBest) {
  const p = net.patterns, wt = q.weights, R = net.routing;
  const tt = net.timetables[p.timetable[pi]];
  const n = tt.nStops;
  const off = p.offset[pi];
  const pr = al.prio[pi];
  const lb = net.lenBands[pi], fac = al.factor[pi];
  const T = wt.transferPenaltyMin, V = wt.valueOfTimeRpPerMin;
  const buf = R.train?.roadBufferFraction ?? 0.2;
  let trip = -1, bPos = -1, bCost = 0, bDep = 0, bWait = 0, roadB = 0, bStop = -1;
  for (let pos = startPos; pos < n; pos++) {
    const k2 = off + pos;
    const s = p.stops[k2], f = p.flags[k2];
    if (trip >= 0 && (f & 2) && pos > bPos) {
      // The rider is on the platform; walking out (exit-to-platform time) is
      // added by the next walk, through the exit it uses.
      const arr = tt.arr[trip * n + pos];
      let c = bCost + pr * (arr - bDep) / 60;
      if (lb) c += fac * lengthDelta(lb, (p.cumM[k2] - p.cumM[off + bPos]) / 1000) * (arr - bDep) / 60;
      if (c < st.best[s] && c < destBest) {
        const li = cur + s;
        if (st.type[li] === NONE) improved.push(s);
        st.cost[li] = c; st.best[s] = c;
        st.time[li] = arr; st.road[li] = roadB;
        st.type[li] = RIDE; st.pat[li] = pi; st.bPos[li] = bPos; st.aPos[li] = pos;
        st.from[li] = bStop; st.trip[li] = trip; st.boardT[li] = bDep; st.wait[li] = bWait;
      }
    }
    if (f & 1) {
      const li = prev + s;
      if (st.type[li] === NONE) continue;
      if (sameRouteReboard(net, st, li, pi)) continue;
      // st.time is already on the platform: the walk in added entry-to-platform
      // time (staying inside after another train adds none).
      const stn = net.stationByStop.get(s);
      const minBefore = (stn?.minBeforeDepartureMin ?? 0) * 60;
      const ready = st.time[li] + minBefore + tt.marginSec + buf * st.road[li];
      let t2 = -1;
      for (let t = 0; t < tt.nTrips; t++) if (tt.dep[t * n + pos] >= ready) { t2 = t; break; }
      if (t2 < 0) continue;
      const dep = tt.dep[t2 * n + pos];
      const wait = dep - st.time[li];
      // Before the first vehicle, a timetabled wait is time the rider can spend
      // elsewhere and leave later: weighted initialWait, not wait.
      const wW = k === 1 ? (wt.initialWait ?? wt.wait) : wt.wait;
      const cand = st.cost[li] + wW * wait / 60 + (k > 1 ? T : 0) + fb.base[pi] / V;
      if (trip < 0 || t2 < trip || (t2 === trip && cand - pr * dep / 60 < bCost - pr * bDep / 60)) {
        trip = t2; bPos = pos; bCost = cand; bDep = dep; bWait = wait; roadB = st.road[li]; bStop = s;
      }
    }
  }
}

function reconstruct(net, st, k, destStop, q, totalCost) {
  const S = net.S;
  const legs = [];
  let s = destStop, r = k;
  legs.push({ type: 'egress', stop: s, m: st.egressM[s], entrance: st.egressE[s] });
  for (let guard = 0; guard < 20; guard++) {
    const li = r * S + s;
    const t = st.type[li];
    if (t === TRANSFER) {
      legs.push({ type: 'transfer', fromStop: st.from[li], toStop: s, m: st.walkM[li], arriveSec: st.time[li], transfer: st.ent[li] });
      s = st.from[li];
    } else if (t === RIDE) {
      legs.push({
        type: 'ride', pattern: st.pat[li], boardPos: st.bPos[li], alightPos: st.aPos[li],
        boardStop: st.from[li], alightStop: s, trip: st.trip[li], boardSec: st.boardT[li], waitSec: st.wait[li],
        alightSec: st.time[li], reachSec: st.time[(r - 1) * S + st.from[li]], roadBeforeSec: st.road[(r - 1) * S + st.from[li]]
      });
      s = st.from[li]; r--;
    } else if (t === ACCESS) {
      legs.push({ type: 'access', stop: s, m: st.walkM[li], entrance: st.ent[li] });
      break;
    } else break;
  }
  legs.reverse();
  return { vehicles: k, cost: totalCost, legs };
}
