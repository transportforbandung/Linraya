// Geometry helpers shared by the pipeline (Node) and the router (browser worker).
// Plain ES module, no dependencies.

const R = 6371008.8; // mean Earth radius, metres
const RAD = Math.PI / 180;

/** Great-circle distance in metres. */
export function haversine(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * RAD;
  const dLon = (lon2 - lon1) * RAD;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * Fast planar distance in metres, good to well under 1 % over the few
 * kilometres used for walking. `cosLat` is cos(latitude) of the area.
 */
export function fastDist(lat1, lon1, lat2, lon2, cosLat) {
  const dy = (lat2 - lat1) * RAD * R;
  const dx = (lon2 - lon1) * RAD * R * cosLat;
  return Math.sqrt(dx * dx + dy * dy);
}

/** Metres per degree of latitude / longitude at a given latitude. */
export function metresPerDegree(lat) {
  return { lat: RAD * R, lon: RAD * R * Math.cos(lat * RAD) };
}

/**
 * Projects point P onto segment AB in a local planar frame.
 * Returns { t (0..1 along AB), dist (metres from P to the projection) }.
 */
export function projectOnSegment(pLat, pLon, aLat, aLon, bLat, bLon) {
  const m = metresPerDegree(aLat);
  const ax = 0, ay = 0;
  const bx = (bLon - aLon) * m.lon, by = (bLat - aLat) * m.lat;
  const px = (pLon - aLon) * m.lon, py = (pLat - aLat) * m.lat;
  const len2 = bx * bx + by * by;
  let t = len2 > 0 ? ((px - ax) * bx + (py - ay) * by) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const qx = ax + t * bx, qy = ay + t * by;
  return { t, dist: Math.hypot(px - qx, py - qy) };
}

/**
 * Uniform grid index over points for radius queries.
 * Works in both Node and the browser; cells are ~cellM metres.
 */
export class GridIndex {
  constructor(lats, lons, cellM = 250) {
    this.lats = lats;
    this.lons = lons;
    let sum = 0;
    for (let i = 0; i < lats.length; i++) sum += lats[i];
    this.lat0 = lats.length ? sum / lats.length : 0;
    this.cosLat = Math.cos(this.lat0 * RAD);
    this.cellLat = cellM / (RAD * R);
    this.cellLon = cellM / (RAD * R * this.cosLat);
    this.cells = new Map();
    for (let i = 0; i < lats.length; i++) {
      const k = this.key(lats[i], lons[i]);
      let c = this.cells.get(k);
      if (!c) this.cells.set(k, (c = []));
      c.push(i);
    }
  }
  key(lat, lon) {
    return Math.floor(lat / this.cellLat) * 100000 + Math.floor(lon / this.cellLon);
  }
  /** Calls fn(index, distanceM) for every point within radiusM of (lat, lon). */
  within(lat, lon, radiusM, fn) {
    const ry = Math.ceil(radiusM / (this.cellLat * RAD * R));
    const cy = Math.floor(lat / this.cellLat), cx = Math.floor(lon / this.cellLon);
    for (let y = cy - ry; y <= cy + ry; y++) {
      for (let x = cx - ry; x <= cx + ry; x++) {
        const c = this.cells.get(y * 100000 + x);
        if (!c) continue;
        for (const i of c) {
          const d = fastDist(lat, lon, this.lats[i], this.lons[i], this.cosLat);
          if (d <= radiusM) fn(i, d);
        }
      }
    }
  }
}

/** Douglas–Peucker simplification on [lat, lon] pairs; toleranceM in metres. */
export function simplify(coords, toleranceM) {
  if (coords.length <= 2) return coords.slice();
  const keep = new Uint8Array(coords.length);
  keep[0] = keep[coords.length - 1] = 1;
  const stack = [[0, coords.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let maxD = -1, idx = -1;
    for (let i = a + 1; i < b; i++) {
      const { dist } = projectOnSegment(coords[i][0], coords[i][1], coords[a][0], coords[a][1], coords[b][0], coords[b][1]);
      if (dist > maxD) { maxD = dist; idx = i; }
    }
    if (maxD > toleranceM) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  return coords.filter((_, i) => keep[i]);
}

/** Google encoded polyline (precision 5) for [lat, lon] pairs. */
export function encodePolyline(coords) {
  let out = '', pLat = 0, pLon = 0;
  const enc = v => {
    v = v < 0 ? ~(v << 1) : v << 1;
    let s = '';
    while (v >= 0x20) { s += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; }
    return s + String.fromCharCode(v + 63);
  };
  for (const [lat, lon] of coords) {
    const iLat = Math.round(lat * 1e5), iLon = Math.round(lon * 1e5);
    out += enc(iLat - pLat) + enc(iLon - pLon);
    pLat = iLat; pLon = iLon;
  }
  return out;
}

/** Decodes a precision-5 polyline into [lat, lon] pairs. */
export function decodePolyline(str) {
  const coords = [];
  let i = 0, lat = 0, lon = 0;
  const dec = () => {
    let r = 0, s = 0, b;
    do { b = str.charCodeAt(i++) - 63; r |= (b & 0x1f) << s; s += 5; } while (b >= 0x20);
    return r & 1 ? ~(r >> 1) : r >> 1;
  };
  while (i < str.length) {
    lat += dec(); lon += dec();
    coords.push([lat / 1e5, lon / 1e5]);
  }
  return coords;
}

/** "HH:MM" or "HH:MM:SS" (may pass 24:00) -> seconds after midnight. */
export function parseTime(s) {
  const [h, m, sec] = String(s).split(':').map(Number);
  return h * 3600 + (m || 0) * 60 + (sec || 0);
}

/** Seconds after midnight -> "HH:MM" (wraps past 24:00). */
export function formatTime(sec) {
  const s = ((Math.round(sec / 60) * 60) % 86400 + 86400) % 86400;
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}`;
}
