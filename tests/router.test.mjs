// Unit tests for the search and fare engine on small hand-made networks.
// Run: node --test tests/

import test from 'node:test';
import assert from 'node:assert/strict';
import { loadNetwork } from '../router/network.mjs';
import { Planner } from '../router/plan.mjs';
import { priceItinerary, legPrice } from '../router/fares.mjs';
import { encodePolyline, decodePolyline, GridIndex, parseTime, formatTime } from '../shared/geo.mjs';
import { validate } from '../pipeline/validate-config.mjs';
import { expandEntrances } from '../shared/walkends.mjs';
import fs from 'node:fs';

// ---------------------------------------------------------------- helpers
const ROUTING = {
  walking: { speedKmh: 4.5, detourFactor: 1.3, access: { softM: 600, hardM: 1000 }, transfer: { softM: 300, hardM: 500 }, station: { softM: 800, hardM: 1500 }, walkOnlyMaxM: 1500, toleranceFactors: { sedikit: 0.7, normal: 1, banyak: 1.5 } },
  weights: { wait: 1.5, walk: 2, walkExcess: 2, transferPenaltyMin: 10, valueOfTimeRpPerMin: 200 },
  profiles: { seimbang: { label: 'Seimbang' }, 'sedikit-ganti': { label: 'x', transferPenaltyMin: 30 }, 'sedikit-jalan': { label: 'x', walk: 8 }, murah: { label: 'x', valueOfTimeRpPerMin: 20 } },
  maxVehicles: 4, closingSoonMin: 30, maxEarlyWaitMin: 60, preferredNetworkPriorityFactor: 0.8,
  train: { roadBufferFraction: 0.2, tightConnectionMin: 5 }, durationRange: { rideHighFactor: 1.2 }
};
const FARES = {
  placeholder: false, paymentMethods: { tunai: 'Tunai' }, passengerClasses: { umum: 'Umum' },
  products: {
    angkot: { name: 'Angkot', pricing: { type: 'flat' }, prices: { umum: { tunai: 5000 } }, transfer: { type: 'payEachBoarding' } },
    mjt: { name: 'MJT', pricing: { type: 'flat' }, prices: { umum: { tunai: 4000 } }, transfer: { type: 'timeWindow', windowMin: 120, products: ['mjt'] } },
    ka: { name: 'KA', pricing: { type: 'flat' }, prices: { umum: { tunai: 5000 } }, transfer: { type: 'payEachBoarding' } }
  }
};

// Points along a west–east line at Bandung's latitude; ~111 m per 0.001° lon.
const LAT = -6.91;
const pt = x => [LAT, 107.60 + x * 0.001];

/**
 * Builds a network.json-shaped object. stops: [[lat, lon, kind]];
 * patterns: [{ route, stops, cumSec, flags?, network?, headway?, first?, last?, timetable?, continuesRoute?, continueFrom? }]
 */
function makeNet({ stops, patterns, routes, networks, stations = [], timetables = [], transfers = null, overrides = [] }) {
  const P = patterns;
  const offset = [0];
  for (const p of P) offset.push(offset.at(-1) + p.stops.length);
  const t = transfers ?? { offset: new Array(stops.length + 1).fill(0), to: [], walkM: [] };
  return {
    schemaVersion: 1, routing: ROUTING,
    networks: networks ?? [{ id: 'angkot', name: 'Angkot', mode: 'angkot', fareProduct: 'angkot', priority: 1 }],
    routes: routes ?? P.map((p, i) => ({ id: `r${i}`, name: `Rute ${i}`, network: 0 })),
    stops: { lat: stops.map(s => Math.round(s[0] * 1e6)), lon: stops.map(s => Math.round(s[1] * 1e6)), kind: stops.map(s => s[2] ?? 0), name: stops.map((_, i) => i), osm: stops.map(() => 0) },
    names: stops.map((_, i) => `S${i}`),
    stations, timetables,
    patterns: {
      route: P.map((p, i) => p.route ?? i),
      continuesRoute: P.map(p => p.continuesRoute ?? -1), continueFrom: P.map(p => p.continueFrom ?? -1),
      timetable: P.map(p => p.timetable ?? -1),
      headwaySec: P.map(p => (p.headway ?? 10) * 60), firstSec: P.map(p => parseTime(p.first ?? '05:00')), lastSec: P.map(p => parseTime(p.last ?? '21:00')),
      priority: P.map(p => (p.priority ?? 1) * 1000), terminalDwellSec: P.map(() => 0), detour: P.map(p => p.detour ?? 0),
      offset, stops: P.flatMap(p => p.stops), cumSec: P.flatMap(p => p.cumSec),
      cumM: P.flatMap(p => p.cumM ?? p.cumSec.map(s => s * 5)),
      flags: P.flatMap(p => p.flags ?? p.stops.map((_, i) => (i < p.stops.length - 1 ? 1 : 0) | (i > 0 ? 2 : 0)))
    },
    transfers: t, overrides
  };
}
const plan = (json, from, to, time = '08:00', fares = FARES, prefs = {}) =>
  new Planner(loadNetwork(json), fares).plan({ from: { lat: from[0], lon: from[1] }, to: { lat: to[0], lon: to[1] }, timeSec: parseTime(time), date: '2026-12-15', prefs });

// ---------------------------------------------------------------- fares
test('fares: MJT boardings within 120 min of first payment are free, later ones pay', () => {
  const legs = [{ product: 'mjt', boardSec: 8 * 3600, km: 5 }, { product: 'mjt', boardSec: 9 * 3600, km: 5 }, { product: 'mjt', boardSec: 10 * 3600 + 60, km: 5 }];
  const r = priceItinerary(FARES, legs);
  assert.deepEqual(r.legs.map(l => l.amount), [4000, 0, 4000]);
  assert.equal(r.legs[1].free, true);
  assert.equal(r.total, 8000);
});

test('fares: angkot pays on every boarding; MJT window does not cover angkot', () => {
  const r = priceItinerary(FARES, [{ product: 'mjt', boardSec: 0, km: 3 }, { product: 'angkot', boardSec: 600, km: 2 }, { product: 'angkot', boardSec: 1200, km: 2 }]);
  assert.deepEqual(r.legs.map(l => l.amount), [4000, 5000, 5000]);
});

test('fares: distance pricing with base km, per km, min, max and rounding', () => {
  const prod = { pricing: { type: 'distance', baseKm: 3, perKm: 1000, min: 4000, max: 10000, roundTo: 1000 }, prices: { umum: { tunai: 3000 } } };
  assert.equal(legPrice(prod, { km: 2 }).amount, 4000);   // base 3000 -> min 4000
  assert.equal(legPrice(prod, { km: 5.2 }).amount, 6000);  // 3000 + 2200 = 5200 -> 6000
  assert.equal(legPrice(prod, { km: 30 }).amount, 10000);  // capped
});

test('fares: distance bands (angkot: 3000 to 1.5 km, 4000 to 2 km, +1000 per started km)', () => {
  const prod = { pricing: { type: 'distanceBands', bands: [{ upToKm: 1.5, add: 0 }, { upToKm: 2, add: 1000 }], thenPerKm: 1000, max: 20000 }, prices: { umum: { tunai: 3000 } } };
  const at = km => legPrice(prod, { km }).amount;
  assert.deepEqual([0.5, 1.5, 1.6, 2, 2.1, 3, 3.1, 8].map(at), [3000, 3000, 4000, 4000, 5000, 5000, 6000, 10000]);
  assert.equal(at(40), 20000);
});

test('fares: train fare by run and zone (Commuter Line Garut and Bandung Raya, fares.json)', async () => {
  const fares = JSON.parse(await import('node:fs').then(fs => fs.readFileSync(new URL('../config/fares.json', import.meta.url), 'utf8')));
  const C = 'purwakarta ciganea sukatani plered cikadongdong rendeh maswati sasaksaat cilame padalarang gadobangkong cimahi cimindi ciroyom bandung cikudapateuh kiaracondong gedebage cimekar rancaekek haurpugur cicalengka nagreg leles karangsari leuwigoong cibatu pasirjengkol wanaraja garut'.split(' ');
  const run = (a, b) => C.slice(C.indexOf(a), C.indexOf(b) + 1);
  const price = (prod, serves, from, to) => legPrice(fares.products[prod], { method: 'nontunai', stations: run(from, to), serves }).amount;
  const toPwk = run('purwakarta', 'garut'), toPdl = run('padalarang', 'garut');
  assert.equal(price('commuter-line-garut', toPdl, 'wanaraja', 'garut'), 6000);      // inside the zone
  assert.equal(price('commuter-line-garut', toPdl, 'cibatu', 'garut'), 6000);
  assert.equal(price('commuter-line-garut', toPdl, 'bandung', 'cibatu'), 7000);      // Padalarang run
  assert.equal(price('commuter-line-garut', toPwk, 'bandung', 'cibatu'), 8000);      // Purwakarta run, same O-D
  assert.equal(price('commuter-line-garut', toPdl, 'bandung', 'garut'), 13000);      // out through the zone
  assert.equal(price('commuter-line-garut', toPwk, 'purwakarta', 'garut'), 14000);
  const B = run('padalarang', 'cicalengka'), BP = run('purwakarta', 'cicalengka');
  assert.equal(price('commuter-line-bandung-raya', B, 'bandung', 'kiaracondong'), 5000);
  assert.equal(price('commuter-line-bandung-raya', BP, 'bandung', 'kiaracondong'), 7000);
  const S = 'cipatat cipeuyeum ciranjang cianjur cibeber lampegan cireungas gandasoli sukabumi'.split(' ');
  const sil = (a, b) => legPrice(fares.products.siliwangi, { method: 'nontunai', stations: S.slice(S.indexOf(a), S.indexOf(b) + 1), serves: S }).amount;
  assert.equal(sil('cipatat', 'cianjur'), 2000);
  assert.equal(sil('cianjur', 'sukabumi'), 3000);
  assert.equal(sil('cibeber', 'gandasoli'), 3000);
  assert.equal(sil('ciranjang', 'cibeber'), 5000);
  assert.equal(sil('cipatat', 'sukabumi'), 5000);
});

test('fares: KAI tickets note replaces "only non-cash"; cash for lansia only', async () => {
  const fares = JSON.parse(await import('node:fs').then(fs => fs.readFileSync(new URL('../config/fares.json', import.meta.url), 'utf8')));
  const leg = { product: 'commuter-line-bandung-raya', boardSec: 0, km: 10, stations: ['bandung', 'kiaracondong'], serves: ['padalarang', 'cicalengka'] };
  const umum = priceItinerary(fares, [leg], { cls: 'umum', method: 'tunai' });
  assert.equal(umum.total, 5000);
  assert.match(umum.legs[0].note, /Access by KAI/);
  assert.doesNotMatch(umum.legs[0].note, /hanya Non-tunai/);
  const lansia = legPrice(fares.products['commuter-line-bandung-raya'], { cls: 'lansia', method: 'tunai', stations: leg.stations, serves: leg.serves });
  assert.equal(lansia.methodFallback, false);
});

test('fares: missing passenger class falls back to the default class', () => {
  const prod = { pricing: { type: 'flat' }, defaultClass: 'umum', prices: { umum: { tunai: 5000 } } };
  const r = legPrice(prod, { cls: 'pelajar', method: 'tunai' });
  assert.equal(r.amount, 5000);
  assert.equal(r.classFallback, true);
});

test('fares: unfilled (placeholder) product gives a partial total', () => {
  const fares = { products: { ...FARES.products, ka: { ...FARES.products.ka, placeholder: true } } };
  const r = priceItinerary(fares, [{ product: 'angkot', boardSec: 0, km: 2 }, { product: 'ka', boardSec: 600, km: 20 }]);
  assert.equal(r.total, 5000);
  assert.equal(r.partial, true);
  assert.equal(r.placeholder, false);
  assert.equal(r.legs[1].placeholder, true);
  assert.equal(priceItinerary(fares, [{ product: 'ka', boardSec: 0, km: 20 }]).placeholder, true);
});

test('fares: estimate products give a range', () => {
  const fares = { products: { a: { pricing: { type: 'flat', roundTo: 1000 }, estimate: true, estimateRange: [0.8, 1.4], prices: { umum: { tunai: 5000 } }, transfer: { type: 'payEachBoarding' } } } };
  const r = priceItinerary(fares, [{ product: 'a', boardSec: 0, km: 1 }]);
  assert.equal(r.estimate, true);
  assert.ok(r.low < r.high);
});

// ---------------------------------------------------------------- search
test('search: direct ride, duration range and egress walk', () => {
  const stops = [pt(0), pt(10), pt(20)];
  const json = makeNet({ stops, patterns: [{ stops: [0, 1, 2], cumSec: [0, 300, 600] }] });
  const r = plan(json, pt(0), pt(20));
  assert.equal(r.options.length, 1);
  const o = r.options[0];
  assert.equal(o.transfers, 0);
  assert.equal(o.legs.find(l => l.type === 'ride').rideSec, 600);
  assert.ok(o.durationLowMin < o.durationHighMin);
  assert.deepEqual(o.badges.includes('Rekomendasi'), true);
});

test('search: a route cannot be boarded outside its hours; reason is given', () => {
  const stops = [pt(0), pt(10), pt(20)];
  const json = makeNet({ stops, patterns: [{ stops: [0, 1, 2], cumSec: [0, 300, 600], first: '05:00', last: '19:00' }] });
  const r = plan(json, pt(0), pt(20), '22:00');
  assert.equal(r.options.length, 0);
  assert.match(r.noRouteReason, /jam layanan/);
});

test('search: boarding near closing time is flagged hampir tutup', () => {
  const stops = [pt(0), pt(10), pt(20)];
  const json = makeNet({ stops, patterns: [{ stops: [0, 1, 2], cumSec: [0, 300, 600], last: '19:00' }] });
  const r = plan(json, pt(0), pt(20), '18:45');
  assert.ok(r.options[0].flags.includes('hampir tutup'));
});

test('search: transfer between two routes at a shared stop', () => {
  // r0: 0 -> 1 -> 2 (east); r1: 2 -> 3 (north-east). Stop 2 shared.
  const stops = [pt(0), pt(10), pt(20), [LAT + 0.02, 107.62]];
  const json = makeNet({ stops, patterns: [{ stops: [0, 1, 2], cumSec: [0, 300, 600] }, { stops: [2, 3], cumSec: [0, 400] }] });
  const r = plan(json, pt(0), stops[3]);
  const o = r.options[0];
  assert.equal(o.transfers, 1);
  assert.deepEqual(o.legs.filter(l => l.type === 'ride').map(l => l.route), ['Rute 0', 'Rute 1']);
});

test('search: never alights and reboards the same route at the same stop', () => {
  // A loop route 0 -> 1 -> 2 -> 1' where reboarding the same route at 2 would be pointless;
  // and a second pattern of the same route. Only one ride leg on that route is allowed in a row at a stop.
  const stops = [pt(0), pt(10), pt(20), pt(30)];
  const json = makeNet({
    stops,
    patterns: [{ route: 0, stops: [0, 1, 2], cumSec: [0, 300, 600] }, { route: 0, stops: [2, 3], cumSec: [0, 300] }],
    routes: [{ id: 'r0', name: 'Rute 0', network: 0 }]
  });
  const r = plan(json, pt(0), pt(30));
  // Stop 3 is only reachable by alighting route 0 at stop 2 and boarding it again there.
  assert.equal(r.options.length, 0);
  for (const o of r.options) {
    const rides = o.legs.filter(l => l.type === 'ride');
    for (let i = 1; i < rides.length; i++) {
      assert.ok(!(rides[i].routeIdx === rides[i - 1].routeIdx && rides[i].board.stop === rides[i - 1].alight.stop), 'reboarded same route at same stop');
    }
  }
});

test('search: through-running (continuesAs) is one leg with no transfer', () => {
  // P: 0 -> 1 -> 2 (terminus); Q: 2 -> 3. Through pattern: P + Q, boarding only on P's part.
  const stops = [pt(0), pt(10), pt(20), [LAT + 0.02, 107.62]];
  const json = makeNet({
    stops,
    patterns: [
      { route: 0, stops: [0, 1, 2], cumSec: [0, 300, 600] },
      { route: 1, stops: [2, 3], cumSec: [0, 400] },
      { route: 0, stops: [0, 1, 2, 3], cumSec: [0, 300, 600, 1300], continuesRoute: 1, continueFrom: 3, flags: [1, 3, 2, 2] }
    ],
    routes: [{ id: 'P', name: 'K1 arah B', network: 0 }, { id: 'Q', name: 'K1 arah A', network: 0 }]
  });
  const r = plan(json, pt(0), stops[3]);
  const best = r.options.find(o => o.badges.includes('Rekomendasi'));
  assert.equal(best.transfers, 0);
  const ride = best.legs.find(l => l.type === 'ride');
  assert.equal(ride.continuesAs, 'K1 arah A');
});

test('search: walking transfer between nearby stops of different routes', () => {
  const stops = [pt(0), pt(10), pt(12), [LAT + 0.02, 107.612]];
  const transfers = { offset: [0, 0, 1, 2, 2], to: [2, 1], walkM: [290, 290] };
  const json = makeNet({ stops, transfers, patterns: [{ stops: [0, 1], cumSec: [0, 600] }, { stops: [2, 3], cumSec: [0, 500] }] });
  const r = plan(json, pt(0), stops[3]);
  const o = r.options[0];
  assert.equal(o.transfers, 1);
  assert.ok(o.legs.some(l => l.type === 'walk' && l.kind === 'transfer' && l.m === 290));
});

test('search: train boards the first departure after the platform margin', () => {
  // Station stops 0 (A) and 1 (B); trips at 08:05 and 08:30 from A.
  const stops = [[...pt(0), 2], [...pt(100), 2]];
  const stations = [
    { key: 'a', stop: 0, name: 'Stasiun A', minBeforeDepartureMin: 5, entrances: [{ name: 'Utama', lat: pt(0)[0], lon: pt(0)[1], toPlatformMin: 2 }] },
    { key: 'b', stop: 1, name: 'Stasiun B', minBeforeDepartureMin: 5, entrances: [{ name: 'Utama', lat: pt(100)[0], lon: pt(100)[1], toPlatformMin: 2 }] }
  ];
  const timetables = [{ trips: ['101', '103'], dep: [parseTime('08:05'), parseTime('08:20'), parseTime('08:30'), parseTime('08:45')], arr: [parseTime('08:05'), parseTime('08:20'), parseTime('08:30'), parseTime('08:45')] }];
  const json = makeNet({
    stops, stations, timetables,
    networks: [{ id: 'ka', name: 'KA', mode: 'train', fareProduct: 'ka', priority: 0.5 }],
    patterns: [{ stops: [0, 1], cumSec: [0, 900], timetable: 0, flags: [5, 6] }]
  });
  // At 08:00 at the entrance: +2 min to platform +5 min margin = 08:07 > 08:05, so the 08:30 train.
  const r = plan(json, pt(0), pt(100), '08:00');
  const ride = r.options[0].legs.find(l => l.type === 'ride');
  assert.equal(ride.trip, '103');
  assert.equal(formatTime(ride.departSec), '08:30');
  assert.equal(ride.nextDepartSec, null);
  // At 07:50: 07:57 is fine for 08:05.
  const r2 = plan(json, pt(0), pt(100), '07:50');
  assert.equal(r2.options[0].legs.find(l => l.type === 'ride').trip, '101');
});

test('search: station entrances by use (entry for boarding, exit for leaving) with their own platform time', () => {
  // A: entry-only door 220 m west (3 min to platform), exit-only door 110 m east.
  // B: entry-only door 110 m east, exit-only door 330 m west (2 min to platform).
  const stops = [[...pt(0), 2], [...pt(100), 2]];
  const door = (id, use, x, min) => ({ id, name: id[0].toUpperCase() + id.slice(1), use, lat: pt(x)[0], lon: pt(x)[1], toPlatformMin: min });
  const stations = [
    { key: 'a', stop: 0, name: 'Stasiun A', minBeforeDepartureMin: 5, entrances: [door('masuk', 'entry', -2, 3), door('keluar', 'exit', 1, 1)] },
    { key: 'b', stop: 1, name: 'Stasiun B', minBeforeDepartureMin: 5, entrances: [door('masuk', 'entry', 101, 1), door('keluar', 'exit', 97, 2)] }
  ];
  const timetables = [{ trips: ['101'], dep: [parseTime('08:30'), parseTime('08:45')], arr: [parseTime('08:30'), parseTime('08:45')] }];
  const json = makeNet({
    stops, stations, timetables,
    networks: [{ id: 'ka', name: 'KA', mode: 'train', fareProduct: 'ka', priority: 0.5 }],
    patterns: [{ stops: [0, 1], cumSec: [0, 900], timetable: 0, flags: [5, 6] }]
  });
  // Start and end beside the doors that cannot be used in that direction.
  const o = plan(json, pt(1.2), pt(101), '08:00').options[0];
  const [access, ride, egress] = o.legs;
  assert.equal(access.to.name, 'Stasiun A, Masuk');
  assert.equal(access.platformSec, 180);
  assert.ok(Math.abs(access.sec - (access.m / (4.5 / 3.6) + 180)) <= 1);
  assert.equal(ride.station.entrance, 'Masuk');
  assert.equal(ride.station.exit, 'Keluar');
  assert.equal(ride.station.toPlatformSec, 180);
  assert.equal(egress.from.name, 'Stasiun B, Keluar');
  assert.equal(egress.platformSec, 120);
  // Leave in time to walk in, reach the platform and be there 5 min early.
  assert.equal(o.leaveSec, parseTime('08:25') - access.sec);
});

test('search: TMB-style road timetable boards with the stop margin and gives a late range', () => {
  // Road stops 0 (terminal), 1 (2 km on, 10 min), 2 (20 min). Departures from the terminal 08:00 and 09:00.
  const stops = [[...pt(0), 1], [...pt(18), 1], [...pt(36), 1]];
  const dep = t => [0, 600, 1200].map(c => parseTime(t) + c);
  const timetables = [{ trips: ['K3 bus 1 08:00', 'K3 bus 2 09:00'], dep: [...dep('08:00'), ...dep('09:00')], arr: [...dep('08:00'), ...dep('09:00')], marginSec: 300, origin: 'Cicaheum' }];
  const json = makeNet({
    stops, timetables,
    networks: [{ id: 'tmb', name: 'TMB', mode: 'bus', fareProduct: 'angkot', priority: 1 }],
    patterns: [{ stops: [0, 1, 2], cumSec: [0, 600, 1200], timetable: 0 }]
  });
  // At stop 1 by 08:04: the bus passes ±08:10, be there from 08:05: OK.
  const r = plan(json, pt(18), pt(36), '08:04');
  const ride = r.options[0].legs.find(l => l.type === 'ride');
  assert.equal(ride.roadTimetable, true);
  assert.equal(formatTime(ride.terminalDepartSec), '08:00');
  assert.equal(formatTime(ride.departSec), '08:10');
  assert.equal(formatTime(ride.nextTerminalDepartSec), '09:00');
  assert.equal(formatTime(ride.arriveHighSec), '08:24'); // 20 min from the terminal x 1.2
  // At 08:06 the 5-min margin is missed: the 09:00 bus.
  const r2 = plan(json, pt(18), pt(36), '08:06');
  assert.equal(formatTime(r2.options[0].legs.find(l => l.type === 'ride').terminalDepartSec), '09:00');
  assert.equal(formatTime(r2.options[0].leaveSec), '09:05');
});

test('fares: a route-level fareProduct overrides its network product', () => {
  const stops = [pt(0), pt(10), pt(20)];
  const json = makeNet({
    stops, patterns: [{ stops: [0, 1, 2], cumSec: [0, 300, 600] }],
    networks: [{ id: 'damri', name: 'DAMRI', mode: 'bus', fareProduct: 'angkot', priority: 1 }],
    routes: [{ id: 'r0', name: 'Jalur Tol', network: 0, fareProduct: 'mjt' }]
  });
  assert.equal(plan(json, pt(0), pt(20)).options[0].fare.total, 4000); // mjt price, not the network's 5000
});

test('search: avoided network is excluded', () => {
  const stops = [pt(0), pt(10), pt(20)];
  const json = makeNet({ stops, patterns: [{ stops: [0, 1, 2], cumSec: [0, 300, 600] }] });
  const r = plan(json, pt(0), pt(20), '08:00', FARES, { avoidNetworks: ['angkot'] });
  assert.equal(r.options.length, 0);
});

test('search: closeRoute override applies only on its dates', () => {
  const stops = [pt(0), pt(10), pt(20)];
  const json = makeNet({ stops, patterns: [{ stops: [0, 1, 2], cumSec: [0, 300, 600] }], overrides: [{ id: 'x', type: 'closeRoute', from: '2026-12-10', to: '2026-12-20', note: 'Tutup', patterns: [0] }] });
  const net = loadNetwork(json);
  const pl = new Planner(net, FARES);
  const q = d => pl.plan({ from: { lat: pt(0)[0], lon: pt(0)[1] }, to: { lat: pt(20)[0], lon: pt(20)[1] }, timeSec: 8 * 3600, date: d, prefs: {} });
  assert.equal(q('2026-12-15').options.length, 0);
  assert.equal(q('2026-12-21').options.length, 1);
});

test('search: walk-only offered under 1.5 km', () => {
  const stops = [pt(0), pt(10)];
  const json = makeNet({ stops, patterns: [{ stops: [0, 1], cumSec: [0, 300] }] });
  assert.ok(plan(json, pt(0), pt(5)).walkOnly);
  assert.equal(plan(json, pt(0), pt(20)).walkOnly, null);
});

test('network: newer data schema is refused with DATA_NEWER', () => {
  assert.throws(() => loadNetwork({ schemaVersion: 99 }), e => e.code === 'DATA_NEWER');
});

// ---------------------------------------------------------------- shared + config
test('geo: polyline round trip and grid radius query', () => {
  const coords = [[-6.91, 107.6], [-6.9105, 107.6012], [-6.912, 107.603]];
  const back = decodePolyline(encodePolyline(coords));
  back.forEach((c, i) => { assert.ok(Math.abs(c[0] - coords[i][0]) < 1e-5); assert.ok(Math.abs(c[1] - coords[i][1]) < 1e-5); });
  const g = new GridIndex([-6.91, -6.91, -6.95], [107.6, 107.601, 107.6]);
  const hits = [];
  g.within(-6.91, 107.6, 200, i => hits.push(i));
  assert.deepEqual(hits.sort(), [0, 1]);
});

test('validator: catches unknown fields, bad patterns and missing required', () => {
  const schema = { type: 'object', required: ['a'], properties: { a: { type: 'string', pattern: '^\\d+$' } }, additionalProperties: false };
  assert.deepEqual(validate(schema, { a: '12' }), []);
  assert.equal(validate(schema, { a: 'x' }).length, 1);
  assert.equal(validate(schema, { b: 1 }).length, 2);
});

// ------------------------------------------------------------ service quality standard
import { tripQuality } from '../router/plan.mjs';

test('trip quality: ride-time-weighted average minus deductions', () => {
  const std = { ratings: [{ id: 'emas', label: 'Emas', minScore: 85 }, { id: 'dasar', label: 'Dasar', minScore: 0 }],
    trip: { perTransfer: 5, walkFreeM: 400, walkPer100m: 1, waitFreeMin: 5, waitPerMin: 0.5 } };
  const rides = [
    { rideSec: 1800, waitSec: 240, quality: { score: 90, rating: 'emas' } },
    { rideSec: 600, waitSec: 360, quality: { score: 10, rating: 'dasar' } }
  ];
  const q = tripQuality(std, rides, 1, 900);
  // base (90·30 + 10·10)/40 = 70; transfer −5, walk (900−400)/100 = −5, wait (10−5)·0.5 = −2.5 → −3
  assert.equal(q.base, 70);
  assert.deepEqual(q.deductions, { transfer: 5, walk: 5, wait: 3 });
  assert.equal(q.score, 57);
  assert.equal(q.rating, 'dasar');
});

test('trip quality: null when a service is unrated or there is no standard', () => {
  assert.equal(tripQuality(null, [{ rideSec: 60, quality: { score: 50 } }], 0, 0), null);
  assert.equal(tripQuality({ ratings: [], trip: {} }, [{ rideSec: 60, quality: null }], 0, 0), null);
});

test('quality guideline lists every element and its points from quality.json', async () => {
  const fs = await import('node:fs');
  const q = JSON.parse(fs.readFileSync('config/quality.json', 'utf-8'));
  const doc = fs.readFileSync('docs/quality-standard.md', 'utf-8');
  for (const [id, e] of Object.entries(q.elements)) {
    const start = doc.indexOf(`| \`${id}\`:`);
    assert.ok(start >= 0, `element ${id} missing from docs/quality-standard.md`);
    const end = doc.indexOf('\n\n', start);
    const rows = doc.slice(start, end);
    const pts = [...rows.matchAll(/\| \*\*(\d+(?:\.\d+)?)\*\* \|/g)].map(m => Number(m[1]));
    assert.deepEqual(pts.slice(0, e.points.length), e.points, `points of ${id} differ between quality.json and the guideline`);
  }
});

test('leg-length priority: route with a short-ride bonus wins short rides only', () => {
  // Two parallel routes over stops at 0, 5 and 15 km. A: priority 1.2, but
  // 0.3 lower for rides up to 10 km. B: priority 1.1 at any length.
  const net = makeNet({
    stops: [pt(0), pt(45), pt(135)],
    patterns: [
      { route: 0, stops: [0, 1, 2], cumSec: [0, 600, 1800], cumM: [0, 5000, 15000], priority: 1.2 },
      { route: 1, stops: [0, 1, 2], cumSec: [0, 600, 1800], cumM: [0, 5000, 15000], priority: 1.1 }
    ],
    routes: [
      { id: 'a', name: 'A', network: 0, lengthPriority: [[10, -0.3], [null, 0]] },
      { id: 'b', name: 'B', network: 0 }
    ]
  });
  const top = r => r.options[0].legs.find(l => l.type === 'ride').route;
  assert.equal(top(plan(net, pt(0), pt(45))), 'A');
  assert.equal(top(plan(net, pt(0), pt(135))), 'B');
});

test('stations: street points with fare gates expand to one entrance per usable pair', () => {
  // Gate 100 m north of the street point: 100 × 1.3 / 1.25 m/s = 104 s ≈ 1.7 min unpaid walk.
  const st = {
    key: 'x', name: 'Stasiun X',
    gates: [
      { id: 'g-masuk', name: 'Gerbang masuk', use: 'entry', lat: -6.9091, lon: 107.6, toPlatformMin: 2 },
      { id: 'g-keluar', name: 'Gerbang keluar', use: 'exit', lat: -6.9091, lon: 107.6, toPlatformMin: 1 },
      { id: 'g-lama', name: 'Gerbang lama', use: 'both', lat: -6.9091, lon: 107.6 }
    ],
    entrances: [
      { id: 'jalan', name: 'Pintu jalan', lat: -6.91, lon: 107.6, gates: [{ id: 'g-masuk' }, { id: 'g-keluar', min: 3 }] },
      { id: 'parkir', name: 'Pintu parkir', use: 'entry', lat: -6.91, lon: 107.6, gates: [{ id: 'g-keluar' }] },
      { id: 'samping', name: 'Pintu samping', lat: -6.91, lon: 107.601, toPlatformMin: 4 }
    ]
  };
  const { entrances, problems } = expandEntrances(st, { speedKmh: 4.5, detourFactor: 1.3 });
  const byId = Object.fromEntries(entrances.map(e => [e.id, e]));
  assert.deepEqual(Object.keys(byId).sort(), ['jalan>g-keluar', 'jalan>g-masuk', 'samping']);
  assert.equal(byId['jalan>g-masuk'].use, 'entry');
  assert.equal(byId['jalan>g-masuk'].toPlatformMin, 3.7); // 1.7 unpaid + 2
  assert.equal(byId['jalan>g-keluar'].toPlatformMin, 4); // min 3 given + 1
  assert.equal(byId['jalan>g-keluar'].use, 'exit');
  assert.equal(byId['jalan>g-keluar'].walkId, 'jalan');
  assert.equal(byId['jalan>g-masuk'].gate.name, 'Gerbang masuk');
  assert.equal(byId.samping.gate, null);
  assert.ok(problems.some(p => /parkir/.test(p))); // entry point to an exit gate: unusable
  assert.ok(problems.some(p => /g-lama/.test(p))); // gate no entrance leads to
  // The schema accepts this shape.
  const schema = JSON.parse(fs.readFileSync('config/schemas/stations.schema.json', 'utf-8'));
  const { key, ...cfg } = st;
  assert.deepEqual(validate(schema, { stations: { x: cfg } }), []);
});

test('overrides: a weekly shortTurn runs the route only between two stops on its days', () => {
  // Route 0: stops 0-1-2. Pattern 1 is its Sunday copy cut to 1-2 (built as a detour pattern).
  const stops = [pt(0), pt(20), pt(40)].map(p => [...p, 1]);
  const json = makeNet({
    stops,
    patterns: [
      { route: 0, stops: [0, 1, 2], cumSec: [0, 300, 600] },
      { route: 0, stops: [1, 2], cumSec: [0, 300], detour: 1 }
    ],
    routes: [{ id: 'k3', name: 'Koridor 3', network: 0 }],
    overrides: [{ id: 'minggu', type: 'shortTurn', from: null, to: null, days: ['sun'], note: 'Minggu hanya 1-2', patterns: [0], detourPatterns: [1] }]
  });
  const ride = (from, to, date) => new Planner(loadNetwork(json), FARES)
    .plan({ from: { lat: pt(from)[0], lon: pt(from)[1] }, to: { lat: pt(to)[0], lon: pt(to)[1] }, timeSec: parseTime('08:00'), date, prefs: {} })
    .options.flatMap(o => o.legs).find(l => l.type === 'ride');
  // Monday 28 Dec 2026: the full route from stop 0.
  assert.equal(ride(0, 40, '2026-12-28').board.stop, 0);
  // Sunday 27 Dec 2026: nothing boards at stop 0; from stop 1 the short route runs, with the note.
  const sun = ride(0, 40, '2026-12-27');
  assert.ok(!sun || sun.board.stop === 1);
  const sun1 = ride(20, 40, '2026-12-27');
  assert.equal(sun1.pattern, 1);
  assert.deepEqual(sun1.notes, ['Minggu hanya 1-2']);
});
