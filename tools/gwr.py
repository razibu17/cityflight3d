"""Floor counts from the federal building register (GWR).

The GWR ("Gebäude- und Wohnungsregister", in French RegBL) is the official
list of every building in Switzerland, kept up to date by the communes. For
each building it gives, among others:
  EGID          the building's number (also used by the cadastral survey)
  GKODE, GKODN  its position (Swiss LV95 metres, east/north)
  GSTAT         its status (1004 = existing, 1003 = under construction, ...)
  GASTW         the number of floors above ground
  GBAUJ         the year it was built
  GKLAS         its class: 1110 house, 1122 block of flats, 1251 industrial
                building, 1276 livestock building, 1278 other farm building...
The Federal Statistical Office publishes it as one free zip file per canton
(https://public.madd.bfs.admin.ch/<canton>.zip, updated every day).

We use it for buildings that are not in the swisstopo 3D survey (newer than
it): OSM often has no height, or only a guessed number of floors, while the
GWR knows the real one.
"""
import csv
import datetime
import io
import os
import zipfile

import numpy as np
import requests
import shapely

URL = "https://public.madd.bfs.admin.ch/{}.zip"
# GSTAT codes we keep: 1003 = under construction, 1004 = existing
# (planned, approved, demolished, ... buildings are left out)
KEEP_STATUS = {"1003", "1004"}


def download(canton, cache_dir, log=print):
    """Return the path of <canton>.zip, downloading it the first time."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    path = cache_dir / f"{canton}.zip"
    if not path.exists():
        log(f"  downloading the building register of canton {canton.upper()} ...")
        # half-finished file: renamed only once complete. The process number in the
        # name keeps two builds running at once (--parallel) from writing the same file.
        part = path.with_name(f"{canton}.{os.getpid()}.part")
        with requests.get(URL.format(canton), stream=True, timeout=120) as r:
            r.raise_for_status()
            with open(part, "wb") as f:
                for block in r.iter_content(1 << 20):
                    f.write(block)
        part.replace(path)
    return path


def read_canton(canton, cache_dir, log=print):
    """Array of [egid, east, north, floors, year, class] rows for one canton (cached
    as .npy). Missing values are 0."""
    npy = cache_dir / f"{canton}_v3.npy"
    zpath = download(canton, cache_dir, log)
    # the small .npy is reused as long as it is newer than the zip
    if npy.exists() and npy.stat().st_mtime >= zpath.stat().st_mtime:
        return np.load(npy)
    rows = []
    with zipfile.ZipFile(zpath) as z:
        with z.open("gebaeude_batiment_edificio.csv") as raw:
            # the file is tab-separated text; DictReader gives one dict per line
            for row in csv.DictReader(io.TextIOWrapper(raw, encoding="utf-8"), delimiter="\t"):
                if row["GSTAT"] not in KEEP_STATUS or not row["GKODE"]:
                    continue
                try:
                    rows.append((float(row["EGID"]), float(row["GKODE"]), float(row["GKODN"]),
                                 float(row["GASTW"] or 0), float(row["GBAUJ"] or 0),
                                 float(row["GKLAS"] or 0)))
                except ValueError:
                    continue  # a badly formatted line: skip it
    arr = np.array(rows, dtype=np.float64).reshape(-1, 6)
    tmp = npy.with_name(f"{npy.stem}.{os.getpid()}.tmp.npy")  # (see download(): written, then renamed)
    np.save(tmp, arr)
    tmp.replace(npy)
    return arr


def zip_date(cantons, cache_dir):
    """Date (YYYY-MM-DD) of the oldest downloaded register file: how recent our copy is."""
    paths = [cache_dir / f"{c}.zip" for c in cantons if (cache_dir / f"{c}.zip").exists()]
    if not paths:
        return None
    return datetime.date.fromtimestamp(min(p.stat().st_mtime for p in paths)).isoformat()


def floors_for(polys, city, cantons, cache_dir, log=print, egids=None):
    """For each polygon (local metres), the GWR floor count, or None.

    egids: optional list (same length as polys) of the buildings' EGID numbers,
    as given by the cadastral survey: then the floors come straight from that
    entry. Otherwise (or if that entry has no floor count) we look at the GWR
    points inside the outline and take the highest number of floors (a block of
    row houses has one entry per house).
    """
    if not polys or not cantons:
        return [None] * len(polys)
    pts = np.vstack([read_canton(c, cache_dir, log) for c in cantons])
    result = [None] * len(polys)
    if egids is not None:
        by_id = {int(e): f for e, f in zip(pts[:, 0], pts[:, 3]) if f >= 1}
        result = [by_id.get(e) if e else None for e in egids]
    # LV95 -> our local coordinates (the same shift as City.proj)
    x, y = pts[:, 1] - city.E0, pts[:, 2] - city.N0
    inside = (x > city.xmin) & (x < city.xmax) & (y > city.ymin) & (y < city.ymax) & (pts[:, 3] >= 1)
    x, y, floors = x[inside], y[inside], pts[inside, 3]
    if len(x) == 0:
        return result
    # spatial index of the outlines; query all points at once
    tree = shapely.STRtree(polys)
    ip, ib = tree.query(shapely.points(x, y), predicate="within")
    found = [None] * len(polys)
    for p, b in zip(ip, ib):
        if found[b] is None or floors[p] > found[b]:
            found[b] = float(floors[p])
    return [r if r is not None else f for r, f in zip(result, found)]


# Building classes (GKLAS) of halls. They are often tall (a barn's ridge is
# 12-15 m high) but have no floors inside: they get the "industrial" facade
# instead of rows of windows (see build_buildings).
#   1242 garages              1251 industrial buildings   1252 tanks, silos, warehouses
#   1265 sports halls         1271 farm buildings         1274 other small buildings (sheds)
#   1276 livestock buildings  1277 crop growing (greenhouses...)  1278 other farm buildings
# NOT halls, although close in the list: 1241 stations and terminals,
# 1272 churches, 1273 monuments: they keep their normal facades.
HALL_CLASSES = {1242, 1251, 1252, 1265, 1271, 1274, 1276, 1277, 1278}


def classes_for(polys, city, cantons, cache_dir, log=print):
    """For each polygon (local metres), the GWR building class (GKLAS) of the
    register entries inside it (see below for several entries), or None."""
    if not polys or not cantons:
        return [None] * len(polys)
    pts = np.vstack([read_canton(c, cache_dir, log) for c in cantons])
    x, y = pts[:, 1] - city.E0, pts[:, 2] - city.N0
    inside = (x > city.xmin) & (x < city.xmax) & (y > city.ymin) & (y < city.ymax) & (pts[:, 5] > 0)
    x, y, kl = x[inside], y[inside], pts[inside, 5]
    result = [None] * len(polys)
    if len(x) == 0:
        return result
    ip, ib = shapely.STRtree(polys).query(shapely.points(x, y), predicate="within")
    for p, b in zip(ip, ib):
        # A building with several entries (e.g. a farmhouse = house + barn) counts
        # as a hall only if ALL its entries are halls.
        k = int(kl[p])
        if result[b] is None or (result[b] in HALL_CLASSES and k not in HALL_CLASSES):
            result[b] = k
    return result
