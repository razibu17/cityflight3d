#!/usr/bin/env python
"""CityFlight data pipeline.

Downloads OpenStreetMap data (Overpass) and swisstopo swissALTI3D terrain for a
city and writes compact files for the web viewer into web/data/<city>/.

    flycity_venv\\Scripts\\python tools\\build_city.py bern
    flycity_venv\\Scripts\\python tools\\build_city.py all

Coordinates written for the viewer: x = east (m), z = -north (m), y = altitude - baseAlt,
relative to the city centre in Swiss LV95 (EPSG:2056).
"""
# =============================================================================
#  HOW THIS FILE IS ORGANISED (read me first!)
# =============================================================================
#  This script is the "kitchen" of the project: it runs once per city on your
#  computer, downloads raw geographic data, cooks it into small files, and puts
#  them in web/data/<city>/. The browser app (web/src/...) only reads those
#  finished files; it never talks to OpenStreetMap or swisstopo itself.
#
#  The file is split into sections, each starting with a line like
#      # ----------------------------------------------------- terrain
#  In reading order:
#    1. imports and constants ......... settings you can tweak (grid size, ...)
#    2. download helpers .............. HTTP with retries + caching on disk
#    3. City class .................... converts GPS coordinates to metres
#    4. terrain ....................... height maps (swissALTI3D, Terrarium)
#    5. OSM geometry helpers .......... OSM elements -> shapely polygons/lines
#    6. building styles ............... colours, roof shapes, number of floors
#    7. roofs ......................... builds 3D roof triangles from outlines
#    8. buildings ..................... walls + roofs for every building
#    9. ground texture ................ paints the aerial-view image (ground.jpg)
#   10. trees, bridges, labels, water . one function each
#   11. build() ....................... the main recipe that calls all of the above
#   12. main() ........................ reads the command line
#
#  Libraries used (all installed in flycity_venv, see tools/requirements.txt):
#    numpy   - fast maths on big arrays of numbers (our height maps are 2D arrays)
#    shapely - geometry: polygons, lines, buffers, intersections, triangulation
#    pyproj  - converts between coordinate systems (GPS degrees <-> Swiss metres)
#    Pillow  - (PIL) draws and saves images
#    requests- downloads files over HTTP
#    tifffile- reads the GeoTIFF terrain tiles from swisstopo
# =============================================================================
#
# Standard-library modules (they come with Python, nothing to install):
import argparse
import gzip
import hashlib
import io
import json
import math
import os
import random
import re
import struct
import subprocess
import sys
import time
import warnings
from pathlib import Path

# Third-party modules (installed with pip into flycity_venv):
import numpy as np
import requests
import shapely
import tifffile
from PIL import Image, ImageDraw, ImageFilter
from pyproj import Transformer
from shapely.geometry import LineString, MultiLineString, Point, Polygon, box
from shapely.geometry.polygon import orient
from shapely.ops import linemerge, polygonize, unary_union

import sb3d  # swissBUILDINGS3D reader (tools/sb3d.py)
import gwr  # floor counts from the federal building register (tools/gwr.py)
import cadastre  # up-to-date building outlines from the cadastral survey (tools/cadastre.py)

# numpy prints a warning when it averages an array that only contains NaN
# ("Not a Number" = missing value). That is expected here, so we silence it.
warnings.filterwarnings("ignore", category=RuntimeWarning)

# ---- Paths -------------------------------------------------------------------
# __file__ is the path of this script. .parent is the folder it lives in (tools/).
# Path objects can be joined with "/" : ROOT / "cache" -> tools/cache
ROOT = Path(__file__).resolve().parent
CACHE = ROOT / "cache"
OUT_ROOT = ROOT.parent / "web" / "data"
# Polite identification sent with every web request (servers like to know who calls).
HEADERS = {"User-Agent": "cityflight-osm-viewer/0.1"}
# Overpass is a public web service that answers questions about OpenStreetMap
# ("give me all buildings in this box"). Several servers exist; we rotate between
# them because they are often busy. Only used when no local extract exists.
OVERPASS = [
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
]
# swisstopo publishes its terrain tiles through a "STAC" catalogue (a standard
# JSON API to search geodata). We ask it which 1 km x 1 km tiles cover our city.
STAC = "https://data.geo.admin.ch/api/stac/v0.9/collections/ch.swisstopo.swissalti3d/items"
# Free world-wide elevation tiles (lower resolution) used for the distant
# mountains around the city. Height is encoded in the RGB colour of PNG pixels.
TERRARIUM = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"

# ---- Tunable settings ------------------------------------------------------------
# Changing these changes the output; rebuild a city afterwards to see the effect.
RES = 4.0          # terrain grid (m)
CHUNK = 500.0      # building / tree chunk size (m)
FLOOR_H = 3.1      # storey height (m)
FAR_HALF = 40000   # far terrain half size (m)
FAR_STEP = 150     # far terrain grid (m)

# ---- Coordinate systems --------------------------------------------------------
# GPS uses degrees (longitude, latitude), code 4326 ("WGS84").
# Switzerland's official map grid "LV95" (code 2056) uses METRES east/north,
# which is what we want for 3D: 1 unit = 1 metre.
# always_xy=True means: always (x, y) = (east, north) = (lon, lat) order.
TO_LV95 = Transformer.from_crs(4326, 2056, always_xy=True)
TO_WGS = Transformer.from_crs(2056, 4326, always_xy=True)


# print() with flush=True: the text appears immediately even when the output is
# redirected to a log file (otherwise Python may buffer it).
def log(*a):
    print(*a, flush=True)


# ----------------------------------------------------------------------------- download helpers
# Download `url` and keep a copy at `path`. If that copy already exists we
# simply read it: this "cache" makes the second build of a city much faster
# and avoids downloading the same tile twice.
# Returns the bytes, or None if the server says 404 (file does not exist).
def http_get(url, path, retries=5):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and path.stat().st_size > 0:
        return path.read_bytes()
    # Wait 3 s after a failure, then 6, 12, ... ('exponential back-off').
    delay = 3
    for _ in range(retries):
        try:
            r = requests.get(url, headers=HEADERS, timeout=120)
            if r.status_code == 200:
                # Write to a temporary name, then rename: with --parallel, another
                # build may want the same tile and must never read a half-written file.
                part = path.with_name(f"{path.name}.{os.getpid()}.part")
                part.write_bytes(r.content)
                part.replace(path)
                return r.content
            if r.status_code == 404:
                return None
            log(f"    HTTP {r.status_code} for {url}")
        except requests.RequestException as e:
            log(f"    {e}")
        time.sleep(delay)
        delay *= 2
    raise SystemExit(f"Download failed: {url}")


# Send one Overpass query and return the parsed JSON answer.
# The answer is cached in tools/cache/ under a name made from a hash of the
# query text, so changing the query automatically triggers a new download.
def overpass(query, name):
    # A short fingerprint of the query text, e.g. '3fa2c9e01b7d'.
    key = hashlib.sha1(query.encode()).hexdigest()[:12]
    path = CACHE / f"osm_{name}_{key}.json"
    if path.exists():
        return json.loads(path.read_text(encoding="utf-8"))
    CACHE.mkdir(parents=True, exist_ok=True)
    delay = 15
    for attempt in range(40):
        # % (modulo) cycles through the server list: 0,1,2,3,0,1,...
        url = OVERPASS[attempt % len(OVERPASS)]
        log(f"  overpass '{name}' -> {url.split('/')[2]} (try {attempt + 1})")
        try:
            r = requests.post(url, data={"data": query}, headers=HEADERS, timeout=(20, 330))
            text = r.text
            # A good answer is JSON (starts with '{'); busy servers return HTML error pages.
            if r.status_code == 200 and text.lstrip().startswith("{"):
                data = json.loads(text)
                remark = data.get("remark", "")
                if "runtime error" in remark.lower():
                    raise RuntimeError(remark)
                path.write_text(text, encoding="utf-8")
                return data
            log(f"    HTTP {r.status_code}: {text[:100]!r}")
        except Exception as e:  # noqa: BLE001 - retry on anything
            log(f"    failed: {str(e)[:160]}")
        time.sleep(delay)
        delay = min(delay * 2, 120)
    raise SystemExit(f"Overpass query '{name}' failed on all endpoints")


# Big areas time out on Overpass, so we split the city into ~1.6 km tiles,
# query each tile separately and merge the results. Elements crossing tile
# borders come back several times; the `seen` dictionary keeps one copy each
# (the key (type, id) is unique in OpenStreetMap).
def overpass_tiled(template, name, city, tile_km=1.6):
    """Run a query (with @@BBOX@@ placeholder) over small tiles; merge and de-duplicate elements."""
    w, s, e, n = city.cfg["bbox"]
    width = (e - w) * 111.32 * math.cos(math.radians((s + n) / 2))
    height = (n - s) * 111.32
    nx, ny = max(1, math.ceil(width / tile_km)), max(1, math.ceil(height / tile_km))
    seen = {}
    for i in range(nx):
        for j in range(ny):
            tw, te = w + (e - w) * i / nx, w + (e - w) * (i + 1) / nx
            ts, tn = s + (n - s) * j / ny, s + (n - s) * (j + 1) / ny
            bb = f"{ts - 0.001:.5f},{tw - 0.001:.5f},{tn + 0.001:.5f},{te + 0.001:.5f}"
            d = overpass(template.replace("@@BBOX@@", bb), f"{name}_{i}_{j}")
            for el in d["elements"]:
                seen[(el["type"], el["id"])] = el
    log(f"  {name}: {nx}x{ny} tiles, {len(seen)} elements")
    return {"elements": list(seen.values())}


# ----------------------------------------------------------------------------- city frame
# ---------------------------------------------------------------------------
# A City object knows WHERE the city is and how to convert coordinates.
#
# Local coordinates: we take the centre of the bounding box (E0, N0, in LV95
# metres) as the origin (0, 0). So x = metres east of the centre, y = metres
# north of the centre. Small numbers like 1250.5 are much nicer to work with
# (and more precise in the browser's 32-bit floats) than 2538250.5.
#
# Many height maps in this file are 2D numpy arrays ("grids") with one value
# every RES metres. Row 0 is the NORTH edge, column 0 the WEST edge, exactly
# like an image (which is also stored top row first).
# ---------------------------------------------------------------------------
class City:
    def __init__(self, cfg):
        self.cfg = cfg
        self.id = cfg["id"]
        # bbox = [west, south, east, north] in GPS degrees, from tools/cities.json
        w, s, e, n = cfg["bbox"]
        # Convert the 4 corners of the box to Swiss metres.
        xs, ys = TO_LV95.transform([w, e, e, w], [s, s, n, n])
        # Origin = box centre, rounded to 10 m so the numbers stay tidy.
        self.E0 = round((min(xs) + max(xs)) / 2 / 10) * 10
        self.N0 = round((min(ys) + max(ys)) / 2 / 10) * 10
        # Extent of the grid in local metres, snapped to multiples of RES.
        self.xmin = math.floor((min(xs) - self.E0) / RES) * RES
        self.xmax = math.ceil((max(xs) - self.E0) / RES) * RES
        self.ymin = math.floor((min(ys) - self.N0) / RES) * RES
        self.ymax = math.ceil((max(ys) - self.N0) / RES) * RES
        # Number of grid columns/rows (e.g. 2000 x 2000 cells of 4 m = 8 x 8 km).
        self.cols = int(round((self.xmax - self.xmin) / RES))
        self.rows = int(round((self.ymax - self.ymin) / RES))
        # The city rectangle as a shapely polygon (used to clip things).
        self.rect = box(self.xmin, self.ymin, self.xmax, self.ymax)
        # Overpass expects 'south,west,north,east' (a different order than ours!).
        self.ovp_bbox = f"{s - 0.001},{w - 0.001},{n + 0.001},{e + 0.001}"
        # 'core' = the start-view target; buildings near it get more floors (city centre).
        tx, ty = self.proj(*cfg["start"]["target"][:2])
        self.core = (float(tx), float(ty))
        # How recent each data source is (filled in while building, saved in
        # meta.json and shown on the city cards of the start menu).
        self.sources = {}

    # GPS degrees -> local metres (x east, y north). Works on single numbers and on whole arrays.
    def proj(self, lon, lat):
        e, n = TO_LV95.transform(lon, lat)
        return np.asarray(e) - self.E0, np.asarray(n) - self.N0

    # Read the value of `grid` at any point (x, y), even between grid cells.
    # "Bilinear" means: take the 4 surrounding cells and blend them according to
    # how close the point is to each one (like a weighted average). This gives
    # smooth heights instead of a staircase.
    def sample(self, grid, x, y):
        """Bilinear sample of a RES grid (row 0 = north) at local map coords."""
        # fractional column/row index; -0.5 because a cell's value sits at the cell CENTRE
        fj = (np.asarray(x, dtype=np.float64) - self.xmin) / RES - 0.5
        fi = (self.ymax - np.asarray(y, dtype=np.float64)) / RES - 0.5
        # clip = stay inside the grid, so points outside get the edge value
        fj = np.clip(fj, 0, grid.shape[1] - 1.0001)
        fi = np.clip(fi, 0, grid.shape[0] - 1.0001)
        j0 = np.floor(fj).astype(int)
        i0 = np.floor(fi).astype(int)
        # tj, ti in [0, 1) = how far we are between the two neighbouring cells
        tj = fj - j0
        ti = fi - i0
        return (grid[i0, j0] * (1 - ti) * (1 - tj) + grid[i0, j0 + 1] * (1 - ti) * tj
                + grid[i0 + 1, j0] * ti * (1 - tj) + grid[i0 + 1, j0 + 1] * ti * tj)

    # Pillow draws polygons in pixel coordinates. When an image has exactly one
    # pixel per grid cell, this converts map metres to those pixel coordinates.
    def grid_px(self, coords):
        """map coords -> pixel coords of the RES grid image."""
        return [((x - self.xmin) / RES, (self.ymax - y) / RES) for x, y in coords]


# ----------------------------------------------------------------------------- terrain
# ---------------------------------------------------------------------------
# DEM = "Digital Elevation Model": a grid of ground heights (metres above sea).
# swissALTI3D gives one height every 2 m, in 1 km x 1 km GeoTIFF tiles
# (500 x 500 pixels). We
#   1. ask the STAC catalogue which tiles exist around the city,
#   2. download each tile once (cached in tools/cache/dem/),
#   3. paste them into one big "mosaic" array,
#   4. average 2x2 blocks of 2 m pixels into our 4 m grid (RES).
# Returns a 2D numpy array of shape (rows, cols).
# ---------------------------------------------------------------------------
def load_dem(city):
    w, s, e, n = city.cfg["bbox"]
    feats, url = [], f"{STAC}?bbox={w - 0.01},{s - 0.01},{e + 0.01},{n + 0.01}&limit=100"
    # The catalogue answers in pages of 100 items; follow the 'next' link until there is none.
    while url:
        r = requests.get(url, headers=HEADERS, timeout=60)
        r.raise_for_status()
        d = r.json()
        feats += d["features"]
        url = next((l["href"] for l in d.get("links", []) if l.get("rel") == "next"), None)
    # tiles[(km_east, km_north)] = (year, download_url). Keep the most recent survey year.
    tiles = {}
    for f in feats:
        # Tile ids look like 'swissalti3d_2019_2538-1152': year 2019, tile starting at
        # 2538 km east, 1152 km north. The regular expression extracts the 3 numbers.
        m = re.match(r"swissalti3d_(\d{4})_(\d+)-(\d+)", f["id"])
        if not m:
            continue
        year, ek, nk = int(m[1]), int(m[2]), int(m[3])
        href = next((a["href"] for k, a in f["assets"].items() if k.endswith(".tif") and "_2_2056" in k), None)
        if href and (ek, nk) not in tiles or (href and tiles[(ek, nk)][0] < year):
            tiles[(ek, nk)] = (year, href)
    Emin, Emax = city.E0 + city.xmin, city.E0 + city.xmax
    Nmin, Nmax = city.N0 + city.ymin, city.N0 + city.ymax
    ek0, ek1 = int(Emin // 1000), int((Emax - 1e-6) // 1000)
    nk0, nk1 = int(Nmin // 1000), int((Nmax - 1e-6) // 1000)
    log(f"  DEM: {len(tiles)} tiles listed, mosaic {ek1 - ek0 + 1}x{nk1 - nk0 + 1} km")
    # Start with NaN (missing) everywhere; tiles fill it in. 500 px per km at 2 m.
    mosaic = np.full(((nk1 - nk0 + 1) * 500, (ek1 - ek0 + 1) * 500), np.nan, np.float32)
    years = []  # survey year of every tile used (shown in the start menu)
    for ek in range(ek0, ek1 + 1):
        for nk in range(nk0, nk1 + 1):
            t = tiles.get((ek, nk))
            if not t:
                continue
            years.append(t[0])
            raw = http_get(t[1], CACHE / "dem" / t[1].rsplit("/", 1)[1])
            if raw is None:
                continue
            a = tifffile.imread(io.BytesIO(raw)).astype(np.float32)
            # -9999 is the GeoTIFF 'no data' value: mark it as missing.
            a[a < -1000] = np.nan
            # Row offset counts from the NORTH, hence (nk1 - nk).
            r0, c0 = (nk1 - nk) * 500, (ek - ek0) * 500
            mosaic[r0:r0 + a.shape[0], c0:c0 + a.shape[1]] = a[:500, :500]
    # f = how many 2 m pixels per grid cell along one side (2 for RES = 4 m).
    f = int(RES / 2)
    c0 = int(round((Emin - ek0 * 1000) / 2))
    r0 = int(round(((nk1 + 1) * 1000 - Nmax) / 2))
    # Cut out exactly our city rectangle, then reshape (rows*f, cols*f) into
    # (rows, f, cols, f) so that nanmean over axes 1 and 3 averages each f x f
    # block: a classic numpy trick to downsample without any loop.
    sub = mosaic[r0:r0 + city.rows * f, c0:c0 + city.cols * f].reshape(city.rows, f, city.cols, f)
    dem = np.nanmean(sub, axis=(1, 3))
    # Fill any remaining holes with the lowest height, so later maths never sees NaN.
    if np.isnan(dem).any():
        dem[np.isnan(dem)] = np.nanmin(dem)
    city.sources["terrain"] = year_range(years)
    return dem.astype(np.float64)


def year_range(years):
    """[2016, 2023, 2023, 2023] -> "2016–2023" (or "2023" if all the same; None if empty)."""
    years = [int(y) for y in years if y]
    if not years:
        return None
    lo, hi = min(years), max(years)
    return str(lo) if lo == hi else f"{lo}–{hi}"


# The swissALTI3D data only covers the city rectangle. For the horizon (hills,
# Alps, the other side of the lake) we build a coarse 80 x 80 km height grid
# from AWS "Terrarium" tiles: free web-map tiles where each pixel's colour
# encodes a height:  height = R*256 + G + B/256 - 32768  (metres).
def load_far(city):
    """Low-res surrounding terrain (AWS Terrarium tiles, ~55 m) for the horizon."""
    n = int(2 * FAR_HALF / FAR_STEP) + 1
    xs = np.linspace(-FAR_HALF, FAR_HALF, n)
    # meshgrid turns two 1D lists into 2D arrays of x and y for every grid point.
    X, Y = np.meshgrid(xs, -xs)  # row 0 = north
    lon, lat = TO_WGS.transform(X + city.E0, Y + city.N0)
    # Web-map tiles use the "Web Mercator" projection and a zoom level z: at zoom
    # 11 the world is 2^11 x 2^11 tiles of 256 px. These two formulas are the
    # standard lon/lat -> global pixel conversion used by every web map.
    z = 11
    scale = 2 ** z * 256
    px = (lon + 180) / 360 * scale
    lr = np.radians(lat)
    py = (1 - np.log(np.tan(lr) + 1 / np.cos(lr)) / math.pi) / 2 * scale
    tx0, tx1 = int(px.min() // 256), int(px.max() // 256)
    ty0, ty1 = int(py.min() // 256), int(py.max() // 256)
    mos = np.zeros(((ty1 - ty0 + 1) * 256, (tx1 - tx0 + 1) * 256), np.float32)
    log(f"  far terrain: {(tx1 - tx0 + 1) * (ty1 - ty0 + 1)} terrarium tiles")
    for tx in range(tx0, tx1 + 1):
        for ty in range(ty0, ty1 + 1):
            raw = http_get(TERRARIUM.format(z=z, x=tx, y=ty), CACHE / "terrarium" / f"{z}_{tx}_{ty}.png")
            im = np.asarray(Image.open(io.BytesIO(raw)).convert("RGB"), dtype=np.float32)
            h = im[..., 0] * 256 + im[..., 1] + im[..., 2] / 256 - 32768
            mos[(ty - ty0) * 256:(ty - ty0 + 1) * 256, (tx - tx0) * 256:(tx - tx0 + 1) * 256] = h
    # Same bilinear blending as City.sample, but on the tile mosaic.
    fx = px - tx0 * 256 - 0.5
    fy = py - ty0 * 256 - 0.5
    x0 = np.clip(np.floor(fx).astype(int), 0, mos.shape[1] - 2)
    y0 = np.clip(np.floor(fy).astype(int), 0, mos.shape[0] - 2)
    tx_, ty_ = np.clip(fx - x0, 0, 1), np.clip(fy - y0, 0, 1)
    h = (mos[y0, x0] * (1 - tx_) * (1 - ty_) + mos[y0, x0 + 1] * tx_ * (1 - ty_)
         + mos[y0 + 1, x0] * (1 - tx_) * ty_ + mos[y0 + 1, x0 + 1] * tx_ * ty_)
    return h.astype(np.float64), xs


# Fit the far terrain to the city and to the lake (heights relative to base_alt):
#   - under the city rectangle it is lowered by 40 m, so it never covers the detailed terrain;
#   - outside, lake cells go 4 m under the lake surface, and land stays 3 m or more above it
#     (closer, the two surfaces would flicker in the distance).
# The browser draws the lake as a plane that continues outside the city. Between the
# last lowered point and the first one outside, the far terrain is a slope: where the
# land is less than 40 m above the lake, that slope would dip under the lake and draw
# a false river along the border. So under dry land it stays just above the lake.
def fit_far(city, far, fxs, terrain, lake_level):
    FX, FY = np.meshgrid(fxs, -fxs)
    inside = (FX > city.xmin - 50) & (FX < city.xmax + 50) & (FY > city.ymin - 50) & (FY < city.ymax + 50)
    low = far - 40
    if lake_level is not None:
        # The far source gives lakes a height within about 0.5 m of their level.
        far = np.where(far < lake_level + 0.5, np.minimum(far, lake_level - 4), np.maximum(far, lake_level + 3))
        # "dry": no city terrain near the lake level within one far step around the point
        k = int(FAR_STEP / RES) + 1
        for i, j in zip(*np.nonzero(inside)):
            c = int((FX[i, j] - city.xmin) / RES)
            r = int((city.ymax - FY[i, j]) / RES)
            if terrain[max(r - k, 0):r + k, max(c - k, 0):c + k].min() > lake_level + 1:
                low[i, j] = max(low[i, j], lake_level + 0.5)
    return np.where(inside, low, far)


# ---- small grid tools (pure numpy, no loops over cells) ----------------------
# Each cell becomes the minimum of itself and its 8 neighbours; repeated k
# times. Trick: np.pad adds a 1-cell border, then the 9 shifted views
# p[i:i+rows, j:j+cols] line up every cell with one of its neighbours.
def shift_min(a, k, fill):
    """3x3 neighbourhood min, k times (numpy only)."""
    for _ in range(k):
        p = np.pad(a, 1, constant_values=fill)
        a = np.min([p[i:i + a.shape[0], j:j + a.shape[1]] for i in range(3) for j in range(3)], axis=0)
    return a


# Grow a True/False mask by k cells in every direction (a cell becomes True if any neighbour is True).
def dilate(mask, k):
    for _ in range(k):
        p = np.pad(mask, 1)
        mask = np.any([p[i:i + mask.shape[0], j:j + mask.shape[1]] for i in range(3) for j in range(3)], axis=0)
    return mask


# Terrain steps against buildings. swissALTI3D counts some platforms as ground:
# the roof of the parking next to the Lausanne-Flon station is drivable from the
# upper street, so the terrain there stands 17 m above the road below. The real
# step is the parking's facade, but a 4 m grid cannot make a vertical wall: the
# step became a slope sticking out over the road, a grey torn strip in front of
# the facade. Such a slope is pushed under the building: a cell touching a
# building, higher than any ground around it outside buildings, and at least
# `step` metres above flat low ground within `rad` cells, takes the height of
# that low ground. Hillsides are left alone: there the ground outside also rises
# on the uphill side, and slopes of a street are never that steep.
def sink_cliffs(terrain, footprints, city, rad=2, step=3.0):
    img = Image.new("L", (city.cols, city.rows), 0)
    d = ImageDraw.Draw(img)
    for poly, _ in footprints:
        if poly.area >= 60:
            d.polygon(city.grid_px(poly.exterior.coords), fill=1)
    bld = np.asarray(img, dtype=bool)
    rows, cols = terrain.shape
    out = terrain.copy()
    # 1. Inside a building, the terrain may not stand above its roof: there it is
    #    a platform swissALTI3D counts as ground (the parking's roof deck), and
    #    it showed through the real roof as a torn grey patch.
    roof = Image.new("I", (cols, rows), 0)
    rd = ImageDraw.Draw(roof)
    for poly, top in sorted(footprints, key=lambda q: q[1]):
        if poly.area >= 60:
            rd.polygon(city.grid_px(poly.exterior.coords), fill=int(round((top + 1000) * 10)))
    roof = np.asarray(roof, dtype=np.float64) / 10 - 1000
    # (1.5 m below it: the far box and the real roof are not always at exactly the same height)
    above = bld & (out > roof - 1.5)
    out[above] = roof[above] - 1.5
    n = int(above.sum())

    def window(a, r, fn):
        p = np.pad(a, r, constant_values=np.nan)
        win = np.stack([p[i:i + rows, j:j + cols] for i in range(2 * r + 1) for j in range(2 * r + 1)])
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", RuntimeWarning)  # all-NaN windows inside big buildings
            return fn(win, axis=0)
    # 2. Just outside a building, slopes that only come from it.
    for _ in range(2):  # the cells against the wall first, then the ones they uncovered
        t_out = np.where(bld, np.nan, out)
        lo, hi = window(t_out, rad, np.nanmin), window(t_out, rad, np.nanmax)
        flat = window(t_out, 1, np.nanmax) - window(t_out, 1, np.nanmin) < 1.0  # flat ground (a road, a square)
        lo_flat = window(np.where(flat, t_out, np.nan), rad, np.nanmin)
        b_hi = window(np.where(bld, out, np.nan), 1, np.nanmax)
        cand = (~bld & dilate(bld, 1) & (out >= hi - 1.0) & (out - lo_flat > step)
                & np.isfinite(lo_flat) & (b_hi >= out - 0.5))
        out[cand] = lo_flat[cand]
        n += int(cand.sum())
    return out, n


# For water: how many cells away from the shore is each water cell (0 = at
# the shore, up to kmax far out). Used for foam and shallow-water colour.
def erode_dist(mask, kmax):
    """Approximate distance (in cells) to the mask border, capped at kmax.
    The grid edge does not count as a border (water continues beyond the city)."""
    dist = np.zeros(mask.shape, np.float32)
    m = mask.copy()
    for k in range(1, kmax + 1):
        p = np.pad(m, 1, mode="edge")
        m = np.all([p[i:i + m.shape[0], j:j + m.shape[1]] for i in range(3) for j in range(3)], axis=0)
        dist[m] = k
    return dist


# Save heights compactly as 16-bit integers (2 bytes instead of 8):
#     stored = round((height - hmin) / hscale)
# The browser undoes it with height = hmin + stored * hscale. With 65000 steps
# the precision is about 1-2 cm, far better than needed.
def enc_u16(a):
    hmin = float(np.floor(a.min()))
    rng = float(a.max()) - hmin
    hscale = max(0.01, rng / 65000)
    q = np.clip(np.round((a - hmin) / hscale), 0, 65535).astype("<u2")
    return q, hmin, hscale


# ---- smaller files ---------------------------------------------------------------
# Every data file is gzip-compressed (the browser unpacks it with
# DecompressionStream, see web/src/data.js). mtime=0 keeps the files identical
# from one build to the next when nothing changed.
def write_gz(path, data):
    if isinstance(data, str):
        data = data.encode("utf-8")
    with open(path, "wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", compresslevel=9, mtime=0) as f:
        f.write(data)


# gzip finds repeated byte patterns. A height grid has few exact repeats, but
# neighbouring cells have almost the same height. So we store, for each cell,
# only the DIFFERENCE to the cell on its left (small numbers, which repeat a lot),
# and put all low bytes first, then all high bytes ("byte planes": the high
# bytes are nearly all 0 or 255 and compress very well). About 2x smaller.
def byte_planes(q):
    """uint16 array -> bytes: all low bytes, then all high bytes."""
    b = np.ascontiguousarray(q, dtype="<u2").view(np.uint8).reshape(-1, 2)
    return b[:, 0].tobytes() + b[:, 1].tobytes()


def pack_grid(q, cols):
    """uint16 grid (row after row) -> row differences as byte planes."""
    g = q.reshape(-1, cols).astype(np.int32)
    g[:, 1:] = np.diff(g, axis=1)  # keep the first column, then differences
    return byte_planes((g & 0xFFFF).astype("<u2"))  # & 0xFFFF: negative numbers wrap around


# Old file names from before the files were compressed: removed when a city is
# rebuilt, so no stale copies stay behind.
OLD_FILES = ["terrain.bin", "surface.bin", "far.bin", "water.bin", "trees.bin", "roads.bin",
             "bridges.json", "labels.json"]


# ----------------------------------------------------------------------------- OSM geometry
# ---------------------------------------------------------------------------
# OpenStreetMap (OSM) in one paragraph: the map is made of
#   - nodes: single points with lat/lon (a tree, a fountain, a place name),
#   - ways: ordered lists of nodes (a road, or a closed ring = a building),
#   - relations: groups of ways (e.g. a lake with islands = "multipolygon").
# Every element has "tags": key=value pairs that say what it is, e.g.
# building=yes, height=21, roof:shape=hipped, highway=primary, name=...
# Our JSON files contain each way's coordinates in "geometry".
#
# coords_of: list of {"lat", "lon"} -> numpy array of local (x, y) metres.
# ---------------------------------------------------------------------------

def coords_of(geom, city):
    g = [p for p in geom if p]
    if not g:
        return None
    x, y = city.proj(np.array([p["lon"] for p in g]), np.array([p["lat"] for p in g]))
    return np.column_stack([x, y])


# Shapely operations can return a Polygon, a MultiPolygon, a
# GeometryCollection, ... This flattens any of them into a plain list of Polygons.
def flat_polys(g):
    if g is None or g.is_empty:
        return []
    if g.geom_type == "Polygon":
        return [g]
    if hasattr(g, "geoms"):
        return [p for sub in g.geoms for p in flat_polys(sub)]
    return []


# Repair a self-intersecting polygon. buffer(0) is a well-known shapely trick for that.
def fix(p):
    if not p.is_valid:
        p = p.buffer(0)
    return flat_polys(p)


# Turn one OSM element into a list of shapely Polygons (in local metres).
#   - a closed way (first point == last point) is one polygon,
#   - a multipolygon relation: its "outer" ways form the outline, its "inner"
#     ways are holes (courtyards, islands). polygonize() glues the pieces of
#     ways together into closed rings.
def el_polygons(el, city):
    if el["type"] == "way":
        if "geometry" not in el:
            return []
        c = coords_of(el["geometry"], city)
        # np.hypot = length of a vector: here, distance between first and last point.
        if c is None or len(c) < 4 or np.hypot(*(c[0] - c[-1])) > 0.5:
            return []
        return fix(Polygon(c))
    if el["type"] == "relation":
        outers, inners = [], []
        for m in el.get("members", []):
            if m.get("type") != "way" or not m.get("geometry"):
                continue
            c = coords_of(m["geometry"], city)
            if c is None or len(c) < 2:
                continue
            (inners if m.get("role") == "inner" else outers).append(LineString(c))
        if not outers:
            return []
        try:
            res = unary_union(list(polygonize(unary_union(outers))))
            if inners:
                res = res.difference(unary_union(list(polygonize(unary_union(inners)))))
        except Exception:  # noqa: BLE001 - broken multipolygons are skipped
            return []
        return [q for p in flat_polys(res) for q in fix(p)]
    return []


# An OSM way as an open line: array of (x, y) points, or None.
def el_line(el, city):
    if el["type"] != "way" or "geometry" not in el:
        return None
    c = coords_of(el["geometry"], city)
    if c is None or len(c) < 2:
        return None
    return c


# OSM tag values are text written by volunteers: "12", "12.5 m", "12,5", "40'"...
# Find the first number in the text; convert feet to metres if needed.
def parse_num(v):
    if v is None:
        return None
    m = re.search(r"-?\d+(?:[.,]\d+)?", str(v))
    if not m:
        return None
    x = float(m.group().replace(",", "."))
    if "'" in str(v) or "ft" in str(v):
        x *= 0.3048
    return x


# ---- building styles ---------------------------------------------------------
# Colours are written as hexadecimal RGB numbers: 0xRRGGBB, e.g. 0xF2F0EA is
# red F2 (242), green F0 (240), blue EA (234) = an off-white.
NAMED_COLOURS = {
    "white": 0xF2F0EA, "beige": 0xE6D8B8, "yellow": 0xE8D38A, "lightyellow": 0xF0E6B0, "cream": 0xF0E6CC,
    "orange": 0xD98A4E, "red": 0xA9473A, "darkred": 0x7F3328, "maroon": 0x6E2E26, "brown": 0x7A5238,
    "sienna": 0x8E5A3A, "tan": 0xC8AE88, "grey": 0x8E8C88, "gray": 0x8E8C88, "lightgrey": 0xC2C0BB,
    "lightgray": 0xC2C0BB, "darkgrey": 0x5E5D5A, "darkgray": 0x5E5D5A, "silver": 0xB8B8B4, "black": 0x3A3A3A,
    "green": 0x5E7D4A, "darkgreen": 0x3F5A35, "blue": 0x52708C, "pink": 0xD9A6A0, "copper": 0x6F9C88,
}


# OSM colour tags may be '#aabbcc', '#abc' or a word like 'red'. Returns 0xRRGGBB or None.
def parse_colour(v):
    if not v:
        return None
    v = v.strip().lower().replace(" ", "")
    if v.startswith("#"):
        h = v[1:]
        if len(h) == 3:
            h = "".join(c * 2 for c in h)
        try:
            return int(h[:6], 16)
        except ValueError:
            return None
    return NAMED_COLOURS.get(v)


# Palettes: when OSM gives no colour, we pick one at random from these lists.
# Plaster walls for old buildings, concrete for modern ones, terracotta or
# slate for pitched roofs, grey for flat roofs.
PLASTER = [0xEFE6D2, 0xF3EEE4, 0xE8DCC0, 0xE9D3A8, 0xF1E3C8, 0xDDD5C8, 0xE7C9A0, 0xF2EFE8,
           0xD9CDB8, 0xE3D7C3, 0xEBDDB5, 0xD8C3A5]
CONCRETE = [0xD8D6D0, 0xC9C6BF, 0xE4E2DC, 0xBFC3C4, 0xD0CCC2, 0xB9B6AE]
TERRACOTTA = [0xB5533A, 0xA8462F, 0xC0623F, 0x9C4A35, 0xB8674A, 0x8E3F2C, 0xC4714F, 0xA65A40, 0xAD4F36]
SLATE = [0x5B5D63, 0x6A6763, 0x55585C]
FLATROOF = [0x8D8A84, 0x9B978F, 0x7F7D78, 0xA39F96, 0x8A877F]
GREENROOF = 0x6F7D5A

# Sets of OSM building=* values, used by the guessing rules below.
# A Python set answers "is X in it?" very fast.
FLAT_TYPES = {"industrial", "warehouse", "commercial", "retail", "garage", "garages", "carport", "parking",
              "hangar", "service", "construction", "roof", "stadium", "grandstand", "hospital",
              "supermarket", "transformer_tower", "storage_tank", "bunker", "greenhouse", "train_station",
              "sports_hall", "manufacture"}
SMALL_TYPES = {"garage", "garages", "shed", "carport", "hut", "kiosk", "cabin", "roof", "greenhouse",
               "service", "barn", "farm_auxiliary", "toilets", "transformer_tower"}
HOUSE_TYPES = {"house", "detached", "semidetached_house", "bungalow", "terrace", "villa", "farm"}
CHURCH_TYPES = {"church", "cathedral", "chapel"}


# Decide the roof shape: "flat", "hipped" (4 sloped sides), "pyramidal" or "dome".
# 1. If OSM says it (roof:shape=...), trust it.
# 2. Otherwise guess: industrial/large/tall buildings get flat roofs; small
#    ones mostly get hipped roofs (typical of Swiss old towns).
# `rng` is a random generator seeded with the building id, so every rebuild
# makes the SAME random choice for the same building.
def roof_shape_of(tags, is_part, btype, area, levels, rng):
    s = (tags.get("roof:shape") or "").lower()
    if s:
        if s in ("flat", "skillion"):
            return "flat"
        if s in ("pyramidal", "cone", "spire", "tented"):
            return "pyramidal"
        if s in ("dome", "onion", "round"):
            return "dome"
        if s in ("gabled", "saltbox", "gambrel", "half-hipped"):
            return "gabled"
        return "hipped"
    if is_part or btype in FLAT_TYPES:
        return "flat"
    if btype in CHURCH_TYPES:
        return "hipped"
    if area > 2500 or levels >= 9:
        return "flat"
    if area > 900 or levels >= 7:
        return "hipped" if rng.random() < 0.35 else "flat"
    return "hipped" if rng.random() < 0.9 else "flat"


# Most OSM buildings have no height. Guess a number of floors from the type,
# the footprint area (m2) and the distance to the city centre (taller in the centre).
def estimate_levels(btype, area, dist_core, rng):
    if btype in SMALL_TYPES or area < 45:
        return 1
    if btype in HOUSE_TYPES:
        return rng.choice([2, 2, 3])
    if btype in CHURCH_TYPES:
        return 6
    if btype in ("industrial", "warehouse", "commercial", "retail", "supermarket"):
        return rng.choice([2, 3, 3, 4])
    if area < 110:
        return rng.choice([1, 2, 2])
    if dist_core < 1300:
        return rng.choice([3, 4, 4, 5, 5, 5, 6])
    return rng.choice([2, 3, 3, 4, 4, 5])


# ----------------------------------------------------------------------------- roofs
# ---------------------------------------------------------------------------
# Graphics cards only draw triangles. To draw a flat polygon (a flat roof, a
# bridge deck) we cut it into triangles. "Constrained Delaunay" triangulation
# does that while respecting the polygon's edges and holes.
# Returns: verts = array of (x, y) points, tris = array of index triples
# (each row says "triangle made of points 3, 7 and 8").
# ---------------------------------------------------------------------------
# ---- basins ------------------------------------------------------------------------
# Small ponds and fountain pools (e.g. on the Esplanade de Montbenon) on the 4 m
# water grid came out as angular patches, all "shore" foam, sunk 2 m into the
# ground. They are drawn on their own instead: the exact outline, a calm water
# surface at ground level and a stone rim around it.
BASIN_MAX = 3000.0  # m2: bigger water areas stay on the water grid
BASIN_SLOPE = 2.5   # m: a pond whose outline rises more than this (a hillside) stays too


def find_basins(city, water, dem):
    """The water polygons drawn as basins: small, on fairly level ground, and not
    touching any other water (so no piece of a river or lake)."""
    small = [p for p in water if 4 < p.area < BASIN_MAX]
    if not small:
        return []
    tree = shapely.STRtree(water)
    inner = city.rect.buffer(-5)
    out = []
    for p in small:
        if not inner.contains(p) or len(tree.query(p.buffer(3.0), predicate="intersects")) > 1:
            continue
        ext = np.array(p.exterior.coords)
        h = city.sample(dem, ext[:, 0], ext[:, 1])
        if np.ptp(h) <= BASIN_SLOPE:
            out.append(p)
    return out


def basin_meshes(city, basins, dem):
    """Water surface (rows for water.bin: x, y, z, shore, flowX, flowZ + indices)
    and stone rim (bridges.json layout: v, i, c) for every basin."""
    WV, WI, V, I, C = [], [], [], [], []
    stone = (184, 175, 162)

    def quad(a, b, c, d):
        base = len(V)
        V.extend([a, b, c, d])
        C.extend([stone] * 4)
        I.extend([base, base + 1, base + 2, base, base + 2, base + 3])

    for p in basins:
        p = orient(p.simplify(0.2), 1.0)
        ext = np.array(p.exterior.coords)
        g = city.sample(dem, ext[:, 0], ext[:, 1])
        level = float(g.max()) + 0.1       # water surface
        top = level + 0.25                 # top of the rim
        bottom = float(g.min()) - 0.6      # the outer rim wall goes into the ground
        inner = p.buffer(-0.35, join_style="mitre")
        inner = max(flat_polys(inner), key=lambda q: q.area) if not inner.is_empty else p
        # water surface: shore 0.5 = calm, no foam (see web/src/world/water.js)
        vv, tt = triangulate(inner)
        base = len(WV)
        WV.extend([(x, level, -y, 0.5, 0.0, 0.0) for x, y in vv])
        WI.extend((tt + base).ravel().tolist())
        # rim top: the ring between the outline and the water
        for q in flat_polys(p.difference(inner)):
            rv, rt = triangulate(q)
            b0 = len(V)
            V.extend([(x, top, -y) for x, y in rv])
            C.extend([stone] * len(rv))
            I.extend([int(k) + b0 for t in rt for k in (t[0], t[2], t[1])])  # CCW in map coords -> facing up
        # outer wall (down into the ground) and inner wall (down into the water)
        for ring, y0 in [(p.exterior, bottom)] + [(r, level - 0.4) for r in [inner.exterior]]:
            c = np.array(ring.coords)
            for k in range(len(c) - 1):
                (x0, z0), (x1, z1) = (c[k, 0], -c[k, 1]), (c[k + 1, 0], -c[k + 1, 1])
                quad((x0, y0, z0), (x1, y0, z1), (x1, top, z1), (x0, top, z0))
    return WV, WI, {"v": [round(float(a), 2) for q in V for a in q], "i": I, "c": [int(a) for q in C for a in q]}


def triangulate(poly):
    """Constrained triangulation; returns (verts Nx2, tris Mx3) with CCW triangles."""
    tri = shapely.constrained_delaunay_triangles(poly)
    idx, verts, tris = {}, [], []
    for t in getattr(tri, "geoms", []):
        cs = list(t.exterior.coords)[:3]
        face = []
        # Reuse a point if we already have it (same rounded coordinates), so triangles share vertices.
        for c in cs:
            k = (round(c[0], 4), round(c[1], 4))
            if k not in idx:
                idx[k] = len(verts)
                verts.append(c)
            face.append(idx[k])
        tris.append(face)
    verts = np.array(verts, dtype=np.float64).reshape(-1, 2)
    tris = np.array(tris, dtype=np.int64).reshape(-1, 3)
    return verts, ccw(verts, tris)


# Make every triangle Counter-Clock-Wise (seen from above). 3D engines use the
# winding order to know which side of a triangle is the front. The sign of the
# 2D cross product tells the orientation; we swap two corners when it's negative.
def ccw(v2, tris):
    if len(tris) == 0:
        return tris
    a, b, c = v2[tris[:, 0]], v2[tris[:, 1]], v2[tris[:, 2]]
    cross = (b[:, 0] - a[:, 0]) * (c[:, 1] - a[:, 1]) - (b[:, 1] - a[:, 1]) * (c[:, 0] - a[:, 0])
    flip = cross < 0
    tris = tris.copy()
    tris[flip] = tris[flip][:, [0, 2, 1]]
    return tris


# After shrinking an outline ring `o` (outer) into `i` (inner), pair up their
# points: the inner ring may start at a different corner, so try every
# rotation and keep the one where corresponding points are closest.
# Returns the rotated inner ring, or None if the shapes don't correspond.
def match_ring(o, i, d):
    n = len(o)
    if len(i) != n or n < 3:
        return None
    best, bk = None, 0
    for k in range(n):
        dist = np.hypot(*(o - np.roll(i, -k, axis=0)).T).max()
        if best is None or dist < best:
            best, bk = dist, k
    if best > d * 6 + 0.5:
        return None
    return np.roll(i, -bk, axis=0)


# Build a pitched (sloped) roof the simple way:
#   1. shrink the outline inwards by a distance d (poly.buffer(-d)),
#   2. lift the shrunken outline by h = d * tan(pitch angle),
#   3. connect each outer edge to the matching inner edge with 2 triangles
#      (these are the sloped roof faces),
#   4. close the top with a flat triangulated cap.
# If d is as big as the largest circle that fits in the outline, the cap
# shrinks to (almost) a point: a pyramid. Real "straight skeleton" roofs are
# more complex; this approximation looks right for most buildings.
# Returns (verts Nx3 with z = height above wall top, tris, roof height) or None.
def roof_inset(poly, pitch, shape):
    try:
        # radius of the largest circle that fits inside the outline
        rad = shapely.maximum_inscribed_circle(poly, 0.2).length
    except Exception:  # noqa: BLE001
        return None
    dmax = rad if shape == "pyramidal" else 12.0
    d0 = min(rad * 0.985, dmax)
    # Try a big inset first; if the shape breaks (splits in two, loses a hole), retry 18% smaller.
    for k in range(7):
        d = d0 * (0.82 ** k)
        if d < 1.0:
            return None
        # negative buffer = shrink; 'mitre' keeps sharp corners (no rounding)
        ins = poly.buffer(-d, join_style="mitre", mitre_limit=8.0)
        if ins.is_empty or ins.geom_type != "Polygon" or len(ins.interiors) != len(poly.interiors):
            continue
        ins = orient(ins, 1.0)
        ring_o = [np.array(poly.exterior.coords)[:-1]] + [np.array(r.coords)[:-1] for r in poly.interiors]
        ring_i_raw = [np.array(ins.exterior.coords)[:-1]] + [np.array(r.coords)[:-1] for r in ins.interiors]
        # pair interiors by nearest centroid
        ring_i = [ring_i_raw[0]]
        pool = list(range(1, len(ring_i_raw)))
        for ro in ring_o[1:]:
            if not pool:
                break
            c = ro.mean(axis=0)
            j = min(pool, key=lambda q: np.hypot(*(ring_i_raw[q].mean(axis=0) - c)))
            pool.remove(j)
            ring_i.append(ring_i_raw[j])
        if len(ring_i) != len(ring_o):
            continue
        matched = [match_ring(ro, ri, d) for ro, ri in zip(ring_o, ring_i)]
        if any(m is None for m in matched):
            continue
        # trigonometry: horizontal run d and slope angle -> vertical rise h
        h = d * math.tan(math.radians(pitch))
        verts, tris = [], []
        for ro, ri in zip(ring_o, matched):
            n, base = len(ro), len(verts)
            # outer ring at height 0, inner ring at height h
            verts += [(x, y, 0.0) for x, y in ro] + [(x, y, h) for x, y in ri]
            for j in range(n):
                a, b = base + j, base + (j + 1) % n
                c, dd = base + n + (j + 1) % n, base + n + j
                tris += [(a, b, c), (a, c, dd)]
        cv, ct = triangulate(ins)
        base = len(verts)
        verts += [(x, y, h) for x, y in cv]
        tris += [tuple(t + base) for t in ct]
        verts = np.array(verts)
        tris = ccw(verts[:, :2], np.array(tris, dtype=np.int64))
        return verts, tris, h
    return None


# ----------------------------------------------------------------------------- roof details
# ---------------------------------------------------------------------------
# Real roofs are more than a sloped surface. This section adds:
#   - eaves: the roof sticks out EAVE metres beyond the walls, with a visible
#     underside ("soffit") and edge ("fascia"),
#   - gabled roofs (two slopes + triangular gable walls) for rectangular houses,
#   - dormers (small windows sticking out of the roof) and chimneys,
#   - parapets: a low wall around flat roofs, with a stone "coping" on top.
#
# Pieces that are NOT part of the main roof surface go into a `Detail` object:
# a list of triangles, each with a colour "key" ('wall', 'glass', 'chimney'...)
# that build_buildings() later turns into a real colour.
#
# All coordinates here are map coordinates: x east, y north, z = height above
# the wall top. (Converted to the browser's x, y-up, z-south at the very end.)
# ---------------------------------------------------------------------------
EAVE = 0.45            # roof overhang beyond the walls (m)
GABLE_OVERHANG = 0.3   # overhang at the gable ends (m)
ROOF_THICK = 0.14      # thickness of the roof slab, visible at the eaves (m)
PARAPET = 0.8          # height of the low wall around flat roofs (m)


class Detail:
    """A bag of extra triangles for one building: (p0, p1, p2, colour key)."""

    def __init__(self):
        self.tris = []

    def tri(self, a, b, c, key, normal):
        # Make the triangle face `normal` (the side that should be visible).
        # The cross product of two edges is perpendicular to the triangle; its
        # direction follows the vertex order (right-hand rule). If it points the
        # wrong way, swapping two vertices flips it.
        a, b, c = np.asarray(a, float), np.asarray(b, float), np.asarray(c, float)
        if np.dot(np.cross(b - a, c - a), normal) < 0:
            b, c = c, b
        self.tris.append((a, b, c, key))

    def quad(self, a, b, c, d, key, normal):
        # 4 corners in order around the quad -> 2 triangles
        self.tri(a, b, c, key, normal)
        self.tri(a, c, d, key, normal)


def add_fascia(det, edge_loop):
    """The outer edge of the roof slab ("fascia"): a vertical strip ROOF_THICK
    high along edge_loop, the roof's outer boundary (list of (x, y, z))."""
    loop = np.asarray(edge_loop, float)
    centre = loop[:, :2].mean(axis=0)
    for p, q in zip(loop, np.roll(loop, -1, axis=0)):
        mid = (p[:2] + q[:2]) / 2
        out = np.append(mid - centre, 0.0)  # roughly "away from the building"
        det.quad(p, q, q - (0, 0, ROOF_THICK), p - (0, 0, ROOF_THICK), "soffit", out)


def hipped_roof(poly, pitch, shape, det):
    """Hipped / pyramidal roof with eaves. Returns (verts, tris, height, height_fn) or None."""
    # Steep roofs (spires, tower tops) get no overhang: on a 85 deg slope a 45 cm
    # overhang would hang down many metres and hide the tower.
    eave = EAVE if pitch <= 55 else 0.0
    ext = poly.buffer(eave, join_style="mitre", mitre_limit=3.0) if eave else poly  # the outline grown by the overhang
    if ext.geom_type != "Polygon":
        return None
    ext = orient(ext, 1.0)
    r = roof_inset(ext, pitch, shape)
    if r is None:
        return None
    v, t, h = r
    tanp = math.tan(math.radians(pitch))
    drop = eave * tanp  # the roof keeps sloping down beyond the wall: its edge is this much lower
    v = v.copy()
    v[:, 2] -= drop
    d_ext = h / tanp  # how far in from the edge the slopes go (the inset distance)
    edge = [(x, y, -drop) for x, y in np.array(ext.exterior.coords)[:-1]]
    add_fascia(det, edge)
    # Soffit: the underside of the overhang only (the band between the wall line
    # and the roof edge), flat at the height of the roof edge, facing down.
    band = ext.difference(poly) if eave else None
    for piece in flat_polys(band):
        bv, bt = triangulate(piece)
        for tri in bt:
            a, b, c = ((bv[k][0], bv[k][1], -drop - ROOF_THICK) for k in tri)
            det.tri(a, b, c, "soffit", (0, 0, -1))
    boundary = ext.boundary

    def height_at(x, y):
        # On a hipped roof, the height grows with the distance to the nearest edge.
        return min(boundary.distance(Point(x, y)), d_ext) * tanp - drop

    return v, t, h - drop, height_at


def gabled_roof(poly, pitch, det):
    """Gabled roof (two slopes meeting at a ridge, triangular walls at both ends).
    Only for roughly rectangular outlines. Returns (verts, tris, height, height_fn, frame) or None."""
    rect = poly.minimum_rotated_rectangle
    if rect.geom_type != "Polygon" or poly.area < 0.88 * rect.area:
        return None  # not rectangular enough: a gable would look wrong
    c = np.array(rect.exterior.coords)[:4]
    e1, e2 = c[1] - c[0], c[2] - c[1]
    l1, l2 = np.hypot(*e1), np.hypot(*e2)
    # local frame: o = a corner, ax = along the ridge (long side), cr = across
    if l1 >= l2:
        o, ax, L, cr, W = c[0], e1 / l1, l1, e2 / l2, l2
    else:
        o, ax, L, cr, W = c[1], e2 / l2, l2, (c[0] - c[1]) / l1, l1
    if W < 4 or W > 22:
        return None
    tanp = math.tan(math.radians(pitch))
    E, G = (EAVE, GABLE_OVERHANG) if pitch <= 55 else (0.05, 0.05)  # no real overhang on very steep roofs
    zr, ze = W / 2 * tanp, -E * tanp  # ridge height, eave height

    def P(u, v, z):  # local (u along, v across, z up) -> map coordinates
        return (o[0] + ax[0] * u + cr[0] * v, o[1] + ax[1] * u + cr[1] * v, z)

    # the two roof slopes (main roof surface: gets the roof colour and tile pattern)
    faces = [
        (P(-G, -E, ze), P(L + G, -E, ze), P(L + G, W / 2, zr), P(-G, W / 2, zr)),
        (P(-G, W / 2, zr), P(L + G, W / 2, zr), P(L + G, W + E, ze), P(-G, W + E, ze)),
    ]
    verts, tris = [], []
    for f in faces:
        b = len(verts)
        verts += f
        for tri in ((b, b + 1, b + 2), (b, b + 2, b + 3)):
            p0, p1, p2 = (np.array(verts[k]) for k in tri)
            n = np.cross(p1 - p0, p2 - p0)
            tris.append(tri if n[2] > 0 else (tri[0], tri[2], tri[1]))  # make it face up
    verts, tris = np.array(verts), np.array(tris, dtype=np.int64)
    # gable walls: triangles under the roof at both ends
    for u, sign in ((0.0, -1), (L, 1)):
        det.tri(P(u, 0, 0), P(u, W, 0), P(u, W / 2, zr), "wall", np.append(ax * sign, 0))
    edge = [P(-G, -E, ze), P(L + G, -E, ze), P(L + G, W / 2, zr), P(L + G, W + E, ze), P(-G, W + E, ze), P(-G, W / 2, zr)]
    add_fascia(det, edge)
    # Soffits: the underside of the overhangs only, ROOF_THICK below the roof surface.
    T = ROOF_THICK
    z = lambda v: (W / 2 - abs(v - W / 2)) * tanp - T  # roof underside height across the house
    down = (0, 0, -1)
    for v0, v1 in ((-E, 0.0), (W, W + E)):  # along both long sides
        det.quad(P(-G, v0, z(v0)), P(L + G, v0, z(v0)), P(L + G, v1, z(v1)), P(-G, v1, z(v1)), "soffit", down)
    for u0, u1 in ((-G, 0.0), (L, L + G)):  # under both gable overhangs
        for v0, v1 in ((-E, W / 2), (W / 2, W + E)):
            det.quad(P(u0, v0, z(v0)), P(u1, v0, z(v0)), P(u1, v1, z(v1)), P(u0, v1, z(v1)), "soffit", down)

    def height_at(x, y):
        v = np.dot(np.array([x, y]) - o, cr)  # distance across the house
        return (W / 2 - abs(v - W / 2)) * tanp

    return verts, tris, zr, height_at, (o, ax, cr, L, W)


def add_dormer(det, F, n, t, height_at):
    """A dormer whose front is at point F (2D), facing out along -n (n points INTO
    the house, t along the eave). Skipped if the roof isn't high enough there."""
    w, hgt, depth = 1.5, 1.3, 2.4
    zf = height_at(*F)
    B = F + n * depth
    zb = height_at(*B)
    top = zf + hgt
    if zb < top - 0.05:
        return False  # the back of the dormer would stick out of the roof
    z0 = zf - 0.15
    FL, FR, BL, BR = F - t * w / 2, F + t * w / 2, B - t * w / 2, B + t * w / 2
    out = np.append(-n, 0.0)
    P3 = lambda p, z: (p[0], p[1], z)
    det.quad(P3(FL, z0), P3(FR, z0), P3(FR, top), P3(FL, top), "wall", out)         # front wall
    det.quad(P3(FL, z0), P3(BL, z0), P3(BL, top), P3(FL, top), "wall", np.append(-t, 0))  # side cheeks
    det.quad(P3(FR, z0), P3(BR, z0), P3(BR, top), P3(FR, top), "wall", np.append(t, 0))
    # window: slightly in front of the front wall so it isn't hidden by it
    g = -n * 0.03
    WL, WR = FL + t * 0.3 + g, FR - t * 0.3 + g
    det.quad(P3(WL, zf + 0.2), P3(WR, zf + 0.2), P3(WR, top - 0.22), P3(WL, top - 0.22), "glass", out)
    # small gabled roof on top, with a bit of overhang
    rz = top + 0.45
    FLo, FRo = FL - t * 0.15 - n * 0.25, FR + t * 0.15 - n * 0.25
    BLo, BRo = BL - t * 0.15, BR + t * 0.15
    Fc, Bc = F - n * 0.25, B
    det.quad(P3(FLo, top - 0.05), P3(BLo, top - 0.05), P3(Bc, rz), P3(Fc, rz), "roof", np.append(-t, 1.0))
    det.quad(P3(FRo, top - 0.05), P3(BRo, top - 0.05), P3(Bc, rz), P3(Fc, rz), "roof", np.append(t, 1.0))
    det.tri(P3(FL, top), P3(FR, top), P3(F, rz - 0.05), "wall", out)  # little front gable
    return True


def add_chimney(det, P, t, height_at):
    """A 0.6 m square chimney at point P, rising 1.1 m above the roof."""
    s = 0.3
    n = np.array([-t[1], t[0]])
    z0 = height_at(*P) - 0.6
    z1 = height_at(*P) + 1.1
    c = [P - t * s - n * s, P + t * s - n * s, P + t * s + n * s, P - t * s + n * s]
    for k in range(4):
        a, b = c[k], c[(k + 1) % 4]
        mid = (a + b) / 2 - P
        det.quad((a[0], a[1], z0), (b[0], b[1], z0), (b[0], b[1], z1), (a[0], a[1], z1), "chimney", np.append(mid, 0))
    det.quad(*[(p[0], p[1], z1) for p in c], "cap", (0, 0, 1))


def add_parapet(det, poly):
    """Low wall around a flat roof: its inner face, plus a 30 cm coping on top.
    (The outer face is simply the building wall made 0.8 m taller.)"""
    for ring in [poly.exterior, *poly.interiors]:
        pts = np.array(ring.coords)
        for p, q in zip(pts[:-1], pts[1:]):
            d = q - p
            ln = np.hypot(*d)
            if ln < 0.3:
                continue
            inward = np.array([-d[1], d[0]]) / ln  # the roof is on the LEFT of a ring of an oriented polygon
            det.quad((p[0], p[1], 0), (q[0], q[1], 0), (q[0], q[1], PARAPET), (p[0], p[1], PARAPET),
                     "parapet", np.append(inward, 0))
            pi, qi = p + inward * 0.3, q + inward * 0.3
            det.quad((p[0], p[1], PARAPET), (q[0], q[1], PARAPET), (qi[0], qi[1], PARAPET), (pi[0], pi[1], PARAPET),
                     "coping", (0, 0, 1))


def random_points_inside(poly, k, rng, tries=40):
    """Up to k random points inside poly (simple 'rejection sampling')."""
    x0, y0, x1, y1 = poly.bounds
    pts = []
    for _ in range(tries):
        p = Point(rng.uniform(x0, x1), rng.uniform(y0, y1))
        if poly.contains(p):
            pts.append(np.array([p.x, p.y]))
            if len(pts) >= k:
                break
    return pts


def make_roof(poly, shape, pitch, rng):
    """Build the roof of one building.
    Returns (verts Nx3, tris, roof height, Detail, wall_extra) where wall_extra is
    how much higher the walls must go (the parapet of flat roofs)."""
    det = Detail()
    area = poly.area
    if shape == "gabled":
        g = gabled_roof(poly, pitch, det)
        if g is not None:
            v, t, h, height_at, (o, ax, cr, L, W) = g
            # dormers on both long sides of larger houses
            if 80 < area < 1500 and L > 7 and rng.random() < 0.5:
                n_d = min(3, int(L / 4.5))
                for side_v, inward in ((0.0, cr), (W, -cr)):
                    for k in range(n_d):
                        F = o + ax * (L * (k + 0.5) / n_d) + cr * side_v + inward * 1.0
                        add_dormer(det, F, inward, ax, height_at)
            add_roof_chimneys(det, poly, ax, height_at, rng)
            return v, t, h, det, 0.0
        shape = "hipped"  # not rectangular: fall back to a hipped roof
    if shape != "flat":
        r = hipped_roof(poly, pitch, shape, det)
        if r is not None:
            v, t, h, height_at = r
            ext = np.array(poly.exterior.coords)
            seg = np.diff(ext, axis=0)
            lens = np.hypot(*seg.T)
            k = int(np.argmax(lens))  # the longest wall gets the dormers
            if shape == "hipped" and 120 < area < 1500 and lens[k] > 8 and h > 3.5 and rng.random() < 0.45:
                tdir = seg[k] / lens[k]
                inward = np.array([-tdir[1], tdir[0]])
                n_d = min(3, int(lens[k] / 5))
                for j in range(n_d):
                    F = ext[k] + seg[k] * ((j + 0.5) / n_d) + inward * 1.0
                    # only if this wall's slope really is the nearest one at the dormer's back
                    B = F + inward * 2.4
                    if abs(poly.exterior.distance(Point(*B)) - 3.4) < 0.3:
                        add_dormer(det, F, inward, tdir, height_at)
            ext_axis = (ext[1] - ext[0]) / max(np.hypot(*(ext[1] - ext[0])), 1e-6)
            if shape == "hipped":
                add_roof_chimneys(det, poly, ext_axis, height_at, rng)
            return v, t, h, det, 0.0
    # flat roof: triangulated outline + parapet (not on tiny sheds or roofs on pillars)
    v2, t = triangulate(poly)
    extra = 0.0
    if area > 40:
        add_parapet(det, poly)
        extra = PARAPET
    return np.column_stack([v2, np.zeros(len(v2))]), t, 0.0, det, extra


def add_roof_chimneys(det, poly, axis, height_at, rng):
    """0-2 chimneys on a pitched roof, at random spots at least 1.2 m from the edge."""
    area = poly.area
    if not (40 < area < 900) or rng.random() > 0.75:
        return
    inner = poly.buffer(-1.2)
    if inner.is_empty:
        return
    for P in random_points_inside(inner, 1 if area < 200 else 2, rng):
        add_chimney(det, P, axis, height_at)


# ---- facade styles ---------------------------------------------------------------
# Index of the facade drawing used by the browser (see web/src/world/textures.js):
#   0 old town (shutters)   1 classic (stone frames, cornices)   2 modern (window bands)
#   3 office (glass curtain wall)   4 industrial (panels, small windows)
INDUSTRIAL_TYPES = {"industrial", "warehouse", "manufacture", "hangar", "storage_tank", "service", "garage",
                    "garages", "barn", "farm_auxiliary", "transformer_tower", "shed"}
OFFICE_TYPES = {"office", "commercial", "retail", "hospital", "university", "college", "school", "hotel",
                "train_station", "public", "government", "civic", "supermarket"}


def facade_style(btype, shape, levels, rng, poly=None):
    # Round buildings (silos, slurry tanks, water towers) are not in the building
    # register, but their shape gives them away: a plain facade without windows.
    # "Roundness" = 4 pi area / perimeter^2: 1.0 for a perfect circle, 0.79 for a square.
    if poly is not None and len(poly.exterior.coords) >= 13 and             4 * math.pi * poly.area / poly.length ** 2 > 0.85 and poly.area < 700:
        return 5
    if btype in INDUSTRIAL_TYPES:
        return 4
    if shape == "flat" and levels >= 4:
        if btype in OFFICE_TYPES:
            return 3 if rng.random() < 0.7 else 2
        return 2 if rng.random() < 0.75 else 3
    return 0 if rng.random() < 0.55 else 1


def darken(c, f):
    """0xRRGGBB colour times f (0..1)."""
    return (int(((c >> 16) & 255) * f) << 16) | (int(((c >> 8) & 255) * f) << 8) | int((c & 255) * f)


# ----------------------------------------------------------------------------- buildings
# ---------------------------------------------------------------------------
# Turn every OSM building into data the browser can draw:
#   rings  - the footprint outline(s) (walls are extruded from them in JS)
#   b, t   - wall bottom and top heights
#   wc, rc - wall colour and roof colour
#   rv, rt - roof vertices (3D) and roof triangles
# Also returns `footprints` = (polygon, roof top height), used for the ground
# image, the collision surface and the trees.
#
# "building:part" elements describe pieces of one building with different
# heights (e.g. a church nave and its tower). When a building has parts, we
# draw the parts instead of the overall outline.
# ---------------------------------------------------------------------------
def build_buildings(city, data, dem, records=None, water=None):
    # records: ready-made building records (from swissBUILDINGS3D, see sb3d.py).
    # OSM buildings are then only kept where swissBUILDINGS3D has NOTHING: abroad
    # (e.g. the French part of the Geneva area) and buildings newer than the survey.
    recs, ships = [], []
    for el in data["elements"]:
        t = el.get("tags", {})
        is_part = t.get("building:part", "no") != "no"
        if records is not None and is_part:
            continue  # parts only make sense together with their OSM outline
        if not is_part and t.get("building", "no") == "no":
            continue
        # Moored boats are tagged as buildings in OSM (e.g. the paddle steamer
        # "Genève", a restaurant boat in Geneva). Drawn as a house with a tiled
        # roof, they looked like a building floating on the lake: they get a
        # ship shape instead (see make_ship below).
        if t.get("building") in ("ship", "boat", "houseboat"):
            ships += [(el["id"], p) for p in el_polygons(el, city) if p.area >= 8]
            continue
        for p in el_polygons(el, city):
            # skip tiny sheds and buildings outside the city rectangle
            if p.area < 8 or not city.rect.contains(p.representative_point()):
                continue
            recs.append({"id": el["id"], "tags": t, "poly": p, "part": is_part})
    if records is not None:
        # The buildings come from three sources, best first:
        #   1. swissBUILDINGS3D: real 3D shapes, but only as recent as its aerial survey;
        #   2. the cadastral survey (cadastre.py): official outlines, kept up to date
        #      by the communes, so it has the newest buildings (no heights, though);
        #   3. OpenStreetMap: for places the first two don't cover (abroad, Vaud).
        # A building of a lower source is used only where the better sources have
        # (almost) nothing: less than 20% of its area covered.
        # swissBUILDINGS3D buildings that were under construction when surveyed
        # ("site") don't count: there, the finished building is more up to date.
        solid = [r for r in records if not r.get("site")]

        def uncovered(cands, by):
            if not by:
                return list(cands)
            tree = shapely.STRtree([r["poly"] for r in by])
            out = []
            for r in cands:
                covered = sum(r["poly"].intersection(by[k]["poly"]).area for k in tree.query(r["poly"]))
                if covered < 0.2 * r["poly"].area:
                    out.append(r)
            return out

        try:
            cad_date, cad = cadastre.buildings(city, CACHE, log)
        except (requests.RequestException, ValueError) as e:  # no internet, service down...
            log(f"  WARNING: cadastral survey not available ({e}); using OSM only")
            cad_date, cad = None, []
        city.sources["cadastre"] = cad_date if cad else None
        # ids far above OSM's, so the random choices (colours...) don't collide
        cad_recs = [{"id": 10 ** 12 + i, "tags": {"building": "yes"}, "poly": c["poly"],
                     "part": False, "egid": c["egid"]} for i, c in enumerate(cad)]
        new_cad = uncovered(cad_recs, solid)
        # Where OSM has the same building, borrow what it knows (height, roof
        # shape, colours, type, name): the outlines must overlap by half or more.
        if new_cad and recs:
            otree = shapely.STRtree([r["poly"] for r in recs])
            for r in new_cad:
                for k in otree.query(r["poly"]):
                    o = recs[k]
                    common = r["poly"].intersection(o["poly"]).area
                    if common >= 0.5 * r["poly"].area and common >= 0.5 * o["poly"].area:
                        r["tags"] = {key: v for key, v in o["tags"].items()
                                     if key in ("building", "height", "min_height", "building:levels",
                                                "roof:shape", "roof:height", "roof:colour",
                                                "building:colour", "name")}
                        r["tags"].setdefault("building", "yes")
                        break
        kept_osm = uncovered(recs, solid + new_cad)
        kept = new_cad + kept_osm
        # ... and a construction site that the newer buildings cover (30% or more) gives way to them
        sites = [r for r in records if r.get("site")]
        dropped = 0
        if kept and sites:
            ktree = shapely.STRtree([r["poly"] for r in kept])
            for r in sites:
                over = sum(r["poly"].intersection(kept[k]["poly"]).area for k in ktree.query(r["poly"]))
                if over >= 0.3 * r["poly"].area:
                    r["drop"] = True
                    dropped += 1
        log(f"  added where swissBUILDINGS3D has none: {len(new_cad)} from the cadastral survey,"
            f" {len(kept_osm)} from OSM ({dropped} construction sites replaced by the finished building)")
        # Real floor counts for these buildings, from the federal building register
        # (cantons listed under "gwr" in tools/cities.json): by EGID number for
        # cadastral buildings, by position for OSM ones.
        floors = gwr.floors_for([r["poly"] for r in kept], city, city.cfg.get("gwr", []), CACHE / "gwr", log,
                                egids=[r.get("egid") for r in kept])
        for r, f in zip(kept, floors):
            r["gwr_levels"] = f
        log(f"  floor counts from the building register: {sum(f is not None for f in floors)} of {len(kept)}")
        recs = [r for r in records if not r.get("drop")] + kept
    parts = [r for r in recs if r["part"]]
    blds = [r for r in recs if not r["part"]]
    # Find, for each part, the building that contains it. An STRtree is a spatial
    # index: it answers "which polygons are near/contain this point?" without
    # testing every single building (fast even with 50 000 buildings).
    if parts and blds:
        tree = shapely.STRtree([r["poly"] for r in blds])
        pts = [r["poly"].representative_point() for r in parts]
        ip, ib = tree.query(pts, predicate="within")
        for a, b in zip(ip, ib):
            blds[b]["has_parts"] = True
            parts[a]["parent"] = blds[b]
    items = [r for r in blds if not r.get("has_parts")] + parts
    # The register's building class tells halls (barns, industrial halls, sports
    # halls...) from buildings with floors: see gwr.HALL_CLASSES.
    if records is not None:
        kl = gwr.classes_for([r["poly"] for r in items], city, city.cfg.get("gwr", []), CACHE / "gwr", log)
        for r, k in zip(items, kl):
            r["gwr_class"] = k
        log(f"  halls (barns, industrial and sports halls) from the building register: "
            f"{sum(k in gwr.HALL_CLASSES for k in kl if k)}")
    log(f"  buildings: {len(blds)} outlines, {len(parts)} parts -> {len(items)} meshes")

    # Ground height under a building: lowest and average terrain height along its outline (computed once, then stored).
    def ground(r):
        if "g" not in r:
            ext = np.array(r["poly"].exterior.coords)
            hs = city.sample(dem, ext[:, 0], ext[:, 1])
            r["g"] = (float(hs.min()), float(hs.mean()))
        return r["g"]

    out, footprints = [], []
    for r in items:
        # seeded random generator: same building -> same random choices every build
        t, rng = r["tags"], random.Random(r["id"])
        # remove points that change the shape by < 25 cm (fewer triangles)
        poly = r["poly"].simplify(0.25, preserve_topology=True)
        polys = fix(poly)
        if not polys:
            continue
        # keep the biggest piece; orient = make the outline counter-clockwise
        poly = orient(max(polys, key=lambda q: q.area), 1.0)
        area = poly.area
        if area < 8:
            continue
        gmin, gmean = ground(r.get("parent", r))
        btype = (t.get("building") if not r["part"] else t.get("building:part")) or "yes"
        if btype == "yes" and r["part"] and r.get("parent"):
            btype = r["parent"]["tags"].get("building", "yes")
        # a hall in the building register: industrial facade, no rows of windows
        if r.get("gwr_class") in gwr.HALL_CLASSES and btype in ("yes", "building"):
            btype = "farm_auxiliary" if r["gwr_class"] >= 1271 else "industrial"
        # Read whatever OSM knows: total height, number of floors, height of the bottom (for overhangs).
        H = parse_num(t.get("height"))
        L = parse_num(t.get("building:levels"))
        # The building register knows the real number of floors: it wins over
        # OSM's "building:levels" (often guessed), but not over a measured "height".
        if r.get("gwr_levels") and H is None:
            L = r["gwr_levels"]
        minH = parse_num(t.get("min_height"))
        if minH is None and parse_num(t.get("building:min_level")) is not None:
            minH = parse_num(t.get("building:min_level")) * FLOOR_H
        # ignore obviously wrong values (no 300 m buildings in Swiss cities)
        if H is not None and H > 300:
            H = None
        c = poly.centroid
        if H is None and L is None:
            L = estimate_levels(btype, area, math.hypot(c.x - city.core[0], c.y - city.core[1]), rng)
        levels = L if L is not None else H / FLOOR_H
        shape = roof_shape_of(t, r["part"], btype, area, levels, rng)
        # roof slope in degrees: steep pyramids on small towers, random 33-45 deg for normal roofs
        pitch = {"pyramidal": 62 if area < 250 else 42, "dome": 48}.get(shape, rng.uniform(33, 45))
        # A second random generator for the newer details (eaves, dormers, facade
        # styles), so adding them didn't change the colours chosen above.
        rng2 = random.Random(r["id"] * 7 + 3)
        # Many Swiss houses have gabled roofs: use one for ~45% of small pitched
        # roofs when OSM doesn't say (gabled_roof() falls back to hipped if the
        # outline isn't rectangular).
        if shape == "hipped" and not t.get("roof:shape") and area < 700 and rng2.random() < 0.45:
            shape = "gabled"
        rv, rt, rh, det, wall_extra = make_roof(poly, shape, pitch, rng2)
        # If OSM gives a roof height, or the roof would be too tall, rebuild the roof
        # with a different slope so it gets the right height (details included).
        roof_h_tag = parse_num(t.get("roof:height"))
        if rh > 0:
            target = roof_h_tag or (0.45 * H if H is not None and rh > 0.5 * H else rh)
            if abs(target - rh) > 0.05:
                run = rh / math.tan(math.radians(pitch))  # horizontal distance from eave to ridge
                pitch = math.degrees(math.atan(target / max(run, 0.1)))
                rv, rt, rh, det, wall_extra = make_roof(poly, shape, pitch, random.Random(r["id"] * 7 + 3))
        # building=roof means a roof on pillars (petrol station, platform): lift it up.
        if btype == "roof" and minH is None:
            minH = max((H or 4.5) - 1.2, 2.5)
            det, wall_extra = Detail(), 0.0  # no parapet on a canopy
        # walls = total height minus roof height (or floors x storey height)
        wall_h = (H - rh) if H is not None else levels * FLOOR_H + 0.6
        wall_h = max(wall_h, 2.2)
        # walls start 1 m below the lowest ground point so no gap shows on slopes
        base = gmean + minH if minH else gmin - 1.0
        top = gmean + wall_h if not minH else max(gmean + wall_h, base + 0.8)
        if minH and H is not None:
            top = max(gmean + H - rh, base + 0.8)
        # swissBUILDINGS3D buildings: we know the REAL height of the roof's highest point.
        # Use it directly: "ground + height" overshoots on slopes, because the average
        # ground along the outline is higher than the building's real base.
        if r.get("ridge") is not None:
            top = max(r["ridge"] - rh, base + 2.2)
        # Colours: from OSM if tagged, otherwise random from the palettes above.
        modern = shape == "flat" and levels >= 5
        wc = parse_colour(t.get("building:colour")) or rng.choice(CONCRETE if modern else PLASTER)
        rc = parse_colour(t.get("roof:colour"))
        if rc is None:
            if shape == "flat":
                rc = GREENROOF if rng.random() < 0.08 else rng.choice(FLATROOF)
            elif btype in CHURCH_TYPES or shape in ("pyramidal", "dome"):
                rc = rng.choice(SLATE + TERRACOTTA[:2])
            else:
                # Slate on a few houses. Not on big buildings: in swissBUILDINGS3D a whole
                # block of the old town can be ONE building, and one grey block between
                # red ones looks wrong (Rue Mercerie in Lausanne).
                rc = rng.choice(SLATE) if rng.random() < 0.1 and area < 400 else rng.choice(TERRACOTTA)
        # Detail triangles -> browser coordinates + a real colour for each key.
        brick = 0x8C5A48 if rng2.random() < 0.5 else darken(wc, 0.82)
        key_colour = {"wall": wc, "soffit": darken(wc, 0.72), "roof": rc, "glass": 0x3A424C,
                      "chimney": brick, "cap": 0x3B3835, "parapet": darken(wc, 0.8), "coping": 0xB9B4AA}
        dv, dc = [], []
        for pa, pb, pc, key in det.tris:  # (careful: `c` is already the building centre)
            for p in (pa, pb, pc):
                dv += [round(float(p[0]), 2), round(float(top + p[2]), 2), round(float(-p[1]), 2)]  # client z = -north
            dc.append(key_colour[key])
        # outline + holes as numpy arrays ([:-1] drops the repeated closing point)
        rings = [np.array(poly.exterior.coords)[:-1]] + [np.array(q.coords)[:-1] for q in poly.interiors]
        out.append({
            "c": (c.x, c.y),
            "rings": rings,
            "b": base, "t": top + wall_extra, "wc": wc,  # walls go up to the top of the parapet
            "rv": np.column_stack([rv[:, 0], top + rv[:, 2], -rv[:, 1]]),  # client z = -north
            "rt": rt, "rc": rc, "top": top + rh,
            "style": facade_style(btype, shape, levels, rng2, r["poly"]),  # original outline: the simplified one loses the roundness of small silos
            "det": [dv, dc],  # detail triangles: 9 coordinates each, one colour each
            "uid": r.get("uid"),  # swissBUILDINGS3D building id (None for OSM buildings)
            # colours for the real roof pieces near the camera (see write_detail_chunks):
            # pitched pieces get tiles, flat pieces (terraces, mansard tops) a flat-roof
            # colour; one colour from OSM is used for every piece
            "rc_pitched": rc if (t.get("roof:colour") or shape != "flat") else rng2.choice(TERRACOTTA),
            "rc_flat": rc if (t.get("roof:colour") or shape == "flat") else rng2.choice(FLATROOF),
        })
        footprints.append((poly, top + rh))
    for sid, poly in ships:
        for rec in make_ship(city, poly, sid, dem, water):
            out.append(rec)
            footprints.append((rec["poly"], rec["top"]))
            del rec["poly"]
    if ships:
        log(f"  ships: {len(ships)}")
    return out, footprints


# A moored boat (OSM building=ship/boat/houseboat), built from 3 flat-roofed
# boxes on its outline:
#   hull      dark, from below the water up to 1.6 m above it, wooden deck
#   deckhouse white, set back from the edge of the hull, 2.6 m high
#   upper deck white, smaller again (only on big boats)
# The window texture of the "office" facade style gives the white decks their
# bands of windows. Returns records in the same format as build_buildings().
def make_ship(city, outline, sid, dem, water):
    rng = random.Random(sid)
    poly = orient(outline.simplify(0.2, preserve_topology=True), 1.0)
    c = poly.centroid
    # height of the water surface under the boat: the water grid (NaN where
    # there is no water) around the centre, otherwise the lowest terrain point
    level = None
    if water is not None:
        j, i = city.grid_px([(c.x, c.y)])[0]
        j, i = int(j), int(i)
        win = water[max(i - 3, 0):i + 4, max(j - 3, 0):j + 4]
        if np.isfinite(win).any():
            level = float(np.nanmedian(win))
    if level is None:
        ext = np.array(poly.exterior.coords)
        level = float(city.sample(dem, ext[:, 0], ext[:, 1]).min())
    # the narrow width of the boat decides how far the decks are set back
    width = 2 * poly.area / max(poly.length, 1)  # (about the width for a long thin shape)
    hull_top = level + 1.6
    decks = [(poly, level - 2.0, hull_top, 0x2E3742, 0xA88B62, 4)]  # (outline, bottom, top, wall, deck, style)
    inner = poly.buffer(-max(1.0, width * 0.15), join_style=2)
    if inner.geom_type == "Polygon" and inner.area > 10:
        decks.append((inner, hull_top, hull_top + 2.6, 0xF1EFE9, 0xD6D4CC, 3))
        upper = inner.buffer(-max(1.5, width * 0.12), join_style=2)
        if upper.geom_type == "Polygon" and upper.area > 25 and poly.area > 250:
            decks.append((upper, hull_top + 2.6, hull_top + 5.0, 0xF1EFE9, 0xC9C7BF, 3))
    out = []
    for q, b, t, wc, rc, style in decks:
        q = orient(q, 1.0)
        rv, rt, rh, det, wall_extra = make_roof(q, "flat", 0, rng)
        colours = {"wall": wc, "soffit": darken(wc, 0.72), "roof": rc, "glass": 0x3A424C, "chimney": wc,
                   "cap": 0x3B3835, "parapet": 0xF4F2EC, "coping": 0xF4F2EC}  # white railings
        dv, dc = [], []
        for pa, pb, pc, key in det.tris:
            for p in (pa, pb, pc):
                dv += [round(float(p[0]), 2), round(float(t + p[2]), 2), round(float(-p[1]), 2)]
            dc.append(colours[key])
        rings = [np.array(q.exterior.coords)[:-1]] + [np.array(h.coords)[:-1] for h in q.interiors]
        out.append({"c": (c.x, c.y), "rings": rings, "b": b, "t": t + wall_extra, "wc": wc,
                    "rv": np.column_stack([rv[:, 0], t + rv[:, 2], -rv[:, 1]]), "rt": rt, "rc": rc,
                    "top": t + rh, "style": style, "det": [dv, dc], "uid": None, "poly": q})
    return out


# ----------------------------------------------------------------------------- ground texture
# ---- ground texture -------------------------------------------------------------
# Colours (R, G, B) used to paint each kind of ground in ground.jpg.
GROUND_COL = {
    "base": (122, 148, 78), "residential": (160, 158, 128), "urban": (170, 164, 152), "farm": (136, 152, 84),
    "field": (136, 152, 84),  # (each field gets its own crop colour, see FIELD_CROPS)
    "vineyard": (139, 143, 84), "meadow": (118, 150, 74), "grass": (116, 152, 70), "park": (112, 146, 68),
    "pitch": (98, 148, 70), "sport": (156, 146, 124), "cemetery": (116, 138, 82), "forest": (70, 96, 48),
    "scrub": (100, 118, 66), "sand": (214, 198, 156), "rock": (150, 146, 136), "parking": (128, 126, 122),
    "plaza": (196, 184, 162), "water": (52, 78, 82),
}
# Detail weights (grass, paving, forest floor) per class, 0-255, for ground_detail.jpg.
DETAIL_W = {
    "base": (150, 0, 0), "residential": (120, 40, 0), "urban": (30, 150, 0), "farm": (200, 0, 0), "field": (200, 0, 0),
    "vineyard": (150, 0, 40), "meadow": (230, 0, 0), "grass": (255, 0, 0), "park": (255, 0, 0),
    "pitch": (255, 0, 0), "sport": (60, 130, 0), "cemetery": (200, 30, 0), "forest": (0, 0, 255),
    "scrub": (90, 0, 170), "parking": (0, 255, 0), "plaza": (0, 255, 0),
}
# Painting order: later classes are painted ON TOP of earlier ones (water last).
GROUND_ORDER = ["residential", "urban", "farm", "field", "vineyard", "meadow", "grass", "park", "cemetery", "pitch",
                "sport", "scrub", "forest", "sand", "rock", "parking", "plaza", "water"]
# highway type: (width in metres, colour)
ROADS = {
    "motorway": (15, (88, 88, 92)), "trunk": (13, (92, 92, 95)), "primary": (11, (100, 99, 98)),
    "secondary": (10, (104, 103, 101)), "tertiary": (8.5, (108, 107, 105)), "unclassified": (6.5, (112, 111, 109)),
    "residential": (6.5, (112, 111, 109)), "living_street": (5.5, (150, 145, 135)), "service": (4.5, (120, 119, 116)),
    "pedestrian": (6, (190, 178, 156)), "footway": (2.2, (192, 180, 154)), "path": (1.8, (170, 155, 120)),
    "cycleway": (2.2, (150, 140, 125)), "steps": (2.2, (180, 170, 150)), "track": (3, (165, 150, 118)),
    "bridleway": (2, (165, 150, 118)),
}
# motorway_link, trunk_link, ... (slip roads) are narrower versions.
for _k in ("motorway", "trunk", "primary", "secondary", "tertiary"):
    ROADS[_k + "_link"] = (7, ROADS[_k][1])
RAILS = {"rail", "light_rail", "narrow_gauge", "funicular", "subway", "tram"}


# Map OSM tags to one of our ground classes ("forest", "park", "water", ...).
# Returns None if the element is not ground cover (e.g. a road line).
def ground_class(t):
    n, lu, le, am = t.get("natural"), t.get("landuse"), t.get("leisure"), t.get("amenity")
    if n == "water" or t.get("waterway") == "riverbank" or lu in ("reservoir", "basin"):
        return "water"
    if n == "wood" or lu == "forest":
        return "forest"
    if n == "scrub":
        return "scrub"
    if n in ("beach", "sand"):
        return "sand"
    if n in ("bare_rock", "scree"):
        return "rock"
    if n in ("grassland", "heath"):
        return "meadow"
    if le in ("park", "garden", "golf_course", "nature_reserve"):
        return "park"
    if le == "pitch":
        return "pitch"
    if le in ("playground", "sports_centre", "stadium", "track", "marina"):
        return "sport"
    if lu in ("grass", "meadow", "village_green", "recreation_ground", "greenfield", "flowerbed", "plant_nursery"):
        return "grass"
    if lu == "farmland":
        return "field"
    if lu in ("orchard", "farmyard", "allotments"):
        return "farm"
    if lu == "vineyard":
        return "vineyard"
    if lu == "cemetery" or am == "grave_yard":
        return "cemetery"
    if lu == "residential":
        return "residential"
    if lu in ("commercial", "retail", "industrial", "railway", "construction", "brownfield", "garages",
              "military", "education", "religious"):
        return "urban"
    if am == "parking":
        return "parking"
    if am in ("school", "university", "hospital"):
        return "urban"
    if t.get("place") == "square" or t.get("area:highway") or (t.get("highway") == "pedestrian" and t.get("area") == "yes"):
        return "plaza"
    return None


# bridge=yes / viaduct / movable ... anything except 'no' counts as a bridge.
def is_bridge(t):
    return t.get("bridge", "no") not in ("no",)


# Roads in tunnels or underground are not painted on the ground.
def is_hidden(t):
    return t.get("tunnel", "no") not in ("no",) or t.get("covered") == "yes" or t.get("location") == "underground" \
        or (parse_num(t.get("layer")) or 0) < 0


# Fields seen from the air are a patchwork: each one has its own crop (ripe
# wheat, young green crop, freshly ploughed soil...) and shows stripes left by
# the tractor. FIELD_CROPS: (colour, how often it is chosen).
FIELD_CROPS = [
    ((128, 152, 76), 4),   # young green crop
    ((104, 134, 62), 3),   # dark green (maize, potatoes)
    ((150, 160, 88), 2),   # light green
    ((186, 168, 104), 2),  # ripe wheat
    ((200, 186, 132), 1),  # pale stubble
    ((132, 108, 80), 1),   # ploughed soil
]


def paint_field(img, p, P, px, city):
    """Paint one field (polygon p, local metres) into the ground image: its own
    crop colour, with stripes along its longest side. P converts metres to
    pixels. The crop is chosen from the field's position, so every build of
    the city gives the same patchwork."""
    rng = random.Random(f"{p.centroid.x:.0f},{p.centroid.y:.0f}")
    col = np.array(rng.choices([c for c, _ in FIELD_CROPS], weights=[w for _, w in FIELD_CROPS])[0], np.float32)
    col *= rng.uniform(0.95, 1.05)  # no two fields exactly alike
    # stripe direction: along the longest side of the field
    r = np.array(p.minimum_rotated_rectangle.exterior.coords)
    e = max([r[1] - r[0], r[2] - r[1]], key=lambda v: np.hypot(*v))
    d = e / max(np.hypot(*e), 1e-9)
    period = rng.uniform(8.0, 14.0)  # metres between two tractor tracks
    # the field's pixel rectangle
    pts = np.array(P(p.exterior.coords))
    i0, j0 = np.floor(pts.min(axis=0)).astype(int)
    i1, j1 = np.ceil(pts.max(axis=0)).astype(int) + 1
    i0, j0 = max(i0, 0), max(j0, 0)
    i1, j1 = min(i1, img.width), min(j1, img.height)
    if i1 - i0 < 2 or j1 - j0 < 2:
        return
    # metres of every pixel centre, then the distance across the stripes
    xs = city.xmin + (np.arange(i0, i1) + 0.5) * px
    ys = city.ymax - (np.arange(j0, j1) + 0.5) * px
    X, Y = np.meshgrid(xs, ys)
    across = X * -d[1] + Y * d[0]
    shade = 1 + 0.06 * np.sign(np.sin(across * 2 * np.pi / period))  # light / dark bands
    patch = Image.fromarray(np.clip(col * shade[..., None], 0, 255).astype(np.uint8))
    # paste through this field's own outline (holes stay as they are)
    m = Image.new("L", (i1 - i0, j1 - j0), 0)
    md = ImageDraw.Draw(m)
    md.polygon([(x - i0, y - j0) for x, y in pts], fill=255)
    for h in p.interiors:
        md.polygon([(x - i0, y - j0) for x, y in P(h.coords)], fill=0)
    img.paste(patch, (i0, j0), m)


# ---------------------------------------------------------------------------
# Paint the "aerial photo" of the city: an image where each pixel is px metres
# (2 m, or more for big cities so the image stays <= 4096 px wide: that's the
# largest texture every graphics card can handle comfortably).
# Steps: base grass colour -> land-use areas -> roads and railways ->
# building footprints with a soft dark "contact shadow" -> subtle noise.
# Also returns `blocked`: a mask of pixels where no tree may be planted
# (roads, water, buildings, ...).
# ---------------------------------------------------------------------------
def render_ground(city, env, footprints, classes):
    px = max(2.0, max(city.xmax - city.xmin, city.ymax - city.ymin) / 4096)
    W = int(math.ceil((city.xmax - city.xmin) / px))
    H = int(math.ceil((city.ymax - city.ymin) / px))

    # map metres -> image pixels (y is flipped: images go top-down, north is up)
    def P(coords):
        return [((x - city.xmin) / px, (city.ymax - y) / px) for x, y in coords]

    img = Image.new("RGB", (W, H), GROUND_COL["base"])
    # Second image: how much "grass", "paving" and "forest floor" detail each spot
    # gets (red, green, blue channels). The browser blends small detail textures
    # with these weights near the camera (see web/src/world/terrain.js).
    detail = Image.new("RGB", (W, H), DETAIL_W["base"])
    blocked = Image.new("L", (W, H), 0)
    bd = ImageDraw.Draw(blocked)
    for cls in GROUND_ORDER:
        polys = classes.get(cls, [])
        if not polys:
            continue
        mask = Image.new("L", (W, H), 0)
        md = ImageDraw.Draw(mask)
        for p in polys:
            md.polygon(P(p.exterior.coords), fill=255)
        for p in polys:
            for h in p.interiors:
                md.polygon(P(h.coords), fill=0)
        # paste a solid colour through the mask = fill all polygons of this class
        img.paste(GROUND_COL[cls], (0, 0), mask)
        detail.paste(DETAIL_W.get(cls, (0, 0, 0)), (0, 0), mask)
        if cls == "field":
            for p in polys:
                paint_field(img, p, P, px, city)
        if cls in ("water", "parking", "plaza", "sport", "pitch"):
            blocked.paste(255, (0, 0), mask)
    # Keep a copy WITHOUT roads ("base"): near the camera the browser draws sharp
    # vector roads (roads.bin) on top of this base instead of the blurry painted roads.
    base_img = img.copy()
    draw = ImageDraw.Draw(img)
    lines = []
    for el in env["elements"]:
        t = el.get("tags", {})
        if el["type"] != "way" or is_bridge(t) or is_hidden(t):
            continue
        hw, rw = t.get("highway"), t.get("railway")
        if hw in ROADS and t.get("area") != "yes":
            c = el_line(el, city)
            if c is not None:
                lines.append((0 if ROADS[hw][0] < 4 else 1, "road", hw, c))
        elif rw in RAILS:
            c = el_line(el, city)
            if c is not None:
                lines.append((2, "rail", rw, c))
    # small paths first, then roads, then rails on top
    lines.sort(key=lambda q: q[0])
    for _, kind, k, c in lines:
        pts = P(c)
        if kind == "road":
            w, col = ROADS[k]
            # big roads get a light 'kerb' border drawn first, slightly wider
            if w >= 6.5:
                draw.line(pts, fill=(166, 160, 148), width=max(1, int((w + 3) / px)), joint="curve")
            draw.line(pts, fill=col, width=max(1, int(w / px)), joint="curve")
            bd.line(pts, fill=255, width=max(1, int((w + 2) / px)), joint="curve")
        else:
            if k == "tram":
                draw.line(pts, fill=(84, 82, 80), width=max(1, int(1.6 / px)))
            else:
                draw.line(pts, fill=(140, 129, 114), width=max(1, int(5 / px)), joint="curve")
                draw.line(pts, fill=(96, 88, 80), width=max(1, int(2.2 / px)), joint="curve")
                bd.line(pts, fill=255, width=max(1, int(6 / px)), joint="curve")
    # building footprints + contact shading
    bmask = Image.new("L", (W, H), 0)
    bm = ImageDraw.Draw(bmask)
    for p, _ in footprints:
        bm.polygon(P(p.exterior.coords), fill=255)
    # blurred building mask = soft darkening around walls (fake ambient occlusion)
    blur = np.asarray(bmask.filter(ImageFilter.GaussianBlur(3.0 / px * 2)), dtype=np.float32) / 255
    rs = np.random.default_rng(7)
    # large soft blotches + fine grain, so big lawns don't look like flat paint
    low = rs.random((H // 48 + 2, W // 48 + 2)).astype(np.float32)
    low = np.asarray(Image.fromarray((low * 255).astype(np.uint8)).resize((W, H), Image.BICUBIC), np.float32) / 255
    noise = 0.9 + 0.2 * low + rs.normal(0, 0.025, (H, W)).astype(np.float32)

    # The same finishing (noise, contact shadow, dark footprints) for both images,
    # so they match exactly wherever there is no road.
    def finish(im):
        arr = np.asarray(im, dtype=np.float32)
        arr *= noise[..., None]
        arr *= (1 - 0.35 * blur)[..., None]
        arr[np.asarray(bmask) > 0] = (96, 92, 86)
        return Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))

    img, base_img = finish(img), finish(base_img)
    detail = detail.filter(ImageFilter.GaussianBlur(1.0))  # soft transitions between areas
    # MaxFilter grows the building mask a little: no trees touching walls
    blocked = np.maximum(np.asarray(blocked), np.asarray(bmask.filter(ImageFilter.MaxFilter(5))))
    return img, base_img, detail, blocked, px


# ----------------------------------------------------------------------------- trees
# ---- vector roads ---------------------------------------------------------------
# The ground image is only 2-3 m per pixel: fine from far away, blurry close up.
# So we also save every road/railway centre line. The browser draws them into a
# sharp texture around the camera (see web/src/world/roads.js).
#
# roads.bin layout (little-endian):
#   uint32 nLines, uint32 nPoints
#   nLines x 4 uint32: first point index, number of points, class index, 0 (unused)
#   nPoints x 2 float32: x, z in client coordinates (z = -north)
# The class index points into meta.json "roadClasses", e.g. ["residential", "rail:tram", ...];
# widths and colours for each class are defined in roads.js.
def export_roads(city, env, out):
    names, lines = [], []
    for el in env["elements"]:
        t = el.get("tags", {})
        # same selection as render_ground(): bridges have their own deck, tunnels are hidden
        if el["type"] != "way" or is_bridge(t) or is_hidden(t):
            continue
        hw, rw = t.get("highway"), t.get("railway")
        if hw in ROADS and t.get("area") != "yes":
            name = hw
        elif rw in RAILS:
            name = "rail:" + rw
        else:
            continue
        c = el_line(el, city)
        if c is None:
            continue
        # skip lines completely outside the city rectangle
        if c[:, 0].max() < city.xmin or c[:, 0].min() > city.xmax or c[:, 1].max() < city.ymin or c[:, 1].min() > city.ymax:
            continue
        if name not in names:
            names.append(name)
        lines.append((names.index(name), c))
    table, start = [], 0
    for k, c in lines:
        table.append((start, len(c), k, 0))
        start += len(c)
    pts = np.concatenate([c for _, c in lines]) if lines else np.zeros((0, 2))
    write_gz(out / "roads.bin.gz",
             struct.pack("<II", len(lines), len(pts))
             + np.array(table, dtype="<u4").reshape(-1, 4).tobytes()
             + np.column_stack([pts[:, 0], -pts[:, 1]]).astype("<f4").tobytes())  # client z = -north
    log(f"  roads: {len(lines)} lines, {len(pts)} points, {len(names)} classes")
    return names


# ---- tram and bus lines -----------------------------------------------------------
# OSM describes each tram or bus line as a "route" relation: the list of ways it
# runs along, in the order of travel (usually one relation per direction). We
# chain those ways into continuous lines, so a tram can follow its whole route
# instead of stopping at the end of every street segment.
# Written in the roads.bin layout (see export_roads) as transit.bin.gz, with the
# classes TRANSIT_CLASSES; web/src/world/movers.js drives trams and buses on them.
# Unlike roads.bin, the lines also cross bridges. The terrain there is the river
# bed, so after the points comes one float32 height per point: the height of the
# deck drawn by build_bridges on bridges, NaN elsewhere (= on the terrain).
TRANSIT_CLASSES = ["tram", "bus", "trolleybus"]


def chain_ways(pieces, tol=25.0):
    """Join ways (arrays of points, in route order) end to start into longer lines.
    A way is reversed if it was drawn the other way round. Small gaps (< tol m,
    e.g. a way missing at a junction) are bridged with a straight piece; at a
    bigger gap a new line starts. Returns a list of lines.
    Only the first two columns (x, y) are positions; further columns are carried along."""
    def d(a, b):
        return np.hypot(a[0] - b[0], a[1] - b[1])

    def gap(p, c):  # distance from point p to the nearer end of way c
        return min(d(c[0], p), d(c[-1], p))

    lines, cur, single = [], None, False
    for c in pieces:
        if cur is None:
            cur, single = c, True
            continue
        # a line made of one way so far may be the wrong way round: turn it if
        # its START is nearer to the next way than its end
        if single and gap(cur[0], c) < gap(cur[-1], c):
            cur = cur[::-1]
        single = False
        end = cur[-1]
        if gap(end, c) < tol:
            if d(c[-1], end) < d(c[0], end):
                c = c[::-1]
            if d(c[0], end) < 0.5:
                # the shared point belongs to both ways: if one of them is a bridge,
                # so is the point (otherwise the first piece of the bridge counted
                # as ground, and the buses on the Pont de Zaehringen in Fribourg
                # followed the terrain down into the Sarine)
                cur = cur.copy()
                cur[-1, 2:] = np.maximum(cur[-1, 2:], c[0, 2:])
                c = c[1:]
            cur = np.vstack([cur, c])
        else:  # a big gap: start a new line
            lines.append(cur)
            cur, single = c, True
    if cur is not None:
        lines.append(cur)
    return lines


def bridge_heights(c, dem, city):
    """Heights for a line c (columns x, y, on-bridge flag): every run of bridge
    points gets a straight slope between the terrain just before and just after
    it (the banks), 0.35 m up like the decks. NaN for the points on the ground."""
    y = np.full(len(c), np.nan)
    flag = c[:, 2] > 0
    if not flag.any():
        return y
    s = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(c[:, :2], axis=0).T))])
    g = city.sample(dem, c[:, 0], c[:, 1])
    i = 0
    while i < len(c):
        if not flag[i]:
            i += 1
            continue
        j = i
        while j + 1 < len(c) and flag[j + 1]:
            j += 1
        a, b = max(i - 1, 0), min(j + 1, len(c) - 1)  # the bank points around the bridge
        t = (s[i:j + 1] - s[a]) / max(s[b] - s[a], 1e-6)
        y[i:j + 1] = g[a] + (g[b] - g[a]) * t + 0.35
        i = j + 1
    return y


def deck_heights(bridges, xy, ref=None):
    """Height of the bridge deck (build_bridges' mesh) under each point xy
    (local metres), NaN where there is no deck. The deck tops are the mesh's
    upward-facing triangles; the height inside one is interpolated from its corners.
    Where decks are stacked, the one nearest to the height ref (one per point, e.g.
    a straight slope between the banks) is chosen, otherwise the upper one."""
    out = np.full(len(xy), np.nan)
    v = np.array(bridges["v"], dtype=np.float64).reshape(-1, 3)
    if not len(v) or not len(xy):
        return out
    tri = v[np.array(bridges["i"]).reshape(-1, 3)]  # (n, 3 corners, xyz) in client coords
    nrm = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    up = np.abs(nrm[:, 1]) > 0.8 * np.linalg.norm(nrm, axis=1)  # (nearly) horizontal faces
    tops = tri[up & (tri[:, :, 1].max(axis=1) - tri[:, :, 1].min(axis=1) < 5)]
    if not len(tops):
        return out
    # triangles in local metres (x, north = -z)
    polys = [Polygon([(t[k, 0], -t[k, 2]) for k in range(3)]) for t in tops]
    ok = [p.area > 0.01 for p in polys]
    tops = tops[ok]
    polys = [p for p, o in zip(polys, ok) if o]
    tree = shapely.STRtree(polys)
    ip, it = tree.query(shapely.points(xy), predicate="intersects")
    for i, k in zip(ip, it):
        t = tops[k]
        (x1, y1), (x2, y2), (x3, y3) = [(t[j, 0], -t[j, 2]) for j in range(3)]
        det = (y2 - y3) * (x1 - x3) + (x3 - x2) * (y1 - y3)
        a = ((y2 - y3) * (xy[i, 0] - x3) + (x3 - x2) * (xy[i, 1] - y3)) / det
        b = ((y3 - y1) * (xy[i, 0] - x3) + (x1 - x3) * (xy[i, 1] - y3)) / det
        h = a * t[0, 1] + b * t[1, 1] + (1 - a - b) * t[2, 1]
        if np.isnan(out[i]):
            out[i] = h
        elif ref is None or not np.isfinite(ref[i]):
            out[i] = max(out[i], h)  # bridge over a bridge: the upper one
        elif abs(h - ref[i]) < abs(out[i] - ref[i]):
            out[i] = h
    return out


def export_transit(city, env, dem, bridges, out):
    # tags of the ways (members carry no tags): to leave out tunnels
    way_tags = {el["id"]: el.get("tags", {}) for el in env["elements"] if el["type"] == "way"}
    lines = []  # (class index, points)
    has_route = set()
    for el in env["elements"]:
        t = el.get("tags", {})
        if el["type"] != "relation" or t.get("type") != "route" or t.get("route") not in TRANSIT_CLASSES:
            continue
        k = TRANSIT_CLASSES.index(t["route"])
        pieces = []
        for m in el.get("members", []):
            role = m.get("role") or ""
            if m.get("type") != "way" or not m.get("geometry") or role.startswith(("platform", "stop")):
                continue
            wt = way_tags.get(m["ref"], {})
            # older relations list the platforms (small areas at the stops) with
            # no role: keep only the roads and rails the vehicle drives on
            if wt and (("highway" not in wt and "railway" not in wt) or wt.get("public_transport") == "platform"
                       or wt.get("highway") == "platform" or wt.get("railway") == "platform"):
                continue
            if is_hidden(wt):
                pieces.append(None)  # a tunnel: the line breaks here
                continue
            c = coords_of(m["geometry"], city)
            if c is not None and len(c) >= 2:
                pieces.append(np.column_stack([c, np.full(len(c), float(is_bridge(wt)))]))
        # split at the tunnels, then chain each run of ways
        run = []
        for p in pieces + [None]:
            if p is not None:
                run.append(p)
                continue
            for c in chain_ways(run):
                inside = (c[:, 0] > city.xmin) & (c[:, 0] < city.xmax) & (c[:, 1] > city.ymin) & (c[:, 1] < city.ymax)
                if inside.any() and LineString(c[:, :2]).length >= 50:
                    lines.append((k, c))
                    has_route.add(k)
            run = []
    # Trams without route relations in OSM: drive along the tram tracks instead.
    if 0 not in has_route:
        for el in env["elements"]:
            t = el.get("tags", {})
            if el["type"] == "way" and t.get("railway") == "tram" and not is_hidden(t):
                c = el_line(el, city)
                if c is not None and LineString(c).length >= 50:
                    lines.append((0, np.column_stack([c, np.full(len(c), float(is_bridge(t)))])))
    table, start = [], 0
    for k, c in lines:
        table.append((start, len(c), k, 0))
        start += len(c)
    pts = np.concatenate([c for _, c in lines]) if lines else np.zeros((0, 3))
    # on bridges: the height of the drawn deck; where a bridge way has no deck
    # under it (a gap in the mesh), a straight slope between the banks
    ys = np.concatenate([bridge_heights(c, dem, city) for _, c in lines]) if lines else np.zeros(0)
    on = np.isfinite(ys)
    if on.any():
        dh = deck_heights(bridges, pts[on, :2], ys[on])
        ys[np.flatnonzero(on)[np.isfinite(dh)]] = dh[np.isfinite(dh)]
    write_gz(out / "transit.bin.gz",
             struct.pack("<II", len(lines), len(pts))
             + np.array(table, dtype="<u4").reshape(-1, 4).tobytes()
             + np.column_stack([pts[:, 0], -pts[:, 1]]).astype("<f4").tobytes()  # client z = -north
             + ys.astype("<f4").tobytes())
    counts = {name: sum(1 for k, _ in lines if k == i) for i, name in enumerate(TRANSIT_CLASSES)}
    log("  transit lines: " + ", ".join(f"{n} {v}" for n, v in counts.items()))
    return bool(lines)


# ---- vineyards --------------------------------------------------------------------
# The browser plants rows of vines on the vineyards (web/src/world/vines.js). Here
# we only prepare the areas and the direction of the rows:
#   - on steep slopes (> 25 deg, e.g. the terraces of Lavaux) rows follow the
#     contour lines, along the terrace walls,
#   - on gentler slopes (most of the Valais) they run straight down the slope,
#   - on flat ground, along the longest side of the field.
# Buildings and roads are cut out, so no vines grow through a shed or a path.
VINE_STEEP = 25.0  # degrees


def export_vineyards(city, env, classes, footprints, dem, out):
    vys = classes.get("vineyard", [])
    if not vys:
        write_gz(out / "vineyards.json.gz", b"[]")
        return 0
    # obstacles: building footprints (1 m clearance) and roads/paths (their width + 1 m)
    obst = [p.buffer(1.0) for p, _ in footprints]
    for el in env["elements"]:
        t = el.get("tags", {})
        if el["type"] == "way" and t.get("highway") in ROADS and t.get("area") != "yes" and not is_hidden(t):
            c = el_line(el, city)
            if c is not None:
                obst.append(LineString(c).buffer(ROADS[t["highway"]][0] / 2 + 1.0))
    tree = shapely.STRtree(obst) if obst else None
    out_polys = []
    for vy in vys:
        if tree is not None:
            hits = tree.query(vy, predicate="intersects")
            if len(hits):
                vy = vy.difference(shapely.union_all([obst[i] for i in hits]))
        for p in flat_polys(vy):
            if p.area < 30:
                continue
            # average slope over the polygon: terrain heights 2 m east/west and north/south
            x0, y0, x1, y1 = p.bounds
            gx, gy = np.meshgrid(np.arange(x0, x1, 6.0), np.arange(y0, y1, 6.0))
            gx, gy = gx.ravel(), gy.ravel()
            ins = shapely.contains_xy(p, gx, gy)
            if not ins.any():
                gx, gy = np.array([p.representative_point().x]), np.array([p.representative_point().y])
            else:
                gx, gy = gx[ins], gy[ins]
            dx = (city.sample(dem, gx + 2, gy) - city.sample(dem, gx - 2, gy)) / 4
            dy = (city.sample(dem, gx, gy + 2) - city.sample(dem, gx, gy - 2)) / 4
            g = np.array([float(np.mean(dx)), float(np.mean(dy))])  # uphill direction, rise per metre
            slope = math.degrees(math.atan(np.hypot(*g)))
            if np.hypot(*g) > 0.03:
                d = g / np.hypot(*g)
                if slope > VINE_STEEP:
                    d = np.array([-d[1], d[0]])  # along the contour lines
            else:
                r = np.array(p.minimum_rotated_rectangle.exterior.coords)
                e = [r[1] - r[0], r[2] - r[1]]
                d = max(e, key=lambda v: np.hypot(*v))
                d = d / max(np.hypot(*d), 1e-9)
            rings = [np.round(np.column_stack([np.array(q.coords)[:-1, 0], -np.array(q.coords)[:-1, 1]]).ravel(), 2).tolist()
                     for q in [p.exterior, *p.interiors]]
            out_polys.append({"rings": rings, "dir": [round(float(d[0]), 4), round(float(-d[1]), 4)]})  # client z = -north
    write_gz(out / "vineyards.json.gz", json.dumps(out_polys, separators=(",", ":")).encode())
    log(f"  vineyards: {len(out_polys)} areas, {sum(Polygon(np.array(v['rings'][0]).reshape(-1, 2)).area for v in out_polys) / 1e4:.1f} ha")
    return len(out_polys)


# ---- trees ----------------------------------------------------------------------
# OSM maps some single trees (natural=tree) and tree rows. Forests and parks
# are only areas, so we "scatter" trees inside them on a jittered grid.
SCATTER = {  # class: (spacing m, keep probability, conifer probability)
    "forest": (8.5, 0.95, 0.5), "park": (15, 0.45, 0.15), "cemetery": (14, 0.5, 0.3),
    "residential": (13, 0.3, 0.12), "grass": (28, 0.25, 0.15), "meadow": (35, 0.15, 0.2),
    "scrub": (10, 0.5, 0.2), "urban": (30, 0.12, 0.1),
}


# Returns an array with one row per tree: x, ground height, z, tree height, type
# (type 0 = broadleaf, 1 = conifer). The browser draws them with "instancing":
# one tree model repeated thousands of times, very cheap for the GPU.
def build_trees(city, env, classes, blocked, px, dem):
    rng = np.random.default_rng(42)
    pts = []  # x, y, height, type
    for el in env["elements"]:
        t = el.get("tags", {})
        if el["type"] == "node" and t.get("natural") == "tree":
            x, y = city.proj(el["lon"], el["lat"])
            conif = t.get("leaf_type") == "needleleaved"
            h = parse_num(t.get("height")) or rng.uniform(8, 15)
            pts.append((float(x), float(y), min(h, 35), 1 if conif else 0))
        elif el["type"] == "way" and t.get("natural") == "tree_row":
            c = el_line(el, city)
            if c is None:
                continue
            ln = LineString(c)
            # one tree every 9 m along the row
            for s in np.arange(0, ln.length, 9.0):
                p = ln.interpolate(s)
                pts.append((p.x, p.y, rng.uniform(9, 15), 0))
    bl = np.asarray(blocked)
    for cls, (sp, keep, conif) in SCATTER.items():
        for poly in classes.get(cls, []):
            x0, y0, x1, y1 = poly.bounds
            # regular grid over the polygon's bounding box, then random jitter so it doesn't look planted
            gx, gy = np.meshgrid(np.arange(x0, x1, sp), np.arange(y0, y1, sp))
            gx = gx.ravel() + rng.uniform(-sp * 0.45, sp * 0.45, gx.size)
            gy = gy.ravel() + rng.uniform(-sp * 0.45, sp * 0.45, gy.size)
            ok = rng.random(gx.size) < keep
            gx, gy = gx[ok], gy[ok]
            if gx.size == 0:
                continue
            # keep only points really inside the polygon (vectorised: all points at once)
            ok = shapely.contains_xy(poly, gx, gy)
            gx, gy = gx[ok], gy[ok]
            pi = np.clip(((city.ymax - gy) / px).astype(int), 0, bl.shape[0] - 1)
            pj = np.clip(((gx - city.xmin) / px).astype(int), 0, bl.shape[1] - 1)
            # and not on a road / building / water pixel
            ok = bl[pi, pj] == 0
            gx, gy = gx[ok], gy[ok]
            types = (rng.random(gx.size) < conif).astype(int)
            hs = np.where(types == 1, rng.uniform(12, 24, gx.size), rng.uniform(7, 15, gx.size))
            if cls == "scrub":
                hs *= 0.5
            pts += list(zip(gx, gy, hs, types))
    if not pts:
        return np.zeros((0, 5), np.float32)
    a = np.array(pts, dtype=np.float64)
    inside = (a[:, 0] > city.xmin) & (a[:, 0] < city.xmax) & (a[:, 1] > city.ymin) & (a[:, 1] < city.ymax)
    a = a[inside]
    # upper limit, to keep the file size and the GPU work reasonable
    cap = 350000
    if len(a) > cap:
        a = a[rng.choice(len(a), cap, replace=False)]
    ys = city.sample(dem, a[:, 0], a[:, 1])
    return np.column_stack([a[:, 0], ys, -a[:, 1], a[:, 2], a[:, 3]]).astype(np.float32)


# ----------------------------------------------------------------------------- bridges
# ---- bridges --------------------------------------------------------------------
# Deck width (m) for bridge ways without an outline, by highway type.
BRIDGE_W = {"motorway": 14, "trunk": 12, "primary": 11, "secondary": 10, "tertiary": 9, "residential": 7,
            "unclassified": 7, "service": 5, "footway": 3.5, "path": 3, "cycleway": 3.5, "pedestrian": 6,
            "steps": 3, "track": 4, "living_street": 6}


def build_bridges(city, env, dem, wmask):
    """Bridge decks.

    1. OSM bridge outlines (man_made=bridge areas, and closed bridge ways that are areas such as
       pedestrian squares on bridges) become one flat deck over the whole outline. The deck height is
       a plane fitted to the terrain where the outline touches land, so the deck meets both banks.
    2. Bridge ways not covered by an outline get a deck along the line, extended a few metres at both
       ends. Narrow ways running alongside a wider bridge (tram tracks, sidewalks) are skipped.
    """
    V, I, C = [], [], []

    # Geometry is collected in 3 flat lists: V = vertex positions (x, y, z),
    # C = one colour per vertex, I = indices, 3 per triangle.
    # quad() adds a 4-corner face as 2 triangles (a,b,c) and (a,c,d).
    def quad(a, b, c, d, col):
        base = len(V)
        V.extend([a, b, c, d])
        C.extend([col] * 4)
        I.extend([base, base + 1, base + 2, base, base + 2, base + 3])

    # A bridge pier: 4 vertical faces of a box rotated to follow the bridge direction (dx, dz).
    def box_(cx, cz, y0, y1, hx, hz, dx, dz, col):
        # oriented box: half extents hx along (dx,dz), hz across
        ax, az = dx * hx, dz * hx
        bx, bz = -dz * hz, dx * hz
        p = [(cx - ax - bx, cz - az - bz), (cx + ax - bx, cz + az - bz), (cx + ax + bx, cz + az + bz),
             (cx - ax + bx, cz - az + bz)]
        for k in range(4):
            (x0, z0), (x1, z1) = p[k], p[(k + 1) % 4]
            quad((x0, y0, z0), (x1, y0, z1), (x1, y1, z1), (x0, y1, z0), col)

    # True where the water mask says 'water' (map metres -> grid cell).
    def is_water(x, y):
        j = np.clip(((np.asarray(x) - city.xmin) / RES).astype(int), 0, wmask.shape[1] - 1)
        i = np.clip(((city.ymax - np.asarray(y)) / RES).astype(int), 0, wmask.shape[0] - 1)
        return wmask[i, j]

    stone, deck_col = (184, 175, 162), (98, 96, 94)

    # Ground height next to a bridge: the highest terrain from P up to 6 m further
    # out in direction d. Right at the edge, a 4 m terrain cell mixes the quay with
    # the river or the valley below it: the Ponts de l'Île in Geneva got a deck under
    # the water, and the end of the Pont de la Coulouvrenière a parapet across the road.
    def ground_out(P, d, dists=(0.0, 3.0, 6.0)):
        P, d = np.atleast_2d(P), np.atleast_2d(d)
        return np.max([city.sample(dem, P[:, 0] + d[:, 0] * k, P[:, 1] + d[:, 1] * k) for k in dists], axis=0)

    # ---- 1. outline decks
    outlines = []
    for el in env["elements"]:
        t = el.get("tags", {})
        area_way = (el["type"] == "way" and is_bridge(t) and (t.get("area") == "yes"
                    or t.get("highway") in ("pedestrian",) or "area:highway" in t))
        if t.get("man_made") == "bridge" or area_way:
            for p in el_polygons(el, city):
                if p.area > 30:
                    outlines.append((t.get("layer", "1"), p.simplify(0.3)))
    # Overlapping outlines are joined into one deck, but only on the same layer: the
    # Pont des Neigles in Fribourg runs under the Pont de la Poya (layer 1 under
    # layer 2) and was joined to it, 40 m too high.
    by_layer = {}
    for layer, p in outlines:
        by_layer.setdefault(layer, []).append(p)
    outlines = [q for ps in by_layer.values() for q in flat_polys(unary_union(ps))]
    # the roads and rails on bridges: where they leave an outline are its abutments
    bridge_lines = []
    for el in env["elements"]:
        t = el.get("tags", {})
        if el["type"] == "way" and is_bridge(t) and (t.get("highway") in BRIDGE_W or t.get("railway") in RAILS):
            c = el_line(el, city)
            if c is not None:
                bridge_lines.append(LineString(c))
    line_tree = shapely.STRtree(bridge_lines) if bridge_lines else None
    n_poly = 0
    for poly in outlines:
        ring = poly.exterior
        pts = np.array([ring.interpolate(d).coords[0] for d in np.arange(0, ring.length, 2.0)])
        # land samples just outside the outline give the abutment heights
        # Sample points every 2 m on a ring 2.5 m OUTSIDE the outline. Where such a
        # point is on land, the ground height there is where the deck must meet the bank.
        out_ring = poly.buffer(2.5, join_style="mitre").exterior
        outside = np.array([out_ring.interpolate(d).coords[0] for d in np.arange(0, ring.length, 2.0)])
        land = ~is_water(outside[:, 0], outside[:, 1])
        # A viaduct over a valley (the Grand-Pont in Lausanne crosses the Flon 25 m
        # up): along its long sides the "land" is the valley floor, and a deck fitted
        # to all of it sagged into a ramp. Where roads run over the deck, only the
        # points where they leave it count: the ends of those roads, moved onto the ring.
        # (Ways split in the middle of the bridge are joined first: a joint is no end.)
        ends = []
        if line_tree is not None:
            on = [bridge_lines[k] for k in line_tree.query(poly, predicate="intersects")]
            on = [ln for ln in on if ln.intersection(poly.buffer(1.0)).length > 0.5 * ln.length]
            merged = linemerge(on) if len(on) > 1 else (on[0] if on else None)
            for ln in getattr(merged, "geoms", [merged] if merged is not None else []):
                for e in (ln.coords[0], ln.coords[-1]):
                    q = out_ring.interpolate(out_ring.project(Point(e)))
                    ends.append((q.x, q.y))
        # The bridge's long axis (smallest rotated rectangle around it): origin o,
        # direction ax_, length Ln; across it cr, width Wd. Also used for the piers.
        mrr = np.array(poly.minimum_rotated_rectangle.exterior.coords)[:4]
        e1, e2 = mrr[1] - mrr[0], mrr[2] - mrr[1]
        if np.hypot(*e1) < np.hypot(*e2):
            e1, e2 = e2, e1
            o = mrr[1]
        else:
            o = mrr[0]
        Ln, Wd = max(np.hypot(*e1), 1e-6), max(np.hypot(*e2), 1e-6)
        ax_, cr = e1 / Ln, e2 / Wd
        # Where roads cross the bridge, they give its direction: a bridge can be
        # wider than long (the Ponts de l'Île in Geneva: 50 m wide, 40 m across the
        # river), and its long side then runs along the river, from water to water.
        if len(ends) >= 2:
            E = np.array(ends)
            u = np.linalg.svd(E - E.mean(axis=0), full_matrices=False)[2][0]  # main direction of the road ends
            if np.ptp((E - E.mean(axis=0)) @ u) > 10:
                pc_ = np.array(poly.exterior.coords)
                s_all = (pc_ - E.mean(axis=0)) @ u
                ax_, cr = u, np.array([-u[1], u[0]])
                t_all = (pc_ - E.mean(axis=0)) @ cr
                o = E.mean(axis=0) + u * s_all.min() + cr * t_all.min()  # corner: ax_ and cr point into the bridge
                Ln = max(float(np.ptp(s_all)), 1e-6)
                Wd = max(float(np.ptp(t_all)), 1e-6)
        # Only points at the two ends of the bridge carry it: a path that stops in the
        # middle of the outline is below the deck (under the Pont de Zaehringen and the
        # Pont de Pérolles in Fribourg, the lower deck of the Viaduc de Grandfey), and
        # its end down in the valley tilted the whole deck sideways.
        zone = max(12.0, 0.05 * Ln)

        def at_ends(P):
            """Which points of P lie at the start / the end of the bridge, and where
            along it (metres). None when one of the two ends has no point."""
            s = (P - o) @ ax_
            lo, hi = s < zone, s > Ln - zone
            return (lo, hi, s) if lo.any() and hi.any() else None
        if len(ends) >= 2 and at_ends(np.array(ends)) is not None:
            outside = np.array(ends)
            land = np.ones(len(outside), bool)
        h = city.sample(dem, outside[:, 0], outside[:, 1])
        sides = at_ends(outside[land]) if land.sum() >= 2 else None
        if sides is not None:
            lo, hi, s_ = sides
            # outwards from the bridge: backwards at its start, forwards at its end
            H = ground_out(outside[land], np.where(lo[:, None], -ax_, ax_))
            # The deck height only changes ALONG the bridge: a straight slope from
            # the height at one end (median of its points) to the other. A plane
            # fitted in 2D could tip the deck sideways, and a point at one end only
            # (the Nydeggbrücke in Bern) could make it very steep.
            s0, s1 = float(np.median(s_[lo])), float(np.median(s_[hi]))
            h0, h1 = float(np.median(H[lo])), float(np.median(H[hi]))

            def deck_y(x, y, s0=s0, s1=s1, h0=h0, h1=h1):
                s = (np.column_stack([np.ravel(x), np.ravel(y)]) - o) @ ax_
                v = np.interp(s, [s0, max(s1, s0 + 1e-3)], [h0, h1]).reshape(np.shape(x))
                return v + 0.35
        elif land.sum() >= 1:
            top = float(np.median(h[land]))

            def deck_y(x, y, top=top):
                return np.full(np.shape(x), top + 0.35)
        else:
            top = float(np.max(h))

            def deck_y(x, y, top=top):
                return np.full(np.shape(x), top + 0.35)
        # Deck top surface: the outline cut into triangles, each vertex at the plane height.
        vv, tt = triangulate(poly)
        if not len(tt):
            continue
        ys = deck_y(vv[:, 0], vv[:, 1])
        for tri in tt:
            base = len(V)
            for k in tri:
                V.append((vv[k, 0], float(ys[k]), -vv[k, 1]))
                C.append(deck_col)
            I.extend([base, base + 2, base + 1])  # CCW in map coords -> facing up in client coords
        # deck edge, underside skirt and parapets where the deck stands above water or low ground
        for r in [poly.exterior, *poly.interiors]:
            c = np.array(r.coords)
            yc = deck_y(c[:, 0], c[:, 1])
            for k in range(len(c) - 1):
                (x0, y0), (x1, y1) = c[k], c[k + 1]
                d0, d1 = float(yc[k]), float(yc[k + 1])
                quad((x0, d0 - 1.4, -y0), (x1, d1 - 1.4, -y1), (x1, d1, -y1), (x0, d0, -y0), stone)
                # A parapet where the ground just outside this edge is well below the
                # deck (water, a valley), none where the deck meets the ground (its ends).
                mx, my = (x0 + x1) / 2, (y0 + y1) / 2
                ln_ = max(np.hypot(x1 - x0, y1 - y0), 1e-6)
                nrm = np.array([(y1 - y0) / ln_, -(x1 - x0) / ln_])
                if poly.contains(Point(mx + nrm[0], my + nrm[1])):
                    nrm = -nrm  # make it point out of the deck
                g_out = float(ground_out([mx, my], nrm, (1.5, 4.0, 7.0))[0])
                if (d0 + d1) / 2 - g_out > 1.5:
                    quad((x0, d0, -y0), (x1, d1, -y1), (x1, d1 + 0.9, -y1), (x0, d0 + 0.9, -y0), stone)
        # piers along the long axis
        # Piers: a pier every 30 m along the bridge's long axis (found above).
        for sp in np.arange(16, Ln - 10, 30):
            pc = o + ax_ * sp + cr * Wd / 2
            if not poly.contains(Point(pc)):
                continue
            gy = float(city.sample(dem, pc[0], pc[1]))
            dy = float(deck_y(pc[0], pc[1]))
            if dy - gy > 4:
                box_(pc[0], -pc[1], gy - 2, dy - 1.4, 1.3, min(Wd * 0.38, 9), ax_[0], -ax_[1], stone)
        n_poly += 1
    cover = unary_union([p.buffer(2.0) for p in outlines]) if outlines else None

    # ---- 2. line decks for the remaining bridge ways (widest first)
    cand = []
    for el in env["elements"]:
        t = el.get("tags", {})
        if el["type"] != "way" or not is_bridge(t):
            continue
        hw, rw = t.get("highway"), t.get("railway")
        if hw in BRIDGE_W:
            w = BRIDGE_W[hw]
        elif hw and hw.endswith("_link"):
            w = 7
        elif rw in RAILS:
            w = 6 if rw != "tram" else 4
        else:
            continue
        c = el_line(el, city)
        if c is None:
            continue
        cand.append((t.get("layer", "1"), w, LineString(c)))
    groups = {}
    for layer, w, ln in cand:
        groups.setdefault((layer, w), []).append(ln)
    merged_all = []
    for (layer, w), lines in groups.items():
        merged = linemerge(MultiLineString(lines)) if len(lines) > 1 else lines[0]
        merged_all += [(w, ln) for ln in getattr(merged, "geoms", [merged]) if ln.length >= 8]
    merged_all.sort(key=lambda q: -q[0])
    taken = []
    n_br = 0
    for w, ln in merged_all:
        if cover is not None and ln.intersection(cover).length > 0.5 * ln.length:
            continue
        if any(ln.intersection(tk).length > 0.6 * ln.length for tk in taken):
            continue
        taken.append(ln.buffer(w / 2 + 1.5))
        c = np.array(ln.coords)
        # extend 3 m beyond both ends so the deck sits on the abutments
        for k0, k1 in ((0, 1), (-1, -2)):
            dv = c[k0] - c[k1]
            c[k0] = c[k0] + dv / max(np.hypot(*dv), 1e-6) * 3.0
        # Deck height: straight slope between the ground heights at both ends (+0.5 m).
        h0, h1 = ground_out(c[[0, -1]], np.array([c[0] - c[1], c[-1] - c[-2]])
                            / np.maximum(np.hypot(*np.array([c[0] - c[1], c[-1] - c[-2]]).T), 1e-6)[:, None],
                            (0.0, 3.0))  # (only 3 m further: footbridges on a slope)
        s = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(c, axis=0).T))])
        ys = h0 + (h1 - h0) * s / s[-1] + 0.5
        X, Z = c[:, 0], -c[:, 1]
        d = np.diff(np.column_stack([X, Z]), axis=0)
        d /= np.maximum(np.hypot(*d.T)[:, None], 1e-6)
        # Direction of the line at each point (average of the segments before and
        # after). The perpendicular (nx, nz) is used to offset the left/right edges.
        tang = np.vstack([d[:1], (d[:-1] + d[1:]) / 2, d[-1:]])
        tang /= np.maximum(np.hypot(*tang.T)[:, None], 1e-6)
        nx, nz = -tang[:, 1], tang[:, 0]
        hw_ = w / 2
        L = [(X[k] + nx[k] * hw_, Z[k] + nz[k] * hw_) for k in range(len(X))]
        R = [(X[k] - nx[k] * hw_, Z[k] - nz[k] * hw_) for k in range(len(X))]
        for k in range(len(X) - 1):
            y0, y1 = ys[k], ys[k + 1]
            l0, l1, r0, r1 = L[k], L[k + 1], R[k], R[k + 1]
            quad((r0[0], y0, r0[1]), (r1[0], y1, r1[1]), (l1[0], y1, l1[1]), (l0[0], y0, l0[1]), deck_col)
            quad((l0[0], y0 - 1.4, l0[1]), (l1[0], y1 - 1.4, l1[1]), (r1[0], y1 - 1.4, r1[1]), (r0[0], y0 - 1.4, r0[1]), stone)
            quad((l0[0], y0 + 0.9, l0[1]), (l1[0], y1 + 0.9, l1[1]), (l1[0], y1 - 1.4, l1[1]), (l0[0], y0 - 1.4, l0[1]), stone)
            quad((r1[0], y1 + 0.9, r1[1]), (r0[0], y0 + 0.9, r0[1]), (r0[0], y0 - 1.4, r0[1]), (r1[0], y1 - 1.4, r1[1]), stone)
        line2 = LineString(c)
        for sp in np.arange(18, s[-1] - 12, 32):
            k = min(np.searchsorted(s, sp), len(s) - 1)
            p = line2.interpolate(sp)
            gy = float(city.sample(dem, p.x, p.y))
            dy = float(np.interp(sp, s, ys))
            if dy - gy > 5:
                box_(p.x, -p.y, gy - 1, dy - 1.4, 1.4, hw_ * 0.75, tang[k, 0], tang[k, 1], stone)
        n_br += 1
    log(f"  bridges: {n_poly} outlines, {n_br} line decks")
    return {"v": np.round(np.array(V, dtype=np.float64).ravel(), 2).tolist() if V else [],
            "i": I, "c": np.array(C, dtype=np.int64).ravel().tolist() if C else []}


# ----------------------------------------------------------------------------- labels
# ---- labels -----------------------------------------------------------------------
# historic=* values that deserve a label.
HIST_GOOD = {"castle", "city_gate", "monument", "tower", "fort", "palace", "church", "manor", "building", "ruins",
             "archaeological_site", "citywalls", "cathedral", "fountain"}


# Choose the names shown as floating labels and give each a priority score
# (5 = most important). Things with a Wikipedia/Wikidata link are usually
# well-known, so they get a bonus. Each label floats a few metres above the
# highest roof around its position. Keeps the 700 best.
def build_labels(city, lab, surface):
    best = {}
    for el in lab["elements"]:
        t = el.get("tags", {})
        name = t.get("name") or t.get("bridge:name")
        if not name:
            continue
        if "lat" in el:
            lon, lat = el["lon"], el["lat"]
        elif "center" in el:
            lon, lat = el["center"]["lon"], el["center"]["lat"]
        else:
            continue
        x, y = city.proj(lon, lat)
        x, y = float(x), float(y)
        if not (city.xmin + 20 < x < city.xmax - 20 and city.ymin + 20 < y < city.ymax - 20):
            continue
        wd = "wikidata" in t or "wikipedia" in t
        score, kind = 0, "poi"
        place = t.get("place")
        if place:
            kind = "place"
            score = {"town": 4, "suburb": 3, "village": 3, "quarter": 2, "neighbourhood": 1, "hamlet": 1}.get(place, 0)
        else:
            if t.get("tourism") in ("attraction", "zoo") or (t.get("tourism") == "museum" and wd):
                score = 3
            if t.get("tourism") == "viewpoint":
                score = max(score, 1)
            if t.get("amenity") == "place_of_worship":
                score = max(score, 2)
            if t.get("building") in ("cathedral", "castle", "palace") or t.get("historic") == "castle":
                score = max(score, 4)
            if t.get("historic") in HIST_GOOD:
                score = max(score, 2)
            elif "historic" in t and wd:
                score = max(score, 1)
            if t.get("man_made") in ("bridge", "tower") or "bridge:name" in t:
                score = max(score, 2)
            if t.get("railway") == "station" or t.get("building") == "train_station":
                score = max(score, 3)
            if t.get("amenity") in ("theatre", "townhall", "university", "library"):
                score = max(score, 2)
            if t.get("leisure") in ("park", "stadium"):
                score = max(score, 1)
            if score and wd:
                score += 1
        if score <= 0:
            continue
        # anchor: highest surface around the point
        fi = int((city.ymax - y) / RES)
        fj = int((x - city.xmin) / RES)
        win = surface[max(fi - 4, 0):fi + 5, max(fj - 4, 0):fj + 5]
        top = float(win.max()) if win.size else float(city.sample(surface, x, y))
        yy = top + (45 if kind == "place" else 6)
        # Same name twice (e.g. a church node AND its building)? Keep the higher score.
        key = name.strip().lower()
        if key not in best or best[key]["p"] < score:
            best[key] = {"n": name, "x": round(x, 1), "y": round(yy, 1), "z": round(-y, 1), "p": score, "k": kind}
    labels = sorted(best.values(), key=lambda q: -q["p"])[:700]
    log(f"  labels: {len(labels)}")
    return labels


# ---- water --------------------------------------------------------------------------
FLOW_SPEED = {"river": 1.3, "canal": 0.45, "stream": 0.9}  # m/s


def water_flow(city, env, vmask, level, lake_level):
    """Per-cell surface current (client x, z in m/s) from OSM waterway lines.

    OSM waterways are drawn downstream, so each segment's direction is the flow direction.
    Cells take the direction of the nearest segment (within 120 m), then the field is
    blurred so bends and confluences blend smoothly. The flat lake stays still.
    """
    flow = np.zeros(vmask.shape + (2,), np.float32)
    segs, speed = [], []
    for el in env["elements"]:
        t = el.get("tags", {})
        sp = FLOW_SPEED.get(t.get("waterway"))
        if sp is None or t.get("tunnel") in ("culvert", "yes"):
            continue
        c = el_line(el, city)
        if c is None:
            continue
        for a, b in zip(c[:-1], c[1:]):
            if np.hypot(*(b - a)) > 0.5:
                segs.append((a, b))
                speed.append(sp)
    moving = vmask.copy()
    if lake_level is not None:
        moving &= np.abs(np.nan_to_num(level, nan=lake_level) - lake_level) > 0.05
    cells = np.argwhere(moving)
    if not segs or not len(cells):
        return flow
    a = np.array([s[0] for s in segs]); b = np.array([s[1] for s in segs])
    d = (b - a) / np.linalg.norm(b - a, axis=1)[:, None]
    # Spatial index of all river segments, then one vectorised 'nearest segment' query for all water cells.
    tree = shapely.STRtree(shapely.linestrings(np.stack([a, b], axis=1)))
    px = city.xmin + (cells[:, 1] + 0.5) * RES
    py = city.ymax - (cells[:, 0] + 0.5) * RES
    (ip, iseg), dist = tree.query_nearest(shapely.points(px, py), max_distance=120, return_distance=True)
    sp = np.array(speed)[iseg]
    # still water on the lake (flat level) and fading off away from the channel
    if lake_level is not None:
        lv = level[cells[ip, 0], cells[ip, 1]]
        sp = sp * np.clip((np.abs(lv - lake_level) - 0.05) / 0.4, 0, 1)
    sp = sp * np.clip(1.4 - dist / 80, 0, 1)
    flow[cells[ip, 0], cells[ip, 1], 0] = d[iseg, 0] * sp
    flow[cells[ip, 0], cells[ip, 1], 1] = -d[iseg, 1] * sp  # client z = -north
    w = vmask.astype(np.float32)
    # Smooth the field 6 times: each cell becomes the average of its water
    # neighbours. 'num/den' is a weighted average where land cells count 0.
    for _ in range(6):  # masked 3x3 box blur
        fp = np.pad(flow * w[..., None], ((1, 1), (1, 1), (0, 0)))
        wp = np.pad(w, 1)
        num = sum(fp[i:i + w.shape[0], j:j + w.shape[1]] for i in range(3) for j in range(3))
        den = sum(wp[i:i + w.shape[0], j:j + w.shape[1]] for i in range(3) for j in range(3))
        flow = np.where(vmask[..., None], num / np.maximum(den, 1e-6)[..., None], 0).astype(np.float32)
    log(f"  flow: {len(segs)} waterway segments, {int((np.hypot(flow[..., 0], flow[..., 1]) > 0.1).sum())} moving cells")
    return flow


# ----------------------------------------------------------------------------- main build
# ===========================================================================
# THE MAIN RECIPE for one city. Each step logs a line starting with "- ",
# so the console output follows this function from top to bottom.
# Units everywhere: metres. Heights are relative to base_alt (lowest point
# of the city minus 2 m), so they start near 0.

# Date of the OpenStreetMap data: the Swiss .pbf file (see extract_osm.py)
# records when Geofabrik made it ("replication timestamp").
def pbf_date():
    path = CACHE / "pbf" / "switzerland-latest.osm.pbf"
    try:
        import osmium
        r = osmium.io.Reader(str(path), osmium.osm.osm_entity_bits.NOTHING)
        stamp = r.header().get("osmosis_replication_timestamp")
        r.close()
        return stamp[:10] if stamp else None
    except Exception:  # file missing or unreadable: the date is just unknown
        return None

# ===========================================================================
def build(cfg):
    city = City(cfg)
    out = OUT_ROOT / city.id
    out.mkdir(parents=True, exist_ok=True)
    for name in OLD_FILES:
        (out / name).unlink(missing_ok=True)
    log(f"== {cfg['name']}: {city.cols * RES / 1000:.1f} x {city.rows * RES / 1000:.1f} km, grid {city.cols}x{city.rows}")

    log("- terrain (swissALTI3D)")
    dem = load_dem(city)
    # e.g. Lausanne: lake at 372 m -> base_alt = 370; heights become 2 ... 500
    base_alt = math.floor(dem.min()) - 2
    dem -= base_alt

    log("- OpenStreetMap")
    bb = city.ovp_bbox
    # Overpass queries (only used when there is no local extract). They are
    # written in "Overpass QL": a list of filters such as way["building"]
    # (= all ways having a building tag) and "out geom" (= include coordinates).
    q_build = """[out:json][timeout:300][maxsize:1073741824][bbox:@@BBOX@@];
(way["building"];relation["building"]["type"="multipolygon"];
 way["building:part"];relation["building:part"]["type"="multipolygon"];);
out geom;"""
    q_env = """[out:json][timeout:300][maxsize:1073741824][bbox:@@BBOX@@];
(way["natural"~"^(water|wood|scrub|grassland|heath|beach|sand|bare_rock|scree|tree_row)$"];
 relation["natural"~"^(water|wood|scrub|grassland)$"];
 way["waterway"="riverbank"];relation["waterway"="riverbank"];
 way["landuse"];relation["landuse"];
 way["leisure"~"^(park|garden|pitch|playground|golf_course|stadium|sports_centre|nature_reserve|marina|track)$"];
 relation["leisure"~"^(park|garden|pitch|golf_course|nature_reserve|stadium)$"];
 way["highway"];
 way["railway"~"^(rail|tram|light_rail|narrow_gauge|funicular|subway)$"];
 way["amenity"~"^(parking|school|university|hospital|grave_yard)$"];
 way["place"="square"];way["area:highway"];
 way["waterway"~"^(river|canal|stream)$"];
 way["man_made"="bridge"];relation["man_made"="bridge"];
 relation["type"="route"]["route"~"^(tram|bus|trolleybus)$"];
 node["natural"="tree"];);
out geom;"""
    q_lab = f"""[out:json][timeout:180][bbox:{bb}];
(nwr["tourism"~"^(attraction|museum|viewpoint|zoo|gallery)$"]["name"];
 nwr["historic"]["name"];
 nwr["amenity"~"^(place_of_worship|theatre|townhall|university|library)$"]["name"];
 nwr["man_made"~"^(tower|bridge)$"]["name"];
 way["bridge:name"];
 node["place"~"^(town|suburb|quarter|neighbourhood|village|hamlet)$"]["name"];
 nwr["building"~"^(cathedral|church|castle|palace|train_station)$"]["name"];
 nwr["railway"="station"]["name"];
 nwr["leisure"~"^(park|stadium)$"]["name"];);
out center tags;"""
    # Prefer the files made by tools/extract_osm.py (fast and reliable).
    local = [CACHE / f"pbf_{city.id}_{k}.json" for k in ("buildings", "env", "labels")]
    if all(p.exists() for p in local):
        log("  using local extract (tools/extract_osm.py)")
        osm_b, osm_e, osm_l = (json.loads(p.read_text(encoding="utf-8")) for p in local)
        city.sources["osm"] = pbf_date()
    else:
        osm_b = overpass_tiled(q_build, f"{city.id}_buildings", city)
        city.sources["osm"] = time.strftime("%Y-%m-%d")  # (or the date of the cached answer)
        osm_e = overpass_tiled(q_env, f"{city.id}_env", city)
        osm_l = overpass(q_lab, f"{city.id}_labels")
    log(f"  elements: buildings {len(osm_b['elements'])}, env {len(osm_e['elements'])}, labels {len(osm_l['elements'])}")

    # ground-cover classes (clipped to the city)
    # classes["park"] = [polygon, polygon, ...] etc., clipped to the city rectangle.
    classes = {}
    for el in osm_e["elements"]:
        if el["type"] == "node":
            continue
        cls = ground_class(el.get("tags", {}))
        if not cls:
            continue
        for p in el_polygons(el, city):
            p = p.intersection(city.rect)
            for q in flat_polys(p):
                if q.area > 4:
                    classes.setdefault(cls, []).append(q)
    log("  ground classes: " + ", ".join(f"{k}={len(v)}" for k, v in classes.items()))

    # water: mask, level, terrain carving
    log("- water")
    # 1. Water mask: draw all water polygons into an image with one pixel per
    #    grid cell ("L" = 8-bit grey). 255 = water, 0 = land.
    # Squares and pedestrian areas built over a river (e.g. Place de Saint-Gervais in
    # Geneva) cover the water polygon; bridges keep their water and get a deck instead.
    covers = []
    for el in osm_e["elements"]:
        t = el.get("tags", {})
        if el["type"] == "node" or is_bridge(t) or (parse_num(t.get("layer")) or 0) >= 1:
            continue
        if t.get("place") == "square" or "area:highway" in t or (t.get("highway") == "pedestrian" and t.get("area") == "yes"):
            covers += el_polygons(el, city)

    # small ponds and pools: drawn as basins, not on the water grid (see find_basins)
    basins = find_basins(city, classes.get("water", []), dem)
    bset = {id(p) for p in basins}
    grid_water = [p for p in classes.get("water", []) if id(p) not in bset]

    def draw_water(ss):
        # Draw the water into an image with ss x ss pixels per grid cell.
        im = Image.new("L", (city.cols * ss, city.rows * ss), 0)
        dr = ImageDraw.Draw(im)
        px = lambda coords: [(u * ss, v * ss) for u, v in city.grid_px(coords)]
        for p in grid_water:
            dr.polygon(px(p.exterior.coords), fill=255)
        for p in grid_water:
            for h in p.interiors:
                dr.polygon(px(h.coords), fill=0)
        for p in covers:
            dr.polygon(px(p.exterior.coords), fill=0)
        return im

    wmask = np.asarray(draw_water(1)) > 0
    # The same drawing 3x finer, averaged per cell: "coverage" = which fraction of
    # each 4 m cell is water (0..1). It tells where the shoreline is INSIDE a cell,
    # which we use below to shape smooth banks instead of 4 m stair steps.
    SS = 3
    cov = np.asarray(draw_water(SS)).reshape(city.rows, SS, city.cols, SS).mean(axis=(1, 3), dtype=np.float32) / 255
    # 2. Lake level: a big lake (> 1.5 km2 in the city) must be perfectly flat.
    #    We use the 30th percentile of the terrain heights on it.
    lake_level = None
    big = [p for p in classes.get("water", []) if p.area > 1.5e6]
    if big:
        limg = Image.new("L", (city.cols, city.rows), 0)
        ImageDraw.Draw(limg).polygon(city.grid_px(max(big, key=lambda q: q.area).exterior.coords), fill=255)
        lm = (np.asarray(limg) > 0) & wmask
        if lm.sum() > 100:
            lake_level = float(np.percentile(dem[lm], 30))
    # 3. Water level for rivers: the lowest terrain around each water cell (the
    #    terrain at the river banks is noisy; the minimum is a good water surface).
    level = np.where(wmask, dem, np.inf)
    level = shift_min(level, 2, np.inf)
    level = np.where(wmask & np.isfinite(level), level, np.nan)
    if lake_level is not None:
        # flat lake: cells close to lake level snap to it
        near = wmask & (np.abs(np.nan_to_num(level, nan=1e9) - lake_level) < 2.5)
        level[near] = lake_level
    # 4. The water mesh extends a few cells beyond the mask (under the banks) so
    #    no gap appears at the shore. Big water areas use every 2nd cell (wstep).
    wstep = 2 if wmask.sum() > 60000 else 1
    wmask2 = dilate(wmask, 2 * wstep)
    filled = level.copy()
    for _ in range(2 * wstep + 1):  # propagate levels into the shore ring
        p = np.pad(filled, 1, constant_values=np.nan)
        nb = np.stack([p[i:i + filled.shape[0], j:j + filled.shape[1]] for i in range(3) for j in range(3)])
        m = np.nanmean(nb, axis=0)
        filled = np.where(np.isnan(filled) & wmask2, m, filled)
    # 5. Carve the terrain 2 m below the water surface, so the ground never pokes
    #    through the water.
    terrain = dem.copy()
    carve = wmask & ~np.isnan(level)
    terrain[carve] = np.minimum(terrain[carve], level[carve] - 2.0)
    # Smooth shorelines: in cells the shoreline passes through, set the ground to
    #     water level + (0.5 - coverage) * 2.5 m
    # (below the water when the cell is mostly water, above it when mostly land).
    # The browser draws the terrain as triangles between cell centres, so the line
    # where the ground meets the water surface now runs smoothly between cells.
    part = (cov > 0.02) & (cov < 0.98) & ~np.isnan(filled)
    target = np.where(part, np.nan_to_num(filled) + (0.5 - cov) * 2.5, 0.0)
    wet, dry = part & (cov >= 0.5), part & (cov < 0.5)
    terrain[wet] = np.minimum(terrain[wet], target[wet])
    terrain[dry] = np.maximum(terrain[dry], target[dry])
    shore = erode_dist(wmask, 6) / 6.0

    # water mesh (indexed grid over the dilated mask)
    # 6. The water mesh: one vertex per (sub-sampled) water cell, and 2 triangles
    #    per square of 4 neighbouring vertices. `vid` maps a cell to its vertex
    #    number (-1 = no vertex).
    sub = np.zeros_like(wmask2)
    sub[::wstep, ::wstep] = True
    vmask = wmask2 & sub & ~np.isnan(filled)
    vid = -np.ones(vmask.shape, np.int64)
    vi, vj = np.nonzero(vmask)
    vid[vi, vj] = np.arange(len(vi))
    x0c, z0c = city.xmin + RES / 2, -city.ymax + RES / 2
    flow = water_flow(city, osm_e, wmask2 & ~np.isnan(filled), filled, lake_level)
    wverts = np.column_stack([x0c + vj * RES, filled[vi, vj], z0c + vi * RES, shore[vi, vj],
                              flow[vi, vj, 0], flow[vi, vj, 1]]).astype(np.float32)
    s = wstep
    a = vid[:-s:s, :-s:s] if s > 1 else vid[:-1, :-1]
    b = vid[s::s, :-s:s] if s > 1 else vid[1:, :-1]
    c = vid[:-s:s, s::s] if s > 1 else vid[:-1, 1:]
    d = vid[s::s, s::s] if s > 1 else vid[1:, 1:]
    ok = (a >= 0) & (b >= 0) & (c >= 0) & (d >= 0)
    widx = np.column_stack([a[ok], b[ok], c[ok], c[ok], b[ok], d[ok]]).ravel().astype("<u4")
    # + the basins (their own outline, their own level)
    bwv, bwi, basin_rims = basin_meshes(city, basins, dem)
    if bwv:
        widx = np.concatenate([widx, (np.array(bwi, dtype=np.int64) + len(wverts)).astype("<u4")])
        wverts = np.vstack([wverts, np.array(bwv, dtype=np.float32)])
    # Binary file layout (little-endian): [number of vertices, number of indices]
    # as 2 uint32, then 6 float32 per vertex (x, y, z, shore, flowX, flowZ), then
    # the uint32 triangle indices. The browser reads this with typed arrays.
    write_gz(out / "water.bin.gz", struct.pack("<II", len(wverts), len(widx))
             + wverts.astype("<f4").tobytes() + widx.tobytes())
    log(f"  water: {wmask.sum()} cells, mesh {len(wverts)} verts, lake level {lake_level}, {len(basins)} basins")

    log("- buildings (swissBUILDINGS3D)")
    # Real 3D buildings from swisstopo (tools/sb3d.py): every building becomes
    #  - a simple record (real footprint and heights) for build_buildings(), which
    #    makes the light version shown FAR from the camera, and
    #  - its real triangles, written per chunk, shown NEAR the camera.
    sb_paths = sb3d.tile_paths(city, CACHE)
    # (the pieces of the city are kept in a cache: see sb3d.read_layers_cached)
    sb_blds = sb3d.read_buildings(sb_paths, city, base_alt, CACHE / "sb3d_pieces" / f"{city.id}.pkl")
    # Survey years of the swisstopo buildings, e.g. "2016–2023 (mostly 2023)"
    yrs = [b["year"] for b in sb_blds.values() if b.get("year")]
    if yrs:
        main_year = max(set(yrs), key=yrs.count)
        share = yrs.count(main_year) / len(yrs)
        city.sources["buildings3d"] = year_range(yrs) + (f" (mostly {main_year})" if share < 1 else "")
        city.sources["buildings3dMain"] = round(share * 100)
    records = sb3d.make_records(sb_blds, osm_b, city, el_polygons, parse_num)
    blds, footprints = build_buildings(city, osm_b, terrain, records, water=filled)
    for bl in blds:
        if bl.get("uid"):
            bl["det"] = [[], []]  # no invented dormers/chimneys: the real ones are in the detailed meshes
    info = {bl["uid"]: {"wc": bl["wc"], "rc": bl["rc"], "rc_pitched": bl["rc_pitched"], "rc_flat": bl["rc_flat"],
                        "style": bl["style"], "base": bl["b"]}
            for bl in blds if bl.get("uid")}
    # Landmarks: buildings a box would show as a big wrong block (Valère in Sion,
    # a castle on its hill). Their real shape is shown at every distance instead.
    landmarks = sb3d.pick_landmarks(sb_blds, {r["uid"]: r["landmark"] for r in records
                                              if r.get("landmark") and r["uid"] in info})
    detail_index, landmark_index = sb3d.write_detail_chunks(sb_blds, info, city, out / "b3d", CHUNK, FLOOR_H,
                                                            landmarks)
    terrain, n_sunk = sink_cliffs(terrain, footprints, city)
    log(f"  terrain steps against buildings pushed under them: {n_sunk} cells")
    # surface (terrain + roofs) for collision & label occlusion
    # "Surface" = terrain + roof tops: the browser uses it to stop the camera from
    # flying through buildings and to hide labels behind them. Buildings are drawn
    # lowest first so that taller ones win ("I" = 32-bit integer image, value x10).
    simg = Image.new("I", (city.cols, city.rows), 0)
    sd = ImageDraw.Draw(simg)
    for p, top in sorted(footprints, key=lambda q: q[1]):
        sd.polygon(city.grid_px(p.exterior.coords), fill=int(top * 10))
    surface = np.maximum(terrain, np.asarray(simg, dtype=np.float64) / 10)

    # Group buildings into 500 m x 500 m chunks. The browser makes ONE mesh per
    # chunk (few big meshes draw much faster than thousands of small ones) and
    # can hide distant chunks. Numbers are rounded to keep the JSON small, then
    # gzip-compressed (the browser decompresses it natively).
    chunks = {}
    for bl in blds:
        if bl.get("uid") in landmarks:
            continue  # no far box: the real shape is always shown (b3d/L*.bin.gz)
        cx = int((bl["c"][0] - city.xmin) // CHUNK)
        cz = int((city.ymax - bl["c"][1]) // CHUNK)
        rings = [np.round(np.column_stack([r[:, 0], -r[:, 1]]).ravel(), 1).tolist() for r in bl["rings"]]
        # OSM-only buildings (no swissBUILDINGS3D version) go into separate chunks
        # marked "keep": the browser never hides them for a detailed chunk
        chunks.setdefault((cx, cz, not bl.get("uid")), []).append([
            rings, round(bl["b"], 2), round(bl["t"], 2), bl["wc"],
            np.round(bl["rv"].ravel(), 2).tolist(), bl["rt"].ravel().tolist(), bl["rc"],
            bl["style"], bl["det"],  # facade style index, detail triangles [vertices, colours]
        ])
    payload = [{"cx": k[0], "cz": k[1], "keep": k[2], "b": v} for k, v in sorted(chunks.items())]
    with gzip.open(out / "buildings.json.gz", "wt", encoding="utf-8", compresslevel=9) as f:
        json.dump(payload, f, separators=(",", ":"))

    log("- ground texture")
    ground, ground_base, ground_detail, blocked, gpx = render_ground(city, osm_e, footprints, classes)
    ground_detail.save(out / "ground_detail.jpg", quality=85)
    ground.save(out / "ground.jpg", quality=88)
    ground_base.save(out / "ground_base.jpg", quality=88)

    log("- roads (vector lines, drawn sharply near the camera by the browser)")
    road_classes = export_roads(city, osm_e, out)
    bridges = build_bridges(city, osm_e, dem, wmask)  # (also written below: bridges.json.gz)
    # the stone rims of the basins go into the same mesh
    n0 = len(bridges["v"]) // 3
    bridges = {"v": bridges["v"] + basin_rims["v"], "i": bridges["i"] + [k + n0 for k in basin_rims["i"]],
               "c": bridges["c"] + basin_rims["c"]}
    has_transit = export_transit(city, osm_e, terrain, bridges, out)
    n_vineyards = export_vineyards(city, osm_e, classes, footprints, terrain, out)

    log("- trees")
    trees = build_trees(city, osm_e, classes, blocked, gpx, terrain)
    # trees.bin.gz: 6 bytes per tree instead of 20, as "planes" (all x, then all z, ...):
    #   int16 x, int16 z (in steps of 25 cm), uint8 height (steps of 10 cm), uint8 type.
    # The browser puts each tree on the terrain itself, so the height of the ground isn't stored.
    tx = np.clip(np.round(trees[:, 0] / 0.25), -32768, 32767).astype("<i2")
    tz = np.clip(np.round(trees[:, 2] / 0.25), -32768, 32767).astype("<i2")
    th = np.clip(np.round(trees[:, 3] / 0.1), 0, 255).astype("u1")
    write_gz(out / "trees.bin.gz", struct.pack("<I", len(trees)) + tx.tobytes() + tz.tobytes()
             + th.tobytes() + trees[:, 4].astype("u1").tobytes())
    log(f"  trees: {len(trees)}")

    log("- bridges")
    write_gz(out / "bridges.json.gz", json.dumps(bridges, separators=(",", ":")))

    log("- labels")
    labels = build_labels(city, osm_l, surface)
    write_gz(out / "labels.json.gz", json.dumps(labels, ensure_ascii=False, separators=(",", ":")))

    log("- far terrain")
    far, fxs = load_far(city)
    far -= base_alt
    far = fit_far(city, far, fxs, terrain, lake_level)
    fcol = far_colours(far + base_alt, FAR_STEP, lake_level + base_alt if lake_level is not None else None)
    fcol.save(out / "far.jpg", quality=85)
    fq, fmin, fscale = enc_u16(far)
    write_gz(out / "far.bin.gz", fq.astype("<u2").tobytes())

    # Terrain and surface grids as compact uint16 files (see enc_u16).
    tq, tmin, tscale = enc_u16(terrain)
    # terrain.bin.gz: row differences (see pack_grid). surface.bin.gz: the
    # difference between surface and terrain, which is 0 everywhere except on
    # roofs and trees, so it compresses to almost nothing.
    write_gz(out / "terrain.bin.gz", pack_grid(tq, city.cols))
    sq = np.clip(np.round((surface - tmin) / tscale), 0, 65535).astype(np.int32)
    write_gz(out / "surface.bin.gz", byte_planes(((sq - tq.astype(np.int32)) & 0xFFFF).astype("<u2")))

    # tall water jets (OSM fountain=jet_water, e.g. Geneva's Jet d'eau)
    fountains = []
    for el in osm_l["elements"]:
        t = el.get("tags", {})
        if el["type"] != "node" or t.get("fountain") != "jet_water":
            continue
        fh = parse_num(t.get("height")) or 20.0
        fx, fy = city.proj(el["lon"], el["lat"])
        if not (city.xmin < fx < city.xmax and city.ymin < fy < city.ymax) or fh < 8:
            continue
        fyv = lake_level if lake_level is not None else float(city.sample(terrain, fx, fy))
        fountains.append({"name": t.get("name", ""), "pos": [round(float(fx), 1), round(fyv, 2), round(float(-fy), 1)],
                          "height": fh})
    if fountains:
        log("  fountains: " + ", ".join(f"{f['name']} {f['height']:.0f} m" for f in fountains))

    # Start view: the camera height in cities.json is 'metres above the ground below it'.
    st = cfg["start"]
    cx_, cy_ = city.proj(st["cam"][0], st["cam"][1])
    tx_, ty_ = city.proj(st["target"][0], st["target"][1])
    cam_y = float(city.sample(surface, cx_, cy_)) + st["cam"][2]
    tgt_y = float(city.sample(surface, tx_, ty_)) + 10
    # meta.json: everything the browser needs to know to read the other files.
    meta = {
        "id": city.id, "name": cfg["name"], "subtitle": cfg.get("subtitle", ""),
        # build number: the browser adds it to the file addresses (?v=...), so it
        # downloads the new files instead of the copies it kept from an older build
        "build": int(time.time()),
        "baseAlt": base_alt, "lv95": [city.E0, city.N0],
        "rect": {"x0": city.xmin, "x1": city.xmax, "z0": -city.ymax, "z1": -city.ymin},
        "grid": {"cols": city.cols, "rows": city.rows, "res": RES, "x0": city.xmin + RES / 2,
                 "z0": -city.ymax + RES / 2, "hmin": tmin, "hscale": tscale},
        "far": {"n": len(fxs), "step": FAR_STEP, "half": FAR_HALF, "hmin": fmin, "hscale": fscale},
        "groundPx": gpx, "chunk": CHUNK, "floorH": FLOOR_H,
        "lakeLevel": lake_level,
        "fountains": fountains,
        "roadClasses": road_classes,
        # transit.bin.gz (tram and bus lines) and vineyards.json.gz exist; optional city colours
        "transit": has_transit, "transitClasses": TRANSIT_CLASSES,
        "tramColour": cfg.get("tramColour"), "busColour": cfg.get("busColour"),
        "vineyards": n_vineyards,
        "detailChunks": detail_index,  # [cx, cz, triangles] of the chunks with b3d/<cx>_<cz>.bin.gz files
        "landmarkChunks": landmark_index,  # the same for b3d/L<cx>_<cz>.bin.gz: always shown
        "start": {"pos": [float(cx_), cam_y, float(-cy_)], "target": [float(tx_), tgt_y, float(-ty_)]},
        "counts": {"buildings": len(blds), "trees": int(len(trees)), "labels": len(labels),
                   "waterVerts": int(len(wverts))},
        "attribution": "© OpenStreetMap contributors (ODbL) · © swisstopo · Terrain: Mapzen/AWS Terrain Tiles",
        # how recent each data source is (shown on the city card in the start menu)
        "sources": {**city.sources, "register": gwr.zip_date(cfg.get("gwr", []), CACHE / "gwr")},
    }
    (out / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
    total = sum(f.stat().st_size for f in out.iterdir()) / 1e6
    log(f"== {cfg['name']} done: {len(blds)} buildings, {len(trees)} trees, {len(labels)} labels, {total:.1f} MB")


# Colour the far terrain: fields in random patches, forest on steep slopes,
# rock above 1900 m, snow above 2350 m, blue for the lake surface.
# np.gradient gives the slope in x and y; arctan turns it into an angle.
def far_colours(h, step, lake_abs):
    gy, gx = np.gradient(h, step)
    slope = np.degrees(np.arctan(np.hypot(gx, gy)))
    rs = np.random.default_rng(3)
    n = h.shape[0]
    patch = rs.random((n // 3 + 2, n // 3 + 2)).astype(np.float32)
    patch = np.asarray(Image.fromarray((patch * 255).astype(np.uint8)).resize((n, n), Image.NEAREST), np.float32) / 255
    col = np.zeros(h.shape + (3,), np.float32)
    fields = np.array([[128, 154, 82], [112, 146, 72], [150, 158, 94], [104, 138, 70]], np.float32)
    col[:] = fields[(patch * 3.999).astype(int)]
    forest = (slope > 14) | (patch > 0.78)
    col[forest] = (68, 92, 50)
    rock = h > 1900
    col[rock] = (138, 132, 122)
    snow = (h > 2350) & (slope < 40) | (h > 2700)
    col[snow] = (232, 235, 240)
    if lake_abs is not None:
        col[h < lake_abs] = (60, 86, 98)
    img = Image.fromarray(np.clip(col, 0, 255).astype(np.uint8)).resize((n * 2, n * 2), Image.BILINEAR)
    return img.filter(ImageFilter.GaussianBlur(1))


# Command line: "python build_city.py lausanne" or "... all".
# argparse reads sys.argv and prints a nice help with -h.
# ---- several cities at once (--parallel) ---------------------------------------------
# One build runs on one processor core most of the time (Python), so a machine
# with many cores and much memory can build several cities at the same time: each
# city is a separate "python build_city.py <city>" process, and its messages go
# to tools/cache/build_<city>.log instead of the screen. Big cities start first,
# so the small ones fill the free places while Zurich is still running.
GB_PER_BUILD = 16  # memory kept free for each build running at once (Zurich needs the most)


def free_memory_gb():
    """Memory currently available, in GB (None if it can't be read)."""
    try:
        if os.name == "nt":
            import ctypes

            class MemoryStatus(ctypes.Structure):  # Windows' MEMORYSTATUSEX record
                _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong)] + [
                    (n, ctypes.c_ulonglong) for n in ("total", "avail", "totalPage", "availPage",
                                                      "totalVirtual", "availVirtual", "availExtended")]
            st = MemoryStatus()
            st.dwLength = ctypes.sizeof(st)
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st))
            return st.avail / 2**30
        return os.sysconf("SC_AVPHYS_PAGES") * os.sysconf("SC_PAGE_SIZE") / 2**30
    except (AttributeError, OSError, ValueError):
        return None


def build_parallel(sel, jobs):
    """Build the cities in sel with up to `jobs` builds at once (0 = choose from
    the free memory and the number of cores)."""
    if not jobs:
        mem = free_memory_gb()
        by_mem = int(mem // GB_PER_BUILD) if mem else 2
        jobs = max(1, min(by_mem, (os.cpu_count() or 2) // 2))
        log(f"{mem:.0f} GB free, {os.cpu_count()} cores -> {jobs} builds at once" if mem else
            f"free memory unknown -> {jobs} builds at once")
    # biggest area first: the longest builds must not be the last to start
    todo = sorted(sel, key=lambda c: -(c["bbox"][2] - c["bbox"][0]) * (c["bbox"][3] - c["bbox"][1]))
    running, failed, t0 = {}, [], time.time()
    try:
        while todo or running:
            while todo and len(running) < jobs:
                cfg = todo.pop(0)
                logf = open(CACHE / f"build_{cfg['id']}.log", "w", encoding="utf-8")
                p = subprocess.Popen([sys.executable, __file__, cfg["id"], "--no-index"],
                                     stdout=logf, stderr=subprocess.STDOUT)
                running[p] = (cfg, logf, time.time())
                log(f"  started {cfg['name']} (log: tools/cache/build_{cfg['id']}.log)")
            time.sleep(2)
            for p in [p for p in running if p.poll() is not None]:
                cfg, logf, ts = running.pop(p)
                logf.close()
                if p.returncode:
                    failed.append(cfg["id"])
                    log(f"  FAILED {cfg['name']} after {(time.time() - ts) / 60:.1f} min: see its log")
                else:
                    log(f"  done {cfg['name']} in {(time.time() - ts) / 60:.1f} min")
    except KeyboardInterrupt:  # Ctrl+C: stop the builds still running too
        for p in running:
            p.terminate()
        raise
    log(f"all done in {(time.time() - t0) / 60:.1f} min" + (f", failed: {', '.join(failed)}" if failed else ""))
    return failed


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("city", nargs="+", help="one or more city ids from cities.json, or 'all'")
    ap.add_argument("--parallel", nargs="?", type=int, const=0, default=None, metavar="N",
                    help="build several cities at once: N at a time, or as many as the free memory "
                         f"allows ({GB_PER_BUILD} GB each) when N is left out. Default: one after the other.")
    ap.add_argument("--no-index", action="store_true", help=argparse.SUPPRESS)  # used by --parallel
    args = ap.parse_args()
    cities = json.loads((ROOT / "cities.json").read_text(encoding="utf-8"))
    ids = {c["id"] for c in cities}
    unknown = [a for a in args.city if a != "all" and a not in ids]
    if unknown:
        raise SystemExit(f"unknown city {unknown[0]!r}; choose from {sorted(ids)} or 'all'")
    sel = cities if "all" in args.city else [c for c in cities if c["id"] in args.city]
    failed = []
    if args.parallel is not None and len(sel) > 1:
        failed = build_parallel(sel, args.parallel)
    else:
        for cfg in sel:
            build(cfg)
    if args.no_index:
        return  # the parallel runner writes the index once, at the end
    # web/data/cities.json tells the start menu which cities are built.
    index = []
    for c in cities:
        mp = OUT_ROOT / c["id"] / "meta.json"
        if mp.exists():
            sources = json.loads(mp.read_text(encoding="utf-8")).get("sources", {})
            index.append({"id": c["id"], "name": c["name"], "subtitle": c.get("subtitle", ""), "sources": sources})
    (OUT_ROOT / "cities.json").write_text(json.dumps(index, ensure_ascii=False, indent=1), encoding="utf-8")
    if failed:
        raise SystemExit(1)


# This block runs only when the file is executed directly (not when imported).
if __name__ == "__main__":
    main()
