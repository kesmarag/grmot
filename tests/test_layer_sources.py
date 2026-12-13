"""Sources inside layers (GRMOT 2): validation against an independent
solution and end-to-end invariances."""
import os
import sys

import numpy as np
import pytest

sys.path.insert(0, os.path.dirname(__file__))
from reference_source import moment_tensor, surface_displacement  # noqa: E402

from grmot import Fault  # noqa: E402
from grmot._core import _point_source_spectrum  # noqa: E402

D = np.pi / 180
HS = (2.8, 5.0, 2.8, 0.0)
MODELS = [
    [(2.4, 2.5, 1.4, 1.0), HS],
    [(2.2, 2.0, 1.1, 0.4), (2.5, 3.5, 2.0, 0.8), HS],
    [(2.0, 1.8, 0.9, 0.2), (2.2, 2.6, 1.4, 0.5), (2.5, 3.5, 2.0, 0.8), (2.6, 4.2, 2.4, 1.5), HS],
    [(2.6, 5.5, 3.1, 2.0), HS],  # fast lid
]
MECHS = [(60 * D, 30 * D, 70 * D), (90 * D, 0, 180 * D), (30 * D, 200 * D, -80 * D),
         (45 * D, 0, 90 * D), (0.0, 40 * D, 30 * D), (75 * D, 300 * D, -10 * D)]


def _code(ang, med, z0, w, kx, ky):
    return np.array(_point_source_spectrum(ang, [tuple(m) for m in med], z0, w, kx, ky))


def _ref(ang, med, z0, w, kx, ky):
    bots = np.concatenate([np.cumsum([m[3] for m in med[:-1]]), [np.inf]])
    s = int(np.searchsorted(bots, z0, side="right"))
    mu = med[s][0] * med[s][2] ** 2  # slip-based source: moment = mu * slip * area
    u = surface_displacement(med, z0, mu * moment_tensor(*ang), w, -kx, -ky)
    # code: exp(-i k.x) horizontal convention, z up, and the slip spectrum
    # carries a minus sign (see fault.rs) -> overall factor -1
    return -np.array([u[0], u[1], -u[2]])


def test_halfspace_kernels_match_reference_exactly():
    rng = np.random.default_rng(3)
    for _ in range(50):
        w = 2 * np.pi * rng.uniform(0.02, 5) - 0.3j
        kx, ky = rng.uniform(-1.5, 1.5, 2) * abs(w) / 2.5
        ang = MECHS[rng.integers(len(MECHS))]
        z0 = rng.uniform(0.05, 8)
        c, r = _code(ang, [HS], z0, w, kx, ky), _ref(ang, [HS], z0, w, kx, ky)
        assert np.abs(c - r).max() <= 1e-9 * np.abs(r).max()


@pytest.mark.parametrize("med", MODELS)
def test_source_in_any_layer_matches_reference(med):
    rng = np.random.default_rng(len(med))
    zmax = sum(m[3] for m in med[:-1]) + 1.0
    for _ in range(60):
        w = 2 * np.pi * rng.uniform(0.02, 5) - 0.3j
        kx, ky = rng.uniform(-1.3, 1.3, 2) * abs(w) / 2
        z0 = rng.uniform(0.0, zmax)
        ang = MECHS[rng.integers(len(MECHS))]
        c, r = _code(ang, med, z0, w, kx, ky), _ref(ang, med, z0, w, kx, ky)
        assert np.abs(c - r).max() <= 1e-8 * np.abs(r).max()


def _fault(med, angles=(50 * D, 20 * D, -70 * D), z=0.3, fp=(0.1, 2.0)):
    return Fault(angles, (0.0, 0.0, z), fp, med, (120, 120, 150.0, 150.0, 1.0))


REC = [(6.0, 3.0), (-4.0, 5.0)]


@pytest.mark.parametrize("theta", [0.4, np.pi + 0.3, 1.5 * np.pi + 0.2, 2.0])
def test_split_at_interface_is_seamless(theta):
    """One sub-fault crossing an interface == the same rupture as two
    sub-faults that meet at the interface (with consistent timing)."""
    med = [(2.4, 2.5, 1.4, 1.0), HS]
    f = _fault(med)
    L, W, vr = 3.0, 2.0, 2.2
    stf = [(0.2, 0.0), (1.2, 0.6), (1.7, 1.0)]
    sd = np.sin(50 * D)
    L1 = (1.0 - 0.3) / sd  # down-dip distance from the top edge to the interface
    L2 = L - L1
    c = np.cos(theta)
    sh1 = L2 * abs(c) / vr if c < 0 else 0.0
    sh2 = 0.0 if c < 0 else L1 * c / vr
    one = [((L, W, 0.0, 0.5, vr, theta), stf)]
    two = [((L1, W, 0.0, 0.5, vr, theta), [(t + sh1, s) for t, s in stf]),
           ((L2, W, L1, 0.5, vr, theta), [(t + sh2, s) for t, s in stf])]
    assert sorted(l for _, l, _ in f.source_layers(one)) == [0, 1]
    a = np.array(f.simulate(one, REC, 256))
    b = np.array(f.simulate(two, REC, 256))
    assert np.abs(a - b).max() < 1e-10 * np.abs(a).max()


def test_transparent_layer_with_source_inside():
    """Source crossing an interface between identical materials == no interface."""
    src = [((3.0, 2.0, 0.0, 0.0, 2.0, 0.7), [(0, 0.0), (1.0, 1.0)])]
    a = np.array(_fault([HS]).simulate(src, REC, 256))
    b = np.array(_fault([(2.8, 5.0, 2.8, 1.2), (2.8, 5.0, 2.8, 0.9), HS]).simulate(src, REC, 256))
    assert np.abs(a - b).max() < 1e-10 * np.abs(a).max()


def test_layer_changes_the_result():
    """Sanity: a real low-velocity layer around the source matters."""
    src = [((1.0, 1.0, 0.0, 0.0, 0.0, 0.0), [(0, 0.0), (1.0, 1.0)])]
    a = np.array(_fault([HS]).simulate(src, REC, 256))
    b = np.array(_fault([(2.4, 2.5, 1.4, 2.0), HS]).simulate(src, REC, 256))
    assert np.abs(a - b).max() > 0.1 * np.abs(a).max()


def test_seismic_moment_uses_layer_rigidity():
    med = [(2.4, 2.5, 1.4, 1.0), HS]
    f = _fault(med, angles=(90 * D, 0, 180 * D), z=0.0)
    src = [((3.0, 2.0, 0.0, 0.0, 0.0, 0.0), [(0, 0.5)])]
    mu1, mu2 = 2.4 * 1.4**2 * 1e9, 2.8 * 2.8**2 * 1e9
    expected = 0.5 * 2e3 * (mu1 * 1e3 + mu2 * 2e3)
    assert f.seismic_moment(src) == pytest.approx(expected, rel=1e-12)


def test_rupture_to_the_surface():
    f = _fault([(2.4, 2.5, 1.4, 1.0), HS], z=0.0, fp=(0.1, 2.0))
    src = [((4.0, 4.0, 0.0, 0.0, 2.5, 0.0), [(0, 0.0), (1.0, 1.0)])]
    o = np.array(f.simulate(src, REC, 256))
    assert np.isfinite(o).all() and np.abs(o).max() > 0
    with pytest.raises(ValueError, match="above the free surface"):
        _fault([HS], z=0.0).simulate([((1.0, 1.0, -0.5, 0.0, 0.0, 0.0), [(0, 1.0)])], REC, 256)


def test_kernel_cache_per_layer():
    med = [(2.4, 2.5, 1.4, 1.0), (2.6, 4.0, 2.3, 1.0), HS]
    f = _fault(med, z=0.2)
    assert f.cached_layers == [] and f.cache_bytes == 0
    f.simulate([((0.5, 0.5, 0.0, 0.0, 0.0, 0.0), [(0, 1.0)])], REC, 256)
    assert f.cached_layers == [0]
    f.precompute([2])
    assert f.cached_layers == [0, 2] and f.cache_bytes > 0
