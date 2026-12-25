// Linraya app: map, origin/destination input, route list and step-by-step
// instructions. Routing runs in router/worker.js; this file only renders.
// Layout and look follow the legacy Linraya (Vue) design: header, sidebar
// with search form and an accordion of route options, map with a
// "Pilih sebagai asal / tujuan" menu.

import { decodePolyline, formatTime } from './shared/geo.mjs';
import { PlaceSearch, typeLabel } from './placesearch.js';
import { walkPath } from './walkpath.js';

const APP_SCHEMA = 1;
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const MODE_LABEL = { angkot: 'Angkot', minibus: 'Elf', bus: 'Bus', shuttle: 'Shuttle', train: 'Kereta' };
const MODE_ICON = { angkot: '🚐', minibus: '🚐', bus: '🚌', shuttle: '🚌', train: '🚆' };
const MODE_COLOUR = { angkot: '#448769', minibus: '#8a5a00', bus: '#1c64b0', shuttle: '#6b4fa0', train: '#223d58' };
const WIDE = () => window.innerWidth > 1024;

// ------------------------------------------------------------ storage (settings)
const store = {
  get(k, d) { try { const v = localStorage.getItem(`linraya.${k}`); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(`linraya.${k}`, JSON.stringify(v)); } catch { /* private mode */ } }
};
const prefs = Object.assign({ walking: 'normal', cls: 'umum', method: 'tunai', avoidNetworks: [], preferNetworks: [] }, store.get('prefs', {}));

// ------------------------------------------------------------ state
const state = { from: null, to: null, manifest: null, summary: null, ready: false, results: null, option: null, open: null, shapes: null, here: null };

// ------------------------------------------------------------ time in Bandung (WIB)
function nowWIB() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).map(p => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}
function chosenTime() {
  if ($('sel-when').value === 'at' && $('in-time').value) return { date: $('in-date').value || nowWIB().date, time: $('in-time').value };
  return nowWIB();
}
const toSec = hhmm => { const [h, m] = hhmm.split(':').map(Number); return h * 3600 + m * 60; };

// ------------------------------------------------------------ formatting
const rp = n => `Rp${Math.round(n).toLocaleString('id-ID')}`;
const fmtMin = m => m >= 60 ? `${Math.floor(m / 60)} jam ${m % 60} menit` : `${m} menit`;
/** Minutes the rider can stay before leaving (first train later than the search time), else 0. */
const leaveShiftMin = o => o.leaveSec > toSec(state.when.time) + 300 ? Math.round((o.leaveSec - toSec(state.when.time)) / 60) : 0;
/** Trip duration from when the rider leaves (Berangkat) to arrival. */
const fmtDur = o => {
  const d = leaveShiftMin(o), lo = o.durationLowMin - d, hi = o.durationHighMin - d;
  return lo === hi ? fmtMin(lo) : `${lo}–${fmtMin(hi)}`;
};
const fmtM = m => m >= 1000 ? `${(m / 1000).toLocaleString('id-ID', { maximumFractionDigits: 1 })} km` : `${Math.round(m / 10) * 10} m`;
function fmtFare(f) {
  if (f.placeholder) return 'Tarif belum tersedia';
  const v = f.low !== f.high ? `${rp(f.low)}–${rp(f.high).replace('Rp', '')}` : (f.total === 0 && !f.partial ? 'Gratis' : rp(f.total));
  return f.partial ? `${v} + ?` : v;
}
const legColour = l => l.colours?.[0] ?? MODE_COLOUR[l.mode] ?? '#223d58';
const routeLabel = l => l.ref && !l.route.startsWith(l.ref) ? `${l.ref} ${l.route}` : l.route;
/** Network short name (MJT, TMB, DAMRI, KAI Commuter) where networks.json gives one, else the mode name. */
const vehicleLabel = l => state.summary?.networks.find(n => n.id === l.networkId)?.shortName || MODE_LABEL[l.mode];
const shortRoute = l => l.ref ? `${vehicleLabel(l)} ${l.ref}` : vehicleLabel(l);
/** Trains: "KAI Commuter C (386)", with the train number. */
const trainLabel = l => `${shortRoute(l)} (${l.trip})`;
/** Black or white text on a hex background (YIQ), as in the legacy LegItem. */
function textOn(hex) {
  const h = String(hex).replace('#', '');
  if (h.length < 6) return '#fff';
  const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  return (r * 299 + g * 587 + b * 114) / 1000 >= 128 ? '#000' : '#fff';
}
const pill = (bg, text, cls = '') => `<span class="leg-badge ${cls}" style="background:${esc(bg)};color:${textOn(bg)}" title="${esc(text)}">${esc(text)}</span>`;

function setStatus(text, cls = '') { const s = $('status'); s.textContent = text; s.className = `status ${cls}`; }

// ------------------------------------------------------------ header
$('hamburger').onclick = () => {
  const open = !$('nav-links').classList.contains('open');
  $('nav-links').classList.toggle('open', open);
  $('hamburger').classList.toggle('active', open);
  $('hamburger').setAttribute('aria-expanded', open);
};
const closeMenu = () => { $('nav-links').classList.remove('open'); $('hamburger').classList.remove('active'); $('hamburger').setAttribute('aria-expanded', 'false'); };

// ------------------------------------------------------------ map
const map = new maplibregl.Map({
  container: 'map',
  style: 'https://tiles.openfreemap.org/styles/liberty',
  center: [107.6098, -6.9215], zoom: 13,
  attributionControl: false
});
map.addControl(new maplibregl.AttributionControl({
  compact: true,
  customAttribution: 'Rute: <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© kontributor OpenStreetMap</a>, <a href="https://transportforbandung.org" target="_blank" rel="noopener">Transport for Bandung</a> · Jalan kaki: <a href="https://routing.openstreetmap.de/about.html" target="_blank" rel="noopener">OSRM/FOSSGIS</a>'
}), 'bottom-right');
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-left');
map.addControl(new maplibregl.FullscreenControl({ container: document.querySelector('.map-container') }), 'top-left');
const mapReady = new Promise(r => map.on('load', r));
// The compact attribution opens by default; on narrow screens keep it folded (the ⓘ button opens it).
mapReady.then(() => { if (!WIDE()) document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show'); });

/** A one-button map control (GPS, coverage), styled like the zoom buttons. */
function buttonControl(label, title, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'map-ctrl-btn'; btn.innerHTML = label; btn.title = title; btn.setAttribute('aria-label', title);
  btn.onclick = ev => { ev.stopPropagation(); onClick(btn); };
  const wrap = document.createElement('div');
  wrap.className = 'maplibregl-ctrl maplibregl-ctrl-group';
  wrap.append(btn);
  return { btn, control: { onAdd: () => wrap, onRemove: () => wrap.remove() } };
}

const PIN = { from: 'icons/marker-from.svg', to: 'icons/marker-to.svg' };
const markers = {};
function setPoint(which, pt, label) {
  state[which] = pt ? { lat: pt.lat, lon: pt.lon, name: label ?? pt.name ?? `${pt.lat.toFixed(5)}, ${pt.lon.toFixed(5)}` } : null;
  $(which === 'from' ? 'in-from' : 'in-to').value = state[which]?.name ?? '';
  if (!pt) { markers[which]?.remove(); delete markers[which]; return; }
  if (!markers[which]) {
    const el = document.createElement('div');
    el.className = 'marker-pin';
    el.innerHTML = `<img src="${PIN[which]}" alt="${which === 'from' ? 'Asal' : 'Tujuan'}" draggable="false">`;
    markers[which] = new maplibregl.Marker({ element: el, anchor: 'bottom', draggable: true }).setLngLat([pt.lon, pt.lat]).addTo(map);
    markers[which].on('dragend', () => {
      const ll = markers[which].getLngLat();
      setPoint(which, { lat: ll.lat, lon: ll.lng }, `${ll.lat.toFixed(5)}, ${ll.lng.toFixed(5)}`);
      maybeSearch();
    });
  } else markers[which].setLngLat([pt.lon, pt.lat]);
}

// Map menu (legacy MapMenu): click or right-click opens "Pilih sebagai asal / tujuan".
let menuPopup = null;
function openMapMenu(lngLat) {
  menuPopup?.remove();
  const box = document.createElement('div');
  box.innerHTML = `
    <button class="pick from" data-w="from"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="10" r="3"/><path d="M12 21.7C17.3 17 20 13 20 10a8 8 0 1 0-16 0c0 3 2.7 6.9 8 11.7z"/></svg> Pilih sebagai asal</button>
    <button class="pick to" data-w="to"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="10" r="3"/><path d="M12 21.7C17.3 17 20 13 20 10a8 8 0 1 0-16 0c0 3 2.7 6.9 8 11.7z"/></svg> Pilih sebagai tujuan</button>`;
  box.onclick = ev => {
    const b = ev.target.closest('button[data-w]');
    if (!b) return;
    setPoint(b.dataset.w, { lat: lngLat.lat, lon: lngLat.lng }, `${lngLat.lat.toFixed(5)}, ${lngLat.lng.toFixed(5)}`);
    menuPopup.remove();
    maybeSearch();
  };
  menuPopup = new maplibregl.Popup({ className: 'map-menu', anchor: 'top-left', offset: 4, maxWidth: '240px', closeButton: true, closeOnClick: true })
    .setLngLat(lngLat).setDOMContent(box).addTo(map);
  menuPopup.getElement().querySelector('.maplibregl-popup-close-button')?.setAttribute('aria-label', 'Tutup');
}
map.on('click', e => openMapMenu(e.lngLat));
map.on('contextmenu', e => { e.originalEvent.preventDefault(); openMapMenu(e.lngLat); });

function clearLayers(prefix) {
  const st = map.getStyle();
  if (!st) return;
  for (const l of st.layers.filter(l => l.id.startsWith(prefix))) map.removeLayer(l.id);
  for (const s of Object.keys(st.sources).filter(s => s.startsWith(prefix))) map.removeSource(s);
}

// GPS tracking control (legacy: toggle, blue when active, centres once).
let watchId = null, userMarker = null;
const gps = buttonControl('<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="10" r="3"/><path d="M12 21.7C17.3 17 20 13 20 10a8 8 0 1 0-16 0c0 3 2.7 6.9 8 11.7z"/></svg>', 'Aktifkan pelacakan GPS', btn => {
  if (watchId !== null) return stopGps();
  if (!navigator.geolocation) return setStatus('Perangkat ini tidak mendukung lokasi.', 'warn');
  let centred = false;
  watchId = navigator.geolocation.watchPosition(p => {
    state.here = { lat: p.coords.latitude, lon: p.coords.longitude };
    const ll = [state.here.lon, state.here.lat];
    if (!userMarker) { const d = document.createElement('div'); d.className = 'user-dot'; userMarker = new maplibregl.Marker({ element: d }).setLngLat(ll).addTo(map); } else userMarker.setLngLat(ll);
    if (!centred) { map.flyTo({ center: ll, zoom: 16 }); centred = true; }
  }, () => { setStatus('Lokasi tidak bisa dibaca. Izinkan akses lokasi.', 'warn'); stopGps(); }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 });
  btn.classList.add('active'); btn.title = 'Nonaktifkan pelacakan GPS';
});
function stopGps() {
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  watchId = null; userMarker?.remove(); userMarker = null;
  gps.btn.classList.remove('active'); gps.btn.title = 'Aktifkan pelacakan GPS';
}
map.addControl(gps.control, 'top-left');

// ------------------------------------------------------------ shapes
let shapesLoading = null;
function loadShapes() {
  shapesLoading ??= fetch(state.manifest.files.shapes.path).then(r => r.json()).then(j => { state.shapes = j.patterns; });
  return shapesLoading;
}
/** Full geometry of a pattern as [lon,lat] with the vertex index of each stop. */
function patternGeometry(pi) {
  const s = state.shapes[pi];
  if (s.through) {
    // Stay-seated pattern: P's stops, then Q's from qStart (qStart = 1 when Q
    // starts at P's last stop, so that shared point appears once).
    const a = patternGeometry(s.through[0]), b = patternGeometry(s.through[1]);
    const coords = a.coords.concat(b.coords.slice(s.qStart));
    const shift = a.coords.length - s.qStart;
    return { coords, stopVertex: a.stopVertex.concat(b.stopVertex.slice(s.qStart).map(v => v + shift)) };
  }
  s._dec ??= decodePolyline(s.line).map(([lat, lon]) => [lon, lat]);
  return { coords: s._dec, stopVertex: s.stopVertex };
}

// Coverage control: lines where Linraya has route data.
const coverage = buttonControl('<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3z"/><path d="M9 3v15M15 6v15"/></svg>', 'Peta cakupan rute', async btn => {
  const on = !btn.classList.contains('active');
  btn.classList.toggle('active', on);
  await mapReady;
  if (!on) { clearLayers('cov-'); return; }
  if (!state.manifest) return;
  await loadShapes();
  const features = state.shapes.map((s, i) => s && !s.through ? { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: patternGeometry(i).coords } } : null).filter(Boolean);
  map.addSource('cov-lines', { type: 'geojson', data: { type: 'FeatureCollection', features } });
  map.addLayer({ id: 'cov-lines', type: 'line', source: 'cov-lines', paint: { 'line-color': '#00a64f', 'line-width': 2, 'line-opacity': 0.45 } });
  setStatus('Garis hijau di peta: wilayah yang sudah punya data rute. Di luar garis, Linraya belum bisa membantu.');
});
map.addControl(coverage.control, 'top-left');

// ------------------------------------------------------------ worker
const worker = new Worker('router/worker.js', { type: 'module' });
let reqId = 0;
const pending = new Map();
worker.onmessage = ({ data }) => {
  if (data.type === 'ready') onReady(data.summary);
  else if (data.type === 'error') onDataError(data);
  else if (data.type === 'result') { pending.get(data.id)?.(data); pending.delete(data.id); }
};
const planInWorker = query => new Promise(res => { const id = ++reqId; pending.set(id, res); worker.postMessage({ type: 'plan', id, query }); });

function onDataError(e) {
  if (e.code === 'DATA_NEWER') {
    // Old cached app meeting newer data: reload once to fetch the new app.
    if (!sessionStorage.getItem('linraya.reloaded')) { sessionStorage.setItem('linraya.reloaded', '1'); navigator.serviceWorker?.getRegistration().then(r => r?.update()).finally(() => location.reload()); return; }
  }
  setStatus('Data rute gagal dimuat. Periksa koneksi lalu muat ulang halaman.', 'bad');
}

async function start() {
  setStatus('Memuat data rute…');
  try {
    const manifest = await fetch('data/manifest.json', { cache: 'no-cache' }).then(r => r.json());
    if (manifest.schemaVersion > APP_SCHEMA) return onDataError({ code: 'DATA_NEWER' });
    state.manifest = manifest;
    const v = manifest.site?.startView;
    if (v && !location.search) map.jumpTo({ center: [v.lon, v.lat], zoom: v.zoom });
    worker.postMessage({ type: 'init', manifest });
  } catch {
    setStatus('Tidak bisa memuat data. Periksa koneksi internet.', 'bad');
  }
}

function onReady(summary) {
  state.summary = summary;
  state.ready = true;
  const built = new Date(state.manifest.builtAt).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
  setStatus(`Data rute diperbarui ${built}.`);
  fillSettings();
  setupPlaces();
  setTimeout(() => { loadShapes(); places.load(); }, 500);
  if (readShareLink()) runSearch();
}

// ------------------------------------------------------------ place input
const places = new PlaceSearch('');
function setupPlaces() { places.url = state.manifest?.files['search-index'].path; }
let suggestFor = null, suggestItems = [], suggestSel = -1;
async function showSuggest(which) {
  const input = $(which === 'from' ? 'in-from' : 'in-to');
  const q = input.value.trim();
  const box = $('suggest');
  suggestFor = which;
  box.style.top = `${input.offsetTop + input.offsetHeight + 2}px`;
  if (q.length < 2) { box.hidden = true; return; }
  if (!state.manifest) return;
  setupPlaces();
  await places.load();
  const c = map.getCenter();
  suggestItems = places.find(q, 8, { lat: c.lat, lon: c.lng });
  renderSuggest(q);
}
function renderSuggest(q, online = null) {
  const box = $('suggest');
  const items = online ?? suggestItems;
  suggestSel = -1;
  box.innerHTML = items.map((e, i) => `<li role="option" data-i="${i}"><span>${esc(e.name)}</span><span class="type">${typeLabel(e.type)}</span></li>`).join('')
    + (!online && q.length >= 3 && state.manifest?.site?.photonUrl ? `<li data-online="1"><span>Cari “${esc(q)}” secara online</span><span class="type">Photon</span></li>` : '')
    + (online && !online.length ? '<li><span>Tidak ditemukan</span></li>' : '');
  box.hidden = !box.innerHTML;
  box.onmousedown = ev => ev.preventDefault(); // keep focus in the input (legacy @mousedown.prevent)
  box.onclick = async ev => {
    const li = ev.target.closest('li');
    if (!li) return;
    if (li.dataset.online) {
      li.firstChild.textContent = 'Mencari…';
      try { suggestItems = await places.online(q, state.manifest.site.photonUrl, state.manifest.site.bbox); } catch { suggestItems = []; }
      renderSuggest(q, suggestItems);
      return;
    }
    const e = (online ?? suggestItems)[Number(li.dataset.i)];
    if (e) pick(e);
  };
}
function pick(e) {
  setPoint(suggestFor, e, e.name);
  $('suggest').hidden = true;
  map.flyTo({ center: [e.lon, e.lat], zoom: Math.max(map.getZoom(), 15) });
  if (suggestFor === 'from' && !state.to) $('in-to').focus();
  maybeSearch();
}
for (const which of ['from', 'to']) {
  const input = $(which === 'from' ? 'in-from' : 'in-to');
  let timer;
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => showSuggest(which), 120); });
  input.addEventListener('focus', () => { setupPlaces(); if (state.manifest) places.load?.(); });
  input.addEventListener('blur', () => setTimeout(() => { if (suggestFor === which) $('suggest').hidden = true; }, 200));
  input.addEventListener('keydown', ev => {
    const box = $('suggest');
    if (box.hidden) return;
    const lis = [...box.querySelectorAll('li[data-i]')];
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      suggestSel = Math.max(0, Math.min(lis.length - 1, suggestSel + (ev.key === 'ArrowDown' ? 1 : -1)));
      lis.forEach((l, i) => l.setAttribute('aria-selected', i === suggestSel));
    } else if (ev.key === 'Enter' && suggestItems.length) {
      ev.preventDefault();
      pick(suggestItems[Math.max(0, suggestSel)]);
    } else if (ev.key === 'Escape') box.hidden = true;
  });
}

$('btn-gps').onclick = () => {
  const use = (lat, lon) => {
    setPoint('from', { lat, lon }, 'Lokasi saya');
    map.flyTo({ center: [lon, lat], zoom: 15 });
    setStatus(state.to ? '' : 'Lokasi ditemukan. Sekarang pilih tujuan.');
    maybeSearch();
  };
  if (state.here) return use(state.here.lat, state.here.lon);
  if (!navigator.geolocation) return setStatus('Perangkat ini tidak mendukung lokasi.', 'warn');
  setStatus('Mencari lokasimu…');
  navigator.geolocation.getCurrentPosition(p => use(p.coords.latitude, p.coords.longitude),
    () => setStatus('Lokasi tidak bisa dibaca. Izinkan akses lokasi atau pilih titik di peta.', 'warn'), { enableHighAccuracy: true, timeout: 10000 });
};
$('btn-swap').onclick = () => {
  const a = state.from, b = state.to;
  setPoint('from', b, b?.name); setPoint('to', a, a?.name);
  maybeSearch();
};
$('sel-when').onchange = () => {
  const at = $('sel-when').value === 'at';
  $('in-date').hidden = $('in-time').hidden = !at;
  if (at && !$('in-time').value) { const n = nowWIB(); $('in-date').value = n.date; $('in-time').value = n.time; }
};
$('od-form').onsubmit = ev => { ev.preventDefault(); runSearch(); };

// ------------------------------------------------------------ search
function maybeSearch() { if (state.from && state.to) runSearch(); }

async function runSearch() {
  if (!state.from || !state.to) return setStatus('Pilih lokasi asal dan tujuan dulu.', 'warn');
  if (!state.ready) return setStatus('Data rute masih dimuat…');
  const t = chosenTime();
  showView('search');
  setStatus('');
  $('btn-go').disabled = true;
  $('btn-go').textContent = 'Mencari Rute...';
  if (!state.results) $('results').innerHTML = '<div class="loading-message"><p>Mencari rute terbaik...</p></div>';
  const res = await planInWorker({ from: state.from, to: state.to, timeSec: toSec(t.time), date: t.date, prefs });
  $('btn-go').disabled = false;
  $('btn-go').textContent = 'Cari Rute';
  if (res.error) { $('results').innerHTML = ''; return setStatus(`Pencarian gagal: ${res.error}`, 'bad'); }
  state.results = res.result;
  state.when = t;
  state.open = null; state.option = null;
  writeShareLink();
  renderResults();
}

const clock = (sec) => formatTime(((sec % 86400) + 86400) % 86400);
function arrivalText(o) {
  const t0 = toSec(state.when.time);
  const lo = clock(t0 + o.durationLowMin * 60), hi = clock(t0 + o.durationHighMin * 60);
  return lo === hi ? lo : `${lo}–${hi}`;
}

function summaryHtml(o, i, active) {
  const rides = o.legs.filter(l => l.type === 'ride');
  const walks = o.legs.filter(l => l.type === 'walk' && l.m >= 15).length;
  const chips = rides.map(l => pill(legColour(l), `${l.timetabled && l.mode === 'train' ? trainLabel(l) : shortRoute(l)}${l.continuesAs ? ' ↻' : ''}`, 'small')).join('<span class="sep">›</span>');
  return `<button class="route-summary" data-i="${i}" aria-expanded="${active}">
    <div class="route-info">
      ${o.badges.length || o.flags.length ? `<div class="badges">${o.badges.map(b => `<span class="badge">${esc(b)}</span>`).join('')}${o.flags.map(f => `<span class="flag">${esc(f)}</span>`).join('')}</div>` : ''}
      <div class="route-head"><span class="route-duration">${fmtDur(o)}</span><span class="route-fare">${esc(fmtFare(o.fare))}</span></div>
      <div class="route-chips">${chips}</div>
      <div class="route-stats">${rides.length} rute transportasi umum${o.transfers ? ` · ${o.transfers}× ganti` : ''}</div>
      <div class="route-stats">${walks} kali berjalan kaki · ${fmtM(o.walkM)}</div>
    </div>
    <div class="route-toggle" aria-hidden="true">${active ? '▲' : '▼'}</div>
  </button>`;
}

function renderResults() {
  const r = state.results;
  const out = [];
  if (r.walkOnly) {
    const active = state.open === 'walk';
    out.push(`<div class="route-item${active ? ' active' : ''}">
      <button class="route-summary" data-i="walk" aria-expanded="${active}">
        <div class="route-info">
          <div class="route-head"><span class="route-duration">${fmtMin(r.walkOnly.min)}</span><span class="route-fare">Gratis</span></div>
          <div class="route-stats">Jalan kaki saja · ${fmtM(r.walkOnly.m)}</div>
        </div>
        <div class="route-toggle" aria-hidden="true">${active ? '▲' : '▼'}</div>
      </button>
      ${active ? `<div class="route-details">${walkOnlyDetails()}</div>` : ''}
    </div>`);
  }
  r.options.forEach((o, i) => {
    const active = state.open === i;
    out.push(`<div class="route-item${active ? ' active' : ''}">${summaryHtml(o, i, active)}${active ? `<div class="route-details">${detailsHtml(o)}</div>` : ''}</div>`);
  });
  let html = out.length ? `<div class="routes-list">${out.join('')}</div>` : '';
  if (!r.options.length) html += `<div class="error-message">${esc(r.noRouteReason ?? 'Tidak ada rute.')}</div>`;
  else if (state.summary?.placeholders?.service) html += '<p class="small">Durasi adalah perkiraan (rentang), bukan jadwal kedatangan kendaraan. Frekuensi dan jam layanan angkot dan bus masih nilai sementara.</p>';
  const box = $('results');
  box.innerHTML = html;
  setStatus(r.options.length ? `${r.options.length} pilihan rute · berangkat ${state.when.time} WIB` : '');
  box.onclick = ev => {
    const b = ev.target.closest('.route-summary');
    if (b) return toggleOption(b.dataset.i === 'walk' ? 'walk' : Number(b.dataset.i));
    const act = ev.target.closest('[data-act]');
    if (act?.dataset.act === 'share') share(act);
    else if (act?.dataset.act === 'report') report();
  };
  if (state.open === null) drawOverview();
}

function toggleOption(i) {
  state.open = state.open === i ? null : i;
  state.option = typeof state.open === 'number' ? state.results.options[state.open] : null;
  renderResults();
  const item = $('results').querySelectorAll('.route-item')[(state.results.walkOnly ? 1 : 0) + (i === 'walk' ? -1 : i)];
  item?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  if (state.open === 'walk') drawOption(walkOnlyOption());
  else if (state.option) drawOption(state.option);
}

function fitTo(coords) {
  if (!coords.length) return;
  const b = coords.reduce((bb, c) => bb.extend(c), new maplibregl.LngLatBounds(coords[0], coords[0]));
  const pad = WIDE() ? 70 : 40;
  map.fitBounds(b, { padding: { top: pad, bottom: pad, left: pad + 30, right: pad }, maxZoom: 16, duration: 600 });
}
function drawOverview() {
  clearLayers('opt-');
  if (state.from && state.to) fitTo([[state.from.lon, state.from.lat], [state.to.lon, state.to.lat]]);
}

// ------------------------------------------------------------ option detail (legacy RouteItem + LegItem)
function legItem(icon, iconCls, badge, route, timeLines, extra = '') {
  return `<div class="leg-item"><div class="leg-icon ${iconCls}" aria-hidden="true">${icon}</div>
    <div class="leg-content">${badge}<div class="leg-route">${route}</div>${timeLines.map(t => `<div class="leg-time">${t}</div>`).join('')}${extra}</div></div>`;
}
function legsHtml(o) {
  const items = [];
  const n = o.legs.length;
  o.legs.forEach((l, idx) => {
    if (l.type === 'walk') {
      if (l.m < 15 && !l.platformSec) return;
      const from = idx === 0 ? 'Asal' : esc(l.from.name), to = idx === n - 1 ? 'Tujuan' : esc(l.to.name);
      // sec includes the walk between a station entrance and the platform.
      const inside = l.platformSec >= 30 ? ` (termasuk ±${Math.max(1, Math.round(l.platformSec / 60))} menit di dalam stasiun)` : '';
      items.push(legItem('🚶', 'walk', pill('#888888', 'Berjalan kaki'), `${from} → ${to}`, [`±${Math.max(1, Math.round(l.sec / 60))} menit · ${fmtM(l.m)}${inside}`]));
    } else if (l.roadTimetable) {
      // TMB: exact departure from the terminal, estimated time at the stop.
      const extra = (l.tight ? '<div class="flag">koneksi ketat</div>' : '')
        + (l.notes?.length ? `<div class="flag">Ada perubahan layanan: ${esc(l.notes.join('; '))}</div>` : '');
      const atTerminal = l.boardPos === 0;
      items.push(legItem(MODE_ICON[l.mode] ?? '🚌', '', pill(legColour(l), `${vehicleLabel(l)} ${routeLabel(l)}`), `${esc(l.board.name)} → ${esc(l.alight.name)}`, [
        `<b>Berangkat dari ${esc(l.origin)} ${formatTime(l.terminalDepartSec)}</b> (sesuai jadwal)`,
        atTerminal ? '' : `Perkiraan lewat halte ±${formatTime(l.departSec)}; tunggu di halte mulai ${formatTime(l.departSec - l.marginSec)}.`,
        `Tiba ±${formatTime(l.arriveSec)}${l.arriveHighSec - l.arriveSec >= 60 ? `–${formatTime(l.arriveHighSec)}` : ''} (±${Math.max(1, Math.round(l.rideSec / 60))} menit), ${l.km.toLocaleString('id-ID')} km${l.stopsBetween > 0 ? ` · melewati ${l.stopsBetween} halte` : ''}`,
        l.nextTerminalDepartSec ? `Bus berikutnya dari ${esc(l.origin)} ${formatTime(l.nextTerminalDepartSec)}.` : 'Tidak ada bus berikutnya hari ini.',
        esc(fareLine(l))
      ].filter(Boolean), extra));
    } else if (l.timetabled) {
      const extra = `${l.tight ? '<div class="flag">koneksi ketat</div>' : ''}`;
      items.push(legItem(MODE_ICON.train, '', pill(legColour(l), trainLabel(l)), `${esc(l.station.name)} → ${esc(l.alightStation ?? l.alight.name)}`, [
        `<b>${formatTime(l.departSec)} - ${formatTime(l.arriveSec)}</b> (${Math.round(l.rideSec / 60)} menit) · ${esc(l.route)}`,
        `${l.station.entrance ? `Masuk lewat ${esc(l.station.entrance)}${l.station.gate ? `, lalu ${esc(l.station.gate)}` : ''}` : 'Pindah kereta di dalam stasiun'}; sampai di peron paling lambat ${l.station.minBeforeDepartureMin} menit sebelum berangkat.`,
        l.station.exit ? `Keluar lewat ${l.station.exitGate ? `${esc(l.station.exitGate)}, lalu ` : ''}${esc(l.station.exit)}.` : '',
        l.nextDepartSec ? `Kereta berikutnya ${formatTime(l.nextDepartSec)}.` : 'Tidak ada kereta berikutnya hari ini.',
        esc(fareLine(l))
      ].filter(Boolean), extra));
    } else {
      const extra = (l.continuesAs ? `<div class="leg-time">Tetap di dalam kendaraan melewati terminal; berlanjut sebagai ${esc(l.continuesAs)}.</div>` : '')
        + (l.closingSoon ? `<div class="flag">hampir tutup: naik paling lambat sekitar ${formatTime(l.lastBoardSec)}</div>` : '')
        + (l.notes?.length ? `<div class="flag">Ada perubahan layanan: ${esc(l.notes.join('; '))}</div>` : '');
      items.push(legItem(MODE_ICON[l.mode] ?? '🚌', '', pill(legColour(l), `${vehicleLabel(l)} ${routeLabel(l)}`), `${esc(l.board.name)} → ${esc(l.alight.name)}`, [
        `±${Math.max(1, Math.round(l.rideSec / 60))} menit, ${l.km.toLocaleString('id-ID')} km${l.stopsBetween > 0 ? ` · melewati ${l.stopsBetween} halte` : ''}`,
        `Tunggu ±${Math.round(l.waitSec / 60)} menit (datang kira-kira tiap ${l.headwayMin} menit)`,
        esc(fareLine(l))
      ].filter(Boolean), extra));
    }
  });
  items.push(legItem('🏁', 'end', '', 'Sampai di tujuan', []));
  return `<div class="legs-container">${items.join('')}</div>`;
}
function fareLine(l) {
  const f = l.fare;
  if (!f) return '';
  if (f.placeholder || f.free) return f.note;
  const v = f.low !== f.high ? `${rp(f.low)}–${rp(f.high).replace('Rp', '')} (perkiraan)` : rp(f.amount);
  return `Tarif ${v}${f.note ? ` · ${f.note}` : ''}`;
}
function detailsHtml(o) {
  return `<div class="time-summary">
      <div class="time-row"><span class="time-label">Berangkat</span><span class="time-label">Tiba (perkiraan)</span></div>
      <div class="time-row"><span class="time-value">${leaveShiftMin(o) ? clock(o.leaveSec) : esc(state.when.time)}</span><span class="time-value">${arrivalText(o)}</span></div>
    </div>
    ${legsHtml(o)}
    ${o.fare.placeholder ? '<div class="note">Tarif belum diisi oleh TfB, jadi belum ditampilkan.</div>' : o.fare.partial ? '<div class="note">Total belum termasuk tarif yang belum tersedia (tanda “+ ?”).</div>' : ''}
    <div class="route-actions">
      <button type="button" data-act="share">Bagikan</button>
      ${state.manifest?.site?.reportFormUrl ? '<button type="button" data-act="report">Laporkan</button>' : ''}
    </div>
    <p class="small">Durasi angkot dan bus adalah perkiraan. TMB: jam berangkat dari terminal sesuai jadwal, jam di halte lain perkiraan. Jadwal kereta dari GAPEKA 2026.</p>`;
}
const walkOnlyOption = () => ({ legs: [{ type: 'walk', kind: 'egress', from: state.from, to: { ...state.to, name: 'Titik tujuan' }, m: state.results.walkOnly.m, sec: state.results.walkOnly.min * 60 }] });
function walkOnlyDetails() {
  const w = state.results.walkOnly, t0 = toSec(state.when.time);
  return `<div class="time-summary">
      <div class="time-row"><span class="time-label">Berangkat</span><span class="time-label">Tiba (perkiraan)</span></div>
      <div class="time-row"><span class="time-value">${esc(state.when.time)}</span><span class="time-value">${clock(t0 + w.min * 60)}</span></div>
    </div>
    <div class="legs-container">${legItem('🚶', 'walk', pill('#888888', 'Berjalan kaki'), 'Asal → Tujuan', [`±${w.min} menit · ${fmtM(w.m)}`])}${legItem('🏁', 'end', '', 'Sampai di tujuan', [])}</div>`;
}

async function drawOption(o) {
  await mapReady;
  clearLayers('opt-');
  const all = [];
  const features = [];
  if (o.legs.some(l => l.type === 'ride')) await loadShapes();
  for (const l of o.legs) {
    if (l.type !== 'ride') continue;
    const g = patternGeometry(l.pattern);
    const coords = g.coords.slice(g.stopVertex[l.boardPos], g.stopVertex[l.alightPos] + 1);
    all.push(...coords);
    features.push({ type: 'Feature', properties: { colour: legColour(l) }, geometry: { type: 'LineString', coordinates: coords } });
  }
  // Walks: street legs, plus station entrance <-> fare gate where a gate is mapped.
  const walks = o.legs.filter(l => l.type === 'walk' && l.m >= 15).map(l => [l.from, l.to]);
  for (const l of o.legs) {
    if (l.type !== 'walk') continue;
    if (l.from.gate) walks.push([l.from.gate, l.from]);
    if (l.to.gate) walks.push([l.to, l.to.gate]);
  }
  for (const [a, b] of walks) all.push([a.lon, a.lat], [b.lon, b.lat]);
  map.addSource('opt-ride', { type: 'geojson', data: { type: 'FeatureCollection', features } });
  map.addLayer({ id: 'opt-ride-casing', type: 'line', source: 'opt-ride', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#fff', 'line-width': 9 } });
  map.addLayer({ id: 'opt-ride', type: 'line', source: 'opt-ride', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'colour'], 'line-width': 5 } });
  const stopsFc = { type: 'FeatureCollection', features: o.legs.filter(l => l.type === 'ride').flatMap(l => [l.board, l.alight]).map(p => ({ type: 'Feature', properties: { name: p.name }, geometry: { type: 'Point', coordinates: [p.lon, p.lat] } })) };
  map.addSource('opt-stops', { type: 'geojson', data: stopsFc });
  map.addLayer({ id: 'opt-stops', type: 'circle', source: 'opt-stops', paint: { 'circle-radius': 5, 'circle-color': '#fff', 'circle-stroke-color': '#0985ab', 'circle-stroke-width': 2 } });
  map.addSource('opt-walk', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'opt-walk', type: 'line', source: 'opt-walk', layout: { 'line-cap': 'round' }, paint: { 'line-color': '#6b7280', 'line-width': 3, 'line-dasharray': ['case', ['==', ['get', 'src'], 'line'], ['literal', [1, 2]], ['literal', [0.5, 1.6]]] } }, 'opt-ride-casing');
  fitTo(all);
  // Walking paths on demand, one at a time (FOSSGIS limit: 1 request per second).
  const mine = state.open;
  const wf = [];
  for (const [a, b] of walks) {
    if (state.open !== mine) return;
    const p = await walkPath(a, b);
    if (state.open !== mine) return;
    wf.push({ type: 'Feature', properties: { src: p.source }, geometry: { type: 'LineString', coordinates: p.coords } });
    map.getSource('opt-walk')?.setData({ type: 'FeatureCollection', features: wf });
  }
}

// ------------------------------------------------------------ share links
function writeShareLink() {
  const u = new URL(location.href);
  u.search = ''; u.hash = '';
  u.searchParams.set('dari', `${state.from.lat.toFixed(5)},${state.from.lon.toFixed(5)}`);
  u.searchParams.set('ke', `${state.to.lat.toFixed(5)},${state.to.lon.toFixed(5)}`);
  if ($('sel-when').value === 'at') { u.searchParams.set('tgl', state.when.date); u.searchParams.set('jam', state.when.time); }
  const coordName = /^-?\d+\.\d+, -?\d+\.\d+$/;
  if (state.from.name && !/^Lokasi saya/.test(state.from.name) && !coordName.test(state.from.name)) u.searchParams.set('dn', state.from.name);
  if (state.to.name && !coordName.test(state.to.name)) u.searchParams.set('kn', state.to.name);
  history.replaceState(null, '', u);
}
function readShareLink() {
  const sp = new URLSearchParams(location.search);
  const ll = s => { const [a, b] = (s ?? '').split(',').map(Number); return Number.isFinite(a) && Number.isFinite(b) ? { lat: a, lon: b } : null; };
  // dari/ke; r/d were the legacy Linraya's parameters.
  const f = ll(sp.get('dari') ?? sp.get('r')), t = ll(sp.get('ke') ?? sp.get('d'));
  if (f) setPoint('from', f, sp.get('dn') ?? undefined);
  if (t) setPoint('to', t, sp.get('kn') ?? undefined);
  if (sp.get('jam')) { $('sel-when').value = 'at'; $('sel-when').onchange(); $('in-time').value = sp.get('jam'); if (sp.get('tgl')) $('in-date').value = sp.get('tgl'); }
  return !!(f && t);
}
async function share(btn) {
  const data = { title: 'Rute Linraya', text: `Rute dari ${state.from.name} ke ${state.to.name}`, url: location.href };
  try {
    if (navigator.share) await navigator.share(data);
    else { await navigator.clipboard.writeText(location.href); btn.textContent = 'Tautan disalin'; setTimeout(() => { btn.textContent = 'Bagikan'; }, 2000); }
  } catch { /* cancelled */ }
}
async function report() {
  const url = state.manifest?.site?.reportFormUrl;
  if (!url || !state.option) return;
  const o = state.option;
  const payload = {
    dari: state.from, ke: state.to, waktu: state.when, versiData: state.manifest.version,
    pilihan: o.legs.filter(l => l.type === 'ride').map(l => ({ rute: l.route, osm: l.osm, naik: l.board.name, turun: l.alight.name }))
  };
  const note = prompt('Apa yang salah dengan rute ini? (opsional)');
  if (note === null) return;
  payload.catatan = note;
  try { await fetch(url, { method: 'POST', mode: 'no-cors', body: JSON.stringify(payload) }); alert('Terima kasih, laporan terkirim.'); }
  catch { alert('Laporan gagal dikirim. Coba lagi nanti.'); }
}

// ------------------------------------------------------------ views
function showView(name) {
  for (const v of ['search', 'settings', 'about']) $(`view-${v}`).hidden = v !== name;
  $('sidebar').scrollTop = 0;
}
document.querySelectorAll('[data-close]').forEach(b => { b.onclick = () => showView('search'); });
$('btn-settings').onclick = ev => { ev.preventDefault(); closeMenu(); showView('settings'); };
$('btn-about').onclick = ev => { ev.preventDefault(); closeMenu(); renderAbout(); showView('about'); };

// ------------------------------------------------------------ settings
function fillSettings() {
  const s = state.summary;
  const opts = (obj, cur) => Object.entries(obj ?? {}).map(([k, v]) => `<option value="${esc(k)}"${k === cur ? ' selected' : ''}>${esc(v)}</option>`).join('');
  $('set-class').innerHTML = opts(s.passengerClasses, prefs.cls);
  $('set-method').innerHTML = opts(s.paymentMethods, prefs.method);
  $('set-walking').value = prefs.walking;
  const checks = (key) => s.networks.map(n => `<label><input type="checkbox" value="${esc(n.id)}"${prefs[key].includes(n.id) ? ' checked' : ''}> ${esc(n.name)}</label>`).join('');
  $('set-avoid').innerHTML = checks('avoidNetworks');
  $('set-prefer').innerHTML = checks('preferNetworks');
  $('view-settings').onchange = () => {
    prefs.walking = $('set-walking').value;
    prefs.cls = $('set-class').value;
    prefs.method = $('set-method').value;
    prefs.avoidNetworks = [...$('set-avoid').querySelectorAll('input:checked')].map(i => i.value);
    prefs.preferNetworks = [...$('set-prefer').querySelectorAll('input:checked')].map(i => i.value);
    store.set('prefs', prefs);
    if (state.results) runSearch().then(() => showView('settings'));
  };
}

// ------------------------------------------------------------ about
function renderAbout() {
  const s = state.summary, m = state.manifest;
  const built = m ? new Date(m.builtAt).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' }) : '';
  $('about').innerHTML = `
    <h2>Tentang Linraya</h2>
    <p>Linraya adalah navigator transportasi umum gratis untuk Cekungan Bandung dari <a href="https://transportforbandung.org" target="_blank" rel="noopener">Transport for Bandung (TfB)</a>. Semua pencarian rute dihitung di perangkatmu.</p>
    ${s?.placeholders?.service || s?.faresPlaceholder ? '<div class="note warn">Versi awal: frekuensi, jam layanan, dan sebagian tarif masih nilai sementara yang sedang dilengkapi TfB. Durasi selalu berupa perkiraan.</div>' : ''}
    <h3>Cara memakai</h3>
    <p>Isi asal dan tujuan di kolom pencarian, atau klik peta lalu pilih “Pilih sebagai asal” atau “Pilih sebagai tujuan”. Klik sebuah pilihan rute untuk melihat langkah-langkahnya dan jalurnya di peta.</p>
    <h3>Data</h3>
    <p>Rute, halte, dan jalan dari <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© kontributor OpenStreetMap</a> (ODbL), dikumpulkan oleh TfB. Data rute diperbarui ${esc(built)} (data OSM ${esc(m?.osmBase?.slice(0, 10) ?? '')}). Jadwal kereta dari GAPEKA 2026.
    Ada yang salah di peta? <a href="https://www.openstreetmap.org/fixthemap" target="_blank" rel="noopener">Perbaiki peta</a>.</p>
    <p>Peta dasar: <a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a>, © OpenMapTiles, data OpenStreetMap. Jalur jalan kaki: <a href="https://routing.openstreetmap.de/about.html" target="_blank" rel="noopener">OSRM</a> dan Valhalla di server FOSSGIS. Pencarian online: Photon (komoot).</p>
    <h3>Prioritas jaringan</h3>
    <p class="small">Angka di bawah 1 berarti jaringan lebih diutamakan dalam pencarian.</p>
    <table><tr><th>Jaringan</th><th>Prioritas</th><th>Alasan</th></tr>
    ${(s?.networks ?? []).map(n => `<tr><td>${esc(n.name)}</td><td>${n.priority}</td><td>${esc(n.reason || '—')}</td></tr>`).join('')}</table>
    <h3>Privasi</h3>
    <p>Linraya tidak mencatat perjalanan. Pencarian rute berjalan sepenuhnya di perangkatmu dan tidak dikirim ke TfB. Pihak ketiga: OpenFreeMap (ubin peta, melihat area yang dibuka), FOSSGIS (titik awal dan akhir jalan kaki, hanya saat kamu membuka satu pilihan), Photon (teks pencarian, hanya saat kamu memilih cari online). Laporan dikirim hanya saat kamu menekan Laporkan.</p>
    <h3>Lisensi dan sumber</h3>
    <p class="small">Pencarian rute memakai teknik RAPTOR (Delling dkk., 2012), ditulis dari awal. Peta: MapLibre GL JS (BSD-3). Huruf: Urbanist (SIL OFL 1.1). Data turunan OSM berlisensi ODbL. <a href="report/" target="_blank" rel="noopener">Laporan validasi data</a>.</p>`;
}

// ------------------------------------------------------------ PWA
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => { /* offline support unavailable */ });
}

start();
