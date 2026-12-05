// Fotowand für Home Assistant: Seitenleisten-App (fotowand-panel) und zwei Karten
// (fotowand-card = ganze Wand, fotowand-rueckblick-card = „Heute vor X Jahren“).
// Daten kommen über WebSocket (fotowand/get), Änderungen werden live gemeldet.

const FW_VERSION = "1.1.0";
const SQ3 = Math.sqrt(3);
const MONTHS = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];
const HL = { person: "#f4b400", country: "#e53935", year: "#1e88e5" };

// ---------------------------------------------------------------- Hilfen

function el(tag, attrs, kids) {
  const svg = ["svg", "g", "polygon", "image", "text", "clipPath", "defs", "path", "circle", "line"].includes(tag);
  const n = svg ? document.createElementNS("http://www.w3.org/2000/svg", tag) : document.createElement(tag);
  if (attrs) for (const k in attrs) {
    const v = attrs[k];
    if (v == null || v === false) continue;
    if (k.slice(0, 2) === "on" && typeof v === "function") n.addEventListener(k.slice(2), v);
    else if (k === "style" && typeof v === "object") Object.assign(n.style, v);
    else if (k === "value" && !svg) n.value = v;
    else n.setAttribute(k, v === true ? "" : v);
  }
  (kids || []).forEach(c => { if (c != null && c !== false) n.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c); });
  return n;
}
const errText = e => (e && (e.body && e.body.error) || e && (e.message || e.code)) || "unbekannter Fehler";
const personName = p => p ? (p.first + (p.last ? " " + p.last : "")) : "?";
function fmtDate(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  return `${d}. ${MONTHS[m - 1]} ${y}`;
}
function yearsAgo(iso, today) {
  const y = Number(iso.slice(0, 4));
  return today.getFullYear() - y;
}
function agoText(n) { return n === 1 ? "vor 1 Jahr" : `vor ${n} Jahren`; }
function placeText(ph) { return [ph.city, ph.country].filter(Boolean).join(", "); }
function hexPoints(cx, cy, R) {
  const pts = [];
  for (let i = 0; i < 6; i++) { const a = Math.PI / 3 * i; pts.push((cx + R * Math.cos(a)).toFixed(2) + "," + (cy + R * Math.sin(a)).toFixed(2)); }
  return pts.join(" ");
}
const NB = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, -1], [-1, 1]];
function hexCenter(q, r, R) { return [R * 1.5 * q, R * SQ3 * (r + q / 2)]; }
function hash(str) { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function isoToday(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }
function dayOfYear(m, d) { return Math.round((Date.UTC(2001, m - 1, d) - Date.UTC(2001, 0, 1)) / 864e5); }

// Gemeinsame Datenquelle je Verbindung: alle Karten und die App teilen sich einen Abruf.
class FwSource {
  constructor(conn) { this.conn = conn; this.data = null; this.ls = new Set(); this._sub = null; this._loading = null; }
  attach(fn) {
    this.ls.add(fn);
    if (this.data) fn(this.data);
    this._ensure();
    return () => { this.ls.delete(fn); };
  }
  async _ensure() {
    if (!this._sub) {
      this._sub = this.conn.subscribeMessage(() => this.reload(), { type: "fotowand/subscribe" }).catch(() => { this._sub = null; });
    }
    if (!this.data) await this.reload();
  }
  reload() {
    if (this._loading) return this._loading;
    this._loading = this.conn.sendMessagePromise({ type: "fotowand/get" })
      .then(d => { this.data = d; this.error = null; this.ls.forEach(f => f(d)); return d; })
      .catch(e => { this.error = errText(e); this.ls.forEach(f => f(this.data, this.error)); })
      .finally(() => { this._loading = null; });
    return this._loading;
  }
  call(msg) { return this.conn.sendMessagePromise(msg); }
}
function fwSource(hass) {
  const conn = hass.connection;
  if (!conn.__fotowand) conn.__fotowand = new FwSource(conn);
  return conn.__fotowand;
}

// Auswertung eines Fotos für Filter und Anzeige.
function photoOf(data, cell) { return cell && cell.photo ? data.photos[cell.photo] : null; }
function personsById(data) { const m = {}; data.persons.forEach(p => { m[p.id] = p; }); return m; }
function matches(ph, f) {
  if (!f || (!f.person && !f.country && !f.year)) return null;
  if (!ph) return false;
  if (f.person && !(ph.persons || []).includes(f.person)) return false;
  if (f.country && ph.country !== f.country) return false;
  if (f.year && (ph.date || "").slice(0, 4) !== f.year) return false;
  return true;
}
function filterOptions(data, f) {
  // Jede Auswahlliste zeigt nur Werte, die zu den anderen gewählten Filtern passen.
  f = f || {};
  const used = new Set(), countries = new Set(), years = new Set();
  data.hexes.forEach(c => {
    const ph = photoOf(data, c); if (!ph) return;
    if (matches(ph, { ...f, person: "" }) !== false) (ph.persons || []).forEach(p => used.add(p));
    if (ph.country && matches(ph, { ...f, country: "" }) !== false) countries.add(ph.country);
    if (ph.date && matches(ph, { ...f, year: "" }) !== false) years.add(ph.date.slice(0, 4));
  });
  if (f.person) used.add(f.person);
  if (f.country) countries.add(f.country);
  if (f.year) years.add(f.year);
  return {
    persons: data.persons.filter(p => used.has(p.id)),
    countries: [...countries].sort((a, b) => a.localeCompare(b, "de")),
    years: [...years].sort().reverse(),
  };
}

// ---------------------------------------------------------------- Wand (SVG)

// opts: {filter, edit, selected:"q,r", onHex(cell), onAdd(q,r)}
function renderWall(data, opts) {
  const R = 50, GAP = 0.965;
  const occupied = new Set(data.hexes.map(c => c.q + "," + c.r));
  const slots = [];
  if (opts.edit) {
    const seen = new Set();
    data.hexes.forEach(c => NB.forEach(([dq, dr]) => {
      const k = (c.q + dq) + "," + (c.r + dr);
      if (!occupied.has(k) && !seen.has(k)) { seen.add(k); slots.push([c.q + dq, c.r + dr]); }
    }));
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  [...data.hexes.map(c => [c.q, c.r]), ...slots].forEach(([q, r]) => {
    const [x, y] = hexCenter(q, r, R);
    minX = Math.min(minX, x - R); maxX = Math.max(maxX, x + R);
    minY = Math.min(minY, y - R * SQ3 / 2); maxY = Math.max(maxY, y + R * SQ3 / 2);
  });
  const pad = 4;
  const svg = el("svg", {
    viewBox: `${minX - pad} ${minY - pad} ${maxX - minX + 2 * pad} ${maxY - minY + 2 * pad}`,
    class: "wall", role: "img", "aria-label": "Fotowand",
  });
  const uid = "fwc" + Math.random().toString(36).slice(2, 8);
  const h = SQ3 / 4;
  svg.appendChild(el("defs", null, [el("clipPath", { id: uid, clipPathUnits: "objectBoundingBox" }, [
    el("polygon", { points: `1,0.5 0.75,${0.5 + h} 0.25,${0.5 + h} 0,0.5 0.25,${0.5 - h} 0.75,${0.5 - h}` }),
  ])]));
  const f = opts.filter;
  const top = [];
  data.hexes.forEach(cell => {
    const ph = photoOf(data, cell);
    const [cx, cy] = hexCenter(cell.q, cell.r, R);
    const m = matches(ph, f);
    const g = el("g", { class: "hex" + (m === false ? " dim" : ""), tabindex: "0", role: "button",
      "aria-label": ph ? (ph.note || placeText(ph) || "Foto") : "leere Wabe" });
    const Rd = R * GAP;
    if (ph && ph.url_tile) {
      g.appendChild(el("image", { href: ph.url_tile, x: cx - Rd, y: cy - Rd, width: 2 * Rd, height: 2 * Rd,
        "clip-path": `url(#${uid})`, preserveAspectRatio: "none", loading: "lazy" }));
    } else {
      g.appendChild(el("polygon", { points: hexPoints(cx, cy, Rd), class: ph ? "missing" : "empty" }));
      if (ph) g.appendChild(el("text", { x: cx, y: cy + 8, class: "mark" }, ["?"]));
      else if (opts.edit) g.appendChild(el("text", { x: cx, y: cy + 8, class: "mark" }, ["＋"]));
    }
    g.appendChild(el("polygon", { points: hexPoints(cx, cy, Rd), class: "hit" }));
    const act = () => opts.onHex && opts.onHex(cell);
    g.addEventListener("click", act);
    g.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); act(); } });
    svg.appendChild(g);
    const key = cell.q + "," + cell.r;
    if (m === true) {
      const col = f.person ? HL.person : f.country ? HL.country : HL.year;
      top.push(el("polygon", { points: hexPoints(cx, cy, Rd - 2), class: "hl", stroke: col }));
    }
    if (opts.selected === key) top.push(el("polygon", { points: hexPoints(cx, cy, Rd - 2), class: "hl sel" }));
  });
  slots.forEach(([q, r]) => {
    const [cx, cy] = hexCenter(q, r, R);
    const g = el("g", { class: "slot", tabindex: "0", role: "button", "aria-label": "Wabe hinzufügen" }, [
      el("polygon", { points: hexPoints(cx, cy, R * GAP) }),
      el("text", { x: cx, y: cy + 8, class: "mark" }, ["+"]),
    ]);
    const act = () => opts.onAdd && opts.onAdd(q, r);
    g.addEventListener("click", act);
    g.addEventListener("keydown", e => { if (e.key === "Enter") act(); });
    svg.appendChild(g);
  });
  top.forEach(n => svg.appendChild(n));
  return svg;
}

function renderFilters(data, f, onChange) {
  const o = filterOptions(data, f);
  const sel = (key, label, items) => el("select", { "aria-label": label, onchange: e => { const nf = { person: "", country: "", year: "", ...f }; nf[key] = e.target.value; onChange(nf); } }, [
    el("option", { value: "" }, [label]),
    ...items.map(([v, t]) => el("option", { value: v, selected: f[key] === v }, [t])),
  ]);
  return el("div", { class: "filters" }, [
    sel("person", "Person", o.persons.map(p => [p.id, personName(p)])),
    sel("country", "Land", o.countries.map(c => [c, c])),
    sel("year", "Jahr", o.years.map(y => [y, y])),
    (f.person || f.country || f.year) ? el("button", { class: "btn flat", onclick: () => onChange({ person: "", country: "", year: "" }) }, ["Zurücksetzen"]) : null,
  ]);
}

// ---------------------------------------------------------------- Detailansicht

// Liste der Fotos in Wand-Reihenfolge (oben links nach unten rechts) für Blättern.
function photoCells(data) {
  return data.hexes.filter(c => photoOf(data, c)).slice().sort((a, b) => {
    const [ax, ay] = hexCenter(a.q, a.r, 1), [bx, by] = hexCenter(b.q, b.r, 1);
    return Math.abs(ay - by) > 0.6 ? ay - by : ax - bx;
  });
}

function renderDetail(data, cell, opts) {
  const ph = photoOf(data, cell);
  const pm = personsById(data);
  const today = new Date();
  const list = photoCells(data);
  const idx = list.findIndex(c => c.q === cell.q && c.r === cell.r);
  const go = d => { const n = list[(idx + d + list.length) % list.length]; if (n) opts.onNavigate(n); };
  const meta = [];
  if (ph.date) meta.push(el("div", { class: "d-date" }, [fmtDate(ph.date) + (yearsAgo(ph.date, today) > 0 ? " · " + agoText(yearsAgo(ph.date, today)) : "")]));
  if (placeText(ph)) meta.push(el("div", { class: "d-place" }, [placeText(ph)]));
  if ((ph.persons || []).length) meta.push(el("div", { class: "d-persons" }, (ph.persons || []).map(id => el("span", { class: "chip" }, [personName(pm[id])]))));
  if (ph.note) meta.push(el("p", { class: "d-note" }, [ph.note]));
  const box = el("div", { class: "overlay", onclick: e => { if (e.target === box) opts.onClose(); } }, [
    el("div", { class: "detail", role: "dialog", "aria-modal": "true" }, [
      el("div", { class: "d-img" }, [
        ph.url_full ? el("img", { src: ph.url_full, alt: ph.note || "Foto" }) : el("div", { class: "d-missing" }, ["Bilddatei fehlt noch (Import)."]),
        list.length > 1 ? el("button", { class: "nav prev", "aria-label": "Vorheriges Foto", onclick: () => go(-1) }, ["‹"]) : null,
        list.length > 1 ? el("button", { class: "nav next", "aria-label": "Nächstes Foto", onclick: () => go(1) }, ["›"]) : null,
      ]),
      el("div", { class: "d-info" }, [
        ...meta,
        el("div", { class: "d-actions" }, [
          opts.onEdit ? el("button", { class: "btn", onclick: () => opts.onEdit(cell) }, ["Bearbeiten"]) : null,
          el("button", { class: "btn primary", onclick: opts.onClose }, ["Schließen"]),
        ]),
      ]),
    ]),
  ]);
  box.addEventListener("keydown", e => {
    if (e.key === "Escape") opts.onClose();
    if (e.key === "ArrowLeft") go(-1);
    if (e.key === "ArrowRight") go(1);
  });
  box.tabIndex = -1;
  setTimeout(() => box.focus(), 0);
  return box;
}

// ---------------------------------------------------------------- Rückblick

// Reihenfolge: gleicher Tag, gleiche Woche (±3 Tage), gleicher Monat, dann alle übrigen.
// Innerhalb jeder Gruppe täglich neu gemischt, damit die Karte jeden Tag ein anderes Bild zeigt.
function rueckblick(data, today) {
  const t = today || new Date();
  const seed = isoToday(t);
  const tm = t.getMonth() + 1, td = t.getDate(), ty = t.getFullYear();
  const tdoy = dayOfYear(tm, td);
  const groups = { day: [], week: [], month: [], rest: [] };
  Object.entries(data.photos).forEach(([id, ph]) => {
    if (!ph.url_full) return;
    const cell = data.hexes.find(c => c.photo === id);
    if (!cell) return;
    const item = { id, ph, cell };
    if (ph.date) {
      const [y, m, d] = ph.date.split("-").map(Number);
      if (y < ty) {
        let diff = Math.abs(dayOfYear(m, d) - tdoy); diff = Math.min(diff, 365 - diff);
        if (m === tm && d === td) { groups.day.push(item); return; }
        if (diff <= 3) { groups.week.push(item); return; }
        if (m === tm) { groups.month.push(item); return; }
      }
    }
    groups.rest.push(item);
  });
  const out = [];
  for (const [kind, items] of Object.entries(groups)) {
    items.sort((a, b) => hash(seed + a.id) - hash(seed + b.id));
    items.forEach(it => {
      let label;
      const n = it.ph.date ? ty - Number(it.ph.date.slice(0, 4)) : 0;
      if (kind === "day") label = `Heute ${agoText(n)}`;
      else if (kind === "week") label = `Diese Woche ${agoText(n)}`;
      else if (kind === "month") label = `Im ${MONTHS[tm - 1]} ${agoText(n)}`;
      else label = it.ph.date ? `${MONTHS[Number(it.ph.date.slice(5, 7)) - 1]} ${it.ph.date.slice(0, 4)}` : "Aus der Fotowand";
      out.push({ ...it, kind, label });
    });
  }
  return out;
}

// ---------------------------------------------------------------- Stile

const BASE_CSS = `
:host{display:block}
*{box-sizing:border-box}
ha-card{display:block}
.btn{font:inherit;font-size:14px;border:1px solid var(--divider-color,#ddd);background:var(--card-background-color,#fff);color:var(--primary-text-color);border-radius:8px;padding:6px 12px;cursor:pointer;min-height:36px}
.btn.primary{background:var(--primary-color);border-color:var(--primary-color);color:var(--text-primary-color,#fff)}
.btn.flat{border-color:transparent;background:transparent;color:var(--primary-color)}
.btn.danger{color:var(--error-color,#db4437)}
.btn:disabled{opacity:.5;cursor:default}
.btn:focus-visible,select:focus-visible,input:focus-visible,textarea:focus-visible,.hex:focus-visible,.slot:focus-visible{outline:2px solid var(--primary-color);outline-offset:2px}
select,input,textarea{font:inherit;font-size:14px;color:var(--primary-text-color);background:var(--card-background-color,#fff);border:1px solid var(--divider-color,#ddd);border-radius:8px;padding:6px 8px;min-height:36px;min-width:0}
.filters{display:flex;flex-wrap:wrap;gap:8px;align-items:center;flex:1}
.filters select{flex:1 1 120px;max-width:220px}
svg.wall{display:block;width:100%;height:auto;user-select:none;-webkit-user-select:none}
.hex,.slot{cursor:pointer}
.hex .hit{fill:transparent;stroke:none}
.hex:hover .hit{fill:rgba(255,255,255,.12)}
.hex.dim{opacity:.22}
.hex .empty{fill:var(--secondary-background-color,#2a2a2a);stroke:none}
.hex .missing{fill:#555}
.mark{text-anchor:middle;font-size:26px;fill:var(--secondary-text-color,#888);pointer-events:none;font-family:sans-serif}
.slot polygon{fill:transparent;stroke:var(--divider-color,#bbb);stroke-width:1.5;stroke-dasharray:5 4}
.slot:hover polygon{fill:rgba(127,127,127,.12)}
.hl{fill:none;stroke-width:4;pointer-events:none}
.hl.sel{stroke:var(--primary-color);stroke-width:5}
.chip{display:inline-flex;align-items:center;gap:4px;font-size:13px;border-radius:999px;padding:3px 10px;background:var(--secondary-background-color,#eee);color:var(--primary-text-color)}
.overlay{position:fixed;inset:0;z-index:9;background:rgba(0,0,0,.72);display:flex;align-items:center;justify-content:center;padding:16px}
.overlay:focus{outline:none}
.detail{background:var(--card-background-color,#fff);color:var(--primary-text-color);border-radius:14px;overflow:hidden;display:flex;max-width:min(1200px,100%);max-height:100%;width:100%}
.d-img{position:relative;flex:1 1 auto;background:#000;display:flex;align-items:center;justify-content:center;min-height:200px}
.d-img img{display:block;max-width:100%;max-height:calc(100vh - 32px);object-fit:contain}
.d-missing{color:#ccc;padding:40px}
.nav{position:absolute;top:50%;transform:translateY(-50%);width:44px;height:44px;border-radius:50%;border:0;background:rgba(0,0,0,.45);color:#fff;font-size:28px;line-height:1;cursor:pointer}
.nav.prev{left:8px}.nav.next{right:8px}
.d-info{flex:0 0 300px;padding:20px;display:flex;flex-direction:column;gap:10px;overflow:auto}
.d-date{font-size:18px;font-weight:600}
.d-place{color:var(--secondary-text-color)}
.d-persons{display:flex;flex-wrap:wrap;gap:6px}
.d-note{margin:0;white-space:pre-wrap}
.d-actions{margin-top:auto;display:flex;gap:8px;justify-content:flex-end;padding-top:12px}
@media (max-width:760px){.detail{flex-direction:column;overflow:auto}.d-info{flex:0 0 auto}.d-img img{max-height:60vh}}
.msg{padding:16px;color:var(--secondary-text-color)}
.msg.err{color:var(--error-color,#db4437)}
`;

// ---------------------------------------------------------------- Karte: ganze Wand

class FotowandCard extends HTMLElement {
  static getStubConfig() { return { filter: true }; }
  setConfig(c) { this._cfg = { filter: true, ...(c || {}) }; this._f = { person: "", country: "", year: "" }; this._render(); }
  getCardSize() { return 8; }
  getGridOptions() { return { columns: "full", rows: "auto", min_columns: 6 }; }
  set hass(h) {
    this._hass = h;
    if (!this._detach && this.isConnected) this._attach();
  }
  connectedCallback() { if (this._hass && !this._detach) this._attach(); }
  disconnectedCallback() { if (this._detach) { this._detach(); this._detach = null; } }
  _attach() {
    const src = fwSource(this._hass);
    this._detach = src.attach((d, err) => { this._data = d; this._err = err; this._render(); });
  }
  _render() {
    if (!this._cfg) return;
    if (!this.shadowRoot) { this.attachShadow({ mode: "open" }); }
    const root = this.shadowRoot;
    root.textContent = "";
    root.appendChild(el("style", null, [BASE_CSS + `
      ha-card{padding:12px;display:flex;flex-direction:column;gap:10px;height:100%}
      .head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
      .title{font-size:18px;font-weight:500;margin-right:auto}
      .wrapw{flex:1;min-height:0;display:flex;align-items:center;justify-content:center}`]));
    const card = el("ha-card");
    root.appendChild(card);
    if (!this._data) { card.appendChild(el("div", { class: "msg" + (this._err ? " err" : "") }, [this._err ? "Fotowand nicht erreichbar: " + this._err : "Lade Fotowand …"])); return; }
    const head = el("div", { class: "head" }, [
      this._cfg.title ? el("div", { class: "title" }, [this._cfg.title]) : null,
      this._cfg.filter !== false ? renderFilters(this._data, this._f, f => { this._f = f; this._render(); }) : null,
    ]);
    if (head.childNodes.length) card.appendChild(head);
    card.appendChild(el("div", { class: "wrapw" }, [renderWall(this._data, {
      filter: this._f,
      onHex: cell => { if (photoOf(this._data, cell)) this._open(cell); },
    })]));
    if (this._detail) this._showDetail(this._detail);
  }
  _open(cell) { this._detail = cell; this._showDetail(cell); }
  _showDetail(cell) {
    const root = this.shadowRoot;
    const old = root.querySelector(".overlay"); if (old) old.remove();
    if (!photoOf(this._data, cell)) { this._detail = null; return; }
    root.appendChild(renderDetail(this._data, cell, {
      onClose: () => { this._detail = null; const o = root.querySelector(".overlay"); if (o) o.remove(); },
      onNavigate: c => this._open(c),
      onEdit: c => { this._detail = null; navigateTo(`/fotowand?edit=${c.q},${c.r}`); },
    }));
  }
}

function navigateTo(path) {
  history.pushState(null, "", path);
  window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
}

// ---------------------------------------------------------------- Karte: Rückblick

class FotowandRueckblickCard extends HTMLElement {
  static getStubConfig() { return {}; }
  setConfig(c) { this._cfg = { ...(c || {}) }; this._step = 0; this._render(); }
  getCardSize() { return 5; }
  getGridOptions() { return { columns: 12, rows: 5, min_rows: 3, min_columns: 6 }; }
  set hass(h) { this._hass = h; if (!this._detach && this.isConnected) this._attach(); }
  connectedCallback() {
    if (this._hass && !this._detach) this._attach();
    // Um Mitternacht neu auswählen.
    this._timer = setInterval(() => { const d = isoToday(new Date()); if (d !== this._day) { this._step = 0; this._render(); } }, 60000);
  }
  disconnectedCallback() { if (this._detach) { this._detach(); this._detach = null; } clearInterval(this._timer); }
  _attach() { this._detach = fwSource(this._hass).attach((d, err) => { this._data = d; this._err = err; this._render(); }); }
  _render() {
    if (!this._cfg) return;
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    const root = this.shadowRoot;
    root.textContent = "";
    root.appendChild(el("style", null, [BASE_CSS + `
      :host{height:100%}
      ha-card{position:relative;overflow:hidden;height:100%;min-height:${this._cfg.height || "220px"};cursor:pointer;background:#111}
      .bg{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
      .shade{position:absolute;inset:auto 0 0 0;padding:40px 14px 12px;background:linear-gradient(transparent,rgba(0,0,0,.78));color:#fff;display:flex;flex-direction:column;gap:2px}
      .lbl{font-size:18px;font-weight:600;text-shadow:0 1px 3px rgba(0,0,0,.6)}
      .sub{font-size:13px;opacity:.92}
      .ppl{font-size:12.5px;opacity:.85}
      .more{position:absolute;top:8px;right:8px;width:36px;height:36px;border-radius:50%;border:0;background:rgba(0,0,0,.45);color:#fff;font-size:22px;cursor:pointer}
      .empty{display:flex;align-items:center;justify-content:center;height:100%;color:#ccc;padding:16px;text-align:center}`]));
    const card = el("ha-card");
    root.appendChild(card);
    if (!this._data) { card.appendChild(el("div", { class: "empty" }, [this._err ? "Fotowand nicht erreichbar" : "Lade …"])); return; }
    this._day = isoToday(new Date());
    const list = rueckblick(this._data);
    if (!list.length) { card.appendChild(el("div", { class: "empty" }, ["Noch keine Fotos in der Fotowand"])); return; }
    const it = list[this._step % list.length];
    const pm = personsById(this._data);
    const sub = [it.ph.date ? fmtDate(it.ph.date) : "", placeText(it.ph)].filter(Boolean).join(" · ");
    const ppl = (it.ph.persons || []).map(id => personName(pm[id])).join(", ");
    card.appendChild(el("img", { class: "bg", src: it.ph.url_full, alt: it.ph.note || it.label }));
    card.appendChild(el("div", { class: "shade" }, [
      el("div", { class: "lbl" }, [this._cfg.title ? this._cfg.title + " · " + it.label : it.label]),
      sub ? el("div", { class: "sub" }, [sub]) : null,
      ppl ? el("div", { class: "ppl" }, [ppl]) : null,
    ]));
    if (list.length > 1) card.appendChild(el("button", { class: "more", "aria-label": "Nächstes Foto", onclick: e => { e.stopPropagation(); this._step++; this._render(); } }, ["›"]));
    card.addEventListener("click", () => {
      root.appendChild(renderDetail(this._data, it.cell, {
        onClose: () => { const o = root.querySelector(".overlay"); if (o) o.remove(); },
        onNavigate: c => { const o = root.querySelector(".overlay"); if (o) o.remove(); root.appendChild(renderDetail(this._data, c, this._dOpts())); },
        onEdit: c => navigateTo(`/fotowand?edit=${c.q},${c.r}`),
      }));
    });
  }
  _dOpts() {
    const root = this.shadowRoot;
    const opts = {
      onClose: () => { const o = root.querySelector(".overlay"); if (o) o.remove(); },
      onNavigate: c => { opts.onClose(); root.appendChild(renderDetail(this._data, c, opts)); },
      onEdit: c => navigateTo(`/fotowand?edit=${c.q},${c.r}`),
    };
    return opts;
  }
}

// ---------------------------------------------------------------- Seitenleisten-App

const PANEL_CSS = `
:host{display:block;min-height:100vh;background:var(--primary-background-color);color:var(--primary-text-color);font-family:var(--paper-font-body1_-_font-family,Roboto,sans-serif)}
.top{position:sticky;top:0;z-index:3;display:flex;align-items:center;gap:4px;height:var(--header-height,56px);padding:0 8px;background:var(--app-header-background-color,var(--primary-color));color:var(--app-header-text-color,#fff);padding-top:env(safe-area-inset-top,0)}
.top .name{font-size:20px;margin:0 12px 0 4px;white-space:nowrap}
.top a.back{color:inherit;text-decoration:none;font-size:22px;padding:8px}
.tabs{display:flex;gap:2px;overflow-x:auto;margin-left:auto}
.tab{font:inherit;font-size:14px;color:inherit;background:transparent;border:0;border-bottom:2px solid transparent;padding:16px 12px 14px;cursor:pointer;white-space:nowrap;opacity:.8}
.tab[aria-selected=true]{border-bottom-color:currentColor;opacity:1}
.page{max-width:1400px;margin:0 auto;padding:16px;display:flex;flex-direction:column;gap:14px}
.bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.bar .filters{flex:1}
.switch{display:inline-flex;gap:6px;align-items:center;font-size:14px;cursor:pointer}
.panelcard{background:var(--card-background-color);border-radius:var(--ha-card-border-radius,12px);border:1px solid var(--divider-color);padding:16px}
.wallbox{padding:8px}
.hint{color:var(--secondary-text-color);font-size:13px;margin:0}
.status{font-size:13px;color:var(--success-color,#43a047)}
.status.err{color:var(--error-color,#db4437)}
/* Editor */
.editor{background:var(--card-background-color);color:var(--primary-text-color);border-radius:14px;display:grid;grid-template-columns:minmax(0,1fr) 340px;max-width:1300px;width:100%;max-height:100%;overflow:hidden}
.stagewrap{background:#111;display:flex;flex-direction:column;min-height:300px}
.stage{position:relative;flex:1;display:flex;align-items:center;justify-content:center;overflow:hidden;touch-action:none}
.stage img{display:block;max-width:100%;max-height:calc(100vh - 150px);user-select:none;-webkit-user-drag:none}
.imgbox{position:relative;line-height:0;max-width:100%}
.stage svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
.stage .mask{fill:rgba(0,0,0,.55);fill-rule:evenodd;pointer-events:none}
.stage .frame{fill:transparent;stroke:#fff;stroke-width:2;cursor:move;vector-effect:non-scaling-stroke}
.tools{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:10px;background:#1b1b1b;color:#eee}
.tools input[type=range]{flex:1;min-width:120px}
.tools .btn{background:#2a2a2a;color:#eee;border-color:#444}
.nophoto{color:#ccc;padding:40px;text-align:center;display:flex;flex-direction:column;gap:12px;align-items:center}
.form{padding:16px;display:flex;flex-direction:column;gap:12px;overflow:auto;max-height:calc(100vh - 32px)}
.form label{display:flex;flex-direction:column;gap:4px;font-size:13px;color:var(--secondary-text-color)}
.form .row{display:flex;gap:8px}
.form .row>*{flex:1;min-width:0}
.form input,.form textarea{width:100%}
.persons{display:flex;flex-wrap:wrap;gap:6px}
.chip button{border:0;background:transparent;color:inherit;cursor:pointer;font-size:15px;padding:0 0 0 2px;line-height:1}
.preview{width:120px;height:104px;align-self:center;clip-path:polygon(25% 0,75% 0,100% 50%,75% 100%,25% 100%,0 50%);background:#333 no-repeat}
.actions{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end;margin-top:auto}
.danger-zone{display:flex;flex-wrap:wrap;gap:8px;border-top:1px solid var(--divider-color);padding-top:12px}
@media (max-width:520px){.top .name{display:none}.overlay{padding:0}.editor{border-radius:0}}
@media (max-width:860px){.editor{grid-template-columns:1fr;overflow:auto}.form{max-height:none}.stage img{max-height:55vh}}
/* Statistik */
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:14px}
.kpi .v{font-size:28px;font-weight:600}
.kpi .l{color:var(--secondary-text-color);font-size:13px}
.panelcard h3{margin:0 0 10px;font-size:16px;font-weight:500}
.barrow{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px 8px;font-size:14px;margin-bottom:8px}
.barrow .b{grid-column:1 / -1;height:6px;border-radius:3px;background:var(--secondary-background-color,#eee);overflow:hidden}
.barrow .b i{display:block;height:100%;background:var(--primary-color)}
.barrow .n{text-align:right;color:var(--secondary-text-color);font-variant-numeric:tabular-nums}
/* Personen */
table{width:100%;border-collapse:collapse;font-size:14px}
td,th{padding:8px 6px;border-bottom:1px solid var(--divider-color);text-align:left}
td.num,th.num{text-align:right}
td .row{display:flex;gap:6px}
.importstep{display:flex;flex-direction:column;gap:10px}
.missinglist{font-size:13px;color:var(--secondary-text-color);max-height:180px;overflow:auto;columns:2 220px}
progress{width:100%}
`;

class FotowandPanel extends HTMLElement {
  constructor() {
    super();
    this.ui = { tab: "wand", f: { person: "", country: "", year: "" }, edit: false, detail: null, editor: null, msg: "", err: false };
  }
  set hass(h) {
    const first = !this._hass;
    this._hass = h;
    if (this._menu) { this._menu.hass = h; }
    if (first && this.isConnected) this._start();
  }
  set narrow(v) { this._narrow = v; if (this._menu) this._menu.narrow = v; }
  set panel(p) { this._panel = p; }
  set route(r) { this._route = r; }
  connectedCallback() { if (this._hass && !this._detach) this._start(); }
  disconnectedCallback() { if (this._detach) { this._detach(); this._detach = null; } }

  _start() {
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    const p = new URLSearchParams(location.search);
    this._back = (p.get("back") || "").startsWith("/") ? p.get("back") : "";
    const ed = (p.get("edit") || "").split(",").map(Number);
    if (ed.length === 2 && ed.every(Number.isFinite)) this._pendingEdit = ed;
    this.src = fwSource(this._hass);
    this._detach = this.src.attach((d, err) => {
      this.data = d;
      if (err) this._status("Konnte nicht laden: " + err, true);
      if (this._pendingEdit && d) {
        const [q, r] = this._pendingEdit; this._pendingEdit = null;
        const cell = d.hexes.find(c => c.q === q && c.r === r);
        if (cell) this._openEditor(cell);
      }
      // Offenen Editor nicht überschreiben, nur Wand und Listen neu zeichnen.
      this.render();
    });
  }

  _status(msg, err) { this.ui.msg = msg; this.ui.err = !!err; clearTimeout(this._mt); if (msg && !err) this._mt = setTimeout(() => { this.ui.msg = ""; this.render(); }, 4000); }

  render() {
    const root = this.shadowRoot; if (!root) return;
    const keepEditor = root.querySelector(".overlay.ed");
    root.textContent = "";
    root.appendChild(el("style", null, [BASE_CSS + PANEL_CSS]));
    if (!this._menu) { this._menu = document.createElement("ha-menu-button"); }
    this._menu.hass = this._hass; this._menu.narrow = this._narrow;
    const tabs = [["wand", "Wand"], ["personen", "Personen"], ["statistik", "Statistik"], ["import", "Import"]];
    root.appendChild(el("div", { class: "top" }, [
      this._back ? el("a", { class: "back", href: this._back, "aria-label": "Zurück", onclick: e => { e.preventDefault(); navigateTo(this._back); } }, ["←"]) : this._menu,
      el("div", { class: "name" }, ["Fotowand"]),
      el("div", { class: "tabs", role: "tablist" }, tabs.map(([k, t]) => el("button", { class: "tab", role: "tab", "aria-selected": String(this.ui.tab === k), onclick: () => { this.ui.tab = k; this.render(); } }, [t]))),
    ]));
    const page = el("div", { class: "page" });
    root.appendChild(page);
    if (this.ui.msg) page.appendChild(el("div", { class: "status" + (this.ui.err ? " err" : ""), role: "status" }, [this.ui.msg]));
    if (!this.data) { page.appendChild(el("div", { class: "msg" }, ["Lade …"])); return; }
    ({ wand: () => this._wand(page), personen: () => this._persons(page), statistik: () => this._stats(page), import: () => this._import(page) })[this.ui.tab]();
    if (this.ui.detail && !this.ui.editor) this._renderDetail();
    if (keepEditor) root.appendChild(keepEditor);
  }

  // ---- Wand
  _wand(page) {
    const d = this.data;
    const missing = Object.values(d.photos).filter(p => p.missing).length;
    if (missing) page.appendChild(el("div", { class: "panelcard" }, [`${missing} Fotos haben noch keine Bilddatei. `, el("button", { class: "btn flat", onclick: () => { this.ui.tab = "import"; this.render(); } }, ["Zum Import"])]));
    page.appendChild(el("div", { class: "bar" }, [
      renderFilters(d, this.ui.f, f => { this.ui.f = f; this.render(); }),
      el("label", { class: "switch" }, [
        el("input", { type: "checkbox", checked: this.ui.edit, onchange: e => { this.ui.edit = e.target.checked; this.render(); } }),
        "Bearbeiten",
      ]),
    ]));
    if (this.ui.edit) page.appendChild(el("p", { class: "hint" }, ["Tippe auf eine Wabe, um Foto, Ausschnitt und Angaben zu ändern, oder auf ein gestricheltes + für eine neue Wabe."]));
    page.appendChild(el("div", { class: "panelcard wallbox" }, [renderWall(d, {
      filter: this.ui.f, edit: this.ui.edit,
      onHex: cell => {
        if (this.ui.edit || !photoOf(d, cell)) this._openEditor(cell);
        else { this.ui.detail = cell; this._renderDetail(); }
      },
      onAdd: async (q, r) => {
        try {
          await this.src.call({ type: "fotowand/hex_add", q, r });
          await this.src.reload();
          this._openEditor({ q, r, photo: null });
        } catch (e) { this._status("Wabe nicht angelegt: " + errText(e), true); this.render(); }
      },
    })]));
  }

  _renderDetail() {
    const root = this.shadowRoot;
    const old = root.querySelector(".overlay:not(.ed)"); if (old) old.remove();
    const cell = this.ui.detail;
    if (!cell || !photoOf(this.data, cell)) { this.ui.detail = null; return; }
    root.appendChild(renderDetail(this.data, cell, {
      onClose: () => { this.ui.detail = null; const o = root.querySelector(".overlay:not(.ed)"); if (o) o.remove(); },
      onNavigate: c => { this.ui.detail = c; this._renderDetail(); },
      onEdit: c => { this.ui.detail = null; const o = root.querySelector(".overlay:not(.ed)"); if (o) o.remove(); this._openEditor(c); },
    }));
  }

  // ---- Editor
  _openEditor(cell) {
    const d = this.data;
    const live = d.hexes.find(c => c.q === cell.q && c.r === cell.r) || cell;
    const ph = photoOf(d, live);
    this.ui.editor = {
      q: live.q, r: live.r,
      form: ph ? { note: ph.note || "", date: ph.date || "", city: ph.city || "", country: ph.country || "", persons: [...(ph.persons || [])] } : null,
      crop: ph && ph.w ? { x: ph.x, y: ph.y, s: ph.s } : null,
      dirty: false, busy: false, confirm: "",
    };
    this._drawEditor();
  }
  _closeEditor() {
    this.ui.editor = null;
    const o = this.shadowRoot.querySelector(".overlay.ed"); if (o) o.remove();
    this.render();
  }
  _edPhoto() { const e = this.ui.editor; return photoOf(this.data, this.data.hexes.find(c => c.q === e.q && c.r === e.r)); }

  _drawEditor() {
    const root = this.shadowRoot;
    const old = root.querySelector(".overlay.ed"); if (old) old.remove();
    const e = this.ui.editor; if (!e) return;
    const d = this.data;
    const ph = this._edPhoto();
    if (ph && !e.form) e.form = { note: ph.note || "", date: ph.date || "", city: ph.city || "", country: ph.country || "", persons: [...(ph.persons || [])] };
    if (ph && ph.w && !e.crop) e.crop = { x: ph.x, y: ph.y, s: ph.s };
    const fileInput = el("input", { type: "file", accept: "image/*", hidden: true, onchange: ev => { const f = ev.target.files[0]; if (f) this._upload(f); } });
    const pick = () => fileInput.click();

    // Bildbereich mit verschiebbarer Wabe
    let stageWrap;
    if (ph && ph.url_full && ph.w) {
      const img = el("img", { src: ph.url_full, alt: "", draggable: "false" });
      const W = ph.w, H = ph.h;
      const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none" });
      const mask = el("path", { class: "mask" });
      const frame = el("polygon", { class: "frame" });
      svg.append(mask, frame);
      const preview = el("div", { class: "preview" });
      const size = el("input", { type: "range", min: Math.max(10, Math.round(Math.min(W, H) * 0.05)), max: Math.round(Math.max(W, H) * 0.75), step: 1, value: Math.round(e.crop.s), "aria-label": "Größe der Wabe" });
      const draw = () => {
        const { x, y, s } = e.crop;
        frame.setAttribute("points", hexPoints(x, y, s));
        mask.setAttribute("d", `M0 0H${W}V${H}H0Z M` + hexPoints(x, y, s).split(" ").join(" L") + "Z");
        // Vorschau: Quadrat 2s um die Mitte auf 120 px skaliert
        const k = 120 / (2 * s);
        preview.style.backgroundImage = `url("${ph.url_full}")`;
        preview.style.backgroundSize = `${W * k}px ${H * k}px`;
        preview.style.backgroundPosition = `${-(x - s) * k}px ${-(y - s) * k - (120 - 104) / 2}px`;
        size.value = Math.round(s);
      };
      // Bildschirm-Pixel -> Bildkoordinaten
      const toImg = ev => { const b = img.getBoundingClientRect(); return [(ev.clientX - b.left) / b.width * W, (ev.clientY - b.top) / b.height * H]; };
      let drag = null;
      frame.addEventListener("pointerdown", ev => { ev.preventDefault(); frame.setPointerCapture(ev.pointerId); const [px, py] = toImg(ev); drag = { dx: e.crop.x - px, dy: e.crop.y - py }; });
      frame.addEventListener("pointermove", ev => { if (!drag) return; const [px, py] = toImg(ev); e.crop.x = Math.round(px + drag.dx); e.crop.y = Math.round(py + drag.dy); e.dirty = true; draw(); });
      frame.addEventListener("pointerup", () => { drag = null; });
      frame.addEventListener("pointercancel", () => { drag = null; });
      const stage = el("div", { class: "stage" }, [el("div", { class: "imgbox" }, [img, svg])]);
      stage.addEventListener("wheel", ev => { ev.preventDefault(); e.crop.s = Math.max(10, Math.round(e.crop.s * (ev.deltaY > 0 ? 0.95 : 1.05))); e.dirty = true; draw(); }, { passive: false });
      const nudge = (dx, dy) => { e.crop.x += dx * Math.max(1, e.crop.s * 0.02); e.crop.y += dy * Math.max(1, e.crop.s * 0.02); e.dirty = true; draw(); };
      stage.tabIndex = 0;
      stage.addEventListener("keydown", ev => {
        const m = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[ev.key];
        if (m) { ev.preventDefault(); nudge(...m); }
        if (ev.key === "+") { e.crop.s *= 1.03; e.dirty = true; draw(); }
        if (ev.key === "-") { e.crop.s *= 0.97; e.dirty = true; draw(); }
      });
      size.addEventListener("input", () => { e.crop.s = Number(size.value); e.dirty = true; draw(); });
      draw();
      e._preview = preview;
      stageWrap = el("div", { class: "stagewrap" }, [stage, el("div", { class: "tools" }, [
        el("button", { class: "btn", title: "Gegen den Uhrzeigersinn drehen", onclick: () => this._rotate(-90) }, ["⟲"]),
        el("button", { class: "btn", title: "Im Uhrzeigersinn drehen", onclick: () => this._rotate(90) }, ["⟳"]),
        el("span", null, ["Größe"]), size,
        el("button", { class: "btn", onclick: pick }, ["Anderes Foto"]),
      ])]);
    } else {
      stageWrap = el("div", { class: "stagewrap" }, [el("div", { class: "nophoto" }, [
        ph && ph.missing ? `Bilddatei „${ph.name || "?"}“ fehlt noch. Lade sie hier oder unter Import hoch.` : "Diese Wabe ist noch leer.",
        el("button", { class: "btn primary", onclick: pick, disabled: e.busy }, [e.busy ? "Lade hoch …" : "Foto auswählen"]),
      ])]);
    }

    // Angaben
    let form;
    if (e.form) {
      const pm = personsById(d);
      const f = e.form;
      const set = k => ev => { f[k] = ev.target.value; e.dirty = true; };
      const lists = { cities: new Set(), countries: new Set() };
      Object.values(d.photos).forEach(p => { if (p.city) lists.cities.add(p.city); if (p.country) lists.countries.add(p.country); });
      const personInput = el("input", { list: "fw-people", placeholder: "Name eingeben oder wählen", "aria-label": "Person hinzufügen" });
      const addPerson = async () => {
        const v = personInput.value.trim(); if (!v) return;
        let p = d.persons.find(x => personName(x).toLowerCase() === v.toLowerCase());
        if (!p) {
          const i = v.lastIndexOf(" ");
          const person = i > 0 ? { first: v.slice(0, i), last: v.slice(i + 1) } : { first: v, last: "" };
          try { p = (await this.src.call({ type: "fotowand/person_save", person })).person; await this.src.reload(); }
          catch (err) { this._status("Person nicht angelegt: " + errText(err), true); this.render(); return; }
        }
        if (!f.persons.includes(p.id)) f.persons.push(p.id);
        e.dirty = true; this._drawEditor();
      };
      personInput.addEventListener("keydown", ev => { if (ev.key === "Enter") { ev.preventDefault(); addPerson(); } });
      const pmNow = personsById(this.data);
      form = el("div", { class: "form" }, [
        e._preview || null,
        el("label", null, ["Datum", el("input", { type: "date", value: f.date, oninput: set("date") })]),
        el("div", { class: "row" }, [
          el("label", null, ["Stadt", el("input", { list: "fw-cities", value: f.city, oninput: set("city") })]),
          el("label", null, ["Land", el("input", { list: "fw-countries", value: f.country, oninput: set("country") })]),
        ]),
        el("label", null, ["Personen",
          el("div", { class: "persons" }, f.persons.map(id => el("span", { class: "chip" }, [personName(pmNow[id] || pm[id]),
            el("button", { "aria-label": "entfernen", onclick: () => { f.persons = f.persons.filter(x => x !== id); e.dirty = true; this._drawEditor(); } }, ["×"])]))),
          el("div", { class: "row" }, [personInput, el("button", { class: "btn", style: { flex: "0 0 auto" }, onclick: addPerson }, ["Hinzufügen"])]),
        ]),
        el("label", null, ["Beschreibung", el("textarea", { rows: 3, oninput: set("note") }, [f.note])]),
        el("datalist", { id: "fw-people" }, d.persons.map(p => el("option", { value: personName(p) }))),
        el("datalist", { id: "fw-cities" }, [...lists.cities].sort().map(c => el("option", { value: c }))),
        el("datalist", { id: "fw-countries" }, [...lists.countries].sort().map(c => el("option", { value: c }))),
        el("div", { class: "actions" }, [
          el("button", { class: "btn", onclick: () => this._closeEditor() }, ["Abbrechen"]),
          el("button", { class: "btn primary", disabled: e.busy, onclick: () => this._saveEditor() }, ["Speichern"]),
        ]),
        this._dangerZone(),
      ]);
    } else {
      form = el("div", { class: "form" }, [
        el("p", { class: "hint" }, ["Wähle ein Foto für diese Wabe. Danach legst du den Ausschnitt fest und trägst Datum, Ort und Personen ein."]),
        el("div", { class: "actions" }, [el("button", { class: "btn", onclick: () => this._closeEditor() }, ["Schließen"])]),
        this._dangerZone(),
      ]);
    }
    const box = el("div", { class: "overlay ed" }, [el("div", { class: "editor", role: "dialog", "aria-modal": "true", "aria-label": "Wabe bearbeiten" }, [stageWrap, form, fileInput])]);
    box.addEventListener("keydown", ev => { if (ev.key === "Escape") this._closeEditor(); });
    root.appendChild(box);
  }

  _dangerZone() {
    const e = this.ui.editor;
    const ph = this._edPhoto();
    const ask = (key, label, really, fn) => e.confirm === key
      ? el("button", { class: "btn danger", onclick: fn }, [really])
      : el("button", { class: "btn flat danger", onclick: () => { e.confirm = key; this._drawEditor(); } }, [label]);
    return el("div", { class: "danger-zone" }, [
      ph ? ask("photo", "Foto entfernen", "Wirklich Foto entfernen?", () => this._act({ type: "fotowand/photo_remove", q: e.q, r: e.r }, "Foto entfernt (liegt im Papierkorb unter /media/fotowand)")) : null,
      ask("hex", "Wabe entfernen", "Wirklich Wabe entfernen?", () => this._act({ type: "fotowand/hex_remove", q: e.q, r: e.r }, "Wabe entfernt", true)),
    ]);
  }

  async _act(msg, ok, close) {
    try {
      await this.src.call(msg); await this.src.reload();
      this._status(ok);
      if (close) this._closeEditor(); else { this.ui.editor.form = null; this.ui.editor.crop = null; this.ui.editor.confirm = ""; this._drawEditor(); this.render(); }
    } catch (err) { this._status(errText(err), true); this.render(); }
  }

  async _saveEditor() {
    const e = this.ui.editor;
    const meta = { ...e.form };
    if (e.crop) Object.assign(meta, { x: Math.round(e.crop.x), y: Math.round(e.crop.y), s: Math.max(1, Math.round(e.crop.s)) });
    e.busy = true;
    try {
      await this.src.call({ type: "fotowand/photo_save", q: e.q, r: e.r, meta });
      await this.src.reload();
      this._status("Gespeichert");
      this._closeEditor();
    } catch (err) { e.busy = false; this._status("Nicht gespeichert: " + errText(err), true); this.render(); }
  }

  async _rotate(delta) {
    const e = this.ui.editor; const ph = this._edPhoto();
    const rot = (((ph.rot || 0) + delta) % 360 + 360) % 360;
    try {
      // Angaben mitspeichern, damit nichts verloren geht; der Ausschnitt startet nach dem Drehen neu.
      await this.src.call({ type: "fotowand/photo_save", q: e.q, r: e.r, meta: { ...e.form, rot } });
      await this.src.reload();
      e.crop = null; this._drawEditor();
    } catch (err) { this._status("Drehen fehlgeschlagen: " + errText(err), true); this.render(); }
  }

  async _upload(file) {
    const e = this.ui.editor;
    e.busy = true; this._drawEditor();
    try {
      const blob = await prepareImage(file);
      const fd = new FormData();
      fd.append("q", String(e.q)); fd.append("r", String(e.r));
      fd.append("file", blob, file.name);
      const res = await this._hass.fetchWithAuth("/api/fotowand/upload", { method: "POST", body: fd });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || res.statusText);
      // Angaben, die schon eingetragen waren, behalten.
      const keep = e.form;
      await this.src.reload();
      e.busy = false; e.crop = null; e.form = keep && this._edPhoto() ? keep : null;
      this._status("Foto hochgeladen. Jetzt den Ausschnitt festlegen und speichern.");
      this._drawEditor(); this.render();
    } catch (err) { e.busy = false; this._status("Hochladen fehlgeschlagen: " + errText(err), true); this._drawEditor(); this.render(); }
  }

  // ---- Personen
  _persons(page) {
    const d = this.data;
    const count = {};
    Object.values(d.photos).forEach(p => (p.persons || []).forEach(id => { count[id] = (count[id] || 0) + 1; }));
    const editing = this.ui.personEdit;
    const rows = d.persons.map(p => {
      if (editing && editing.id === p.id) {
        const fi = el("input", { value: editing.first, "aria-label": "Vorname", oninput: ev => { editing.first = ev.target.value; } });
        const la = el("input", { value: editing.last, "aria-label": "Nachname", oninput: ev => { editing.last = ev.target.value; } });
        return el("tr", null, [el("td", null, [el("div", { class: "row" }, [fi, la])]), el("td", { class: "num" }, [String(count[p.id] || 0)]), el("td", null, [el("div", { class: "row" }, [
          el("button", { class: "btn primary", onclick: async () => {
            try { await this.src.call({ type: "fotowand/person_save", person: { id: p.id, first: editing.first, last: editing.last } }); this.ui.personEdit = null; await this.src.reload(); }
            catch (err) { this._status(errText(err), true); this.render(); }
          } }, ["Speichern"]),
          el("button", { class: "btn", onclick: () => { this.ui.personEdit = null; this.render(); } }, ["Abbrechen"]),
        ])])]);
      }
      const del = this.ui.personDel === p.id;
      return el("tr", null, [
        el("td", null, [personName(p)]),
        el("td", { class: "num" }, [String(count[p.id] || 0)]),
        el("td", null, [el("div", { class: "row" }, [
          el("button", { class: "btn flat", onclick: () => { this.ui.personEdit = { id: p.id, first: p.first, last: p.last }; this.render(); } }, ["Umbenennen"]),
          el("button", { class: "btn " + (del ? "danger" : "flat danger"), onclick: async () => {
            if (!del) { this.ui.personDel = p.id; this.render(); return; }
            this.ui.personDel = null;
            try { await this.src.call({ type: "fotowand/person_delete", person_id: p.id }); await this.src.reload(); this._status("Person gelöscht"); this.render(); }
            catch (err) { this._status(errText(err), true); this.render(); }
          } }, [del ? (count[p.id] ? `Von ${count[p.id]} Fotos entfernen und löschen?` : "Wirklich löschen?") : "Löschen"]),
        ])]),
      ]);
    });
    page.appendChild(el("div", { class: "panelcard" }, [
      el("table", null, [el("thead", null, [el("tr", null, [el("th", null, ["Name"]), el("th", { class: "num" }, ["Fotos"]), el("th", null, [""])])]), el("tbody", null, rows)]),
      d.persons.length ? null : el("p", { class: "hint" }, ["Noch keine Personen. Personen legst du beim Bearbeiten eines Fotos an."]),
    ]));
  }

  // ---- Statistik
  _stats(page) {
    const s = statistics(this.data);
    const kpi = (v, l) => el("div", { class: "panelcard kpi" }, [el("div", { class: "v" }, [String(v)]), el("div", { class: "l" }, [l])]);
    page.appendChild(el("div", { class: "kpis" }, [
      kpi(s.total, "Waben"), kpi(s.withPhoto, "mit Foto"), kpi(s.total - s.withPhoto, "frei"),
      kpi(s.persons, "Personen auf Fotos"), kpi(s.countries, "Länder"),
    ]));
    const list = (title, rows) => el("div", { class: "panelcard" }, [el("h3", null, [title]),
      ...(rows.length ? rows.map(([name, n]) => el("div", { class: "barrow" }, [
        el("span", null, [name]), el("span", { class: "n" }, [`${n} · ${s.withPhoto ? Math.round(n / s.withPhoto * 100) : 0} %`]),
        el("div", { class: "b" }, [el("i", { style: { width: (s.withPhoto ? n / s.withPhoto * 100 : 0) + "%" } })]),
      ])) : [el("p", { class: "hint" }, ["Noch keine Angaben"])])]);
    page.appendChild(el("div", { class: "stats" }, [
      list("Personen (Top 5)", s.topPersons), list("Paare (Top 3)", s.topCouples),
      list("Länder (Top 5)", s.topCountries), list("Jahre (Top 5)", s.topYears),
    ]));
  }

  // ---- Import
  _import(page) {
    const d = this.data;
    const missing = Object.values(d.photos).filter(p => p.missing);
    const imp = this.ui.imp || (this.ui.imp = { busy: false, done: 0, total: 0, unmatched: [] });
    const dbInput = el("input", { type: "file", accept: ".db,application/octet-stream,application/x-sqlite3" });
    const replaceBox = el("input", { type: "checkbox" });
    const hasPhotos = Object.keys(d.photos).length > 0;
    page.appendChild(el("div", { class: "panelcard importstep" }, [
      el("h3", null, ["1. Datenbank aus dem alten Programm"]),
      el("p", { class: "hint" }, ["Wähle die Datei db\\kollage.db aus dem Ordner pyDigitalePhotoWandZwilling. Übernommen werden Waben, Ausschnitte, Personen, Orte, Länder und Daten."]),
      dbInput,
      hasPhotos ? el("label", { class: "switch" }, [replaceBox, "Vorhandene Wand ersetzen (bisherige Fotos wandern in den Papierkorb)"]) : null,
      el("div", null, [el("button", { class: "btn primary", disabled: imp.busy, onclick: async () => {
        const f = dbInput.files[0]; if (!f) { this._status("Bitte zuerst kollage.db auswählen", true); this.render(); return; }
        const fd = new FormData(); fd.append("file", f, f.name); if (replaceBox.checked) fd.append("replace", "1");
        imp.busy = true; this.render();
        try {
          const res = await this._hass.fetchWithAuth("/api/fotowand/import/db", { method: "POST", body: fd });
          const body = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(body.error || res.statusText);
          await this.src.reload();
          this._status(`Übernommen: ${body.hexes} Waben, ${body.photos} Fotos, ${body.persons} Personen. Jetzt die Bilddateien hochladen.`);
        } catch (err) { this._status("Import fehlgeschlagen: " + errText(err), true); }
        imp.busy = false; this.render();
      } }, ["Datenbank übernehmen"])]),
    ]));
    const imgInput = el("input", { type: "file", accept: "image/*", multiple: true });
    page.appendChild(el("div", { class: "panelcard importstep" }, [
      el("h3", null, ["2. Bilddateien"]),
      missing.length
        ? el("p", { class: "hint" }, [`${missing.length} Fotos warten auf ihre Bilddatei. Wähle im Ordner images alle Dateien aus (Strg+A). Zugeordnet wird über den Dateinamen, alles andere wird übersprungen.`])
        : el("p", { class: "hint" }, ["Alle Fotos haben ihre Bilddatei."]),
      missing.length ? el("div", { class: "missinglist" }, missing.map(p => el("div", null, [p.name || "?"]))) : null,
      missing.length ? imgInput : null,
      imp.total ? el("progress", { max: imp.total, value: imp.done }) : null,
      imp.total ? el("div", { class: "hint" }, [`${imp.done} von ${imp.total} Dateien` + (imp.matched != null ? `, ${imp.matched} zugeordnet` : "")]) : null,
      missing.length ? el("div", null, [el("button", { class: "btn primary", disabled: imp.busy, onclick: () => this._importImages([...imgInput.files]) }, ["Hochladen"])]) : null,
    ]));
  }

  async _importImages(files) {
    const imp = this.ui.imp;
    const wanted = new Set(Object.values(this.data.photos).filter(p => p.missing).map(p => (p.name || "").toLowerCase()));
    files = files.filter(f => wanted.has(f.name.toLowerCase()));
    if (!files.length) { this._status("Keine passenden Dateien ausgewählt", true); this.render(); return; }
    Object.assign(imp, { busy: true, done: 0, total: files.length, matched: 0 });
    this.render();
    const failed = [];
    for (const f of files) {
      try {
        const blob = f.size > 14 * 1024 * 1024 ? await prepareImage(f) : f;
        const fd = new FormData(); fd.append("file", blob, f.name);
        const res = await this._hass.fetchWithAuth("/api/fotowand/import/bild", { method: "POST", body: fd });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || res.statusText);
        imp.matched += body.matched || 0;
      } catch (err) { failed.push(f.name + ": " + errText(err)); }
      imp.done++;
      const bar = this.shadowRoot.querySelector("progress"); if (bar) bar.value = imp.done;
    }
    imp.busy = false;
    await this.src.reload();
    this._status(failed.length ? `Fertig, aber ${failed.length} Dateien gingen nicht: ${failed.slice(0, 3).join("; ")}` : `Fertig: ${imp.matched} Bilder zugeordnet.`, failed.length > 0);
    this.render();
  }
}

// Große oder ungewöhnliche Bilder (z. B. HEIC vom iPhone) im Browser in JPEG umwandeln.
async function prepareImage(file) {
  const ok = /^image\/(jpeg|png|webp)$/.test(file.type);
  if (ok && file.size <= 14 * 1024 * 1024) return file;
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, 4096 / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  return await new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error("Bild nicht lesbar")), "image/jpeg", 0.9));
}

function statistics(data) {
  const withPhoto = data.hexes.filter(c => photoOf(data, c));
  const pm = personsById(data);
  const per = {}, couples = {}, countries = {}, years = {};
  withPhoto.forEach(c => {
    const ph = photoOf(data, c);
    const ids = [...new Set(ph.persons || [])].filter(id => pm[id]).sort();
    ids.forEach(id => { per[id] = (per[id] || 0) + 1; });
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) { const k = ids[i] + "|" + ids[j]; couples[k] = (couples[k] || 0) + 1; }
    if (ph.country) countries[ph.country] = (countries[ph.country] || 0) + 1;
    if (ph.date) { const y = ph.date.slice(0, 4); years[y] = (years[y] || 0) + 1; }
  });
  const top = (obj, n, name) => Object.entries(obj).sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).slice(0, n).map(([k, v]) => [name ? name(k) : k, v]);
  return {
    total: data.hexes.length, withPhoto: withPhoto.length,
    persons: Object.keys(per).length, countries: Object.keys(countries).length,
    topPersons: top(per, 5, id => personName(pm[id])),
    topCouples: top(couples, 3, k => k.split("|").map(id => personName(pm[id])).join(" & ")),
    topCountries: top(countries, 5), topYears: top(years, 5),
  };
}

if (!customElements.get("fotowand-panel")) customElements.define("fotowand-panel", FotowandPanel);


if (!customElements.get("fotowand-card")) customElements.define("fotowand-card", FotowandCard);
if (!customElements.get("fotowand-rueckblick-card")) customElements.define("fotowand-rueckblick-card", FotowandRueckblickCard);
window.customCards = window.customCards || [];
if (!window.customCards.some(c => c.type === "fotowand-card")) {
  window.customCards.push(
    { type: "fotowand-card", name: "Fotowand", description: "Die ganze Waben-Fotowand mit Filtern; Tippen öffnet ein Foto.", preview: false },
    { type: "fotowand-rueckblick-card", name: "Fotowand Rückblick", description: "Ein Foto von heute, dieser Woche oder diesem Monat vor X Jahren.", preview: false },
  );
}
