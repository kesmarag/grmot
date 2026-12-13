"""Final example (Fig. 6) of Bouchon (1979), JGR 84(B7): a vertical
strike-slip fault in a 1-km layer over a half-space, receiver 7 km away.
"""
import matplotlib.pyplot as plt
import numpy as np

from grmot import Fault

deg = np.pi / 180

# Fault: vertical (dip 90), striking north, right-lateral (rake 180).
# Reference point = centre of the upper edge, 1 km deep.
fault = Fault(
    angles=(90 * deg, 0 * deg, 180 * deg),
    loc=(5.0, 0.0, 1.0),                       # north, east, depth [km]
    fpars=(1 / 10, 5.0),                       # df = 0.1 Hz (T = 10 s), fmax = 5 Hz
    medium=((2.4, 2.5, 1.4, 1.0),              # layer: rho, alpha, beta, h
            (2.8, 5.0, 2.8, 0.0)),             # half-space
    conf=(300, 300, 200.0, 200.0, 1.0),        # max_nx, max_ny, Lx, Ly, decay
)

# One sub-fault, 3 km down-dip x 10 km along strike, rupture at 2 km/s
# propagating along strike (theta = 270 deg), 1 m of instantaneous slip.
sources = [((3.0, 10.0, 0.0, 0.0, 2.0, 270 * deg), [(0.0, 1.0)])]
receivers = [(7.0, 1.0)]

n = 8192
res = fault.simulate(sources, receivers, n)
t = fault.time(n)

fig, axes = plt.subplots(3, 1, figsize=(8, 7), sharex=True)
for ax, trace, name in zip(axes, (res.de, res.dn, res.dz), ("East", "North", "Vertical (up)")):
    ax.plot(t, 100 * trace[0], "k")
    ax.set_ylabel(f"{name}\n[cm]")
    ax.axhline(0, color="0.8", lw=0.6)
axes[-1].set_xlabel("time [s]")
axes[0].set_title("Bouchon (1979), Fig. 6 - displacement at the receiver")
plt.tight_layout()
plt.savefig("bouchon_1979.png", dpi=120)
plt.show()
