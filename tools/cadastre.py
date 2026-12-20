"""Building outlines from the official cadastral survey (mensuration officielle /
amtliche Vermessung).

The cadastral survey is the legal map of every parcel and building in
Switzerland. The communes keep it up to date: a new house appears in it soon
after it is built, long before the next swisstopo aerial survey. Most cantons
publish it for free through geodienste.ch (layer "LCSF" = land cover surfaces;
the surfaces with Genre = "batiment" are the buildings). Each building also
carries its EGID, the number of the same building in the federal building
register (GWR, see gwr.py): this is how we find its number of floors.

Not every canton takes part: at the time of writing Lausanne, Neuchâtel and Luzern get nothing.
There the download simply returns no buildings and nothing changes.
"""
import datetime
import json

import numpy as np
import requests
import shapely
from shapely.geometry import Polygon

WFS = "https://geodienste.ch/db/av_0/fra"
# The query in the WFS "filter" language (XML): buildings inside a rectangle.
FILTER = """<fes:Filter xmlns:fes="http://www.opengis.net/fes/2.0"><fes:And>
<fes:PropertyIsEqualTo><fes:ValueReference>Genre</fes:ValueReference><fes:Literal>batiment</fes:Literal></fes:PropertyIsEqualTo>
<fes:BBOX><fes:ValueReference>msGeometry</fes:ValueReference>
<gml:Envelope xmlns:gml="http://www.opengis.net/gml/3.2" srsName="urn:ogc:def:crs:EPSG::2056">
<gml:lowerCorner>{0} {1}</gml:lowerCorner><gml:upperCorner>{2} {3}</gml:upperCorner></gml:Envelope></fes:BBOX>
</fes:And></fes:Filter>"""
TILE = 3000  # metres: big cities are asked for in 3 x 3 km pieces


def download(city, cache_dir, log=print):
    """All cadastral buildings of the city rectangle, cached in cadastre_<city>.json.

    Returns {"date": "YYYY-MM-DD", "buildings": [[egid or "", [[E, N], ...]], ...]}
    (coordinates in LV95 metres; only the outer ring)."""
    path = cache_dir / f"cadastre_{city.id}.json"
    # The rectangle is saved in the file: if the city was enlarged in cities.json,
    # the cached buildings don't cover it, so they are downloaded again.
    zone = [round(v) for v in (city.E0 + city.xmin, city.N0 + city.ymin, city.E0 + city.xmax, city.N0 + city.ymax)]
    if path.exists():
        data = json.loads(path.read_text(encoding="utf-8"))
        if data.get("zone", zone) == zone:
            return data
    log("  downloading building outlines from the cadastral survey (geodienste.ch) ...")
    E0, E1 = city.E0 + city.xmin, city.E0 + city.xmax
    N0, N1 = city.N0 + city.ymin, city.N0 + city.ymax
    seen, out = set(), []
    for e in np.arange(E0, E1, TILE):
        for n in np.arange(N0, N1, TILE):
            params = {"SERVICE": "WFS", "VERSION": "2.0.0", "REQUEST": "GetFeature",
                      "TYPENAMES": "ms:LCSF", "OUTPUTFORMAT": "geojson",
                      "FILTER": FILTER.format(e, n, min(e + TILE, E1), min(n + TILE, N1))}
            r = requests.get(WFS, params=params, timeout=300)
            r.raise_for_status()
            for f in r.json().get("features", []):
                g = f.get("geometry") or {}
                polys = [g["coordinates"]] if g.get("type") == "Polygon" else \
                    g.get("coordinates", []) if g.get("type") == "MultiPolygon" else []
                for p in polys:
                    ring = [[round(x, 2), round(y, 2)] for x, y in p[0]]
                    # a building on the border between two pieces comes twice: keep it once
                    key = (round(ring[0][0], 1), round(ring[0][1], 1), len(ring))
                    if key in seen:
                        continue
                    seen.add(key)
                    out.append([f["properties"].get("RegBL_EGID") or "", ring])
    data = {"date": datetime.date.today().isoformat(), "zone": zone, "buildings": out}
    path.write_text(json.dumps(data), encoding="utf-8")
    log(f"  cadastral survey: {len(out)} buildings")
    return data


def buildings(city, cache_dir, log=print):
    """(date, list of {"poly": shapely Polygon in local metres, "egid": int or None})."""
    data = download(city, cache_dir, log)
    out = []
    for egid, ring in data["buildings"]:
        a = np.array(ring, dtype=np.float64) - [city.E0, city.N0]
        if len(a) < 4:
            continue
        p = shapely.make_valid(Polygon(a))
        # make_valid can split a broken outline: keep its biggest polygon
        if p.geom_type != "Polygon":
            parts = [q for q in getattr(p, "geoms", []) if q.geom_type == "Polygon"]
            if not parts:
                continue
            p = max(parts, key=lambda q: q.area)
        if p.area < 8 or not city.rect.contains(p.representative_point()):
            continue
        out.append({"poly": p, "egid": int(egid) if str(egid).isdigit() else None})
    return data["date"], out
