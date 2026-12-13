"""Convert the GreDaSS KMZ (Greek Database of Seismogenic Sources) to the
GeoJSON used by the GRMOT web app (webapp/web/data/gredass.geojson).

GreDaSS Working Group (2025): The Greek Database of Seismogenic Sources
(GreDaSS), version 3.0.0: A compilation of potential seismogenic sources
(Mw > 5.5) in the broader Aegean Region.  https://doi.org/10.15160/unife/gredass/0300
Licence: CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/).
Changes made here: format conversion (KML -> GeoJSON), parameters parsed
into numeric properties, CSS polygons joined with their top traces.

Usage (standard library only):
    python webapp/tools/gredass_kmz.py GreDaSS_3.0.0.kmz  [out.geojson]
The default output is webapp/web/data/gredass.geojson.
"""
from __future__ import annotations

import json
import re
import sys
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

NS = {"k": "http://earth.google.com/kml/2.0"}
CITATION = ("GreDaSS Working Group (2025): The Greek Database of Seismogenic Sources (GreDaSS), "
            "version 3.0.0. https://doi.org/10.15160/unife/gredass/0300 - CC BY 4.0")

# folder name in the KML -> feature category
CATEGORIES = {"ISS": "ISS", "CSS Top": "CSS_TOP", "CSS": "CSS", "SUBD": "SUBD", "DSS": "DSS"}
TEXT_KEYS = {"IDSource", "SourceName", "LatestEq", "DipDir", "Created", "Updated"}


def _read_kml(path: Path) -> str:
    if path.suffix.lower() == ".kmz":
        with zipfile.ZipFile(path) as z:
            names = [n for n in z.namelist() if n.lower().endswith(".kml")]
            if not names:
                raise ValueError("no .kml file inside the KMZ")
            text = z.read(names[0]).decode("utf-8")
    else:
        text = path.read_text(encoding="utf-8")
    if "<!DOCTYPE" in text or "<!ENTITY" in text:
        raise ValueError("refusing to parse a KML with DOCTYPE/ENTITY declarations")
    return text


def _params(description: str) -> dict:
    """'<b>Key: </b>value<br/>' pairs of a GreDaSS description."""
    out = {}
    for key, val in re.findall(r"<b>\s*([^<:]+?)\s*:\s*</b>\s*([^<]*)<br", description or ""):
        val = val.strip()
        if key in TEXT_KEYS:
            out[key] = val
        else:
            try:
                v = float(val)
                out[key] = None if v in (-9.9, -999.0) else v  # GreDaSS "no data" codes
            except ValueError:
                out[key] = val or None
    return out


def _coords(text: str) -> list:
    pts = []
    for tok in text.split():
        parts = [p for p in tok.split(",") if p != ""]
        if len(parts) >= 2:
            pts.append([round(float(parts[0]), 5), round(float(parts[1]), 5)])
    return pts


def _geometries(pm) -> list:
    geoms = []
    for poly in pm.iter("{%s}Polygon" % NS["k"]):
        c = poly.find(".//k:outerBoundaryIs/k:LinearRing/k:coordinates", NS)
        if c is not None:
            geoms.append(("Polygon", _coords(c.text)))
    for line in pm.iter("{%s}LineString" % NS["k"]):
        c = line.find("k:coordinates", NS)
        if c is not None:
            geoms.append(("LineString", _coords(c.text)))
    return geoms


def convert(path) -> dict:
    root = ET.fromstring(_read_kml(Path(path)))
    feats, css_top = [], {}
    for folder in root.iter("{%s}Folder" % NS["k"]):
        fname = (folder.findtext("k:name", default="", namespaces=NS) or "").strip()
        cat = CATEGORIES.get(fname)
        if cat is None:
            continue
        for pm in folder.findall("k:Placemark", NS):
            props = _params(pm.findtext("k:description", default="", namespaces=NS))
            props["category"] = cat
            geoms = _geometries(pm)
            if cat == "CSS_TOP":
                lines = [g[1] for g in geoms if g[0] == "LineString"]
                css_top.setdefault(props.get("IDSource"), []).extend(lines)
                continue
            if cat == "ISS":
                # first polygon = surface projection of the fault plane; the
                # corners UL-UR are the upper edge (at MinDepth), UL->UR = strike
                polys = [g[1] for g in geoms if g[0] == "Polygon" and len(g[1]) >= 4]
                geom = {"type": "Polygon", "coordinates": [polys[0]]}
                props["top_trace"] = [[props["LonUL"], props["LatUL"]], [props["LonUR"], props["LatUR"]]]
            else:
                polys = [g[1] for g in geoms if g[0] == "Polygon" and len(g[1]) >= 4]
                if not polys:
                    continue
                geom = ({"type": "Polygon", "coordinates": [polys[0]]} if len(polys) == 1
                        else {"type": "MultiPolygon", "coordinates": [[p] for p in polys]})
            if cat == "DSS" and not props.get("SourceName"):
                props["SourceName"] = "Debated source"
            feats.append({"type": "Feature", "geometry": geom, "properties": props})
    for f in feats:
        if f["properties"]["category"] == "CSS":
            f["properties"]["top_traces"] = css_top.get(f["properties"].get("IDSource"), [])
    return {"type": "FeatureCollection", "name": "GreDaSS 3.0.0", "attribution": CITATION,
            "features": feats}


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if not argv:
        print(__doc__)
        return 1
    out = Path(argv[1]) if len(argv) > 1 else Path(__file__).resolve().parent.parent / "web" / "data" / "gredass.geojson"
    data = convert(argv[0])
    out.write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
    counts = {}
    for f in data["features"]:
        counts[f["properties"]["category"]] = counts.get(f["properties"]["category"], 0) + 1
    print(f"wrote {out} ({out.stat().st_size / 1e6:.2f} MB): {counts}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
