// Scenario engine of the web app: from a map-based
// description (fault trace, mechanism, rupture, velocity model, stations) to the
// GRMOT inputs, the numerical settings and the derived ground-motion measures.
//
// Conventions: the fault's upper edge goes from A to B (strike
// direction, dip to the right); local coordinates x = north, y = east,
// z = down (km); results in m, m/s, m/s^2.

import { FaultGeom } from "./geo.js";

export const QUALITY = {
  // smallest station-fault distance resolved (km), target cell size (km), max cells
  fast: { d_floor: 2.0, cell: 2.0, max_cells: 150 },
  normal: { d_floor: 1.0, cell: 1.0, max_cells: 400 },
  fine: { d_floor: 0.5, cell: 0.5, max_cells: 1200 },
};
// cost of the GRMOT core in WebAssembly (seconds per wavenumber point, one
// worker): the constants measured for native GRMOT x 1.3, the measured slowdown of
// WebAssembly with SIMD against native code
const WASM = 1.3;
const C_SRC = 22e-9 * WASM, C_REC = 4e-9 * WASM, C_KERN = 0.6e-6 * WASM;

export const mwToM0 = (mw) => 10 ** (1.5 * (mw + 10.7) - 7.0);
export const m0ToMw = (m0) => (2 / 3) * Math.log10(m0 * 1e7) - 10.7;
/** Python's round(x, d) for the values used here (ties cannot occur) */
const round = (x, d) => Number(x.toFixed(d));
/** numpy.linspace(a, b, num) */
export function linspace(a, b, num) {
  if (num === 1) return [a];
  const step = (b - a) / (num - 1);
  const out = Array.from({ length: num }, (_, i) => a + i * step);
  out[num - 1] = b;
  return out;
}

/** Validate a velocity model: rows (thickness km, Vp, Vs km/s, density g/cm^3);
 *  the last row is the half-space. */
export function checkLayers(layers) {
  if (!layers || !layers.length) throw new Error("the velocity model is empty");
  return layers.map((row, i) => {
    if (!row || row.length !== 4) throw new Error(`layer ${i + 1}: expected (thickness, Vp, Vs, density)`);
    const [h, vp, vs, rho] = row.map(Number);
    if (!(vp > vs && vs > 0 && rho > 0)) throw new Error(`layer ${i + 1}: need Vp > Vs > 0 and density > 0`);
    if (i + 1 < layers.length && !(h > 0))
      throw new Error(`layer ${i + 1}: thickness must be > 0 (only the last layer is the half-space)`);
    return [h, vp, vs, rho];
  });
}
/** (h, vp, vs, rho) -> GRMOT medium rows (rho, alpha, beta, h) */
export const toGrmot = (layers) => checkLayers(layers).map(([h, vp, vs, rho]) => [rho, vp, vs, h]);

/** Travel-time average of Vs over the top `depth` km */
function avgVs(layers, depth) {
  let top = 0, t = 0;
  for (const [h, , vs] of layers) {
    const hh = h === 0 || top + h >= depth ? depth - top : h;
    t += hh / vs;
    top += hh;
    if (top >= depth - 1e-12) break;
  }
  return depth / t;
}
/** Largest Vp in the top `depth` km */
function maxVpCrust(layers, depth = 30) {
  let top = 0, v = 0;
  for (const [h, vp] of layers) {
    if (top < depth) v = Math.max(v, vp);
    top += h > 0 ? h : 1e9;
  }
  return v;
}
function layerAt(layers, z) {
  let top = 0;
  for (const [h, vp, vs, rho] of layers) {
    if (h === 0 || z < top + h) return [vp, vs, rho];
    top += h;
  }
  return layers[layers.length - 1].slice(1);
}

/** Somerville et al. (1999): T_R = 2.03e-9 M0^(1/3), M0 in dyne-cm */
export const defaultRiseTime = (mw) => 2.03e-9 * (mwToM0(mw) * 1e7) ** (1 / 3);

/** Rectangular cells covering the whole fault, circular rupture front from the
 *  hypocentre, smoothed-ramp slip histories with slip 1 (uniform) or a peak of 1
 *  (elliptical); scaled to Mw later. */
export function buildSources(geom, rup, quality) {
  const q = QUALITY[quality];
  const L = geom.width, W = geom.length; // GRMOT: L = down-dip, W = along strike
  const cell = rup.cell || Math.max(q.cell, Math.sqrt((L * W) / q.max_cells));
  const nl = Math.max(1, Math.ceil(L / cell - 1e-9)), nw = Math.max(1, Math.ceil(W / cell - 1e-9));
  const dxi = L / nl, deta = W / nw;
  const vr = +rup.vr, rise = +rup.rise_time;
  if (!(vr > 0 && rise > 0)) throw new Error("rupture velocity and rise time must be > 0");
  const hx = (rup.hypo_down ?? 0.6) * L;
  const he = W / 2 - (rup.hypo_along ?? 0.5) * W; // along: 0 at A, 1 at B
  const kind = rup.slip_model || "uniform";
  // smoothed ramp: slip(t) = (1 - cos(pi t / rise)) / 2
  const frac = linspace(0, 1, 7);
  const ramp = frac.map((f) => 0.5 * (1 - Math.cos(Math.PI * f)));
  const sources = [], onsets = [];
  for (let i = 0; i < nl; i++) {
    const x0 = i * dxi, x1 = (i + 1) * dxi;
    for (let j = 0; j < nw; j++) {
      const e0 = -W / 2 + j * deta, e1 = -W / 2 + (j + 1) * deta;
      const ex = Math.min(Math.max(hx, x0), x1), ee = Math.min(Math.max(he, e0), e1);
      const dx = ex - hx, de = ee - he;
      const inside = dx === 0 && de === 0;
      const theta = inside ? 0 : (((Math.atan2(de, dx) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI));
      const t0 = Math.hypot(dx, de) / vr;
      let s = 1;
      if (kind === "elliptical") {
        const xc = (x0 + x1) / 2 - L / 2, ec = (e0 + e1) / 2;
        const r2 = ((2 * xc) / L) ** 2 + ((2 * ec) / W) ** 2;
        s = Math.sqrt(Math.max(0, 1 - r2));
      }
      if (s <= 0) continue;
      const stf = frac.map((f, k) => [t0 + f * rise, s * ramp[k]]);
      sources.push([[dxi, deta, x0, (e0 + e1) / 2, inside ? 0 : vr, theta], stf]);
      onsets.push(t0);
    }
  }
  const info = {
    cells: sources.length, cell_dip_km: dxi, cell_strike_km: deta,
    rupture_end: (onsets.length ? Math.max(...onsets) : 0) + rise,
    hypocenter_km: geom.point(hx, he),
  };
  return [sources, info];
}

export const scaleSources = (sources, factor) => sources.map(([g, stf]) => [g, stf.map(([t, s]) => [t, s * factor])]);

/** Numerical settings of GRMOT and an estimate of the cost;
 *  `workers` = number of Web Workers that will share the work. */
export function plan(geom, layers, receivers, rupInfo, fmax, quality, pieces = null, workers = 1) {
  const q = QUALITY[quality];
  const vmin = Math.min(...layers.map((l) => l[1]));
  const corners = geom.corners();
  let rFar = 0, rhFar = 0, dMin = Infinity;
  for (const [x, y] of receivers) {
    for (const c of corners) {
      rFar = Math.max(rFar, Math.hypot(x - c[0], y - c[1], -c[2]));
      rhFar = Math.max(rhFar, Math.hypot(x - c[0], y - c[1]));
    }
    dMin = Math.min(dMin, geom.distances(x, y)[0]);
  }
  // Rrup already contains the depth of the shallowest part of the fault
  const dEff = Math.max(q.d_floor, dMin);
  // slowest waves of interest: surface waves, ~0.9 x the average Vs of the top 3 km
  const vSlow = 0.9 * avgVs(layers, 3.0);
  const tNeed = rupInfo.rupture_end + rFar / vSlow + 8.0;
  // The computed window is 1.5x longer and only the first t_need seconds are
  // returned (removing the damping amplifies errors at the end of the window).
  const tOut = Math.ceil(tNeed);
  const T = Math.ceil((1.5 * Math.max(tNeed, 12.0)) / 4.0) * 4.0;
  const df = 1.0 / T;
  const nf = Math.floor(fmax / df + 1e-9) + 1;
  // spatial period (Bouchon's criterion with the crustal Vp)
  const lper = Math.ceil((rhFar + maxVpCrust(layers) * tNeed) / 10.0) * 10.0;
  const kmin = Math.max(6.0, 7.0 / dEff);
  const kmaxTop = Math.max(kmin, (4 * 2 * Math.PI * fmax) / vmin);
  const maxN = Math.ceil((lper * kmaxTop) / (2 * Math.PI));
  const nsamp = 2 ** Math.ceil(Math.log2(Math.max(2 * (nf - 1), 8 * fmax * T, 64)));
  // cost: wavenumber points per frequency (also used to share the frequencies)
  const ptsPerFreq = [];
  let pts = 0;
  for (let i = 0; i < nf; i++) {
    const w = 2 * Math.PI * i * df;
    const nn = Math.min(maxN, Math.floor((lper * Math.max(kmin, (4 * w) / vmin)) / (2 * Math.PI)));
    ptsPerFreq.push((2 * nn + 1) ** 2);
    pts += (2 * nn + 1) ** 2;
  }
  const pc = pieces || { halfspace: rupInfo.cells, layers: 0, n_layers: 1 };
  let work = pts * (C_SRC * (pc.halfspace + 2 * pc.layers) + C_REC * 3 * receivers.length);
  work += (pts / 4) * C_KERN * (pc.n_layers || 1);
  return {
    T, df, fmax, n_freq: nf, Lx: lper, Ly: lper, kmin: round(kmin, 3), vmin, max_n: maxN, n_samples: nsamp,
    decay: 1.0, taper: 0.3, t_out: tOut, d_min_km: round(dMin, 3), d_resolved_km: round(dEff, 3),
    estimated_seconds: round(work / workers, 1), threads: workers, wavenumber_points: pts,
    points_per_freq: ptsPerFreq,
  };
}

/** The GRMOT model parameters (see grmot.js) of a prepared scenario */
export function modelParams(geom, num, medium) {
  return {
    angles: geom.grmotAngles(), loc: geom.grmotLoc(), df: num.df, fmax: num.fmax,
    max_nx: num.max_n, max_ny: num.max_n, Lx: num.Lx, Ly: num.Ly, decay: num.decay,
    kmin: num.kmin, vmin: num.vmin, medium,
  };
}

/** Validate a scenario and build everything GRMOT needs (no simulation).
 *  `grmot`: a loaded Grmot (WebAssembly) instance, for the seismic moment with
 *  the rigidity of each layer and the split of the sub-faults at interfaces. */
export function prepare(sc, grmot, workers = 1) {
  const f = sc.fault;
  const geom = new FaultGeom(f.a, f.b, f.top_depth, f.width, f.dip, f.rake);
  const layers = checkLayers(sc.model.layers);
  const quality = sc.numerics?.quality ?? "normal";
  if (!(quality in QUALITY)) throw new Error(`quality must be one of ${Object.keys(QUALITY)}`);
  const fmax = Number(sc.numerics?.fmax ?? 1.0);
  if (!(fmax >= 0.05 && fmax <= 10)) throw new Error("fmax must be between 0.05 and 10 Hz");
  const rup = { ...sc.rupture };
  const mw = Number(rup.mw);
  if (!(mw >= 3 && mw <= 9)) throw new Error("Mw must be between 3 and 9");
  if (!rup.rise_time) rup.rise_time = defaultRiseTime(mw);
  if (!rup.vr) rup.vr = 0.8 * layerAt(layers, geom.top + (rup.hypo_down ?? 0.6) * (geom.bottom - geom.top))[1];
  const stations = sc.stations || [];
  if (stations.length > 200) throw new Error("at most 200 named stations (use the grid for maps)");
  const rec = [], names = [];
  for (const s of stations) {
    rec.push(geom.toKm(Number(s.lat), Number(s.lon)));
    names.push(String(s.name ?? `S${names.length + 1}`).slice(0, 40));
  }
  const grid = sc.grid || {};
  const gridPts = [];
  if (grid.enabled) {
    const n = Math.trunc(grid.n ?? 15);
    if (!(n >= 3 && n <= 41)) throw new Error("grid size must be between 3 and 41");
    const margin = Number(grid.margin_km ?? 15);
    const poly = geom.surfacePolygon().map(([la, lo]) => geom.toKm(la, lo));
    const xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]);
    const gx = linspace(Math.min(...xs) - margin, Math.max(...xs) + margin, n);
    const gy = linspace(Math.min(...ys) - margin, Math.max(...ys) + margin, n);
    for (const x of gx) for (const y of gy) gridPts.push([x, y]);
  }
  if (!rec.length && !gridPts.length) throw new Error("add at least one station or enable the grid");
  let [sources, rinfo] = buildSources(geom, rup, quality);
  const medium = toGrmot(layers);
  const allRec = [...rec, ...gridPts];
  let num = plan(geom, layers, allRec, rinfo, fmax, quality, null, workers);
  // moment with unit slip -> scale to Mw (rigidity of each layer)
  const unit = grmot.info(modelParams(geom, num, medium), sources);
  const m0 = mwToM0(mw);
  sources = scaleSources(sources, m0 / unit.m0);
  const nlast = medium.length - 1;
  const pieces = {
    halfspace: unit.pieces.filter((p) => p.layer === nlast).length,
    layers: unit.pieces.filter((p) => p.layer !== nlast).length,
    n_layers: new Set(unit.pieces.map((p) => p.layer)).size,
  };
  num = plan(geom, layers, allRec, rinfo, fmax, quality, pieces, workers);
  const [hla, hlo] = geom.toLatLon(rinfo.hypocenter_km[0], rinfo.hypocenter_km[1]);
  Object.assign(rinfo, {
    mw, m0, rise_time: rup.rise_time, vr: rup.vr,
    mean_slip: (m0 / unit.m0) * ((rup.slip_model || "uniform") === "uniform" ? 1.0 : 2 / 3),
    peak_slip: m0 / unit.m0, area_km2: geom.length * geom.width, pieces,
    hypocenter: { lat: hla, lon: hlo, depth: rinfo.hypocenter_km[2] },
  });
  return {
    geom, model: modelParams(geom, num, medium), sources, receivers: allRec, names,
    n_stations: rec.length, grid: gridPts, numerics: num, rupture: rinfo, layers,
  };
}

export function summary(prep) {
  const g = prep.geom;
  const { points_per_freq, ...numerics } = prep.numerics;
  return {
    fault: {
      strike: round(g.strike, 2), dip: g.dip, rake: g.rake, length_km: round(g.length, 3), width_km: g.width,
      top_km: g.top, bottom_km: round(g.bottom, 3), surface_polygon: g.surfacePolygon(),
    },
    rupture: prep.rupture, numerics, n_stations: prep.n_stations, n_grid: prep.grid.length,
  };
}

export const TRACE_KEYS = ["dn", "de", "dz", "vn", "ve", "vz", "an", "ae", "az"];

/** Number of samples returned (t <= t_out) of traces with n_samples samples */
export function keptSamples(num) {
  const dt = 1 / (num.df * num.n_samples);
  let k = 0;
  while (k < num.n_samples && k * dt <= num.t_out + 1e-9) k++;
  return k;
}

/** Ground-motion measures of receivers from their traces.
 *  traces: Float64Array (n x 9 x n_samples) for receivers recIdx[0..n-1];
 *  returns the measures, plus the traces (Float32, t <= t_out) of named stations. */
export function measures(prep, recIdx, traces) {
  const num = prep.numerics, ns = num.n_samples, nk = keptSamples(num);
  const dt = 1 / (num.df * ns);
  const tLast = (nk - 1) * dt;
  let tail0 = 0;
  while (tail0 * dt < tLast * 0.93) tail0++;
  const g = prep.geom;
  return recIdx.map((ri, j) => {
    const tr = (c) => traces.subarray((j * 9 + c) * ns, (j * 9 + c) * ns + nk);
    const [dn, de, dz, vn, ve, vz, an, ae, az] = TRACE_KEYS.map((_, c) => tr(c));
    const peakH = (a, b) => { let m = 0; for (let i = 0; i < nk; i++) m = Math.max(m, Math.hypot(a[i], b[i])); return m; };
    const peakZ = (a) => { let m = 0; for (let i = 0; i < nk; i++) m = Math.max(m, Math.abs(a[i])); return m; };
    const mean = (a) => { let s = 0; for (let i = tail0; i < nk; i++) s += a[i]; return s / (nk - tail0); };
    const [x, y] = prep.receivers[ri];
    const [rrup, rjb] = g.distances(x, y);
    const [lat, lon] = g.toLatLon(x, y);
    const m = {
      lat, lon, rrup_km: round(rrup, 3), rjb_km: round(rjb, 3),
      pgd_h: peakH(dn, de), pgd_z: peakZ(dz), pgv_h: peakH(vn, ve), pgv_z: peakZ(vz),
      pga_h: peakH(an, ae), pga_z: peakZ(az), static: [mean(dn), mean(de), mean(dz)],
    };
    if (ri < prep.n_stations) {
      m.name = prep.names[ri];
      m.traces = {};
      TRACE_KEYS.forEach((k, c) => { m.traces[k] = Float32Array.from(tr(c)); });
    }
    return m;
  });
}
