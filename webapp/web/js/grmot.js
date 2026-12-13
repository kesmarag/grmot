// GRMOT in WebAssembly: loading the module and calling it.
//
// The module (grmot.wasm, built from ../wasm) exports plain functions that take
// one Float64Array of inputs (see wasm/src/lib.rs for the layout) and leave one
// Float64Array of results in its memory.  This file hides that layout: it
// encodes models, sub-faults and receivers and decodes the results.
//
// Works in the browser (main thread and Web Workers) and in Node.js (tests).

/** Model parameters, the same as the arguments of grmot.Fault in Python:
 *  { angles: [dip, strike, rake] (rad), loc: [x, y, z] (km), df, fmax,
 *    max_nx, max_ny, Lx, Ly, decay, kmin, vmin (null: automatic),
 *    medium: [[rho, alpha, beta, h], ...] (last row = half-space) }
 *  Sub-faults: [[L, W, xi, eta, vr, theta], [[t, slip], ...]] as in Python. */
export function encodeModel(m) {
  const out = [...m.angles, ...m.loc, m.df, m.fmax, m.max_nx, m.max_ny, m.Lx, m.Ly, m.decay,
    m.kmin, m.vmin ?? 0, m.medium.length];
  for (const l of m.medium) out.push(...l);
  return out;
}
export function encodeSources(srcs) {
  const out = [srcs.length];
  for (const [g, stf] of srcs) {
    out.push(...g, stf.length);
    for (const [t, s] of stf) out.push(t, s);
  }
  return out;
}
export function encodeReceivers(rec) {
  const out = [rec.length];
  for (const [x, y] of rec) out.push(x, y);
  return out;
}

export class Grmot {
  /** src: URL of grmot.wasm, its bytes, or an already compiled WebAssembly.Module
   *  (pass the compiled module to Web Workers so that it is compiled only once). */
  static async load(src) {
    let module = src;
    if (!(src instanceof WebAssembly.Module)) {
      const bytes = src instanceof ArrayBuffer || ArrayBuffer.isView(src) ? src : await (await fetch(src)).arrayBuffer();
      module = await WebAssembly.compile(bytes);
    }
    const instance = await WebAssembly.instantiate(module, {});
    return new Grmot(module, instance);
  }

  constructor(module, instance) {
    this.module = module;
    this.x = instance.exports;
  }

  /** Call an exported function with the input parts (arrays / typed arrays). */
  call(name, ...parts) {
    const n = parts.reduce((a, p) => a + p.length, 0);
    const ptr = this.x.alloc(n) >>> 0;
    let mem = new Float64Array(this.x.memory.buffer, ptr, n), o = 0;
    for (const p of parts) { mem.set(p, o); o += p.length; }
    let rc;
    try {
      rc = this.x[name](ptr, n);
    } finally {
      this.x.dealloc(ptr, n);
    }
    if (rc !== 0) {
      const bytes = new Uint8Array(this.x.memory.buffer, this.x.error_ptr() >>> 0, this.x.error_len() >>> 0);
      throw new Error(new TextDecoder().decode(bytes.slice()));
    }
    // copy the result out of the module memory (which may grow later), then free it
    const res = new Float64Array(this.x.memory.buffer, this.x.result_ptr() >>> 0, this.x.result_len() >>> 0).slice();
    this.x.result_clear();
    return res;
  }

  /** Number of frequencies, seismic moment (N m) and the split of the
   *  sub-faults at the interfaces: [{src, layer, length}]. */
  info(model, sources) {
    const r = this.call("info", encodeModel(model), encodeSources(sources));
    const pieces = [];
    for (let i = 0; i < r[2]; i++) pieces.push({ src: r[3 + 3 * i], layer: r[4 + 3 * i], length: r[5 + 3 * i] });
    return { nFreq: r[0], m0: r[1], pieces };
  }

  /** Displacement spectra at the frequencies k*df for k in `freqIdx`:
   *  Float64Array (len(freqIdx) x n_receivers x 6) = re/im of x, y, z. */
  spectra(model, sources, receivers, freqIdx) {
    return this.call("spectra", encodeModel(model), encodeSources(sources), encodeReceivers(receivers),
      [freqIdx.length, ...freqIdx]);
  }

  /** Traces (n_rec x 9 x n_samples) from the spectra of all frequencies
   *  (n_freq x n_rec x 6). */
  synthesize(model, nRec, nSamples, taper, spectra) {
    return this.call("synthesize", encodeModel(model), [nRec, nSamples, taper], spectra);
  }

  /** The whole simulation in one call (single thread). */
  simulate(model, sources, receivers, nSamples, taper) {
    return this.call("simulate", encodeModel(model), encodeSources(sources), encodeReceivers(receivers),
      [nSamples, taper]);
  }
}
