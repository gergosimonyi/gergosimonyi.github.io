// Iskolatérkép — magyarországi iskolák és felvételi körzeteik
// Statikus oldal: MapLibre GL + előre számolt adatfájlok (data/).

import * as maplibregl from './vendor/maplibre-gl.mjs';

const BASEMAP = 'https://tiles.openfreemap.org/styles/positron';
const HU_BOUNDS = [[16.1, 45.72], [22.92, 48.6]];
const MAX_BOUNDS = [[13.6, 44.4], [25.4, 49.9]];
const EMPTY = { type: 'FeatureCollection', features: [] };
const INK = '#161616';

const fmt = new Intl.NumberFormat('hu-HU');
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const narrowMQ = window.matchMedia('(max-width: 899px)');
const isNarrow = () => narrowMQ.matches;

// ---------- apró segédfüggvények ----------
const $ = (s, el = document) => el.querySelector(s);
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : String(kid));
  return el;
}
const svgIcon = d => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true'); s.innerHTML = d; return s; };
const closeIcon = () => svgIcon('<path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" fill="none"/>');
const norm = s => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const plural = (n, word) => `${fmt.format(n)} ${word}`;

let toastTimer;
function toast(msg, ms = 4200) {
  const el = $('#toast');
  el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

// ---------- állapot ----------
let META = null;
let S = [];                       // iskolák (feladatellátási helyek)
const byId = new Map();
const chunkCache = new Map();     // körzetcsomagok (index -> Promise)
let map = null;
let selected = null;
let variant = 0;                  // általános / nemzetiségi körzet
let lookupPopup = null;
const state = { cats: new Set(), types: new Set(), gmask: 0, onlyK: false };
const ui = { cat: [], type: [], sq: new Map(), presets: [] };

// ---------- adatok ----------
async function loadSchools() {
  const r = await fetch('data/schools.json');
  if (!r.ok) throw new Error(`Az iskolák adatai nem tölthetők be (HTTP ${r.status}).`);
  const d = await r.json();
  META = d.meta;
  const F = Object.fromEntries(d.fields.map((f, i) => [f, i]));
  S = d.rows.map((row, i) => {
    const s = {
      i, id: row[F.id], om: row[F.om], th: row[F.th], name: row[F.n], site: row[F.sn] || '',
      city: row[F.c], addr: row[F.a], x: row[F.x], y: row[F.y], cat: row[F.cat],
      g: row[F.g], t: row[F.t], f: row[F.f], fn: row[F.fn], ch: row[F.ch], bb: row[F.bb] || null,
      kir: row[F.kir] || '', ft: row[F.ft] || [],
    };
    s.q = norm(`${s.name} ${s.site} ${s.city} ${s.om}`);
    s.feat = { type: 'Feature', id: i, geometry: { type: 'Point', coordinates: [s.x, s.y] }, properties: { i, cat: s.cat, label: s.site || s.name } };
    byId.set(s.id, s);
    return s;
  });
}

function loadChunk(idx) {
  if (!chunkCache.has(idx)) {
    const p = fetch(`data/korzet/${META.chunks[idx]}`).then(r => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    });
    p.catch(() => chunkCache.delete(idx));
    chunkCache.set(idx, p);
  }
  return chunkCache.get(idx);
}
async function getKorzet(s) {
  if (!(s.f & 1) || s.ch < 0) return null;
  const c = await loadChunk(s.ch);
  return c[s.id] || null;
}

// Polyline-kódolás (pontosság 1e-5 fok), sorrend: hosszúság, szélesség.
function decodeRing(str) {
  const out = [];
  let i = 0, x = 0, y = 0;
  while (i < str.length) {
    let b, shift = 0, res = 0;
    do { b = str.charCodeAt(i++) - 63; res |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    x += (res & 1) ? ~(res >> 1) : (res >> 1);
    shift = 0; res = 0;
    do { b = str.charCodeAt(i++) - 63; res |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    y += (res & 1) ? ~(res >> 1) : (res >> 1);
    out.push([x / 1e5, y / 1e5]);
  }
  return out;
}
function variantGeom(v) {
  if (!v._geom) v._geom = v.g.map(poly => poly.map(decodeRing));
  return v._geom;
}
function pointInRing(p, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > p[1]) !== (yj > p[1]) && p[0] < (xj - xi) * (p[1] - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function pointInMulti(p, polys) {
  for (const poly of polys) {
    if (!poly.length || !pointInRing(p, poly[0])) continue;
    let hole = false;
    for (let k = 1; k < poly.length; k++) if (pointInRing(p, poly[k])) { hole = true; break; }
    if (!hole) return true;
  }
  return false;
}

// ---------- szűrés ----------
function typeMask() { let m = 0; for (const t of state.types) m |= 1 << META.types[t].bit; return m; }
function gradeOK(s) { return !state.gmask || (s.g & state.gmask) === state.gmask; }

function applyFilters() {
  const tmask = typeMask();
  const catCount = META.categories.map(() => 0);
  const typeCount = META.types.map(() => 0);
  const feats = [];
  for (const s of S) {
    const g = gradeOK(s), k = !state.onlyK || (s.f & 1), t = (s.t & tmask) !== 0, c = state.cats.has(s.cat);
    if (g && k && t) catCount[s.cat]++;
    if (g && k && c) META.types.forEach((ty, ti) => { if (s.t & (1 << ty.bit)) typeCount[ti]++; });
    if (g && k && t && c) feats.push(s.feat);
  }
  if (map && map.getSource('schools')) map.getSource('schools').setData({ type: 'FeatureCollection', features: feats });
  ui.cat.forEach((el, i) => { el.textContent = fmt.format(catCount[i]); });
  ui.type.forEach((el, i) => { el.textContent = fmt.format(typeCount[i]); });
  $('#count').textContent = feats.length ? `${plural(feats.length, 'iskola')} a térképen` : 'Egy iskola sem felel meg a szűrőknek.';
  for (const [g, btn] of ui.sq) btn.setAttribute('aria-pressed', String(!!(state.gmask & (1 << g))));
  for (const p of ui.presets) p.el.setAttribute('aria-pressed', String(state.gmask === p.mask));
  const active = (state.cats.size < META.categories.length) + (state.types.size < META.types.length) + (state.gmask ? 1 : 0) + (state.onlyK ? 1 : 0);
  const badge = $('#filterBadge');
  badge.hidden = !active; badge.textContent = active;
  $('#reset').hidden = !active;
}

function maskOf(grades) { return grades.reduce((m, g) => m | (1 << g), 0); }

function buildFilters() {
  const cats = $('#cats');
  META.categories.forEach((c, i) => {
    state.cats.add(i);
    const cnt = h('span', { class: 'cnt' });
    ui.cat.push(cnt);
    cats.append(h('label', { class: 'row-toggle', title: c.help || null },
      h('input', { type: 'checkbox', checked: true, onchange: e => { e.target.checked ? state.cats.add(i) : state.cats.delete(i); applyFilters(); } }),
      h('span', { class: 'dot', style: `--c:${c.color}` }),
      h('span', { class: 'lbl', text: c.label }),
      cnt));
  });

  const types = $('#types');
  META.types.forEach((t, i) => {
    state.types.add(i);
    const cnt = h('span', { class: 'cnt' });
    ui.type.push(cnt);
    types.append(h('label', { class: 'row-toggle' },
      h('input', { type: 'checkbox', checked: true, onchange: e => { e.target.checked ? state.types.add(i) : state.types.delete(i); applyFilters(); } }),
      h('span', { class: 'box' }),
      h('span', { class: 'lbl', text: t.label }),
      cnt));
  });

  const grades = $('#grades');
  const rows = [
    { label: 'Általános iskola', groups: [[1, 2, 3, 4], [5, 6, 7, 8]] },
    { label: 'Középfok', groups: [[9, 10, 11, 12, 13]] },
  ];
  for (const r of rows) {
    const sq = h('div', { class: 'squares' });
    r.groups.forEach((grp, gi) => {
      if (gi) sq.append(h('span', { class: 'sep', 'aria-hidden': 'true' }));
      for (const g of grp) {
        const b = h('button', { type: 'button', class: 'sq', 'aria-pressed': 'false', 'aria-label': `${g}. évfolyam`, text: String(g),
          onclick: () => { state.gmask ^= 1 << g; applyFilters(); } });
        ui.sq.set(g, b);
        sq.append(b);
      }
    });
    grades.append(h('div', { class: 'grade-row' }, h('span', { class: 'gl', text: r.label }), sq));
  }

  const presets = $('#presets');
  const P = [
    ['1–4.', 'Alsó tagozat', [1, 2, 3, 4]],
    ['5–8.', 'Felső tagozat', [5, 6, 7, 8]],
    ['1–8.', 'Teljes általános iskola', [1, 2, 3, 4, 5, 6, 7, 8]],
    ['9–12.', 'Négy évfolyamos középiskola', [9, 10, 11, 12]],
    ['7–12.', 'Hat évfolyamos gimnázium', [7, 8, 9, 10, 11, 12]],
    ['5–12.', 'Nyolc évfolyamos gimnázium', [5, 6, 7, 8, 9, 10, 11, 12]],
  ];
  for (const [short, long, gs] of P) {
    const mask = maskOf(gs);
    const el = h('button', { type: 'button', class: 'chip', 'aria-pressed': 'false', title: long, text: short === '1–4.' || short === '5–8.' ? `${long} (${short})` : short,
      onclick: () => { state.gmask = state.gmask === mask ? 0 : mask; applyFilters(); } });
    ui.presets.push({ el, mask });
    presets.append(el);
  }
  // A ritkább kombinációk rövid címkét kapnak; a teljes nevük a title-ben és a felolvasóban.
  ui.presets.forEach((p, i) => p.el.setAttribute('aria-label', `${P[i][1]}: ${P[i][0]} évfolyam`));

  $('#onlyKorzet').addEventListener('change', e => { state.onlyK = e.target.checked; applyFilters(); });
  $('#reset').addEventListener('click', resetFilters);
}

function resetFilters() {
  state.cats = new Set(META.categories.map((_, i) => i));
  state.types = new Set(META.types.map((_, i) => i));
  state.gmask = 0; state.onlyK = false;
  document.querySelectorAll('#cats input, #types input').forEach(i => { i.checked = true; });
  $('#onlyKorzet').checked = false;
  applyFilters();
}

// ---------- keresés ----------
let settlements = null;
function buildSettlements() {
  const m = new Map();
  for (const s of S) {
    let e = m.get(s.city);
    if (!e) { e = { name: s.city, q: norm(s.city), n: 0, w: 180, s: 90, e: -180, nn: -90 }; m.set(s.city, e); }
    e.n++; e.w = Math.min(e.w, s.x); e.e = Math.max(e.e, s.x); e.s = Math.min(e.s, s.y); e.nn = Math.max(e.nn, s.y);
  }
  settlements = [...m.values()];
}

function searchResults(qRaw) {
  const q = norm(qRaw);
  if (!q) return [];
  const out = [];
  if (/^\d{6}$/.test(q)) for (const s of S) if (s.om === q) out.push({ kind: 'school', s, score: 0 });
  const terms = q.split(' ');
  const setts = settlements.filter(t => t.q.startsWith(q) || (q.length > 2 && t.q.includes(q)))
    .sort((a, b) => (b.q.startsWith(q) - a.q.startsWith(q)) || b.n - a.n).slice(0, 3);
  for (const t of setts) out.push({ kind: 'city', t });
  const hits = [];
  for (const s of S) {
    if (!terms.every(w => s.q.includes(w))) continue;
    const nameN = norm(s.site || s.name);
    const score = (nameN.startsWith(q) ? 0 : 2) + (norm(s.city).startsWith(terms[0]) ? 0 : 1);
    hits.push({ kind: 'school', s, score });
  }
  hits.sort((a, b) => a.score - b.score || a.s.name.localeCompare(b.s.name, 'hu'));
  for (const hh of hits) { if (out.length >= 12) break; if (!out.some(o => o.s === hh.s)) out.push(hh); }
  return out;
}

function initSearch() {
  const input = $('#q'), list = $('#results');
  let items = [], active = -1;
  const close = () => { list.hidden = true; input.setAttribute('aria-expanded', 'false'); active = -1; };
  const choose = it => {
    close();
    if (it.kind === 'city') {
      input.value = it.t.name;
      closePanelIfNarrow();
      const pad = 0.004;
      map.fitBounds([[it.t.w - pad, it.t.s - pad], [it.t.e + pad, it.t.nn + pad]], { padding: mapPadding(), maxZoom: 14, duration: reduceMotion ? 0 : 900 });
    } else {
      input.value = it.s.site || it.s.name;
      closePanelIfNarrow();
      select(it.s, { fly: true });
    }
  };
  const render = () => {
    list.replaceChildren();
    if (!items.length) {
      list.append(h('li', { class: 'r-empty', role: 'option', 'aria-disabled': 'true', text: 'Nincs találat. Próbáld a település vagy az iskola nevének egy részével.' }));
    }
    items.forEach((it, k) => {
      const li = it.kind === 'city'
        ? h('li', { role: 'option', id: `res-${k}` }, h('span', { class: 'r-name', text: it.t.name }), h('span', { class: 'r-sub', text: `Település, ${plural(it.t.n, 'iskola')}` }))
        : h('li', { role: 'option', id: `res-${k}` },
            h('span', { class: 'r-name', text: it.s.site && it.s.site !== it.s.name ? it.s.site : it.s.name }),
            h('span', { class: 'r-sub', text: `${it.s.city}, OM ${it.s.om}` }));
      li.setAttribute('aria-selected', String(k === active));
      li.addEventListener('mousedown', e => { e.preventDefault(); choose(it); });
      list.append(li);
    });
    list.hidden = false; input.setAttribute('aria-expanded', 'true');
    if (active >= 0) input.setAttribute('aria-activedescendant', `res-${active}`); else input.removeAttribute('aria-activedescendant');
  };
  let t;
  input.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => { if (!input.value.trim()) return close(); items = searchResults(input.value); active = items.length ? 0 : -1; render(); }, 90);
  });
  input.addEventListener('keydown', e => {
    if (list.hidden) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(items.length - 1, active + 1); render(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(0, active - 1); render(); }
    else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); choose(items[active]); }
    else if (e.key === 'Escape') close();
  });
  input.addEventListener('blur', () => setTimeout(close, 120));
}

// ---------- térkép ----------
function mapPadding() {
  if (isNarrow()) return { top: 30, left: 24, right: 24, bottom: 30 };
  const panel = $('#panel').offsetWidth + 24;
  const detail = $('#detail').hidden ? 24 : $('#detail').offsetWidth + 24;
  return { top: 40, left: panel + 16, right: detail + 16, bottom: 40 };
}

function tuneBasemap(style) {
  // Visszafogottabb, szürkébb alap, sötétebb feliratok a jobb olvashatóságért.
  for (const l of style.layers) {
    if (l.type === 'symbol' && l.paint && l.paint['text-color'] && /place|road|street|highway|water|label|name/i.test(l.id)) {
      l.paint['text-color'] = /water/i.test(l.id) ? '#5d7a99' : /road|street|highway/i.test(l.id) ? '#4a5056' : '#2d3237';
      l.paint['text-halo-color'] = '#ffffff';
      l.paint['text-halo-width'] = 1.4;
    }
    if (/^poi|housenumber/i.test(l.id)) l.layout = { ...(l.layout || {}), visibility: 'none' };
  }
  return style;
}

const FALLBACK_STYLE = {
  version: 8, sources: {},
  layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#eef0f2' } }],
};

async function fetchBasemap() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 7000);
    const r = await fetch(BASEMAP, { signal: ctrl.signal });
    clearTimeout(t);
    if (!r.ok) throw new Error(String(r.status));
    return tuneBasemap(await r.json());
  } catch {
    toast('Az alaptérkép most nem érhető el, ezért a térkép háttér nélkül látszik.');
    return FALLBACK_STYLE;
  }
}

function addPatterns() {
  META.categories.forEach((c, i) => {
    const ratio = 2, px = 14 * ratio;
    const cv = document.createElement('canvas'); cv.width = cv.height = px;
    const ctx = cv.getContext('2d');
    ctx.strokeStyle = c.color; ctx.globalAlpha = 0.6; ctx.lineWidth = 1.3 * ratio;
    ctx.beginPath();
    for (const o of [-px, 0, px]) { ctx.moveTo(o, px); ctx.lineTo(o + px, 0); }
    ctx.stroke();
    if (!map.hasImage(`hatch-${i}`)) map.addImage(`hatch-${i}`, ctx.getImageData(0, 0, px, px), { pixelRatio: ratio });
  });
}

function firstSymbolId() {
  const l = map.getStyle().layers.find(x => x.type === 'symbol');
  return l ? l.id : undefined;
}

async function initMap() {
  const style = await fetchBasemap();
  map = new maplibregl.Map({
    container: 'map', style, bounds: HU_BOUNDS, fitBoundsOptions: { padding: mapPadding() },
    maxBounds: MAX_BOUNDS, minZoom: 5, maxZoom: 18.5,
    dragRotate: false, pitchWithRotate: false, touchPitch: false, attributionControl: false,
  });
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();
  map.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: 'Iskola- és körzetadatok: <a href="https://www.oktatas.hu" target="_blank" rel="noopener">Oktatási Hivatal, KIR</a>' }), 'bottom-right');
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
  map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, fitBoundsOptions: { maxZoom: 15 } }), 'bottom-right');

  await new Promise(res => map.once('load', res));
  addPatterns();
  const before = firstSymbolId();
  map.addSource('korzet', { type: 'geojson', data: EMPTY });
  map.addLayer({ id: 'korzet-fill', type: 'fill', source: 'korzet', paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.13 } }, before);
  map.addLayer({ id: 'korzet-hatch', type: 'fill', source: 'korzet', paint: { 'fill-pattern': ['get', 'pattern'] } }, before);
  map.addLayer({ id: 'korzet-halo', type: 'line', source: 'korzet', layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-color': '#ffffff', 'line-opacity': 0.9, 'line-width': ['interpolate', ['linear'], ['zoom'], 7, 3.5, 15, 7] } });
  map.addLayer({ id: 'korzet-line', type: 'line', source: 'korzet', layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-color': INK, 'line-width': ['interpolate', ['linear'], ['zoom'], 7, 1.5, 15, 2.8], 'line-opacity-transition': { duration: reduceMotion ? 0 : 260 } } });

  map.addSource('probe', { type: 'geojson', data: EMPTY });
  map.addLayer({ id: 'probe', type: 'circle', source: 'probe', paint: { 'circle-radius': 5.5, 'circle-color': INK, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2.5 } });

  map.addSource('schools', { type: 'geojson', data: EMPTY });
  const catColor = ['match', ['get', 'cat']];
  META.categories.forEach((c, i) => catColor.push(i, c.color));
  catColor.push('#888888');
  map.addLayer({ id: 'schools', type: 'circle', source: 'schools', paint: {
    'circle-color': catColor,
    'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, 2.2, 8, 3.2, 11, 5, 14, 7, 17, 9],
    'circle-stroke-color': ['interpolate', ['linear'], ['zoom'], 6, 'rgba(22,22,22,0.55)', 10, INK],
    'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 5, 0.6, 10, 1.1, 14, 1.6],
  } });
  if (style.glyphs) {
    const fonts = style.layers.filter(l => l.type === 'symbol' && l.layout && Array.isArray(l.layout['text-font'])).map(l => l.layout['text-font']);
    const font = fonts.find(f => f.some(x => /Regular/i.test(x))) || fonts[0] || ['Noto Sans Regular'];
    map.addLayer({ id: 'schools-label', type: 'symbol', source: 'schools', minzoom: 14.5, layout: {
      'text-field': ['get', 'label'], 'text-font': font, 'text-size': 12, 'text-anchor': 'top',
      'text-offset': [0, 0.9], 'text-max-width': 11, 'text-optional': true, 'text-padding': 4,
    }, paint: { 'text-color': INK, 'text-halo-color': '#ffffff', 'text-halo-width': 1.6 } });
  }
  map.addSource('sel', { type: 'geojson', data: EMPTY });
  map.addLayer({ id: 'sel-halo', type: 'circle', source: 'sel', paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, 8, 14, 13], 'circle-color': 'rgba(255,255,255,0.85)', 'circle-stroke-color': INK, 'circle-stroke-width': 2.5 } });
  map.addLayer({ id: 'sel-dot', type: 'circle', source: 'sel', paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, 4, 14, 7], 'circle-color': ['get', 'color'], 'circle-stroke-color': INK, 'circle-stroke-width': 1.5 } });

  bindMapEvents();
}

function bindMapEvents() {
  const tip = $('#tooltip');
  const canHover = window.matchMedia('(hover: hover)').matches;
  map.on('mousemove', e => {
    const f = canHover ? pick(e.point) : null;
    map.getCanvas().style.cursor = f ? 'pointer' : '';
    if (!f) { tip.hidden = true; return; }
    const s = S[f.properties.i];
    tip.replaceChildren(h('strong', { text: s.site || s.name }), h('span', { class: 'tt-sub', text: `${META.categories[s.cat].label}, ${s.city}` }));
    tip.style.left = `${e.point.x}px`; tip.style.top = `${e.point.y}px`;
    tip.hidden = false;
  });
  map.getCanvas().addEventListener('mouseleave', () => { tip.hidden = true; });
  map.on('movestart', () => { tip.hidden = true; });
  map.on('click', e => {
    const f = pick(e.point);
    if (!f) { lookup(e.lngLat); return; }
    const stack = stacked(f);
    if (stack.length > 1) { chooser(stack, f.geometry.coordinates); return; }
    select(S[f.properties.i], { fly: true });
  });
}

// Egymást fedő jelek (ugyanabban az épületben több iskola): választólista.
function stacked(f) {
  const p0 = map.project(f.geometry.coordinates);
  const feats = map.queryRenderedFeatures([[p0.x - 3, p0.y - 3], [p0.x + 3, p0.y + 3]], { layers: ['schools'] });
  const seen = new Set();
  return feats.filter(g => { const i = g.properties.i; if (seen.has(i)) return false; seen.add(i); return true; }).map(g => S[g.properties.i]);
}
function chooser(list, coords) {
  if (lookupPopup) lookupPopup.remove();
  const ul = h('ul');
  for (const s of list) ul.append(h('li', {}, h('button', { type: 'button', onclick: () => select(s, { fly: true }) },
    h('span', { class: 'dot', style: `--c:${META.categories[s.cat].color}` }),
    h('span', {}, s.site || s.name, h('span', { class: 'lk-sub', text: s.addr })))));
  lookupPopup = new maplibregl.Popup({ className: 'lookup', closeButton: true, closeOnClick: true, maxWidth: '320px', offset: 12, focusAfterOpen: false })
    .setLngLat(coords).setDOMContent(h('div', {}, h('p', { class: 'lookup-title', text: `${list.length} iskola ezen a helyen:` }), ul)).addTo(map);
}

function pick(pt) {
  const r = isNarrow() ? 12 : 7;
  const feats = map.queryRenderedFeatures([[pt.x - r, pt.y - r], [pt.x + r, pt.y + r]], { layers: ['schools'] });
  let best = null, bd = Infinity;
  for (const f of feats) {
    const p = map.project(f.geometry.coordinates);
    const d = (p.x - pt.x) ** 2 + (p.y - pt.y) ** 2;
    if (d < bd) { bd = d; best = f; }
  }
  return best;
}

// ---------- kiválasztás és körzet ----------
async function select(s, { fly = true, updateHash = true } = {}) {
  selected = s; variant = 0;
  if (lookupPopup) { lookupPopup.remove(); lookupPopup = null; }
  map.getSource('probe').setData(EMPTY);
  map.getSource('sel').setData({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [s.x, s.y] }, properties: { color: META.categories[s.cat].color } }] });
  map.getSource('korzet').setData(EMPTY);
  if (updateHash) history.replaceState(null, '', `#${s.id}`);
  renderDetail(s);
  if (!(s.f & 1)) { if (fly) flyToSchool(s); return; }
  let k = null;
  try { k = await getKorzet(s); } catch { /* hálózati hiba */ }
  if (selected !== s) return;
  if (!k) {
    renderKorzetError();
    if (fly) flyToSchool(s);
    return;
  }
  showVariant(s, k, fly);
}

function showVariant(s, k, fly) {
  const v = k.v[variant] || k.v[0];
  const color = META.categories[s.cat].color;
  const geom = variantGeom(v);
  map.getSource('korzet').setData({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'MultiPolygon', coordinates: geom }, properties: { color, pattern: `hatch-${s.cat}` } }] });
  renderKorzet(s, k);
  syncSheet();
  if (fly) {
    let [w, so, e, n] = v.bb;
    w = Math.min(w, s.x); e = Math.max(e, s.x); so = Math.min(so, s.y); n = Math.max(n, s.y);
    map.fitBounds([[w, so], [e, n]], { padding: mapPadding(), maxZoom: 16, duration: reduceMotion ? 0 : 900 });
  }
}

function flyToSchool(s) {
  const z = Math.max(map.getZoom(), 15);
  map.easeTo({ center: [s.x, s.y], zoom: z, padding: mapPadding(), duration: reduceMotion ? 0 : 800 });
}

function closeDetail() {
  selected = null;
  $('#detail').hidden = true;
  $('#app').classList.remove('detail-open');
  syncSheet();
  map.getSource('sel').setData(EMPTY);
  map.getSource('korzet').setData(EMPTY);
  history.replaceState(null, '', location.pathname + location.search);
}

function gradeStrip(g) {
  const strip = h('div', { class: 'strip', role: 'img' });
  const on = [];
  for (let k = 1; k <= 13; k++) {
    if (k === 5 || k === 9) strip.append(h('span', { class: 'gap' }));
    const has = !!(g & (1 << k));
    if (has) on.push(k);
    strip.append(h('span', { class: has ? 'on' : null, text: String(k) }));
  }
  strip.setAttribute('aria-label', on.length ? `Évfolyamok: ${rangesText(on)}` : 'Az évfolyamok nem ismertek');
  return h('div', { class: 'd-grades' },
    h('div', { class: 'cap' }, h('span', { text: 'Évfolyamok' }), h('span', { text: on.length ? `${rangesText(on)} évfolyam` : 'nincs adat' })),
    strip);
}
function rangesText(arr) {
  const parts = [];
  for (let i = 0; i < arr.length; i++) {
    let j = i;
    while (j + 1 < arr.length && arr[j + 1] === arr[j] + 1) j++;
    parts.push(i === j ? `${arr[i]}.` : `${arr[i]}–${arr[j]}.`);
    i = j;
  }
  return parts.join(', ');
}

function renderDetail(s) {
  const el = $('#detail');
  const c = META.categories[s.cat];
  const types = META.types.filter(t => s.t & (1 << t.bit)).map(t => t.label.toLowerCase());
  const facts = h('dl', { class: 'd-facts' },
    h('dt', { text: 'Iskolatípus' }), h('dd', { text: types.length ? types.join(', ').replace(/^./, m => m.toUpperCase()) : 'Nincs adat' }),
    s.ft.length ? h('dt', { text: 'Jellemzők' }) : null, s.ft.length ? h('dd', { text: s.ft.join(', ').replace(/^./, m => m.toUpperCase()) }) : null,
    h('dt', { text: 'Fenntartó' }), h('dd', { text: META.fenntartok[s.fn] || 'Nincs adat' }),
    h('dt', { text: 'OM-azonosító' }), h('dd', { text: `${s.om}, ${s.th}. feladatellátási hely` }));
  const links = h('p', { class: 'd-links' },
    s.kir ? h('a', { href: s.kir, target: '_blank', rel: 'noopener', text: 'Adatlap a KIR-ben' }) : null,
    h('a', { href: `https://www.openstreetmap.org/?mlat=${s.y}&mlon=${s.x}#map=18/${s.y}/${s.x}`, target: '_blank', rel: 'noopener', text: 'Megnyitás az OpenStreetMapen' }));
  const section = h('section', { class: 'd-section', id: 'korzetSection', 'aria-live': 'polite' },
    h('h3', { text: 'Felvételi körzet' }),
    (s.f & 1) ? h('p', { class: 'k-loading', text: 'A körzet betöltése…' }) : noKorzet(s));
  el.replaceChildren(
    h('div', { class: 'd-head' },
      h('span', { class: 'd-cat' }, h('span', { class: 'dot', style: `--c:${c.color}` }), c.long),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Adatlap bezárása', onclick: closeDetail }, closeIcon())),
    h('div', { class: 'd-body' },
      h('h2', { class: 'd-title', text: s.name }),
      s.site && s.site !== s.name ? h('p', { class: 'd-site', text: s.site }) : null,
      h('p', { class: 'd-addr', text: s.addr }),
      (s.f & 2) ? h('p', { class: 'd-addr' }, h('span', { class: 'muted', text: 'A pont helye a cím alapján közelítő.' })) : null,
      gradeStrip(s.g), facts, links, section));
  el.hidden = false;
  el.scrollTop = 0;
  $('#app').classList.add('detail-open');
  syncSheet();
}

// Keskeny kijelzőn a térkép a lap fölött ér véget, így a kijelölt terület sosem kerül a lap alá.
function syncSheet() {
  const el = $('#detail');
  const open = !el.hidden;
  document.documentElement.style.setProperty('--detail-gutter', open && !isNarrow() ? `${el.offsetWidth + 24}px` : '0px');
  document.documentElement.style.setProperty('--sheet-h', open && isNarrow() ? `${el.offsetHeight}px` : '0px');
  if (map) map.resize();
}

function noKorzet(s) {
  const isState = META.categories[s.cat].id === 'allami';
  const hasPrimary = s.g & maskOf([1, 2, 3, 4, 5, 6, 7, 8]);
  let msg;
  if (!hasPrimary) msg = 'Középiskoláknak nincs felvételi körzetük: a felvétel a központi felvételi eljárásban történik.';
  else if (!isState) msg = 'Ez az iskola nem kötelező felvételt biztosító iskola, ezért nincs kijelölt felvételi körzete. A felvételről az iskola maga dönt.';
  else msg = 'Ehhez a feladatellátási helyhez a KIR körzetkeresője nem tartalmaz felvételi körzetet. Előfordul, hogy egy intézmény körzete egy másik telephelyéhez van rögzítve.';
  return h('p', { class: 'k-none', text: msg });
}

function renderKorzetError() {
  const sec = $('#korzetSection');
  if (!sec) return;
  sec.replaceChildren(h('h3', { text: 'Felvételi körzet' }), h('p', { class: 'k-none', text: 'A körzet adatait nem sikerült betölteni. Ellenőrizd a kapcsolatot, majd válaszd ki újra az iskolát.' }));
}

function renderKorzet(s, k) {
  const sec = $('#korzetSection');
  if (!sec) return;
  const v = k.v[variant] || k.v[0];
  const kids = [h('h3', { text: k.v.length > 1 ? 'Felvételi körzetek' : 'Felvételi körzet' })];
  if (k.v.length > 1) {
    const sw = h('div', { class: 'presets', role: 'group', 'aria-label': 'Körzet típusa' });
    k.v.forEach((vv, i) => sw.append(h('button', { type: 'button', class: 'chip', 'aria-pressed': String(i === variant), text: vv.label,
      onclick: () => { variant = i; showVariant(s, k, true); } })));
    kids.push(sw);
  }
  kids.push(h('p', { class: 'd-summary', text: v.sum }));
  const groups = h('div');
  let shown = 0;
  const LIMIT = 40;
  let more = null;
  for (const gr of v.r) {
    const box = h('div', { class: 'k-group' }, h('h4', { text: gr.s }));
    if (gr.w) box.append(h('p', { class: 'k-whole', text: 'A település teljes közigazgatási területe.' }));
    for (const note of gr.n || []) box.append(h('p', { class: 'k-whole', text: note }));
    if (gr.l && gr.l.length) {
      const ul = h('ul', { class: 'k-list' });
      for (const [st, rg, miss] of gr.l) {
        const li = h('li', { class: miss ? 'miss' : null }, h('span', { class: 'st', text: st }), h('span', { class: 'rg', text: rg || 'teljes közterület' }));
        if (shown >= LIMIT) li.hidden = true;
        shown++;
        ul.append(li);
      }
      box.append(ul);
    }
    groups.append(box);
  }
  kids.push(groups);
  if (shown > LIMIT) {
    more = h('button', { type: 'button', class: 'text-btn k-more', text: `Mind a ${fmt.format(shown)} közterület mutatása`,
      onclick: () => { groups.querySelectorAll('li[hidden]').forEach(li => { li.hidden = false; }); more.remove(); } });
    kids.push(more);
  }
  const notes = [];
  if (v.miss) notes.push(`A csillaggal jelölt ${v.miss} közterületet nem találtuk meg az OpenStreetMap utcái között, ezért a térképi terület ezeket nem tartalmazza.`);
  notes.push('A térképen látható terület a hivatalos utcalista és az OpenStreetMap címpontjai alapján számolt közelítés. Vitás esetben az utcalista az irányadó.');
  if (k.src) notes.push(`Adatszolgáltató: ${k.src}.`);
  kids.push(h('p', { class: 'k-note', text: notes.join(' ') }));
  sec.replaceChildren(...kids);
}

// ---------- melyik körzetbe esik egy pont ----------
async function lookup(lngLat) {
  const p = [lngLat.lng, lngLat.lat];
  const cands = S.filter(s => (s.f & 1) && s.bb && p[0] >= s.bb[0] && p[0] <= s.bb[2] && p[1] >= s.bb[1] && p[1] <= s.bb[3]);
  map.getSource('probe').setData({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: p }, properties: {} }] });
  const body = h('div', { class: 'lookup-body' }, h('p', { class: 'lookup-title', text: 'Melyik körzetbe esik ez a pont?' }), h('p', { class: 'lk-empty', text: 'Keresés…' }));
  if (lookupPopup) lookupPopup.remove();
  lookupPopup = new maplibregl.Popup({ className: 'lookup', closeButton: true, closeOnClick: false, maxWidth: '320px', offset: 12, focusAfterOpen: false })
    .setLngLat(lngLat).setDOMContent(body).addTo(map);
  lookupPopup.on('close', () => { map.getSource('probe').setData(EMPTY); });
  const hits = [];
  try {
    const idx = [...new Set(cands.map(s => s.ch))];
    const loaded = await Promise.all(idx.map(i => loadChunk(i).then(c => [i, c])));
    const byChunk = new Map(loaded);
    for (const s of cands) {
      const k = byChunk.get(s.ch)[s.id];
      if (!k) continue;
      k.v.forEach((v, vi) => { if (pointInMulti(p, variantGeom(v))) hits.push({ s, vi, label: v.label }); });
    }
  } catch {
    body.replaceChildren(h('p', { class: 'lookup-title', text: 'Melyik körzetbe esik ez a pont?' }), h('p', { class: 'lk-empty', text: 'A körzetadatok betöltése nem sikerült.' }));
    return;
  }
  const list = h('ul');
  for (const hit of hits) {
    const s = hit.s;
    list.append(h('li', {}, h('button', { type: 'button', onclick: () => { select(s, { fly: true }).then(() => { if (hit.vi && selected === s) { variant = hit.vi; getKorzet(s).then(k => k && showVariant(s, k, false)); } }); } },
      h('span', { class: 'dot', style: `--c:${META.categories[s.cat].color}` }),
      h('span', {}, s.site || s.name, h('span', { class: 'lk-sub', text: hit.vi ? `${hit.label}, ${s.city}` : s.city })))));
  }
  body.replaceChildren(
    h('p', { class: 'lookup-title', text: hits.length ? (hits.length > 1 ? 'Ez a pont több körzetbe is beletartozik:' : 'Ez a pont ennek az iskolának a körzetébe esik:') : 'Ez a pont egyik ismert általános iskolai körzetbe sem esik.' }),
    hits.length ? list : h('p', { class: 'lk-empty', text: 'Lehet, hogy erre a területre nincs körzetadat, vagy az utca nem azonosítható a térképen.' }));
}

// ---------- módszertan ----------
const huDate = iso => (iso && /^\d{4}-\d{2}-\d{2}$/.test(iso)) ? `${iso.slice(0, 4)}. ${iso.slice(5, 7)}. ${iso.slice(8, 10)}.` : (iso || 'ismeretlen');

function renderAbout() {
  const m = META;
  const d = Object.fromEntries(Object.entries(m.dates || {}).map(([k, v]) => [k, huDate(v)]));
  $('#aboutBody').replaceChildren(
    h('p', { text: 'A térkép három nyilvános adatforrásból készült, és bárki ellenőrizheti a forrásokban.' }),
    h('ul', {},
      h('li', { text: `Iskolák: az Oktatási Hivatal KIR intézménykeresője (aktív intézmények nappali rendszerű iskolai feladatot ellátó telephelyei), kiegészítve a KIFIR középfokú felvételi jegyzékével, amelyben a szakképzési centrumok iskolái is szerepelnek. Lekérdezve: ${d.kir}` }),
      h('li', { text: `Felvételi körzetek: a KIR „Kötelező felvételt biztosító köznevelési intézmények körzethatárai” keresője, amelybe a tankerületi központok töltik fel a körzeteket. Lekérdezve: ${d.korzet}` }),
      h('li', { text: `Térkép, utcák, címek és településhatárok: OpenStreetMap-közreműködők (ODbL). Adatállapot: ${d.osm}` })),
    h('p', { text: 'A hivatalos körzet utcák és házszámtartományok listája. A térképi területet úgy számoltuk, hogy minden OpenStreetMap-címpontot és utcaszakaszt az utcalista alapján egy iskolához rendeltünk, majd a pontok közti teret felosztottuk közöttük, és a településhatárra vágtuk. Ahol egy település teljes területe egy iskolához tartozik, ott a településhatár maga a körzet.' }),
    h('p', { text: 'Ahol az OpenStreetMapből hiányzik egy utca vagy a házszámok, ott a terület pontatlan lehet; ezeket a közterületeket az adatlapon csillag jelöli. Beiratkozás előtt mindig ellenőrizd a körzetet az iskolánál vagy a tankerületi központnál.' }),
    m.stats ? h('p', { text: `Az adatban ${plural(m.stats.schools, 'iskolai feladatellátási hely')} szerepel, közülük ${plural(m.stats.withKorzet, 'hely')} rendelkezik felvételi körzettel. A körzetek közterületeinek ${m.stats.matchPct} százalékát sikerült a térképen azonosítani.` }) : null);
}

// ---------- mobil panel ----------
function openPanel() { $('#app').classList.add('panel-open'); $('#openPanel').setAttribute('aria-expanded', 'true'); setTimeout(() => $('#q').focus(), 230); }
function closePanel() { $('#app').classList.remove('panel-open'); $('#openPanel').setAttribute('aria-expanded', 'false'); }
function closePanelIfNarrow() { if (isNarrow()) closePanel(); }

// ---------- indulás ----------
async function main() {
  $('#openPanel').addEventListener('click', openPanel);
  if ('ResizeObserver' in window) new ResizeObserver(() => syncSheet()).observe($('#detail'));
  narrowMQ.addEventListener('change', () => syncSheet());
  $('#closePanel').addEventListener('click', closePanel);
  $('#donePanel').addEventListener('click', closePanel);
  $('#aboutLink').addEventListener('click', e => { e.preventDefault(); $('#about').showModal(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#detail').hidden && !$('#about').open && document.activeElement !== $('#q')) closeDetail(); });
  try {
    await loadSchools();
  } catch (err) {
    $('#count').textContent = err.message;
    toast(err.message, 10000);
    return;
  }
  buildSettlements();
  buildFilters();
  initSearch();
  renderAbout();
  $('#dataNote').textContent = `Iskola- és körzetadatok: Oktatási Hivatal, KIR, ${huDate(META.dates?.korzet)}`;
  applyFilters();
  await initMap();
  applyFilters();
  const id = decodeURIComponent(location.hash.slice(1));
  if (id && byId.has(id)) select(byId.get(id), { fly: true, updateHash: false });
  window.addEventListener('hashchange', () => {
    const v = decodeURIComponent(location.hash.slice(1));
    if (v && byId.has(v) && (!selected || selected.id !== v)) select(byId.get(v), { fly: true, updateHash: false });
  });
}

main();
