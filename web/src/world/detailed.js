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
// =============================================================================

const LOAD_DIST = 1300, UNLOAD_DIST = 1700; // metres from the camera to the chunk centre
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
    this.group = new THREE.Group();
    this.loading = 0;
    // one entry per chunk: its centre, and its state ('idle', 'loading', 'shown')
    this.chunks = (meta.detailChunks || []).map(([cx, cz, tris]) => ({
      key: `${cx}_${cz}`, tris, state: 'idle', meshes: null,
      // chunk (cx, cz) covers x from rect.x0 + cx*size, z from rect.z0 + cz*size (see build_city.py)
      center: new THREE.Vector3(meta.rect.x0 + (cx + 0.5) * chunkSize, 0, meta.rect.z0 + (cz + 0.5) * chunkSize),
    }));
    this.alive = true;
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
      const r = await fetch(`${this.base}b3d/${c.key}.bin.gz`);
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
   * Binary layout (see write_detail_chunks in tools/sb3d.py):
   *   uint32 nWallVerts, uint32 nRoofVerts
   *   walls: per vertex 3 float32 position, 2 float32 uv, 4 bytes (r, g, b, facade style)
   *   roofs: per vertex 3 float32 position, 4 bytes (r, g, b, unused)
   * Every 3 vertices form a triangle.
   */
  buildMeshes(buf) {
    const [nw, nr] = new Uint32Array(buf, 0, 2);
    const dv = new DataView(buf);
    const out = [];
    // ---- walls: 24 bytes per vertex
    if (nw) {
      const pos = new Float32Array(nw * 3), uv = new Float32Array(nw * 2), col = new Float32Array(nw * 3), sty = new Float32Array(nw);
      let o = 8;
      for (let i = 0; i < nw; i++, o += 24) {
        pos[3 * i] = dv.getFloat32(o, true); pos[3 * i + 1] = dv.getFloat32(o + 4, true); pos[3 * i + 2] = dv.getFloat32(o + 8, true);
        uv[2 * i] = dv.getFloat32(o + 12, true); uv[2 * i + 1] = dv.getFloat32(o + 16, true);
        // colours are stored as sRGB bytes; lighting needs linear values (see data.js)
        col[3 * i] = byteLinear(dv.getUint8(o + 20)); col[3 * i + 1] = byteLinear(dv.getUint8(o + 21)); col[3 * i + 2] = byteLinear(dv.getUint8(o + 22));
        sty[i] = dv.getUint8(o + 23);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      g.setAttribute('color', new THREE.BufferAttribute(col, 3));
      g.setAttribute('fstyle', new THREE.BufferAttribute(sty, 1)); // facade style, read by the wall shader
      g.computeVertexNormals(); // non-indexed: one flat normal per triangle
      g.computeBoundingSphere();
      out.push(new THREE.Mesh(g, this.mats.walls));
    }
    // ---- roofs: 16 bytes per vertex
    if (nr) {
      const pos = new Float32Array(nr * 3), col = new Float32Array(nr * 3);
      let o = 8 + nw * 24;
      for (let i = 0; i < nr; i++, o += 16) {
        pos[3 * i] = dv.getFloat32(o, true); pos[3 * i + 1] = dv.getFloat32(o + 4, true); pos[3 * i + 2] = dv.getFloat32(o + 8, true);
        col[3 * i] = byteLinear(dv.getUint8(o + 12)); col[3 * i + 1] = byteLinear(dv.getUint8(o + 13)); col[3 * i + 2] = byteLinear(dv.getUint8(o + 14));
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('color', new THREE.BufferAttribute(col, 3));
      g.computeVertexNormals();
      g.computeBoundingSphere();
      out.push(new THREE.Mesh(g, this.mats.roofs));
    }
    for (const m of out) { m.castShadow = m.receiveShadow = true; m.matrixAutoUpdate = false; }
    return out;
  }

  /** number of chunks currently shown in full detail (for the HUD / debugging) */
  get shownCount() { return this.chunks.filter((c) => c.state === 'shown').length; }

  dispose() {
    this.alive = false;
    for (const c of this.chunks) if (c.meshes) c.meshes.forEach((m) => m.geometry.dispose());
  }
}
