# GRMOT - strong GRound MOTion simulations

![GRMOT logo](./images/grmot_logo.png)

GRMOT computes synthetic **displacement, velocity and acceleration**
seismograms at the free surface for kinematic finite-fault ruptures in a
**layered elastic half-space**, using the 3D discrete wavenumber method
(Bouchon 1979, 1981).  The numerical core is written in Rust and runs in
parallel on all cores; the user interface is a small Python library.
The same core, compiled to WebAssembly, powers the **[web app](webapp/)**:
earthquake scenarios on a map of Greece, computed in the web browser.

![GRMOT web app](webapp/docs/results_light.png)

**Contents:**
[Installation](#installation) ·
[Web app](#web-app) ·
[Quick start](#quick-start) ·
[Model and conventions](#model-and-conventions) ·
[Choosing the numerical parameters](#choosing-the-numerical-parameters) ·
[API reference](#api-reference) ·
[Example: Samos](#example-a-hypothetical-earthquake-near-samos-greece) ·
[Example: layered crust](#example-a-surface-breaking-rupture-in-a-layered-crust) ·
[Method and references](#method-and-references) ·
[Citation](#citation)

---

## Installation

GRMOT needs Python >= 3.9 and NumPy, SciPy and pyproj (installed
automatically).  A single wheel (`abi3`) works with every Python version
>= 3.9 on x86-64 GNU/Linux:

```bash
pip install https://github.com/kesmarag/grmot/raw/main/target/wheels/grmot-2.2.0-cp39-abi3-manylinux2014_x86_64.manylinux_2_17_x86_64.whl
```

(or `pip install` the downloaded `.whl` file).

**From source** (any platform with a Rust toolchain, https://rustup.rs):

```bash
pip install maturin
git clone https://github.com/kesmarag/grmot && cd grmot
maturin build --release          # the wheel is written to target/wheels/
pip install target/wheels/grmot-*.whl
```

### In a container (Podman or Docker)

The repository contains a `Dockerfile` (Rocky Linux 9, Python 3.12, Rust)
that compiles GRMOT for a chosen CPU and installs it:

```bash
./podman_build.sh     # build the image "grmot"; set MARCH at the top of the script
./podman_run.sh       # shell in the container; ./workspace on the host = /workspace inside
```

(The web app has its own image, built and served by `webapp/podman_build.sh`
and `webapp/podman_run.sh`: see [Web app](#web-app).)

`MARCH` is the CPU the Rust core is compiled for: `ivybridge` (Xeon E5 v2,
no AVX2), `znver4` (AMD EPYC 9004), `x86-64-v3` (newer CPUs with AVX2) or
`x86-64-v2` (runs everywhere, a little slower).  Build on each machine with
its own `MARCH` (an image for `znver4` does not run on the Xeon E5 v2); the
image can be built on any machine.  The tests run while the image is built
when the build machine can execute code for `MARCH`, and are skipped with a
message otherwise (run them later with `pytest /grmot/tests`).
Inside the container the sources are in `/grmot`; run your scripts from
`/workspace` (not from `/grmot`: there Python would import the source folder
`grmot/` instead of the installed, compiled package), e.g.

```bash
python /grmot/examples/bouchon_1979.py    # writes bouchon_1979.png to ./workspace on the host
```

With Docker Compose: `docker compose run --rm grmot` (the CPU is set by
`MARCH` in `compose.yaml`).  Figures are saved to files in the container
(`MPLBACKEND=Agg`); `RAYON_NUM_THREADS=k` limits the number of threads.

### Tests

Run the tests with `pip install pytest && pytest tests` (from a directory
where the installed package, not the source tree, is imported, e.g.
`cd /tmp && pytest /path/to/grmot/tests`).

## Web app

`webapp/` is a static web site that runs GRMOT in the visitor's browser
(WebAssembly, in Web Workers): pick a fault of the Greek Database of
Seismogenic Sources (GreDaSS) or draw one, choose a 1D velocity model, add
stations or a grid, and get waveforms, peak values and the field of
permanent displacement.  Build and serve it with Podman:

```bash
cd webapp
./podman_build.sh      # GRMOT -> WebAssembly in a Rust container + nginx image "grmot-webapp"
./podman_run.sh        # http://<this machine>:8000
```

or copy the folder `webapp/web/` to any static host.  Details:
[webapp/README.md](webapp/README.md).

## Quick start

The final example (Fig. 6) of Bouchon (1979): a vertical strike-slip fault in
a 1-km layer over a half-space ([`examples/bouchon_1979.py`](examples/bouchon_1979.py)).

```python
import numpy as np
import matplotlib.pyplot as plt
from grmot import Fault

deg = np.pi / 180

fault = Fault(
    angles=(90 * deg, 0 * deg, 180 * deg),    # dip, strike, rake  (radians)
    loc=(5.0, 0.0, 1.0),                      # reference point: north, east, depth (km)
    fpars=(1 / 10, 5.0),                      # df (Hz), fmax (Hz)  ->  T = 1/df = 10 s
    medium=((2.4, 2.5, 1.4, 1.0),             # layer:      rho, alpha, beta, thickness
            (2.8, 5.0, 2.8, 0.0)),            # half-space: rho, alpha, beta, (ignored)
    conf=(300, 300, 200.0, 200.0, 1.0),       # max_nx, max_ny, Lx, Ly, decay
)

# one 3 km x 10 km sub-fault, rupture at 2 km/s along strike, 1 m of slip at t = 0
sources = [((3.0, 10.0, 0.0, 0.0, 2.0, 270 * deg), [(0.0, 1.0)])]
receivers = [(7.0, 1.0)]                      # north, east (km)

res = fault.simulate(sources, receivers, 8192)
t = fault.time(8192)                          # t = arange(N) / (df N)

plt.plot(t, 100 * res.dz[0])                  # vertical displacement (cm), positive up
plt.show()
```

![Bouchon 1979 example](./images/bouchon_1979.png)

`res` is a named tuple `(dn, de, dz, vn, ve, vz, an, ae, az)` - displacement
(m), velocity (m/s) and acceleration (m/s²) in the north, east and vertical
(up) directions - each an array of shape `(n_receivers, n_samples)`.  It
unpacks like the 0.9 output: `dn, de, dz, vn, ve, vz, an, ae, az = res`.

## Model and conventions

### Units and axes

| quantity | unit |
|---|---|
| distances, coordinates, thicknesses | km |
| velocities (alpha, beta, rupture velocity) | km/s |
| density | g/cm³ |
| slip | m (output displacement in m) |
| time | s |
| angles | **radians** |

Cartesian axes: **x = north, y = east, z = down** (depth).  The vertical
output components (`dz`, `vz`, `az`) are positive **up**.

### Fault orientation

`angles = (dip, strike, rake)` follow Aki & Richards: strike clockwise from
north, the fault dips to the right of the strike direction, rake measured in
the fault plane from the strike direction (0 left-lateral, 90 reverse,
180 right-lateral, -90 normal).  All sub-faults share this mechanism.

### Fault plane coordinates

`loc = (x0, y0, z0)` is a **reference point** on the fault plane (normally
the centre of its upper edge).  Positions on the plane are given by two
coordinates measured from it:

* **xi** - along the **down-dip** direction;
* **eta** - along the **anti-strike** direction (opposite to strike).

![fault plane coordinates](./images/img1_grmot.jpg)

`Fault.frame` returns the unit vectors of these axes (and of the fault
normal) in (north, east, down) coordinates.

### Sub-faults and slip histories

A rupture is a list of rectangular sub-faults (rectangle ABCD above):

```python
((L, W, xi, eta, vr, theta), [(t0, s0), (t1, s1), ...])
```

| entry | meaning |
|---|---|
| `L` | extent along dip (km) |
| `W` | extent along strike (km) |
| `xi` | down-dip coordinate of the sub-fault's **upper edge** (km) |
| `eta` | anti-strike coordinate of the sub-fault's **centre** (km) |
| `vr` | rupture velocity inside the sub-fault (km/s); `0` = the whole sub-fault slips at once |
| `theta` | direction of rupture propagation inside the sub-fault (rad), from the down-dip axis towards the anti-strike axis: 0 down-dip, π/2 anti-strike, π up-dip, 3π/2 along strike |
| `[(t, s), ...]` | slip history: piecewise linear, zero before the first point, constant after the last; times non-decreasing (equal times = jump) |

So the sub-fault covers `xi ... xi+L` and `eta-W/2 ... eta+W/2`.  It may
lie in any layer; if it crosses an interface it is split there automatically
and each part radiates with the elastic constants of its own layer, with the
rupture timing continuous across the cut (`fault.source_layers(sources)`
shows the split).  The
rupture starts at the corner from which `theta` points away and sweeps the
sub-fault as a planar front with speed `vr`; the slip history is the one of
that starting corner, delayed at every other point by the front's travel
time.

![rupture inside a sub-fault](./images/rupture.jpg)

### Layered medium

```python
medium = ((rho_1, alpha_1, beta_1, h_1),     # top layer
          (rho_2, alpha_2, beta_2, h_2),
          ...,
          (rho_n, alpha_n, beta_n, 0))       # half-space (thickness ignored)
```

Any number of layers is allowed, including none (`medium = ((rho, alpha,
beta, 0),)` is a homogeneous half-space).

![media](./images/img3_grmot.png)

**Sources may lie in any layer** (and in the half-space), from the free
surface down; only parts above the surface (depth < 0) are rejected.  A
point exactly on an interface belongs to the layer below.  Because the
source is a slip (displacement discontinuity), its seismic moment is
`mu * slip * area` with the rigidity `mu = rho * beta^2` of the layer it is
in; `fault.seismic_moment(sources)` computes it.  (GRMOT 1.x and 0.9 required
all sources to be in the half-space.)

### Time axis

The traces have `n_samples` samples with `dt = 1 / (df * n_samples)`; the
time window is `T = 1/df`.  Use `fault.time(n_samples)` (not
`linspace(0, T, n_samples)`, which is off by one sample).  The traces are
shifted so that they start at zero (this removes the static offset that
wraps around from the end of the window).

## Choosing the numerical parameters

| parameter | role | guideline |
|---|---|---|
| `df` | frequency step; window `T = 1/df` | `T` longer than the last arrival you need plus the source duration. |
| `fmax` | highest frequency | Content above `fmax` is cut. Make the slip histories smooth enough, or use `taper=`. |
| `Lx`, `Ly` | spatial period: the source is implicitly repeated every `Lx`, `Ly` km | `L >= r_max + alpha_max * T` (r_max = largest source-receiver distance), so that waves from the repeated sources arrive after the window. |
| `max_nx`, `max_ny` | caps of the wavenumber count (`2n+1` per direction) | At frequency f GRMOT uses `n = min(max_n, L * kmax / 2pi)` (see `vmin`, `kmin`). Check `fault.grid_sizes`: if the cap is reached at high frequencies, increase it (cost grows like n²). |
| `vmin`, `kmin` | wavenumber range: `kmax = max(kmin, 4 w / vmin)` | Defaults: `vmin` = slowest P velocity of the model (covers the S waves of the slowest layer about twice), `kmin` = 6 rad/km. For sources shallower than ~1 km raise `kmin` to about `5 / depth` if the near field matters. `vmin = alpha_halfspace` reproduces the 1.x grids. |
| `decay` | imaginary frequency `w_I = pi * df * decay` (damps the wrap-around) | 1 is standard; larger values damp more but amplify numerical noise at late times. |
| `n_samples` | output samples | At least `fault.min_samples()` = `2 * fmax/df`; more samples = finer `dt` (interpolation of the same spectrum). |
| `taper` | cosine roll-off of the spectra over the top fraction of `[0, fmax]` | 0 (default) = hard cut; 0.1-0.2 removes the Gibbs ringing that grows towards the end of the traces when the slip histories are short. |

**Cost and memory.**  The layered-medium response is computed for every
frequency and wavenumber the first time a layer receives sources (or with
`fault.precompute()`), and kept: about 80 bytes x `(nx+1)(ny+1)` per
frequency for the half-space and twice that for each other layer that
holds sources (`fault.cache_bytes`).  Repeated calls to `simulate` with the
same `Fault` reuse it.  The cost of `simulate` is proportional to
`n_frequencies x n_wavenumbers x (n_subfault_parts + n_receivers)`; parts
inside layers cost about twice as much as parts in the half-space (they
radiate both up- and down-going waves).  **Pass all receivers in one call**: the source
spectra are then computed once.  The computation uses all cores; set the
environment variable `RAYON_NUM_THREADS=k` (before importing grmot) to use
`k` threads.

## API reference

### `Fault(angles, loc, fpars, medium, conf, kmin=6.0, vmin=None)`

Planar fault in a layered half-space; see
[Model and conventions](#model-and-conventions) and
[Choosing the numerical parameters](#choosing-the-numerical-parameters) for
the arguments.  The constructor validates the input.

| method / attribute | description |
|---|---|
| `simulate(sources, receivers, n_samples=None, taper=0.0)` | Seismograms (named tuple `Seismograms` of 9 arrays `(n_receivers, n_samples)`). `receivers` = list of `(north, east)` km. `n_samples` defaults to the smallest valid power of two. |
| `time(n_samples)` | Sample times (s). |
| `min_samples()` | Smallest valid `n_samples`. |
| `frequencies` | Frequencies used (Hz). |
| `grid_sizes` | `(nx, ny)` per frequency. |
| `seismic_moment(sources)` | Seismic moment (N m) with the rigidity of each layer. |
| `source_layers(sources)` | How the sub-faults are split at interfaces: `(source index, layer, down-dip length)` per part. |
| `precompute(layers=None)` | Compute the medium response for the given source layers now (default: all). |
| `z_halfspace`, `interfaces` | Depth of the top of the half-space; depths of all interfaces (km). |
| `cache_bytes`, `cached_layers` | Memory used by the cached medium response, and for which layers. |
| `frame` | 3x3 array, columns = unit vectors of the down-dip, anti-strike and normal directions (north, east, down). |
| `subfault_center(source)` | (north, east, depth) of the centre of a sub-fault. |

### Rupture models

#### `approx_elliptical_crack(params, mu=MU_DEFAULT)`

Elliptical crack of Burridge & Willis (1969) approximated with square
sub-faults.  The rupture nucleates inside the ellipse and grows
self-similarly: at time t the ruptured area is an ellipse with semi-axes
`(vx t, vy t)` whose centre moves from the nucleation point to the crack
centre, reaching the full crack at `tf = D1/vx`.  The slip grows as
`K sqrt(t² - (dxi/vx)² - (deta/vy)²)` until `tf`.  `vx` is set so that the
fastest point of the front (along eta) moves at `vr`.

`params = [L, W, dl, D1, D2, xi, eta, K, delay, nxi, neta, vr, code]`

| | |
|---|---|
| `L`, `W` | fault size along dip and along strike (km); the fault covers `xi in [0, L]`, `eta in [-W/2, W/2]` |
| `dl` | sub-fault size (km) |
| `D1`, `D2` | crack semi-axes along xi and eta (km) |
| `xi`, `eta` | crack centre (km) |
| `K` | slip scale factor (m/s) |
| `delay` | time added to all rupture times (s) |
| `nxi`, `neta` | nucleation point **relative to the crack centre** (km), inside the ellipse |
| `vr` | maximum rupture-front speed (km/s) |
| `code` | label, returned unchanged |

Returns `(sources, m0, maxslip, ruptvel, theta0, code)`: the sub-faults, the
seismic moment (N m, with a uniform shear modulus `mu`, default 3.11e10 Pa;
use `fault.seismic_moment(sources)` for the moment with the rigidity of each
layer), and
`(R, C)` grids of final slip (m), apparent rupture velocity (km/s) and
rupture direction (rad).

![elliptical crack](./images/efault.png)

The white dot is the nucleation point.

#### `approx_haskell(params, mu=MU_DEFAULT)`

Uniform slip with a linear ramp of fixed rise time, spreading at constant
speed (circular front) from a nucleation point.

`params = [L, W, dl, slip, risetime, delay, nxi, neta, vr, code]` - fault
size, sub-fault size (km), slip (m), rise time (s), delay (s), nucleation
point relative to the fault centre `(L/2, 0)` (km), rupture velocity (km/s),
label.  Returns `(sources, m0, ruptime, theta0, code)`.

#### `seismic_moment(sources, mu=MU_DEFAULT)`

Seismic moment (N m) of any list of sub-faults (final slip x area x mu).

### Magnitudes and scaling relations

| function | |
|---|---|
| `m0_to_mw(m0)`, `mw_to_m0(mw)` | moment (N m) <-> moment magnitude (Hanks & Kanamori 1979) |
| `dsigma(m0, r)` | stress drop (bar) of a circular crack of radius `r` km (Eshelby 1957) |
| `emp_nf_l(mw)`, `emp_nf_a(mw)` | rupture length (km) / area (km²) of normal faults, Wells & Coppersmith (1994) |
| `emp_cc_r(mw)` | radius (km) of an equivalent circular crack, `10**(-2.58 + 0.5 Mw) / 2` |

### Coordinates

`latlon_to_km(lat, lon, origin=None)` -> `(x_north, y_east)` km, and the
inverse `km_to_latlon(x, y, origin=None)`.  With `origin=(lat0, lon0)` a
transverse Mercator projection centred on the origin is used (recommended).
Without it the 0.9 convention is kept (UTM zone 34, origin 35.34 N,
25.13 E), which is convenient around Crete but about 0.3 % long east of
25 E.  Both accept arrays.

### Signal processing

| function | |
|---|---|
| `lp(x, cutoff, fs, order=5, zero_phase=False)` | Butterworth low-pass (second-order sections) |
| `hp(x, cutoff, fs, order=5, zero_phase=False)` | Butterworth high-pass |
| `amp(x, d, fs=None)` | apply a frequency-dependent factor `d = {f_Hz: factor}` (linear interpolation, constant outside); without `fs` the largest key is taken as the Nyquist frequency (0.9 behaviour) |
| `delay(x, fs, dt)` | delay by `dt` s (nearest sample), zero-filled |
| `diff_signals(x1, x2, fs, dt=1.0, n=16)` | smallest L2 difference when either signal is delayed by 0...dt/2 |
| `load_seis(filename)` | read a text file with `Acc`/`Vel`/`Dis` blocks and `-X` component headers into `{'X_Acc': array(n, 2), ...}` |

### The Rust core (Rust programs, WebAssembly)

The engine is also an ordinary Rust library.  Without its default feature
`python` (the PyO3 bindings) it builds for any Rust target, including
WebAssembly - that is how the [web app](webapp/) runs GRMOT in the browser:

```toml
[dependencies]
grmot = { path = "../grmot", default-features = false }   # library name: _core
```

```rust
use _core::fault::{FaultModel, SubFault};
let model = FaultModel::new(angles, loc, (df, fmax), &medium, conf, kmin, None)?;
let traces = model.simulate(&sources, &receivers, n_samples, taper)?;   // n_rec x 9 x n_samples
```

`simulate` = `spectra` (displacement spectra at every frequency of the model)
+ `synthesize` (inverse FFT).  The frequencies are independent: several
workers (threads, processes, Web Workers) can each `keep_frequencies(&[k, ...])`
of their own model, compute its `spectra` with their own memory, and the
pieces, put back in order, give exactly (bit for bit) the result of
`simulate`.

## Example: a hypothetical earthquake near Samos, Greece

A hypothetical event on the fault of the 2020 Samos earthquake (an elliptical
crack on a 50° normal fault) and its ground motion at the main square of
Karlovasi ([`examples/samos_crack.py`](examples/samos_crack.py); a few
minutes on two cores).

![map](./images/map_samos.png)

```python
import numpy as np
from grmot import Fault, approx_elliptical_crack, latlon_to_km, m0_to_mw

deg = np.pi / 180
#      L     W    dl  D1  D2  xi  eta   K   delay nxi neta  vr   code
it = [24.0, 60.0, 0.5, 4, 12, 8, -7, 0.6, 0.0, -1, 2, 2.0, "Crack"]
sources, m0, maxslip, ruptvel, theta, code = approx_elliptical_crack(it)

x_fault, y_fault = latlon_to_km(37.822, 26.740)
fault = Fault(angles=(50 * deg, 276 * deg, -90 * deg),
              loc=(x_fault, y_fault, 1.0),
              fpars=(1 / 40, 3.0),
              medium=((2.4, 3.7, 2.25, 0.5),
                      (2.5, 4.6, 2.70, 0.5),
                      (2.6, 5.4, 3.20, 0.0)),
              conf=(300, 300, 250, 250, 1.0))

receivers = [latlon_to_km(37.7916, 26.7048)]          # Karlovasi square
res = fault.simulate(sources, receivers, 2048, taper=0.1)
t = fault.time(2048)
print(f"Mw = {m0_to_mw(m0):.2f}, PGV(vertical) = {100*abs(res.vz[0]).max():.1f} cm/s")
```

![simulated](./images/simulated.png)

## Example: a surface-breaking rupture in a layered crust

New in 2.0: a vertical strike-slip rupture from the surface down to 12 km
through a sediment layer, the upper and the middle crust
([`examples/layered_crust.py`](examples/layered_crust.py), about a minute).
The same slip model in a homogeneous half-space with the properties of the
deep crust is shown for comparison: the shallow low-velocity layers lower
the seismic moment (smaller rigidity) but amplify and lengthen the ground
motion.

```python
crust = ((2.3, 3.0, 1.7, 1.0),      # 0-1 km    sediments
         (2.5, 4.8, 2.8, 3.0),      # 1-4 km    upper crust
         (2.7, 6.0, 3.5, 8.0),      # 4-12 km   middle crust
         (2.9, 6.7, 3.85, 0.0))     # half-space
sources = approx_haskell([12.0, 24.0, 1.0, 1.0, 1.0, 0.0, 3.0, 8.0, 2.8, "SS"])[0]
fault = Fault((90 * deg, 0, 180 * deg), (0.0, 0.0, 0.0), (1 / 32, 1.5), crust,
              (200, 200, 200.0, 200.0, 1.0))
print(fault.seismic_moment(sources))          # rigidity of each layer
res = fault.simulate(sources, [(10.0, 3.0), (4.0, 10.0)], 1024, taper=0.15)
```


## Method and references

For each frequency of a complex frequency grid `w = 2 pi f - i pi df decay`
and each horizontal wavenumber of the grid `(2 pi n/Lx, 2 pi m/Ly)`, GRMOT

1. computes the up- and down-going P, SV and SH plane-wave potentials
   radiated by each sub-fault in its own layer (moment-tensor radiation,
   analytic integration of the phase over the rectangle including the
   rupture delay);
2. propagates them to the free surface with generalized
   reflection/transmission coefficients: the reflectivity of the layers
   above the source (built from the free surface down) and of those below it
   (built from the half-space up) give all reverberations to every order;
   the recursion is stable for any number and thickness of layers;
3. sums the plane waves at the receivers, applies the inverse FFT (scaled by
   `df`) and removes the artificial damping.

* Bouchon, M. (1979). Discrete wave number representation of elastic wave
  fields in three-space dimensions. *JGR* 84(B7), 3609-3614.
* Bouchon, M. (1981). A simple method to calculate Green's functions for
  elastic layered media. *BSSA* 71(4), 959-971.
* Burridge, R. & Willis, J. R. (1969). The self-similar problem of the
  expanding elliptical crack in an anisotropic solid. *Proc. Camb. Phil.
  Soc.* 66, 443-468.
* Chen, X. (1993). A systematic and efficient method of computing normal
  modes for multilayered half-space. *GJI* 115, 391-409.
* Kennett, B. L. N. (1983). *Seismic Wave Propagation in Stratified Media.*
  Cambridge University Press.
* Okada, Y. (1985). Surface deformation due to shear and tensile faults in a
  half-space. *BSSA* 75(4), 1135-1154.
* Aki, K. & Richards, P. G. (2002). *Quantitative Seismology*, 2nd ed.

## Citation

[![DOI](https://zenodo.org/badge/527664867.svg)](https://doi.org/10.5281/zenodo.14900909)

If you use GRMOT in your research, please cite it:

```bibtex
@software{Smaragdakis_GrMot,
  author  = {Smaragdakis, Costas},
  doi     = {10.5281/zenodo.14900909},
  title   = {{GrMot}},
  url     = {https://github.com/kesmarag/grmot},
  version = {v2.2.0},
  year    = {2026}
}
```

## License

GRMOT is free software distributed under the GNU General Public License v3,
in the hope that it will be useful, but without any warranty.

## Acknowledgements

I would like to acknowledge Professor Apostolos Papageorgiou for his guidance
and valuable advice.
