// Iskolatérkép — magyarországi iskolák és felvételi körzeteik
// Statikus oldal: MapLibre GL + előre számolt adatfájlok (data/).

import * as maplibregl from './vendor/maplibre-gl.mjs';

const BASEMAP = 'https://tiles.openfreemap.org/styles/positron';
const HU_BOUNDS = [[16.1, 45.72], [22.92, 48.6]];
const MAX_BOUNDS = [[13.6, 44.4], [25.4, 49.9]];
const EMPTY = { type: 'FeatureCollection', features: [] };
const INK = '#161616';
// Kijelölési színek rögzített sorrendben. Színtévesztők számára a sorszám is azonosít
// (jelölő, utcák mentén ismétlődő címke, lista), ezért a szín sosem egyedüli jel.
const SEL_COLORS = ['#c8102e', '#8e24aa', '#00897b', '#257de0', '#f47230', '#e0559a'];
const MAX_SEL = SEL_COLORS.length;
const WHOLE_ALL = 60;     // ennyi teljes településig a körzet összes utcáját rögtön kirajzoljuk
const WHOLE_ZOOM = 10;    // nagyobb körzetnél e nagyítás fölött a látható települések utcái jelennek meg
const STORE = 'iskolaterkep.';

const fmt = new Intl.NumberFormat('hu-HU');
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const dur = ms => (reduceMotion ? 0 : ms);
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
const svgIcon = (d, cls) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true');
  if (cls) s.setAttribute('class', cls);
  s.innerHTML = d;
  return s;
};
const closeIcon = () => svgIcon('<path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" fill="none"/>');
const chevDown = cls => svgIcon('<path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2"/>', cls);
const chevLeft = cls => svgIcon('<path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2"/>', cls);
const norm = s => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const plural = (n, word) => `${fmt.format(n)} ${word}`;
const inBB = (p, b) => p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3];
const bbHit = (a, b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
const feat = (type, coordinates, properties) => ({ type: 'Feature', geometry: { type, coordinates }, properties });

function luminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [n >> 16, (n >> 8) & 255, n & 255].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
// A sorszám színe: fehér vagy tinta, amelyiknek nagyobb a kontrasztja az adott háttéren.
const ON = SEL_COLORS.map(c => {
  const L = luminance(c);
  return 1.05 / (L + 0.05) >= (L + 0.05) / (luminance(INK) + 0.05) ? '#ffffff' : INK;
});

const store = {
  get(k) { try { return localStorage.getItem(STORE + k); } catch { return null; } },
  set(k, v) { try { if (v == null) localStorage.removeItem(STORE + k); else localStorage.setItem(STORE + k, v); } catch { /* a tárhely nem elérhető */ } },
};

let toastTimer;
function toast(msg, ms = 4200) {
  const el = $('#toast');
  el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

// ---------- állapot ----------
let META = null;
let S = [];                        // iskolák (feladatellátási helyek)
const byId = new Map();
const chunkCache = new Map();      // körzetcsomagok (index -> Promise)
const regionCache = new Map();     // településfájlok ('h3', 'u3' -> Promise)
const loadedRegions = new Set();
const settPoly = new Map();        // településindex -> { p: MultiPolygon, bb }
const settLines = new Map();       // településindex -> MultiLineString (utcák)
let map = null;
let lookupPopup = null, popupRefresh = null;
const state = { cats: new Set(), types: new Set(), gmask: 0, onlyK: false };
const ui = { cat: [], type: [], sq: new Map(), presets: [] };

// Kijelölés: legfeljebb hat iskola, mindegyik saját színnel és sorszámmal (a szín a helyhez tartozik,
// nem a sorrendhez: egy elem levétele nem színezi át a többit).
const sel = [];                    // { s, slot, variant, k, status, showAll, el, marker, ready }
let activeId = null;
let lpMin = false, rpMin = false;  // összecsukott bal/jobb panel
let lastHash = '';
const selOf = id => sel.find(it => it.s.id === id);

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
      kir: row[F.kir] || '', ft: row[F.ft] || [], w: row[F.w] || null,
    };
    s.q = norm(`${s.name} ${s.site} ${s.city} ${s.om}`);
    s.feat = { type: 'Feature', id: i, geometry: { type: 'Point', coordinates: [s.x, s.y] }, properties: { i, cat: s.cat, label: s.site || s.name } };
    byId.set(s.id, s);
    return s;
  });
}

function getJSON(url) {
  return fetch(url).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
}
function loadChunk(idx) {
  if (!chunkCache.has(idx)) {
    const p = getJSON(`data/korzet/${META.chunks[idx]}`);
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

// Településfájlok vármegyénként: h = határok, u = utcák (csak a teljes területükkel körzetes településeké).
function loadRegion(kind, ri) {
  const key = kind + ri;
  if (!regionCache.has(key)) {
    const reg = META.regions[ri];
    const p = (reg ? getJSON(`data/telepules/${reg[kind]}`) : Promise.resolve({})).then(d => {
      for (const [k, val] of Object.entries(d)) {
        if (kind === 'h') {
          const poly = val.map(pp => pp.map(decodeRing));
          settPoly.set(+k, { p: poly, bb: bboxOf(poly) });
        } else settLines.set(+k, val.map(decodeRing));
      }
      loadedRegions.add(key);
    });
    p.catch(() => regionCache.delete(key));
    regionCache.set(key, p);
  }
  return regionCache.get(key);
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
function bboxOf(polys) {
  const b = [180, 90, -180, -90];
  for (const poly of polys) for (const [x, y] of poly[0] || []) {
    if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (x > b[2]) b[2] = x; if (y > b[3]) b[3] = y;
  }
  return b;
}
function variantGeom(v) {
  if (!v._geom) v._geom = v.g.map(poly => poly.map(decodeRing));
  return v._geom;
}
function variantLines(v) {
  if (!v._dl) v._dl = v.l.map(([kind, side, ap, enc]) => [kind, side, ap, decodeRing(enc)]);
  return v._dl;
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
  for (const id of ['#filterBadge', '#panelTabBadge']) {
    const badge = $(id);
    badge.hidden = !active; badge.textContent = active;
  }
  $('#panelTab').setAttribute('aria-label', active ? `Keresés és szűrők megnyitása (${active} aktív szűrő)` : 'Keresés és szűrők megnyitása');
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
      if (!map) return;
      const pad = 0.004;
      map.fitBounds([[it.t.w - pad, it.t.s - pad], [it.t.e + pad, it.t.nn + pad]], { padding: mapPadding(), maxZoom: 14, duration: dur(900) });
    } else {
      input.value = it.s.site || it.s.name;
      closePanelIfNarrow();
      addSelection(it.s);
      // A keresőből választott iskolához oda kell vinni a térképet; nagyítani csak országos nézetből nagyítunk.
      requestAnimationFrame(() => revealSchool(it.s));
    }
  };
  const render = () => {
    list.replaceChildren();
    if (!items.length) {
      list.append(h('li', { class: 'r-empty', role: 'option', 'aria-disabled': 'true', text: 'Nincs találat. Próbáld a település vagy az iskola nevének egy részével.' }));
    }
    items.forEach((it, k) => {
      const picked = it.kind === 'school' && selOf(it.s.id);
      const li = it.kind === 'city'
        ? h('li', { role: 'option', id: `res-${k}` }, h('span', { class: 'r-name', text: it.t.name }), h('span', { class: 'r-sub', text: `Település, ${plural(it.t.n, 'iskola')}` }))
        : h('li', { role: 'option', id: `res-${k}` },
            h('span', { class: 'r-name' }, picked ? numBadge(picked.slot, 'xs') : null, it.s.site && it.s.site !== it.s.name ? it.s.site : it.s.name),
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
  if (isNarrow()) return { top: 28, left: 22, right: 22, bottom: 28 };
  const left = lpMin ? 72 : $('#panel').offsetWidth + 40;
  const det = $('#detail');
  const right = !det.hidden ? det.offsetWidth + 40 : (!$('#detailTab').hidden ? 68 : 28);
  return { top: 36, left, right, bottom: 36 };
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

// Sorszám-jelvények az utcák mentén: vászonra rajzolt képek, így betűkészlet-szerver nélkül is működnek.
async function addNumberImages() {
  try { await document.fonts.load('700 24px "Barlow Condensed"'); } catch { /* tartalék betűtípussal rajzolunk */ }
  const ratio = Math.max(2, Math.ceil(window.devicePixelRatio || 1));
  SEL_COLORS.forEach((c, i) => {
    const size = 17 * ratio, b = 1.5 * ratio;
    const cv = document.createElement('canvas'); cv.width = cv.height = size;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = c; ctx.fillRect(b, b, size - 2 * b, size - 2 * b);
    ctx.fillStyle = ON[i];
    ctx.font = `700 ${12.5 * ratio}px "Barlow Condensed", "Barlow", sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(String(i + 1), size / 2, size / 2 + 0.6 * ratio);
    if (!map.hasImage(`num-${i}`)) map.addImage(`num-${i}`, ctx.getImageData(0, 0, size, size), { pixelRatio: ratio });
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
  await addNumberImages();
  const before = firstSymbolId();
  const side = ['get', 'side'];
  const isSide = ['!=', side, 0];
  // Utcavonalak: fehér kontúr alatta, a csak egyik oldalukkal körzetes utcák az úttest megfelelő oldalára tolva.
  const lineW = ['interpolate', ['linear'], ['zoom'],
    9, ['case', isSide, 1, 1.3], 12, ['case', isSide, 1.7, 2.3], 14, ['case', isSide, 2.4, 3.3], 17, ['case', isSide, 3.6, 5.5]];
  const caseW = ['interpolate', ['linear'], ['zoom'],
    9, ['case', isSide, 3.4, 3.9], 12, ['case', isSide, 4.4, 5.3], 14, ['case', isSide, 5.2, 6.4], 17, ['case', isSide, 6.8, 8.8]];
  const offset = ['interpolate', ['linear'], ['zoom'], 12, ['*', side, 1.6], 14, ['*', side, 3], 16, ['*', side, 5.5], 18, ['*', side, 10]];
  const isLine = ['all', ['!=', ['get', 'o'], 1], ['!=', ['get', 'pt'], 1]];
  map.addSource('ksel', { type: 'geojson', data: EMPTY });
  map.addLayer({ id: 'ksel-o-case', type: 'line', source: 'ksel', filter: ['==', ['get', 'o'], 1], layout: { 'line-join': 'round' },
    paint: { 'line-color': '#ffffff', 'line-opacity': 0.9, 'line-width': ['interpolate', ['linear'], ['zoom'], 7, 3, 14, 5] } }, before);
  map.addLayer({ id: 'ksel-o', type: 'line', source: 'ksel', filter: ['==', ['get', 'o'], 1], layout: { 'line-join': 'round' },
    paint: { 'line-color': ['get', 'c'], 'line-width': ['interpolate', ['linear'], ['zoom'], 7, 1.4, 14, 2.4], 'line-dasharray': [3, 2] } }, before);
  map.addLayer({ id: 'ksel-case', type: 'line', source: 'ksel', filter: isLine, layout: { 'line-join': 'round', 'line-cap': 'round', 'line-sort-key': ['get', 'a'] },
    paint: { 'line-color': '#ffffff', 'line-opacity': 0.92, 'line-width': caseW, 'line-offset': offset } }, before);
  map.addLayer({ id: 'ksel-line', type: 'line', source: 'ksel', filter: ['all', isLine, ['!=', ['get', 'ap'], 1]], layout: { 'line-join': 'round', 'line-cap': 'round', 'line-sort-key': ['get', 'a'] },
    paint: { 'line-color': ['get', 'c'], 'line-width': lineW, 'line-offset': offset } }, before);
  map.addLayer({ id: 'ksel-dash', type: 'line', source: 'ksel', filter: ['all', isLine, ['==', ['get', 'ap'], 1]], layout: { 'line-join': 'round', 'line-sort-key': ['get', 'a'] },
    paint: { 'line-color': ['get', 'c'], 'line-width': lineW, 'line-offset': offset, 'line-dasharray': [1.4, 1.1] } }, before);

  map.addSource('probe', { type: 'geojson', data: EMPTY });
  map.addLayer({ id: 'probe', type: 'circle', source: 'probe', paint: { 'circle-radius': 5.5, 'circle-color': INK, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2.5 } });
  map.addLayer({ id: 'ksel-pt', type: 'circle', source: 'ksel', filter: ['==', ['get', 'pt'], 1], paint: {
    'circle-color': ['get', 'c'], 'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 2, 14, 3.5, 17, 5],
    'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1.5 } });

  map.addSource('schools', { type: 'geojson', data: EMPTY });
  const catColor = ['match', ['get', 'cat']];
  META.categories.forEach((c, i) => catColor.push(i, c.color));
  catColor.push('#888888');
  map.addLayer({ id: 'schools', type: 'circle', source: 'schools', paint: {
    'circle-color': catColor,
    'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, 2.2, 8, 3.2, 11, 5, 14, 7, 17, 9],
    'circle-stroke-color': ['interpolate', ['linear'], ['zoom'], 6, 'rgba(22,22,22,0.55)', 10, INK],
    'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 5, 0.6, 10, 1.1, 14, 1.6],
    'circle-opacity-transition': { duration: dur(200) }, 'circle-stroke-opacity-transition': { duration: dur(200) },
  } });
  if (style.glyphs) {
    const fonts = style.layers.filter(l => l.type === 'symbol' && l.layout && Array.isArray(l.layout['text-font'])).map(l => l.layout['text-font']);
    const font = fonts.find(f => f.some(x => /Regular/i.test(x))) || fonts[0] || ['Noto Sans Regular'];
    map.addLayer({ id: 'schools-label', type: 'symbol', source: 'schools', minzoom: 14.5, layout: {
      'text-field': ['get', 'label'], 'text-font': font, 'text-size': 12, 'text-anchor': 'top',
      'text-offset': [0, 0.9], 'text-max-width': 11, 'text-optional': true, 'text-padding': 4,
    }, paint: { 'text-color': INK, 'text-halo-color': '#ffffff', 'text-halo-width': 1.6 } });
  }
  const numLayout = (spacing) => ({
    'symbol-placement': 'line', 'symbol-spacing': spacing, 'icon-image': ['concat', 'num-', ['to-string', ['get', 'slot']]],
    'icon-rotation-alignment': 'viewport', 'icon-padding': 18, 'symbol-sort-key': ['-', 1, ['get', 'a']],
  });
  map.addLayer({ id: 'ksel-num', type: 'symbol', source: 'ksel', minzoom: 13.5, filter: isLine, layout: numLayout(360) });
  map.addLayer({ id: 'ksel-onum', type: 'symbol', source: 'ksel', minzoom: 8, maxzoom: 13, filter: ['==', ['get', 'o'], 1], layout: numLayout(420) });

  bindMapEvents();
}

function bindMapEvents() {
  const tip = $('#tooltip');
  const canHover = window.matchMedia('(hover: hover)').matches;
  map.on('mousemove', e => {
    const f = canHover ? pick(e.point) : null;
    map.getCanvas().style.cursor = f ? 'pointer' : '';
    if (!f) { tip.hidden = true; return; }
    showTip(S[f.properties.i], e.point);
  });
  map.getCanvas().addEventListener('mouseleave', () => { tip.hidden = true; });
  map.on('movestart', () => { tip.hidden = true; });
  map.on('moveend', () => { if (hasBigWhole()) scheduleRefresh(); });
  map.on('click', e => {
    if (e.originalEvent?.target?.closest?.('.selmark')) return;
    const f = pick(e.point);
    if (!f) { lookup(e.lngLat); return; }
    const stack = stacked(f);
    if (stack.length > 1) { chooser(stack, f.geometry.coordinates); return; }
    pickSchool(S[f.properties.i]);
  });
}

function showTip(s, pt) {
  const tip = $('#tooltip');
  const it = selOf(s.id);
  tip.replaceChildren(
    h('strong', { text: s.site || s.name }),
    h('span', { class: 'tt-sub', text: it ? `${it.slot + 1}. kijelölt iskola, ${s.city}` : `${META.categories[s.cat].label}, ${s.city}` }));
  tip.style.left = `${pt.x}px`; tip.style.top = `${pt.y}px`;
  tip.hidden = false;
}

// Kattintás egy iskolára a térképen: hozzáadás a kijelöléshez. A térkép nem mozdul el,
// csak ha a megnyíló lista egyébként eltakarná az iskolát.
function pickSchool(s, opts = {}) {
  const it = addSelection(s, opts);
  if (it) requestAnimationFrame(() => ensureVisible(s));
  return it;
}

// Egymást fedő jelek (ugyanabban az épületben több iskola): választólista.
function stacked(f) {
  const p0 = map.project(f.geometry.coordinates);
  const feats = map.queryRenderedFeatures([[p0.x - 3, p0.y - 3], [p0.x + 3, p0.y + 3]], { layers: ['schools'] });
  const seen = new Set();
  return feats.filter(g => { const i = g.properties.i; if (seen.has(i)) return false; seen.add(i); return true; }).map(g => S[g.properties.i]);
}

function pickRow(s, sub, onPick) {
  const it = selOf(s.id);
  const mark = it ? numBadge(it.slot, 'xs') : h('span', { class: 'dot', style: `--c:${META.categories[s.cat].color}` });
  return h('li', {}, h('button', { type: 'button', 'aria-pressed': it ? 'true' : 'false', onclick: onPick }, mark,
    h('span', {}, s.site || s.name, h('span', { class: 'lk-sub', text: it ? `${sub}, kijelölve` : sub }))));
}

function openPopup(lngLat, body, { closeOnClick }) {
  if (lookupPopup) lookupPopup.remove();
  // A felugró ablak férjen el a kattintás fölött vagy alatt (mobilon a térkép az alsó lap miatt alacsony).
  const avail = map.getContainer().clientHeight;
  body.style.maxHeight = `${Math.max(140, Math.min(380, Math.floor(avail * 0.46) - 24))}px`;
  const popup = new maplibregl.Popup({ className: 'lookup', closeButton: true, closeOnClick, maxWidth: '320px', offset: 12, focusAfterOpen: false })
    .setLngLat(lngLat).setDOMContent(body).addTo(map);
  popup.on('close', () => {
    if (lookupPopup === popup) { lookupPopup = null; popupRefresh = null; }
    map.getSource('probe').setData(EMPTY);
  });
  lookupPopup = popup;
  return popup;
}

function chooser(list, coords) {
  const body = h('div', { class: 'lookup-body' });
  const render = () => {
    const ul = h('ul');
    for (const s of list) ul.append(pickRow(s, s.addr, () => pickSchool(s)));
    body.replaceChildren(h('p', { class: 'lookup-title', text: `${list.length} iskola ezen a helyen:` }), ul);
  };
  render();
  openPopup(coords, body, { closeOnClick: true });
  popupRefresh = render;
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

// Csak akkor mozdítjuk a térképet, ha az iskola a panelek alá vagy a képen kívülre esne; nagyítás nincs.
function ensureVisible(s) {
  if (!map) return;
  const pad = mapPadding();
  const c = map.getContainer();
  const W = c.clientWidth, H = c.clientHeight, m = 24;
  const p = map.project([s.x, s.y]);
  let dx = 0, dy = 0;
  if (p.x < pad.left + m) dx = p.x - (pad.left + m);
  else if (p.x > W - pad.right - m) dx = p.x - (W - pad.right - m);
  if (p.y < pad.top + m) dy = p.y - (pad.top + m);
  else if (p.y > H - pad.bottom - m) dy = p.y - (H - pad.bottom - m);
  if (dx || dy) map.panBy([dx, dy], { duration: dur(450) });
}

// Keresésből: odavisszük a térképet; nagyítani csak országos/megyei nézetből nagyítunk rá.
function revealSchool(s) {
  if (!map) return;
  const z = map.getZoom();
  if (z < 11.5) map.easeTo({ center: [s.x, s.y], zoom: 14, padding: mapPadding(), duration: dur(900) });
  else ensureVisibleCentered(s);
}
function ensureVisibleCentered(s) {
  const pad = mapPadding();
  const c = map.getContainer();
  const p = map.project([s.x, s.y]);
  const inside = p.x >= pad.left && p.x <= c.clientWidth - pad.right && p.y >= pad.top && p.y <= c.clientHeight - pad.bottom;
  if (!inside) map.easeTo({ center: [s.x, s.y], padding: pad, duration: dur(700) });
}

// A felhasználó kérésére: a körzet (vagy az iskola) egészének mutatása.
function showOnMap(it) {
  const s = it.s, v = curVariant(it);
  if (!v) { map.easeTo({ center: [s.x, s.y], zoom: Math.max(map.getZoom(), 15), padding: mapPadding(), duration: dur(800) }); return; }
  let [w, so, e, n] = v.bb;
  w = Math.min(w, s.x); e = Math.max(e, s.x); so = Math.min(so, s.y); n = Math.max(n, s.y);
  closePanelIfNarrow();
  map.fitBounds([[w, so], [e, n]], { padding: mapPadding(), maxZoom: 16, duration: dur(900) });
}

// ---------- kijelölés ----------
const curVariant = it => (it.k ? it.k.v[it.variant] || it.k.v[0] : null);

function numBadge(slot, size) {
  return h('span', { class: `num${size ? ` num-${size}` : ''}`, style: `--c:${SEL_COLORS[slot]};--on:${ON[slot]}`, 'aria-hidden': 'true', text: String(slot + 1) });
}

function addSelection(s, { variant = null, activate = true } = {}) {
  let it = selOf(s.id);
  if (it) {
    if (variant != null && variant !== it.variant) {
      it.variant = variant;
      if (it.el) renderItem(it);
      refreshMap(); writeHash();
    }
    if (activate) setActive(s.id);
    return it;
  }
  if (sel.length >= MAX_SEL) {
    toast(`Egyszerre legfeljebb ${MAX_SEL} iskola jelölhető ki. Vegyél le egyet a listáról, és próbáld újra.`);
    return null;
  }
  const used = new Set(sel.map(x => x.slot));
  let slot = 0;
  while (used.has(slot)) slot++;
  it = { s, slot, variant: (s.f & 1) ? (variant || 0) : 0, k: null, status: (s.f & 1) ? 'loading' : 'none', showAll: false, el: null, marker: null };
  sel.push(it);
  sel.sort((a, b) => a.slot - b.slot);
  const prev = activeId;
  if (activate || !activeId) activeId = s.id;
  it.ready = it.status === 'loading' ? fetchKorzet(it) : Promise.resolve();
  if (prev && prev !== activeId) { const p = selOf(prev); if (p && p.el) renderItem(p); }
  afterSelectionChange();
  if (activate) scrollToItem(it);
  return it;
}

function fetchKorzet(it) {
  it.status = 'loading';
  return getKorzet(it.s).then(k => {
    it.k = k; it.status = k ? 'ok' : 'error';
    if (k && !k.v[it.variant]) it.variant = 0;
  }).catch(() => { it.status = 'error'; }).finally(() => {
    if (!sel.includes(it)) return;
    renderItem(it);
    refreshMap();
    writeHash();
  });
}

function removeSelection(id) {
  const i = sel.findIndex(it => it.s.id === id);
  if (i < 0) return;
  const [it] = sel.splice(i, 1);
  if (it.marker) it.marker.remove();
  if (it.el) it.el.remove();
  if (activeId === id) activeId = null;
  afterSelectionChange();
  const next = sel[i] || sel[i - 1];
  if (next && next.el) $('.si-toggle', next.el)?.focus();
}

function clearSelection() {
  for (const it of sel) { if (it.marker) it.marker.remove(); if (it.el) it.el.remove(); }
  sel.length = 0;
  activeId = null;
  afterSelectionChange();
}

function setActive(id) {
  const prev = activeId;
  activeId = id;
  for (const it of sel) if (it.s.id === prev || it.s.id === id) renderItem(it);
  refreshMarkers();
  refreshMap();
  syncSheet();
}

function openItem(id) {
  if (rpMin) setDetailMin(false);
  if (activeId !== id) setActive(id);
  const it = selOf(id);
  if (it) scrollToItem(it);
}

function scrollToItem(it) {
  requestAnimationFrame(() => {
    if (!it.el || $('#detail').hidden) return;
    const box = $('#detail'), head = $('.d-head', box);
    const top = it.el.offsetTop - (head ? head.offsetHeight : 0);
    box.scrollTo({ top: Math.max(0, top), behavior: reduceMotion ? 'auto' : 'smooth' });
  });
}

function afterSelectionChange() {
  renderPanel();
  syncMapToSelection();
  writeHash();
  if (popupRefresh) popupRefresh();
}

// A térképi réteg a kijelölést követi (a térkép betöltődése előtt történt kijelölést is pótolja).
function syncMapToSelection() {
  refreshMarkers();
  refreshMap();
  if (map && map.getLayer('schools')) {
    // Kijelölés közben a többi iskola halványabb, hogy a kijelöltek színei kiemelkedjenek.
    const o = sel.length ? 0.6 : 1;
    map.setPaintProperty('schools', 'circle-opacity', o);
    map.setPaintProperty('schools', 'circle-stroke-opacity', o);
  }
}

// ---------- kijelölt iskolák panelje ----------
function renderPanel() {
  for (const it of sel) if (!it.el) renderItem(it);
  $('#selList').replaceChildren(...sel.map(it => it.el));
  $('#selCount').textContent = `${sel.length}/${MAX_SEL}`;
  updatePanels();
}

function updatePanels() {
  const any = sel.length > 0;
  $('#detail').hidden = !any || rpMin;
  $('#detailTab').hidden = !any || !rpMin;
  $('#app').classList.toggle('detail-open', any && !rpMin);
  renderTab();
  syncSheet();
}

function renderTab() {
  const tab = $('#detailTab');
  tab.replaceChildren(
    h('span', { class: 'tab-label', text: 'Kijelölt iskolák' }),
    h('span', { class: 'tab-nums' }, sel.map(it => numBadge(it.slot, 'sm'))),
    chevLeft('tab-chev'));
  tab.setAttribute('aria-label', `Kijelölt iskolák listájának megnyitása (${sel.length})`);
  tab.title = 'Kijelölt iskolák';
}

function setDetailMin(min, { focus = false } = {}) {
  rpMin = min;
  store.set('rp', min ? '1' : null);
  updatePanels();
  if (focus) (min ? $('#detailTab') : $('#minDetail')).focus();
}
function setPanelMin(min, { focus = false } = {}) {
  lpMin = min;
  store.set('lp', min ? '1' : null);
  $('#app').classList.toggle('lp-min', min);
  $('#panelTab').hidden = !min;
  if (focus) (min ? $('#panelTab') : $('#minPanel')).focus();
}

function renderItem(it) {
  const s = it.s, active = s.id === activeId;
  const el = it.el || (it.el = h('article', { class: 'sel-item' }));
  el.classList.toggle('active', active);
  el.style.setProperty('--c', SEL_COLORS[it.slot]);
  const bodyId = `sib-${s.id}`;
  const head = h('div', { class: 'si-head' },
    h('button', { type: 'button', class: 'si-toggle', 'aria-expanded': String(active), 'aria-controls': active ? bodyId : null,
      onclick: () => setActive(active ? null : s.id) },
      numBadge(it.slot),
      h('span', { class: 'si-title' },
        h('span', { class: s.name.length > 64 ? 'si-name long' : 'si-name', text: s.name }),
        h('span', { class: 'si-sub', text: s.city })),
      chevDown('si-chev')),
    h('button', { type: 'button', class: 'icon-btn si-remove', title: 'Levétel a kijelölésből', 'aria-label': `Levétel a kijelölésből: ${s.name}`,
      onclick: () => removeSelection(s.id) }, closeIcon()));
  const kids = [head];
  if (active) kids.push(itemBody(it, bodyId));
  el.replaceChildren(...kids);
  return el;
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

function itemBody(it, id) {
  const s = it.s;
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
  return h('div', { class: 'si-body', id },
    h('p', { class: 'd-cat' }, h('span', { class: 'dot', style: `--c:${c.color}` }), c.long),
    s.site && s.site !== s.name ? h('p', { class: 'd-site', text: s.site }) : null,
    h('p', { class: 'd-addr', text: s.addr }),
    (s.f & 2) ? h('p', { class: 'd-addr' }, h('span', { class: 'muted', text: 'A pont helye a cím alapján közelítő.' })) : null,
    h('p', { class: 'd-actions' },
      h('button', { type: 'button', class: 'act-btn', onclick: () => showOnMap(it) },
        it.status === 'ok' ? 'Körzet mutatása a térképen' : 'Iskola mutatása a térképen')),
    gradeStrip(s.g), facts, links,
    korzetSection(it));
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

// Jelmagyarázat a kijelölt iskola saját színével.
function legend(it, v) {
  const c = SEL_COLORS[it.slot];
  const rows = [];
  const lines = v.l;
  if (lines.some(x => x[0] === 's' && x[1] === 0 && x[2] === 0) || v.w.length) rows.push(['solid', 'A körzethez tartozó utca vagy utcaszakasz']);
  if (lines.some(x => x[1] !== 0)) rows.push(['side', 'Csak az utca egyik oldala (páros vagy páratlan)']);
  if (lines.some(x => x[2] === 1)) rows.push(['dash', 'Házszámok nélkül, teljes hosszában jelölve']);
  if (lines.some(x => x[0] === 'p')) rows.push(['pts', 'Körzetes cím, ahol az utca vonala nem azonosítható']);
  if (v.w.length) rows.push(['outline', 'Teljes területével körzetes település határa']);
  if (!rows.length) return null;
  const sw = kind => {
    const road = '<path d="M2 8h32" stroke="#c9ced3" stroke-width="7"/>';
    const d = {
      solid: `<path d="M3 8h30" stroke="#fff" stroke-width="6.5" stroke-linecap="round"/><path d="M3 8h30" stroke="${c}" stroke-width="3.4" stroke-linecap="round"/>`,
      side: `${road}<path d="M3 4.2h30" stroke="#fff" stroke-width="5"/><path d="M3 4.2h30" stroke="${c}" stroke-width="2.4"/>`,
      dash: `<path d="M3 8h30" stroke="#fff" stroke-width="6.5"/><path d="M3 8h30" stroke="${c}" stroke-width="3.4" stroke-dasharray="4.8 3.8"/>`,
      pts: [7, 18, 29].map(x => `<circle cx="${x}" cy="8" r="3.4" fill="${c}" stroke="#fff" stroke-width="1.5"/>`).join(''),
      outline: `<path d="M3 8h30" stroke="#fff" stroke-width="5"/><path d="M3 8h30" stroke="${c}" stroke-width="2.2" stroke-dasharray="6.6 4.4"/>`,
    }[kind];
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 36 16'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('fill', 'none');
    svg.innerHTML = d;
    return svg;
  };
  return h('ul', { class: 'k-legend', 'aria-label': 'Jelmagyarázat' }, rows.map(([kind, label]) => h('li', {}, sw(kind), h('span', { text: label }))));
}

function korzetSection(it) {
  const s = it.s;
  const sec = h('section', { class: 'd-section', 'aria-live': 'polite' });
  const title = h('h3', { text: 'Felvételi körzet' });
  if (it.status === 'none') { sec.append(title, noKorzet(s)); return sec; }
  if (it.status === 'loading') { sec.append(title, h('p', { class: 'k-loading', text: 'A körzet betöltése…' })); return sec; }
  if (it.status === 'error') {
    sec.append(title, h('p', { class: 'k-none', text: 'A körzet adatait nem sikerült betölteni. Ellenőrizd a kapcsolatot.' }),
      h('p', {}, h('button', { type: 'button', class: 'act-btn', text: 'Újrapróbálás', onclick: () => { it.ready = fetchKorzet(it); renderItem(it); } })));
    return sec;
  }
  const k = it.k, v = curVariant(it);
  if (k.v.length > 1) {
    title.textContent = 'Felvételi körzetek';
    sec.append(title);
    const sw = h('div', { class: 'presets', role: 'group', 'aria-label': 'Körzet típusa' });
    k.v.forEach((vv, i) => sw.append(h('button', { type: 'button', class: 'chip', 'aria-pressed': String(vv === v), text: vv.label,
      onclick: () => { it.variant = i; renderItem(it); refreshMap(); writeHash(); } })));
    sec.append(sw);
  } else sec.append(title);
  sec.append(h('p', { class: 'd-summary', text: v.sum }));
  const lg = legend(it, v);
  if (lg) sec.append(lg);

  const groups = h('div');
  const LIMIT = 40;
  let shown = 0;
  // A teljes területükkel körzetes települések egy felsorolásba kerülnek (nagy körzetnél akár több száz).
  const wholeOnly = v.r.filter(gr => gr.w && !(gr.l && gr.l.length) && !(gr.n && gr.n.length));
  const rest = wholeOnly.length > 1 ? v.r.filter(gr => !wholeOnly.includes(gr)) : v.r;
  if (wholeOnly.length > 1) {
    const names = wholeOnly.map(gr => gr.s);
    const cut = it.showAll ? names.length : Math.min(names.length, 30);
    const p = h('p', { class: 'k-whole', text: names.slice(0, cut).join(', ') + (cut < names.length ? ', …' : '') });
    groups.append(h('div', { class: 'k-group' },
      h('h4', { text: `Teljes területükkel (${plural(names.length, 'település')})` }), p,
      cut < names.length ? h('button', { type: 'button', class: 'text-btn k-more', text: `Mind a ${fmt.format(names.length)} település mutatása`,
        onclick: () => { it.showAll = true; renderItem(it); } }) : null));
  }
  for (const gr of rest) {
    const box = h('div', { class: 'k-group' }, h('h4', { text: gr.s }));
    if (gr.w) box.append(h('p', { class: 'k-whole', text: 'A település teljes közigazgatási területe.' }));
    for (const note of gr.n || []) box.append(h('p', { class: 'k-whole', text: note }));
    if (gr.l && gr.l.length) {
      const ul = h('ul', { class: 'k-list' });
      for (const [st, rg, miss] of gr.l) {
        const li = h('li', { class: miss ? 'miss' : null }, h('span', { class: 'st', text: st }), h('span', { class: 'rg', text: rg || 'teljes közterület' }));
        if (shown >= LIMIT && !it.showAll) li.hidden = true;
        shown++;
        ul.append(li);
      }
      box.append(ul);
    }
    groups.append(box);
  }
  sec.append(groups);
  if (shown > LIMIT && !it.showAll) {
    const more = h('button', { type: 'button', class: 'text-btn k-more', text: `Mind a ${fmt.format(shown)} közterület mutatása`,
      onclick: () => { it.showAll = true; groups.querySelectorAll('li[hidden]').forEach(li => { li.hidden = false; }); more.remove(); } });
    sec.append(more);
  }
  const notes = [];
  if (v.miss) notes.push(`A csillaggal jelölt ${plural(v.miss, 'közterületet')} nem találtuk meg az OpenStreetMap utcái között, ezért ezek a térképen nem látszanak.`);
  if (v.w.length > WHOLE_ALL) notes.push('A körzet sok települést foglal magában: az utcáik nagyobb nagyításnál jelennek meg, kisebb nagyításnál a településhatárok látszanak.');
  notes.push('A kiemelt utcák a hivatalos utcalista és az OpenStreetMap utcái, címpontjai alapján készültek. Vitás esetben az utcalista az irányadó.');
  if (k.src) notes.push(`Adatszolgáltató: ${k.src}.`);
  sec.append(h('p', { class: 'k-note', text: notes.join(' ') }));
  return sec;
}

// Keskeny kijelzőn a térkép az alsó lap fölött ér véget. A lap méretváltozásakor a térkép teteje
// helyben marad (nem ugrik a tartalom), a kijelölt iskolát pedig szükség esetén csak eltoljuk.
function syncSheet() {
  const det = $('#detail'), tab = $('#detailTab');
  const narrow = isNarrow();
  const h0 = map ? map.getContainer().clientHeight : 0;
  const root = document.documentElement.style;
  root.setProperty('--detail-gutter', !det.hidden && !narrow ? `${det.offsetWidth + 24}px` : '0px');
  root.setProperty('--sheet-h', narrow ? `${!det.hidden ? det.offsetHeight : !tab.hidden ? tab.offsetHeight : 0}px` : '0px');
  if (!map) return;
  const h1 = map.getContainer().clientHeight;
  if (h1 !== h0) {
    map.resize();
    if (h0 && h1) map.panBy([0, (h1 - h0) / 2], { animate: false });
  }
}

// ---------- térképi kiemelés: utcák, településhatárok, jelölők ----------
const hasBigWhole = () => sel.some(it => (curVariant(it)?.w.length || 0) > WHOLE_ALL);
let refreshQueued = false, lastSig = '';
function scheduleRefresh() {
  if (refreshQueued) return;
  refreshQueued = true;
  requestAnimationFrame(() => { refreshQueued = false; refreshMap(); });
}

function refreshMap() {
  if (!map || !map.getSource('ksel')) return;
  const feats = [], sig = [];
  const needH = new Set(), needU = new Set();
  const z = map.getZoom();
  const vb = map.getBounds();
  const dx = (vb.getEast() - vb.getWest()) * 0.2, dy = (vb.getNorth() - vb.getSouth()) * 0.2;
  const view = [vb.getWest() - dx, vb.getSouth() - dy, vb.getEast() + dx, vb.getNorth() + dy];
  for (const it of sel) {
    const v = curVariant(it);
    if (!v) continue;
    const a = it.s.id === activeId ? 1 : 0;
    const base = { slot: it.slot, c: SEL_COLORS[it.slot], a };
    sig.push(`${it.s.id}~${it.variant}~${it.slot}~${a}`);
    for (const [kind, side, ap, coords] of variantLines(v)) {
      if (kind === 'p') feats.push(feat('MultiPoint', coords, { ...base, pt: 1, side: 0, ap: 0 }));
      else feats.push(feat('LineString', coords, { ...base, side, ap }));
    }
    const all = v.w.length <= WHOLE_ALL;
    for (const si of v.w) {
      const ri = META.sett[si][1];
      const sp = settPoly.get(si);
      if (!sp) { needH.add(ri); continue; }
      feats.push(feat('MultiLineString', sp.p.flat(), { ...base, o: 1, side: 0, ap: 0 }));
      sig.push(`o${si}`);
      if (!all && !(z >= WHOLE_ZOOM && bbHit(sp.bb, view))) continue;
      const ls = settLines.get(si);
      if (ls) { feats.push(feat('MultiLineString', ls, { ...base, side: 0, ap: 0 })); sig.push(`u${si}`); }
      else if (!loadedRegions.has(`u${ri}`)) needU.add(ri);
    }
  }
  const key = sig.join('|');
  if (key !== lastSig) {
    lastSig = key;
    map.getSource('ksel').setData({ type: 'FeatureCollection', features: feats });
  }
  const fail = () => toast('A települések adatait nem sikerült betölteni. Ellenőrizd a kapcsolatot.');
  for (const ri of needH) loadRegion('h', ri).then(scheduleRefresh, fail);
  for (const ri of needU) loadRegion('u', ri).then(scheduleRefresh, fail);
}

function refreshMarkers() {
  if (!map) return;
  for (const it of sel) {
    if (!it.marker) {
      const el = h('button', { type: 'button', class: 'selmark' });
      el.addEventListener('click', e => { e.stopPropagation(); openItem(it.s.id); });
      el.addEventListener('mouseenter', () => showTip(it.s, map.project([it.s.x, it.s.y])));
      el.addEventListener('mouseleave', () => { $('#tooltip').hidden = true; });
      it.marker = new maplibregl.Marker({ element: el, anchor: 'center' }).setLngLat([it.s.x, it.s.y]).addTo(map);
    }
    const el = it.marker.getElement();
    const active = it.s.id === activeId;
    el.textContent = String(it.slot + 1);
    el.style.setProperty('--c', SEL_COLORS[it.slot]);
    el.style.setProperty('--on', ON[it.slot]);
    el.style.zIndex = active ? '3' : '2';
    el.classList.toggle('active', active);
    el.setAttribute('aria-label', `${it.slot + 1}. kijelölt iskola: ${it.s.name}. Adatok megnyitása`);
  }
}

// ---------- hivatkozható állapot (#id1,id2~1) ----------
function writeHash() {
  const v = sel.map(it => it.s.id + (it.variant ? `~${it.variant}` : '')).join(',');
  const next = v ? `#${v}` : '';
  if (next === lastHash) return;
  lastHash = next;
  history.replaceState(null, '', next || location.pathname + location.search);
}
function parseHash() {
  const raw = decodeURIComponent(location.hash.slice(1));
  const out = [];
  for (const part of raw.split(',')) {
    const [id, vi] = part.trim().split('~');
    if (id && byId.has(id) && !out.some(o => o[0] === id)) out.push([id, Number(vi) || 0]);
  }
  return out.slice(0, MAX_SEL);
}
async function restoreFromHash({ fit }) {
  const items = parseHash();
  if (!items.length) return;
  for (const it of sel) { if (it.marker) it.marker.remove(); if (it.el) it.el.remove(); }
  sel.length = 0;
  activeId = null;
  items.forEach(([id, vi], i) => addSelection(byId.get(id), { variant: vi, activate: i === 0 }));
  if (!fit) return;
  await Promise.all(sel.map(it => it.ready));
  const b = [180, 90, -180, -90];
  for (const it of sel) {
    const v = curVariant(it);
    const bb = v ? v.bb : [it.s.x, it.s.y, it.s.x, it.s.y];
    b[0] = Math.min(b[0], bb[0], it.s.x); b[1] = Math.min(b[1], bb[1], it.s.y);
    b[2] = Math.max(b[2], bb[2], it.s.x); b[3] = Math.max(b[3], bb[3], it.s.y);
  }
  if (b[0] <= b[2]) map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: mapPadding(), maxZoom: 15.5, duration: 0 });
}

// ---------- melyik körzetbe esik egy pont ----------
async function lookup(lngLat) {
  const p = [lngLat.lng, lngLat.lat];
  const cands = S.filter(s => (s.f & 1) && s.bb && inBB(p, s.bb));
  const body = h('div', { class: 'lookup-body' }, h('p', { class: 'lookup-title', text: 'Melyik körzetbe esik ez a pont?' }), h('p', { class: 'lk-empty', text: 'Keresés…' }));
  const popup = openPopup(lngLat, body, { closeOnClick: false });
  map.getSource('probe').setData({ type: 'FeatureCollection', features: [feat('Point', p, {})] });
  const hits = [];
  try {
    const chunks = [...new Set(cands.map(s => s.ch))];
    const regs = new Set();
    for (const s of cands) for (const [, ...ws] of s.w || []) for (const si of ws) {
      const ri = META.sett[si][1];
      if (META.regions[ri] && inBB(p, META.regions[ri].bb)) regs.add(ri);
    }
    const [loaded] = await Promise.all([
      Promise.all(chunks.map(i => loadChunk(i).then(c => [i, c]))),
      Promise.all([...regs].map(ri => loadRegion('h', ri))),
    ]);
    const byChunk = new Map(loaded);
    for (const s of cands) {
      const k = byChunk.get(s.ch)?.[s.id];
      if (!k) continue;
      k.v.forEach((v, vi) => {
        if (v.g.length > 0 && pointInMulti(p, variantGeom(v))) { hits.push({ s, vi, label: v.label, whole: false }); return; }
        for (const si of v.w) {
          const sp = settPoly.get(si);
          if (sp && inBB(p, sp.bb) && pointInMulti(p, sp.p)) { hits.push({ s, vi, label: v.label, whole: true }); return; }
        }
      });
    }
    // Előre az utcaszintű körzetek, utánuk az egész települést lefedők (gyakran gyógypedagógiai vagy nemzetiségi iskolák).
    hits.sort((a, b) => (a.whole - b.whole) || (a.s.site || a.s.name).localeCompare(b.s.site || b.s.name, 'hu'));
  } catch {
    if (lookupPopup === popup) body.replaceChildren(h('p', { class: 'lookup-title', text: 'Melyik körzetbe esik ez a pont?' }), h('p', { class: 'lk-empty', text: 'A körzetadatok betöltése nem sikerült.' }));
    return;
  }
  if (lookupPopup !== popup) return;
  const street = hits.filter(x => !x.whole), whole = hits.filter(x => x.whole);
  let showAllWhole = whole.length <= 4;
  const row = hit => pickRow(hit.s, hit.vi ? `${hit.label}, ${hit.s.city}` : hit.s.city, () => addSelection(hit.s, { variant: hit.vi }));
  const render = () => {
    const kids = [];
    if (street.length) {
      kids.push(h('p', { class: 'lookup-title', text: street.length > 1 ? 'Ez a pont több körzetbe is beletartozik:' : 'Ez a pont ennek az iskolának a körzetébe esik:' }),
        h('ul', {}, street.map(row)));
    } else if (whole.length) {
      kids.push(h('p', { class: 'lookup-title', text: 'Ez a pont csak az egész települést lefedő körzetekbe esik.' }));
    } else {
      kids.push(h('p', { class: 'lookup-title', text: 'Ez a pont egyik ismert általános iskolai körzetbe sem esik.' }),
        h('p', { class: 'lk-empty', text: 'Lehet, hogy erre a területre nincs körzetadat, vagy az utca nem azonosítható a térképen.' }));
    }
    if (whole.length) {
      const shown = showAllWhole ? whole : whole.slice(0, 3);
      kids.push(h('p', { class: 'lookup-sub', text: `Az egész települést lefedő körzetek (${whole.length}):` }), h('ul', {}, shown.map(row)));
      if (!showAllWhole) kids.push(h('button', { type: 'button', class: 'text-btn lk-more', text: `Mind a ${whole.length} mutatása`, onclick: () => { showAllWhole = true; render(); } }));
    }
    body.replaceChildren(...kids);
  };
  render();
  popupRefresh = render;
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
    h('p', { text: 'A hivatalos körzet utcák és házszámtartományok listája, a térkép ezt rajzolja ki. Minden közterületet megkerestünk az OpenStreetMap utcái között. Ahol csak egy házszámtartomány tartozik a körzethez, ott az OpenStreetMap címpontjai alapján az utcának csak azt a szakaszát jelöljük, és ha csak a páros vagy a páratlan oldal tartozik hozzá, a vonal az utca megfelelő oldalán fut. Ahol egy település teljes területe egy iskolához tartozik, ott a település összes utcáját kiemeljük, és a határát szaggatott vonal jelzi.' }),
    h('p', { text: 'Ha a térkép egy üres pontjára kattintasz, megmutatjuk, melyik körzetbe esik. Ehhez a címpontokat az utcalista alapján iskolákhoz rendeltük, és a köztük lévő teret a legközelebbi címek szerint osztottuk fel, ezért ez a válasz a címek között közelítés.' }),
    h('p', { text: 'Ahol az OpenStreetMapből hiányoznak a házszámok, ott az utcát teljes hosszában, szaggatott vonallal jelöljük; a meg nem talált közterületeket az utcalistában csillag jelzi. Beiratkozás előtt mindig ellenőrizd a körzetet az iskolánál vagy a tankerületi központnál.' }),
    m.stats ? h('p', { text: `Az adatban ${plural(m.stats.schools, 'iskolai feladatellátási hely')} szerepel, közülük ${plural(m.stats.withKorzet, 'hely')} rendelkezik felvételi körzettel. A körzetek közterületeinek ${m.stats.matchPct} százalékát sikerült a térképen azonosítani.` }) : null);
}

// ---------- mobil panel ----------
function openPanel() { $('#app').classList.add('panel-open'); $('#openPanel').setAttribute('aria-expanded', 'true'); setTimeout(() => $('#q').focus(), 230); }
function closePanel() { $('#app').classList.remove('panel-open'); $('#openPanel').setAttribute('aria-expanded', 'false'); }
function closePanelIfNarrow() { if (isNarrow()) closePanel(); }

// ---------- indulás ----------
async function main() {
  lpMin = store.get('lp') === '1';
  rpMin = store.get('rp') === '1';
  setPanelMin(lpMin);
  $('#openPanel').addEventListener('click', openPanel);
  $('#closePanel').addEventListener('click', closePanel);
  $('#donePanel').addEventListener('click', closePanel);
  $('#minPanel').addEventListener('click', () => setPanelMin(true, { focus: true }));
  $('#panelTab').addEventListener('click', () => setPanelMin(false, { focus: true }));
  $('#minDetail').addEventListener('click', () => setDetailMin(true, { focus: true }));
  $('#detailTab').addEventListener('click', () => setDetailMin(false, { focus: true }));
  $('#clearSel').addEventListener('click', clearSelection);
  if ('ResizeObserver' in window) {
    const ro = new ResizeObserver(() => syncSheet());
    ro.observe($('#detail')); ro.observe($('#detailTab'));
  }
  narrowMQ.addEventListener('change', () => syncSheet());
  $('#aboutLink').addEventListener('click', e => { e.preventDefault(); $('#about').showModal(); });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || $('#about').open) return;
    if (lookupPopup) { lookupPopup.remove(); return; }
    if (document.activeElement === $('#q')) return;
    if (isNarrow() && $('#app').classList.contains('panel-open')) { closePanel(); return; }
    if (!$('#detail').hidden) setDetailMin(true, { focus: true });
  });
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
  syncMapToSelection();
  await restoreFromHash({ fit: true });
  window.addEventListener('hashchange', () => { if (location.hash !== lastHash) restoreFromHash({ fit: false }); });
}

main();
