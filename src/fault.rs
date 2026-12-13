//! Kinematic fault model and synthetic seismograms with the 3D discrete
//! wavenumber (DWN) method of Bouchon (1979, 1981), for sources in any layer
//! of a layered half-space.
//!
//!
//! The wave field is expanded in plane waves on a doubly periodic grid of
//! horizontal wavenumbers `kx = 2 pi n / Lx`, `ky = 2 pi m / Ly` (the source is
//! implicitly repeated every `Lx`, `Ly` km) and evaluated at complex angular
//! frequencies `w = 2 pi f - i w_I`, `w_I = pi df decay`, which damps the
//! time-domain wrap-around.
//!
//! Sub-faults that cross an interface are split there; every piece radiates
//! with the elastic constants of its own layer.  For each frequency and each
//! layer that contains sources:
//!
//! 1. the surface-response kernels of that layer (`K_up`, `K_dn`, see
//!    [`crate::layered`]) are taken from a cache that is filled the first
//!    time the layer is needed (they depend on `|k|` only and are stored on
//!    one quadrant of the wavenumber grid);
//! 2. the up-going and down-going source spectra are accumulated over the
//!    pieces in the layer (analytic integration of the plane-wave phase over
//!    each rectangle, including the rupture delay inside it);
//! 3. the moment-tensor radiation coefficients and the kernels turn them into
//!    surface displacement spectra, which are summed over layers and then at
//!    every receiver.
//!
//! Finally an inverse FFT (scaled by `df`), the removal of the artificial
//! damping (`exp(+w_I t)`) and the removal of the static wrap-around offset
//! give displacement, velocity and acceleration time series.
//!
//! # Radiation coefficients
//!
//! With the wave vector `K = (kx, ky, kz)` (`kz = -nu` up-going, `+nu`
//! down-going in the code's frame) the P potential is proportional to
//! `K M K / nu`, the SV potential to `kz (e_SV . M K)` and the SH potential
//! to `e_SH . M K`.  Hence the down-going coefficients follow from the
//! up-going ones (validated in GRMOT 1.0) by `kz -> -kz`; equivalently, the
//! field below a source with moment tensor M mirrors the field above a
//! source with `R M R`, `R = diag(1, 1, -1)`.
//!
//! # Coordinates
//!
//! `x` = north, `y` = east, `z` = down, all in km.  Angles in radians,
//! Aki & Richards conventions for dip, strike and rake.

use crate::layered::{source_kernels, vsqrt, Layer};
use crate::linalg::{expm1_over_z, C0, C1, CI};
use num_complex::Complex64 as C64;
use rayon::prelude::*;
use rustfft::FftPlanner;
use std::f64::consts::PI;
use std::sync::{Arc, Mutex};

/// Wavenumber used in place of exactly zero (avoids 0/0 in the kernels).
const K_EPS: f64 = 1e-6;

/// Moment tensor (unit scalar moment) for dip, strike, rake
/// (Aki & Richards 2002, Box 4.4), x = north, y = east, z = down.
pub fn moment_tensor(dip: f64, strike: f64, rake: f64) -> [[f64; 3]; 3] {
    let (sd, cd) = dip.sin_cos();
    let (s2d, c2d) = (2.0 * dip).sin_cos();
    let (ss, cs) = strike.sin_cos();
    let (s2s, c2s) = (2.0 * strike).sin_cos();
    let (sl, cl) = rake.sin_cos();
    let mxx = -ss * ss * s2d * sl - s2s * sd * cl;
    let mxy = 0.5 * s2s * s2d * sl + c2s * sd * cl;
    let mxz = -ss * c2d * sl - cs * cd * cl;
    let myy = s2s * sd * cl - cs * cs * s2d * sl;
    let myz = cs * c2d * sl - ss * cd * cl;
    let mzz = s2d * sl;
    [[mxx, mxy, mxz], [mxy, myy, myz], [mxz, myz, mzz]]
}

/// Columns of the returned matrix are unit vectors of the fault plane:
/// column 0 = down-dip direction (the sub-fault "length" axis, xi),
/// column 1 = anti-strike direction (the sub-fault "width" axis, eta),
/// column 2 = fault normal.
pub fn fault_frame(dip: f64, strike: f64) -> [[f64; 3]; 3] {
    let (sd, cd) = dip.sin_cos();
    let (ss, cs) = strike.sin_cos();
    [
        [-ss * cd, -cs, ss * sd],
        [cs * cd, -ss, -cs * sd],
        [sd, 0.0, cd],
    ]
}

/// Fourier transform (with the sign convention of the kernels, i.e. minus
/// the usual `int f(t) exp(-i w t) dt`) of a piecewise-linear slip history
/// that is 0 before the first point and constant after the last one.
pub fn slip_spectrum(stf: &[(f64, f64)], w: C64) -> C64 {
    let w2 = w * w;
    let mut sf = C0;
    for s in 1..stf.len() {
        let (ta, da) = stf[s - 1];
        let (tb, db) = stf[s];
        let dt = tb - ta;
        if dt <= 0.0 {
            // zero-length segment = instantaneous jump; its integral is zero
            continue;
        }
        let slope = (db - da) / dt;
        sf += -(CI * db / w + slope / w2) * (-CI * w * tb).exp()
            + (CI * da / w + slope / w2) * (-CI * w * ta).exp();
    }
    if let Some(&(tl, dl)) = stf.last() {
        sf += CI * dl * (-CI * w * tl).exp() / w;
    }
    sf
}

/// A rectangular sub-fault with uniform slip direction (the rake of the
/// fault) and a piecewise-linear slip history.
#[derive(Clone, Debug)]
pub struct SubFault {
    /// extent along the down-dip axis (km)
    pub length: f64,
    /// extent along the anti-strike axis (km)
    pub width: f64,
    /// down-dip coordinate of the sub-fault's upper edge (km)
    pub xi: f64,
    /// anti-strike coordinate of the sub-fault's centre (km)
    pub eta: f64,
    /// rupture velocity inside the sub-fault (km/s); 0 = no internal delay
    pub vr: f64,
    /// direction of rupture propagation inside the sub-fault (rad, measured
    /// from the down-dip axis towards the anti-strike axis)
    pub theta: f64,
    /// slip history: (time s, slip m), non-decreasing times
    pub stf: Vec<(f64, f64)>,
}

/// The part of a sub-fault that lies inside one layer.
#[derive(Clone, Debug)]
pub struct Piece {
    /// index of the parent sub-fault
    pub src: usize,
    /// layer index (0 = top layer, N-1 = half-space)
    pub layer: usize,
    /// extent of the piece along dip (km)
    pub l: f64,
    /// down-dip offset of the piece inside its sub-fault (km)
    pub xi_off: f64,
    /// upper corner (at eta - W/2) and lower corner of the piece (x, y, z)
    pub c0: (f64, f64, f64),
    pub c1: (f64, f64, f64),
}

/// Frequency sample and wavenumber-grid size.
pub struct FreqInfo {
    pub f: f64,
    pub w: C64,
    pub nx: usize,
    pub ny: usize,
}

/// Cached kernels of one source layer: for every frequency, the quadrant
/// grid (nx+1)*(ny+1) with `stride` complex values per point:
/// `[up00, up01, up10, up11, sh_up, (dn00, dn01, dn10, dn11, sh_dn)]`.
struct LayerKernels {
    stride: usize,
    data: Vec<Vec<C64>>,
}

pub struct FaultModel {
    pub dip: f64,
    pub strike: f64,
    pub rake: f64,
    pub loc: (f64, f64, f64),
    pub df: f64,
    pub fmax: f64,
    pub layers: Vec<Layer>,
    pub max_nx: usize,
    pub max_ny: usize,
    pub lx: f64,
    pub ly: f64,
    pub decay: f64,
    /// depth of the top / bottom of each layer (bottom of the half-space = inf)
    pub z_top: Vec<f64>,
    pub z_bot: Vec<f64>,
    pub mt: [[f64; 3]; 3],
    pub frame: [[f64; 3]; 3],
    pub freqs: Vec<FreqInfo>,
    cache: Mutex<Vec<Option<Arc<LayerKernels>>>>,
}

/// signed wavenumber at full-grid index i (order: 0, -1, +1, -2, +2, ...)
#[inline]
fn kval(i: usize, dk: f64) -> f64 {
    if i == 0 {
        K_EPS
    } else {
        let a = ((i + 1) / 2) as f64 * dk;
        if i % 2 == 1 {
            -a
        } else {
            a
        }
    }
}

/// |wavenumber| at quadrant index a
#[inline]
fn kquad(a: usize, dk: f64) -> f64 {
    if a == 0 {
        K_EPS
    } else {
        a as f64 * dk
    }
}

/// Small LRU cache of the depth phases of one layer on the quadrant grid:
/// up-going `exp(-i nu (z - z_top))` and down-going `exp(-i nu (z_bot - z))`
/// (P and S).  Pieces are processed sorted by depth and the lower edge of one
/// row of sub-faults is the upper edge of the next, so most look-ups hit.
struct DepthCache {
    keys: Vec<i64>,
    stamp: Vec<u64>,
    up: Vec<(Vec<C64>, Vec<C64>)>,
    dn: Vec<(Vec<C64>, Vec<C64>)>,
    clock: u64,
    cap: usize,
}

impl DepthCache {
    fn new(cap: usize) -> Self {
        DepthCache {
            keys: vec![],
            stamp: vec![],
            up: vec![],
            dn: vec![],
            clock: 0,
            cap,
        }
    }

    fn get(&mut self, z: f64, zt: f64, zb: f64, has_dn: bool, nuq: &[C64], gmq: &[C64]) -> usize {
        self.clock += 1;
        let key = (z * 1e9).round() as i64; // 1e-9 km resolution
        if let Some(i) = self.keys.iter().position(|&k| k == key) {
            self.stamp[i] = self.clock;
            return i;
        }
        let slot = if self.keys.len() < self.cap {
            self.keys.push(key);
            self.stamp.push(self.clock);
            self.up.push((Vec::new(), Vec::new()));
            self.dn.push((Vec::new(), Vec::new()));
            self.keys.len() - 1
        } else {
            let (i, _) = self
                .stamp
                .iter()
                .enumerate()
                .min_by_key(|(_, &s)| s)
                .unwrap();
            self.keys[i] = key;
            self.stamp[i] = self.clock;
            i
        };
        let fill = |dst: &mut Vec<C64>, src: &[C64], d: f64| {
            dst.clear();
            dst.extend(src.iter().map(|&v| (-CI * v * d).exp()));
        };
        let (a, b) = &mut self.up[slot];
        fill(a, nuq, z - zt);
        fill(b, gmq, z - zt);
        if has_dn {
            let (a, b) = &mut self.dn[slot];
            fill(a, nuq, zb - z);
            fill(b, gmq, zb - z);
        }
        slot
    }
}

/// Moment-tensor radiation coefficients (P, SV, SH) of the up-going and the
/// down-going waves at wavenumber (kx, ky), for a medium with vertical
/// wavenumbers nu, gm.  Returns `([phi, sv, sh]_up, [phi, sv, sh]_dn)`.
#[inline]
fn radiation(m: &[[f64; 3]; 3], kx: f64, ky: f64, nu: C64, gm: C64) -> ([C64; 3], [C64; 3]) {
    let (cxx, cxy, cxz, cyy, cyz, czz) = (m[0][0], m[0][1], m[0][2], m[1][1], m[1][2], m[2][2]);
    let k2 = kx * kx + ky * ky;
    let k = k2.sqrt();
    let quad = cxx * kx * kx + cyy * ky * ky + 2.0 * cxy * kx * ky;
    let lin = cxz * kx + cyz * ky;
    // P
    let p0 = quad / nu + czz * nu;
    let phi_up = -0.5 * (p0 - 2.0 * lin);
    let phi_dn = -0.5 * (p0 + 2.0 * lin);
    // SV
    let q = quad - czz * k2;
    let x = lin * (k2 - gm * gm) / gm;
    let sv_up = -(q + x) / k;
    let sv_dn = (q - x) / k;
    // SH
    let h = (cxx - cyy) * kx * ky - cxy * (kx * kx - ky * ky);
    let v = (cyz * kx - cxz * ky) * gm;
    let f = (gm * gm + k2) / (gm * k);
    let sh_up = -(h + v) * f;
    let sh_dn = -(h - v) * f;
    ([phi_up, sv_up, sh_up], [phi_dn, sv_dn, sh_dn])
}

/// Surface displacement (x, y, z-up) of one wavenumber component, given the
/// kernels of the source layer (`kern`, stride 5 or 10), the radiation
/// coefficients, the amplitude constant `a` and the source spectra
/// (up: nu, gm; down: nu, gm).
#[inline]
#[allow(clippy::too_many_arguments)]
fn surface_displacement(
    kern: &[C64],
    rad: &([C64; 3], [C64; 3]),
    a: C64,
    kx: f64,
    ky: f64,
    s_up: (C64, C64),
    s_dn: Option<(C64, C64)>,
) -> [C64; 3] {
    let (ru, rd) = rad;
    let p = CI * a * ru[0] * s_up.0;
    let sv = 0.5 * CI * a * ru[1] * s_up.1;
    let sh = 0.5 * a * ru[2] * s_up.1;
    let mut ur = kern[0] * p + kern[1] * sv;
    let mut uz = kern[2] * p + kern[3] * sv;
    let mut ut = kern[4] * sh;
    if let Some((sn, sg)) = s_dn {
        let p = CI * a * rd[0] * sn;
        let sv = 0.5 * CI * a * rd[1] * sg;
        let sh = 0.5 * a * rd[2] * sg;
        ur += kern[5] * p + kern[6] * sv;
        uz += kern[7] * p + kern[8] * sv;
        ut += kern[9] * sh;
    }
    let k = (kx * kx + ky * ky).sqrt();
    let (cx, cy) = (kx / k, ky / k);
    [ur * cx + ut * cy, ur * cy - ut * cx, -uz]
}

/// Index of the layer containing depth z (a point exactly on an interface
/// belongs to the layer below).
fn layer_of(z_bot: &[f64], z: f64) -> usize {
    z_bot
        .iter()
        .position(|&zb| z < zb)
        .unwrap_or(z_bot.len() - 1)
}

/// Layers plus the depth of the top and bottom of each one.
type LayerStack = (Vec<Layer>, Vec<f64>, Vec<f64>);

fn build_layers(medium: &[(f64, f64, f64, f64)]) -> Result<LayerStack, String> {
    if medium.is_empty() {
        return Err("medium must contain at least one (half-space) entry".into());
    }
    let n = medium.len();
    let mut layers = Vec::with_capacity(n);
    for (i, &(rho, a, b, h)) in medium.iter().enumerate() {
        if !(rho > 0.0 && b > 0.0 && a > b) || !(rho.is_finite() && a.is_finite()) {
            return Err(format!(
                "medium[{i}] = {:?}: need rho > 0 and alpha > beta > 0",
                (rho, a, b, h)
            ));
        }
        if i + 1 < n && !(h > 0.0 && h.is_finite()) {
            return Err(format!(
                "medium[{i}]: layer thickness must be > 0 (got {h})"
            ));
        }
        layers.push(Layer {
            rho,
            alpha: a,
            beta: b,
            h,
        });
    }
    let mut z_top = vec![0.0; n];
    let mut z_bot = vec![f64::INFINITY; n];
    for i in 0..n - 1 {
        z_bot[i] = z_top[i] + layers[i].h;
        z_top[i + 1] = z_bot[i];
    }
    Ok((layers, z_top, z_bot))
}

/// Displacement spectrum of a point source (unit slip x unit area, unit slip
/// spectrum) at (0, 0, z0) for one wavenumber (kx, ky) and complex angular
/// frequency w, with Lx = Ly = 1.  Used to test the kernels against an
/// independent solution.
pub fn point_source_spectrum(
    angles: (f64, f64, f64),
    medium: &[(f64, f64, f64, f64)],
    z0: f64,
    w: C64,
    kx: f64,
    ky: f64,
) -> Result<[C64; 3], String> {
    let (layers, z_top, z_bot) = build_layers(medium)?;
    let s = layer_of(&z_bot, z0);
    let k2 = kx * kx + ky * ky;
    let kern = source_kernels(&layers, w, k2, &[s])[0];
    let vals = [
        kern.up.0[0][0],
        kern.up.0[0][1],
        kern.up.0[1][0],
        kern.up.0[1][1],
        kern.sh_up,
        kern.dn.0[0][0],
        kern.dn.0[0][1],
        kern.dn.0[1][0],
        kern.dn.0[1][1],
        kern.sh_dn,
    ];
    let l = &layers[s];
    let w2 = w * w;
    let nu = vsqrt(w2 / (l.alpha * l.alpha) - k2);
    let gm = vsqrt(w2 / (l.beta * l.beta) - k2);
    let mt = moment_tensor(angles.0, angles.1, angles.2);
    let rad = radiation(&mt, kx, ky, nu, gm);
    let a = l.beta * l.beta / w2;
    let dz = z0 - z_top[s];
    let s_up = ((-CI * nu * dz).exp(), (-CI * gm * dz).exp());
    let s_dn = if s + 1 < layers.len() {
        let db = z_bot[s] - z0;
        Some(((-CI * nu * db).exp(), (-CI * gm * db).exp()))
    } else {
        None
    };
    Ok(surface_displacement(&vals, &rad, a, kx, ky, s_up, s_dn))
}

impl FaultModel {
    pub fn new(
        angles: (f64, f64, f64),
        loc: (f64, f64, f64),
        fpars: (f64, f64),
        medium: &[(f64, f64, f64, f64)],
        conf: (i64, i64, f64, f64, f64),
        kmin: f64,
        vmin: Option<f64>,
    ) -> Result<Self, String> {
        let (df, fmax) = fpars;
        if !(df > 0.0) || !(fmax >= 0.0) || !df.is_finite() || !fmax.is_finite() {
            return Err(format!(
                "fpars must be (df > 0, fmax >= 0), got {:?}",
                fpars
            ));
        }
        let (layers, z_top, z_bot) = build_layers(medium)?;
        let n = layers.len();
        let (mnx, mny, lx, ly, decay) = conf;
        if mnx < 0 || mny < 0 || !(lx > 0.0) || !(ly > 0.0) || !(decay >= 0.0) {
            return Err(format!(
                "conf must be (max_nx >= 0, max_ny >= 0, Lx > 0, Ly > 0, decay >= 0), got {:?}",
                conf
            ));
        }
        let (dip, strike, rake) = angles;
        let nf = (fmax / df + 1e-9).floor() as usize + 1;
        let w_i = PI * df * decay; // imaginary part of the angular frequency
                                   // Largest wavenumber: kmax = max(kmin, 4 w / vmin).  With vmin = the
                                   // slowest P velocity of the model this covers the S wavenumber of the
                                   // slowest layer about twice over, wherever the sources are.  (GRMOT
                                   // 1.x used the half-space P velocity, i.e. vmin = alpha_halfspace,
                                   // which is adequate only for sources in the half-space.)
        let vmin =
            vmin.unwrap_or_else(|| layers.iter().map(|l| l.alpha).fold(f64::INFINITY, f64::min));
        if !(vmin > 0.0) || !(kmin >= 0.0) || !vmin.is_finite() || !kmin.is_finite() {
            return Err(format!(
                "need vmin > 0 and kmin >= 0 (got vmin={vmin}, kmin={kmin})"
            ));
        }
        let freqs = (0..nf)
            .map(|i| {
                let f = i as f64 * df;
                let w = C64::new(2.0 * PI * f, -w_i);
                let kmax = f64::max(kmin, 4.0 * w.re / vmin);
                let nx = ((lx * kmax / (2.0 * PI)) as usize).min(mnx as usize);
                let ny = ((ly * kmax / (2.0 * PI)) as usize).min(mny as usize);
                FreqInfo { f, w, nx, ny }
            })
            .collect();
        Ok(FaultModel {
            dip,
            strike,
            rake,
            loc,
            df,
            fmax,
            layers,
            max_nx: mnx as usize,
            max_ny: mny as usize,
            lx,
            ly,
            decay,
            z_top,
            z_bot,
            mt: moment_tensor(dip, strike, rake),
            frame: fault_frame(dip, strike),
            freqs,
            cache: Mutex::new(vec![None; n]),
        })
    }

    /// Depth of the top of the half-space.
    pub fn z_hs(&self) -> f64 {
        self.z_top[self.layers.len() - 1]
    }

    /// Bytes used by the cached kernels.
    pub fn cache_bytes(&self) -> usize {
        let c = self.cache.lock().unwrap();
        c.iter()
            .flatten()
            .map(|lk| {
                lk.data
                    .iter()
                    .map(|v| v.len() * std::mem::size_of::<C64>())
                    .sum::<usize>()
            })
            .sum()
    }

    /// Layers whose kernels are currently cached.
    pub fn cached_layers(&self) -> Vec<usize> {
        let c = self.cache.lock().unwrap();
        (0..c.len()).filter(|&i| c[i].is_some()).collect()
    }

    /// Kernels of the requested layers, computing the missing ones (all
    /// missing layers in one pass: the recursions are shared).
    fn kernels(&self, needed: &[usize]) -> Vec<Arc<LayerKernels>> {
        let mut cache = self.cache.lock().unwrap();
        let missing: Vec<usize> = needed
            .iter()
            .copied()
            .filter(|&s| cache[s].is_none())
            .collect();
        if !missing.is_empty() {
            let n = self.layers.len();
            let strides: Vec<usize> = missing
                .iter()
                .map(|&s| if s + 1 == n { 5 } else { 10 })
                .collect();
            let dkx = 2.0 * PI / self.lx;
            let dky = 2.0 * PI / self.ly;
            // per frequency: one vector per missing layer
            let per_freq: Vec<Vec<Vec<C64>>> = self
                .freqs
                .par_iter()
                .map(|fi| {
                    let npts = (fi.nx + 1) * (fi.ny + 1);
                    let mut out: Vec<Vec<C64>> = strides
                        .iter()
                        .map(|&st| Vec::with_capacity(npts * st))
                        .collect();
                    for a in 0..=fi.nx {
                        let kx = kquad(a, dkx);
                        for b in 0..=fi.ny {
                            let ky = kquad(b, dky);
                            let kk =
                                source_kernels(&self.layers, fi.w, kx * kx + ky * ky, &missing);
                            for (j, kn) in kk.iter().enumerate() {
                                let v = &mut out[j];
                                v.extend_from_slice(&[
                                    kn.up.0[0][0],
                                    kn.up.0[0][1],
                                    kn.up.0[1][0],
                                    kn.up.0[1][1],
                                    kn.sh_up,
                                ]);
                                if strides[j] == 10 {
                                    v.extend_from_slice(&[
                                        kn.dn.0[0][0],
                                        kn.dn.0[0][1],
                                        kn.dn.0[1][0],
                                        kn.dn.0[1][1],
                                        kn.sh_dn,
                                    ]);
                                }
                            }
                        }
                    }
                    out
                })
                .collect();
            let mut by_layer: Vec<Vec<Vec<C64>>> = missing
                .iter()
                .map(|_| Vec::with_capacity(self.freqs.len()))
                .collect();
            for fv in per_freq {
                for (j, v) in fv.into_iter().enumerate() {
                    by_layer[j].push(v);
                }
            }
            for ((&s, st), data) in missing.iter().zip(strides).zip(by_layer) {
                cache[s] = Some(Arc::new(LayerKernels { stride: st, data }));
            }
        }
        needed.iter().map(|&s| cache[s].clone().unwrap()).collect()
    }

    /// Compute (and cache) the kernels of the given layers in advance.
    pub fn precompute(&self, layers: &[usize]) -> Result<(), String> {
        if let Some(&s) = layers.iter().find(|&&s| s >= self.layers.len()) {
            return Err(format!("layer index {s} out of range"));
        }
        self.kernels(layers);
        Ok(())
    }

    /// Split a sub-fault at the layer interfaces.
    fn pieces_of(&self, idx: usize, s: &SubFault) -> Vec<Piece> {
        let t = &self.frame;
        let e = s.eta - 0.5 * s.width;
        let c = (
            self.loc.0 + s.xi * t[0][0] + e * t[0][1],
            self.loc.1 + s.xi * t[1][0] + e * t[1][1],
            self.loc.2 + s.xi * t[2][0] + e * t[2][1],
        );
        let at = |u: f64| (c.0 + u * t[0][0], c.1 + u * t[1][0], c.2 + u * t[2][0]);
        let t20 = t[2][0];
        let mut cuts = vec![0.0, s.length];
        if t20.abs() > 1e-12 {
            for &zi in &self.z_top[1..] {
                let u = (zi - c.2) / t20;
                if u > 1e-9 && u < s.length - 1e-9 {
                    cuts.push(u);
                }
            }
        }
        cuts.sort_by(|a, b| a.partial_cmp(b).unwrap());
        cuts.windows(2)
            .filter(|w| w[1] - w[0] > 1e-12)
            .map(|w| {
                let zmid = at(0.5 * (w[0] + w[1])).2;
                Piece {
                    src: idx,
                    layer: layer_of(&self.z_bot, zmid),
                    l: w[1] - w[0],
                    xi_off: w[0],
                    c0: at(w[0]),
                    c1: at(w[1]),
                }
            })
            .collect()
    }

    /// Check the sub-faults (raises on invalid input).
    pub fn check_sources(&self, srcs: &[SubFault]) -> Result<(), String> {
        for (i, s) in srcs.iter().enumerate() {
            if !(s.length > 0.0 && s.width > 0.0) || !s.length.is_finite() || !s.width.is_finite() {
                return Err(format!(
                    "source {i}: length and width must be finite and > 0"
                ));
            }
            if !(s.vr >= 0.0) || !s.vr.is_finite() {
                return Err(format!(
                    "source {i}: rupture velocity must be finite and >= 0 (got {})",
                    s.vr
                ));
            }
            if s.stf.is_empty() {
                return Err(format!("source {i}: empty slip history"));
            }
            for p in s.stf.windows(2) {
                if p[1].0 < p[0].0 {
                    return Err(format!(
                        "source {i}: slip-history times must be non-decreasing"
                    ));
                }
            }
            if s.stf.iter().any(|p| !p.0.is_finite() || !p.1.is_finite())
                || !s.theta.is_finite()
                || !s.xi.is_finite()
                || !s.eta.is_finite()
            {
                return Err(format!("source {i}: non-finite value"));
            }
            for p in self.pieces_of(i, s) {
                let zmin = p.c0.2.min(p.c1.2);
                if zmin < -1e-9 {
                    return Err(format!(
                        "source {i} reaches above the free surface (depth {zmin:.4} km)"
                    ));
                }
            }
        }
        Ok(())
    }

    /// (source index, layer, down-dip length) of every piece.
    pub fn split_info(&self, srcs: &[SubFault]) -> Vec<(usize, usize, f64)> {
        srcs.iter()
            .enumerate()
            .flat_map(|(i, s)| self.pieces_of(i, s))
            .map(|p| (p.src, p.layer, p.l))
            .collect()
    }

    /// Seismic moment (N m) of a list of sub-faults: final slip x area x the
    /// shear modulus of the layer each part lies in.
    pub fn seismic_moment(&self, srcs: &[SubFault]) -> f64 {
        srcs.iter()
            .enumerate()
            .flat_map(|(i, s)| self.pieces_of(i, s))
            .map(|p| {
                let s = &srcs[p.src];
                let mu = self.layers[p.layer].mu() * 1e9; // GPa -> Pa
                mu * (p.l * 1e3) * (s.width * 1e3) * s.stf.last().map(|x| x.1).unwrap_or(0.0)
            })
            .sum()
    }

    /// Displacement spectra (x, y, z-up) at every receiver for one frequency.
    fn spectra_at(
        &self,
        fi_idx: usize,
        srcs: &[SubFault],
        groups: &[(usize, Vec<Piece>)],
        kerns: &[Arc<LayerKernels>],
        recs: &[(f64, f64)],
    ) -> Vec<[C64; 3]> {
        let fi = &self.freqs[fi_idx];
        let w = fi.w;
        let w2 = w * w;
        let (nx, ny) = (fi.nx, fi.ny);
        let (nkx, nky) = (2 * nx + 1, 2 * ny + 1);
        let (qy, nk) = (ny + 1, nkx * nky);
        let dkx = 2.0 * PI / self.lx;
        let dky = 2.0 * PI / self.ly;
        let kx: Vec<f64> = (0..nkx).map(|i| kval(i, dkx)).collect();
        let ky: Vec<f64> = (0..nky).map(|j| kval(j, dky)).collect();
        let qi: Vec<usize> = (0..nkx).map(|i| (i + 1) / 2).collect();
        let qj: Vec<usize> = (0..nky).map(|j| (j + 1) / 2).collect();
        let t = &self.frame;
        let n_layers = self.layers.len();

        // per-source factors: slip spectrum and the shift of the time origin
        // to the corner where the rupture enters the sub-fault
        let src_coef: Vec<(C64, C64, f64, f64)> = srcs
            .iter()
            .map(|s| {
                let kc = if s.vr > 0.0 { w / s.vr } else { C0 };
                let (sth, cth) = s.theta.sin_cos();
                let mut ic = C1;
                if cth < 0.0 {
                    ic *= (CI * kc * s.length * cth).exp();
                }
                if sth < 0.0 {
                    ic *= (CI * kc * s.width * sth).exp();
                }
                (slip_spectrum(&s.stf, w) * ic, kc, cth, sth)
            })
            .collect();

        let mut ux = vec![C0; nk];
        let mut uy = vec![C0; nk];
        let mut uz = vec![C0; nk];
        let mut s_nu = vec![C0; nk];
        let mut s_gm = vec![C0; nk];
        let mut d_nu = vec![C0; nk];
        let mut d_gm = vec![C0; nk];
        let mut hx0 = vec![C0; nkx];
        let mut hx1 = vec![C0; nkx];
        let mut gx = vec![C0; nkx];
        let mut hy0 = vec![C0; nky];
        let mut hy1 = vec![C0; nky];
        let mut gy = vec![C0; nky];
        let mut bx = vec![0.0; nkx];
        let mut wx = vec![0.0; nkx];

        for ((layer, pieces), kern) in groups.iter().zip(kerns) {
            let s_idx = *layer;
            let med = &self.layers[s_idx];
            let has_dn = s_idx + 1 < n_layers;
            let (zt, zb) = (self.z_top[s_idx], self.z_bot[s_idx]);
            let (ia2, ib2) = (1.0 / (med.alpha * med.alpha), 1.0 / (med.beta * med.beta));
            let mut nuq = Vec::with_capacity((nx + 1) * qy);
            let mut gmq = Vec::with_capacity((nx + 1) * qy);
            for a in 0..=nx {
                let kxa = kquad(a, dkx);
                for b in 0..=ny {
                    let kyb = kquad(b, dky);
                    let k2 = kxa * kxa + kyb * kyb;
                    nuq.push(vsqrt(w2 * ia2 - k2));
                    gmq.push(vsqrt(w2 * ib2 - k2));
                }
            }
            s_nu.iter_mut().for_each(|v| *v = C0);
            s_gm.iter_mut().for_each(|v| *v = C0);
            if has_dn {
                d_nu.iter_mut().for_each(|v| *v = C0);
                d_gm.iter_mut().for_each(|v| *v = C0);
            }
            let mut cache = DepthCache::new(6);

            // ---------------- source spectra of this layer ----------------
            for p in pieces {
                let s = &srcs[p.src];
                let (coef_s, kc, cth, sth) = src_coef[p.src];
                if coef_s == C0 {
                    continue;
                }
                // a piece starting xi_off inside its sub-fault ruptures later
                let coef = coef_s * (-CI * kc * p.xi_off * cth).exp();
                let (l, wd) = (p.l, s.width);
                let (x0, y0, z0) = p.c0;
                let (x1, y1, z1) = p.c1;
                for i in 0..nkx {
                    hx0[i] = C64::new(0.0, kx[i] * x0).exp();
                    hx1[i] = C64::new(0.0, kx[i] * x1).exp();
                    gx[i] = C64::new(0.0, kx[i] * wd * t[0][1]).exp();
                    bx[i] = kx[i] * t[0][0];
                    wx[i] = kx[i] * t[0][1];
                }
                for j in 0..nky {
                    hy0[j] = C64::new(0.0, ky[j] * y0).exp();
                    hy1[j] = C64::new(0.0, ky[j] * y1).exp();
                    gy[j] = C64::new(0.0, ky[j] * wd * t[1][1]).exp();
                }
                let al_c = -kc * cth;
                let aw_c = -kc * sth;
                let phase_l = (-CI * kc * l * cth).exp();
                let phase_w = (-CI * kc * wd * sth).exp();
                let c0 = cache.get(z0, zt, zb, has_dn, &nuq, &gmq);
                let c1 = cache.get(z1, zt, zb, has_dn, &nuq, &gmq);
                let (u0n, u0g) = (&cache.up[c0].0, &cache.up[c0].1);
                let (u1n, u1g) = (&cache.up[c1].0, &cache.up[c1].1);
                let (e0n, e0g) = (&cache.dn[c0].0, &cache.dn[c0].1);
                let (e1n, e1g) = (&cache.dn[c1].0, &cache.dn[c1].1);
                let t20 = t[2][0];

                // integral of exp(i a xi) over [0, l], given the phase factors
                // at both ends (falls back to a series when a*l is small)
                let seg = |top: C64, bot: C64, al: C64| -> C64 {
                    let cl = CI * l * al;
                    if cl.norm_sqr() < 1e-6 {
                        top * l * expm1_over_z(cl)
                    } else {
                        (bot - top) / (CI * al)
                    }
                };

                for i in 0..nkx {
                    let row = i * nky;
                    let qrow = qi[i] * qy;
                    for j in 0..nky {
                        let q = qrow + qj[j];
                        let kyj = ky[j];
                        // integral along the width (col1 is horizontal)
                        let aw = aw_c + (wx[i] + kyj * t[1][1]);
                        let cw = CI * wd * aw;
                        let iw = if cw.norm_sqr() < 1e-6 {
                            wd * expm1_over_z(cw)
                        } else {
                            (phase_w * gx[i] * gy[j] - C1) / (CI * aw)
                        };
                        let ci = coef * iw;
                        let top = hx0[i] * hy0[j];
                        let bot = hx1[i] * hy1[j] * phase_l;
                        let base = al_c + (bx[i] + kyj * t[1][0]);
                        let (nu, gm) = (nuq[q], gmq[q]);
                        // up-going: depth phase exp(-i nu (z - z_top))
                        s_nu[row + j] += ci * seg(top * u0n[q], bot * u1n[q], base - nu * t20);
                        s_gm[row + j] += ci * seg(top * u0g[q], bot * u1g[q], base - gm * t20);
                        if has_dn {
                            // down-going: depth phase exp(-i nu (z_bot - z))
                            d_nu[row + j] += ci * seg(top * e0n[q], bot * e1n[q], base + nu * t20);
                            d_gm[row + j] += ci * seg(top * e0g[q], bot * e1g[q], base + gm * t20);
                        }
                    }
                }
            }

            // ---------------- kernels -> displacement spectra ----------------
            let a_const = (med.beta * med.beta) / (w2 * self.lx * self.ly);
            let kd = &kern.data[fi_idx];
            let st = kern.stride;
            for i in 0..nkx {
                let kxi = kx[i];
                for j in 0..nky {
                    let idx = i * nky + j;
                    let s_up = (s_nu[idx], s_gm[idx]);
                    let s_dn = if has_dn {
                        Some((d_nu[idx], d_gm[idx]))
                    } else {
                        None
                    };
                    if s_up == (C0, C0) && s_dn.is_none_or(|d| d == (C0, C0)) {
                        continue;
                    }
                    let q = qi[i] * qy + qj[j];
                    let rad = radiation(&self.mt, kxi, ky[j], nuq[q], gmq[q]);
                    let u = surface_displacement(
                        &kd[q * st..(q + 1) * st],
                        &rad,
                        a_const,
                        kxi,
                        ky[j],
                        s_up,
                        s_dn,
                    );
                    ux[idx] += u[0];
                    uy[idx] += u[1];
                    uz[idx] += u[2];
                }
            }
        }
        drop((s_nu, s_gm, d_nu, d_gm));

        // ---------------- receivers ----------------
        let mut ey = vec![C0; nky];
        recs.iter()
            .map(|&(xr, yr)| {
                for j in 0..nky {
                    ey[j] = C64::new(0.0, -ky[j] * yr).exp();
                }
                let mut acc = [C0; 3];
                for i in 0..nkx {
                    let ex = C64::new(0.0, -kx[i] * xr).exp();
                    let row = i * nky;
                    let (mut sx, mut sy, mut sz) = (C0, C0, C0);
                    for j in 0..nky {
                        let e = ey[j];
                        sx += ux[row + j] * e;
                        sy += uy[row + j] * e;
                        sz += uz[row + j] * e;
                    }
                    acc[0] += ex * sx;
                    acc[1] += ex * sy;
                    acc[2] += ex * sz;
                }
                acc
            })
            .collect()
    }

    /// Synthetic seismograms.
    ///
    /// Returns a receiver-major array of shape `(n_receivers, 9, n_samples)`;
    /// the 9 traces are displacement (x, y, z), velocity (x, y, z),
    /// acceleration (x, y, z), with z positive **up**.
    ///
    /// `taper` in [0, 1]: fraction of the band [0, fmax] over which the
    /// spectra are rolled off to zero with a cosine (0 = no taper).  A taper
    /// suppresses the Gibbs ringing caused by cutting the spectrum at fmax,
    /// which the removal of the damping amplifies towards the end of the
    /// traces.
    ///

    pub fn simulate(
        &self,
        srcs: &[SubFault],
        recs: &[(f64, f64)],
        n_samples: usize,
        taper: f64,
    ) -> Result<Vec<f64>, String> {
        self.check_output(n_samples, taper)?;
        let spectra = self.spectra(srcs, recs)?;
        self.synthesize(&spectra, recs.len(), n_samples, taper)
    }

    fn check_output(&self, n_samples: usize, taper: f64) -> Result<(), String> {
        if !(0.0..=1.0).contains(&taper) {
            return Err(format!("taper must be in [0, 1], got {taper}"));
        }
        let nf = self.n_freq();
        if n_samples < 2 || n_samples / 2 + 1 < nf {
            return Err(format!(
                "n_samples = {n_samples} is too small for {nf} frequencies: need n_samples >= {} \
                 (i.e. a sampling rate of at least 2 * fmax)",
                2 * (nf - 1)
            ));
        }
        Ok(())
    }

    /// Number of frequencies of the full band [0, fmax] (independent of
    /// [`FaultModel::keep_frequencies`]).
    pub fn n_freq(&self) -> usize {
        (self.fmax / self.df + 1e-9).floor() as usize + 1
    }

    /// Keep only the frequencies with the given indices (k: f = k df) and
    /// drop the cached kernels.  Used to share one simulation among several
    /// workers (e.g. Web Workers in the browser): each computes
    /// [`FaultModel::spectra`] for its own frequencies with its own memory.
    pub fn keep_frequencies(&mut self, idx: &[usize]) -> Result<(), String> {
        let nf = self.n_freq();
        if let Some(&k) = idx.iter().find(|&&k| k >= nf) {
            return Err(format!("frequency index {k} out of range (0..{nf})"));
        }
        let mut all: Vec<Option<FreqInfo>> = std::mem::take(&mut self.freqs)
            .into_iter()
            .map(Some)
            .collect();
        let mut kept = Vec::with_capacity(idx.len());
        for &k in idx {
            // index k is at position k of the full list (it is never re-ordered)
            let fi = all
                .iter_mut()
                .find(|f| {
                    f.as_ref()
                        .is_some_and(|f| ((f.f / self.df).round() as usize) == k)
                })
                .and_then(|f| f.take())
                .ok_or_else(|| format!("frequency index {k} not available (repeated?)"))?;
            kept.push(fi);
        }
        self.freqs = kept;
        let n = self.layers.len();
        *self.cache.lock().unwrap() = vec![None; n];
        Ok(())
    }

    /// Displacement spectra (x, y, z-up) at every receiver for every
    /// frequency of the model: `[frequency][receiver][component]`, in the
    /// order of `self.freqs`.
    pub fn spectra(
        &self,
        srcs: &[SubFault],
        recs: &[(f64, f64)],
    ) -> Result<Vec<Vec<[C64; 3]>>, String> {
        self.check_sources(srcs)?;
        // split at interfaces, group by layer, sort by depth (cache friendly)
        let mut groups: Vec<(usize, Vec<Piece>)> = Vec::new();
        for (i, s) in srcs.iter().enumerate() {
            for p in self.pieces_of(i, s) {
                match groups.iter_mut().find(|g| g.0 == p.layer) {
                    Some(g) => g.1.push(p),
                    None => groups.push((p.layer, vec![p])),
                }
            }
        }
        groups.sort_by_key(|g| g.0);
        for g in groups.iter_mut() {
            g.1.sort_by(|a, b| a.c0.2.partial_cmp(&b.c0.2).unwrap());
        }
        let needed: Vec<usize> = groups.iter().map(|g| g.0).collect();
        let kerns = self.kernels(&needed);
        Ok((0..self.freqs.len())
            .into_par_iter()
            .map(|fi| self.spectra_at(fi, srcs, &groups, &kerns, recs))
            .collect())
    }

    /// Seismograms from the displacement spectra of the full band:
    /// `spectra[k][receiver][component]` for k = 0 .. n_freq() - 1 (the
    /// output of [`FaultModel::spectra`] of a model with all frequencies, or
    /// the pieces computed by several workers put back in order).  Output as
    /// in [`FaultModel::simulate`].
    pub fn synthesize(
        &self,
        spectra: &[Vec<[C64; 3]>],
        nrec: usize,
        n_samples: usize,
        taper: f64,
    ) -> Result<Vec<f64>, String> {
        self.check_output(n_samples, taper)?;
        let nf = self.n_freq();
        if spectra.len() != nf || spectra.iter().any(|s| s.len() != nrec) {
            return Err(format!(
                "synthesize needs spectra of shape ({nf}, {nrec}, 3)"
            ));
        }
        let n = n_samples;
        let mut out = vec![0.0f64; nrec * 9 * n];
        let fft = FftPlanner::<f64>::new().plan_fft_inverse(n);
        let df = self.df;
        let ampl = (PI * self.decay / n as f64).exp(); // exp(w_I * dt)
        let w_i = PI * df * self.decay;
        let fs: Vec<f64> = (0..nf).map(|k| k as f64 * df).collect();
        let ws: Vec<C64> = fs.iter().map(|&f| C64::new(2.0 * PI * f, -w_i)).collect();
        let f1 = (1.0 - taper) * self.fmax;
        let weight: Vec<f64> = fs
            .iter()
            .map(|&f| {
                if taper <= 0.0 || f <= f1 {
                    1.0
                } else {
                    0.5 * (1.0 + (PI * (f - f1) / (self.fmax - f1)).cos())
                }
            })
            .collect();
        out.par_chunks_mut(9 * n)
            .enumerate()
            .for_each(|(r, chunk)| {
                // 9 complex spectra: disp, vel = i w U, acc = -w^2 U
                let mut spec = vec![[C0; 9]; nf];
                for k in 0..nf {
                    let w = ws[k];
                    for c in 0..3 {
                        let u = spectra[k][r][c] * weight[k];
                        spec[k][c] = u;
                        spec[k][3 + c] = CI * w * u;
                        spec[k][6 + c] = -w * w * u;
                    }
                }
                let mut buf = vec![C0; n];
                let mut scratch = vec![C0; fft.get_inplace_scratch_len()];
                // two real signals per complex FFT
                for pair in 0..5 {
                    let a = 2 * pair;
                    let b = if a + 1 < 9 { Some(a + 1) } else { None };
                    buf.iter_mut().for_each(|v| *v = C0);
                    for k in 0..nf {
                        let mut xa = spec[k][a];
                        let mut xb = b.map(|b| spec[k][b]).unwrap_or(C0);
                        if k == 0 || 2 * k == n {
                            // these bins must be real for a real signal
                            xa = C64::new(xa.re, 0.0);
                            xb = C64::new(xb.re, 0.0);
                        }
                        buf[k] += xa + CI * xb;
                        if k != 0 && 2 * k != n {
                            buf[n - k] += xa.conj() + CI * xb.conj();
                        }
                    }
                    fft.process_with_scratch(&mut buf, &mut scratch);
                    for (sig, part) in [(Some(a), 0usize), (b, 1usize)] {
                        if let Some(c) = sig {
                            let dst = &mut chunk[c * n..(c + 1) * n];
                            let mut g = 1.0;
                            for i in 0..n {
                                let v = if part == 0 { buf[i].re } else { buf[i].im };
                                dst[i] = v * df * g;
                                g *= ampl;
                            }
                            // Displacement only (c < 3): remove the static offset that
                            // wraps around from the end of the window (the true
                            // displacement is zero at t = 0).  Velocity and acceleration
                            // are left as computed - they return to zero, so their
                            // wrap-around is negligible, and their value at t = 0 is the
                            // acausal precursor of the band limitation; subtracting it
                            // (as 0.9-2.0 did) biased the whole trace and broke
                            // v = d(u)/dt.
                            if c < 3 {
                                let off = dst[0];
                                dst.iter_mut().for_each(|v| *v -= off);
                            }
                        }
                    }
                }
            });
        Ok(out)
    }

    /// Sampling times of the output traces.
    pub fn times(&self, n_samples: usize) -> Vec<f64> {
        let dt = 1.0 / (self.df * n_samples as f64);
        (0..n_samples).map(|i| i as f64 * dt).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model() -> FaultModel {
        // 2 layers over a half-space; the fault crosses both interfaces
        let medium = [
            (2.4, 4.5, 2.6, 2.0),
            (2.7, 6.0, 3.46, 6.0),
            (3.0, 7.0, 4.0, 0.0),
        ];
        FaultModel::new(
            (0.9, 0.4, -1.3),
            (0.0, 0.0, 1.0),
            (0.05, 0.6),
            &medium,
            (40, 40, 120.0, 120.0, 1.0),
            6.0,
            None,
        )
        .unwrap()
    }

    fn sources() -> Vec<SubFault> {
        (0..3)
            .map(|i| SubFault {
                length: 3.0,
                width: 4.0,
                xi: 3.0 * i as f64,
                eta: 1.0 - i as f64,
                vr: 2.5,
                theta: 0.3 + i as f64,
                stf: vec![(0.2 * i as f64, 0.0), (1.0 + 0.2 * i as f64, 1.0)],
            })
            .collect()
    }

    /// The spectra computed by separate workers (each with some of the
    /// frequencies) and put back together give exactly `simulate`.
    #[test]
    fn split_frequencies_equal_simulate() {
        let srcs = sources();
        let recs = [(3.0, -2.0), (-10.0, 15.0)];
        let full = model();
        let n = 64;
        let reference = full.simulate(&srcs, &recs, n, 0.3).unwrap();
        let nf = full.n_freq();
        let mut merged: Vec<Option<Vec<[C64; 3]>>> = vec![None; nf];
        for w in 0..3 {
            let idx: Vec<usize> = (w..nf).step_by(3).rev().collect();
            let mut m = model();
            m.keep_frequencies(&idx).unwrap();
            for (k, s) in idx.iter().zip(m.spectra(&srcs, &recs).unwrap()) {
                merged[*k] = Some(s);
            }
        }
        let merged: Vec<Vec<[C64; 3]>> = merged.into_iter().map(|s| s.unwrap()).collect();
        let out = full.synthesize(&merged, recs.len(), n, 0.3).unwrap();
        assert_eq!(out, reference);
        assert!(reference.iter().any(|v| v.abs() > 1e-6));
        // bad input
        let mut m = model();
        assert!(m.keep_frequencies(&[nf]).is_err());
        assert!(m.keep_frequencies(&[1, 1]).is_err());
        assert!(full.synthesize(&merged[1..], recs.len(), n, 0.3).is_err());
    }
}
