// Runs a prepared scenario on a pool of Web Workers (each with its own copy of
// GRMOT in WebAssembly).
//
// 1. spectra: the frequencies are handed out one at a time, the most expensive
//    (highest) first, so that all workers finish together;
// 2. synthesis: the receivers are shared out; each worker returns the
//    seismograms (for the download) and the ground-motion measures.
//
// The workers are created for each run and terminated after it, which frees
// their memory (WebAssembly memory never shrinks while a module lives).

import { keptSamples, summary } from "./scenario.js";

/** Rough peak memory of one worker (bytes): the kernels of one frequency for
 *  each layer that contains part of the fault, plus the wavenumber sums. */
export function memoryPerWorker(prep) {
  const n = prep.numerics.max_n, nl = prep.rupture.pieces.n_layers;
  return 1.3 * nl * (n + 1) ** 2 * 160 + 100 * (2 * n + 1) ** 2 + 2e7;
}

/** Number of workers for this machine and this scenario. */
export function chooseWorkers(prep) {
  const cores = Math.max(1, (globalThis.navigator?.hardwareConcurrency || 4) - 1);
  // navigator.deviceMemory (GB, Chromium only, capped at 8): use at most ~40 % of it
  const budget = Math.min(6e9, 0.4 * (globalThis.navigator?.deviceMemory || 8) * 1e9);
  const mem = memoryPerWorker(prep);
  return { workers: Math.max(1, Math.min(cores, Math.floor(budget / mem), prep.numerics.n_freq)), mem };
}

export class Runner {
  /** module: compiled grmot.wasm (WebAssembly.Module); workerUrl: URL of worker.js */
  constructor(module, workerUrl) {
    this.module = module;
    this.workerUrl = workerUrl;
    this.pool = [];
    this.reject = null;
  }

  cancel() {
    this.pool.forEach((w) => w.terminate());
    this.pool = [];
    if (this.reject) this.reject(new Error("cancelled"));
    this.reject = null;
  }

  /** scenarioFault: the `fault` part of the scenario (a, b, top_depth, width, dip, rake).
   *  onProgress({phase, frac, elapsed, eta}).  Returns {result, raw, nKeep}. */
  run(prep, scenarioFault, nWorkers, onProgress = () => {}) {
    return new Promise((resolve, reject) => {
      this.reject = reject;
      const t0 = performance.now();
      const num = prep.numerics, nf = num.n_freq, nRec = prep.receivers.length;
      const fail = (msg) => { this.cancel(); reject(new Error(msg)); };
      const W = Math.max(1, Math.min(nWorkers, nf));
      // ---- phase 1: spectra
      const order = [...Array(nf).keys()].sort((a, b) => num.points_per_freq[b] - num.points_per_freq[a] || b - a);
      const total = num.points_per_freq.reduce((a, b) => a + b, 0);
      let next = 0, done = 0, workDone = 0;
      const sp = new Float64Array(nf * nRec * 6);
      const progress = (phase, frac) => {
        const el = (performance.now() - t0) / 1000;
        onProgress({ phase, frac, elapsed: el, eta: frac > 0.02 ? el * (1 / frac - 1) : null });
      };
      const send = (w) => {
        if (next < nf) w.postMessage({ type: "freqs", idx: [order[next++]] });
      };
      let ready = 0;
      for (let i = 0; i < W; i++) {
        const w = new Worker(this.workerUrl, { type: "module" });
        w.onerror = (e) => fail(e.message || "worker error");
        w.onmessage = (e) => {
          const m = e.data;
          if (m.type === "error") return fail(m.message);
          if (m.type === "ready") {
            w.postMessage({ type: "job", model: prep.model, sources: prep.sources, receivers: prep.receivers });
            ready++;
            send(w);
          } else if (m.type === "spectra") {
            m.idx.forEach((k, j) => sp.set(m.sp.subarray(j * nRec * 6, (j + 1) * nRec * 6), k * nRec * 6));
            done += m.idx.length;
            workDone += m.idx.reduce((a, k) => a + num.points_per_freq[k], 0);
            progress("spectra", 0.95 * (workDone / total));
            if (done === nf) synth();
            else send(w);
          } else if (m.type === "synth") {
            collect(m);
          }
        };
        w.postMessage({ type: "init", module: this.module });
        this.pool.push(w);
      }
      // ---- phase 2: synthesis and measures
      const nk = keptSamples(num);
      const raw = new Float64Array(nRec * 9 * nk);
      const meas = new Array(nRec);
      let synthLeft = 0;
      const synth = () => {
        progress("synthesis", 0.95);
        const job = {
          model: prep.model, numerics: { ...num, points_per_freq: undefined }, fault: scenarioFault,
          receivers: prep.receivers, names: prep.names, n_stations: prep.n_stations,
        };
        const chunk = Math.ceil(nRec / this.pool.length);
        this.pool.forEach((w, i) => {
          const r0 = i * chunk, r1 = Math.min(nRec, r0 + chunk);
          if (r0 >= r1) return;
          const nsub = r1 - r0, sub = new Float64Array(nf * nsub * 6);
          for (let k = 0; k < nf; k++) sub.set(sp.subarray((k * nRec + r0) * 6, (k * nRec + r1) * 6), k * nsub * 6);
          synthLeft++;
          w.postMessage({ type: "synth", job, spectra: sub, recIdx: Array.from({ length: nsub }, (_, j) => r0 + j) }, [sub.buffer]);
        });
      };
      const collect = (m) => {
        raw.set(m.raw, m.recIdx[0] * 9 * nk);
        m.recIdx.forEach((ri, j) => { meas[ri] = m.meas[j]; });
        if (--synthLeft > 0) return;
        this.pool.forEach((w) => w.terminate());
        this.pool = [];
        this.reject = null;
        const dt = 1 / (num.df * num.n_samples);
        const elapsed = (performance.now() - t0) / 1000;
        progress("done", 1);
        resolve({
          result: {
            t: Array.from({ length: nk }, (_, i) => Math.fround(i * dt)), dt,
            stations: meas.slice(0, prep.n_stations), grid: meas.slice(prep.n_stations),
            elapsed_s: Math.round(elapsed * 100) / 100, workers: W,
          },
          raw, nKeep: nk, summary: summary(prep),
        });
      };
    });
  }
}
