// Walking paths for the map, requested only when the user opens an option.
// Chain: FOSSGIS OSRM foot -> FOSSGIS Valhalla pedestrian -> dashed straight line.
// At most 1 request per second; results cached in Cache Storage by rounded coordinates.

const OSRM = 'https://routing.openstreetmap.de/routed-foot/route/v1/foot/';
const VALHALLA = 'https://valhalla1.openstreetmap.de/route';
const CACHE = 'linraya-walk-v1';
const TIMEOUT_MS = 3000;

let last = 0;
async function slot() {
  const wait = Math.max(0, last + 1000 - Date.now());
  last = Date.now() + wait;
  if (wait) await new Promise(r => setTimeout(r, wait));
}

async function timed(url, init) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try { return await fetch(url, { ...init, signal: ctrl.signal }); } finally { clearTimeout(t); }
}

function decode6(str) {
  const out = []; let i = 0, lat = 0, lon = 0;
  const dec = () => { let r = 0, s = 0, b; do { b = str.charCodeAt(i++) - 63; r |= (b & 0x1f) << s; s += 5; } while (b >= 0x20); return r & 1 ? ~(r >> 1) : r >> 1; };
  while (i < str.length) { lat += dec(); lon += dec(); out.push([lon / 1e6, lat / 1e6]); }
  return out;
}

const r4 = v => v.toFixed(4);

/** Returns { coords: [[lon,lat]...], source: 'osrm'|'valhalla'|'line' }. */
export async function walkPath(a, b) {
  const key = `https://linraya.invalid/walk/${r4(a.lat)},${r4(a.lon)};${r4(b.lat)},${r4(b.lon)}`;
  let cache = null;
  try { cache = await caches.open(CACHE); const hit = await cache.match(key); if (hit) return hit.json(); } catch { /* no Cache Storage */ }
  const store = async v => { try { await cache?.put(key, new Response(JSON.stringify(v))); } catch { /* ignore */ } return v; };

  try {
    await slot();
    const res = await timed(`${OSRM}${a.lon},${a.lat};${b.lon},${b.lat}?overview=full&geometries=geojson`);
    if (res.ok) {
      const j = await res.json();
      if (j.routes?.[0]) return store({ coords: j.routes[0].geometry.coordinates, source: 'osrm', m: j.routes[0].distance });
    }
  } catch { /* next */ }
  try {
    await slot();
    const body = { locations: [{ lat: a.lat, lon: a.lon }, { lat: b.lat, lon: b.lon }], costing: 'pedestrian', units: 'kilometers' };
    const res = await timed(`${VALHALLA}?json=${encodeURIComponent(JSON.stringify(body))}`);
    if (res.ok) {
      const j = await res.json();
      const shape = j.trip?.legs?.[0]?.shape;
      if (shape) return store({ coords: decode6(shape), source: 'valhalla', m: j.trip.summary.length * 1000 });
    }
  } catch { /* next */ }
  return { coords: [[a.lon, a.lat], [b.lon, b.lat]], source: 'line' };
}
