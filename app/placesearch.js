// Offline place search over search-index.json, with an optional online
// Photon lookup the user starts by hand (never a request per keystroke).

const TYPE_RANK = { tempat: 0, stasiun: 1, halte: 2, jalan: 3 };
const TYPE_LABEL = { tempat: 'Tempat', stasiun: 'Stasiun', halte: 'Halte', jalan: 'Jalan', online: 'Online' };

const norm = s => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/\bjl\.?\s*/g, 'jalan ').replace(/\bgg\.?\s*/g, 'gang ').replace(/[^a-z0-9]+/g, ' ').trim();

export class PlaceSearch {
  constructor(url) {
    this.url = url;
    this.entries = null;
    this.loading = null;
  }

  load() {
    this.loading ??= fetch(this.url).then(r => r.json()).then(j => {
      this.entries = j.entries.map(([name, lat, lon, type]) => ({ name, lat: lat / 1e5, lon: lon / 1e5, type, key: norm(name), words: norm(name).split(' ') }));
    });
    return this.loading;
  }

  /** Every query word must start a word of the name (or appear inside for longer words). */
  find(query, limit = 8, near = null) {
    if (!this.entries) return [];
    const qw = norm(query).split(' ').filter(w => w && w !== 'jalan');
    if (!qw.length) return [];
    const out = [];
    for (const e of this.entries) {
      let score = 0, ok = true;
      for (const w of qw) {
        if (e.words.some(x => x.startsWith(w))) score += 2;
        else if (w.length >= 4 && e.key.includes(w)) score += 1;
        else { ok = false; break; }
      }
      if (!ok) continue;
      score -= TYPE_RANK[e.type] * 0.5 + e.name.length / 100;
      if (near) score -= Math.hypot(e.lat - near.lat, e.lon - near.lon) * 2;
      out.push({ ...e, score });
    }
    out.sort((a, b) => b.score - a.score);
    // One entry per name+type unless far apart (long streets have several).
    const seen = new Map();
    return out.filter(e => {
      const k = `${e.type}|${e.name}`;
      const prev = seen.get(k);
      if (prev && Math.hypot(prev.lat - e.lat, prev.lon - e.lon) < 0.03) return false;
      seen.set(k, e);
      return true;
    }).slice(0, limit);
  }

  async online(query, photonUrl, bbox) {
    if (!photonUrl) return [];
    const u = new URL(photonUrl);
    u.searchParams.set('q', query);
    u.searchParams.set('limit', '6');
    u.searchParams.set('lang', 'default');
    if (bbox) u.searchParams.set('bbox', [bbox.west, bbox.south, bbox.east, bbox.north].join(','));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(u, { signal: ctrl.signal });
      const j = await res.json();
      return j.features.map(f => {
        const p = f.properties;
        const name = [p.name, p.street, p.district ?? p.city].filter(Boolean).join(', ');
        return { name: name || 'Tanpa nama', lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0], type: 'online' };
      });
    } finally { clearTimeout(timer); }
  }
}

export const typeLabel = t => TYPE_LABEL[t] ?? t;
