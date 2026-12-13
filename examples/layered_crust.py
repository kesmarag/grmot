"""A strike-slip rupture that breaks the surface, in a layered crust

The same rupture is computed in the layered model and in a homogeneous
half-space with the properties of the deep crust, to show the effect of the
shallow low-velocity layers.
"""
import matplotlib.pyplot as plt
import numpy as np

from grmot import Fault, approx_haskell, m0_to_mw

deg = np.pi / 180

crust = ((2.3, 3.0, 1.7, 1.0),      # 0-1 km    sediments
         (2.5, 4.8, 2.8, 3.0),      # 1-4 km    upper crust
         (2.7, 6.0, 3.5, 8.0),      # 4-12 km   middle crust
         (2.9, 6.7, 3.85, 0.0))     # half-space
homogeneous = ((2.9, 6.7, 3.85, 0.0),)

# Haskell rupture: 12 km down-dip x 24 km along strike, 1 m slip, 1 s rise
# time, nucleation 9 km deep near the southern end, rupture velocity 2.8 km/s.
#        L     W    dl  slip rise delay nxi  neta  vr
params = [12.0, 24.0, 1.0, 1.0, 1.0, 0.0, 3.0, 8.0, 2.8, "SS"]
sources = approx_haskell(params)[0]

receivers = [(10.0, 3.0), (4.0, 10.0)]          # north, east (km)
names = ["3 km from the trace", "10 km from the trace"]

results = {}
for label, medium in [("layered crust", crust), ("homogeneous half-space", homogeneous)]:
    fault = Fault(angles=(90 * deg, 0 * deg, 180 * deg), loc=(0.0, 0.0, 0.0),
                  fpars=(1 / 32, 1.5), medium=medium, conf=(200, 200, 200.0, 200.0, 1.0))
    if label == "layered crust":
        layers = [lay for _, lay, _ in fault.source_layers(sources)]
        print("sub-fault parts per layer:", np.bincount(layers))
    m0 = fault.seismic_moment(sources)
    print(f"{label}: M0 = {m0:.3e} N m (Mw {m0_to_mw(m0):.2f})")
    results[label] = fault.simulate(sources, receivers, 1024, taper=0.15)
    t = fault.time(1024)

fig, ax = plt.subplots(3, 2, figsize=(11, 7), sharex=True)
for r, name in enumerate(names):
    for c, (comp, lab) in enumerate([("vn", "north"), ("ve", "east"), ("vz", "up")]):
        a = ax[c, r]
        for (label, res), col in zip(results.items(), ("#c0392b", "0.4")):
            a.plot(t, 100 * getattr(res, comp)[r], color=col, lw=1.2, label=label)
        a.set_ylabel(f"v {lab} [cm/s]")
        a.axhline(0, color="0.85", lw=0.6)
    ax[0, r].set_title(name)
    ax[2, r].set_xlabel("time [s]")
ax[0, 0].legend(fontsize=8)
ax[0, 0].set_xlim(0, 20)
fig.suptitle("Surface-breaking strike-slip rupture: layered crust vs homogeneous half-space")
plt.tight_layout()
plt.savefig("layered_crust.png", dpi=110)
plt.show()
