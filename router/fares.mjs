// Fare rule engine: prices finished itineraries leg by leg, keeping state for
// open transfer windows. New rule types go here as new pricing / transfer
// types, each with a test.

const roundUp = (v, step) => step > 0 ? Math.ceil(v / step) * step : v;

function priceRow(product, cls) {
  const row = product.prices[cls] ?? product.prices[product.defaultClass ?? 'umum'] ?? Object.values(product.prices)[0] ?? {};
  return { row, classFallback: !product.prices[cls] };
}

/** Base price of one leg for a product, ignoring transfer rules. */
export function legPrice(product, { cls = 'umum', method = 'tunai', km = 0, fromStation = null, toStation = null, stations = null, serves = null } = {}) {
  const { row, classFallback } = priceRow(product, cls);
  let base = row[method];
  const methodFallback = base === undefined;
  if (methodFallback) base = Object.values(row)[0] ?? 0;
  let amount = base;
  const pr = product.pricing;
  if (pr.type === 'distance') {
    amount = base + (pr.perKm ?? 0) * Math.max(0, km - (pr.baseKm ?? 0));
    if (pr.min) amount = Math.max(pr.min, amount);
    if (pr.max) amount = Math.min(pr.max, amount);
    amount = roundUp(amount, pr.roundTo ?? 0);
  } else if (pr.type === 'distanceBands') {
    // Base price covers the first band; each later band adds its amount; past the
    // last band, perKm for every started km. E.g. bands [{upToKm 1.5, add 0},
    // {upToKm 2, add 1000}], thenPerKm 1000: 1.5 km 3000, 2 km 4000, 2.1-3 km 5000.
    const bands = pr.bands;
    const band = bands.find(b => km <= b.upToKm + 1e-9);
    if (band) amount = base + band.add;
    else {
      const last = bands[bands.length - 1];
      amount = base + last.add + (pr.thenPerKm ?? 0) * Math.ceil(km - last.upToKm - 1e-9);
    }
    if (pr.min) amount = Math.max(pr.min, amount);
    if (pr.max) amount = Math.min(pr.max, amount);
  } else if (pr.type === 'trainService') {
    // Train fare set by the run the passenger boards, plus zones. The base price
    // is the default run; services[] replace it for runs serving a station (e.g.
    // Purwakarta runs). A ride wholly inside a zone pays only the zone price; a
    // ride passing through a zone and out of it (2+ of its stations) pays the run
    // price plus the zone price. Zone prices ignore passenger class.
    const svc = (pr.services ?? []).find(s => serves?.includes(s.ifTrainServes));
    const main = svc ? svc.price : base;
    const ride = stations ?? [fromStation, toStation].filter(Boolean);
    let inside = null, zoneSum = 0;
    for (const z of pr.zones ?? []) {
      const n = ride.filter(s => z.stations.includes(s)).length;
      if (ride.length >= 2 && n === ride.length) { inside = z; break; }
      if (n >= 2) zoneSum += z.price;
    }
    amount = inside ? inside.price : main + zoneSum;
  } else if (pr.type === 'stationTable') {
    const t = pr.table;
    const v = t[fromStation]?.[toStation] ?? t[toStation]?.[fromStation];
    if (v !== undefined) amount = v;
  }
  return { amount, classFallback, methodFallback, usedMethod: methodFallback ? Object.keys(row)[0] : method };
}

/** Cheap per-leg estimate used inside the search (default class, no windows). */
export function estimateLeg(product, km, serves = null) {
  if (!product) return 0;
  return legPrice(product, { cls: product.defaultClass ?? 'umum', method: Object.keys(Object.values(product.prices)[0] ?? {})[0], km, serves }).amount;
}

/**
 * Prices an itinerary.
 * legs: [{ product (id), boardSec, km, fromStation, toStation, stations (ride, in order), serves (train run) }]
 * Returns { total, low, high, estimate, placeholder, partial, legs: [{ amount, low, high, free, estimate, placeholder, note }] }
 */
export function priceItinerary(fares, legs, { cls = 'umum', method = 'tunai' } = {}) {
  const windows = []; // { products: Set, openedAt, windowSec }
  let total = 0, low = 0, high = 0, estimate = false, placeholderLegs = 0;
  const out = [];
  for (const leg of legs) {
    const product = fares.products[leg.product];
    if (!product) { out.push({ amount: 0, low: 0, high: 0, free: false, estimate: true, note: 'Tarif tidak diketahui' }); estimate = true; continue; }
    const open = windows.find(w => w.products.has(leg.product) && leg.boardSec - w.openedAt <= w.windowSec);
    if (open) {
      out.push({ amount: 0, low: 0, high: 0, free: true, estimate: false, note: `Gratis (dalam ${Math.round(open.windowSec / 60)} menit sejak bayar pertama)` });
      continue;
    }
    if (product.placeholder) {
      // Not filled in by TfB yet: no amount, but the leg still opens its transfer window.
      out.push({ amount: 0, low: 0, high: 0, free: false, estimate: false, placeholder: true, note: 'Tarif belum tersedia' });
      placeholderLegs++;
      if (product.transfer?.type === 'timeWindow') windows.push({ products: new Set(product.transfer.products), openedAt: leg.boardSec, windowSec: product.transfer.windowMin * 60 });
      continue;
    }
    const p = legPrice(product, { cls, method, km: leg.km, fromStation: leg.fromStation, toStation: leg.toStation, stations: leg.stations, serves: leg.serves });
    let l = p.amount, h = p.amount;
    if (product.estimate) {
      const [a, b] = product.estimateRange ?? [1, 1];
      const step = product.pricing.roundTo ?? 500;
      l = roundUp(p.amount * a, step); h = roundUp(p.amount * b, step);
      estimate = true;
    }
    total += p.amount; low += l; high += h;
    const notes = [];
    if (p.classFallback) notes.push('kelas penumpang tidak tersedia, dipakai tarif umum');
    // ticketNote (e.g. KAI: tickets in the Access by KAI app) replaces the generic "only <method>" note.
    if (p.methodFallback && !product.ticketNote) notes.push(`hanya ${fares.paymentMethods?.[p.usedMethod] ?? p.usedMethod}`);
    if (product.ticketNote) notes.push(product.ticketNote);
    out.push({ amount: p.amount, low: l, high: h, free: false, estimate: !!product.estimate, note: notes.join('; ') });
    if (product.transfer?.type === 'timeWindow') {
      windows.push({ products: new Set(product.transfer.products), openedAt: leg.boardSec, windowSec: product.transfer.windowMin * 60 });
    }
  }
  // placeholder: every leg unknown; partial: some legs unknown (total covers the known ones).
  const allUnknown = !!fares.placeholder || (legs.length > 0 && placeholderLegs === legs.length);
  return { total, low, high, estimate, placeholder: allUnknown, partial: !allUnknown && placeholderLegs > 0, legs: out };
}
