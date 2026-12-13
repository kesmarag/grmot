// A Web Worker running GRMOT (WebAssembly) for runner.js.
//
// Messages from the page:
//   {type: "init", module}                       compiled grmot.wasm -> {type: "ready"}
//   {type: "job", model, sources, receivers}      the simulation to work on
//   {type: "freqs", idx: [k, ...]}                spectra at f = k df -> {type: "spectra", idx, sp}
//   {type: "synth", job, spectra, recIdx}         seismograms and ground-motion measures of
//                                                 some receivers -> {type: "synth", ...}
// Each worker has its own memory: one frequency at a time needs ~ the kernels of
// one frequency only.
import { Grmot } from "./grmot.js";
import { FaultGeom } from "./geo.js";
import { measures, keptSamples } from "./scenario.js";

let grmot = null, job = null;

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === "init") {
      grmot = await Grmot.load(m.module);
      self.postMessage({ type: "ready" });
    } else if (m.type === "job") {
      job = { model: m.model, sources: m.sources, receivers: m.receivers };
    } else if (m.type === "freqs") {
      const t0 = performance.now();
      const sp = grmot.spectra(job.model, job.sources, job.receivers, m.idx);
      self.postMessage({ type: "spectra", idx: m.idx, sp, ms: performance.now() - t0 }, [sp.buffer]);
    } else if (m.type === "synth") {
      const j = m.job, num = j.numerics, nRec = m.recIdx.length;
      const tr = grmot.synthesize(j.model, nRec, num.n_samples, num.taper, m.spectra);
      const f = j.fault;
      const prep = { ...j, geom: new FaultGeom(f.a, f.b, f.top_depth, f.width, f.dip, f.rake) };
      const meas = measures(prep, m.recIdx, tr);
      // all traces trimmed to t <= t_out, for the download (results.npz)
      const ns = num.n_samples, nk = keptSamples(num);
      const raw = new Float64Array(nRec * 9 * nk);
      for (let r = 0; r < nRec * 9; r++) raw.set(tr.subarray(r * ns, r * ns + nk), r * nk);
      self.postMessage({ type: "synth", recIdx: m.recIdx, meas, raw }, [raw.buffer]);
    }
  } catch (err) {
    self.postMessage({ type: "error", message: err.message || String(err) });
  }
};
