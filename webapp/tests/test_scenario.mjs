// The JavaScript scenario engine against the expectations in reference.json
// (computed once with the original Python engine):
//   node tests/test_scenario.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Grmot } from "../web/js/grmot.js";
import { LocalProjection } from "../web/js/geo.js";
import { prepare, summary, measures } from "../web/js/scenario.js";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const ref = JSON.parse(readFileSync(here("reference.json")));
const g = await Grmot.load(readFileSync(here("../web/grmot.wasm")));
let failed = 0;
const check = (ok, msg) => { console.log((ok ? "ok   " : "FAIL ") + msg); if (!ok) failed++; };
const relErr = (a, b) => Math.abs(a - b) / Math.max(Math.abs(b), 1e-300);

// projection against pyproj
let pe = 0;
for (const p of ref.proj) {
  const [x, y] = new LocalProjection(p.origin).toKm(p.lat, p.lon);
  pe = Math.max(pe, Math.hypot(x - p.x, y - p.y));
}
check(pe < 1e-9, `projection vs pyproj: max ${(pe * 1e6).toExponential(1)} mm`);

for (const c of ref.cases) {
  const prep = prepare(c.scenario, g);
  const s = summary(prep), r = c.summary;
  // numerical settings: identical (integers) or equal to round-off
  const intKeys = ["T", "n_freq", "Lx", "Ly", "max_n", "n_samples", "t_out", "wavenumber_points"];
  check(intKeys.every((k) => s.numerics[k] === r.numerics[k]), `${c.name}: integer settings ${intKeys.map((k) => s.numerics[k]).join(" ")}`);
  const fKeys = ["df", "kmin", "vmin", "d_min_km", "d_resolved_km"];
  check(fKeys.every((k) => relErr(s.numerics[k], r.numerics[k]) < 1e-12), `${c.name}: df kmin vmin d_min d_resolved equal`);
  check(JSON.stringify(s.rupture.pieces) === JSON.stringify(r.rupture.pieces) && s.rupture.cells === r.rupture.cells,
    `${c.name}: ${s.rupture.cells} cells, pieces ${JSON.stringify(s.rupture.pieces)}`);
  const ruKeys = ["mw", "m0", "rise_time", "vr", "mean_slip", "peak_slip", "area_km2", "rupture_end"];
  check(ruKeys.every((k) => relErr(s.rupture[k], r.rupture[k]) < 1e-9), `${c.name}: rupture (Mw, M0, rise time, vr, slip, area) equal`);
  check(["strike", "length_km", "bottom_km"].every((k) => relErr(s.fault[k], r.fault[k]) < 1e-12), `${c.name}: fault geometry equal`);
  // sub-faults and receivers
  let es = 0;
  prep.sources.forEach(([gm, stf], i) => {
    gm.forEach((v, j) => { es = Math.max(es, Math.abs(v - c.sources[i][0][j])); });
    stf.forEach(([t, sl], j) => { es = Math.max(es, Math.abs(t - c.sources[i][1][j][0]), Math.abs(sl - c.sources[i][1][j][1])); });
  });
  check(prep.sources.length === c.sources.length && es < 1e-10, `${c.name}: ${prep.sources.length} sub-faults equal (max diff ${es.toExponential(1)})`);
  let er = 0;
  prep.receivers.forEach(([x, y], i) => { er = Math.max(er, Math.abs(x - c.receivers[i][0]), Math.abs(y - c.receivers[i][1])); });
  check(er < 1e-9, `${c.name}: ${prep.receivers.length} receivers equal (max diff ${(er * 1e6).toExponential(1)} mm)`);
  // the whole run and the measures
  const num = prep.numerics;
  const tr = g.simulate(prep.model, prep.sources, prep.receivers, num.n_samples, num.taper);
  const m = measures(prep, prep.receivers.map((_, i) => i), tr);
  const want = [...c.result.stations, ...c.result.grid];
  let em = 0, worst = "";
  m.forEach((x, i) => {
    for (const k of ["pga_h", "pga_z", "pgv_h", "pgv_z", "pgd_h", "pgd_z"]) {
      const e = Math.abs(x[k] - want[i][k]) / Math.max(want[i][k.replace("_z", "_h")], 1e-12);
      if (e > em) { em = e; worst = `${i}:${k}`; }
    }
    x.static.forEach((v, j) => { const e = Math.abs(v - want[i].static[j]) / Math.max(want[i].pgd_h, 1e-12); if (e > em) { em = e; worst = `${i}:static`; } });
    if (Math.abs(x.rrup_km - want[i].rrup_km) > 1e-9 || Math.abs(x.rjb_km - want[i].rjb_km) > 1e-9) { em = Infinity; worst = `${i}:distance`; }
  });
  check(em < 1e-6, `${c.name}: peaks, statics, Rrup/Rjb of ${m.length} receivers (max rel ${em.toExponential(1)} at ${worst})`);
  check(m[0].traces.vn.length === c.result.t.length, `${c.name}: ${c.result.t.length} output samples`);
}
// validation messages
const bad = structuredClone(ref.cases[0].scenario);
bad.rupture.mw = 12;
try { prepare(bad, g); check(false, "Mw 12 rejected"); } catch (e) { check(/Mw must be/.test(e.message), "Mw 12 rejected: " + e.message); }
process.exit(failed ? 1 : 0);
