import * as THREE from 'three';
import { ROAD_STYLE, RAIL_STYLE } from './roads.js';

// =============================================================================
//  lamps.js: street lamps and their pools of light at night
// =============================================================================
//  OSM rarely maps individual street lamps, so we place them ourselves: every
//  ~32 m along streets (from roads.bin, the same road lines as roads.js), on
//  alternating sides, at the kerb. A spot that lies on another road (junctions,
//  slip roads, parallel lanes) or on a railway is not used: see RoadMap below.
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
const KERB_GAP = 0.7;  // distance from the edge of the street to the pole (m)
const CLEARANCE = 0.4; // a pole must be at least this far from the edge of ANY road (m)
// Ways for walkers may pass close to a lamp: many are the pavements themselves.
const WALKWAYS = new Set(['footway', 'path', 'steps', 'bridleway']);

// Half the drawn width of a road or railway class (metres), 0 = doesn't matter for lamps.
function halfWidth(name) {
  if (WALKWAYS.has(name)) return 0;
  if (ROAD_STYLE[name]) return ROAD_STYLE[name].w / 2;
  const rail = RAIL_STYLE[name];
  // trams have no gravel bed: keep the width of a tram (2.4 m) free
  return rail ? Math.max(rail.ballast, 2.4) / 2 : 0;
}

// -----------------------------------------------------------------------------------
// Answers the question "is this point on a road?" quickly.
// Comparing every lamp with every road segment would take billions of steps.
// So we first sort the segments into a grid of 25 m squares; for one point we
// then only look at the few segments listed in its own square.
// -----------------------------------------------------------------------------------
const CELL = 25;
class RoadMap {
  constructor() { this.cells = new Map(); this.seg = []; }

  // number identifying the grid square (i, j): faster than a text key
  key(i, j) { return (i + 5000) * 10000 + (j + 5000); }

  // add the segment a -> b of a road; `keep` = distance to keep free around its centre line
  add(ax, az, bx, bz, keep) {
    const id = this.seg.length;
    this.seg.push(ax, az, bx, bz, keep);
    // list it in every square that its bounding box (grown by `keep`) touches
    const i1 = Math.floor((Math.max(ax, bx) + keep) / CELL), j1 = Math.floor((Math.max(az, bz) + keep) / CELL);
    for (let i = Math.floor((Math.min(ax, bx) - keep) / CELL); i <= i1; i++) {
      for (let j = Math.floor((Math.min(az, bz) - keep) / CELL); j <= j1; j++) {
        const k = this.key(i, j), c = this.cells.get(k);
        if (c) c.push(id); else this.cells.set(k, [id]);
      }
    }
  }

  // true if (x, z) is not too close to any road
  isFree(x, z) {
    const list = this.cells.get(this.key(Math.floor(x / CELL), Math.floor(z / CELL)));
    if (!list) return true;
    const s = this.seg;
    for (const o of list) {
      const ax = s[o], az = s[o + 1], dx = s[o + 2] - ax, dz = s[o + 3] - az;
      // t = the place on the segment nearest to the point (0 = its start, 1 = its end)
      const t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz)));
      if (Math.hypot(x - ax - dx * t, z - az - dz * t) < s[o + 4]) return false;
    }
    return true;
  }
}

// If a spot is taken, try these shifts along the street (metres) before giving up.
const SHIFTS = [0, 4, -4, 8, -8];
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
    // the road map first: ALL roads and railways, also those without lamps
    const roads = new RoadMap();
    for (let l = 0; l < nLines; l++) {
      const half = halfWidth(classes[table[4 * l + 2]]);
      if (!half) continue;
      const start = table[4 * l], count = table[4 * l + 1];
      for (let k = start; k < start + count - 1; k++) {
        const ax = pts[2 * k], az = pts[2 * k + 1], bx = pts[2 * k + 2], bz = pts[2 * k + 3];
        if (Math.hypot(bx - ax, bz - az) > 1e-3) roads.add(ax, az, bx, bz, half + CLEARANCE);
      }
    }
    let side = 1;
    for (let l = 0; l < nLines; l++) {
      const spacing = SPACING[classes[table[4 * l + 2]]];
      if (!spacing) continue;
      const start = table[4 * l], count = table[4 * l + 1];
      // from the centre line to the pole: half the street's width, plus a bit for the kerb
      const offset = halfWidth(classes[table[4 * l + 2]]) + KERB_GAP;
      let next = spacing / 2; // distance along the line where the next lamp goes
      let along = 0;
      for (let k = 0; k < count - 1; k++) {
        const ax = pts[2 * (start + k)], az = pts[2 * (start + k) + 1];
        const bx = pts[2 * (start + k + 1)], bz = pts[2 * (start + k + 1) + 1];
        const len = Math.hypot(bx - ax, bz - az);
        if (len < 1e-3) continue;
        while (next <= along + len) {
          const d = next - along; // distance from the start of this segment
          next += spacing;
          const ux = (bx - ax) / len, uz = (bz - az) / len; // unit vector along the street
          const nx = -uz, nz = ux;                          // ... and across it
          // Find a free spot at the kerb: this side, then the other side, then a
          // few metres further along or back (staying on this segment).
          let x, z, found = false;
          for (const shift of SHIFTS) {
            const e = d + shift;
            if (e < 0 || e > len) continue;
            for (const sd of [side, -side]) {
              x = ax + ux * e + nx * offset * sd; z = az + uz * e + nz * offset * sd;
              if (roads.isFree(x, z)) { found = true; break; }
            }
            if (found) break;
          }
          side = -side; // alternate left and right
          if (!found) continue; // no room here (middle of a junction...): no lamp
          const key = `${Math.floor(x / CHUNK)}_${Math.floor(z / CHUNK)}`;
          let b = buckets.get(key);
          if (!b) buckets.set(key, (b = []));
          b.push(x, heightAt(x, z), z);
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
