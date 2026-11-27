"""swissBUILDINGS3D: real 3D buildings from swisstopo.

=============================================================================
 WHAT THIS MODULE DOES
=============================================================================
 The first CityFlight version guessed building heights and roof shapes from
 OpenStreetMap. swisstopo's swissBUILDINGS3D 3.0 is a measured 3D model of
 every building in Switzerland: real footprints, heights, roof shapes, roof
 overhangs, dormers... This module
   1. finds and downloads the tiles covering a city (FileGDB format, ~4 x 3 km
      each, one per quarter of a 1:25'000 map sheet), cached in tools/cache/sb3d,
   2. reads the 3 useful layers of each tile:
        Roof  - the roof surfaces (with overhangs)
        Wall  - the facades
        Floor - the ground footprint
      and groups them by building (UUID),
   3. turns each building into:
        - an "OSM-like record" (footprint + height tags) that build_city.py's
          build_buildings() turns into a simple box with a roof: used for
          buildings FAR from the camera,
        - its real triangles, written into one small file per 500 m chunk
          (web/data/<city>/b3d/<cx>_<cz>.bin.gz) that the browser loads only
          for chunks NEAR the camera (see web/src/world/detailed.js).

 Coordinates: swisstopo uses Swiss LV95 metres + altitude, the same system as
 build_city.py, so we only subtract the city origin (E0, N0) and base_alt.
=============================================================================
"""
import gzip
import json
import math
import random
import re
import struct
import zipfile
from pathlib import Path

import numpy as np
import pyogrio.raw as ogr
import requests
import shapely
from shapely.geometry import Polygon

from wkb3d import read_polygons

STAC = "https://data.geo.admin.ch/api/stac/v0.9/collections/ch.swisstopo.swissbuildings3d_3_0/items"
HEADERS = {"User-Agent": "cityflight-osm-viewer/0.1"}

# swissBUILDINGS3D building kinds ("OBJEKTART") we treat specially
SKIP_KINDS = {"Unterirdisches Gebaeude"}                 # underground: never visible
CANOPY_KINDS = {"Offenes Gebaeude", "Flugdach"}          # open buildings, roofs on pillars


def log(*a):
    print(*a, flush=True)


# ----------------------------------------------------------------------------- 1. download
def tile_paths(city, cache):
    """Download (once) the FileGDB tiles covering the city; return their paths.

    The STAC catalogue lists several survey years for the same map sheet
    (e.g. 2017 and 2020): we keep the newest one of each sheet."""
    w, s, e, n = city.cfg["bbox"]
    r = requests.get(f"{STAC}?bbox={w},{s},{e},{n}&limit=100", headers=HEADERS, timeout=60)
    r.raise_for_status()
    newest = {}  # sheet ("1243-14") -> (year, download url)
    for f in r.json()["features"]:
        # tile ids look like "swissbuildings3d_3_0_2020_1243-14"; the national
        # full-coverage files (no sheet number, 14 GB) are skipped
        m = re.match(r"swissbuildings3d_3_0_(\d{4})_(\d{4}-\d{2})$", f["id"])
        if not m:
            continue
        href = next((a["href"] for k, a in f["assets"].items() if k.endswith(".gdb.zip")), None)
        year, sheet = int(m[1]), m[2]
        if href and (sheet not in newest or newest[sheet][0] < year):
            newest[sheet] = (year, href)
    paths = []
    for sheet, (year, href) in sorted(newest.items()):
        folder = cache / "sb3d" / f"{sheet}_{year}"
        gdbs = list(folder.glob("*.gdb")) if folder.exists() else []
        if not gdbs:
            folder.mkdir(parents=True, exist_ok=True)
            z = folder / "tile.gdb.zip"
            log(f"    downloading {sheet} ({year})")
            with requests.get(href, headers=HEADERS, timeout=600, stream=True) as resp:
                resp.raise_for_status()
                with open(z, "wb") as fh:
                    for chunk in resp.iter_content(1 << 20):
                        fh.write(chunk)
            with zipfile.ZipFile(z) as zf:
                zf.extractall(folder)
            z.unlink()  # keep only the unzipped database
            gdbs = list(folder.glob("*.gdb"))
        paths += gdbs
    log(f"  swissBUILDINGS3D: {len(paths)} tiles ({', '.join(f'{k}/{v[0]}' for k, v in sorted(newest.items()))})")
    return paths


# ----------------------------------------------------------------------------- 2. read
def read_layer(path, layer):
    """Read one layer: returns (field dict, list of polygons per feature).

    The layers use the "MultiPatch" geometry type, which the reader library
    can't name; asking GDAL's SQL to CAST it to MultiPolygonZ makes the layer
    readable. Some features stay TIN (triangle meshes), which wkb3d.py handles."""
    meta, _, geom, fields = ogr.read(str(path), sql=f'SELECT CAST(SHAPE AS geometry(MULTIPOLYGONZ)) AS g, * FROM "{layer}"')
    F = dict(zip(meta["fields"], fields))
    polys = [read_polygons(g) if g is not None else [] for g in geom]
    return F, polys


def read_buildings(paths, city, base_alt):
    """All buildings of the city: {uuid: {kind, roof_max, roof_min, roofs, walls, floors}}.
    Every polygon is a list of rings; each ring an (n, 3) array in LOCAL coordinates
    (x east, y north, z = altitude - base_alt), the same as build_city.py uses."""
    off = np.array([city.E0, city.N0, base_alt])
    blds = {}
    for p in paths:
        for layer, key in (("Roof", "roofs"), ("Wall", "walls"), ("Floor", "floors")):
            F, polys = read_layer(p, layer)
            for i, uid in enumerate(F["UUID"]):
                if F["OBJEKTART"][i] in SKIP_KINDS or not polys[i]:
                    continue
                b = blds.setdefault(uid, {"kind": F["OBJEKTART"][i], "roofs": [], "walls": [], "floors": []})
                if layer == "Roof":
                    b["roof_max"] = float(F["DACH_MAX"][i]) - base_alt
                    b["roof_min"] = float(F["DACH_MIN"][i]) - base_alt
                b[key] += [[ring - off for ring in poly] for poly in polys[i]]
    # keep only buildings inside the city rectangle (by footprint centre)
    out = {}
    for uid, b in blds.items():
        pts = [r for poly in (b["floors"] or b["roofs"]) for r in poly[:1]]
        if not pts:
            continue
        c = np.vstack(pts).mean(axis=0)
        if city.xmin < c[0] < city.xmax and city.ymin < c[1] < city.ymax:
            out[uid] = b
    return out


# ----------------------------------------------------------------------------- 3a. OSM-like records
def footprint(b):
    """2D footprint of a building: the union of its floor polygons (or, for open
    buildings without floor, of its roof polygons seen from above)."""
    parts = []
    for poly in (b["floors"] or b["roofs"]):
        ext = poly[0][:, :2]
        if len(ext) >= 3:
            q = Polygon(ext, [h[:, :2] for h in poly[1:] if len(h) >= 3])
            if q.is_valid and q.area > 0.01:
                parts.append(q)
    if not parts:
        return None
    u = shapely.union_all(parts).buffer(0.05).buffer(-0.05)  # close tiny gaps between triangles
    polys = [g for g in getattr(u, "geoms", [u]) if g.geom_type == "Polygon"]
    return max(polys, key=lambda q: q.area) if polys else None


def ground_of(b):
    """Ground height of a building: the lowest point of its floor (or walls)."""
    zs = [r[:, 2].min() for poly in (b["floors"] or b["walls"] or b["roofs"]) for r in poly]
    return float(min(zs))


def make_records(blds, osm_b, city, el_polygons, parse_num):
    """Turn swissBUILDINGS3D buildings into records for build_buildings():
    {"id", "tags", "poly", "part", "uid"}. Tags that OSM knows better (building
    type, colours, name) are copied from the OSM building at the same place."""
    # spatial index of the OSM building outlines
    osm_polys, osm_tags = [], []
    for el in osm_b["elements"]:
        t = el.get("tags", {})
        if t.get("building", "no") == "no":
            continue
        for p in el_polygons(el, city):
            osm_polys.append(p)
            osm_tags.append(t)
    tree = shapely.STRtree(osm_polys) if osm_polys else None
    recs = []
    for n, (uid, b) in enumerate(blds.items()):
        fp = footprint(b)
        if fp is None or fp.area < 4:
            continue
        g = ground_of(b)
        b["ground"] = g
        tags = {}
        if tree is not None:
            hits = tree.query(fp.representative_point(), predicate="within")
            if len(hits):
                tags = {k: v for k, v in osm_tags[hits[0]].items()
                        if k in ("building", "building:colour", "roof:colour", "name", "building:levels")}
        tags.setdefault("building", "yes")
        rmax, rmin = b.get("roof_max", g + 6), b.get("roof_min", g + 6)
        tags["height"] = f"{max(rmax - g, 2.5):.2f}"
        rh = max(rmax - rmin, 0.0)
        flat = rh < 0.8
        tags["roof:shape"] = "flat" if flat else "hipped"
        if not flat:
            tags["roof:height"] = f"{rh:.2f}"
        if b["kind"] in CANOPY_KINDS:
            tags["building"] = "roof"
        recs.append({"id": n + 1, "tags": tags, "poly": fp, "part": False, "uid": uid})
    return recs


# ----------------------------------------------------------------------------- 3b. detailed meshes
def _triangles(ring):
    """A planar 3D ring -> list of triangles (3 points each). Rings are mostly
    triangles or quads already; bigger ones are cut into a "fan" around their
    first point, which is fine for the convex faces of building models."""
    pts = ring[:-1] if len(ring) > 3 and np.allclose(ring[0], ring[-1]) else ring
    return [(pts[0], pts[k], pts[k + 1]) for k in range(1, len(pts) - 1)]


def _rgb(c):
    return ((c >> 16) & 255, (c >> 8) & 255, c & 255)


def write_detail_chunks(blds, info, city, out_dir, chunk, floor_h):
    """Write the real triangles of every building, grouped by 500 m chunk.

    info: {uid: {"wc", "rc", "style"}} wall colour, roof colour and facade style
    chosen by build_buildings() (so near and far versions look the same).

    File layout of b3d/<cx>_<cz>.bin.gz (little-endian, gzip-compressed):
      uint32 nWallVerts, uint32 nRoofVerts
      walls: nWallVerts x (3 float32 position, 2 float32 texture uv, 4 uint8 r g b style)
      roofs: nRoofVerts x (3 float32 position, 4 uint8 r g b 0)
    Positions are browser coordinates (x, y up, z = -north); every 3 vertices
    make one triangle, facing outwards / upwards."""
    tex_w, tex_h = 12.0, 4 * floor_h  # the facade texture covers 4 bays of 3 m x 4 floors
    walls, roofs = {}, {}
    for uid, b in blds.items():
        if uid not in info or not (b["walls"] or b["roofs"]):
            continue  # not built (too small), or only a floor: nothing to draw
        inf, g = info[uid], b["ground"]
        cen = np.vstack([r for poly in b["walls"] + b["roofs"] for r in poly]).mean(axis=0)
        key = (int((cen[0] - city.xmin) // chunk), int((city.ymax - cen[1]) // chunk))
        wl, rl = walls.setdefault(key, []), roofs.setdefault(key, [])
        wr, wg, wb = _rgb(inf["wc"])
        rr, rg, rb = _rgb(inf["rc"])
        for poly in b["walls"]:
            for a, bb, c in _triangles(poly[0]):
                nrm = np.cross(bb - a, c - a)
                ln = np.linalg.norm(nrm)
                if ln < 1e-6:
                    continue
                nrm /= ln
                # face outwards: away from the building's centre (horizontally)
                mid = (a + bb + c) / 3
                if np.dot(nrm[:2], mid[:2] - cen[:2]) < 0:
                    bb, c, nrm = c, bb, -nrm
                # walls start a bit below the ground (the terrain is smoothed: no gaps)
                tri = [p.copy() for p in (a, bb, c)]
                for p in tri:
                    if p[2] < g + 0.3:
                        p[2] -= 1.5
                # texture coordinates: u = metres along the wall, v = metres above ground
                t = np.array([-nrm[1], nrm[0]])
                tl = np.linalg.norm(t)
                t = t / tl if tl > 1e-6 else np.array([1.0, 0.0])
                for p in tri:
                    wl.append((p[0], p[2], -p[1], (p[0] * t[0] + p[1] * t[1]) / tex_w, (p[2] - g) / tex_h,
                               wr, wg, wb, inf["style"]))
        for poly in b["roofs"]:
            for a, bb, c in _triangles(poly[0]):
                nrm = np.cross(bb - a, c - a)
                if np.linalg.norm(nrm) < 1e-6:
                    continue
                if nrm[2] < 0:  # roofs face up
                    bb, c = c, bb
                for p in (a, bb, c):
                    rl.append((p[0], p[2], -p[1], rr, rg, rb))
    out_dir.mkdir(parents=True, exist_ok=True)
    for f in out_dir.glob("*.bin.gz"):
        f.unlink()
    index, total = [], 0
    wdt = np.dtype([("p", "<f4", 3), ("uv", "<f4", 2), ("c", "u1", 4)])
    rdt = np.dtype([("p", "<f4", 3), ("c", "u1", 4)])
    for key in sorted(set(walls) | set(roofs)):
        W, R = walls.get(key, []), roofs.get(key, [])
        wa = np.zeros(len(W), wdt)
        if W:
            w = np.array(W, dtype=np.float64)
            wa["p"], wa["uv"], wa["c"] = w[:, 0:3], w[:, 3:5], w[:, 5:9]
        ra = np.zeros(len(R), rdt)
        if R:
            r = np.array(R, dtype=np.float64)
            ra["p"], ra["c"][:, :3] = r[:, 0:3], r[:, 3:6]
        data = struct.pack("<II", len(wa), len(ra)) + wa.tobytes() + ra.tobytes()
        with gzip.open(out_dir / f"{key[0]}_{key[1]}.bin.gz", "wb", compresslevel=6) as fh:
            fh.write(data)
        index.append([key[0], key[1], (len(wa) + len(ra)) // 3])
        total += (len(wa) + len(ra)) // 3
    log(f"  detailed meshes: {len(index)} chunks, {total:,} triangles")
    return index
