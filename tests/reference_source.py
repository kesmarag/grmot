"""Independent reference: surface displacement of a point moment-tensor
source located anywhere in a layered half-space, for one horizontal
wavenumber (kx, ky) and complex frequency w.

Formulation (shares nothing with the Rust code):

* Cartesian plane waves u = a exp(i (kx x + ky y + kz z)), time exp(+i w t),
  z down; down-going waves have kz = -nu (or -gm), up-going kz = +nu.
* Each layer (the source layer is split at the source depth) holds three
  down-going and three up-going waves (P and two S polarisations); the
  half-space only down-going ones.  A global linear system imposes zero
  traction at the free surface and continuity of displacement and traction
  at every interface.
* The source enters as the jump of the displacement-traction vector at the
  source depth, taken from the full-space solution:
      u_hat(K) = K (K.f) / (rho w^2 (K^2 - k_a^2))
               + [k_b^2 f - K (K.f)] / (rho w^2 (K^2 - k_b^2)),   f = -i M K
  whose kz integral gives, above / below the source, the plane waves
      -i/(2 nu) g_P(kz = +-nu) and -i/(2 gm) g_S(kz = +-gm).
"""
import numpy as np


def _vsqrt(z):
    s = np.sqrt(complex(z))
    return s.conjugate() if s.imag > 0 else s


def _traction(a, K, lam, mu):
    div = 1j * np.dot(K, a)
    t = mu * 1j * (K * a[2] + K[2] * a)
    t[2] += lam * div
    return t


def _waves(rho, al, be, w, kx, ky):
    """Field vectors (6) of the 3 down-going and 3 up-going waves."""
    mu = rho * be * be
    lam = rho * al * al - 2 * mu
    nu = _vsqrt(w * w / al**2 - kx * kx - ky * ky)
    gm = _vsqrt(w * w / be**2 - kx * kx - ky * ky)
    e1 = np.array([-ky, kx, 0.0], complex)
    cols, kzs = [], []
    for sgn in (-1, +1):  # down, up
        Kp = np.array([kx, ky, sgn * nu], complex)
        Ks = np.array([kx, ky, sgn * gm], complex)
        e2 = np.cross(Ks, e1)
        for a, K, kz in ((Kp, Kp, sgn * nu), (e1, Ks, sgn * gm), (e2, Ks, sgn * gm)):
            cols.append(np.concatenate([a, _traction(a, K, lam, mu)]))
            kzs.append(kz)
    return np.array(cols).T, np.array(kzs), lam, mu, nu, gm


def source_jump(M, rho, al, be, w, kx, ky):
    """Jump f(z0+) - f(z0-) of (u, t) for a point moment tensor M."""
    mu = rho * be * be
    lam = rho * al * al - 2 * mu
    nu = _vsqrt(w * w / al**2 - kx * kx - ky * ky)
    gm = _vsqrt(w * w / be**2 - kx * kx - ky * ky)
    kb2 = w * w / be**2

    def field(kz_p, kz_s):
        out = np.zeros(6, complex)
        K = np.array([kx, ky, kz_p], complex)
        f = -1j * M @ K
        g = K * np.dot(K, f) / (rho * w * w) * (-1j / (2 * nu))
        out += np.concatenate([g, _traction(g, K, lam, mu)])
        K = np.array([kx, ky, kz_s], complex)
        f = -1j * M @ K
        g = (kb2 * f - K * np.dot(K, f)) / (rho * w * w) * (-1j / (2 * gm))
        out += np.concatenate([g, _traction(g, K, lam, mu)])
        return out

    return field(-nu, -gm) - field(nu, gm)  # below (down-going) - above (up-going)


def surface_displacement(medium, z0, M, w, kx, ky):
    """(ux, uy, uz) at the free surface, z positive down."""
    n = len(medium)
    tops = np.concatenate([[0.0], np.cumsum([m[3] for m in medium[:-1]])])
    bots = np.concatenate([tops[1:], [np.inf]])
    s = int(np.searchsorted(bots, z0, side="right"))  # layer of the source
    # segments: (top, bottom, layer)
    segs = []
    for m in range(n):
        if m == s:
            segs.append((tops[m], z0, m))
            segs.append((z0, bots[m], m))
        else:
            segs.append((tops[m], bots[m], m))
    segs = [g for g in segs if g[1] - g[0] > 0 or np.isinf(g[1])]
    waves = [_waves(*medium[g[2]][:3], w, kx, ky) for g in segs]
    nseg = len(segs)
    sizes = [6] * (nseg - 1) + [3]
    offs = np.concatenate([[0], np.cumsum(sizes)])
    nunk = offs[-1]

    def fmat(j, z):
        V, kz, *_ = waves[j]
        top, bot, _ = segs[j]
        F = np.zeros((6, nunk), complex)
        for c in range(sizes[j]):
            ref = top if c < 3 else bot
            F[:, offs[j] + c] = V[:, c] * np.exp(1j * kz[c] * (z - ref))
        return F

    A = np.zeros((nunk, nunk), complex)
    rhs = np.zeros(nunk, complex)
    A[0:3] = fmat(0, 0.0)[3:6]
    row = 3
    rho, al, be = medium[s][:3]
    J = source_jump(M, rho, al, be, w, kx, ky)
    for j in range(nseg - 1):
        zb = segs[j][1]
        A[row:row + 6] = fmat(j + 1, zb) - fmat(j, zb)
        if abs(zb - z0) < 1e-12 and segs[j][2] == s and segs[j + 1][2] == s:
            rhs[row:row + 6] = J
        row += 6
    x = np.linalg.solve(A, rhs)
    return (fmat(0, 0.0) @ x)[0:3]


def moment_tensor(dip, strike, rake):
    sd, cd = np.sin(dip), np.cos(dip)
    s2d, c2d = np.sin(2 * dip), np.cos(2 * dip)
    ss, cs = np.sin(strike), np.cos(strike)
    s2s, c2s = np.sin(2 * strike), np.cos(2 * strike)
    sl, cl = np.sin(rake), np.cos(rake)
    mxx = -ss * ss * s2d * sl - s2s * sd * cl
    mxy = 0.5 * s2s * s2d * sl + c2s * sd * cl
    mxz = -ss * c2d * sl - cs * cd * cl
    myy = s2s * sd * cl - cs * cs * s2d * sl
    myz = cs * c2d * sl - ss * cd * cl
    mzz = s2d * sl
    return np.array([[mxx, mxy, mxz], [mxy, myy, myz], [mxz, myz, mzz]])
