//! Plane-wave response of a stack of horizontal elastic layers over a
//! half-space (generalized reflection/transmission coefficients), for a
//! source located in **any** layer.
//!
//! # Conventions
//!
//! * `z` is positive **downwards**, the free surface is at `z = 0`.
//! * Time dependence `exp(+i w t)`; horizontal dependence of every wavenumber
//!   component `exp(-i (kx x + ky y))`.
//! * Vertical wavenumbers `nu = sqrt(w^2/alpha^2 - k^2)` (P) and
//!   `gm = sqrt(w^2/beta^2 - k^2)` (S) on the branch `Im <= 0`:
//!   `exp(-i nu z)` is down-going and decays with depth, `exp(+i nu z)` is
//!   up-going.
//! * Amplitudes are *local*: "up-going amplitude U at depth z" is the field
//!   `U exp(i nu (z' - z))`.  `E(h) = diag(exp(-i nu h), exp(-i gm h))` is
//!   the propagator over a thickness h; it has modulus <= 1.
//!
//! # What is computed
//!
//! For a source in layer `s` (top at `z_t`, bottom at `z_b`, thickness `h`)
//! that radiates up-going (P, SV) amplitudes `S_u` and down-going amplitudes
//! `S_d` (local at the source depth `z0`), the surface (radial, vertical)
//! displacement is
//!
//! ```text
//!   u = K_up [E(z0 - z_t) S_u]  +  K_dn [E(z_b - z0) S_d]
//!   K_up = Q_s M_s,   K_dn = Q_s M_s E(h) Rb_s,   M_s = (I - E(h) Rb_s E(h) Ra_s)^-1
//! ```
//!
//! * `Q_s`  maps an up-going amplitude at the top of layer s to the surface
//!   displacement (all reverberations above included),
//! * `Ra_s` is the reflectivity of everything above layer s seen at its top
//!   (up-going -> down-going), built from the free surface downwards,
//! * `Rb_s` is the reflectivity of everything below layer s seen at its bottom
//!   (down-going -> up-going), built from the half-space upwards,
//! * `M_s` sums the reverberations between the two stacks.
//!
//! The terms in brackets are the source phases, applied per sub-fault.  For
//! the half-space (`s = N-1`) `Rb = 0`, so `K_dn = 0` and `K_up = Q_{N-1}`
//! (the GRMOT 1.x case).  SH waves are handled identically with scalars.
//!
//! Downward pass (interface between layers m and m+1, coefficients
//! Td, Tu, Rd, Ru):
//! ```text
//!   ra  = E Ra_m E                              (bottom of layer m)
//!   G   = (I - Rd ra)^-1 Tu
//!   Ra_{m+1} = Td ra G + Ru,    Q_{m+1} = Q_m E G
//! ```
//! Upward pass:
//! ```text
//!   rl  = E_{m+1} Rb_{m+1} E_{m+1}   (top of layer m+1; 0 for the half-space)
//!   Rb_m = Rd + Tu rl (I - Ru rl)^-1 Td
//! ```
//! All exponentials have modulus <= 1: the recursion is stable for any
//! frequency, wavenumber and layer thickness.

use crate::linalg::{solve4, C0, C1, CI, M2};
use num_complex::Complex64 as C64;

/// One elastic medium. Units: rho [g/cm^3], alpha, beta [km/s], h [km].
#[derive(Clone, Copy, Debug)]
pub struct Layer {
    pub rho: f64,
    pub alpha: f64,
    pub beta: f64,
    /// Thickness. Ignored for the last medium (the half-space).
    pub h: f64,
}

impl Layer {
    /// Shear modulus rho * beta^2 (g/cm^3 * (km/s)^2 = GPa).
    #[inline]
    pub fn mu(&self) -> f64 {
        self.rho * self.beta * self.beta
    }
}

/// Square root on the branch with non-positive imaginary part.
#[inline]
pub fn vsqrt(z: C64) -> C64 {
    let s = z.sqrt();
    if s.im > 0.0 {
        s.conj()
    } else {
        s
    }
}

/// Quantities of one medium at a given (w, k).
#[derive(Clone, Copy, Debug)]
pub struct MediumWave {
    pub nu: C64,
    pub gm: C64,
    pub mu: f64,
    /// k_beta^2 - 2 k^2  =  w^2/beta^2 - 2 k^2
    pub x: C64,
}

impl MediumWave {
    #[inline]
    pub fn new(l: &Layer, w2: C64, k2: f64) -> Self {
        let kb2 = w2 / (l.beta * l.beta);
        MediumWave {
            nu: vsqrt(w2 / (l.alpha * l.alpha) - k2),
            gm: vsqrt(kb2 - k2),
            mu: l.mu(),
            x: kb2 - 2.0 * k2,
        }
    }

    /// Displacement-stress vectors of the down-going P and SV waves
    /// (columns), in the normalisation used throughout the code.
    #[inline]
    fn pattern_down(&self, k: f64) -> [[C64; 2]; 4] {
        let ik = CI * k;
        let mu = self.mu;
        [
            [ik, -CI * self.gm],
            [CI * self.nu, ik],
            [2.0 * k * self.nu * mu, -self.x * mu],
            [self.x * mu, 2.0 * k * self.gm * mu],
        ]
    }

    /// Same for the up-going waves, with the sign used in the interface
    /// system (minus the physical vector).
    #[inline]
    fn pattern_up(&self, k: f64) -> [[C64; 2]; 4] {
        let ik = CI * k;
        let mu = self.mu;
        [
            [-ik, -CI * self.gm],
            [CI * self.nu, -ik],
            [2.0 * k * self.nu * mu, self.x * mu],
            [-self.x * mu, 2.0 * k * self.gm * mu],
        ]
    }
}

/// P-SV reflection/transmission coefficients of a welded interface.
#[derive(Clone, Copy, Debug)]
pub struct Interface {
    /// down-going, transmitted from above to below
    pub td: M2,
    /// up-going, transmitted from below to above
    pub tu: M2,
    /// down-going wave reflected back up (seen from above)
    pub rd: M2,
    /// up-going wave reflected back down (seen from below)
    pub ru: M2,
}

/// Continuity of displacement and traction across the interface between
/// `up` (above) and `lo` (below) gives the 4x4 system
/// `[A_lo | B_up] [D_lo; U_up] = [A_up | B_lo] [D_up; U_lo]`.
pub fn psv_interface(up: &MediumWave, lo: &MediumWave, k: f64) -> Interface {
    let a_lo = lo.pattern_down(k);
    let b_up = up.pattern_up(k);
    let a_up = up.pattern_down(k);
    let b_lo = lo.pattern_up(k);
    let mut m = [[C0; 4]; 4];
    let mut r = [[C0; 4]; 4];
    for i in 0..4 {
        m[i] = [a_lo[i][0], a_lo[i][1], b_up[i][0], b_up[i][1]];
        r[i] = [a_up[i][0], a_up[i][1], b_lo[i][0], b_lo[i][1]];
    }
    let x = solve4(m, r);
    Interface {
        td: M2::new(x[0][0], x[0][1], x[1][0], x[1][1]),
        ru: M2::new(x[0][2], x[0][3], x[1][2], x[1][3]),
        rd: M2::new(x[2][0], x[2][1], x[3][0], x[3][1]),
        tu: M2::new(x[2][2], x[2][3], x[3][2], x[3][3]),
    }
}

/// SH coefficients (td, tu, rd, ru) of a welded interface.
#[inline]
fn sh_interface(up: &MediumWave, lo: &MediumWave) -> (C64, C64, C64, C64) {
    let a1 = up.mu * up.gm;
    let a2 = lo.mu * lo.gm;
    let s = a1 + a2;
    let rd = (a1 - a2) / s;
    (2.0 * a1 / s, 2.0 * a2 / s, rd, -rd)
}

/// Free-surface reflection matrix for an incident up-going (P, SV) pair.
#[inline]
pub fn free_surface(t: &MediumWave, k: f64) -> M2 {
    let k2 = k * k;
    let a = 4.0 * k2 * t.nu * t.gm;
    let x2 = t.x * t.x;
    let det = a + x2;
    let d = (a - x2) / det;
    M2::new(
        d,
        4.0 * k * t.gm * t.x / det,
        -4.0 * k * t.nu * t.x / det,
        d,
    )
}

/// Surface-response kernels for a source in one layer (see module docs).
#[derive(Clone, Copy, Debug)]
pub struct SourceKernel {
    /// (radial, vertical) <- (P, SV), applied to up-going amplitudes
    pub up: M2,
    /// (radial, vertical) <- (P, SV), applied to down-going amplitudes
    /// propagated to the bottom of the layer (zero in the half-space)
    pub dn: M2,
    /// transverse <- SH, up-going
    pub sh_up: C64,
    /// transverse <- SH, down-going (zero in the half-space)
    pub sh_dn: C64,
}

/// Kernels for every source layer listed in `layers_needed` (indices into
/// `layers`; the result has the same order).
pub fn source_kernels(
    layers: &[Layer],
    w: C64,
    k2: f64,
    layers_needed: &[usize],
) -> Vec<SourceKernel> {
    let n = layers.len();
    let k = k2.sqrt();
    let w2 = w * w;
    let mw: Vec<MediumWave> = layers.iter().map(|l| MediumWave::new(l, w2, k2)).collect();
    // propagators through each layer (unused for the half-space)
    let ep: Vec<(C64, C64)> = (0..n)
        .map(|m| {
            if m + 1 < n {
                let h = layers[m].h;
                ((-CI * mw[m].nu * h).exp(), (-CI * mw[m].gm * h).exp())
            } else {
                (C0, C0)
            }
        })
        .collect();
    let itf: Vec<Interface> = (0..n - 1)
        .map(|m| psv_interface(&mw[m], &mw[m + 1], k))
        .collect();
    let itf_sh: Vec<(C64, C64, C64, C64)> = (0..n - 1)
        .map(|m| sh_interface(&mw[m], &mw[m + 1]))
        .collect();
    let deepest = layers_needed.iter().copied().max().unwrap_or(0);

    // ---- downward pass: Q_s and Ra_s at the top of each layer ----
    let t = &mw[0];
    let ru0 = free_surface(t, k);
    let ik = CI * k;
    let dp = M2::new(-ik, -CI * t.gm, CI * t.nu, -ik);
    let dm = M2::new(-ik, CI * t.gm, -CI * t.nu, -ik);
    let mut q = vec![dp.add(&dm.mul(&ru0))];
    let mut ra = vec![ru0];
    let mut q_sh = vec![C64::new(2.0, 0.0)];
    let mut ra_sh = vec![C1];
    for m in 0..deepest {
        let (e_p, e_s) = ep[m];
        let it = &itf[m];
        let rb = M2::diag_mul(e_p, e_s, &ra[m].mul_diag(e_p, e_s));
        let g = M2::identity().sub(&it.rd.mul(&rb)).inv().mul(&it.tu);
        q.push(q[m].mul_diag(e_p, e_s).mul(&g));
        ra.push(it.td.mul(&rb).mul(&g).add(&it.ru));
        let (td, tu, rd, ru) = itf_sh[m];
        let rb_sh = e_s * e_s * ra_sh[m];
        let g_sh = tu / (C1 - rd * rb_sh);
        q_sh.push(q_sh[m] * e_s * g_sh);
        ra_sh.push(td * rb_sh * g_sh + ru);
    }

    // ---- upward pass: Rb_s at the bottom of each layer ----
    let shallowest = layers_needed.iter().copied().min().unwrap_or(n - 1);
    let mut rb = vec![M2::new(C0, C0, C0, C0); n];
    let mut rb_sh = vec![C0; n];
    if shallowest + 1 < n {
        for m in (shallowest..n - 1).rev() {
            let it = &itf[m];
            let (td, tu, rd, ru) = itf_sh[m];
            if m + 1 == n - 1 {
                // below is the half-space: nothing comes back
                rb[m] = it.rd;
                rb_sh[m] = rd;
            } else {
                let (e_p, e_s) = ep[m + 1];
                let rl = M2::diag_mul(e_p, e_s, &rb[m + 1].mul_diag(e_p, e_s));
                let inner = M2::identity().sub(&it.ru.mul(&rl)).inv();
                rb[m] = it.rd.add(&it.tu.mul(&rl).mul(&inner).mul(&it.td));
                let rl_sh = e_s * e_s * rb_sh[m + 1];
                rb_sh[m] = rd + tu * rl_sh * td / (C1 - ru * rl_sh);
            }
        }
    }

    layers_needed
        .iter()
        .map(|&s| {
            if s + 1 == n {
                SourceKernel {
                    up: q[s],
                    dn: M2::new(C0, C0, C0, C0),
                    sh_up: q_sh[s],
                    sh_dn: C0,
                }
            } else {
                let (e_p, e_s) = ep[s];
                // E Rb E Ra
                let erbe = M2::diag_mul(e_p, e_s, &rb[s].mul_diag(e_p, e_s));
                let ms = M2::identity().sub(&erbe.mul(&ra[s])).inv();
                let up = q[s].mul(&ms);
                let dn = up.mul(&M2::diag_mul(e_p, e_s, &rb[s]));
                let m_sh = C1 / (C1 - e_s * e_s * rb_sh[s] * ra_sh[s]);
                let sh_up = q_sh[s] * m_sh;
                SourceKernel {
                    up,
                    dn,
                    sh_up,
                    sh_dn: sh_up * e_s * rb_sh[s],
                }
            }
        })
        .collect()
}

/// Surface response for a source in the half-space (GRMOT 1.x quantity):
/// `(Q, Q_sh)` map up-going amplitudes at the top of the half-space to the
/// surface (radial, vertical) and transverse displacement.
pub fn surface_response(layers: &[Layer], w: C64, k2: f64) -> (M2, C64) {
    let kk = source_kernels(layers, w, k2, &[layers.len() - 1]);
    (kk[0].up, kk[0].sh_up)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hs() -> Layer {
        Layer {
            rho: 2.8,
            alpha: 5.0,
            beta: 2.8,
            h: 0.0,
        }
    }

    #[test]
    fn identical_layers_are_transparent() {
        let w = C64::new(2.0 * std::f64::consts::PI * 1.3, -0.3);
        for &k2 in &[1e-12, 0.5, 4.0, 30.0, 400.0] {
            let (q0, s0) = surface_response(&[hs()], w, k2);
            let mut l = hs();
            l.h = 0.7;
            let (q1, s1) = surface_response(&[l, l, hs()], w, k2);
            let nu = vsqrt(w * w / 25.0 - k2);
            let gm = vsqrt(w * w / (2.8 * 2.8) - k2);
            let e = M2::new((-CI * nu * 1.4).exp(), C0, C0, (-CI * gm * 1.4).exp());
            let q0e = q0.mul(&e);
            for i in 0..2 {
                for j in 0..2 {
                    assert!((q0e.0[i][j] - q1.0[i][j]).norm() <= 1e-9 * (1.0 + q0e.0[i][j].norm()));
                }
            }
            assert!((s0 * e.0[1][1] - s1).norm() < 1e-9 * (1.0 + s1.norm()));
            // in a transparent stack nothing comes back from below
            let kk = source_kernels(&[l, l, hs()], w, k2, &[0, 1]);
            for kn in &kk {
                assert!(kn.dn.0.iter().flatten().all(|v| v.norm() < 1e-12));
                assert!(kn.sh_dn.norm() < 1e-12);
            }
        }
    }
}
