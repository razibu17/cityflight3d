"""Floor counts from the federal building register (GWR).

The GWR ("Gebäude- und Wohnungsregister", in French RegBL) is the official
list of every building in Switzerland, kept up to date by the communes. For
each building it gives, among others:
  GKODE, GKODN  its position (Swiss LV95 metres, east/north)
  GSTAT         its status (1004 = existing, 1003 = under construction, ...)
  GASTW         the number of floors above ground
The Federal Statistical Office publishes it as one free zip file per canton
(https://public.madd.bfs.admin.ch/<canton>.zip, updated every day).

We use it for buildings that only exist in OpenStreetMap (newer than the
swisstopo 3D survey): OSM often has no height, or only a guessed number of
floors, while the GWR knows the real one.
"""
import csv
import io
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
        part = path.with_suffix(".part")  # half-finished file: renamed only once complete
        with requests.get(URL.format(canton), stream=True, timeout=120) as r:
            r.raise_for_status()
            with open(part, "wb") as f:
                for block in r.iter_content(1 << 20):
                    f.write(block)
        part.replace(path)
    return path


def read_canton(canton, cache_dir, log=print):
    """Array of [east, north, floors] rows for one canton (cached as .npy)."""
    npy = cache_dir / f"{canton}_floors.npy"
    zpath = download(canton, cache_dir, log)
    # the small .npy is reused as long as it is newer than the zip
    if npy.exists() and npy.stat().st_mtime >= zpath.stat().st_mtime:
        return np.load(npy)
    rows = []
    with zipfile.ZipFile(zpath) as z:
        with z.open("gebaeude_batiment_edificio.csv") as raw:
            # the file is tab-separated text; DictReader gives one dict per line
            for row in csv.DictReader(io.TextIOWrapper(raw, encoding="utf-8"), delimiter="\t"):
                if row["GSTAT"] not in KEEP_STATUS or not row["GASTW"] or not row["GKODE"]:
                    continue
                try:
                    rows.append((float(row["GKODE"]), float(row["GKODN"]), float(row["GASTW"])))
                except ValueError:
                    continue  # a badly formatted line: skip it
    arr = np.array(rows, dtype=np.float64).reshape(-1, 3)
    np.save(npy, arr)
    return arr


def floors_for(polys, city, cantons, cache_dir, log=print):
    """For each polygon (local metres), the GWR floor count inside it, or None.

    A building can hold several GWR entries (e.g. a block of row houses): we
    take the highest number of floors among the points inside the outline.
    """
    if not polys or not cantons:
        return [None] * len(polys)
    pts = np.vstack([read_canton(c, cache_dir, log) for c in cantons])
    # LV95 -> our local coordinates (the same shift as City.proj)
    x, y = pts[:, 0] - city.E0, pts[:, 1] - city.N0
    inside = (x > city.xmin) & (x < city.xmax) & (y > city.ymin) & (y < city.ymax)
    x, y, floors = x[inside], y[inside], pts[inside, 2]
    result = [None] * len(polys)
    if len(x) == 0:
        return result
    # spatial index of the outlines; query all points at once
    tree = shapely.STRtree(polys)
    ip, ib = tree.query(shapely.points(x, y), predicate="within")
    for p, b in zip(ip, ib):
        f = floors[p]
        if f >= 1 and (result[b] is None or f > result[b]):
            result[b] = float(f)
    return result
