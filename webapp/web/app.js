/* GRMOT web app (webapp/ of the GRMOT repository): map, scenario editing, runs and results.
   Everything runs in the browser: the scenario engine (js/scenario.js) and
   GRMOT itself (grmot.wasm, in Web Workers: js/runner.js). */
import { Grmot } from "./js/grmot.js";
import { prepare, summary, TRACE_KEYS } from "./js/scenario.js";
import { Runner, chooseWorkers } from "./js/runner.js";
import { makeZip, npy, utf8 } from "./js/zip.js";

const VERSION = "2.2.0";   // = the GRMOT version
let grmot = null;      // GRMOT (WebAssembly) on the main thread: scenario preparation
let runner = null;     // pool of Web Workers for the simulations
let running = null;    // the run in progress
const runs = [];       // runs of this tab: {id, created, label, status, ui, summary, result, raw, nKeep, error}

// ------------------------------------------------------------------ state
const S = {
  fault: null,          // {a:[lat,lon], b:[lat,lon], top, width, dip, rake, source:{...}}
  rupture: { mw: 6.5, slip_model: "uniform", hypo_along: 0.5, hypo_down: 0.6, rise_time: null, vr: null },
  modelKey: "novotny2001", layers: [],
  stations: [], grid: { enabled: false, n: 15, margin_km: 15 },
  numerics: { fmax: 1, quality: "fast" },
  estimate: null, job: null, result: null, models: {},
};
let mode = "idle";       // idle | stations | drawA | drawB | cssA | cssB
let pending = null;      // temporary data for drawing modes

const $ = (id) => document.getElementById(id);
/** a colour of the theme (CSS variable) */
const col = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const plotLayout = () => ({ paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "rgba(0,0,0,0)",
  font: { size: 11, color: col("--foreground"), family: "InterVariable, Inter, system-ui, sans-serif" } });
const axis = (o = {}) => ({ gridcolor: col("--line-soft"), linecolor: col("--line"), zerolinecolor: col("--line"), ...o });
const R_EARTH = 6371.0088;
const rad = (d) => d * Math.PI / 180, deg = (r) => r * 180 / Math.PI;

// ------------------------------------------------------------------ geo helpers
function dest(lat, lon, brg, dist) {
  const d = dist / R_EARTH, b = rad(brg), p1 = rad(lat), l1 = rad(lon);
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [deg(p2), deg(l2)];
}
function bearing(a, b) {
  const p1 = rad(a[0]), p2 = rad(b[0]), dl = rad(b[1] - a[1]);
  return (deg(Math.atan2(Math.sin(dl) * Math.cos(p2), Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl))) + 360) % 360;
}
function dist(a, b) {
  const p1 = rad(a[0]), p2 = rad(b[0]), dp = p2 - p1, dl = rad(b[1] - a[1]);
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.sqrt(h));
}
function lerp(a, b, t) { return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]; }
const circMean = (a, b) => (deg(Math.atan2(Math.sin(rad(a)) + Math.sin(rad(b)), Math.cos(rad(a)) + Math.cos(rad(b)))) + 360) % 360;
const rake180 = (r) => { r = ((r % 360) + 360) % 360; return r > 180 ? r - 360 : r; };
// Wells & Coppersmith (1994), all slip types: log10(A) = -3.49 + 0.91 M
const mwFromArea = (A) => Math.round(((Math.log10(Math.max(A, 1)) + 3.49) / 0.91) * 10) / 10;

/** nearest point of a polyline ([lon,lat] list); returns {p:[lat,lon], s: position along it} */
function snapToLine(latlng, line) {
  const c = Math.cos(rad(latlng[0]));
  let best = null;
  for (let i = 0; i < line.length - 1; i++) {
    const ax = line[i][0] * c, ay = line[i][1], bx = line[i + 1][0] * c, by = line[i + 1][1];
    const px = latlng[1] * c, py = latlng[0];
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1e-12;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L2));
    const qx = ax + t * dx, qy = ay + t * dy, d2 = (px - qx) ** 2 + (py - qy) ** 2;
    if (!best || d2 < best.d2) best = { d2, p: [qy, qx / c], s: i + t };
  }
  return best;
}

// ------------------------------------------------------------------ fault geometry (display)
function faultCorners(f) {
  const st = bearing(f.a, f.b), h = f.width * Math.cos(rad(f.dip));
  return [f.a, f.b, dest(...f.b, st + 90, h), dest(...f.a, st + 90, h)];
}
function hypocenter(f, r) {
  const st = bearing(f.a, f.b), top = lerp(f.a, f.b, r.hypo_along);
  const p = dest(...top, st + 90, r.hypo_down * f.width * Math.cos(rad(f.dip)));
  return { lat: p[0], lon: p[1], depth: f.top + r.hypo_down * f.width * Math.sin(rad(f.dip)) };
}

// ------------------------------------------------------------------ map
const map = L.map("map", { zoomControl: true, preferCanvas: false }).setView([38.6, 23.8], 7);
const osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 18, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
}).addTo(map);
const topo = L.tileLayer("https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", {
  maxZoom: 17, attribution: 'Map data &copy; OpenStreetMap, SRTM | style &copy; <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)',
});
map.attributionControl.addAttribution('Faults: <a href="https://doi.org/10.15160/unife/gredass/0300">GreDaSS 3.0.0</a> (CC BY 4.0)');
const lay = {
  iss: L.layerGroup().addTo(map), css: L.layerGroup(),   // composite sources: off by default (layer control)
   dss: L.layerGroup(), subd: L.layerGroup(),
  fault: L.layerGroup().addTo(map), stations: L.layerGroup().addTo(map), grid: L.layerGroup().addTo(map),
  temp: L.layerGroup().addTo(map),
};
L.control.layers({ "OpenStreetMap": osm, "OpenTopoMap": topo }, {
  "GreDaSS: individual sources (ISS)": lay.iss, "GreDaSS: composite sources (CSS)": lay.css,
  "GreDaSS: debated sources (DSS)": lay.dss, "GreDaSS: subduction zones": lay.subd,
  "Grid results": lay.grid,
}, { collapsed: true }).addTo(map);

function setMode(m, banner) {
  mode = m;
  $("mode-banner").hidden = m === "idle";
  $("mode-banner").textContent = banner || "";
  $("btn-stations").classList.toggle("on", m === "stations");
  $("btn-draw").classList.toggle("on", m === "drawA" || m === "drawB");
  map.getContainer().style.cursor = m === "idle" ? "" : "crosshair";
  if (m === "idle") lay.temp.clearLayers();
}
document.addEventListener("keydown", (e) => { if (e.key === "Escape") setMode("idle"); });

function fmt(v, d = 1) { return v === null || v === undefined || Number.isNaN(v) ? "–" : Number(v).toFixed(d); }

// ------------------------------------------------------------------ GreDaSS
let gredass = null;
function issPopup(p) {
  return `<b>${p.IDSource}</b> ${p.SourceName}<br><table>
    <tr><td>Length × width</td><td>${p.Length} × ${p.Width} km</td></tr>
    <tr><td>Depth</td><td>${p.MinDepth} – ${p.MaxDepth} km</td></tr>
    <tr><td>Strike / Dip / Rake</td><td>${p.Strike}° / ${p.Dip}° / ${p.Rake}°</td></tr>
    <tr><td>Mw max</td><td>${p.MaxMag}</td></tr>
    <tr><td>Latest earthquake</td><td>${p.LatestEq || "–"}</td></tr></table>
    <button data-act="use-iss" data-id="${p.IDSource}">Use as scenario</button>`;
}
function cssPopup(p) {
  return `<b>${p.IDSource}</b> ${p.SourceName} <i>(composite source)</i><br><table>
    <tr><td>Depth</td><td>${p.MinDepth} – ${p.MaxDepth} km</td></tr>
    <tr><td>Strike</td><td>${p.StrikeMin}° – ${p.StrikeMax}°</td></tr>
    <tr><td>Dip</td><td>${p.DipMin}° – ${p.DipMax}°</td></tr>
    <tr><td>Rake</td><td>${p.RakeMin}° – ${p.RakeMax}°</td></tr>
    <tr><td>Mw max</td><td>${p.MaxMag}</td></tr></table>
    <button data-act="use-css" data-id="${p.IDSource}">Pick a segment (2 clicks on the trace)</button>`;
}
function addFeature(f) {
  const p = f.properties, cat = p.category;
  const style = {
    ISS: { color: "#b45309", weight: 1.5, fillColor: "#f59e0b", fillOpacity: 0.28 },
    CSS: { color: "#b91c1c", weight: 0.8, fillColor: "#ef4444", fillOpacity: 0.10 },
    DSS: { color: "#6b7280", weight: 1, dashArray: "4 3", fillOpacity: 0.05 },
    SUBD: { color: "#7c3aed", weight: 1, fillOpacity: 0.03 },
  }[cat];
  const target = { ISS: lay.iss, CSS: lay.css, DSS: lay.dss, SUBD: lay.subd }[cat];
  const g = L.geoJSON(f, { style });
  const onClick = (e) => {
    L.DomEvent.stopPropagation(e);
    if (mode !== "idle") { mapClick(e.latlng); return; }
    const html = cat === "ISS" ? issPopup(p) : cat === "CSS" ? cssPopup(p)
      : `<b>${p.IDSource}</b> ${p.SourceName || ""}${p.MaxMag ? "<br>Mw max " + p.MaxMag : ""}`;
    L.popup().setLatLng(e.latlng).setContent(html).openOn(map);
  };
  g.on("click", onClick);
  target.addLayer(g);
  if (cat === "ISS") {  // upper edge
    target.addLayer(L.polyline(p.top_trace.map((c) => [c[1], c[0]]), { color: "#92400e", weight: 3 }).on("click", onClick));
  }
  if (cat === "CSS") {
    for (const tr of p.top_traces) target.addLayer(L.polyline(tr.map((c) => [c[1], c[0]]), { color: "#991b1b", weight: 2.5 }).on("click", onClick));
  }
}
map.on("popupopen", (e) => {
  e.popup.getElement().querySelectorAll("button[data-act]").forEach((b) => b.addEventListener("click", () => {
    const f = gredass.features.find((x) => x.properties.IDSource === b.dataset.id);
    map.closePopup();
    if (b.dataset.act === "use-iss") useISS(f.properties);
    else startCSS(f.properties);
  }));
});

function useISS(p) {
  const top = Math.max(0, p.MinDepth), notes = [];
  if (p.MinDepth < 0) notes.push(`MinDepth = ${p.MinDepth} km (topography): 0 is used.`);
  const zb = top + p.Width * Math.sin(rad(p.Dip));
  if (Math.abs(zb - p.MaxDepth) > 0.3) notes.push(`The database MaxDepth (${p.MaxDepth} km) does not match MinDepth + Width·sin(dip) = ${fmt(zb)} km; Width and Dip are used.`);
  S.fault = { a: [p.LatUL, p.LonUL], b: [p.LatUR, p.LonUR], top, width: p.Width, dip: p.Dip, rake: rake180(p.Rake),
    source: { cat: "ISS", id: p.IDSource, name: p.SourceName, notes } };
  S.rupture.mw = p.MaxMag;
  afterFaultChange(true);
}
function startCSS(p) {
  pending = { css: p };
  setMode("cssA", `${p.IDSource}: click the start of the segment on the trace (Esc: cancel)`);
}
function finishCSS(p, s1, s2) {
  let [A, B] = s1.s <= s2.s ? [s1, s2] : [s2, s1];   // traces follow the strike direction
  const dip = (p.DipMin + p.DipMax) / 2, top = Math.max(0, p.MinDepth);
  const width = (p.MaxDepth - top) / Math.sin(rad(dip));
  S.fault = { a: A.p, b: B.p, top, width: Math.round(width * 100) / 100, dip, rake: rake180(circMean(p.RakeMin, p.RakeMax)),
    source: { cat: "CSS", id: p.IDSource, name: p.SourceName,
      notes: [`Segment of a composite source: dip and rake = middle of the ranges (${p.DipMin}–${p.DipMax}°, ${p.RakeMin}–${p.RakeMax}°), depth ${top}–${p.MaxDepth} km, strike from the chord of the segment.`] } };
  S.rupture.mw = Math.min(p.MaxMag || 9, mwFromArea(dist(A.p, B.p) * width));
  afterFaultChange(true);
}

// ------------------------------------------------------------------ map clicks
function mapClick(ll) {
  const p = [ll.lat, ll.lng];
  if (mode === "stations") {
    S.stations.push({ name: `S${S.stations.length + 1}`, lat: +p[0].toFixed(5), lon: +p[1].toFixed(5) });
    drawStations(); scheduleEstimate();
  } else if (mode === "drawA") {
    pending = { a: p };
    lay.temp.addLayer(L.marker(p, { icon: L.divIcon({ className: "pt-marker", iconSize: [10, 10] }) }));
    setMode("drawB", "Click end B of the upper edge (the fault dips to the right of A→B)");
  } else if (mode === "drawB") {
    const a = pending.a, L_ = dist(a, p);
    S.fault = { a, b: p, top: 0, width: 12, dip: 60, rake: -90, source: { cat: "manual", name: "Drawn fault", notes: [] } };
    S.rupture.mw = mwFromArea(L_ * 12);
    setMode("idle"); afterFaultChange(true);
  } else if (mode === "cssA" || mode === "cssB") {
    const css = pending.css;
    let best = null;
    for (const tr of css.top_traces) { const s = snapToLine(p, tr); if (!best || s.d2 < best.d2) best = s; }
    lay.temp.addLayer(L.marker(best.p, { icon: L.divIcon({ className: "pt-marker", iconSize: [10, 10] }) }));
    if (mode === "cssA") { pending.s1 = best; setMode("cssB", `${css.IDSource}: click the end of the segment`); }
    else { const s1 = pending.s1; setMode("idle"); finishCSS(css, s1, best); }
  }
}
map.on("click", (e) => { if (mode !== "idle") mapClick(e.latlng); });

// ------------------------------------------------------------------ fault panel
function drawFault() {
  lay.fault.clearLayers();
  const f = S.fault;
  if (!f) return;
  const poly = S.estimate?.fault?.surface_polygon || faultCorners(f);
  const c = col("--accent");
  lay.fault.addLayer(L.polygon(poly, { color: c, weight: 1.5, fillColor: c, fillOpacity: 0.22, interactive: false }));
  lay.fault.addLayer(L.polyline([f.a, f.b], { color: c, weight: 4, interactive: false }));
  const lbl = (pt, t) => L.marker(pt, { icon: L.divIcon({ className: "ab-label", html: `<span>${t}</span>`, iconSize: [14, 14] }), interactive: false });
  lay.fault.addLayer(lbl(f.a, "A")); lay.fault.addLayer(lbl(f.b, "B"));
  const h = hypocenter(f, S.rupture);
  lay.fault.addLayer(L.marker([h.lat, h.lon], { icon: L.divIcon({ className: "hypo-marker", html: "★", iconSize: [20, 20] }) })
    .bindTooltip(`Hypocentre, depth ${fmt(h.depth)} km`));
}
function fillFaultPanel() {
  const f = S.fault;
  const box = $("fault-source");
  if (!f) { box.className = "card muted"; box.textContent = "No fault selected."; return; }
  box.className = "card";
  const tag = { ISS: "GreDaSS ISS", CSS: "GreDaSS CSS", manual: "Drawn" }[f.source.cat] || "Scenario";
  box.innerHTML = `<h4><span class="tag">${tag}</span>${f.source.id ? f.source.id + " " : ""}${f.source.name || ""}</h4>` +
    (f.source.notes || []).map((n) => `<div class="warn">${n}</div>`).join("");
  $("f-strike").value = bearing(f.a, f.b).toFixed(1);
  $("f-length").value = dist(f.a, f.b).toFixed(2);
  $("f-dip").value = f.dip; $("f-rake").value = f.rake; $("f-top").value = f.top; $("f-width").value = f.width;
}
function afterFaultChange(zoom) {
  S.estimate = null;
  fillFaultPanel(); fillRupturePanel(); drawFault(); scheduleEstimate();
  if (zoom && S.fault) map.fitBounds(L.latLngBounds(faultCorners(S.fault)).pad(0.8));
}
["f-dip", "f-rake", "f-top", "f-width"].forEach((id) => $(id).addEventListener("change", () => {
  if (!S.fault) return;
  const v = parseFloat($(id).value);
  if (Number.isNaN(v)) return;
  S.fault[{ "f-dip": "dip", "f-rake": "rake", "f-top": "top", "f-width": "width" }[id]] = v;
  afterFaultChange(false);
}));
$("btn-flip").addEventListener("click", () => {
  if (!S.fault) return;
  [S.fault.a, S.fault.b] = [S.fault.b, S.fault.a];
  S.fault.source.notes = [...(S.fault.source.notes || []), "A↔B swapped: the fault now dips to the other side."];
  afterFaultChange(false);
});
$("btn-draw").addEventListener("click", () =>
  mode === "drawA" || mode === "drawB" ? setMode("idle") : setMode("drawA", "Click end A of the upper edge of the fault (Esc: cancel)"));

// ------------------------------------------------------------------ rupture panel
function fillRupturePanel() {
  const r = S.rupture;
  $("r-mw").value = r.mw; $("r-slip").value = r.slip_model;
  $("r-rise").value = r.rise_time ?? ""; $("r-vr").value = r.vr ?? "";
  $("r-along").value = r.hypo_along; $("r-down").value = r.hypo_down;
  $("r-along-v").textContent = Math.round(r.hypo_along * 100) + "%";
  $("r-down-v").textContent = Math.round(r.hypo_down * 100) + "%";
  if (S.estimate) {
    const e = S.estimate.rupture;
    $("r-rise").placeholder = `automatic (${fmt(e.rise_time, 2)} s)`;
    $("r-vr").placeholder = `automatic (${fmt(e.vr, 2)} km/s)`;
  }
}
$("r-mw").addEventListener("change", () => { S.rupture.mw = parseFloat($("r-mw").value); scheduleEstimate(); });
$("r-slip").addEventListener("change", () => { S.rupture.slip_model = $("r-slip").value; scheduleEstimate(); });
$("r-rise").addEventListener("change", () => { const v = parseFloat($("r-rise").value); S.rupture.rise_time = v > 0 ? v : null; scheduleEstimate(); });
$("r-vr").addEventListener("change", () => { const v = parseFloat($("r-vr").value); S.rupture.vr = v > 0 ? v : null; scheduleEstimate(); });
["r-along", "r-down"].forEach((id) => $(id).addEventListener("input", () => {
  S.rupture[id === "r-along" ? "hypo_along" : "hypo_down"] = parseFloat($(id).value);
  fillRupturePanel(); drawFault(); scheduleEstimate();
}));

// ------------------------------------------------------------------ model panel
function fillModelPanel() {
  const sel = $("m-select");
  if (!sel.options.length) {
    for (const [k, m] of Object.entries(S.models)) sel.add(new Option(m.name, k));
    sel.add(new Option("Custom model", "custom"));
  }
  sel.value = S.modelKey;
  $("m-ref").textContent = S.models[S.modelKey]?.reference || "A model you defined or modified.";
  const tb = $("m-table").querySelector("tbody");
  tb.innerHTML = "";
  S.layers.forEach((l, i) => {
    const tr = document.createElement("tr");
    tr.innerHTML = l.map((v, j) => `<td><input type="number" step="any" value="${v}" data-i="${i}" data-j="${j}" ${j === 0 && i === S.layers.length - 1 ? "disabled" : ""}></td>`).join("") +
      `<td><button class="link" data-del="${i}">✕</button></td>`;
    tb.appendChild(tr);
  });
  plotModel();
}
$("m-select").addEventListener("change", () => {
  const k = $("m-select").value;
  if (k !== "custom") { S.modelKey = k; S.layers = S.models[k].layers.map((l) => [...l]); }
  else S.modelKey = "custom";
  fillModelPanel(); scheduleEstimate();
});
$("m-table").addEventListener("change", (e) => {
  const t = e.target;
  if (t.dataset.i === undefined) return;
  S.layers[+t.dataset.i][+t.dataset.j] = parseFloat(t.value);
  S.modelKey = "custom"; fillModelPanel(); scheduleEstimate();
});
$("m-table").addEventListener("click", (e) => {
  const i = e.target.dataset.del;
  if (i === undefined || S.layers.length <= 1) return;
  S.layers.splice(+i, 1); S.layers[S.layers.length - 1][0] = 0;
  S.modelKey = "custom"; fillModelPanel(); scheduleEstimate();
});
$("m-add").addEventListener("click", () => {
  const last = S.layers[S.layers.length - 1];
  S.layers.splice(S.layers.length - 1, 0, [1.0, ...last.slice(1)]);
  S.modelKey = "custom"; fillModelPanel(); scheduleEstimate();
});
function plotModel() {
  const z = [], vp = [], vs = [];
  let top = 0;
  const zmax = Math.max(40, (S.fault ? S.fault.top + S.fault.width * Math.sin(rad(S.fault.dip)) : 0) + 5);
  S.layers.forEach((l, i) => {
    const bot = i === S.layers.length - 1 ? zmax : top + l[0];
    z.push(top, bot); vp.push(l[1], l[1]); vs.push(l[2], l[2]); top = bot;
  });
  const shapes = S.fault ? [{ type: "rect", xref: "paper", x0: 0, x1: 1, y0: S.fault.top,
    y1: S.fault.top + S.fault.width * Math.sin(rad(S.fault.dip)), fillcolor: col("--accent-sec") + "30", line: { width: 0 } }] : [];
  Plotly.react("m-plot", [
    { x: vp, y: z, name: "Vp", line: { color: col("--accent") } }, { x: vs, y: z, name: "Vs", line: { color: col("--accent-sec") } }],
    { ...plotLayout(), margin: { l: 40, r: 10, t: 10, b: 35 }, yaxis: axis({ autorange: "reversed", title: "depth (km)" }),
      xaxis: axis({ title: "km/s" }), legend: { x: 0.02, y: 0.02 }, shapes },
    { displayModeBar: false, responsive: true });
}

// ------------------------------------------------------------------ stations
function drawStations() {
  lay.stations.clearLayers();
  S.stations.forEach((s, i) => {
    const m = L.marker([s.lat, s.lon], { draggable: true, icon: L.divIcon({ className: "st-marker", iconSize: [12, 12] }) });
    m.bindTooltip(s.name, { permanent: true, direction: "right", className: "st-label", offset: [6, 0] });
    m.on("dragend", () => { const ll = m.getLatLng(); s.lat = +ll.lat.toFixed(5); s.lon = +ll.lng.toFixed(5); drawStationList(); scheduleEstimate(); });
    m.on("click", (e) => { L.DomEvent.stopPropagation(e); if (S.result) showTraces(i); });
    lay.stations.addLayer(m);
  });
  drawStationList();
}
function drawStationList() {
  const ul = $("st-list"); ul.innerHTML = "";
  S.stations.forEach((s, i) => {
    const li = document.createElement("li");
    li.innerHTML = `<input type="text" value="${s.name}" data-i="${i}"><span class="coords">${s.lat.toFixed(4)}, ${s.lon.toFixed(4)}</span><button class="link" data-del="${i}">✕</button>`;
    ul.appendChild(li);
  });
}
$("st-list").addEventListener("change", (e) => { const i = e.target.dataset.i; if (i !== undefined) { S.stations[+i].name = e.target.value.slice(0, 40); drawStations(); } });
$("st-list").addEventListener("click", (e) => { const i = e.target.dataset.del; if (i !== undefined) { S.stations.splice(+i, 1); drawStations(); scheduleEstimate(); } });
$("btn-stations").addEventListener("click", () => mode === "stations" ? setMode("idle") : setMode("stations", "Click on the map to add stations (Esc: done)"));
$("btn-clear-st").addEventListener("click", () => { S.stations = []; drawStations(); scheduleEstimate(); });
$("st-import").addEventListener("click", () => {
  for (const line of $("st-text").value.split(/\n/)) {
    const p = line.split(/[,;\t ]+/).filter(Boolean);
    if (p.length >= 3 && !isNaN(+p[1]) && !isNaN(+p[2])) S.stations.push({ name: p[0].slice(0, 40), lat: +p[1], lon: +p[2] });
  }
  $("st-text").value = ""; drawStations(); scheduleEstimate();
});
["g-on", "g-n", "g-margin"].forEach((id) => $(id).addEventListener("change", () => {
  S.grid = { enabled: $("g-on").checked, n: parseInt($("g-n").value), margin_km: parseFloat($("g-margin").value) };
  scheduleEstimate();
}));

// ------------------------------------------------------------------ estimate & run
function payload() {
  const f = S.fault;
  return {
    fault: { a: f.a, b: f.b, top_depth: f.top, width: f.width, dip: f.dip, rake: f.rake },
    rupture: { ...S.rupture }, model: { name: S.modelKey, layers: S.layers },
    stations: S.stations, grid: S.grid, numerics: { ...S.numerics },
    label: `${f.source?.id || f.source?.name || "fault"} · Mw ${fmt(S.rupture.mw, 1)}`,
    ui: uiState(),
  };
}
let estTimer = null;
function canRun() { return !!S.fault && (S.stations.length > 0 || S.grid.enabled); }
function scheduleEstimate() {
  // the Run button is not disabled while estimating: a field that loses focus when
  // Run is clicked triggers a new estimate, which must not swallow the click
  if (!running) $("btn-run").disabled = !canRun() || !grmot;
  clearTimeout(estTimer);
  estTimer = setTimeout(doEstimate, 500);
}
async function doEstimate() {
  const el = $("estimate");
  if (!S.fault) { el.textContent = "Select a fault."; return; }
  if (!S.stations.length && !S.grid.enabled) { el.textContent = "Add stations or enable the grid."; return; }
  if (!grmot) { el.textContent = "Loading GRMOT…"; return; }
  try {
    let prep = prepare(payload(), grmot, 1);
    const { workers, mem } = chooseWorkers(prep);
    prep = prepare(payload(), grmot, workers);
    const j = summary(prep);
    j.numerics.memory_per_worker = mem;
    S.estimate = j;
    const n = j.numerics, ru = j.rupture;
    const near = n.d_min_km < n.d_resolved_km
      ? `<div class="warn">The closest station is ${fmt(n.d_min_km, 2)} km from the fault; the near field is resolved at a scale of ~${n.d_resolved_km} km. ${S.numerics.quality !== "fine" ? "For more detail use quality \"fine\"." : ""}</div>` : "";
    el.innerHTML = `Output ${n.t_out} s (computed ${n.T} s) · period ${n.Lx} km · ${ru.cells} cells (${ru.pieces.layers + ru.pieces.halfspace} parts) · mean slip ${fmt(ru.mean_slip, 2)} m<br>` +
      `Closest station–fault distance ${fmt(n.d_min_km, 2)} km · <b>estimate ~${fmtTime(n.estimated_seconds)}</b> ` +
      `(${n.threads} worker${n.threads > 1 ? "s" : ""}, ~${Math.round(n.memory_per_worker / 1e6)} MB each)` + near +
      (n.memory_per_worker > 3.5e9 ? `<div class="warn">This needs more memory than a browser gives one worker (4 GB): lower fmax or the quality.</div>` : "");
    fillRupturePanel(); drawFault();
  } catch (e) { el.innerHTML = `<span style="color:var(--err)">${e.message}</span>`; }
}
function fmtTime(s) { return s < 90 ? `${Math.max(1, Math.round(s))} s` : `${Math.round(s / 60)} min`; }
$("n-fmax").addEventListener("change", () => { S.numerics.fmax = parseFloat($("n-fmax").value); scheduleEstimate(); });
$("n-q").addEventListener("change", () => { S.numerics.quality = $("n-q").value; scheduleEstimate(); });

$("btn-run").addEventListener("click", async () => {
  clearTimeout(estTimer);
  if (running || !grmot) return;
  msg("");
  const sc = payload();
  let prep;
  try {
    prep = prepare(sc, grmot, 1);
    const { workers } = chooseWorkers(prep);
    prep = prepare(sc, grmot, workers);
  } catch (e) { msg(e.message, "err"); return; }
  const id = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const run = { id, created: Date.now(), label: sc.label, status: "running", ui: sc.ui, summary: summary(prep), started: performance.now() };
  runs.unshift(run);
  running = run;
  S.job = run;
  $("btn-run").hidden = true; $("btn-cancel").hidden = false;
  $("progress").hidden = false;
  refreshRuns();
  const bar = $("progress").querySelector(".bar div"), txt = $("progress").querySelector("span");
  bar.style.width = "0%"; txt.textContent = "0 s";
  // the bar moves when a frequency is finished; the clock runs every second
  let last = { phase: "spectra", eta: null, at: performance.now() };
  const show = () => {
    const el = (performance.now() - run.started) / 1000;
    const left = last.eta === null ? null : Math.max(1, last.eta - (performance.now() - last.at) / 1000);
    txt.textContent = last.phase === "synthesis" ? `${Math.round(el)} s · seismograms…` :
      `${Math.round(el)} s` + (left !== null ? ` · ~${fmtTime(left)} left` : "");
  };
  const clock = setInterval(show, 1000);
  try {
    const out = await runner.run(prep, sc.fault, prep.numerics.threads, (p) => {
      bar.style.width = (100 * p.frac).toFixed(1) + "%";
      last = { phase: p.phase, eta: p.eta, at: performance.now() };
      run.elapsed_s = p.elapsed;
      show();
    }).finally(() => clearInterval(clock));
    Object.assign(run, { status: "done", result: out.result, raw: out.raw, nKeep: out.nKeep });
    if (S.job === run) { S.result = run.result; showResults(); }
    msg(`Finished in ${fmt(out.result.elapsed_s, 1)} s (${out.result.workers} worker${out.result.workers > 1 ? "s" : ""}).`, "ok");
  } catch (e) {
    run.status = e.message === "cancelled" ? "cancelled" : "error";
    run.error = e.message;
    msg(run.status === "cancelled" ? "Run cancelled." : "Error: " + e.message, run.status === "cancelled" ? "" : "err");
  }
  running = null;
  $("progress").hidden = true;
  $("btn-run").hidden = false; $("btn-cancel").hidden = true;
  $("btn-run").disabled = !canRun();
  refreshRuns();
});
$("btn-cancel").addEventListener("click", () => { if (running) runner.cancel(); });
function msg(t, cls = "") { $("msg").textContent = t; $("msg").className = "small " + cls; }

// ------------------------------------------------------------------ recent runs
// Runs are kept in this tab (memory) until it is closed or reloaded; download
// the results (zip) to keep them.
function refreshRuns() {
  $("runs").hidden = !runs.length;
  const tb = $("runs-table").querySelector("tbody"); tb.innerHTML = "";
  for (const r of runs) {
    const tr = document.createElement("tr");
    const when = new Date(r.created).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    tr.innerHTML = `<td>${when}</td><td></td><td class="st-${r.status}">${r.status}</td>`;
    tr.children[1].textContent = r.label;
    if (S.job === r) tr.classList.add("sel");
    tr.title = r.status === "error" ? "Show the error" : "Open this run";
    tr.addEventListener("click", () => openRun(r));
    tb.appendChild(tr);
  }
}
function openRun(r) {
  if (r.ui && r !== running) { try { applyState(r.ui); } catch (e) { /* ignore */ } }
  S.job = r;
  if (r.status === "done") { S.result = r.result; showResults(); msg(`Run ${r.id}.`, "ok"); }
  else if (r.status === "error") msg(r.error, "err");
  refreshRuns();
}

// ------------------------------------------------------------------ results
const SCALE = { d: [100, "cm", "Displacement"], v: [100, "cm/s", "Velocity"], a: [100, "cm/s²", "Acceleration"] };
function showResults() {
  selectTab("results");
  $("res-empty").hidden = true; $("res-body").hidden = false;
  const tb = $("res-table").querySelector("tbody"); tb.innerHTML = "";
  S.result.stations.forEach((s, i) => {
    const tr = document.createElement("tr");
    const sh = Math.hypot(s.static[0], s.static[1]) * 100;
    tr.innerHTML = `<td>${s.name}</td><td>${fmt(s.rrup_km)}</td><td>${fmt(s.pga_h / 9.81, 3)}</td><td>${fmt(s.pgv_h * 100)}</td><td>${fmt(s.pgd_h * 100)}</td><td>${fmt(sh)} / ${fmt(s.static[2] * 100)}</td>`;
    tr.addEventListener("click", () => showTraces(i));
    tb.appendChild(tr);
  });
  $("grid-ctl").hidden = !S.result.grid.length;
  drawGrid();
  if (S.result.stations.length) showTraces(0);
}
function showTraces(i) {
  if (!S.result || !S.result.stations[i]) return;
  const s = S.result.stations[i], q = $("res-q").value, [k, unit, label] = SCALE[q];
  const t = S.result.t, comps = [["n", "North"], ["e", "East"], ["z", "Vertical (+up)"]];
  const traces = comps.map(([c, nm], j) => ({ x: t, y: s.traces[q + c].map((v) => v * k), name: nm, xaxis: "x", yaxis: "y" + (j ? j + 1 : ""),
    line: { color: [col("--accent"), col("--smaragd"), col("--accent-sec")][j], width: 1.2 } }));
  $("traces").hidden = false;
  $("traces-title").textContent = `${s.name} — ${label} (${unit}) · Rrup ${fmt(s.rrup_km)} km`;
  Plotly.react("traces-plot", traces, {
    ...plotLayout(), grid: { rows: 3, columns: 1, pattern: "coupled" }, margin: { l: 55, r: 10, t: 10, b: 35 }, showlegend: true,
    legend: { orientation: "h", y: -0.12 }, xaxis: axis({ title: "time (s)" }),
    yaxis: axis({ zeroline: true }), yaxis2: axis({ zeroline: true }), yaxis3: axis({ zeroline: true }),
  }, { displayModeBar: false, responsive: true });
}
$("res-q").addEventListener("change", () => { if ($("traces-title").textContent) showTraces(currentStation()); });
function currentStation() { const n = $("traces-title").textContent.split(" — ")[0]; return Math.max(0, S.result.stations.findIndex((s) => s.name === n)); }
$("traces-close").addEventListener("click", () => { $("traces").hidden = true; });

// download: results.npz, stations.csv, grid.csv, the scenario and a summary
$("res-dl").addEventListener("click", async () => {
  const r = S.job;
  if (!r || r.status !== "done") return;
  const res = r.result, nRec = res.stations.length + res.grid.length, nk = r.nKeep;
  const files = [], dir = `grmot_${r.id}/`;
  const arrays = [{ name: "t.npy", data: npy(Float64Array.from(res.t, (_, i) => i * res.dt), [nk]) },
    { name: "station_names.npy", data: npy(res.stations.map((s) => s.name), [res.stations.length]) },
    { name: "n_stations.npy", data: npy(new BigInt64Array([BigInt(res.stations.length)]), []) }];
  TRACE_KEYS.forEach((k, c) => {
    const a = new Float64Array(nRec * nk);
    for (let i = 0; i < nRec; i++) a.set(r.raw.subarray((i * 9 + c) * nk, (i * 9 + c + 1) * nk), i * nk);
    arrays.push({ name: k + ".npy", data: npy(a, [nRec, nk]) });
  });
  files.push({ name: dir + "results.npz", data: new Uint8Array(await (await makeZip(arrays)).arrayBuffer()) });
  const cols = ["name", "lat", "lon", "rrup_km", "rjb_km", "pga_h", "pga_z", "pgv_h", "pgv_z", "pgd_h", "pgd_z", "static_n", "static_e", "static_z"];
  for (const [fname, rows] of [["stations.csv", res.stations], ["grid.csv", res.grid]]) {
    if (!rows.length) continue;
    const q = (v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const lines = [cols.join(","), ...rows.map((p) => [q(p.name ?? ""), p.lat, p.lon, p.rrup_km, p.rjb_km, p.pga_h, p.pga_z,
      p.pgv_h, p.pgv_z, p.pgd_h, p.pgd_z, ...p.static].join(","))];
    files.push({ name: dir + fname, data: utf8(lines.join("\r\n") + "\r\n") });
  }
  files.push({ name: dir + "scenario.json", data: utf8(JSON.stringify(r.ui, null, 1)) });
  files.push({ name: dir + "summary.json", data: utf8(JSON.stringify(r.summary, null, 1)) });
  files.push({ name: dir + "README.txt", data: utf8(
    `GRMOT web app ${VERSION}: results (GRMOT in WebAssembly)\n` +
    "results.npz: t (s) and arrays dn, de, dz (m), vn, ve, vz (m/s), an, ae, az (m/s^2), shape\n" +
    "  (n_receivers, n_samples); the first n_stations rows are the named stations, the rest the grid.\n" +
    "stations.csv / grid.csv: peak values (m, m/s, m/s^2; _h = horizontal vector, _z = vertical)\n" +
    "  and static displacement (north, east, up, m).\n" +
    "scenario.json: the scenario (load it again with 'Load scenario').\n" +
    "Fault data: GreDaSS Working Group (2025), https://doi.org/10.15160/unife/gredass/0300, CC BY 4.0.\n") });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(await makeZip(files));
  a.download = `grmot_${r.id}.zip`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
});

const RAMP = ["#fff7bc", "#fee391", "#fec44f", "#fe9929", "#ec7014", "#cc4c02", "#8c2d04"];
const DIV = ["#2166ac", "#67a9cf", "#d1e5f0", "#f7f7f7", "#fddbc7", "#ef8a62", "#b2182b"];
function ramp(cols, t) { t = Math.max(0, Math.min(1, t)); const x = t * (cols.length - 1), i = Math.min(cols.length - 2, Math.floor(x)); return mix(cols[i], cols[i + 1], x - i); }
function mix(a, b, t) { const p = (h) => [1, 3, 5].map((k) => parseInt(h.slice(k, k + 2), 16)); const A = p(a), B = p(b); return "#" + A.map((v, k) => Math.round(v + t * (B[k] - v)).toString(16).padStart(2, "0")).join(""); }
function drawGrid() {
  lay.grid.clearLayers(); $("legend").hidden = true;
  const g = S.result?.grid;
  if (!g || !g.length) return;
  const q = $("grid-q").value;
  const val = (p) => q === "static_z" ? p.static[2] * 100 : q === "pga_h" ? p.pga_h / 9.81 : p[q] * 100;
  const unit = { pgv_h: "cm/s", pga_h: "g", pgd_h: "cm", static_z: "cm, + up" }[q];
  const vals = g.map(val), vmax = Math.max(...vals.map(Math.abs)) || 1;
  const n = Math.round(Math.sqrt(g.length));
  const step = n > 1 ? dist([g[0].lat, g[0].lon], [g[1].lat, g[1].lon]) : 5;
  g.forEach((p, i) => {
    const v = vals[i], color = q === "static_z" ? ramp(DIV, 0.5 + v / (2 * vmax)) : ramp(RAMP, v / vmax);
    lay.grid.addLayer(L.circleMarker([p.lat, p.lon], { radius: 7, stroke: false, fillColor: color, fillOpacity: 0.85 })
      .bindTooltip(`${fmt(v, q === "pga_h" ? 3 : 1)} ${unit}<br>Rjb ${fmt(p.rjb_km)} km`));
  });
  if ($("grid-arrows").checked) {
    const hmax = Math.max(...g.map((p) => Math.hypot(p.static[0], p.static[1]))) || 1;
    g.forEach((p) => {
      const h = Math.hypot(p.static[0], p.static[1]), len = 0.8 * step * h / hmax;
      if (len < 0.05 * step) return;
      const brg = (deg(Math.atan2(p.static[1], p.static[0])) + 360) % 360, end = dest(p.lat, p.lon, brg, len);
      lay.grid.addLayer(L.polyline([[p.lat, p.lon], end], { color: "#111", weight: 1.5, interactive: false }));
      lay.grid.addLayer(L.polyline([dest(...end, brg + 150, len * 0.25), end, dest(...end, brg - 150, len * 0.25)], { color: "#111", weight: 1.5, interactive: false }));
    });
  }
  const leg = $("legend"); leg.hidden = false;
  const cols = q === "static_z" ? DIV : RAMP;
  leg.innerHTML = `<b>${$("grid-q").selectedOptions[0].text}</b> (${unit})<div class="ramp" style="background:linear-gradient(90deg,${cols.join(",")})"></div>` +
    `<div class="lbl"><span>${q === "static_z" ? fmt(-vmax) : 0}</span><span>${fmt(vmax, q === "pga_h" ? 3 : 1)}</span></div>` +
    ($("grid-arrows").checked ? `<div class="small">arrows: static horizontal, max ${fmt(Math.max(...g.map((p) => Math.hypot(...p.static.slice(0, 2)))) * 100)} cm</div>` : "");
}
$("grid-q").addEventListener("change", drawGrid);
$("grid-arrows").addEventListener("change", drawGrid);

// ------------------------------------------------------------------ tabs, save/load
function selectTab(name) {
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.id === "tab-" + name));
  if (name === "model") plotModel();
}
document.querySelectorAll("#tabs button").forEach((b) => b.addEventListener("click", () => selectTab(b.dataset.tab)));
function uiState() {
  // "grmot_web: 1" marks the scenario file format (kept for files saved earlier)
  return { grmot_web: 1, fault: S.fault, rupture: S.rupture, modelKey: S.modelKey, layers: S.layers,
    stations: S.stations, grid: S.grid, numerics: S.numerics };
}
function applyState(d) {
  Object.assign(S, { fault: d.fault, rupture: d.rupture, modelKey: d.modelKey, layers: d.layers,
    stations: d.stations || [], grid: d.grid || S.grid, numerics: d.numerics || S.numerics });
  $("g-on").checked = S.grid.enabled; $("g-n").value = S.grid.n; $("g-margin").value = S.grid.margin_km;
  $("n-fmax").value = String(S.numerics.fmax); $("n-q").value = S.numerics.quality;
  fillModelPanel(); drawStations(); afterFaultChange(true);
}
$("btn-save").addEventListener("click", () => {
  const data = uiState();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: "application/json" }));
  a.download = "grmot_scenario.json"; a.click();
});
$("file-load").addEventListener("change", async (e) => {
  try {
    applyState(JSON.parse(await e.target.files[0].text()));
  } catch (err) { msg("Invalid scenario file: " + err.message, "err"); }
  e.target.value = "";
});

// ------------------------------------------------------------------ start
(async function init() {
  if (typeof WebAssembly !== "object" || typeof Worker === "undefined") {
    $("estimate").innerHTML = '<span style="color:var(--err)">This browser has no WebAssembly / Web Workers.</span>';
    return;
  }
  $("estimate").textContent = "Loading…";
  const [g, m, wasm] = await Promise.all([fetch("data/gredass.geojson").then((r) => r.json()),
    fetch("data/models.json").then((r) => r.json()),
    fetch("grmot.wasm").then((r) => r.arrayBuffer()).then((b) => WebAssembly.compile(b))]);
  gredass = g; S.models = m;
  for (const f of g.features) addFeature(f);
  S.layers = m[S.modelKey].layers.map((l) => [...l]);
  grmot = await Grmot.load(wasm);
  runner = new Runner(wasm, new URL("./js/worker.js", import.meta.url));
  fillModelPanel(); fillRupturePanel();
  $("estimate").textContent = "Select a fault and add stations.";
  scheduleEstimate();
})().catch((e) => { $("estimate").innerHTML = `<span style="color:var(--err)">Could not start: ${e.message}</span>`; });

// for scripted tests and the browser console
window.grmotApp = { S, map, useISS, startCSS, drawStations, scheduleEstimate, applyState, runs,
  get gredass() { return gredass; }, get ready() { return !!grmot; } };
