"""GRMOT - strong GRound MOTion simulations.

Synthetic displacement, velocity and acceleration seismograms for kinematic
finite-fault models in a layered elastic half-space, computed with the 3D
discrete wavenumber method (Bouchon 1979, 1981).  The numerical core is
written in Rust and runs in parallel.

Main entry point: :class:`grmot.Fault`.  Rupture-model builders and helpers
are in :mod:`grmot.utils` and re-exported here.
"""
try:
    from ._core import __version__
except ModuleNotFoundError as _err:  # pragma: no cover - depends on how Python was started
    if _err.name != __name__ + "._core":
        raise
    import os as _os

    raise ImportError(
        "the compiled GRMOT core (grmot._core) was not found in "
        f"{_os.path.dirname(__file__)}. This usually means Python imported the GRMOT source "
        "folder instead of the installed package because it was started from the source "
        "directory: run it from another directory (or build in place with "
        "'maturin develop --release')."
    ) from None
from .fault import Fault, Seismograms
from .utils import (
    amp,
    approx_elliptical_crack,
    approx_haskell,
    delay,
    diff_signals,
    dsigma,
    emp_cc_r,
    emp_nf_a,
    emp_nf_l,
    hp,
    km_to_latlon,
    latlon_to_km,
    load_seis,
    lp,
    m0_to_mw,
    mw_to_m0,
)

__all__ = [
    "__version__", "Fault", "Seismograms", "amp", "approx_elliptical_crack", "approx_haskell",
    "delay", "diff_signals", "dsigma", "emp_cc_r", "emp_nf_a", "emp_nf_l", "hp", "km_to_latlon",
    "latlon_to_km", "load_seis", "lp", "m0_to_mw", "mw_to_m0",
]
