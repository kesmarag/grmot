"""Physics validation of the simulation engine.

* layered-medium response vs an independent global-matrix solution;
* static displacement vs Okada (1985);
* invariances that any correct implementation must satisfy;
* regression tests for the bugs fixed in 1.0.
"""
import os
import sys

import numpy as np
import pytest

sys.path.insert(0, os.path.dirname(__file__))
from okada import okada_point  # noqa: E402
from reference_layered import psv_surface, sh_surface  # noqa: E402

import grmot  # noqa: E402
from grmot import Fault, lp  # noqa: E402
from grmot._core import _surface_response  # noqa: E402

D = np.pi / 180
HS = (2.8, 5.0, 2.8, 0.0)
SMOOTH = [(0, 0), (1, 0.1464), (2, 0.5), (3, 0.8536), (4, 1.0)]  # 4-s cosine ramp, 1 m


def rust_q(med, w, k):
    (a, b, c, d), sh = _surface_response([tuple(m) for m in med], w, k)
    return np.array([[a, b], [c, d]]), sh


MODELS = [
    [(2.4, 2.5, 1.4, 1.0), HS],
    [(2.2, 2.0, 1.1, 0.4), (2.5, 3.5, 2.0, 0.8), HS],
    [(2.0, 1.8, 0.9, 0.2), (2.2, 2.6, 1.4, 0.5), (2.5, 3.5, 2.0, 0.8), (2.6, 4.2, 2.4, 1.5), HS],
    [(2.6, 5.5, 3.1, 2.0), HS],  # high-velocity lid (inverted contrast)
]


@pytest.mark.parametrize("med", MODELS)
def test_layered_response_matches_global_matrix(med):
    """Q_layer / Q_halfspace (normalisation-free) against an independent solver."""
    rng = np.random.default_rng(1)
    for _ in range(60):
        f = rng.uniform(0.02, 6)
        w = 2 * np.pi * f - 0.3j
        k = rng.uniform(0, 1.5) * abs(w) / 0.9
        ref = psv_surface(med, w, k) / psv_surface([HS], w, k)
        q, sh = rust_q(med, w, k)
        q0, sh0 = rust_q([HS], w, k)
        assert np.abs(q / q0 - ref).max() <= 1e-8 * np.abs(ref).max()
        ref_sh = sh_surface(med, w, k) / sh_surface([HS], w, k)
        assert abs(sh / sh0 - ref_sh) <= 1e-8 * abs(ref_sh)


def test_halfspace_surface_response():
    """Free-surface conversion: H/V ratio of each incident wave type."""
    rng = np.random.default_rng(2)
    for _ in range(40):
        w = 2 * np.pi * rng.uniform(0.02, 6) - 0.2j
        k = rng.uniform(0, 1.3) * abs(w) / 3
        q, _ = rust_q([HS], w, k)
        ref = psv_surface([HS], w, k)
        np.testing.assert_allclose(q[0] / q[1], ref[0] / ref[1], rtol=1e-10)


def _point_source_static(angles, z, rec, df=0.025, fmax=1.0):
    L = 0.2
    f = Fault(angles, (0.0, 0.0, z), (df, fmax), (HS,), (300, 300, 200.0, 200.0, 1.0))
    o = f.simulate([((L, L, -L / 2, 0, 0, 0), SMOOTH)], rec, 1024)
    t = f.time(1024)
    m = (t > 15) & (t < 25)
    return np.array([o.dn, o.de, o.dz])[:, :, m].mean(axis=2), L * L


@pytest.mark.parametrize(
    "angles,z",
    [((90 * D, 0, 180 * D), 5.0),   # Mxy
     ((90 * D, 0, 90 * D), 5.0),    # Myz
     ((90 * D, 90 * D, 90 * D), 5.0),  # Mxz
     ((90 * D, 45 * D, 0), 5.0),    # Mxx - Myy
     ((45 * D, 0, 90 * D), 2.0),    # Myy, Mzz
     ((60 * D, 30 * D, -60 * D), 3.0)],
)
def test_static_displacement_matches_okada(angles, z):
    """Absolute amplitude and sign: late-time displacement = Okada (1985)."""
    al, be = HS[1], HS[2]
    rec = [(1.2 * z, 0.6 * z), (-0.8 * z, z), (0.6 * z, -1.4 * z), (0.1 * z, 1.8 * z)]
    g, pot = _point_source_static(angles, z, rec)
    dip, s, rake = angles
    ok = []
    for xn, ye in rec:
        xs, yl = xn * np.cos(s) + ye * np.sin(s), xn * np.sin(s) - ye * np.cos(s)
        u = okada_point(xs, yl, z, dip, pot * np.cos(rake), pot * np.sin(rake), be**2 / (al**2 - be**2))
        ok.append([u[0] * np.cos(s) + u[1] * np.sin(s), u[0] * np.sin(s) - u[1] * np.cos(s), u[2]])
    ok = np.array(ok).T
    assert np.abs(g - ok).max() < 0.015 * np.abs(ok).max()


def _bouchon(medium, fpars=(0.1, 5.0), n=2048, receivers=((7.0, 1.0),), stf=((0, 1.0),)):
    f = Fault((90 * D, 0, 180 * D), (5.0, 0.0, 1.0), fpars, medium, (150, 150, 200.0, 200.0, 1.0))
    return np.array(f.simulate([((3, 10, 0, 0, 2, 270 * D), list(stf))], list(receivers), n))


def test_split_layer_invariance():
    """A layer split into two identical sub-layers gives the same result."""
    a = _bouchon(((2.4, 2.5, 1.4, 1.0), HS))
    b = _bouchon(((2.4, 2.5, 1.4, 0.3), (2.4, 2.5, 1.4, 0.7), HS))
    assert np.abs(a - b).max() < 1e-10 * np.abs(a).max()


def test_transparent_layer():
    """A 'layer' made of the half-space material changes nothing."""
    a = _bouchon((HS,))
    b = _bouchon(((2.8, 5.0, 2.8, 0.6), HS))
    assert np.abs(a - b).max() < 1e-10 * np.abs(a).max()


def test_amplitude_independent_of_frequency_settings():
    """v0.9 scaled the output by 1/sqrt(4 nfreq): amplitudes changed with fmax."""
    out = []
    for fmax in (1.0, 2.0):
        f = Fault((60 * D, 20 * D, 80 * D), (0, 0, 3.0), (0.05, fmax), (HS,), (200, 200, 200.0, 200.0, 1.0))
        o = f.simulate([((2, 2, 0, 0, 0, 0), SMOOTH)], [(5.0, 4.0)], 512)
        # compare the common band only (the 2 Hz run also contains 1-2 Hz)
        out.append(lp(np.array([o.dn[0], o.de[0], o.dz[0]]), 0.5, 512 * 0.05, order=4, zero_phase=True))
    assert np.abs(out[0] - out[1]).max() < 0.005 * np.abs(out[0]).max()


def test_velocity_and_acceleration_are_derivatives():
    f = Fault((60 * D, 30 * D, 70 * D), (0, 0, 2.0), (0.05, 2.0), ((2.4, 2.5, 1.4, 1.0), HS),
              (200, 200, 200.0, 200.0, 1.0))
    o = f.simulate([((2, 2, 0, 0, 2.5, 0.3), SMOOTH)], [(6.0, 3.0)], 4096)
    t = f.time(4096)
    m = t < 15
    for x, v in [(o.dn[0], o.vn[0]), (o.de[0], o.ve[0]), (o.dz[0], o.vz[0]), (o.vz[0], o.az[0])]:
        assert np.abs(np.gradient(x, t[1]) - v)[m].max() < 1e-3 * np.abs(v).max()


def test_receivers_are_independent():
    a = _bouchon(((2.4, 2.5, 1.4, 1.0), HS), receivers=[(7.0, 1.0)])
    b = _bouchon(((2.4, 2.5, 1.4, 1.0), HS), receivers=[(3.0, -2.0), (7.0, 1.0)])
    np.testing.assert_allclose(a[:, 0], b[:, 1], rtol=0, atol=1e-12 * np.abs(a).max())


def test_source_order_irrelevant():
    f = Fault((70 * D, 10 * D, 45 * D), (0, 0, 2.0), (0.1, 2.0), (HS,), (100, 100, 150.0, 150.0, 1.0))
    srcs = [((1, 1, x, y, 2.0, th), [(t0, 0), (t0 + 1, 0.5)])
            for x, y, th, t0 in [(0, 0, 0.3, 0.0), (1, 1, 1.0, 0.5), (2, -1, 4.0, 1.0), (1, -2, 2.5, 0.7)]]
    a = np.array(f.simulate(srcs, [(4.0, 2.0)], 512))
    b = np.array(f.simulate(srcs[::-1], [(4.0, 2.0)], 512))
    assert np.abs(a - b).max() < 1e-12 * np.abs(a).max()


@pytest.mark.parametrize("stf", [[(0, 0), (0, 1.0)], [(0.5, 0), (0.5, 1.0), (1.0, 1.5)], [(0.3, 2.0)]])
def test_step_slip_histories_are_finite(stf):
    """Equal consecutive times (jumps) divided by zero in v0.9 -> NaN."""
    o = _bouchon((HS,), fpars=(0.1, 3.0), n=1024, stf=stf)
    assert np.isfinite(o).all() and np.abs(o).max() > 0


def test_rupture_angle_wraps():
    """Angles outside [0, 2 pi) are equivalent to their wrapped value."""
    f = Fault((90 * D, 0, 180 * D), (0, 0, 1.0), (0.1, 2.0), (HS,), (100, 100, 150.0, 150.0, 1.0))
    a = np.array(f.simulate([((2, 4, 0, 0, 2.0, -np.pi / 2), [(0, 1.0)])], [(5.0, 1.0)], 512))
    b = np.array(f.simulate([((2, 4, 0, 0, 2.0, 1.5 * np.pi), [(0, 1.0)])], [(5.0, 1.0)], 512))
    assert np.abs(a - b).max() < 1e-12 * np.abs(a).max()


def test_input_validation():
    med = ((2.4, 2.5, 1.4, 1.0), HS)
    f = Fault((90 * D, 0, 180 * D), (0, 0, 0.5), (0.1, 2.0), med, (50, 50, 100.0, 100.0, 1.0))
    with pytest.raises(ValueError, match="free surface"):
        f.simulate([((1, 1, -1.0, 0, 0, 0), [(0, 1.0)])], [(1.0, 1.0)], 512)
    f = Fault((90 * D, 0, 180 * D), (0, 0, 1.0), (0.1, 2.0), med, (50, 50, 100.0, 100.0, 1.0))
    with pytest.raises(ValueError, match="n_samples"):
        f.simulate([((1, 1, 0, 0, 0, 0), [(0, 1.0)])], [(1.0, 1.0)], 16)
    with pytest.raises(ValueError, match="non-decreasing"):
        f.simulate([((1, 1, 0, 0, 0, 0), [(1, 0.0), (0.5, 1.0)])], [(1.0, 1.0)], 512)
    with pytest.raises(ValueError, match="thickness"):
        Fault((90 * D, 0, 0), (0, 0, 1.0), (0.1, 2.0), ((2.4, 2.5, 1.4, 0.0), HS), (50, 50, 100.0, 100.0, 1.0))
    with pytest.raises(ValueError, match="alpha > beta"):
        Fault((90 * D, 0, 0), (0, 0, 1.0), (0.1, 2.0), ((2.4, 1.0, 1.4, 0.0),), (50, 50, 100.0, 100.0, 1.0))
    with pytest.raises(ValueError, match="radians"):
        Fault((90, 0, 180), (0, 0, 1.0), (0.1, 2.0), (HS,), (50, 50, 100.0, 100.0, 1.0))


def test_api_helpers():
    f = Fault((90 * D, 0, 180 * D), (0, 0, 1.0), (0.1, 2.0), (HS,), (50, 50, 100.0, 100.0, 1.0))
    assert len(f.frequencies) == 21 and f.frequencies[-1] == pytest.approx(2.0)
    t = f.time(512)
    assert t[1] == pytest.approx(10.0 / 512) and len(t) == 512
    assert f.min_samples() == 40
    out = f.simulate([((1, 1, 0, 0, 0, 0), [(0, 1.0)])], [(1.0, 1.0), (2.0, 2.0)])
    assert out.dn.shape == (2, 64)
    dn, de, dz, vn, ve, vz, an, ae, az = out  # unpacks like 0.9
    assert dz.shape == (2, 64)
    assert grmot.__version__ == "2.2.0"


def test_derivatives_low_fmax_near_source():
    """Band-limited near-source traces have an acausal precursor at t = 0;
    velocity must still be the exact derivative of displacement (2.0 removed
    the t = 0 value from every trace, which biased velocity/acceleration)."""
    f = Fault((40 * D, 280 * D, -80 * D), (0, 0, 0.0), (1 / 48, 0.25), ((2.4, 4.25, 2.3, 2.0), HS),
              (150, 150, 160.0, 160.0, 1.0))
    src = [((6.0, 8.0, 0.0, 0.0, 2.5, 0.3), [(0, 0.0), (0.3, 0.3), (0.6, 0.7), (0.9, 1.0)])]
    o = f.simulate(src, [(0.3, 0.5)], 512, taper=0.3)
    t = f.time(512)
    for d, v in [(o.dn[0], o.vn[0]), (o.de[0], o.ve[0]), (o.dz[0], o.vz[0]), (o.vz[0], o.az[0])]:
        err = np.abs(np.gradient(d, t[1]) - v)[1:-1]   # one-sided differences at the ends
        assert err.max() < 5e-3 * np.abs(v).max()
