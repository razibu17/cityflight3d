import * as THREE from 'three';

// =============================================================================
//  lamps.js: street lamps and their pools of light at night
// =============================================================================
//  OSM rarely maps individual street lamps, so we place them ourselves: every
//  ~32 m along streets (from roads.bin, the same road lines as roads.js), on
//  alternating sides, at the kerb.
//
//  Each lamp is drawn with two InstancedMeshes (one model repeated thousands of
//  times, see trees.js):
//    - the pole with its lamp head (the head glows at night),
//    - a "pool of light": a flat disc on the ground with a soft round gradient,
//      drawn with ADDITIVE blending (its colour is added to what's already
//      there, like real light) and only visible at night.
//  Like the trees, lamps are grouped in 500 m chunks; far chunks are hidden.
// =============================================================================

// which road classes get lamps, and how far apart (metres)
const SPACING = { primary: 30, secondary: 30, tertiary: 32, residential: 34, unclassified: 40, living_street: 26, pedestrian: 22 };
const POLE_H = 6.5;   // lamp height (m)
const POOL_R = 11;    // radius of the pool of light on the ground (m)
const CHUNK = 500;
const POLE_DIST = 1500, POOL_DIST = 5000; // visibility distances (m)

// The pool of light: a gradient disc texture, bright in the middle, fading to 0.
function poolTexture() {
  const S = 128, c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d');
  const gr = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  gr.addColorStop(0, 'rgba(255,255,255,1)');
  gr.addColorStop(0.35, 'rgba(255,255,255,0.45)');
  gr.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gr; g.fillRect(0, 0, S, S);
  return new THREE.CanvasTexture(c);
}

export class StreetLamps {
  /**
   * roadsBuf = contents of roads.bin, meta = meta.json,
   * heightAt(x, z) = ground height function (from main.js).
   */
  constructor(roadsBuf, meta, heightAt) {
    this.group = new THREE.Group();
    this.chunks = [];
    // pole: a thin cylinder + a small box (the lamp head) at the top, in one geometry
    const pole = new THREE.CylinderGeometry(0.07, 0.1, POLE_H, 5).translate(0, POLE_H / 2, 0);
    const head = new THREE.BoxGeometry(0.5, 0.22, 0.5).translate(0, POLE_H, 0);
    this.poleMat = new THREE.MeshStandardMaterial({ color: 0x3d4146, roughness: 0.6, metalness: 0.4 });
    this.headMat = new THREE.MeshStandardMaterial({ color: 0xd8d4c8, emissive: 0xffc77a, emissiveIntensity: 0 });
    this.poolMat = new THREE.MeshBasicMaterial({
      map: poolTexture(), color: 0xffb860, transparent: true, opacity: 0,
      blending: THREE.AdditiveBlending, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, // drawn slightly "in front of" the ground: no flicker
    });
    const pool = new THREE.PlaneGeometry(POOL_R * 2, POOL_R * 2).rotateX(-Math.PI / 2);

    // ---- 1. collect lamp positions, per chunk ----
    const head32 = new Uint32Array(roadsBuf, 0, 2);
    const nLines = head32[0], nPts = head32[1];
    const table = new Uint32Array(roadsBuf, 8, nLines * 4);
    const pts = new Float32Array(roadsBuf, 8 + nLines * 16, nPts * 2);
    const classes = meta.roadClasses || [];
    const buckets = new Map();
    let side = 1;
    for (let l = 0; l < nLines; l++) {
      const spacing = SPACING[classes[table[4 * l + 2]]];
      if (!spacing) continue;
      const start = table[4 * l], count = table[4 * l + 1];
      let next = spacing / 2; // distance along the line where the next lamp goes
      let along = 0;
      for (let k = 0; k < count - 1; k++) {
        const ax = pts[2 * (start + k)], az = pts[2 * (start + k) + 1];
        const bx = pts[2 * (start + k + 1)], bz = pts[2 * (start + k + 1) + 1];
        const len = Math.hypot(bx - ax, bz - az);
        if (len < 1e-3) continue;
        while (next <= along + len) {
          const t = (next - along) / len;
          // offset 4.5 m to the side (the kerb), alternating left and right
          const nx = -(bz - az) / len, nz = (bx - ax) / len;
          const x = ax + (bx - ax) * t + nx * 4.5 * side, z = az + (bz - az) * t + nz * 4.5 * side;
          side = -side;
          const key = `${Math.floor(x / CHUNK)}_${Math.floor(z / CHUNK)}`;
          let b = buckets.get(key);
          if (!b) buckets.set(key, (b = []));
          b.push(x, heightAt(x, z), z);
          next += spacing;
        }
        along += len;
      }
    }

    // ---- 2. one set of InstancedMeshes per chunk ----
    const m4 = new THREE.Matrix4();
    let total = 0;
    for (const [key, arr] of buckets) {
      const n = arr.length / 3;
      total += n;
      const poles = new THREE.InstancedMesh(pole, this.poleMat, n);
      const heads = new THREE.InstancedMesh(head, this.headMat, n);
      const pools = new THREE.InstancedMesh(pool, this.poolMat, n);
      for (let i = 0; i < n; i++) {
        m4.makeTranslation(arr[3 * i], arr[3 * i + 1], arr[3 * i + 2]);
        poles.setMatrixAt(i, m4); heads.setMatrixAt(i, m4);
        m4.makeTranslation(arr[3 * i], arr[3 * i + 1] + 0.3, arr[3 * i + 2]);
        pools.setMatrixAt(i, m4);
      }
      for (const m of [poles, heads, pools]) { m.computeBoundingSphere(); m.matrixAutoUpdate = false; }
      poles.castShadow = true;
      pools.renderOrder = 5; // after the opaque ground
      pools.userData.noAO = true;
      const [cx, cz] = key.split('_').map(Number);
      this.chunks.push({ poles, heads, pools, center: new THREE.Vector3((cx + 0.5) * CHUNK, arr[1], (cz + 0.5) * CHUNK) });
      this.group.add(poles, heads, pools);
    }
    this.count = total;
  }

  /** night: 0 (day) .. 1 (full night), from the time of day. */
  setNight(night) {
    const on = THREE.MathUtils.smoothstep(night, 0.25, 0.7); // lamps switch on at dusk
    this.headMat.emissiveIntensity = on * 3.0;
    this.poolMat.opacity = on * 0.38;
    this.on = on;
  }

  /** Call every frame: hide far chunks (pools of light are visible further than poles). */
  update(camera) {
    for (const c of this.chunks) {
      const d = c.center.distanceTo(camera.position);
      c.poles.visible = c.heads.visible = d < POLE_DIST;
      c.pools.visible = this.on > 0 && d < POOL_DIST;
    }
  }

  dispose() {
    const geos = new Set();
    for (const c of this.chunks) for (const m of [c.poles, c.heads, c.pools]) { geos.add(m.geometry); m.dispose(); }
    for (const g of geos) g.dispose();
    this.poleMat.dispose(); this.headMat.dispose(); this.poolMat.map.dispose(); this.poolMat.dispose();
  }
}
