use num_complex::Complex64 as C64;

pub const C0: C64 = C64::new(0.0, 0.0);
pub const C1: C64 = C64::new(1.0, 0.0);
pub const CI: C64 = C64::new(0.0, 1.0);

/// 2x2 complex matrix, row major: `m[row][col]`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct M2(pub [[C64; 2]; 2]);

impl M2 {
    #[inline]
    pub fn new(a: C64, b: C64, c: C64, d: C64) -> Self {
        M2([[a, b], [c, d]])
    }

    #[inline]
    pub fn identity() -> Self {
        M2::new(C1, C0, C0, C1)
    }

    #[inline]
    pub fn add(&self, o: &M2) -> M2 {
        let a = &self.0;
        let b = &o.0;
        M2::new(
            a[0][0] + b[0][0],
            a[0][1] + b[0][1],
            a[1][0] + b[1][0],
            a[1][1] + b[1][1],
        )
    }

    #[inline]
    pub fn sub(&self, o: &M2) -> M2 {
        let a = &self.0;
        let b = &o.0;
        M2::new(
            a[0][0] - b[0][0],
            a[0][1] - b[0][1],
            a[1][0] - b[1][0],
            a[1][1] - b[1][1],
        )
    }

    #[inline]
    pub fn mul(&self, o: &M2) -> M2 {
        let a = &self.0;
        let b = &o.0;
        M2::new(
            a[0][0] * b[0][0] + a[0][1] * b[1][0],
            a[0][0] * b[0][1] + a[0][1] * b[1][1],
            a[1][0] * b[0][0] + a[1][1] * b[1][0],
            a[1][0] * b[0][1] + a[1][1] * b[1][1],
        )
    }

    /// `self * diag(d0, d1)` (scales the columns).
    #[inline]
    pub fn mul_diag(&self, d0: C64, d1: C64) -> M2 {
        let a = &self.0;
        M2::new(a[0][0] * d0, a[0][1] * d1, a[1][0] * d0, a[1][1] * d1)
    }

    /// `diag(d0, d1) * self` (scales the rows).
    #[inline]
    pub fn diag_mul(d0: C64, d1: C64, m: &M2) -> M2 {
        let a = &m.0;
        M2::new(a[0][0] * d0, a[0][1] * d0, a[1][0] * d1, a[1][1] * d1)
    }

    #[inline]
    pub fn inv(&self) -> M2 {
        let a = &self.0;
        let det = a[0][0] * a[1][1] - a[0][1] * a[1][0];
        let r = C1 / det;
        M2::new(a[1][1] * r, -a[0][1] * r, -a[1][0] * r, a[0][0] * r)
    }
}

/// Solve `A X = B` for X, where A, B, X are 4x4 complex matrices,
/// using Gaussian elimination with partial pivoting.  `a` and `b` are
/// overwritten; the solution is returned.
pub fn solve4(mut a: [[C64; 4]; 4], mut b: [[C64; 4]; 4]) -> [[C64; 4]; 4] {
    for col in 0..4 {
        // pivot
        let mut piv = col;
        let mut best = a[col][col].norm_sqr();
        for r in (col + 1)..4 {
            let v = a[r][col].norm_sqr();
            if v > best {
                best = v;
                piv = r;
            }
        }
        if piv != col {
            a.swap(piv, col);
            b.swap(piv, col);
        }
        let inv_p = C1 / a[col][col];
        for r in (col + 1)..4 {
            let f = a[r][col] * inv_p;
            if f == C0 {
                continue;
            }
            for c in col..4 {
                let t = a[col][c];
                a[r][c] -= f * t;
            }
            for c in 0..4 {
                let t = b[col][c];
                b[r][c] -= f * t;
            }
        }
    }
    // back substitution
    let mut x = [[C0; 4]; 4];
    for rhs in 0..4 {
        for r in (0..4).rev() {
            let mut s = b[r][rhs];
            for c in (r + 1)..4 {
                s -= a[r][c] * x[c][rhs];
            }
            x[r][rhs] = s / a[r][r];
        }
    }
    x
}

/// Numerically safe `(exp(z) - 1) / z` for complex z (=1 at z=0).
/// The direct formula suffers catastrophic cancellation when |z| is small
/// (and returns NaN at z = 0); a Taylor series is used there instead.
#[inline]
pub fn expm1_over_z(z: C64) -> C64 {
    if z.norm_sqr() < 1e-6 {
        C1 + z * (0.5 + z * (1.0 / 6.0 + z * (1.0 / 24.0)))
    } else {
        (z.exp() - C1) / z
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn solve4_identity() {
        let mut a = [[C0; 4]; 4];
        let mut b = [[C0; 4]; 4];
        for i in 0..4 {
            for j in 0..4 {
                a[i][j] = C64::new(
                    (i * 4 + j) as f64 + if i == j { 10.0 } else { 0.0 },
                    (i as f64) - (j as f64),
                );
                b[i][j] = C64::new((i + 2 * j) as f64, 1.0);
            }
        }
        let x = solve4(a, b);
        // check A X == B
        for i in 0..4 {
            for j in 0..4 {
                let mut s = C0;
                for k in 0..4 {
                    s += a[i][k] * x[k][j];
                }
                assert!((s - b[i][j]).norm() < 1e-10);
            }
        }
    }

    #[test]
    fn expm1_small() {
        let z = C64::new(1e-9, -2e-9);
        let v = expm1_over_z(z);
        assert!((v - (C1 + z * 0.5)).norm() < 1e-15);
        assert_eq!(expm1_over_z(C0), C1);
    }
}
