"""Okada (1985) point-source surface displacements (independent analytical reference).
Okada frame: x along strike, y = left of strike (z up), source at depth d.
Inputs: pot_ss, pot_ds = slip*area (strike-slip, dip-slip potency). Returns ux, uy, uz (z up)."""
import numpy as np
def okada_point(x, y, d, dip, pot_ss, pot_ds, mu_over_lmu):
    cs, sn = np.cos(dip), np.sin(dip)
    p = y*cs + d*sn; q = y*sn - d*cs
    R = np.sqrt(x*x + y*y + d*d); a = mu_over_lmu
    I1 = a*y*(1/(R*(R+d)**2) - x*x*(3*R+d)/(R**3*(R+d)**3))
    I2 = a*x*(1/(R*(R+d)**2) - y*y*(3*R+d)/(R**3*(R+d)**3))
    I3 = a*x/R**3 - I2
    I4 = a*(-x*y*(2*R+d)/(R**3*(R+d)**2))
    I5 = a*(1/(R*(R+d)) - x*x*(2*R+d)/(R**3*(R+d)**2))
    ss = -pot_ss/(2*np.pi)*np.array([3*x*x*q/R**5 + I1*sn, 3*x*y*q/R**5 + I2*sn, 3*x*d*q/R**5 + I4*sn])
    ds = -pot_ds/(2*np.pi)*np.array([3*x*p*q/R**5 - I3*sn*cs, 3*y*p*q/R**5 - I1*sn*cs, 3*d*p*q/R**5 - I5*sn*cs])
    return ss + ds
