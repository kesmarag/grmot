// Geometry: local coordinates and the planar fault.
//
// Local system (as grmot.latlon_to_km in Python): transverse Mercator on the WGS84
// ellipsoid centred on an origin (lat0, lon0), scale 1, x = north, y = east,
// in km.  The projection uses the Krueger series to 6th order (Karney 2011,
// J. Geodesy 85, 475-485), which agrees with PROJ's "tmerc" (used by GRMOT in
// Python) to well below a millimetre within thousands of km of the origin.

const A_WGS84 = 6378137.0;
const F_WGS84 = 1 / 298.257223563;
const D2R = Math.PI / 180;

const n = F_WGS84 / (2 - F_WGS84);
const n2 = n * n, n3 = n2 * n, n4 = n3 * n, n5 = n4 * n, n6 = n5 * n;
const E = Math.sqrt(F_WGS84 * (2 - F_WGS84)); // eccentricity
// rectifying radius
const A_RECT = (A_WGS84 / (1 + n)) * (1 + n2 / 4 + n4 / 64 + n6 / 256);
const ALPHA = [
  n / 2 - (2 * n2) / 3 + (5 * n3) / 16 + (41 * n4) / 180 - (127 * n5) / 288 + (7891 * n6) / 37800,
  (13 * n2) / 48 - (3 * n3) / 5 + (557 * n4) / 1440 + (281 * n5) / 630 - (1983433 * n6) / 1935360,
  (61 * n3) / 240 - (103 * n4) / 140 + (15061 * n5) / 26880 + (167603 * n6) / 181440,
  (49561 * n4) / 161280 - (179 * n5) / 168 + (6601661 * n6) / 7257600,
  (34729 * n5) / 80640 - (3418889 * n6) / 1995840,
  (212378941 * n6) / 319334400,
];
const BETA = [
  n / 2 - (2 * n2) / 3 + (37 * n3) / 96 - n4 / 360 - (81 * n5) / 512 + (96199 * n6) / 604800,
  n2 / 48 + n3 / 15 - (437 * n4) / 1440 + (46 * n5) / 105 - (1118711 * n6) / 3870720,
  (17 * n3) / 480 - (37 * n4) / 840 - (209 * n5) / 4480 + (5569 * n6) / 90720,
  (4397 * n4) / 161280 - (11 * n5) / 504 - (830251 * n6) / 7257600,
  (4583 * n5) / 161280 - (108847 * n6) / 3991680,
  (20648693 * n6) / 638668800,
];

// conformal latitude (as tan) of the geodetic latitude phi
function tauPrime(phi) {
  const s = Math.sin(phi);
  return Math.sinh(Math.atanh(s) - E * Math.atanh(E * s));
}

// (xi, eta) on the unit sphere-like Gauss-Krueger plane for (phi, dlambda)
function forward(phi, dl) {
  const t = tauPrime(phi);
  const xi1 = Math.atan2(t, Math.cos(dl));
  const eta1 = Math.atanh(Math.sin(dl) / Math.sqrt(1 + t * t));
  let xi = xi1, eta = eta1;
  for (let j = 1; j <= 6; j++) {
    xi += ALPHA[j - 1] * Math.sin(2 * j * xi1) * Math.cosh(2 * j * eta1);
    eta += ALPHA[j - 1] * Math.cos(2 * j * xi1) * Math.sinh(2 * j * eta1);
  }
  return [xi, eta];
}

/** Transverse Mercator centred on `origin` = [lat0, lon0] (degrees). */
export class LocalProjection {
  constructor(origin) {
    this.lat0 = origin[0];
    this.lon0 = origin[1];
    this.xi0 = forward(this.lat0 * D2R, 0)[0];
  }

  /** (lat, lon) degrees -> [x north, y east] km */
  toKm(lat, lon) {
    const [xi, eta] = forward(lat * D2R, (lon - this.lon0) * D2R);
    return [(A_RECT * (xi - this.xi0)) / 1000, (A_RECT * eta) / 1000];
  }

  /** [x north, y east] km -> [lat, lon] degrees */
  toLatLon(x, y) {
    const xi = (x * 1000) / A_RECT + this.xi0, eta = (y * 1000) / A_RECT;
    let xi1 = xi, eta1 = eta;
    for (let j = 1; j <= 6; j++) {
      xi1 -= BETA[j - 1] * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
      eta1 -= BETA[j - 1] * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
    }
    const chi = Math.asin(Math.sin(xi1) / Math.cosh(eta1)); // conformal latitude
    const dl = Math.atan2(Math.sinh(eta1), Math.cos(xi1));
    // geodetic latitude from the conformal one (Newton on tau, Karney 2011 eq. 19-21)
    const tp = Math.tan(chi);
    let tau = tp;
    for (let i = 0; i < 6; i++) {
      const s1 = Math.sqrt(1 + tau * tau);
      const sig = Math.sinh(E * Math.atanh((E * tau) / s1));
      const tpi = tau * Math.sqrt(1 + sig * sig) - sig * s1;
      const dtau = ((tp - tpi) / Math.sqrt(1 + tpi * tpi)) * ((1 + (1 - E * E) * tau * tau) / ((1 - E * E) * s1));
      tau += dtau;
      if (Math.abs(dtau) < 1e-15) break;
    }
    return [Math.atan(tau) / D2R, this.lon0 + dl / D2R];
  }
}

// --- small vector helpers
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const norm = (a) => Math.hypot(a[0], a[1], a[2]);
const clip = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
/** Python's % (result has the sign of the divisor) */
export const pmod = (a, m) => ((a % m) + m) % m;

/** Planar rectangular fault defined by its upper edge A -> B.
 *  A -> B is the strike direction and the fault dips to the right of it. */
export class FaultGeom {
  constructor(a, b, topDepth, width, dip, rake) {
    this.a = [+a[0], +a[1]];
    this.b = [+b[0], +b[1]];
    this.top = +topDepth;
    this.width = +width;
    this.dip = +dip;
    this.rake = +rake;
    if (!(this.dip > 0 && this.dip <= 90)) throw new Error("dip must be in (0, 90] degrees");
    if (!(this.width > 0)) throw new Error("width must be > 0");
    if (!(this.top >= 0)) throw new Error("the top of the fault must be at depth >= 0");
    this.origin = [(this.a[0] + this.b[0]) / 2, (this.a[1] + this.b[1]) / 2];
    this.proj = new LocalProjection(this.origin);
    const [xa, ya] = this.toKm(...this.a);
    const [xb, yb] = this.toKm(...this.b);
    this.length = Math.hypot(xb - xa, yb - ya);
    if (this.length < 0.05) throw new Error("the fault trace is too short");
    this.strike = pmod(Math.atan2(yb - ya, xb - xa) / D2R, 360);
    this.centerTop = [(xa + xb) / 2, (ya + yb) / 2, this.top];
    const s = this.strike * D2R, d = this.dip * D2R;
    this.uStrike = [Math.cos(s), Math.sin(s), 0];
    this.uDip = [-Math.sin(s) * Math.cos(d), Math.cos(s) * Math.cos(d), Math.sin(d)];
  }

  toKm(lat, lon) { return this.proj.toKm(lat, lon); }
  toLatLon(x, y) { return this.proj.toLatLon(x, y); }

  /** xi: down-dip from the top, eta: along anti-strike from the centre */
  point(xi, eta) {
    const c = this.centerTop, u = this.uDip, s = this.uStrike;
    return [c[0] + xi * u[0] - eta * s[0], c[1] + xi * u[1] - eta * s[1], c[2] + xi * u[2] - eta * s[2]];
  }

  get bottom() { return this.top + this.width * Math.sin(this.dip * D2R); }

  corners() {
    const L = this.length / 2, W = this.width;
    return [this.point(0, L), this.point(0, -L), this.point(W, -L), this.point(W, L)];
  }

  surfacePolygon() { return this.corners().map((c) => this.toLatLon(c[0], c[1])); }

  /** Rrup (to the fault plane) and Rjb (to its surface projection), km */
  distances(x, y) {
    const p = sub([x, y, 0], this.centerTop);
    const xi = clip(dot(p, this.uDip), 0, this.width);
    let st = clip(dot(p, this.uStrike), -this.length / 2, this.length / 2);
    const rrup = norm([p[0] - xi * this.uDip[0] - st * this.uStrike[0], p[1] - xi * this.uDip[1] - st * this.uStrike[1],
      p[2] - xi * this.uDip[2] - st * this.uStrike[2]]);
    const h = [this.uDip[0], this.uDip[1], 0], hn = norm(h);
    let ph = [p[0], p[1], 0];
    if (hn > 1e-9) {
      const uh = clip(dot(ph, h) / hn, 0, this.width * hn);
      ph = [ph[0] - (uh * h[0]) / hn, ph[1] - (uh * h[1]) / hn, 0];
    }
    st = clip(dot(ph, this.uStrike), -this.length / 2, this.length / 2);
    const rjb = norm([ph[0] - st * this.uStrike[0], ph[1] - st * this.uStrike[1], 0]);
    return [rrup, rjb];
  }

  grmotAngles() { return [this.dip * D2R, this.strike * D2R, this.rake * D2R]; }
  grmotLoc() { return [...this.centerTop]; }
}
