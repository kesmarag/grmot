// The GRMOT core in WebAssembly against the native (Python) GRMOT:
//   node tests/test_core.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Grmot } from "../web/js/grmot.js";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const ref = JSON.parse(readFileSync(here("reference.json")));
const g = await Grmot.load(readFileSync(here("../web/grmot.wasm")));
const KEYS = ["dn", "de", "dz", "vn", "ve", "vz", "an", "ae", "az"];
let failed = 0;
const check = (ok, msg) => { console.log((ok ? "ok   " : "FAIL ") + msg); if (!ok) failed++; };

for (const c of ref.cases) {
  const { model, sources, receivers, n_samples: ns, taper } = c;
  const nrec = receivers.length;
  // 1. one call
  let t0 = performance.now();
  const one = g.simulate(model, sources, receivers, ns, taper);
  const t1 = performance.now() - t0;
  // 2. split as in the web app: 3 "workers" with interleaved frequencies, then synthesis
  const info = g.info(model, sources);
  const nf = info.nFreq;
  const sp = new Float64Array(nf * nrec * 6);
  t0 = performance.now();
  for (let w = 0; w < 3; w++) {
    const idx = [];
    for (let k = nf - 1 - w; k >= 0; k -= 3) idx.push(k);
    const part = g.spectra(model, sources, receivers, idx);
    idx.forEach((k, j) => sp.set(part.subarray(j * nrec * 6, (j + 1) * nrec * 6), k * nrec * 6));
  }
  const split = g.synthesize(model, nrec, ns, taper, sp);
  const t2 = performance.now() - t0;
  check(split.length === one.length && split.every((v, i) => v === one[i]), `${c.name}: split == one call (bit for bit)`);
  // 3. against native GRMOT (raw arrays are trimmed to t_out)
  const nkeep = c.result.t.length;
  // Not bit for bit: WebAssembly uses another implementation of exp, sin, cos
  // (Rust's libm) than the native build (glibc).  The round-off differences are
  // largest at the end of the window, where removing the damping amplifies them.
  let maxRel = 0;
  for (let r = 0; r < nrec; r++) {
    for (let q = 0; q < 3; q++) {
      // relative to the peak of the 3 components of displacement / velocity / acceleration
      let peak = 0;
      for (let cc = 0; cc < 3; cc++) for (const v of c.raw[KEYS[3 * q + cc]][r]) peak = Math.max(peak, Math.abs(v));
      for (let cc = 0; cc < 3; cc++) {
        const ci = 3 * q + cc, nat = c.raw[KEYS[ci]][r];
        for (let i = 0; i < nkeep; i++) maxRel = Math.max(maxRel, Math.abs(one[(r * 9 + ci) * ns + i] - nat[i]) / peak);
      }
    }
  }
  check(maxRel < 1e-6, `${c.name}: wasm vs native max |diff| / peak = ${maxRel.toExponential(2)} (${nrec} receivers, ${nf} freqs)`);
  // moment: the scaled sources must give the requested Mw (grmot.m0_to_mw)
  const mw = (2 / 3) * Math.log10(info.m0 * 1e7) - 10.7;
  check(Math.abs(mw - c.scenario.rupture.mw) < 1e-9, `${c.name}: Mw from the wasm moment = ${mw.toFixed(6)}`);
  console.log(`     time: one call ${(t1 / 1000).toFixed(2)} s, split ${(t2 / 1000).toFixed(2)} s`);
}
// errors come back as exceptions with the core's message
try {
  g.simulate({ ...ref.cases[0].model, medium: [[2.7, 3.0, 3.5, 0]] }, ref.cases[0].sources, [[0, 0]], 64, 0);
  check(false, "bad medium is rejected");
} catch (e) { check(/alpha > beta/.test(e.message), "bad medium is rejected: " + e.message); }
process.exit(failed ? 1 : 0);
