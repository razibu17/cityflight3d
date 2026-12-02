import * as THREE from 'three';

// =============================================================================
//  vines.js: rows of vines on the vineyards
// =============================================================================
//  From far away a vineyard is a striped slope; up close, rows of low green
//  hedges. tools/build_city.py (export_vineyards) only sends the vineyard
//  areas and, for each one, the direction of its rows (along the contour
//  lines on steep terraces like Lavaux, down the slope elsewhere). The rows
//  themselves are planted here, when the city loads:
//
//    1. lines across the area every ROW_GAP metres, in the row direction;
//       where a line is inside the area (between two crossings of its
//       outline) it becomes a row,
//    2. each row is cut into pieces of about SEG metres, so it can follow the
//       terrain: every piece is tilted to the slope between its two ends,
//    3. every piece is one instance of a small "hedge" model (instancing, see
//       trees.js), stretched to the piece's length.
//
//  The pieces are grouped in 500 m cells; cells far from the camera are hidden
//  (from there the vineyard's ground colour is enough). Sion has ~470 ha of
//  vineyards, about 330 000 pieces: each is a box without its bottom (10 triangles).
// =============================================================================

const ROW_GAP = 1.8;     // metres between two rows
const SEG = 8;           // length of one hedge piece (m)
const CELL = 500;        // size of a cell (m)
const SHOW_DIST = 3000;  // cells farther than this are hidden
const MAX_PIECES = 450000; // areas nearest the city centre are planted first (see below)

// The hedge: 0.55 m wide, leaves from 0.25 m to 1.4 m above the ground, 1 m long
// (stretched to the piece length), darker at the bottom where less light gets in.
function hedgeGeometry() {
  let g = new THREE.BoxGeometry(0.55, 1.15, 1).translate(0, 0.25 + 1.15 / 2, 0).toNonIndexed();
  // drop the bottom face (never seen): faces are +x, -x, +y, -y, +z, -z, 6 corners each
  const keep = (a) => new THREE.BufferAttribute(a.array.filter((_, k) => Math.floor(k / a.itemSize / 6) !== 3), a.itemSize);
  const ng = new THREE.BufferGeometry();
  ng.setAttribute('position', keep(g.attributes.position));
  ng.setAttribute('normal', keep(g.attributes.normal));
  g.dispose();
  g = ng;
  const p = g.attributes.position, c = new Float32Array(p.count * 3);
  const top = new THREE.Color(0x6b8a3a), bottom = new THREE.Color(0x34481f), tmp = new THREE.Color();
  for (let i = 0; i < p.count; i++) {
    tmp.copy(bottom).lerp(top, (p.getY(i) - 0.25) / 1.15);
    c.set([tmp.r, tmp.g, tmp.b], i * 3);
  }
  g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  return g;
}

export class Vines {
  /**
   * areas    = vineyards.json: [{ rings: [[x, z, x, z...], ...], dir: [dx, dz] }]
   * heightAt = terrain height as drawn (terrain.js), so the rows sit on the ground
   */
  constructor(areas, heightAt) {
    this.group = new THREE.Group();
    this.material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9 });
    this.geometry = hedgeGeometry();
    const cells = new Map(); // "cx_cz" -> list of matrices
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(0, 0, 0, 'YXZ');
    const pos = new THREE.Vector3(), scl = new THREE.Vector3();
    let total = 0;
    // nearest the city centre (0, 0) first: if the cap is reached, the far edges go without
    const dist = (a) => Math.hypot(a.rings[0][0], a.rings[0][1]);
    for (const area of [...areas].sort((a, b) => dist(a) - dist(b))) {
      const [dx, dz] = area.dir, nx = -dz, nz = dx; // row direction d, and n across the rows
      // every edge of the outline (and holes), as [a.n, a.d, b.n, b.d]
      const edges = [];
      let lo = Infinity, hi = -Infinity;
      for (const r of area.rings) {
        for (let k = 0; k < r.length; k += 2) {
          const j = (k + 2) % r.length;
          const an = r[k] * nx + r[k + 1] * nz, ad = r[k] * dx + r[k + 1] * dz;
          const bn = r[j] * nx + r[j + 1] * nz, bd = r[j] * dx + r[j + 1] * dz;
          edges.push([an, ad, bn, bd]);
          lo = Math.min(lo, an); hi = Math.max(hi, an);
        }
      }
      // 1. one line every ROW_GAP metres across the area
      for (let t = lo + ROW_GAP / 2; t < hi; t += ROW_GAP) {
        const cuts = [];
        for (const [an, ad, bn, bd] of edges) {
          if ((an - t) * (bn - t) < 0) cuts.push(ad + (bd - ad) * (t - an) / (bn - an));
        }
        cuts.sort((a, b) => a - b);
        // inside the area between cuts 0-1, 2-3, ... (0.4 m off each end)
        for (let c = 0; c + 1 < cuts.length; c += 2) {
          const u0 = cuts[c] + 0.4, u1 = cuts[c + 1] - 0.4, len = u1 - u0;
          if (len < 1) continue;
          // 2. pieces of about SEG metres
          const n = Math.ceil(len / SEG), sl = len / n;
          for (let k = 0; k < n && total < MAX_PIECES; k++) {
            const ua = u0 + k * sl, ub = ua + sl;
            const xa = t * nx + ua * dx, za = t * nz + ua * dz, xb = t * nx + ub * dx, zb = t * nz + ub * dz;
            const ya = heightAt(xa, za), yb = heightAt(xb, zb);
            // 3. one hedge: in the middle, turned along the row, tilted to the slope
            pos.set((xa + xb) / 2, (ya + yb) / 2 - 0.1, (za + zb) / 2);
            e.set(-Math.atan2(yb - ya, sl), Math.atan2(dx, dz), 0);
            m.compose(pos, q.setFromEuler(e), scl.set(1, 1, sl - 0.15));
            const key = `${Math.floor(pos.x / CELL)}_${Math.floor(pos.z / CELL)}`;
            let list = cells.get(key);
            if (!list) cells.set(key, (list = []));
            list.push(m.clone());
            total++;
          }
        }
      }
    }
    this.cells = [];
    for (const [key, list] of cells) {
      const mesh = new THREE.InstancedMesh(this.geometry, this.material, list.length);
      list.forEach((mm, i) => mesh.setMatrixAt(i, mm));
      mesh.computeBoundingSphere();
      mesh.castShadow = mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      this.group.add(mesh);
      const [cx, cz] = key.split('_').map(Number);
      this.cells.push({ mesh, x: (cx + 0.5) * CELL, z: (cz + 0.5) * CELL });
    }
    this.count = total;
  }

  /** Call every frame: hide the cells far from the camera. */
  update(camera) {
    const p = camera.position;
    for (const c of this.cells) c.mesh.visible = Math.hypot(c.x - p.x, c.z - p.z) < SHOW_DIST;
  }

  dispose() {
    for (const c of this.cells) c.mesh.dispose();
    this.geometry.dispose();
    this.material.dispose();
  }
}
