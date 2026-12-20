import * as THREE from 'three';
import { byteLinear } from '../data.js';

// =============================================================================
//  detailed.js: the real swissBUILDINGS3D buildings near the camera
// =============================================================================
//  Every building exists in two versions (see tools/sb3d.py):
//    FAR:  a simple box with a generated roof (buildings.json.gz, buildings.js),
//          light enough to draw the whole city at once;
//    NEAR: its real measured 3D shape (b3d/<cx>_<cz>.bin.gz), with the true roof
//          shape, overhangs, dormers, steps in the facade...
//
//  The near versions are much heavier, so they are STREAMED: this module loads
//  the 500 m chunks within LOAD_DIST of the camera, and frees them again when
//  the camera is beyond UNLOAD_DIST (a bit further, so a chunk at the border
//  doesn't load and unload over and over while you hover there). While a
//  chunk's real buildings are shown, its far boxes are hidden.
//
//  LANDMARKS are the exception: buildings that a box would show as a big
//  wrong block, like Valère in Sion (a whole castle on a hill is ONE building
//  in swissBUILDINGS3D). They have no far box; their real shape is in
//  b3d/L<cx>_<cz>.bin.gz, loaded once with the city and never unloaded, so
//  they look right on the skyline too (see box_gap() in tools/sb3d.py).
// =============================================================================

let LOAD_DIST = 1300, UNLOAD_DIST = 1700; // metres from the camera to the chunk centre
/** Low quality loads the real buildings in a smaller circle (main.js, setupComposer). */
export function setDetailedRange(low) { LOAD_DIST = low ? 900 : 1300; UNLOAD_DIST = low ? 1200 : 1700; }
const MAX_PARALLEL = 2;                     // downloads at the same time (keep the page smooth)

export class DetailedBuildings {
  /**
   * base     = 'data/<city>/'
   * meta     = meta.json (meta.detailChunks lists the chunks that have a file)
   * mats     = { walls, roofs } building materials (shared with the far boxes)
   * farChunks = Map "cx_cz" -> far-box chunk ({ meshes, replaced })
   */
  constructor(base, meta, mats, farChunks, chunkSize) {
    this.base = base; this.mats = mats; this.far = farChunks;
    this.v = meta.build ? `?v=${meta.build}` : ''; // build number, see loadCity in main.js
    this.group = new THREE.Group();
    this.loading = 0;
    // one entry per chunk: its centre, and its state ('idle', 'loading', 'shown')
    this.chunks = (meta.detailChunks || []).map(([cx, cz, tris]) => ({
      key: `${cx}_${cz}`, tris, state: 'idle', meshes: null,
      // chunk (cx, cz) covers x from rect.x0 + cx*size, z from rect.z0 + cz*size (see build_city.py)
      center: new THREE.Vector3(meta.rect.x0 + (cx + 0.5) * chunkSize, 0, meta.rect.z0 + (cz + 0.5) * chunkSize),
    }));
    this.alive = true;
    // the landmark files: loaded right away, never unloaded (not in this.chunks)
    this.landmarks = (meta.landmarkChunks || []).map(([cx, cz, tris]) => ({
      key: `L${cx}_${cz}`, tris, state: 'idle', meshes: null }));
    for (const c of this.landmarks) this.load(c);
  }

  /** Call every frame: start loading near chunks, free far ones. */
  update(camera) {
    const p = camera.position;
    // nearest chunks first
    const byDist = this.chunks.map((c) => [Math.hypot(c.center.x - p.x, c.center.z - p.z), c]).sort((a, b) => a[0] - b[0]);
    for (const [d, c] of byDist) {
      if (d < LOAD_DIST && c.state === 'idle' && this.loading < MAX_PARALLEL) this.load(c);
      else if (d > UNLOAD_DIST && c.state === 'shown') this.unload(c);
    }
  }

  async load(c) {
    c.state = 'loading';
    this.loading++;
    try {
      const r = await fetch(`${this.base}b3d/${c.key}.bin.gz${this.v}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      // the file is gzip-compressed: let the browser decompress it while downloading
      const buf = await new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
      if (!this.alive) return; // the city was closed meanwhile
      c.meshes = this.buildMeshes(buf);
      for (const m of c.meshes) this.group.add(m);
      c.state = 'shown';
      const f = this.far.get(c.key);
      if (f) { f.replaced = true; f.meshes.forEach((m) => { m.visible = false; }); } // hide the far boxes
    } catch (e) {
      console.warn('detailed chunk', c.key, e);
      c.state = 'failed';
    } finally {
      this.loading--;
    }
  }

  unload(c) {
    for (const m of c.meshes) { this.group.remove(m); m.geometry.dispose(); }
    c.meshes = null;
    c.state = 'idle';
    const f = this.far.get(c.key);
    if (f) f.replaced = false; // main.js' cullChunks() shows the far boxes again
  }

  /**
   * Binary layout: see pack_chunk() in tools/sb3d.py. In short:
   *   "B3D2", uint32 nWallCorners, nWallIdx, nRoofCorners, nRoofIdx,
   *   float32 x0, y0, z0, step, then for walls and then roofs: the distinct
   *   corners (position, wall texture uv, colour) and, for every triangle
   *   corner, the number of its distinct corner. Each column of numbers is
   *   stored as "byte planes" and positions / numbers as differences to the
   *   previous one: this compresses much better.
   */
  buildMeshes(buf) {
    const [nw, nwi, nr, nri] = new Uint32Array(buf, 4, 4);
    const [x0, y0, z0, step] = new Float32Array(buf, 20, 4);
    const bytes = new Uint8Array(buf);
    let o = 36; // reading position in the file
    // Read `cols` columns of n numbers of `size` bytes (byte planes: all first
    // bytes of every column, then all second bytes...). Returns plain numbers.
    const planes = (n, cols, size, signed) => {
      const out = [];
      for (let c = 0; c < cols; c++) {
        const v = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          let x = 0;
          for (let k = 0; k < size; k++) x += bytes[o + (k * cols + c) * n + i] * 2 ** (8 * k);
          if (signed && x >= 2 ** (8 * size - 1)) x -= 2 ** (8 * size); // negative numbers
          v[i] = x;
        }
        out.push(v);
      }
      o += n * cols * size;
      return out;
    };
    // positions: differences -> running sums (wrapping at 65536 like uint16) -> metres
    const positions = (n) => {
      const [dx, dy, dz] = planes(n, 3, 2, false), pos = new Float32Array(n * 3);
      let x = 0, y = 0, z = 0;
      for (let i = 0; i < n; i++) {
        x = (x + dx[i]) % 65536; y = (y + dy[i]) % 65536; z = (z + dz[i]) % 65536;
        pos[3 * i] = x0 + x * step; pos[3 * i + 1] = y0 + y * step; pos[3 * i + 2] = z0 + z * step;
      }
      return pos;
    };
    // triangle corner numbers: differences -> running sums
    const indices = (n) => {
      const [d] = planes(n, 1, 4, true), idx = new Uint32Array(n);
      let k = 0;
      for (let i = 0; i < n; i++) idx[i] = k += d[i];
      return idx;
    };
    // sRGB colour bytes -> linear values for lighting (see data.js)
    const colours = (r, g, b) => {
      const col = new Float32Array(r.length * 3);
      for (let i = 0; i < r.length; i++) { col[3 * i] = byteLinear(r[i]); col[3 * i + 1] = byteLinear(g[i]); col[3 * i + 2] = byteLinear(b[i]); }
      return col;
    };
    // Shared corners would also share (= smooth) their lighting normals, but
    // buildings need sharp edges: toNonIndexed() gives every triangle its own
    // 3 corners again, then each triangle gets one flat normal.
    const finish = (g) => {
      // Rounding positions to 1 cm can squash a very thin triangle flat (zero
      // area). Its normal would be (0, 0, 0), which the shader can't normalise:
      // the result is "NaN" (not a number), and the glow (bloom) effect smears
      // such pixels into flickering black rectangles. So we drop those triangles.
      const p = g.attributes.position.array, idx = g.index.array, keep = [];
      for (let t = 0; t < idx.length; t += 3) {
        const a = 3 * idx[t], b = 3 * idx[t + 1], c = 3 * idx[t + 2];
        const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
        const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
        // cross product = twice the triangle's area, as a vector
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        if (nx * nx + ny * ny + nz * nz > 1e-10) keep.push(idx[t], idx[t + 1], idx[t + 2]);
      }
      g.setIndex(new THREE.BufferAttribute(new Uint32Array(keep), 1));
      const flat = g.toNonIndexed();
      g.dispose();
      flat.computeVertexNormals();
      flat.computeBoundingSphere();
      return flat;
    };
    const out = [];
    // ---- walls
    {
      const pos = positions(nw);
      const [u, v] = planes(nw, 2, 2, true);
      const [r, gg, b, style] = planes(nw, 4, 1, false);
      const idx = indices(nwi);
      if (nwi) {
        const uv = new Float32Array(nw * 2);
        for (let i = 0; i < nw; i++) { uv[2 * i] = u[i] / 512; uv[2 * i + 1] = v[i] / 512; }
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
        g.setAttribute('color', new THREE.BufferAttribute(colours(r, gg, b), 3));
        g.setAttribute('fstyle', new THREE.BufferAttribute(Float32Array.from(style), 1)); // facade style, read by the wall shader
        g.setIndex(new THREE.BufferAttribute(idx, 1));
        out.push(new THREE.Mesh(finish(g), this.mats.walls));
      }
    }
    // ---- roofs
    {
      const pos = positions(nr);
      const [r, gg, b] = planes(nr, 3, 1, false);
      const idx = indices(nri);
      if (nri) {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        g.setAttribute('color', new THREE.BufferAttribute(colours(r, gg, b), 3));
        g.setIndex(new THREE.BufferAttribute(idx, 1));
        out.push(new THREE.Mesh(finish(g), this.mats.roofs));
      }
    }
    for (const m of out) { m.castShadow = m.receiveShadow = true; m.matrixAutoUpdate = false; }
    return out;
  }

  /** number of chunks currently shown in full detail (for the HUD / debugging) */
  get shownCount() { return this.chunks.filter((c) => c.state === 'shown').length; }

  dispose() {
    this.alive = false;
    for (const c of [...this.chunks, ...this.landmarks]) if (c.meshes) c.meshes.forEach((m) => m.geometry.dispose());
  }
}
