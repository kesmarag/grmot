"""Independent reference for the layered-medium response.

Global-matrix method written directly in displacement-stress form (no
potentials-based R/T coefficients, nothing shared with the Rust code).
Horizontal dependence exp(-i k x), time exp(+i w t), z down.

P   : u = grad(phi),           phi = exp(-i k x - i s nu z)
SV  : u = curl(psi * y_hat),   psi = exp(-i k x - i s gm z)
SH  : u_y = exp(-i k x - i s gm z)
with s = +1 for down-going and s = -1 for up-going waves.

Down-going amplitudes are referenced at the top of each layer and up-going
ones at the bottom, so every exponential has modulus <= 1.
"""
import numpy as np


def _vsqrt(z):
    s = np.sqrt(complex(z))
    return s.conjugate() if s.imag > 0 else s


def _psv_vectors(rho, a, b, w, k):
    """[ux, uz, sxz, szz] for (P down, S down, P up, S up) at the reference depth."""
    mu = rho * b * b
    lam = rho * a * a - 2 * mu
    nu = _vsqrt(w * w / a**2 - k * k)
    gm = _vsqrt(w * w / b**2 - k * k)
    cols = []
    for s in (+1, -1):
        # P
        cols.append([-1j * k, -1j * s * nu, -2 * mu * k * s * nu, -lam * w * w / a**2 - 2 * mu * nu**2])
        # SV
        cols.append([1j * s * gm, -1j * k, mu * (gm**2 - k * k), -2 * mu * k * s * gm])
    V = np.array(cols).T  # 4 x 4: columns Pd, Sd, Pu, Su
    V = V[:, [0, 1, 2, 3]]
    return V, nu, gm


def psv_surface(medium, w, k):
    """2x2 matrix: surface (ux, uz) for unit incident up-going (P, SV)
    amplitude at the top of the half-space."""
    n = len(medium)
    z = np.concatenate([[0.0], np.cumsum([m[3] for m in medium[:-1]])])
    vecs = [_psv_vectors(m[0], m[1], m[2], w, k) for m in medium]
    nunk = 4 * (n - 1) + 2
    out = np.zeros((2, 2), complex)
    for inc in range(2):
        A = np.zeros((nunk, nunk), complex)
        rhs = np.zeros(nunk, complex)
        row = 0

        def field(m, depth):
            """Return (matrix of field vs unknowns, constant part) of layer m at depth."""
            V, nu, gm = vecs[m]
            M = np.zeros((4, nunk), complex)
            c = np.zeros(4, complex)
            top = z[m]
            if m < n - 1:
                bot = z[m + 1]
                ed = [np.exp(-1j * nu * (depth - top)), np.exp(-1j * gm * (depth - top))]
                eu = [np.exp(-1j * nu * (bot - depth)), np.exp(-1j * gm * (bot - depth))]
                base = 4 * m
                for j in range(2):
                    M[:, base + j] = V[:, j] * ed[j]
                    M[:, base + 2 + j] = V[:, 2 + j] * eu[j]
            else:
                ed = [np.exp(-1j * nu * (depth - top)), np.exp(-1j * gm * (depth - top))]
                eu = [np.exp(-1j * nu * (top - depth)), np.exp(-1j * gm * (top - depth))]
                base = 4 * (n - 1)
                for j in range(2):
                    M[:, base + j] = V[:, j] * ed[j]
                c = V[:, 2 + inc] * eu[inc]
            return M, c

        M0, c0 = field(0, 0.0)
        A[0:2] = M0[2:4]
        rhs[0:2] = -c0[2:4]
        row = 2
        for m in range(n - 1):
            Ma, ca = field(m, z[m + 1])
            Mb, cb = field(m + 1, z[m + 1])
            A[row:row + 4] = Ma - Mb
            rhs[row:row + 4] = cb - ca
            row += 4
        x = np.linalg.solve(A, rhs)
        disp = M0[0:2] @ x + c0[0:2]
        out[:, inc] = disp
    return out


def sh_surface(medium, w, k):
    """Surface u_y for a unit incident up-going SH wave at the top of the half-space."""
    n = len(medium)
    z = np.concatenate([[0.0], np.cumsum([m[3] for m in medium[:-1]])])
    nunk = 2 * (n - 1) + 1
    A = np.zeros((nunk, nunk), complex)
    rhs = np.zeros(nunk, complex)

    def field(m, depth):
        rho, a, b, _ = medium[m]
        mu = rho * b * b
        gm = _vsqrt(w * w / b**2 - k * k)
        M = np.zeros((2, nunk), complex)
        c = np.zeros(2, complex)
        top = z[m]
        vd = np.array([1, -1j * gm * mu])
        vu = np.array([1, 1j * gm * mu])
        if m < n - 1:
            bot = z[m + 1]
            M[:, 2 * m] = vd * np.exp(-1j * gm * (depth - top))
            M[:, 2 * m + 1] = vu * np.exp(-1j * gm * (bot - depth))
        else:
            M[:, 2 * (n - 1)] = vd * np.exp(-1j * gm * (depth - top))
            c = vu * np.exp(-1j * gm * (top - depth))
        return M, c

    M0, c0 = field(0, 0.0)
    A[0] = M0[1]
    rhs[0] = -c0[1]
    row = 1
    for m in range(n - 1):
        Ma, ca = field(m, z[m + 1])
        Mb, cb = field(m + 1, z[m + 1])
        A[row:row + 2] = Ma - Mb
        rhs[row:row + 2] = cb - ca
        row += 2
    x = np.linalg.solve(A, rhs)
    return (M0[0] @ x + c0[0])
