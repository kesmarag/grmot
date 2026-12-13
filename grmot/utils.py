"""Helper functions: rupture-model builders, unit conversions, signal tools.

Coordinates on the fault plane
------------------------------
The rupture builders return sub-faults in the format expected by
:meth:`grmot.Fault.simulate`.  They use two in-plane coordinates:

* ``xi``  - along the **down-dip** axis, from the fault's reference point
  (``loc`` of the :class:`~grmot.Fault`) down to ``L``;
* ``eta`` - along the **anti-strike** axis (i.e. opposite to the strike
  direction), from ``-W/2`` to ``+W/2``, centred on the reference point.

So ``loc`` is the centre of the fault's upper edge.
"""
from __future__ import annotations

import functools

import numpy as np
from pyproj import Proj
from scipy.signal import butter, sosfilt, sosfiltfilt

#: Shear modulus (Pa) used by the rupture builders when computing the seismic
#: moment (the value hard-coded in GRMOT 0.9: 1.9 * 1600 * 3200^2).
MU_DEFAULT = 1.9 * 1600.0 * 3200.0**2

__all__ = [
    "MU_DEFAULT", "emp_cc_r", "emp_nf_l", "emp_nf_a", "m0_to_mw", "mw_to_m0", "dsigma",
    "seismic_moment", "delay", "diff_signals", "amp", "approx_elliptical_crack",
    "approx_haskell", "latlon_to_km", "km_to_latlon", "hp", "lp", "load_seis",
]


# --------------------------------------------------------------------------
# Empirical scaling relations and moment conversions
# --------------------------------------------------------------------------
def emp_cc_r(mw):
    """Radius (km) of an equivalent circular crack: ``10**(-2.58 + 0.5 Mw) / 2``."""
    return 10 ** (-2.58 + 0.5 * np.asarray(mw)) / 2


def emp_nf_l(mw):
    """Subsurface rupture length (km) of normal faults, Wells & Coppersmith
    (1994): ``log10 L = -1.88 + 0.50 Mw``."""
    return 10 ** (-1.88 + 0.5 * np.asarray(mw))


def emp_nf_a(mw):
    """Rupture area (km^2) of normal faults, Wells & Coppersmith (1994):
    ``log10 A = -2.87 + 0.82 Mw``."""
    return 10 ** (-2.87 + 0.82 * np.asarray(mw))


def m0_to_mw(m0):
    """Moment magnitude from seismic moment in N m (Hanks & Kanamori 1979)."""
    return 2.0 / 3.0 * np.log10(np.asarray(m0) * 1e7) - 10.7


def mw_to_m0(mw):
    """Seismic moment (N m) from moment magnitude (inverse of :func:`m0_to_mw`)."""
    return 10 ** (1.5 * (np.asarray(mw) + 10.7) - 7.0)


def dsigma(m0, r):
    """Static stress drop (bar) of a circular crack (Eshelby 1957):
    ``7 M0 / (16 r^3)`` with ``m0`` in N m and radius ``r`` in km."""
    return 7.0 * np.asarray(m0) / (16.0 * np.asarray(r) ** 3 * 1e14)


def seismic_moment(sources, mu=MU_DEFAULT):
    """Seismic moment (N m) of a list of sub-faults, using the final slip of
    each slip history and a uniform shear modulus ``mu`` (Pa)."""
    return float(sum(mu * (s[0][0] * 1e3) * (s[0][1] * 1e3) * s[1][-1][1] for s in sources))


# --------------------------------------------------------------------------
# Signal tools
# --------------------------------------------------------------------------
def delay(signal, fs, dt):
    """Delay a signal by ``dt`` seconds (rounded to the nearest sample),
    padding the beginning with zeros.

    Parameters
    ----------
    signal : array_like
    fs : float
        Sampling rate (Hz).
    dt : float
        Delay (s), must be >= 0.  Delays longer than the signal give zeros.
    """
    x = np.asarray(signal, dtype=float)
    if dt < 0:
        raise ValueError("dt must be >= 0")
    s = int(np.floor(dt * fs + 0.5))
    out = np.zeros_like(x)
    if s < len(x):
        out[s:] = x[: len(x) - s]
    return out


def diff_signals(sig1, sig2, fs, dt=1.0, n=16):
    """Smallest L2 norm of the difference of two signals when either one is
    delayed by ``0 ... dt/2`` s (``n//2`` trial delays)."""
    best = np.inf
    for d in np.linspace(0.0, dt / 2.0, max(n // 2, 1)):
        best = min(best,
                   np.linalg.norm(delay(sig1, fs, d) - sig2),
                   np.linalg.norm(delay(sig2, fs, d) - sig1))
    return best


def amp(signal, d, fs=None):
    """Apply a frequency-dependent amplification (e.g. a site factor).

    Parameters
    ----------
    signal : array_like
        Real time series.
    d : dict
        ``{frequency_Hz: factor}``; the factor is interpolated linearly
        between the given frequencies and held constant outside them.
    fs : float, optional
        Sampling rate of ``signal`` (Hz).  If omitted, the largest key of
        ``d`` is taken to be the Nyquist frequency ``fs/2`` (the implicit
        assumption of GRMOT 0.9).
    """
    x = np.asarray(signal, dtype=float)
    keys = np.array(sorted(d), dtype=float)
    vals = np.array([d[k] for k in sorted(d)], dtype=float)
    if fs is None:
        fs = 2.0 * keys[-1]
    f = np.fft.rfftfreq(len(x), 1.0 / fs)
    g = np.interp(f, keys, vals)
    return np.fft.irfft(np.fft.rfft(x) * g, len(x))


def _butter(signal, cutoff, fs, order, btype, zero_phase):
    sos = butter(order, cutoff / (0.5 * fs), btype=btype, output="sos")
    return sosfiltfilt(sos, signal) if zero_phase else sosfilt(sos, signal)


def hp(signal, cutoff, fs, order=5, zero_phase=False):
    """Butterworth high-pass filter (causal by default; ``zero_phase=True``
    filters forward and backward).  Uses second-order sections, which stay
    stable for very low cutoffs (the 0.9 version used the unstable b/a form)."""
    return _butter(signal, cutoff, fs, order, "high", zero_phase)


def lp(signal, cutoff, fs, order=5, zero_phase=False):
    """Butterworth low-pass filter; see :func:`hp`."""
    return _butter(signal, cutoff, fs, order, "low", zero_phase)


# --------------------------------------------------------------------------
# Rupture models
# --------------------------------------------------------------------------
def _cell_grid(L, W, dl):
    """Cell centres of a dl x dl grid covering [0, L] x [-W/2, W/2]."""
    R = int(L / dl + 1e-9)
    C = int(W / dl + 1e-9)
    if R < 1 or C < 1:
        raise ValueError("the grid spacing dl is larger than the fault")
    x = (np.arange(R) + 0.5) * dl                 # down-dip
    y = (np.arange(C) - (C - 1) / 2.0) * dl       # anti-strike, centred
    return R, C, x, y


def _entry_direction(xc, yc, dl, nx_abs, ny_abs):
    """Direction of rupture propagation for a cell, from the nucleation point
    to the point of the cell closest to it (where the rupture enters).

    Returns ``(theta, distance_to_entry, inside)``: ``theta`` in [0, 2 pi)
    measured from the down-dip axis towards the anti-strike axis, and
    ``inside=True`` when the nucleation point lies in the cell.
    """
    ex = np.clip(nx_abs, xc - dl / 2, xc + dl / 2)
    ey = np.clip(ny_abs, yc - dl / 2, yc + dl / 2)
    dx, dy = ex - nx_abs, ey - ny_abs
    inside = (dx == 0) & (dy == 0)
    theta = np.mod(np.arctan2(dy, dx), 2 * np.pi)
    return theta, np.hypot(dx, dy), inside


def approx_elliptical_crack(crack_params, mu=MU_DEFAULT):
    """Kinematic elliptical crack (Burridge & Willis 1969) on a grid of
    square sub-faults.

    The rupture nucleates at an interior point and grows self-similarly: at
    time t the ruptured area is an ellipse with semi-axes ``(vx t, vy t)``
    whose centre moves from the nucleation point to the crack centre, so that
    the whole crack (semi-axes D1, D2) has ruptured at ``tf = D1 / vx``.  The
    slip is ``K * sqrt(t^2 - (dx/vx)^2 - (dy/vy)^2)`` (dx, dy relative to the
    moving centre) and stops growing at ``tf``.

    Parameters
    ----------
    crack_params : sequence
        ``[L, W, dl, D1, D2, xi, eta, K, delay, nxi, neta, vr, code]``

        * ``L``, ``W`` (km): fault size along dip and along (anti-)strike;
        * ``dl`` (km): size of the square sub-faults;
        * ``D1``, ``D2`` (km): crack semi-axes along xi (dip) and eta (strike);
        * ``xi``, ``eta`` (km): crack centre (xi in [0, L], eta in [-W/2, W/2]);
        * ``K``: slip scaling factor (m/s), slip = K * sqrt(...);
        * ``delay`` (s): time added to all rupture times;
        * ``nxi``, ``neta`` (km): nucleation point **relative to the crack
          centre**; must lie inside the ellipse;
        * ``vr`` (km/s): maximum rupture-front speed along eta;
        * ``code``: any label, returned unchanged.
    mu : float
        Shear modulus (Pa) for the seismic moment.

    Returns
    -------
    sources : list
        Sub-faults for :meth:`grmot.Fault.simulate` (cells inside the crack,
        row by row).  Each slip history has 7 points, sampled more densely at
        the start where the slip rate is highest.
    m0 : float
        Seismic moment (N m).
    maxslip, ruptvel, theta0 : ndarray, shape (R, C)
        Final slip (m), apparent rupture velocity from the nucleation point
        (km/s) and rupture direction (rad) of each cell (0 outside the crack).
    code
        The ``code`` argument.
    """
    L, W, dl, D1, D2, xi, et, K, dtm, nx, ny, vrt, code = crack_params
    if (nx / D1) ** 2 + (ny / D2) ** 2 >= 1:
        raise ValueError("the nucleation point (nxi, neta) must lie inside the crack")
    R, C, x, y = _cell_grid(L, W, dl)
    # Front speeds.  vx is chosen so that the fastest point of the front
    # along eta moves at vr.  (0.9 multiplied nxi, neta by dl here - a units
    # left-over that made the rupture velocity depend on the grid size.)
    vx = vrt * D1 / np.sqrt((D2 + abs(ny)) ** 2 + nx**2)
    vy = D2 / D1 * vx
    tf = D1 / vx

    X, Y = np.meshgrid(x, y, indexing="ij")
    inside = (X - xi) ** 2 / D1**2 + (Y - et) ** 2 / D2**2 < 1

    # Exact rupture arrival time at each cell centre: smallest t >= 0 with
    # t^2 = (Xn/vx + a t)^2 + (Yn/vy + b t)^2  (0.9 searched a 1024-point grid)
    a, b = nx / D1, ny / D2
    Xn, Yn = (X - xi - nx) / vx, (Y - et - ny) / vy
    qa = 1.0 - a * a - b * b
    qb = -2.0 * (a * Xn + b * Yn)
    qc = -(Xn**2 + Yn**2)
    t_arr = (-qb + np.sqrt(qb * qb - 4 * qa * qc)) / (2 * qa)
    t_arr = np.minimum(t_arr, tf)

    nuc_x, nuc_y = xi + nx, et + ny
    theta, _, nuc_cell = _entry_direction(X, Y, dl, nuc_x, nuc_y)
    dist = np.hypot(X - nuc_x, Y - nuc_y)

    maxslip = np.zeros((R, C))
    ruptvel = np.zeros((R, C))
    theta0 = np.where(inside, theta, 0.0)
    sources = []
    m0 = 0.0
    sel = (0, 3, 7, 15, 31, 63, 127)  # 7 of 128 points, dense near the onset
    for i in range(R):
        for j in range(C):
            if not inside[i, j]:
                continue
            ct = np.linspace(t_arr[i, j], tf, 128)
            h = (ct**2 - ((X[i, j] - xi - nx * (1 - vx * ct / D1)) / vx) ** 2
                 - ((Y[i, j] - et - ny * (1 - vy * ct / D2)) / vy) ** 2)
            slip = K * np.sqrt(np.clip(h, 0.0, None))
            if nuc_cell[i, j] or t_arr[i, j] <= 0:
                vr_c, th = 0.0, 0.0       # rupture starts inside: no internal delay
                shift = 0.0
            else:
                vr_c, th = dist[i, j] / t_arr[i, j], theta[i, j]
                # The slip history is applied at the corner where the rupture
                # enters the cell and delayed across it; shift it so that the
                # cell centre slips at its true arrival time (0.9 applied the
                # centre's history at the corner, i.e. half a cell late).
                shift = 0.5 * dl * (abs(np.cos(th)) + abs(np.sin(th))) / vr_c
            ruptvel[i, j] = vr_c
            theta0[i, j] = th
            maxslip[i, j] = slip[-1]
            stf = [(max(ct[k] + dtm - shift, 0.0), slip[k]) for k in sel]
            sources.append(((dl, dl, x[i] - dl / 2, y[j], vr_c, th), stf))
            m0 += mu * (dl * 1e3) ** 2 * slip[-1]
    return sources, m0, maxslip, ruptvel, theta0, code


def approx_haskell(haskell_params, mu=MU_DEFAULT):
    """Haskell-type rupture: uniform slip with a ramp of fixed rise time,
    spreading at constant speed from a nucleation point (circular front).

    Parameters
    ----------
    haskell_params : sequence
        ``[L, W, dl, slip, risetime, delay, nxi, neta, vr, code]``

        * ``L``, ``W``, ``dl`` (km): fault size and sub-fault size;
        * ``slip`` (m), ``risetime`` (s);
        * ``delay`` (s): time added to all rupture times;
        * ``nxi``, ``neta`` (km): nucleation point relative to the centre of
          the fault ``(L/2, 0)``;
        * ``vr`` (km/s): rupture velocity;
        * ``code``: any label, returned unchanged.
    mu : float
        Shear modulus (Pa) for the seismic moment.

    Returns
    -------
    sources, m0, ruptime, theta0, code
        ``ruptime`` (R, C) is the rupture time of each cell centre (without
        ``delay``), ``theta0`` the rupture direction of each cell.
    """
    L, W, dl, slip, risetime, dtm, nx, ny, vr, code = haskell_params
    if not vr > 0:
        raise ValueError("vr must be > 0")
    R, C, x, y = _cell_grid(L, W, dl)
    X, Y = np.meshgrid(x, y, indexing="ij")
    nuc_x, nuc_y = L / 2 + nx, ny
    theta, d_entry, nuc_cell = _entry_direction(X, Y, dl, nuc_x, nuc_y)
    ruptime = np.hypot(X - nuc_x, Y - nuc_y) / vr
    theta0 = np.where(nuc_cell, 0.0, theta)
    sources = []
    for i in range(R):
        for j in range(C):
            # The front reaches the cell first at its entry corner and then
            # sweeps across it at vr.  (0.9 passed `delay` as the sub-fault
            # rupture velocity, ignored `delay` in the timing and used an
            # angle of 10 rad as placeholder for some cells.)
            t0 = dtm + d_entry[i, j] / vr
            vr_c = 0.0 if nuc_cell[i, j] else vr
            stf = [(t0, 0.0), (t0 + risetime, slip)]
            sources.append(((dl, dl, x[i] - dl / 2, y[j], vr_c, theta0[i, j]), stf))
    m0 = mu * (dl * 1e3) ** 2 * slip * R * C
    return sources, m0, ruptime, theta0, code


# --------------------------------------------------------------------------
# Geographic coordinates
# --------------------------------------------------------------------------
_LEGACY_ORIGIN = (35.34, 25.13)  # (lat, lon) used by GRMOT 0.9 (Heraklion, Crete)


@functools.lru_cache(maxsize=32)
def _proj(origin):
    if origin is None:
        return Proj(proj="utm", zone=34, ellps="WGS84", preserve_units=False)
    lat0, lon0 = origin
    return Proj(proj="tmerc", lat_0=lat0, lon_0=lon0, k=1.0, ellps="WGS84", preserve_units=False)


def latlon_to_km(lat, lon, origin=None):
    """Geographic coordinates (deg) -> local (x north, y east) in km.

    Parameters
    ----------
    lat, lon : float or array_like
    origin : (lat0, lon0), optional
        Origin of the local system.  When given, a transverse Mercator
        projection centred on the origin is used (accurate within a few
        hundred km of it).  When omitted, the GRMOT 0.9 convention is kept:
        UTM zone 34 with origin (35.34 N, 25.13 E) - convenient for Crete,
        but distances are ~0.3 % too long east of 25 E (e.g. Samos).
    """
    p = _proj(None if origin is None else tuple(map(float, origin)))
    if origin is None:
        e0, n0 = p(_LEGACY_ORIGIN[1], _LEGACY_ORIGIN[0])
    else:
        e0, n0 = 0.0, 0.0
    e, n = p(lon, lat)
    return (np.asarray(n) - n0) / 1000.0, (np.asarray(e) - e0) / 1000.0


def km_to_latlon(x, y, origin=None):
    """Inverse of :func:`latlon_to_km`: (x north, y east) km -> (lat, lon) deg."""
    p = _proj(None if origin is None else tuple(map(float, origin)))
    if origin is None:
        e0, n0 = p(_LEGACY_ORIGIN[1], _LEGACY_ORIGIN[0])
    else:
        e0, n0 = 0.0, 0.0
    lon, lat = p(np.asarray(y) * 1000.0 + e0, np.asarray(x) * 1000.0 + n0, inverse=True)
    return lat, lon


# --------------------------------------------------------------------------
# I/O
# --------------------------------------------------------------------------
def load_seis(filename):
    """Read a text file of recorded seismograms.

    Expected layout: a line starting with ``Acc``, ``Vel`` or ``Dis`` opens a
    block; a line ``-X...`` starts component ``X``; following lines hold
    ``time value``; a blank line ends the component.  Returns a dict
    ``{'X_Acc': array (n, 2), ...}``.
    """
    data, d, key, mode = {}, [], None, None
    with open(filename) as fh:
        for line in fh:
            if line[:3] in ("Acc", "Vel", "Dis"):
                mode = line[:3]
            elif line.startswith("-"):
                if key is not None and d:
                    data[key] = np.array(d)
                key, d = f"{line[1]}_{mode}", []
            elif len(line.strip()) > 0:
                vals = line.split()
                d.append([float(vals[0]), float(vals[1])])
            elif key is not None and d:
                data[key] = np.array(d)
                d = []
    if key is not None and d:  # file without a trailing blank line
        data[key] = np.array(d)
    return data
