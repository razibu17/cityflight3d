"""Minimal reader for 3D WKB geometries (as produced by GDAL from swissBUILDINGS3D).

swissBUILDINGS3D stores buildings as "MultiPatch" surfaces. GDAL hands them to us
as WKB ("Well-Known Binary", a standard binary format for geometries), using
several geometry types: Polygon, MultiPolygon, GeometryCollection, TIN
(triangulated irregular network), PolyhedralSurface, Triangle. shapely cannot
read all of them, so this small reader does it ourselves.

The result is simply a list of polygons, each polygon being a list of rings
(numpy arrays of shape (n, 3) with x, y, z). The first ring is the outline,
the others are holes.

WKB in two sentences: every geometry starts with 1 byte for the byte order
(1 = little-endian) and a 4-byte integer for its type; then come counts and
coordinates (8-byte floating point numbers). Collections simply contain other
complete WKB geometries one after the other.
"""
import struct

import numpy as np

# geometry type codes (the 2D code; 3D variants add 1000 or set the 0x80000000 bit)
POLYGON, MULTIPOLYGON, COLLECTION, POLYHEDRAL, TIN, TRIANGLE = 3, 6, 7, 15, 16, 17


def read_polygons(wkb):
    """WKB bytes -> list of polygons (each a list of (n, 3) numpy rings)."""
    out = []
    _read(memoryview(wkb), 0, out)
    return out


def _read(buf, pos, out):
    """Read one geometry starting at byte `pos`; append its polygons to out; return the new position."""
    order = '<' if buf[pos] == 1 else '>'
    (code,) = struct.unpack_from(order + 'I', buf, pos + 1)
    pos += 5
    # Two ways of saying "3D" exist: the old one sets high bits (0x80000000 = Z,
    # 0x40000000 = M), the ISO one adds 1000 (Z), 2000 (M) or 3000 (ZM) to the type.
    flags = code & 0xF0000000
    if flags:
        has_z, has_m = bool(code & 0x80000000), bool(code & 0x40000000)
        base = code & 0x0FFFFFFF
    else:
        has_z, has_m = (code // 1000) in (1, 3), (code // 1000) in (2, 3)
        base = code % 1000
    dims = 2 + has_z + has_m
    if base in (POLYGON, TRIANGLE):
        (nrings,) = struct.unpack_from(order + 'I', buf, pos)
        pos += 4
        rings = []
        for _ in range(nrings):
            (n,) = struct.unpack_from(order + 'I', buf, pos)
            pos += 4
            a = np.frombuffer(buf, dtype=order + 'f8', count=n * dims, offset=pos).reshape(n, dims)
            pos += n * dims * 8
            ring = np.zeros((n, 3))
            ring[:, :min(dims, 3)] = a[:, :3] if has_z else a[:, :2]
            rings.append(ring)
        if rings:
            out.append(rings)
        return pos
    if base in (MULTIPOLYGON, COLLECTION, POLYHEDRAL, TIN):
        (n,) = struct.unpack_from(order + 'I', buf, pos)
        pos += 4
        for _ in range(n):
            pos = _read(buf, pos, out)
        return pos
    raise ValueError(f"unsupported WKB geometry type {code}")
