import numpy as np
import pytest

from grmot import (amp, approx_elliptical_crack, approx_haskell, delay, diff_signals, dsigma,
                   km_to_latlon, latlon_to_km, load_seis, lp, hp, m0_to_mw, mw_to_m0)
from grmot.utils import seismic_moment

CRACK = [24.0, 60.0, 0.5, 4, 12, 8, -7, 0.6, 0, -1, 2, 2.0, "Crack"]


def test_moment_magnitude_roundtrip():
    assert m0_to_mw(mw_to_m0(6.3)) == pytest.approx(6.3)
    assert m0_to_mw(1.26e19) == pytest.approx(6.7, abs=0.01)
    assert dsigma(1e19, 10.0) == pytest.approx(7e19 / 16 / 1e3 / 1e14)


def test_delay():
    x = np.arange(10.0)
    np.testing.assert_array_equal(delay(x, 10.0, 0.3), np.r_[0, 0, 0, np.arange(7.0)])
    np.testing.assert_array_equal(delay(x, 10.0, 0.0), x)
    np.testing.assert_array_equal(delay(x, 10.0, 5.0), np.zeros(10))  # longer than the signal
    with pytest.raises(ValueError):
        delay(x, 10.0, -1)
    assert diff_signals(x, delay(x, 10.0, 0.2), 10.0, dt=1.0) == pytest.approx(0.0)


def test_amp():
    rng = np.random.default_rng(0)
    for n in (128, 129):  # odd lengths lost their last bin in 0.9
        x = rng.normal(size=n)
        np.testing.assert_allclose(amp(x, {0: 1.0, 50: 1.0}, fs=100.0), x, atol=1e-12)
        np.testing.assert_allclose(amp(x, {0: 2.0, 50: 2.0}), 2 * x, atol=1e-12)
    # frequency-dependent factor applied at the right frequency
    fs, n = 100.0, 1000
    t = np.arange(n) / fs
    s = np.sin(2 * np.pi * 10 * t)
    y = amp(s, {0: 1.0, 20: 3.0, 50: 3.0}, fs=fs)
    np.testing.assert_allclose(y, 2 * s, atol=1e-10)


def test_filters_stable_at_low_cutoff():
    fs = 200.0
    x = np.random.default_rng(1).normal(size=20000)
    y = hp(x, 0.02, fs)            # the b/a form of 0.9 is unstable here
    assert np.isfinite(y).all() and np.abs(y).max() < 10 * np.abs(x).max()
    z = lp(x, 5.0, fs, zero_phase=True)
    assert np.isfinite(z).all()


def test_latlon_roundtrip():
    lat, lon = 37.7916, 26.7048
    x, y = latlon_to_km(lat, lon)
    la, lo = km_to_latlon(x, y)
    assert la == pytest.approx(lat, abs=1e-9) and lo == pytest.approx(lon, abs=1e-9)
    x, y = latlon_to_km(lat, lon, origin=(37.8, 26.7))
    assert abs(x) < 2 and abs(y) < 2
    la, lo = km_to_latlon(x, y, origin=(37.8, 26.7))
    assert la == pytest.approx(lat, abs=1e-9) and lo == pytest.approx(lon, abs=1e-9)
    # vectorised
    xs, ys = latlon_to_km(np.array([37.0, 38.0]), np.array([26.0, 27.0]), origin=(37.5, 26.5))
    assert xs.shape == (2,)


def test_load_seis(tmp_path):
    p = tmp_path / "rec.txt"
    p.write_text("Acc\n-N\n0.0 1.0\n0.01 2.0\n\n-E\n0.0 3.0\n0.01 4.0\n")  # no trailing blank line
    d = load_seis(p)
    np.testing.assert_array_equal(d["N_Acc"], [[0.0, 1.0], [0.01, 2.0]])
    np.testing.assert_array_equal(d["E_Acc"], [[0.0, 3.0], [0.01, 4.0]])


def test_elliptical_crack_basic():
    src, m0, maxslip, ruptvel, theta, code = approx_elliptical_crack(CRACK)
    assert code == "Crack" and len(src) == int((maxslip > 0).sum())
    arr = np.array([s[0] for s in src])
    assert np.isfinite(arr).all()
    assert (arr[:, 5] >= 0).all() and (arr[:, 5] < 2 * np.pi).all()
    assert ruptvel.max() == pytest.approx(2.0, rel=0.01)  # max front speed = vr
    assert m0 == pytest.approx(seismic_moment(src))
    for (_, stf) in src:
        ts = [p[0] for p in stf]
        assert ts == sorted(ts) and ts[0] >= 0


def test_elliptical_crack_grid_independent():
    """In 0.9 the rupture velocity (and M0) depended on the grid spacing dl."""
    mw = []
    for dl in (1.0, 0.5, 0.25):
        p = list(CRACK)
        p[2] = dl
        mw.append(m0_to_mw(approx_elliptical_crack(p)[1]))
    assert max(mw) - min(mw) < 0.005


def test_elliptical_crack_nucleation_at_cell_centre():
    """Nucleation exactly at a cell centre gave 0/0 = NaN in 0.9."""
    p = list(CRACK)
    p[5], p[6], p[9], p[10] = 8.25, -7.25, 0.0, 0.0
    src = approx_elliptical_crack(p)[0]
    assert np.isfinite(np.array([s[0] for s in src])).all()


def test_rupture_directions_point_away_from_nucleation():
    src, *_ = approx_elliptical_crack(CRACK)
    nx, ny = 8 - 1, -7 + 2
    for (dl, _, x0, yc, vr, th), _ in src:
        xc = x0 + dl / 2
        if vr == 0:
            continue
        d = np.array([xc - nx, yc - ny])
        assert np.dot(d, [np.cos(th), np.sin(th)]) > 0


def test_haskell():
    p = [10.0, 20.0, 1.0, 1.5, 1.0, 0.5, 1.2, -3.0, 2.5, "H"]
    src, m0, ruptime, theta, code = approx_haskell(p)
    assert len(src) == 10 * 20
    vrs = {s[0][4] for s in src}
    assert vrs <= {0.0, 2.5}        # 0.9 used `delay` (0.5) as rupture velocity
    onsets = [s[1][0][0] for s in src]
    assert min(onsets) == pytest.approx(0.5)  # delay is applied
    assert all(s[1][-1][1] == 1.5 for s in src)
    assert m0 == pytest.approx(seismic_moment(src))
    assert np.isfinite(theta).all() and theta.max() < 2 * np.pi
