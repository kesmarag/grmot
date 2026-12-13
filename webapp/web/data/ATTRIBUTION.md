# Data attribution

`gredass.geojson` is derived from the Greek Database of Seismogenic Sources:

> GreDaSS Working Group (2025): The Greek Database of Seismogenic Sources (GreDaSS),
> version 3.0.0: A compilation of potential seismogenic sources (Mw > 5.5) in the broader
> Aegean Region. https://doi.org/10.15160/unife/gredass/0300

Licence: Creative Commons Attribution 4.0 International (CC BY 4.0),
https://creativecommons.org/licenses/by/4.0/ . Intellectual property: University of Ferrara.

Changes: converted from KMZ to GeoJSON with `python -m grmot_web.gredass GreDaSS_3.0.0.kmz`
(parameters parsed into numeric properties, "no data" codes -9.9 / -999 set to null, composite
sources joined with their top traces). No values were modified.

The velocity models in `models.py` are taken from the publications cited there.
