import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// =============================================================================
//  movers.js: a bit of life, with cars, pedestrians and boats
// =============================================================================
//  A city with nothing moving looks like a model. Here we add:
//    - cars driving along the streets (on the right-hand side, as in Switzerland),
//    - pedestrians walking on footways and squares,
//    - a few boats crossing the lake.
//
//  Only the movers NEAR the camera exist: a fixed "pool" of, say, 700 cars is
//  spread over the roads within 1.5 km of you. When a car reaches the end of its
//  street or gets too far from the camera, it is "respawned" on another nearby
//  street. So the cost doesn't depend on the size of the city.
//
//  Each kind of mover is ONE InstancedMesh (see trees.js): its position and
//  heading are updated on the CPU every frame with setMatrixAt().
// =============================================================================

// ---- the models (built from boxes; 1 unit = 1 metre) ---------------------------------
function box(w, h, d, x, y, z, color) {
  const g = new THREE.BoxGeometry(w, h, d).translate(x, y, z).toNonIndexed();
  const c = new THREE.Color(color), n = g.attributes.position.count, arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) arr.set([c.r, c.g, c.b], i * 3);
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  g.deleteAttribute('uv');
  return g;
}
// The car body is white in the model: the instance colour (red, blue, grey...) tints it.
// Windows and tyres are dark, so tinting barely changes them.
const carGeometry = () => mergeGeometries([
  box(1.8, 0.75, 4.3, 0, 0.55, 0, 0xffffff),            // body (z = driving direction)
  box(1.6, 0.6, 2.2, 0, 1.2, -0.2, 0x2a2f36),           // cabin with windows
  box(1.85, 0.4, 0.7, 0, 0.35, 1.3, 0x1a1a1a), box(1.85, 0.4, 0.7, 0, 0.35, -1.3, 0x1a1a1a), // wheels
]);
const personGeometry = () => mergeGeometries([
  box(0.4, 0.85, 0.28, 0, 0.45, 0, 0x3a3f4a),            // legs
  box(0.5, 0.65, 0.3, 0, 1.2, 0, 0xffffff),               // body (tinted: clothes colour)
  box(0.24, 0.26, 0.24, 0, 1.68, 0, 0xe0b090),            // head
]);
const boatGeometry = () => mergeGeometries([
  box(2.6, 0.9, 9, 0, 0.2, 0, 0xffffff),                  // hull
  box(2.0, 0.25, 7.5, 0, 0.75, -0.3, 0xb08a60),           // wooden deck
  box(1.6, 1.3, 2.6, 0, 1.45, -0.8, 0xf2f2f2),            // cabin
]);

const CAR_COLOURS = [0xf2f2f2, 0x1d1f22, 0x8a8f96, 0xb3b7bd, 0x2c4a7a, 0x8c1d1d, 0x2f5a3a, 0xd9d0b8, 0x40454d];
const CLOTHES = [0x334466, 0x7a2a2a, 0x2d5a3c, 0xc9b27a, 0x555555, 0x9c5a2a, 0xe0e0e0, 0x22303a];

// ---------------------------------------------------------------------------------
// A pool of movers that follow lines (streets or footways) near the camera.
// ---------------------------------------------------------------------------------
class LineMovers {
  /**
   * lines   = [{ pts: Float32Array [x, z, x, z...], cum: cumulative lengths }]
   * opts    = { count, radius, speed: [min, max], side (m to the right), colours, geometry }
   */
  constructor(lines, opts, heightAt, material) {
    this.lines = lines; this.o = opts; this.heightAt = heightAt;
    this.mesh = new THREE.InstancedMesh(opts.geometry, material, opts.count);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage); // changes every frame
    this.mesh.frustumCulled = false; // the movers are always around the camera
    this.mesh.castShadow = true;
    // Spatial grid of line indices (cells of 250 m): to find streets near a point fast.
    this.grid = new Map();
    lines.forEach((l, i) => {
      for (let k = 0; k < l.pts.length; k += 2) {
        const key = `${Math.floor(l.pts[k] / 250)}_${Math.floor(l.pts[k + 1] / 250)}`;
        let g = this.grid.get(key);
        if (!g) this.grid.set(key, (g = new Set()));
        g.add(i);
      }
    });
    for (const [k, v] of this.grid) this.grid.set(k, [...v]);
    const col = new THREE.Color();
    this.agents = [];
    for (let i = 0; i < opts.count; i++) {
      this.mesh.setColorAt(i, col.set(opts.colours[i % opts.colours.length]));
      this.agents.push({ line: -1, s: 0, dir: 1, v: 0, seg: 0 });
    }
    this._m = new THREE.Matrix4(); this._q = new THREE.Quaternion(); this._p = new THREE.Vector3();
    this._one = new THREE.Vector3(1, 1, 1); this._up = new THREE.Vector3(0, 1, 0);
    this._hidden = new THREE.Matrix4().makeScale(0, 0, 0); // an "invisible" instance: scaled to nothing
  }

  // put an agent on a random line near (cx, cz); returns false if there is none
  spawn(a, cx, cz) {
    const R = this.o.radius;
    for (let tries = 0; tries < 6; tries++) {
      const x = cx + (Math.random() * 2 - 1) * R, z = cz + (Math.random() * 2 - 1) * R;
      const cell = this.grid.get(`${Math.floor(x / 250)}_${Math.floor(z / 250)}`);
      if (!cell) continue;
      const li = cell[Math.floor(Math.random() * cell.length)];
      const L = this.lines[li];
      a.line = li;
      a.s = Math.random() * L.cum[L.cum.length - 1];
      a.dir = Math.random() < 0.5 ? 1 : -1;
      a.v = this.o.speed[0] + Math.random() * (this.o.speed[1] - this.o.speed[0]);
      a.seg = 0;
      return true;
    }
    a.line = -1;
    return false;
  }

  update(dt, camera) {
    const cx = camera.position.x, cz = camera.position.z, R = this.o.radius;
    for (let i = 0; i < this.agents.length; i++) {
      const a = this.agents[i];
      if (a.line < 0 && !this.spawn(a, cx, cz)) { this.mesh.setMatrixAt(i, this._hidden); continue; }
      let L = this.lines[a.line];
      a.s += a.v * a.dir * dt;
      const total = L.cum[L.cum.length - 1];
      if (a.s < 0 || a.s > total) { // end of the street: start again somewhere else
        if (!this.spawn(a, cx, cz)) { this.mesh.setMatrixAt(i, this._hidden); continue; }
        L = this.lines[a.line];
      }
      // find the segment containing distance s (move the "cursor" a.seg forward/back)
      const cum = L.cum;
      while (a.seg < cum.length - 2 && cum[a.seg + 1] < a.s) a.seg++;
      while (a.seg > 0 && cum[a.seg] > a.s) a.seg--;
      const k = a.seg, t = (a.s - cum[k]) / Math.max(cum[k + 1] - cum[k], 1e-6);
      const ax = L.pts[2 * k], az = L.pts[2 * k + 1], bx = L.pts[2 * k + 2], bz = L.pts[2 * k + 3];
      let dx = (bx - ax) * a.dir, dz = (bz - az) * a.dir;
      const len = Math.hypot(dx, dz) || 1; dx /= len; dz /= len;
      // keep to the right: offset perpendicular to the driving direction
      const x = ax + (bx - ax) * t - dz * this.o.side, z = az + (bz - az) * t + dx * this.o.side;
      if (Math.abs(x - cx) > R * 1.3 || Math.abs(z - cz) > R * 1.3) { a.line = -1; this.mesh.setMatrixAt(i, this._hidden); continue; }
      this._p.set(x, this.heightAt(x, z), z);
      this._q.setFromAxisAngle(this._up, Math.atan2(dx, dz)); // models face +z
      this.mesh.setMatrixAt(i, this._m.compose(this._p, this._q, this._one));
    }
    this.mesh.instanceMatrix.needsUpdate = true; // upload the new matrices to the GPU
  }
}

// ---------------------------------------------------------------------------------
// Boats: sail in straight lines across the lake, turning when they reach the shore.
// ---------------------------------------------------------------------------------
class Boats {
  constructor(count, meta, isLake, material) {
    this.isLake = isLake; this.level = meta.lakeLevel;
    this.mesh = new THREE.InstancedMesh(boatGeometry(), material, count);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = true;
    const R = meta.rect, col = new THREE.Color();
    this.boats = [];
    for (let i = 0; i < count; i++) {
      this.mesh.setColorAt(i, col.set(i % 3 ? 0xf4f4f0 : 0x2c4a7a));
      // start at a random spot on the lake (try a few times)
      let x = 0, z = 0;
      for (let t = 0; t < 200; t++) {
        x = R.x0 + Math.random() * (R.x1 - R.x0); z = R.z0 + Math.random() * (R.z1 - R.z0);
        if (isLake(x, z)) break;
      }
      this.boats.push({ x, z, h: Math.random() * Math.PI * 2, v: 3 + Math.random() * 5 });
    }
    this._m = new THREE.Matrix4(); this._q = new THREE.Quaternion(); this._e = new THREE.Euler();
    this._p = new THREE.Vector3(); this._one = new THREE.Vector3(1, 1, 1); this.t = 0;
  }

  update(dt) {
    this.t += dt;
    this.boats.forEach((b, i) => {
      const nx = b.x + Math.sin(b.h) * b.v * dt, nz = b.z + Math.cos(b.h) * b.v * dt;
      // shore ahead (checked 30 m in front)? turn around a little at a time
      if (!this.isLake(b.x + Math.sin(b.h) * 30, b.z + Math.cos(b.h) * 30)) b.h += dt * 0.6;
      else { b.x = nx; b.z = nz; }
      // gentle rocking on the waves
      this._e.set(Math.sin(this.t * 1.3 + i) * 0.03, b.h, Math.sin(this.t * 1.1 + i * 2) * 0.04);
      this._p.set(b.x, this.level + 0.1 + Math.sin(this.t * 1.7 + i) * 0.08, b.z);
      this.mesh.setMatrixAt(i, this._m.compose(this._p, this._q.setFromEuler(this._e), this._one));
    });
    this.mesh.instanceMatrix.needsUpdate = true;
  }
}

// ---------------------------------------------------------------------------------
// Everything together, created by main.js for each city.
// ---------------------------------------------------------------------------------
const CAR_ROADS = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential',
  'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link']);
const WALK_ROADS = new Set(['pedestrian', 'footway', 'living_street', 'path', 'steps']);

export class CityLife {
  constructor(roadsBuf, meta, heightAt, isLake) {
    this.group = new THREE.Group();
    this.material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.1 });
    // read roads.bin into two lists of lines: streets for cars, footways for people
    const head = new Uint32Array(roadsBuf, 0, 2);
    const nLines = head[0], nPts = head[1];
    const table = new Uint32Array(roadsBuf, 8, nLines * 4);
    const pts = new Float32Array(roadsBuf, 8 + nLines * 16, nPts * 2);
    const classes = meta.roadClasses || [];
    const carLines = [], walkLines = [];
    for (let l = 0; l < nLines; l++) {
      const name = classes[table[4 * l + 2]], start = table[4 * l], count = table[4 * l + 1];
      const list = CAR_ROADS.has(name) ? carLines : WALK_ROADS.has(name) ? walkLines : null;
      if (!list || count < 2) continue;
      const p = pts.slice(2 * start, 2 * (start + count));
      const cum = new Float32Array(count); // cumulative length at each point
      for (let k = 1; k < count; k++) cum[k] = cum[k - 1] + Math.hypot(p[2 * k] - p[2 * k - 2], p[2 * k + 1] - p[2 * k - 1]);
      if (cum[count - 1] > 15) list.push({ pts: p, cum });
    }
    this.cars = carLines.length ? new LineMovers(carLines, {
      count: 700, radius: 1500, speed: [7, 14], side: 1.6, colours: CAR_COLOURS, geometry: carGeometry(),
    }, heightAt, this.material) : null;
    this.people = walkLines.length ? new LineMovers(walkLines, {
      count: 450, radius: 350, speed: [1.0, 1.6], side: 0.6, colours: CLOTHES, geometry: personGeometry(),
    }, heightAt, this.material) : null;
    this.boats = meta.lakeLevel !== null ? new Boats(24, meta, isLake, this.material) : null;
    for (const m of [this.cars, this.people, this.boats]) if (m) this.group.add(m.mesh);
  }

  update(dt, camera) {
    if (this.cars) this.cars.update(dt, camera);
    if (this.people) this.people.update(dt, camera);
    if (this.boats) this.boats.update(dt);
  }

  dispose() {
    for (const m of [this.cars, this.people, this.boats]) if (m) { m.mesh.geometry.dispose(); m.mesh.dispose(); }
    this.material.dispose();
  }
}
