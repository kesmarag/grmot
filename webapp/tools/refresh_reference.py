"""Recompute the native-GRMOT traces of webapp/tests/reference.json.

    python webapp/tools/refresh_reference.py        # needs the grmot Python package

reference.json holds, for each test scenario, the inputs the scenario engine
must produce (numerical settings, sub-faults, receivers, peak values - computed
once with the original Python engine and kept as fixed expectations) and the
traces of the native GRMOT core for those inputs.  After a change of the Rust
core, run this script to recompute the traces with the installed grmot; then
`npm test` (in webapp/) checks the WebAssembly build against them.
"""
import json
import pathlib

import numpy as np

import grmot

REF = pathlib.Path(__file__).resolve().parent.parent / "tests" / "reference.json"


def main():
    ref = json.loads(REF.read_text())
    for c in ref["cases"]:
        m = c["model"]
        fault = grmot.Fault(m["angles"], m["loc"], (m["df"], m["fmax"]), m["medium"],
                            (m["max_nx"], m["max_ny"], m["Lx"], m["Ly"], m["decay"]),
                            kmin=m["kmin"], vmin=m["vmin"])
        sources = [(tuple(g), [tuple(p) for p in stf]) for g, stf in c["sources"]]
        res = fault.simulate(sources, [tuple(r) for r in c["receivers"]], c["n_samples"], taper=c["taper"])
        nkeep = len(c["result"]["t"])  # the traces are kept up to t_out
        new = {k: np.asarray(getattr(res, k))[:, :nkeep] for k in res._fields}
        old = {k: np.asarray(v) for k, v in c["raw"].items()}
        diff = max(float(np.abs(new[k] - old[k]).max() / max(np.abs(old[k]).max(), 1e-30)) for k in new)
        print(f"{c['name']}: max change relative to the peak {diff:.1e}")
        c["raw"] = {k: v.tolist() for k, v in new.items()}
    ref["grmot"] = grmot.__version__
    REF.write_text(json.dumps(ref))
    print("wrote", REF)


if __name__ == "__main__":
    main()
