#!/usr/bin/env python
"""Extract OSM data for all cities from a local Geofabrik extract (no Overpass needed).

    curl -L -o tools/cache/pbf/switzerland-latest.osm.pbf https://download.geofabrik.de/europe/switzerland-latest.osm.pbf
    flycity_venv\\Scripts\\python tools\\extract_osm.py

Writes tools/cache/pbf_<city>_<buildings|env|labels>.json in the same shape as Overpass
'out geom' / 'out center' responses; build_city.py uses them when present.
"""
# =============================================================================
#  WHY THIS SCRIPT EXISTS
# =============================================================================
#  build_city.py needs OpenStreetMap data. The public Overpass servers are
#  often overloaded, so instead we download ALL of Switzerland once
#  (a ~550 MB ".osm.pbf" file from Geofabrik) and cut out what we need
#  locally with pyosmium. The output files look exactly like Overpass
#  answers, so build_city.py does not care where the data came from.
#
#  A .pbf file is a compressed stream of every node, way and relation. It is
#  too big to load into memory at once, so we read it in 3 PASSES, each time
#  keeping only what we need:
#    1. relations (multipolygons: lakes, big buildings, bridges...) -> remember
#       which ways they are made of,
#    2. ways, with node coordinates resolved -> keep those in a city box,
#    3. single nodes with interesting tags (trees, place names, monuments).
# =============================================================================
import array
import json
import sys
import time
from pathlib import Path

import osmium

ROOT = Path(__file__).resolve().parent
CACHE = ROOT / "cache"
PBF = CACHE / "pbf" / "switzerland-latest.osm.pbf"
# Extra border around each city box in degrees (~300 m), so objects crossing the edge are complete.
MARGIN = 0.003

# Tag values we keep, grouped by what they are used for. "_W" = for ways,
# "_R" = for relations. ENV = environment (ground cover, roads, water),
# L_ = labels (names to show).
ENV_NAT_W = {"water", "wood", "scrub", "grassland", "heath", "beach", "sand", "bare_rock", "scree", "tree_row"}
ENV_NAT_R = {"water", "wood", "scrub", "grassland"}
LEIS_W = {"park", "garden", "pitch", "playground", "golf_course", "stadium", "sports_centre", "nature_reserve", "marina", "track"}
LEIS_R = {"park", "garden", "pitch", "golf_course", "nature_reserve", "stadium"}
RAILS = {"rail", "tram", "light_rail", "narrow_gauge", "funicular", "subway"}
WATERWAYS = {"river", "canal", "stream"}
TRANSIT = {"tram", "bus", "trolleybus"}  # route relations: the lines of trams and buses
AMEN_E = {"parking", "school", "university", "hospital", "grave_yard"}
L_TOUR = {"attraction", "museum", "viewpoint", "zoo", "gallery"}
L_AMEN = {"place_of_worship", "theatre", "townhall", "university", "library"}
L_PLACE = {"town", "suburb", "quarter", "neighbourhood", "village", "hamlet"}
L_BLD = {"cathedral", "church", "castle", "palace", "train_station"}


# Decide which output file(s) an element belongs to, from its kind
# ("n" node, "w" way, "r" relation) and its tags t (a dict).
# Returns a set with any of: "b" buildings, "e" environment, "l" labels.
# These rules mirror the Overpass queries in build_city.py.
def classify(kind, t):
    out = set()
    # 'mp' = can be an area: any way, or a relation of type multipolygon
    mp = kind == "w" or t.get("type") == "multipolygon"
    if kind != "n" and mp and (t.get("building", "no") != "no" or t.get("building:part", "no") != "no"):
        out.add("b")
    if kind == "n":
        if t.get("natural") == "tree":
            out.add("e")
    else:
        n = t.get("natural")
        if mp and ((kind == "w" and n in ENV_NAT_W) or (kind == "r" and n in ENV_NAT_R)
                   or t.get("waterway") == "riverbank" or "landuse" in t
                   or t.get("leisure") in (LEIS_W if kind == "w" else LEIS_R)):
            out.add("e")
        if mp and t.get("man_made") == "bridge":
            out.add("e")
        # public transport lines (the ways they run along, in order): trams and buses
        if kind == "r" and t.get("type") == "route" and t.get("route") in TRANSIT:
            out.add("e")
        if kind == "w" and ("highway" in t or t.get("railway") in RAILS or t.get("amenity") in AMEN_E
                            or t.get("place") == "square" or "area:highway" in t
                            or t.get("waterway") in WATERWAYS):
            out.add("e")
    if "name" in t:
        if (t.get("tourism") in L_TOUR or "historic" in t or t.get("amenity") in L_AMEN
                or t.get("man_made") in ("tower", "bridge") or (kind == "n" and t.get("place") in L_PLACE)
                or t.get("building") in L_BLD or t.get("railway") == "station"
                or t.get("leisure") in ("park", "stadium")):
            out.add("l")
    if kind == "w" and "bridge:name" in t:
        out.add("l")
    return out


# osmium tag lists -> a normal Python dict {key: value}
def tags_of(o):
    return {t.k: t.v for t in o.tags}


# Pass 1. A SimpleHandler calls our method relation() once for every relation
# in the file. We keep the useful ones and note the ids of their member ways
# (we need those ways' coordinates in pass 2).
class RelHandler(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.rels = {}
        self.member_ways = set()

    def relation(self, r):
        if not r.tags:
            return
        t = tags_of(r)
        cls = classify("r", t)
        if not cls:
            return
        mem = [(m.ref, m.role) for m in r.members if m.type == "w"]
        if not mem:
            return
        self.rels[r.id] = (t, cls, mem)
        self.member_ways.update(ref for ref, _ in mem)


# Pass 2. way() is called for every way. Because we call apply_file with
# locations=True, osmium has already looked up the coordinates of each node
# of the way for us (nd.location).
class WayHandler(osmium.SimpleHandler):
    def __init__(self, boxes, members):
        super().__init__()
        self.boxes = boxes  # [(cid, w, s, e, n)]
        u = (min(b[1] for b in boxes), min(b[2] for b in boxes), max(b[3] for b in boxes), max(b[4] for b in boxes))
        # one big box around all cities: a quick first test to skip 99% of Switzerland
        self.coarse = (u[0] - 0.05, u[1] - 0.05, u[2] + 0.05, u[3] + 0.05)
        self.members = members
        self.member_geom = {}
        self.ways = {b[0]: [] for b in boxes}
        self.n = 0

    def way(self, w):
        self.n += 1
        is_mem = w.id in self.members
        if not w.tags and not is_mem:
            return
        nodes = w.nodes
        if len(nodes) < 2:
            return
        # Quick reject: if the first point is far from every city, skip the way.
        if not is_mem:
            loc = nodes[0].location
            if not loc.valid():
                return
            c = self.coarse
            if not (c[0] < loc.lon < c[2] and c[1] < loc.lat < c[3]):
                return
        try:
            coords = array.array("d")
            for nd in nodes:
                loc = nd.location
                coords.append(loc.lon)
                coords.append(loc.lat)
        except osmium.InvalidLocationError:
            return
        if is_mem:
            self.member_geom[w.id] = coords
        if not w.tags:
            return
        t = tags_of(w)
        cls = classify("w", t)
        if not cls:
            return
        xs, ys = coords[0::2], coords[1::2]
        x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
        # Bounding-box overlap test against each city box.
        for cid, bw, bs, be, bn in self.boxes:
            if x1 >= bw and x0 <= be and y1 >= bs and y0 <= bn:
                self.ways[cid].append((w.id, t, cls, coords))


# [lon, lat, lon, lat, ...] -> [{'lat':..,'lon':..}, ...] like Overpass 'out geom'
def geom(coords):
    return [{"lat": round(coords[i + 1], 7), "lon": round(coords[i], 7)} for i in range(0, len(coords), 2)]


# Middle of the bounding box: where a label for this way/relation will be placed.
def center(coords):
    xs, ys = coords[0::2], coords[1::2]
    return {"lat": (min(ys) + max(ys)) / 2, "lon": (min(xs) + max(xs)) / 2}


# Run the 3 passes, then write 3 JSON files per city.
def main():
    if not PBF.exists():
        raise SystemExit(f"missing {PBF}; download it first (see docstring)")
    cities = json.loads((ROOT / "cities.json").read_text(encoding="utf-8"))
    boxes = [(c["id"], c["bbox"][0] - MARGIN, c["bbox"][1] - MARGIN, c["bbox"][2] + MARGIN, c["bbox"][3] + MARGIN)
             for c in cities]
    t0 = time.time()
    print("pass 1/3: relations", flush=True)
    rh = RelHandler()
    rh.apply_file(str(PBF))
    print(f"  {len(rh.rels)} candidate relations, {len(rh.member_ways)} member ways ({time.time() - t0:.0f}s)", flush=True)

    print("pass 2/3: ways with node locations", flush=True)
    wh = WayHandler(boxes, rh.member_ways)
    # idx='flex_mem': keep the node-location index in memory (fast; needs ~2-3 GB RAM for Switzerland)
    wh.apply_file(str(PBF), locations=True, idx="flex_mem")
    print(f"  {wh.n} ways scanned ({time.time() - t0:.0f}s)", flush=True)

    print("pass 3/3: tagged nodes", flush=True)
    nodes = {b[0]: [] for b in boxes}
    # Pass 3. FileProcessor is a simple 'for' loop over the file. The KeyFilter
    # lets osmium skip (very fast, in C++) every node without one of these keys.
    fp = osmium.FileProcessor(str(PBF), osmium.osm.NODE).with_filter(
        osmium.filter.KeyFilter("natural", "tourism", "historic", "amenity", "man_made", "place", "building",
                                "railway", "leisure"))
    for o in fp:
        loc = o.location
        x, y = loc.lon, loc.lat
        hits = [b[0] for b in boxes if b[1] <= x <= b[3] and b[2] <= y <= b[4]]
        if not hits:
            continue
        t = tags_of(o)
        cls = classify("n", t)
        if cls:
            for cid in hits:
                nodes[cid].append((o.id, t, cls, x, y))
    print(f"  done ({time.time() - t0:.0f}s)", flush=True)

    # Assemble and write the output for each city.
    for cid, bw, bs, be, bn in boxes:
        ds = {"b": [], "e": [], "l": []}
        for wid, t, cls, coords in wh.ways[cid]:
            for d in cls:
                if d == "l":
                    ds["l"].append({"type": "way", "id": wid, "center": center(coords), "tags": t})
                else:
                    ds[d].append({"type": "way", "id": wid, "tags": t, "geometry": geom(coords)})
        for rid, (t, cls, mem) in rh.rels.items():
            gs = [(ref, role, wh.member_geom.get(ref)) for ref, role in mem]
            gs = [g for g in gs if g[2] is not None]
            if not gs:
                continue
            touch = False
            allc = array.array("d")
            for _, _, c in gs:
                xs, ys = c[0::2], c[1::2]
                if max(xs) >= bw and min(xs) <= be and max(ys) >= bs and min(ys) <= bn:
                    touch = True
                allc.extend(c)
            if not touch:
                continue
            for d in cls:
                if d == "l":
                    ds["l"].append({"type": "relation", "id": rid, "center": center(allc), "tags": t})
                else:
                    ds[d].append({"type": "relation", "id": rid, "tags": t, "members": [
                        {"type": "way", "ref": ref, "role": role, "geometry": geom(c)} for ref, role, c in gs]})
        for nid, t, cls, x, y in nodes[cid]:
            for d in cls:
                ds[d].append({"type": "node", "id": nid, "lat": y, "lon": x, "tags": t})
        for d, name in (("b", "buildings"), ("e", "env"), ("l", "labels")):
            path = CACHE / f"pbf_{cid}_{name}.json"
            path.write_text(json.dumps({"elements": ds[d]}, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
        print(f"{cid}: buildings {len(ds['b'])}, env {len(ds['e'])}, labels {len(ds['l'])}", flush=True)
    print(f"total {time.time() - t0:.0f}s")


if __name__ == "__main__":
    sys.exit(main())
