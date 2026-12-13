# GRMOT web app

Strong ground motion scenarios on a map of Greece, computed **in the web
browser** with GRMOT (the core of this repository, compiled to WebAssembly).

It is a **static web site**: no server-side code, no database, no login.
The computations run in Web Workers on each visitor's own computer, so the
site can be open to everyone and hosted anywhere static files can (the
container below, GitHub Pages, a university web server).

* the **Greek Database of Seismogenic Sources (GreDaSS 3.0.0)** is built in:
  click an individual source to use it as a scenario, or pick a segment of a
  composite source; or **draw your own fault**;
* **1D velocity models** for Greece from the literature, editable;
* **stations** anywhere, including on top of the fault (near-fault settings
  are chosen automatically), and **maps** of PGV, PGA, PGD and static
  displacement on a grid of points;
* displacement, velocity and acceleration waveforms, peak values, static
  offsets, Rrup / Rjb, and a zip download (`results.npz`, CSV, the scenario).

Defaults: the map shows the GreDaSS individual sources (the composite,
debated and subduction sources can be switched on in the layer control),
quality "fast", waveforms in displacement, grid maps of the static
displacement field (vertical in colour, horizontal as arrows).

![results](docs/results_light.png)

![grid map](docs/grid_map.png)

## Build and run (Podman)

```bash
cd webapp
./podman_build.sh      # image "grmot-webapp": GRMOT -> WebAssembly (Rust container) + nginx
./podman_run.sh        # serves it on port 8000, in the background, restarted if it stops
```

Open `http://<this machine>:8000`.  For other computers open the port:

```bash
sudo firewall-cmd --permanent --add-port=8000/tcp && sudo firewall-cmd --reload
```

* `./podman_run.sh -f`: in the foreground (Ctrl-C stops it);
  `podman stop grmot-webapp` stops the background one, `podman logs -f
  grmot-webapp` shows its log;
* `PORT=8080 ./podman_run.sh`: another port; `BIND=127.0.0.1 ./podman_run.sh`:
  only this machine;
* with Docker Compose / podman-compose: `podman compose -f webapp/compose.yaml up -d`.

The server only sends files (about 4 MB per visitor, compressed less), so
the site can be open to everyone: nobody runs anything on the server.  From
outside the institution's network the firewall of the institution may still
block the port.

The image is the same for every CPU (WebAssembly; there is no `MARCH`).
`podman_build.sh` also copies the new `grmot.wasm` to `web/`, so that the
folder `web/` stays ready for any static host.

## Other ways to publish it

The folder **`web/`** is the whole site (with a built `grmot.wasm`); copy its
contents to any static host:

* **your own web pages** (e.g. users.ntua.gr): into a subfolder such as
  `grmot/` - all links are relative; open it as `.../grmot/` (with the slash);
* **GitHub Pages**: push `web/` to a `gh-pages` branch, or use a workflow;
* quick local test without a container: `./serve.sh`, then
  `http://localhost:8000` (the page must be served over http, not opened as a
  file).

No server configuration is needed (no special headers: the workers do not
share memory).  The map tiles come from OpenStreetMap / OpenTopoMap, whose
usage policies allow light use with attribution (shown); for a heavily used
site, switch to a tile provider with a plan (one line in `web/app.js`).

## How it works

```
 page (web/app.js)          web/js/scenario.js        Web Workers (web/js/worker.js), each
 map, panels      ------>   geometry, settings, ----> with its own GRMOT (grmot.wasm):
 results                    sub-faults, Mw              1. spectra, one frequency at a time
                                                        2. seismograms + PGA/PGV/statics
                                                           for a share of the receivers
```

* `wasm/` - a thin C-ABI layer (`wasm/src/lib.rs`, no wasm-bindgen) over
  the GRMOT core of this repository (`../src`, built without its Python
  bindings: `default-features = false`).  `web/js/grmot.js` loads it and
  encodes / decodes its inputs.  The same Rust code is the Python package's
  core, so the web app and `grmot` in Python give the same results.
* `web/js/scenario.js` - the scenario engine: fault geometry, transverse
  Mercator projection (as `grmot.latlon_to_km`), automatic numerical settings
  (window, spatial period, wavenumbers for near-fault stations), sub-faults
  and rupture front, scaling to Mw with the rigidity of each layer, ground
  motion measures.
* `web/js/runner.js` - the pool of workers.  The frequencies are handed out
  one at a time, the most expensive first, so that all workers finish
  together (`FaultModel::keep_frequencies` + `spectra` in the core); then the
  receivers are shared out for the inverse FFT (`synthesize`).  Each worker
  has its own memory.  The number of workers is the number of CPU cores
  minus one, reduced if the scenario needs much memory (shown under the Run
  button); they are terminated after each run, which frees their memory.

### Automatic numerical settings

| setting | rule |
|---|---|
| output window | rupture duration + farthest distance / (0.9 x average Vs of the top 3 km) + 8 s |
| computed window `T = 1/df` | 1.5 x the output window; only the output window is shown (the end of a DWN window carries amplified numerical errors) |
| spatial period `Lx = Ly` | farthest horizontal source-station distance + crustal Vp x output window (Bouchon's criterion) |
| wavenumbers | `kmax = max(kmin, 4 w / Vp_min)` with `kmin = max(6, 7 / d)` rad/km, `d` = closest station-fault distance, floored at 2 / 1 / 0.5 km for quality fast / normal / fine |
| sub-faults | rectangles of about 2 / 1 / 0.5 km (fast / normal / fine), at most 150 / 400 / 1200; parts in different layers are split by GRMOT |
| spectral taper | cosine roll-off over the top 30 % of [0, fmax] |

Results are low-pass filtered at about `0.85 fmax`; peak accelerations in
particular depend on `fmax` (deterministic, low-frequency ground motion).

### Speed and accuracy

| | native GRMOT (1 thread) | WebAssembly (1 worker) |
|---|---|---|
| Aigion fault, layered model (14 layers), fmax 0.3 Hz | 31.6 s | 40.7 s |
| GRIS070, 3x3 grid + station, fmax 0.25 Hz | 6.5 s | 8.4 s |

WebAssembly (with SIMD) is ~1.3x slower than native code per core; with N
workers the time drops ~N-fold.  The results agree with native GRMOT to
better than 1e-6 of the peak values (round-off: WebAssembly has its own
implementation of exp, sin, cos).

### Limits

* a browser gives one worker at most 4 GB: very fine scenarios (high fmax,
  quality "fine", many layers crossed by the fault) can exceed that - the
  estimate warns;
* the tab must stay open while a run is computed; runs are kept in the tab
  until it is closed or reloaded - download the zip to keep the results;
* 1D medium, no attenuation (Q), planar fault, band-limited results.
* Browsers: WebAssembly SIMD and module workers - Chrome/Edge 91+,
  Firefox 114+, Safari 16.4+.

## Velocity models (`web/data/models.json`)

| key | model | reference |
|---|---|---|
| `novotny2001` | western Greece / Aegean, model MF (6 layers, Moho 33 km) | Novotny, Zahradnik & Tselentis (2001), BSSA 91(4), 875-879, Table 2 |
| `papazachos2001` | Athens / central Greece (5 layers) | Papazachos, Karakostas, Karakaisis & Papaioannou (2001), Bull. Geol. Soc. Greece 34(4), 1581-1586, Table 1 |
| `noble2025` | western Corinth rift (gradients sampled in 0.5 km layers) | Noble, Gesret, Lyon-Caen & Deschamps (2025), arXiv:2506.16222, Table 1 |
| `samos_grmot` | the medium of the GRMOT Samos example | this repository |
| `halfspace` | homogeneous crust, Vp 6.0, Vp/Vs 1.73 | - |

Where a publication gives no density it was computed from Vp with Brocher
(2005).  Other defaults: rise time `2.03e-9 M0^(1/3)` (M0 in dyne-cm,
Somerville et al. 1999), rupture velocity 0.8 Vs at the hypocentre depth,
default Mw of a composite-source segment from its area (Wells & Coppersmith
1994).

## Development

```bash
./build_wasm.sh                          # grmot.wasm with Rust on this machine (or ./podman_build.sh)
npm test                                 # Node.js >= 18: tests/test_core.mjs, tests/test_scenario.mjs
python tools/refresh_reference.py        # after a change of the core: native traces for the tests
python tools/gredass_kmz.py GreDaSS_X.kmz   # a new GreDaSS release -> web/data/gredass.geojson
```

* `tests/test_core.mjs`: WebAssembly GRMOT against native GRMOT for two
  scenarios; the work split among workers equals one call bit for bit;
* `tests/test_scenario.mjs`: the scenario engine against fixed expectations
  (projection, numerical settings, sub-faults, Mw, peak values, statics).

```
webapp/
  Dockerfile, nginx.conf, podman_build.sh, podman_run.sh, compose.yaml
  wasm/          Rust: the WebAssembly layer over ../src
  web/           the site: index.html, style.css, app.js, grmot.wasm,
                 js/ (grmot, geo, scenario, runner, worker, zip), data/, vendor/
  tests/, tools/, docs/
```

## Credits and licences

* GRMOT and its web app: (c) Costas Smaragdakis, GPL-3.0 (see `../LICENSE`).
* Fault data: GreDaSS Working Group (2025), The Greek Database of
  Seismogenic Sources (GreDaSS), version 3.0.0,
  https://doi.org/10.15160/unife/gredass/0300 - CC BY 4.0
  (`web/data/ATTRIBUTION.md`).
* Leaflet (BSD-2-Clause), Plotly.js (MIT), Inter (SIL OFL 1.1): in
  `web/vendor/` with their licences.
* Map tiles: (c) OpenStreetMap contributors; OpenTopoMap (CC-BY-SA).
