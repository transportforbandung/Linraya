// End points of a walk at a stop, shared by the build (walking transfers) and
// tools/fill-ors-cache.mjs (so both use the same cache keys).
//
// A road stop has one end point: itself, keyed by its OSM node. A station has
// one per entrance it can be used through: walking away from a station (after
// alighting) starts at an exit, walking to it (to board) ends at an entry.
// `e` is the entrance index (-1 for a road stop); platSec is the time between
// that entrance and the platform.

/** dir 'out': leaving the stop on foot; 'in': arriving at it. */
export function walkEnds(stop, station, dir) {
  if (!station) return [{ lat: stop.lat, lon: stop.lon, key: String(stop.osm ?? 0), e: -1, platSec: 0 }];
  const ok = dir === 'out' ? u => u !== 'entry' : u => u !== 'exit';
  const out = [];
  station.entrances.forEach((en, e) => {
    // walkId: the street point; one cache entry however many gates it leads to.
    if (ok(en.use ?? 'both')) out.push({ lat: en.lat, lon: en.lon, key: `st:${station.key}:${en.walkId ?? en.id}`, e, platSec: (en.toPlatformMin ?? 0) * 60 });
  });
  return out;
}

const R = 6371008.8;
function dist(a, b) {
  const k = Math.PI / 180, dLat = (b.lat - a.lat) * k, dLon = (b.lon - a.lon) * k;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * k) * Math.cos(b.lat * k) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
/** Directions both a and b allow ('entry' | 'exit' | 'both'), or null. */
const bothUse = (a, b) => a === 'both' ? b : b === 'both' || a === b ? a : null;

/**
 * Flattens a station from config/stations.json into the entrance list the
 * router uses. An entrance (street point, open to the public) without `gates`
 * is used as is. One with `gates` becomes one entrance per gate it leads to
 * (fare gate between the unpaid and paid areas), usable in the directions both
 * allow; its toPlatformMin = walk street point -> gate (`min`, else distance ×
 * detourFactor at walking speed) + the gate's toPlatformMin.
 * Returns { entrances, problems: [text] }.
 */
export function expandEntrances(st, walking) {
  const speed = (walking?.speedKmh ?? 4.5) / 3.6, detour = walking?.detourFactor ?? 1.3;
  const gateById = new Map((st.gates ?? []).map(g => [g.id, g]));
  const used = new Set(), problems = [], entrances = [];
  for (const e of st.entrances ?? []) {
    const eUse = e.use ?? 'both';
    if (!e.gates?.length) {
      entrances.push({ id: e.id, walkId: e.id, name: e.name, use: eUse, lat: e.lat, lon: e.lon, toPlatformMin: e.toPlatformMin ?? 0, gate: null });
      continue;
    }
    if (e.toPlatformMin != null) problems.push(`pintu ${e.id}: toPlatformMin diabaikan karena ada gates (waktu dari gerbang)`);
    for (const ref of e.gates) {
      const g = gateById.get(ref.id);
      if (!g) { problems.push(`pintu ${e.id}: gerbang "${ref.id}" tidak ada di gates`); continue; }
      used.add(g.id);
      const use = bothUse(eUse, g.use ?? 'both');
      if (!use) { problems.push(`pintu ${e.id} (${eUse}) dan gerbang ${g.id} (${g.use}) tidak bisa dipakai ke arah yang sama`); continue; }
      const m = dist(e, g) * detour;
      const unpaidMin = ref.min ?? m / speed / 60;
      entrances.push({
        id: `${e.id}>${g.id}`, walkId: e.id, name: e.name, use, lat: e.lat, lon: e.lon,
        toPlatformMin: Math.round((unpaidMin + (g.toPlatformMin ?? 0)) * 10) / 10,
        gate: { id: g.id, name: g.name, lat: g.lat, lon: g.lon, m: Math.round(m), min: Math.round(unpaidMin * 10) / 10 }
      });
    }
  }
  for (const g of st.gates ?? []) if (!used.has(g.id)) problems.push(`gerbang ${g.id} tidak dipakai pintu mana pun`);
  return { entrances, problems };
}

/** Cache key of a walk between two end points. */
export const walkKey = (a, b) => `${a.key}-${b.key}`;
