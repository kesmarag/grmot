"""The :class:`Fault` class: kinematic fault + layered medium -> seismograms.

All the heavy lifting is done by the Rust extension ``grmot._core``; this
module validates the input, documents the API and converts the raw output
buffer into NumPy arrays.
"""
from __future__ import annotations

from collections import namedtuple
from typing import Iterable, Sequence

import numpy as np

from . import _core

__all__ = ["Fault", "Seismograms"]

#: Result of :meth:`Fault.simulate`.  Each field is an array of shape
#: ``(n_receivers, n_samples)``.  Displacement in m, velocity in m/s and
#: acceleration in m/s^2 (for slip given in m).  ``n`` = north, ``e`` = east,
#: ``z`` = vertical, positive **up**.  The tuple unpacks in the same order as
#: in GRMOT 0.9: ``dn, de, dz, vn, ve, vz, an, ae, az = fault.simulate(...)``.
Seismograms = namedtuple("Seismograms", "dn de dz vn ve vz an ae az")


def _as_tuple(x, n, name):
    try:
        t = tuple(float(v) for v in x)
    except TypeError:
        raise TypeError(f"{name} must be a sequence of {n} numbers") from None
    if len(t) != n:
        raise ValueError(f"{name} must have {n} entries, got {len(t)}")
    if not all(np.isfinite(t)):
        raise ValueError(f"{name} contains non-finite values: {t}")
    return t


class Fault:
    """A planar fault embedded in a layered half-space.

    Parameters
    ----------
    angles : (dip, strike, rake)
        Fault orientation in **radians** (Aki & Richards convention: strike
        clockwise from north, the fault dips to the right of the strike
        direction, rake measured in the fault plane from the strike
        direction; rake = 0 is left-lateral, 90 reverse, 180 right-lateral,
        -90 normal).
    loc : (x0, y0, z0)
        Reference point of the fault in km: north, east, depth (positive
        down).  Sub-fault coordinates are given relative to this point (see
        :meth:`simulate`).
    fpars : (df, fmax)
        Frequency step and maximum frequency in Hz.  The traces are periodic
        with period ``T = 1/df`` s, so ``1/df`` must be longer than the
        duration of the signal you want to see.
    medium : sequence of (rho, alpha, beta, h)
        Density (g/cm^3), P and S velocity (km/s) and thickness (km) of each
        medium from the free surface down.  The **last** entry is the
        half-space (its ``h`` is ignored).  Any number of layers is allowed
        and sources may lie in any layer; sub-faults that cross an interface
        are split there automatically.
    conf : (max_nx, max_ny, Lx, Ly, decay)
        Discrete-wavenumber settings.  ``Lx``, ``Ly`` (km) are the periods of
        the implicit source repetition along north and east.  Rule of thumb:
        ``L >= r_max + alpha_max * T`` (``r_max`` = largest source-receiver
        distance, ``T = 1/df``), so that waves from the neighbouring images
        do not arrive inside the time window; the damping (``decay``)
        attenuates whatever arrives later.
        ``max_nx``, ``max_ny`` cap the number of wavenumbers
        (``2*max_n + 1`` per direction); the number actually used at
        frequency f is ``min(max_n, L * kmax / (2 pi))`` with
        ``kmax = max(kmin, 4 * 2 pi f / vmin)``.
        ``decay`` (typically 1) sets the imaginary frequency
        ``w_I = pi * df * decay``.
    kmin : float, optional
        Smallest ``kmax`` (rad/km), default 6.  The static and near field of
        a source at depth d needs wavenumbers up to about ``5/d``: raise it
        for sources shallower than ~1 km.
    vmin : float, optional
        Velocity (km/s) in ``kmax = 4 w / vmin``.  Default: the slowest P
        velocity of the model, which covers the waves of every layer.  GRMOT
        1.x used the half-space P velocity; pass ``vmin=alpha_halfspace`` to
        reproduce its wavenumber grids (adequate for sources in the
        half-space only).

    Notes
    -----
    The layered-medium response for each layer that contains sources is
    computed the first time it is needed (or with :meth:`precompute`) and
    kept in memory (see :attr:`cache_bytes`); further calls to
    :meth:`simulate` with the same ``Fault`` reuse it.  Computations run in
    parallel on all cores; set the environment variable
    ``RAYON_NUM_THREADS`` before importing grmot to limit the number of
    threads.
    """

    def __init__(self, angles, loc, fpars, medium, conf, kmin=6.0, vmin=None):
        angles = _as_tuple(angles, 3, "angles")
        loc = _as_tuple(loc, 3, "loc")
        fpars = _as_tuple(fpars, 2, "fpars")
        medium = [_as_tuple(m, 4, f"medium[{i}]") for i, m in enumerate(medium)]
        conf = tuple(conf)
        if len(conf) != 5:
            raise ValueError("conf must be (max_nx, max_ny, Lx, Ly, decay)")
        conf = (int(conf[0]), int(conf[1]), float(conf[2]), float(conf[3]), float(conf[4]))
        if max(abs(a) for a in angles) > 4 * np.pi:
            raise ValueError(f"angles must be in radians, got {angles} (did you pass degrees?)")
        self.angles, self.loc, self.fpars, self.medium, self.conf = angles, loc, fpars, medium, conf
        self._core = _core.FaultCore(angles, loc, fpars, medium, conf, float(kmin),
                                     None if vmin is None else float(vmin))

    # ------------------------------------------------------------------ info
    @property
    def frequencies(self) -> np.ndarray:
        """Frequencies (Hz) at which the spectra are computed."""
        return np.array(self._core.frequencies)

    @property
    def grid_sizes(self) -> list:
        """``(nx, ny)`` used at each frequency (``(2nx+1)*(2ny+1)`` wavenumbers)."""
        return self._core.grid_sizes

    @property
    def z_halfspace(self) -> float:
        """Depth (km) of the top of the half-space."""
        return self._core.z_halfspace

    @property
    def interfaces(self) -> np.ndarray:
        """Depths (km) of the layer interfaces."""
        return np.array(self._core.interfaces)

    @property
    def cached_layers(self) -> list:
        """Indices of the layers whose response is in memory."""
        return self._core.cached_layers

    def precompute(self, layers=None):
        """Compute the medium response for the given source layers now
        (default: all layers).  Optional: :meth:`simulate` does it on demand."""
        if layers is None:
            layers = range(len(self.medium))
        self._core.precompute([int(i) for i in layers])

    def seismic_moment(self, sources) -> float:
        """Seismic moment (N m): final slip x area x shear modulus of the layer
        that each part of each sub-fault lies in (``mu = rho beta^2``)."""
        return self._core.seismic_moment(self._sources(sources))

    def source_layers(self, sources) -> list:
        """How the sub-faults are split at the interfaces: list of
        ``(source index, layer index, down-dip length of the part)``."""
        return self._core.source_layers(self._sources(sources))

    @property
    def cache_bytes(self) -> int:
        """Memory (bytes) used by the cached layered-medium response."""
        return self._core.cache_bytes

    @property
    def frame(self) -> np.ndarray:
        """3x3 array whose columns are unit vectors (north, east, down) of the
        down-dip axis (xi), the anti-strike axis (eta) and the fault normal."""
        return np.array(self._core.frame)

    def time(self, n_samples: int) -> np.ndarray:
        """Sampling times (s) of traces with ``n_samples`` samples:
        ``t = arange(n_samples) / (df * n_samples)``.

        (``linspace(0, 1/df, n_samples)``, used in the 0.9 examples, is
        slightly wrong: the last sample is at ``T - dt``, not ``T``.)
        """
        return np.asarray(self._core.times(int(n_samples)))

    def min_samples(self) -> int:
        """Smallest valid ``n_samples`` (Nyquist frequency >= fmax)."""
        return 2 * (len(self._core.frequencies) - 1) or 2

    def subfault_center(self, source) -> np.ndarray:
        """(north, east, depth) of the centre of a sub-fault tuple."""
        (L, W, xi, eta, _, _), _ = source
        t = self.frame
        return np.asarray(self.loc) + (xi + L / 2) * t[:, 0] + eta * t[:, 1]

    # -------------------------------------------------------------- simulate
    def simulate(self, sources, receivers, n_samples: int | None = None, taper: float = 0.0) -> Seismograms:
        """Compute synthetic seismograms at the free surface.

        Parameters
        ----------
        sources : sequence of ``((L, W, xi, eta, vr, theta), slip_history)``
            Rectangular sub-faults, all with the slip direction given by the
            fault's rake.  They may lie in any layer (at depth >= 0); a
            sub-fault crossing an interface is split there and each part
            radiates with the elastic constants of its own layer:

            * ``L`` (km): extent along the down-dip axis xi;
            * ``W`` (km): extent along the anti-strike axis eta;
            * ``xi`` (km): down-dip coordinate of the sub-fault's **upper
              edge**, measured from ``loc``;
            * ``eta`` (km): anti-strike coordinate of the sub-fault's
              **centre**, measured from ``loc``
              (the sub-fault covers ``[xi, xi+L] x [eta-W/2, eta+W/2]``);
            * ``vr`` (km/s): rupture velocity inside the sub-fault
              (``0`` = the whole sub-fault slips simultaneously);
            * ``theta`` (rad): direction of rupture propagation inside the
              sub-fault, measured from the down-dip axis towards the
              anti-strike axis (0 = down-dip, pi/2 = anti-strike,
              pi = up-dip, 3pi/2 = along strike).  The rupture starts at the
              corner from which it moves away;
            * ``slip_history``: list of ``(time s, slip m)`` points of a
              piecewise-linear slip function at the starting corner; zero
              before the first point, constant after the last; times must be
              non-decreasing (equal times = instantaneous jump).

        receivers : sequence of ``(x, y)``
            Receiver positions on the free surface (km, north and east).
            Pass all receivers in **one** call: the source spectra are then
            computed only once.
        n_samples : int, optional
            Number of time samples; ``dt = 1 / (df * n_samples)``.  Must be at
            least :meth:`min_samples`.  Default: the smallest power of two
            that is valid.
        taper : float, optional
            Fraction (0-1) of the band ``[0, fmax]`` over which the spectra
            are rolled off to zero with a cosine window, e.g. ``0.2`` tapers
            from ``0.8 fmax`` to ``fmax``.  Default 0 (no taper, as in 0.9).
            Use it when the slip histories contain energy above ``fmax``
            (short rise times): the hard cut at ``fmax`` causes Gibbs
            ringing that grows towards the end of the traces.

        Returns
        -------
        Seismograms
            Named tuple ``(dn, de, dz, vn, ve, vz, an, ae, az)``; each field
            has shape ``(n_receivers, n_samples)``.  Units: m, m/s, m/s^2.
        """
        srcs = self._sources(sources)
        recs = [_as_tuple(r, 2, f"receiver {i}") for i, r in enumerate(receivers)]
        if not recs:
            raise ValueError("at least one receiver is required")
        if n_samples is None:
            n_samples = 1 << int(np.ceil(np.log2(max(self.min_samples(), 2))))
        buf, nrec, ns = self._core.simulate(srcs, recs, int(n_samples), float(taper))
        arr = np.frombuffer(buf, dtype=np.float64).reshape(nrec, 9, ns)
        return Seismograms(*(arr[:, c, :] for c in range(9)))

    @staticmethod
    def _sources(sources):
        srcs = []
        for i, s in enumerate(sources):
            try:
                geom, stf = s
            except (TypeError, ValueError):
                raise ValueError(f"source {i} must be ((L, W, xi, eta, vr, theta), [(t, slip), ...])") from None
            geom = _as_tuple(geom, 6, f"source {i} geometry")
            stf = [_as_tuple(p, 2, f"source {i} slip point") for p in stf]
            srcs.append((geom, stf))
        return srcs

    def __repr__(self):
        deg = tuple(round(np.degrees(a), 3) for a in self.angles)
        return (f"Fault(dip/strike/rake={deg} deg, loc={self.loc}, df={self.fpars[0]}, "
                f"fmax={self.fpars[1]}, layers={len(self.medium) - 1}, conf={self.conf})")
