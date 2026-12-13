"""Hypothetical earthquake on the fault of the 2020 Samos (Greece) event:
an elliptical crack on a 50-degree normal fault, ground motion at Karlovasi.
"""
import os

import matplotlib.pyplot as plt
import numpy as np

from grmot import Fault, approx_elliptical_crack, latlon_to_km, m0_to_mw

deg = np.pi / 180

#      L     W    dl  D1  D2  xi  eta   K   delay nxi neta  vr   code
it = [24.0, 60.0, 0.5, 4, 12, 8, -7, 0.6, 0.0, -1, 2, 2.0, "Crack"]
sources, m0, maxslip, ruptvel, theta, code = approx_elliptical_crack(it)
print(f"{len(sources)} sub-faults, M0 = {m0:.3e} N m, Mw = {m0_to_mw(m0):.2f}")

lat_fault, lon_fault, z_fault = 37.822, 26.740, 1.0
x_fault, y_fault = latlon_to_km(lat_fault, lon_fault)

fault = Fault(
    angles=(50 * deg, 276 * deg, -90 * deg),
    loc=(x_fault, y_fault, z_fault),
    fpars=(1 / 40, 3.0),
    medium=((2.4, 3.7, 2.25, 0.5),
            (2.5, 4.6, 2.70, 0.5),
            (2.6, 5.4, 3.20, 0.0)),
    conf=(300, 300, 250, 250, 1.0),
)

receivers_db = {"KARLOVASI_SQUARE": (37.7916, 26.7048)}
names = list(receivers_db)
receivers = [latlon_to_km(*receivers_db[k]) for k in names]

# All receivers in ONE call: the source spectra are computed only once.
res = fault.simulate(sources, receivers, 2048, taper=0.1)
t = fault.time(2048)

os.makedirs("samos_hyp", exist_ok=True)
for i, name in enumerate(names):
    np.savez(f"samos_hyp/{name}_{code}.npz", t=t, m0=m0,
             **{k: getattr(res, k)[i] for k in res._fields})

k = names.index("KARLOVASI_SQUARE")
fig, ax = plt.subplots(2, 1, figsize=(10, 5), sharex=True)
ax[0].plot(t, 100 * res.dz[k], color="#3548cf", label="vertical displacement")
ax[0].set_ylabel("Displacement (cm)")
ax[1].plot(t, 100 * res.vz[k], color="#3548cf", label="vertical velocity")
ax[1].set_ylabel("Velocity (cm/s)")
ax[1].set_xlabel("Time (s)")
for a in ax:
    a.legend(loc="upper right")
fig.suptitle(f"Simulated earthquake (Mw = {m0_to_mw(m0):.2f}) - Karlovasi")
plt.tight_layout()
plt.savefig("simulated.png", dpi=110)
plt.show()
