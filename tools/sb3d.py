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
import os
import pickle
import random
import re
import shutil
import struct
import zipfile
from pathlib import Path

import numpy as np
import pyogrio.raw as ogr
import requests
import shapely
from shapely.geometry import LineString, Polygon

from wkb3d import read_polygons

STAC = "https://data.geo.admin.ch/api/stac/v0.9/collections/ch.swisstopo.swissbuildings3d_3_0/items"
HEADERS = {"User-Agent": "cityflight-osm-viewer/0.1"}

# swissBUILDINGS3D building kinds ("OBJEKTART") we treat specially
SKIP_KINDS = {"Unterirdisches Gebaeude"}                 # underground: never visible
CANOPY_KINDS = {"Offenes Gebaeude", "Flugdach"}          # open buildings, roofs on pillars
# "Im Bau" = under construction when surveyed. Such places are outdated: e.g. at
# Plateforme 10 in Lausanne, the file has bare concrete slabs instead of the
# finished museums, plus walls of the buildings demolished for them. Where
# OpenStreetMap has a building there, build_buildings() prefers the OSM one.
SITE_KINDS = {"Im Bau"}


def log(*a):
    print(*a, flush=True)


# ----------------------------------------------------------------------------- 1. download
def national_gdb(cache):
    """The unpacked national swissBUILDINGS3D database, if it was downloaded
    (see README: tools/cache/sb3d_national/). It is newer than most map-sheet
    tiles (2026 instead of 2015-2025), so it is used whenever it exists."""
    folder = cache / "sb3d_national"
    gdbs = sorted(folder.glob("*.gdb")) if folder.exists() else []
    return gdbs[-1] if gdbs else None


def tile_paths(city, cache):
    """Return the swissBUILDINGS3D databases to read for this city.

    If the national database exists, that's the only one (read with a spatial
    filter, see read_layer). Otherwise download (once) the FileGDB tiles covering
    the city. The STAC catalogue lists several survey years for the same map
    sheet (e.g. 2017 and 2020): we keep the newest one of each sheet."""
    nat = national_gdb(cache)
    if nat is not None:
        log(f"  swissBUILDINGS3D: national database {nat.name}")
        return [nat]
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
            # Unpacked into a temporary folder, renamed when complete: with
            # --parallel, two cities on the same map sheet may download it at once.
            tmp = folder.with_name(f"{folder.name}.{os.getpid()}.tmp")
            tmp.mkdir(parents=True, exist_ok=True)
            z = tmp / "tile.gdb.zip"
            log(f"    downloading {sheet} ({year})")
            with requests.get(href, headers=HEADERS, timeout=600, stream=True) as resp:
                resp.raise_for_status()
                with open(z, "wb") as fh:
                    for chunk in resp.iter_content(1 << 20):
                        fh.write(chunk)
            with zipfile.ZipFile(z) as zf:
                zf.extractall(tmp)
            z.unlink()  # keep only the unzipped database
            if folder.exists() and not list(folder.glob("*.gdb")):
                shutil.rmtree(folder)  # an empty or broken folder from an older version
            try:
                tmp.rename(folder)
            except OSError:
                shutil.rmtree(tmp, ignore_errors=True)  # another build was faster: use its copy
            gdbs = list(folder.glob("*.gdb"))
        paths += gdbs
    log(f"  swissBUILDINGS3D: {len(paths)} tiles ({', '.join(f'{k}/{v[0]}' for k, v in sorted(newest.items()))})")
    return paths


# ----------------------------------------------------------------------------- 2. read
# The fields of the swissBUILDINGS3D layers that read_buildings() uses
FIELDS = ("UUID", "OBJEKTART", "HERKUNFT_JAHR")


def _stamp(path):
    """Last change of a FileGDB database (a folder of files): its newest file."""
    return max((f.stat().st_mtime for f in Path(path).iterdir()), default=0.0)


def read_layers_cached(path, bbox, cache_file):
    """read_layer() for the Floor, Roof and Wall layers, kept in a cache file.

    Reading the national database takes about 12 minutes per city, even for a
    small area: the layers are read through an SQL CAST (see read_layer), and
    GDAL then scans the whole 30 GB file instead of using its spatial index. The
    pieces of one city are only a few hundred MB, so after the first build we
    keep them in tools/cache/sb3d_pieces/<city>.pkl and later builds read them in
    seconds. The cache is rebuilt by itself when the database or the city's box
    changes. Delete the folder to free the space."""
    key = (str(path), _stamp(path), tuple(round(v, 1) for v in bbox))
    if cache_file.exists():
        try:
            with open(cache_file, "rb") as fh:
                cached = pickle.load(fh)
            if cached.get(key) is not None:
                return cached[key]
        except Exception:
            pass  # unreadable cache: read the database again
    layers = {}
    for layer in ("Floor", "Roof", "Wall"):
        F, polys = read_layer(path, layer, bbox)
        layers[layer] = ({k: F[k] for k in FIELDS}, polys)  # only the fields we use
    cached = {}
    if cache_file.exists():
        try:
            with open(cache_file, "rb") as fh:
                cached = pickle.load(fh)  # other databases of the same city (map-sheet tiles)
        except Exception:
            cached = {}
    cached = {k: v for k, v in cached.items() if k[0] != str(path)}  # drop older versions of this database
    cached[key] = layers
    cache_file.parent.mkdir(parents=True, exist_ok=True)
    tmp = cache_file.with_suffix(".tmp")
    with open(tmp, "wb") as fh:
        pickle.dump(cached, fh, protocol=pickle.HIGHEST_PROTOCOL)
    tmp.replace(cache_file)
    return layers


def read_layer(path, layer, bbox=None):
    """Read one layer: returns (field dict, list of polygons per feature).

    The layers use the "MultiPatch" geometry type, which the reader library
    can't name; asking GDAL's SQL to CAST it to MultiPolygonZ makes the layer
    readable. Some features stay TIN (triangle meshes), which wkb3d.py handles.
    bbox = (xmin, ymin, xmax, ymax) in LV95 metres: only read features there
    (needed for the national database, which covers all of Switzerland). The
    database has a spatial index, so this doesn't scan the whole file."""
    meta, _, geom, fields = ogr.read(str(path), bbox=bbox,
                                     sql=f'SELECT CAST(SHAPE AS geometry(MULTIPOLYGONZ)) AS g, * FROM "{layer}"')
    F = dict(zip(meta["fields"], fields))
    polys = [read_polygons(g) if g is not None else [] for g in geom]
    return F, polys


def _year(v):
    """A year field (number, text or empty) -> int (0 if unknown)."""
    try:
        return int(v)
    except (TypeError, ValueError):
        return 0


def read_buildings(paths, city, base_alt, cache_file=None):
    """All buildings of the city: {id: {kind, roof_max, roof_min, roofs, walls, floors}}.
    Every polygon is a list of rings; each ring an (n, 3) array in LOCAL coordinates
    (x east, y north, z = altitude - base_alt), the same as build_city.py uses.

    How the pieces are put together: in the older tiles the roof, wall and floor
    pieces of a building share the same UUID. In newer tiles (2024+) they don't
    always: e.g. each terrace roof of Basel's Roche Tower has its own UUID. So:
      1. every Floor feature (a footprint on the ground) starts a building,
      2. Roof and Wall features join the floor with the same UUID if there is one,
         otherwise the floor whose footprint contains them (seen from above),
      3. pieces that fit no floor at all (e.g. open shelters) become buildings
         on their own, grouped by UUID."""
    off = np.array([city.E0, city.N0, base_alt])
    blds = {}
    loose = []  # roof/wall pieces whose UUID has no floor: (layer key, uuid, kind, polys, roof_max, roof_min)
    for p in paths:
        # the city rectangle in LV95 metres, with a 100 m margin
        bbox = (city.E0 + city.xmin - 100, city.N0 + city.ymin - 100, city.E0 + city.xmax + 100, city.N0 + city.ymax + 100)
        if cache_file is not None:
            layers = read_layers_cached(p, bbox, cache_file)
        else:
            layers = {layer: read_layer(p, layer, bbox) for layer in ("Floor", "Roof", "Wall")}
        # 1. floors start the buildings
        F, polys = layers["Floor"]
        for i, uid in enumerate(F["UUID"]):
            if F["OBJEKTART"][i] in SKIP_KINDS or not polys[i] or uid in blds:
                continue
            floors = [[ring - off for ring in poly] for poly in polys[i]]
            pts = np.vstack([r for poly in floors for r in poly])
            blds[uid] = {"kind": F["OBJEKTART"][i], "roofs": [], "walls": [], "floors": floors,
                         # year of the aerial images it was measured from (HERKUNFT_JAHR)
                         "year": _year(F["HERKUNFT_JAHR"][i]),
                         # the kinds of its roof pieces: all "Im Bau" = construction site (see SITE_KINDS)
                         "roof_kinds": set(),
                         # the floor's bounding box, grown by 10 m: see the check below
                         "box": (pts[:, 0].min() - 10, pts[:, 1].min() - 10, pts[:, 0].max() + 10, pts[:, 1].max() + 10)}
        # 2. roofs and walls with a matching UUID join directly; the others wait
        for layer, key in (("Roof", "roofs"), ("Wall", "walls")):
            F, polys = layers[layer]
            for i, uid in enumerate(F["UUID"]):
                if F["OBJEKTART"][i] in SKIP_KINDS or not polys[i]:
                    continue
                pieces = [[ring - off for ring in poly] for poly in polys[i]]
                # Join the building with the same UUID only if the piece really lies on
                # it: in the national file, some DIFFERENT buildings share a UUID (e.g.
                # a house near Crissier and a roof 2 km away), and joining them blindly
                # made 100 m tall "towers".
                if uid in blds:
                    x0, y0, x1, y1 = blds[uid]["box"]
                    near = [pc for pc in pieces if x0 <= pc[0][:, 0].mean() <= x1 and y0 <= pc[0][:, 1].mean() <= y1]
                    far = [pc for pc in pieces if not (x0 <= pc[0][:, 0].mean() <= x1 and y0 <= pc[0][:, 1].mean() <= y1)]
                    if near:
                        _add(blds[uid], key, near)
                        if key == "roofs":
                            blds[uid]["roof_kinds"].add(F["OBJEKTART"][i])
                            blds[uid]["year"] = max(blds[uid]["year"], _year(F["HERKUNFT_JAHR"][i]))
                    for piece in far:  # placed by position, like the loose pieces below
                        loose.append((key, uid, F["OBJEKTART"][i], [piece], _year(F["HERKUNFT_JAHR"][i])))
                else:
                    # One entry can bundle pieces of buildings spread over a large
                    # area: keep every piece separate, so each one joins the
                    # building it really sits on (not the one at the bundle's centre).
                    for piece in pieces:
                        loose.append((key, uid, F["OBJEKTART"][i], [piece], _year(F["HERKUNFT_JAHR"][i])))
    # 3. spatial join of the loose pieces: which footprint contains the piece's centre?
    ids = [uid for uid, b in blds.items() if b["floors"]]
    shapes = []
    for uid in ids:
        parts = [Polygon(poly[0][:, :2]) for poly in blds[uid]["floors"] if len(poly[0]) >= 3]
        parts = [q if q.is_valid else q.buffer(0) for q in parts]
        shapes.append(shapely.union_all(parts).buffer(0.5) if parts else Polygon())
    tree = shapely.STRtree(shapes) if shapes else None
    joined = alone = 0
    lonely = {}  # uid -> the pieces of that entry that fit no footprint
    for key, uid, kind, pieces, year in loose:
        c = np.vstack([poly[0] for poly in pieces]).mean(axis=0)
        hits = tree.query(shapely.Point(c[0], c[1]), predicate="within") if tree is not None else []
        if len(hits):
            # several candidates (rare): take the smallest footprint, the most specific one
            target = ids[min(hits, key=lambda k: shapes[k].area)]
            joined += 1
            _add(blds[target], key, pieces)
            if key == "roofs":
                blds[target]["roof_kinds"].add(kind)
                blds[target]["year"] = max(blds[target]["year"], year)
        else:
            lonely.setdefault(uid, []).append((key, kind, pieces, year))
            alone += 1
    # No footprint below them: the pieces of one entry that touch each other
    # (seen from above, less than 0.5 m apart) make one building. (Grouping by
    # entry alone would merge pieces lying kilometres apart into one huge, very
    # tall "building"; cutting them into 50 m squares, as we did before, cut
    # single roofs in two, with walls drawn along the cut.)
    for uid, items in lonely.items():
        group = _touching([np.vstack([r[:, :2] for poly in pieces for r in poly]) for _, _, pieces, _ in items])
        for n, (key, kind, pieces, year) in enumerate(items):
            target = f"loose:{uid}:{group[n]}"
            blds.setdefault(target, {"kind": kind, "roofs": [], "walls": [], "floors": [], "roof_kinds": set(), "year": 0})
            _add(blds[target], key, pieces)
            if key == "roofs":
                blds[target]["roof_kinds"].add(kind)
                blds[target]["year"] = max(blds[target]["year"], year)
    log(f"  swissBUILDINGS3D pieces: {len(loose)} without matching floor ({joined} joined by position, {alone} on their own)")
    # keep only buildings inside the city rectangle (by footprint centre)
    out = {}
    capped = 0
    for uid, b in blds.items():
        pts = [r for poly in (b["floors"] or b["roofs"] or b["walls"]) for r in poly[:1]]
        if not pts or not b["roofs"]:
            # No roof at all: a real building always has one. These are leftovers,
            # e.g. the walls of buildings demolished during a construction (see
            # SITE_KINDS); drawn, they stand as open boxes. Where something was
            # really built since, OpenStreetMap usually has it (see build_buildings).
            continue
        c = np.vstack(pts).mean(axis=0)
        if city.xmin < c[0] < city.xmax and city.ymin < c[1] < city.ymax:
            out[uid] = b
            capped += fill_roofs(b)
    log(f"  swissBUILDINGS3D: {capped} buildings got a missing roof added on top of their walls")
    return out


def _touching(point_sets, gap=0.5):
    """Group shapes that touch: point_sets = the corners (x, y) of each shape.
    Returns for each shape the number of its group (shapes less than `gap`
    metres apart, directly or through others, are in the same group)."""
    n = len(point_sets)
    if n == 1:
        return [0]
    hulls = [shapely.MultiPoint(p).convex_hull for p in point_sets]
    parent = list(range(n))

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i
    a, b = shapely.STRtree(hulls).query(hulls, predicate="dwithin", distance=gap)
    for i, j in zip(a, b):
        parent[root(i)] = root(j)
    return [root(i) for i in range(n)]


def fill_roofs(b):
    """Add the roofs that swissBUILDINGS3D is missing (the opposite of fill_walls).

    Sometimes the file has a building's walls but only PART of its roof: e.g. a
    5-floor block near the Chateau de Bethusy in Lausanne has walls 20 m high,
    but its only roof is that of a 6 m annex. Up close it is an open box (you
    see the inside of its walls); far away its box is only 6 m tall, because
    the box height comes from the roofs.

    So we look at the parts of the footprint (seen from above) that no roof
    covers: the building has a floor there, so it must have a roof too. Where
    such a part is big enough and walls stand around it, we put a flat roof on
    it, at the usual height of those walls. (A real inner courtyard is not
    affected: it has no floor, so it is not part of the footprint.)
    We don't compare with the building's other roofs: one building can have
    roofs at many heights (a long block near the Chapelle de Bethusy had a
    roof 1 m above the walls of its roofless part).
    Returns 1 if a roof was added, else 0."""
    if not b["walls"] or not b["floors"] or b["kind"] in CANOPY_KINDS:
        return 0
    fp = footprint(b)
    if fp is None:
        return 0
    ground = ground_of(b)
    cover = []
    for poly in b["roofs"]:
        ext = poly[0][:, :2]
        if len(ext) >= 3:
            q = Polygon(ext).buffer(0)
            if q.area > 0.01:
                cover.append(q)
    bare = fp.difference(shapely.union_all(cover).buffer(0.3)) if cover else fp
    # every wall piece seen from above: a line (its two farthest-apart corners) and its top
    wall_lines = []
    for poly in b["walls"]:
        r = poly[0]
        if len(r) >= 3:
            xy = r[:, :2]
            c = xy - xy.mean(axis=0)
            axis = np.linalg.svd(c, full_matrices=False)[2][0]  # main direction of the piece
            t = c @ axis
            a, e = xy[np.argmin(t)], xy[np.argmax(t)]
            if np.hypot(*(e - a)) > 0.1:
                wall_lines.append((LineString([a, e]), float(r[:, 2].max())))
    added = []
    for q in getattr(bare, "geoms", [bare]):
        # big enough, and not a thin sliver along an edge (at least 2 m wide)
        if q.geom_type != "Polygon" or q.area < 15 or q.buffer(-1.0).is_empty:
            continue
        # Height of the new roof: the wall pieces standing on this part's outline
        # (the length of each that runs within 1 m of it), each with its top
        # height; then the height that half of that wall length reaches (a
        # weighted median). The single highest wall could belong to a taller
        # neighbouring part and would lift the whole roof.
        band = q.exterior.buffer(1.0)
        tops, lens = [], []
        for line, wtop in wall_lines:
            ln = line.intersection(band).length
            if ln > 0.5:
                tops.append(wtop)
                lens.append(ln)
        if sum(lens) < 0.5 * q.exterior.length:
            continue  # walls on less than half the outline: not a closed, roofless room
        order = np.argsort(tops)
        cum = np.cumsum(np.array(lens)[order])
        top = float(np.array(tops)[order][np.searchsorted(cum, cum[-1] / 2)])
        if top - ground < 2.5:
            continue  # low walls only (a wall around a garden, a ramp): no roof
        q = shapely.geometry.polygon.orient(q, 1.0)  # counter-clockwise: the roof faces up
        rings = [np.column_stack([np.array(r.coords)[:-1], np.full(len(r.coords) - 1, top)])
                 for r in [q.exterior, *q.interiors]]
        added.append(rings)
    if added:
        _add(b, "roofs", added)
    return int(bool(added))


def _add(b, key, pieces):
    """Add roof or wall pieces to building b. For roofs, widen its roof height range,
    measured on the roof surfaces themselves (not the DACH_MAX/DACH_MIN fields,
    which describe a whole database entry, possibly spread over many buildings)."""
    b[key] += pieces
    if key == "roofs" and pieces:
        zs = np.concatenate([r[:, 2] for poly in pieces for r in poly])
        b["roof_max"] = max(b.get("roof_max", -1e9), float(zs.max()))
        b["roof_min"] = min(b.get("roof_min", 1e9), float(zs.min()))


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


def roof_flatness(b):
    """Average "upness" of the roof surfaces, weighted by their area:
    1.0 = all horizontal (flat roofs, terraces), lower = sloped roofs."""
    up = total = 0.0
    for poly in b["roofs"]:
        r = poly[0]
        if len(r) < 3:
            continue
        # the cross product of two edges: its length is twice the triangle's area,
        # its vertical part says how horizontal the surface is
        n = np.cross(r[1] - r[0], r[2] - r[0])
        a = np.linalg.norm(n)
        if a > 1e-9:
            up += abs(n[2]); total += a
    return up / total if total else 1.0


def max_slope_rise(b):
    """Largest height difference within ONE roof surface (0 for flat roofs)."""
    rise = 0.0
    for poly in b["roofs"]:
        z = poly[0][:, 2]
        if len(z):
            rise = max(rise, float(z.max() - z.min()))
    return rise


# A building is a "landmark" when its far box would stand, on average, more than
# LANDMARK_GAP metres above its real roofs, over a volume of more than
# LANDMARK_VOLUME m3 (so small sheds and ordinary houses on slopes never qualify).
LANDMARK_GAP = 6.0
LANDMARK_VOLUME = 3000.0


def box_gap(b, fp, ground, box_top):
    """Average height (m) by which the far box (flat top at box_top over the whole
    footprint fp) stands above the real building, measured on a 1 m grid.

    For an ordinary building it is about 0. For Valere in Sion (one
    swissBUILDINGS3D "building" covering a whole castle on a hilltop: walls,
    courtyards, a church) it is tens of metres: the box is a 67 m block where
    the real complex is mostly low walls with a church at the top."""
    if fp.area < 150 or box_top - ground < 10:
        return 0.0  # small or low: a box is good enough
    x0, y0, x1, y1 = fp.bounds
    gx, gy = np.meshgrid(np.arange(x0 + 0.5, x1, 1.0), np.arange(y0 + 0.5, y1, 1.0))
    gx, gy = gx.ravel(), gy.ravel()
    inside = shapely.contains_xy(fp, gx, gy)
    gx, gy = gx[inside], gy[inside]
    if not len(gx):
        return 0.0
    top = np.full(len(gx), ground)  # no roof above a point: the real building is the ground there
    for poly in b["roofs"]:
        for a, p, c in _triangles(poly):
            # the grid points inside this triangle (seen from above): barycentric coordinates
            sel = ((gx >= min(a[0], p[0], c[0])) & (gx <= max(a[0], p[0], c[0]))
                   & (gy >= min(a[1], p[1], c[1])) & (gy <= max(a[1], p[1], c[1])))
            if not sel.any():
                continue
            det = (p[1] - c[1]) * (a[0] - c[0]) + (c[0] - p[0]) * (a[1] - c[1])
            if abs(det) < 1e-9:
                continue  # a vertical roof piece: no area seen from above
            x, y = gx[sel], gy[sel]
            l1 = ((p[1] - c[1]) * (x - c[0]) + (c[0] - p[0]) * (y - c[1])) / det
            l2 = ((c[1] - a[1]) * (x - c[0]) + (a[0] - c[0]) * (y - c[1])) / det
            l3 = 1 - l1 - l2
            ok = (l1 >= -1e-6) & (l2 >= -1e-6) & (l3 >= -1e-6)
            z = l1 * a[2] + l2 * p[2] + l3 * c[2]
            idx = np.flatnonzero(sel)[ok]
            top[idx] = np.maximum(top[idx], z[ok])
    return float(np.maximum(box_top - top, 0).mean())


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
        # Roof height for the far box. "Highest minus lowest roof point" is wrong for
        # big stepped buildings (e.g. the terraces of the Flon in Lausanne): it gave
        # 20-40 m pointed roofs that don't exist. A real sloped roof only rises from
        # its own lower edge to its ridge, so measure every roof surface on its own.
        rh = min(max(rmax - rmin, 0.0), max_slope_rise(b))
        # Flat or pitched? Look at the roof surfaces themselves: a stepped tower
        # with flat terraces has a big height range but no slope at all.
        flat = rh < 0.8 or roof_flatness(b) > 0.95
        tags["roof:shape"] = "flat" if flat else "hipped"
        if not flat:
            tags["roof:height"] = f"{rh:.2f}"
        if b["kind"] in CANOPY_KINDS:
            tags["building"] = "roof"
        # How badly does a box show this building? (see box_gap)
        gap = box_gap(b, fp, g, rmax - (0.0 if flat else rh))
        # "ridge" = real height of the highest roof point (same units as the terrain):
        # build_buildings() puts the far box's top exactly there (see below)
        recs.append({"id": n + 1, "tags": tags, "poly": fp, "part": False, "uid": uid, "ridge": rmax,
                     # "landmark": the box would be a big wrong block (a castle on a hill,
                     # a stepped complex): its real shape is shown at every distance instead
                     "landmark": gap * fp.area if gap > LANDMARK_GAP and gap * fp.area > LANDMARK_VOLUME else 0.0,
                     # A construction site when surveyed if ALL its roofs were "Im Bau": then
                     # OSM may know the finished building. (Walls or a floor marked "Im Bau"
                     # under a finished roof are fine: e.g. the MCBA in Lausanne.)
                     "site": bool(b["roof_kinds"]) and b["roof_kinds"] <= SITE_KINDS})
    return recs


# ----------------------------------------------------------------------------- 3b. detailed meshes
def _open(ring):
    """Drop the repeated closing point of a ring (first point == last point)."""
    return ring[:-1] if len(ring) > 3 and np.abs(ring[0] - ring[-1]).max() < 1e-6 else ring


def _triangles(poly):
    """A planar 3D polygon (outline + holes) -> list of triangles (3 points each).

    Triangles stay as they are. Everything else (quads, and the big concave
    faces of e.g. a stepped tower facade) is triangulated properly:
      1. find the polygon's plane (its normal, with "Newell's method"),
      2. express every point in 2 coordinates on that plane,
      3. let shapely cut the flat polygon into triangles ("constrained
         Delaunay": respects concave outlines and holes, adds no new points),
      4. put the original 3D points back on the triangle corners.
    (A simple "fan" from the first corner only works for convex shapes: on a
    stepped facade it draws triangles in the air and leaves holes.)"""
    rings = [_open(r) for r in poly if len(_open(r)) >= 3]
    if not rings:
        return []
    outer = rings[0]
    if len(rings) == 1 and len(outer) == 3:
        return [tuple(outer)]
    # Newell's method: a robust normal for any planar polygon
    nx = ny = nz = 0.0
    for p, q in zip(outer, np.roll(outer, -1, axis=0)):
        nx += (p[1] - q[1]) * (p[2] + q[2])
        ny += (p[2] - q[2]) * (p[0] + q[0])
        nz += (p[0] - q[0]) * (p[1] + q[1])
    n = np.array([nx, ny, nz])
    if np.linalg.norm(n) < 1e-9:
        return []
    n /= np.linalg.norm(n)
    # two axes lying in the plane
    u = np.cross(n, [0.0, 0.0, 1.0]) if abs(n[2]) < 0.9 else np.cross(n, [1.0, 0.0, 0.0])
    u /= np.linalg.norm(u)
    v = np.cross(n, u)
    o = outer[0]
    to2d = lambda r: np.column_stack([(r - o) @ u, (r - o) @ v])
    lookup = {}  # rounded 2D point -> original 3D point
    for r in rings:
        for p3, p2 in zip(r, to2d(r)):
            lookup[(round(p2[0], 3), round(p2[1], 3))] = p3
    try:
        flat = Polygon(to2d(outer), [to2d(h) for h in rings[1:]])
        if not flat.is_valid:
            flat = flat.buffer(0)
        tris = shapely.constrained_delaunay_triangles(flat)
    except Exception:  # noqa: BLE001 - a broken face is skipped, not the whole city
        return []
    out = []
    for t in getattr(tris, "geoms", []):
        pts = [lookup.get((round(x, 3), round(y, 3))) for x, y in list(t.exterior.coords)[:3]]
        if all(p is not None for p in pts):
            out.append(tuple(pts))
    return out


def _rgb(c):
    return ((c >> 16) & 255, (c >> 8) & 255, c & 255)


# Long roof edges are checked in pieces of at most this length (metres): along
# one edge, the roof below or the real walls can change (e.g. half of the edge
# above a lower terrace, half above the street).
EDGE_STEP = 4.0


def _roof_planes(b):
    """Every roof piece seen from above (a shapely polygon), with the plane its
    corners lie on: z = a*x + b*y + c (a roof piece is flat). Pieces that are
    (nearly) vertical have no area seen from above and are left out."""
    polys, planes, rings3d = [], [], []
    for poly in b["roofs"]:
        rings = [_open(r) for r in poly if len(_open(r)) >= 3]
        if not rings:
            continue
        q = Polygon(rings[0][:, :2], [h[:, :2] for h in rings[1:]])
        if not q.is_valid:
            q = q.buffer(0)
        if q.is_empty or q.area < 0.05:
            continue
        pts = np.vstack(rings)
        A = np.column_stack([pts[:, 0], pts[:, 1], np.ones(len(pts))])
        planes.append(np.linalg.lstsq(A, pts[:, 2], rcond=None)[0])
        polys.append(q)
        rings3d.append(rings)
    return polys, np.array(planes).reshape(-1, 3), rings3d


def _wall_profiles(b):
    """The real walls seen from above, for the wall-top lookup in fill_walls():
    per wall piece a line (its main direction, seen from above), and all wall
    edges as (wall number, origin x, y, direction x, y, t0, t1, z0, z1): t =
    metres along the line, z = height. The top of a wall at a point is the
    highest of its edges passing over that point (a gable wall is higher in
    the middle)."""
    lines, rows = [], []
    for poly in b["walls"]:
        r = _open(poly[0])
        if len(r) < 3:
            continue
        xy = r[:, :2]
        a = xy.mean(axis=0)
        c = xy - a
        axis = np.linalg.svd(c, full_matrices=False)[2][0]
        t = c @ axis
        if t.max() - t.min() < 0.1:
            continue
        k = len(lines)
        lines.append(LineString([a + t.min() * axis, a + t.max() * axis]))
        t1, z1 = np.r_[t[1:], t[:1]], np.r_[r[1:, 2], r[:1, 2]]
        rows.append(np.column_stack([np.full(len(t), k), np.tile([a[0], a[1], axis[0], axis[1]], (len(t), 1)),
                                     t, t1, r[:, 2], z1]))
    return lines, (np.vstack(rows) if rows else np.zeros((0, 9)))


def fill_walls(b, ground):
    """Add the walls that swissBUILDINGS3D is missing, under every roof edge.

    swissBUILDINGS3D sometimes has only the roof of a building (no floor, no
    walls: e.g. Le Grand-Chemin 136/138 in Epalinges, built 2020), or walls
    that stop metres below the roof: Route du Village 1a, or only one part of
    a building, like the west wing of the Musee cantonal des Beaux-Arts in
    Lausanne. Or a roof stands high above a lower roof of the same building
    with nothing in between: north of the CHUV in Lausanne, a building under
    construction when surveyed has its 9 m base with walls, and the 30 m
    higher roof of the finished building, without walls. Seen close up, such
    a roof floats in the air, or a box has an open band under its roof.

    So we walk along the edges of EVERY roof piece (seen from above), in steps
    of at most EDGE_STEP metres, and look just outside the edge:
      - another roof piece about as high or higher there: the edge is inside
        the roof (two pieces of the same roof, or a taller part whose own
        walls come down here): nothing to add;
      - a lower roof there (a terrace step) or none (the ground): a wall must
        go from there up to the edge. If the real walls under the edge reach
        less than 1.5 m below it, they are enough; otherwise we add a vertical
        strip from the top of the real walls (or the lower roof, or the
        ground) up to the roof edge.

    Returns (polygon, outward) pairs: the polygon in the same format as the
    real wall pieces ([ring], each ring an (n, 3) array), so it is drawn by
    the same code, and the direction (x, y) it must face (see _faces_in)."""
    if not b["roofs"] or b["kind"] in CANOPY_KINDS:
        return []  # open shelters and carports really have no walls
    polys, planes, rings3d = _roof_planes(b)
    if not polys:
        return []
    # the roof edges, cut into steps: start and end (x, y, z), and the piece they belong to
    P, Q, K = [], [], []
    for k, rings in enumerate(rings3d):
        for r in rings:
            P.append(r)
            Q.append(np.r_[r[1:], r[:1]])
            K.append(np.full(len(r), k))
    P, Q, K = np.vstack(P), np.vstack(Q), np.concatenate(K)
    ln = np.hypot(Q[:, 0] - P[:, 0], Q[:, 1] - P[:, 1])
    ok = ln >= 0.05
    P, Q, K, ln = P[ok], Q[ok], K[ok], ln[ok]
    if not len(P):
        return []
    n = np.ceil(ln / EDGE_STEP).astype(int)
    e = np.repeat(np.arange(len(P)), n)  # the edge of each step
    j = np.arange(len(e)) - np.repeat(np.cumsum(n) - n, n)  # its number along the edge
    f0, f1 = (j / n[e])[:, None], ((j + 1) / n[e])[:, None]
    A = P[e] + f0 * (Q[e] - P[e])
    B = P[e] + f1 * (Q[e] - P[e])
    own = K[e]
    d = B[:, :2] - A[:, :2]
    d /= np.linalg.norm(d, axis=1)[:, None]
    h = np.column_stack([d[:, 1], -d[:, 0]])  # perpendicular, to the right of the edge
    mid = (A[:, :2] + B[:, :2]) / 2
    # which side is outside the edge's own piece?
    # (5 cm to each side: roof pieces can be very thin slivers)
    inside_r = np.zeros(len(A), bool)
    inside_l = np.zeros(len(A), bool)
    for k, q in enumerate(polys):
        m = own == k
        pr, pl = mid[m] + 0.05 * h[m], mid[m] - 0.05 * h[m]
        inside_r[m] = shapely.contains_xy(q, pr[:, 0], pr[:, 1])
        inside_l[m] = shapely.contains_xy(q, pl[:, 0], pl[:, 1])
    keep = inside_r != inside_l  # else: a sliver, or a broken piece
    out_dir = np.where(inside_l[:, None], h, -h)
    A, B, own, mid, out_dir = A[keep], B[keep], own[keep], mid[keep], out_dir[keep]
    if not len(A):
        return []
    # the highest OTHER roof piece just outside each edge step (looked for
    # 0.1 and 0.4 m away: the next piece can be a thin sliver, or a few
    # centimetres away)
    below = np.full(len(A), -np.inf)
    tree = shapely.STRtree(polys)
    for dist in (0.1, 0.4):
        probe = mid + dist * out_dir
        ip, ik = tree.query(shapely.points(probe), predicate="intersects")
        other = ik != own[ip]
        ip, ik = ip[other], ik[other]
        z = planes[ik, 0] * probe[ip, 0] + planes[ik, 1] * probe[ip, 1] + planes[ik, 2]
        np.maximum.at(below, ip, z)
    top = np.minimum(A[:, 2], B[:, 2])
    need = below < top - 1.5  # no roof outside, or one more than 1.5 m lower
    if not need.any():
        return []
    # the real walls under the edge steps that still need one: the top of
    # every wall piece less than 1.5 m away, at the step's middle
    lines, W = _wall_profiles(b)
    idx = np.nonzero(need)[0]
    wall_top = np.full(len(idx), -np.inf)
    if lines:
        wp, wk = shapely.STRtree(lines).query(shapely.points(mid[idx]), predicate="dwithin", distance=1.5)
        if len(wp):
            # every (step, edge of a nearby wall) pair
            first = np.searchsorted(W[:, 0], np.arange(len(lines)))
            cnt = np.diff(np.r_[first, len(W)])
            pr = np.repeat(np.arange(len(wp)), cnt[wk])
            ed = np.repeat(first[wk], cnt[wk]) + (np.arange(len(pr)) - np.repeat(np.cumsum(cnt[wk]) - cnt[wk], cnt[wk]))
            w, m = W[ed], mid[idx[wp[pr]]]
            tp = (m[:, 0] - w[:, 1]) * w[:, 3] + (m[:, 1] - w[:, 2]) * w[:, 4]
            # (a step beyond the wall's ends counts as standing at the nearest end)
            lo_all = np.full(len(lines), np.inf); hi_all = np.full(len(lines), -np.inf)
            np.minimum.at(lo_all, W[:, 0].astype(int), np.minimum(W[:, 5], W[:, 6]))
            np.maximum.at(hi_all, W[:, 0].astype(int), np.maximum(W[:, 5], W[:, 6]))
            wid = w[:, 0].astype(int)
            tp = np.clip(tp, lo_all[wid], hi_all[wid])
            t0, t1, z0, z1 = w[:, 5], w[:, 6], w[:, 7], w[:, 8]
            span = np.abs(t1 - t0)
            on = (np.minimum(t0, t1) <= tp + 1e-6) & (np.maximum(t0, t1) >= tp - 1e-6)
            f = np.clip((tp - t0) / np.where(span > 1e-6, t1 - t0, 1.0), 0, 1)
            z = np.where(span > 1e-6, z0 + f * (z1 - z0), np.maximum(z0, z1))
            z = np.where(on, z, -np.inf)
            np.maximum.at(wall_top, wp[pr], z)
    bottom = np.maximum(np.maximum(ground, below[idx]), wall_top - 0.05)  # overlap a little: no slit
    # where the real walls (or the roof below) reach less than 1.5 m below the edge, they are enough
    out = []
    for i, bot in zip(idx, bottom):
        if top[i] - bot < 1.5:
            continue
        a, e = A[i], B[i]
        quad = np.array([[a[0], a[1], bot], [e[0], e[1], bot], [e[0], e[1], e[2]], [a[0], a[1], a[2]]])
        out.append(([quad], out_dir[i]))
    return out


def _unique(rows):
    """Merge identical corners. rows: (n, k) integers.
    Returns (the distinct rows, in order of first use; for each input row, the
    number of its distinct row). Triangles share many corners, so this saves
    about a third of the data."""
    if not len(rows):
        return rows, np.zeros(0, np.int64)
    u, first, inv = np.unique(rows, axis=0, return_index=True, return_inverse=True)
    order = np.argsort(first)  # first-use order: neighbours stay together (compresses better)
    rank = np.empty_like(order)
    rank[order] = np.arange(len(order))
    return u[order], rank[inv.ravel()]


def _planes(a, dtype):
    """Columns of `a` one after another ("planes"), each column's bytes split
    the same way: all 1st bytes, then all 2nd bytes... gzip compresses
    such sorted-by-kind data much better than mixed records."""
    a = np.ascontiguousarray(np.asarray(a).astype(dtype).T)
    size = np.dtype(dtype).itemsize
    return b"".join(a.view(np.uint8).reshape(len(a), -1, size)[:, :, k].tobytes()
                    for k in range(size)) if a.size else b""


def pack_chunk(W, R):
    """Pack one chunk's wall and roof triangles into a compact byte string.

    W: rows of (x, y, z, u, v, r, g, b, style), R: rows of (x, y, z, r, g, b),
    3 rows per triangle. Layout (little-endian; read by web/src/world/detailed.js):
      "B3D2", uint32 nWallCorners, nWallIdx, nRoofCorners, nRoofIdx
      float32 x0, y0, z0, step     positions = (x0, y0, z0) + stored * step
      walls: corners as planes: x, y, z (uint16, difference to the previous
             corner), u, v (int16, 1/512 texture), r, g, b, style (uint8);
             then the triangle corner numbers (int32, difference to the previous)
      roofs: x, y, z (uint16 differences), r, g, b (uint8); corner numbers
    Every plane is split into byte planes (see _planes)."""
    P = np.vstack([W[:, :3], R[:, :3]]) if len(W) + len(R) else np.zeros((1, 3))
    lo = P.min(axis=0)
    # 1 cm steps, coarser only if the chunk is more than 655 m high or wide
    step = max(0.01, float((P.max(axis=0) - lo).max()) / 65535)
    out = []
    for M, ncol in ((W, 9), (R, 6)):
        q = np.round((M[:, :3] - lo) / step).astype(np.int64)
        # Rounding can squash a very thin triangle flat (zero area): it would get
        # no valid lighting normal in the browser (black flickering squares), so drop it.
        t = q.reshape(-1, 3, 3)
        ok = np.abs(np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0])).sum(axis=1) > 0
        ok = np.repeat(ok, 3)
        q, M = q[ok], M[ok]
        if ncol == 9:
            uv = np.clip(np.round(M[:, 3:5] * 512), -32768, 32767).astype(np.int64)
            rows = np.column_stack([q, uv, M[:, 5:9].astype(np.int64)])
        else:
            rows = np.column_stack([q, M[:, 3:6].astype(np.int64)])
        U, idx = _unique(rows)
        # differences to the previous corner / number: small values, many repeats
        dq = np.diff(U[:, :3], axis=0, prepend=0) & 0xFFFF
        di = np.diff(idx, prepend=0)
        out.append((len(U), len(idx), _planes(dq, "<u2")
                    + (_planes(U[:, 3:5], "<i2") + _planes(U[:, 5:9], "u1") if ncol == 9
                       else _planes(U[:, 3:6], "u1"))
                    + _planes(di, "<i4")))
    (nw, nwi, wbytes), (nr, nri, rbytes) = out
    return (b"B3D2" + struct.pack("<IIII", nw, nwi, nr, nri) + struct.pack("<4f", *lo, step)
            + wbytes + rbytes)


# At most this many triangles of landmark buildings, which are drawn at every
# distance (Valere in Sion is about 20,000).
LANDMARK_BUDGET = 150_000


def pick_landmarks(blds, scores):
    """The landmark buildings to show at every distance: the worst boxes first
    (scores: {uid: wrong volume in m3}, see box_gap), until LANDMARK_BUDGET."""
    chosen, used = set(), 0
    for uid in sorted(scores, key=scores.get, reverse=True):
        b = blds[uid]
        # rough triangle count: a polygon with n corners makes n - 2 triangles
        # (plus the walls fill_walls may add: not counted, they are few)
        n = sum(max(len(r) - 2, 1) for poly in b["walls"] + b["roofs"] for r in poly)
        if used + n > LANDMARK_BUDGET:
            continue
        chosen.add(uid)
        used += n
    return chosen


def _outline(b):
    """The building seen from above: its floors (the footprint on the ground),
    or, for a building without floors, its roofs."""
    parts = []
    for poly in (b["floors"] or b["roofs"]):
        ext = poly[0][:, :2]
        if len(ext) >= 3:
            q = Polygon(ext).buffer(0)
            if q.area > 0.01:
                parts.append(q)
    if not parts:
        return None
    u = shapely.union_all(parts).buffer(0.05)
    shapely.prepare(u)
    return u


def _faces_in(tris, outline, cen):
    """For each wall triangle: True if it must be flipped to face outwards.

    Walls are drawn one-sided: from behind, a wall is invisible. So each must
    face OUT of the building. Turning them away from the building's centre is
    wrong for courtyards, L-shaped or curved blocks: there the walls on the
    inner side ended up facing inwards, invisible from outside, and the roofs
    above them seemed to float in the air (e.g. the long block on Rue Centrale
    in Lausanne, east of the Grand-Pont, had 29% of its walls invisible).
    So we look at the building's outline seen from above: 0.4 m in front of
    the wall must be outside, 0.4 m behind it inside. Only where that doesn't
    tell (a wall inside the building, or no outline) the centre rule is used."""
    if not tris:
        return []
    T = np.array(tris)  # (n, 3 corners, xyz)
    nrm = np.cross(T[:, 1] - T[:, 0], T[:, 2] - T[:, 0])
    mid = T.mean(axis=1)
    h = nrm[:, :2] / np.maximum(np.linalg.norm(nrm[:, :2], axis=1), 1e-9)[:, None]
    flip = (h * (mid[:, :2] - cen[:2])).sum(axis=1) < 0  # the centre rule
    if outline is not None:
        front = shapely.contains_xy(outline, mid[:, 0] + 0.4 * h[:, 0], mid[:, 1] + 0.4 * h[:, 1])
        back = shapely.contains_xy(outline, mid[:, 0] - 0.4 * h[:, 0], mid[:, 1] - 0.4 * h[:, 1])
        flip = np.where(front & ~back, True, np.where(back & ~front, False, flip))
    return flip.tolist()


def write_detail_chunks(blds, info, city, out_dir, chunk, floor_h, landmarks=()):
    """Write the real triangles of every building, grouped by 500 m chunk.

    info: {uid: {"wc", "rc", "style"}} wall colour, roof colour and facade style
    chosen by build_buildings() (so near and far versions look the same).
    landmarks: uids of buildings shown at EVERY distance (see box_gap): they go
    into separate files b3d/L<cx>_<cz>.bin.gz that the browser loads once and
    never unloads (their far boxes are left out of buildings.json.gz).

    Positions are browser coordinates (x, y up, z = -north); every 3 corners
    make one triangle, facing outwards / upwards. See pack_chunk() for the
    file layout of b3d/<cx>_<cz>.bin.gz.
    Returns (index of the normal chunks, index of the landmark chunks)."""
    tex_w, tex_h = 12.0, 4 * floor_h  # the facade texture covers 4 bays of 3 m x 4 floors
    walls, roofs = {}, {}
    synthesized = 0  # buildings that got missing walls added (see fill_walls)
    for uid, b in blds.items():
        if uid not in info or not (b["walls"] or b["roofs"]):
            continue  # not built (too small), or only a floor: nothing to draw
        inf, g = info[uid], b["ground"]
        if not (b["floors"] or b["walls"]):
            # A building with only a roof has no floor telling us where the ground
            # is: take it from the terrain instead ("base" = 1 m below the lowest
            # terrain point under the building, as for the far box).
            g = inf["base"] + 1.0
        # the real walls, plus the strips that are missing under the roof edges
        extra = fill_walls(b, g)
        wall_polys = b["walls"] + [poly for poly, _ in extra]
        synthesized += bool(extra)
        if not wall_polys + b["roofs"]:
            continue
        cen = np.vstack([r for poly in wall_polys + b["roofs"] for r in poly]).mean(axis=0)
        outline = _outline(b)
        key = (int((cen[0] - city.xmin) // chunk), int((city.ymax - cen[1]) // chunk), uid in landmarks)
        wl, rl = walls.setdefault(key, []), roofs.setdefault(key, [])
        bw = []  # this building's wall corners (moved to wl below)
        wr, wg, wb = _rgb(inf["wc"])
        # roof colour per piece: pitched pieces and flat pieces (see build_buildings)
        rc_pitched, rc_flat = _rgb(inf.get("rc_pitched", inf["rc"])), _rgb(inf.get("rc_flat", inf["rc"]))
        tris = [t for poly in b["walls"] for t in _triangles(poly)]
        flip = _faces_in(tris, outline, cen)
        # the added walls know which way they face (fill_walls): no guessing
        for poly, outward in extra:
            for t in _triangles(poly):
                nrm = np.cross(t[1] - t[0], t[2] - t[0])
                tris.append(t)
                flip.append(bool(nrm[0] * outward[0] + nrm[1] * outward[1] < 0))
        for (a, bb, c), fl in zip(tris, flip):
            nrm = np.cross(bb - a, c - a)
            ln = np.linalg.norm(nrm)
            if ln < 1e-6:
                continue
            nrm /= ln
            if fl:  # make it face outwards (see _faces_in)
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
                bw.append([p[0], p[2], -p[1], (p[0] * t[0] + p[1] * t[1]) / tex_w, (p[2] - g) / tex_h,
                           wr, wg, wb, inf["style"]])
        if bw:
            # u (metres along the wall / 12) can reach +-500 far from the city
            # centre. The facade texture repeats every 1.0 in u, so we can subtract
            # a whole number per building: small numbers fit in pack_chunk's int16.
            shift = math.floor(min(v[3] for v in bw))
            for v in bw:
                v[3] -= shift
            wl.extend(bw)
        for poly in b["roofs"]:
            for a, bb, c in _triangles(poly):
                nrm = np.cross(bb - a, c - a)
                if np.linalg.norm(nrm) < 1e-6:
                    continue
                if nrm[2] < 0:  # roofs face up
                    bb, c = c, bb
                # flat = within ~12 degrees of horizontal
                rr, rg, rb = rc_flat if abs(nrm[2]) > 0.978 * np.linalg.norm(nrm) else rc_pitched
                for p in (a, bb, c):
                    rl.append((p[0], p[2], -p[1], rr, rg, rb))
    out_dir.mkdir(parents=True, exist_ok=True)
    for f in out_dir.glob("*.bin.gz"):
        f.unlink()
    index, lm_index, total = [], [], 0
    for key in sorted(set(walls) | set(roofs)):
        W = np.array(walls.get(key, []), dtype=np.float64).reshape(-1, 9)
        R = np.array(roofs.get(key, []), dtype=np.float64).reshape(-1, 6)
        name = f"{'L' if key[2] else ''}{key[0]}_{key[1]}.bin.gz"
        with open(out_dir / name, "wb") as raw,                 gzip.GzipFile(fileobj=raw, mode="wb", compresslevel=9, mtime=0) as fh:
            fh.write(pack_chunk(W, R))
        (lm_index if key[2] else index).append([key[0], key[1], (len(W) + len(R)) // 3])
        total += (len(W) + len(R)) // 3
    log(f"  detailed meshes: {len(index)} chunks, {total:,} triangles "
        f"({synthesized} buildings got missing walls added under their roof edges)")
    if lm_index:
        log(f"  landmarks (real shape at every distance): {len(landmarks)} buildings, "
            f"{sum(t for _, _, t in lm_index):,} triangles in {len(lm_index)} files")
    return index, lm_index
