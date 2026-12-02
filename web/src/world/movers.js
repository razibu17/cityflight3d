import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// =============================================================================
//  movers.js: a bit of life, with cars, pedestrians and boats
// =============================================================================
//  A city with nothing moving looks like a model. Here we add:
//    - cars driving along the streets (on the right-hand side, as in Switzerland),
//    - trams and buses following their real lines (transit.bin, from the OSM
//      "route" relations: see export_transit in tools/build_city.py),
//    - pedestrians walking on footways and squares,
//    - a few boats crossing the lake.
//
//  Trams and articulated buses are long: a rigid 30 m box would cut through
//  every curve. So a vehicle is made of SECTIONS, each one placed between two
//  points of the line, one behind the other: around a corner the sections
//  bend like a real tram.
//
//  Only the movers NEAR the camera exist: a fixed "pool" of, say, 70 cars is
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
// A tram section (7.5 m) and a bus section (6 m), facing +z. The body is white in
// the model: the instance colour (the city's tram / bus colour) tints it.
const tramGeometry = () => mergeGeometries([
  box(2.4, 2.5, 7.3, 0, 1.75, 0, 0xffffff),            // body
  box(2.42, 0.9, 6.6, 0, 2.15, 0, 0x2a2f36),           // window band
  box(1.4, 0.3, 3.0, 0, 3.15, 0, 0x8a8f96),            // roof equipment
  box(2.2, 0.5, 6.8, 0, 0.35, 0, 0x2b2b2b),            // underbody
]);
const busGeometry = () => mergeGeometries([
  box(2.5, 2.4, 5.9, 0, 1.6, 0, 0xffffff),             // body
  box(2.52, 0.95, 5.2, 0, 2.05, 0, 0x2a2f36),          // windows
  box(2.55, 0.5, 0.9, 0, 0.4, 1.8, 0x1a1a1a), box(2.55, 0.5, 0.9, 0, 0.4, -1.8, 0x1a1a1a), // wheels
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
   * opts    = { count, radius, speed: [min, max], side (m to the right), colours, geometry,
   *             sections: [number, length in m] (default [1, 4.3]: one car),
   *             oneWay: true = always in the direction of the line (tram and bus routes) }
   */
  constructor(lines, opts, heightAt, material) {
    this.lines = lines; this.o = opts; this.heightAt = heightAt;
    [this.nSec, this.secLen] = opts.sections || [1, 4.3];
    this.mesh = new THREE.InstancedMesh(opts.geometry, material, opts.count * this.nSec);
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
      col.set(opts.colours[i % opts.colours.length]);
      for (let k = 0; k < this.nSec; k++) this.mesh.setColorAt(i * this.nSec + k, col); // same colour for all sections
      this.agents.push({ line: -1, s: 0, dir: 1, v: 0 });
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
      a.dir = this.o.oneWay || Math.random() < 0.5 ? 1 : -1;
      a.v = this.o.speed[0] + Math.random() * (this.o.speed[1] - this.o.speed[0]);
      return true;
    }
    a.line = -1;
    return false;
  }

  // The point at distance s along line L (binary search in the cumulative lengths).
  pointAt(L, s, out) {
    const cum = L.cum;
    let lo = 0, hi = cum.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= s) lo = mid; else hi = mid; }
    const t = Math.min(Math.max((s - cum[lo]) / Math.max(cum[hi] - cum[lo], 1e-6), 0), 1);
    out[0] = L.pts[2 * lo] + (L.pts[2 * hi] - L.pts[2 * lo]) * t;
    out[1] = L.pts[2 * lo + 1] + (L.pts[2 * hi + 1] - L.pts[2 * lo + 1]) * t;
    // on a bridge (both points have a deck height): the height along the deck
    out[2] = L.ys && !Number.isNaN(L.ys[lo]) && !Number.isNaN(L.ys[hi]) ? L.ys[lo] + (L.ys[hi] - L.ys[lo]) * t : NaN;
    return out;
  }

  hide(i) { for (let k = 0; k < this.nSec; k++) this.mesh.setMatrixAt(i * this.nSec + k, this._hidden); }

  update(dt, camera) {
    const cx = camera.position.x, cz = camera.position.z, R = this.o.radius;
    const f = [0, 0, 0], b = [0, 0, 0], len = this.secLen;
    for (let i = 0; i < this.agents.length; i++) {
      const a = this.agents[i];
      if (a.line < 0 && !this.spawn(a, cx, cz)) { this.hide(i); continue; }
      let L = this.lines[a.line];
      a.s += a.v * a.dir * dt;
      const total = L.cum[L.cum.length - 1];
      if (a.s < 0 || a.s > total) { // end of the line: start again somewhere else
        if (!this.spawn(a, cx, cz)) { this.hide(i); continue; }
        L = this.lines[a.line];
      }
      // Each section lies between its front point and its back point on the line:
      // section k starts k section lengths behind the front of the vehicle.
      let far = false;
      for (let k = 0; k < this.nSec; k++) {
        const sf = a.s - a.dir * (k - 0.5) * len, sb = sf - a.dir * len;
        const idx = i * this.nSec + k;
        if (this.nSec > 1 && (sb < 0 || sb > total)) { this.mesh.setMatrixAt(idx, this._hidden); continue; } // not on the line yet
        this.pointAt(L, sf, f); this.pointAt(L, sb, b);
        let dx = f[0] - b[0], dz = f[1] - b[1];
        const dl = Math.hypot(dx, dz) || 1; dx /= dl; dz /= dl;
        // keep to the right: offset perpendicular to the driving direction
        const x = (f[0] + b[0]) / 2 - dz * this.o.side, z = (f[1] + b[1]) / 2 + dx * this.o.side;
        if (k === 0 && (Math.abs(x - cx) > R * 1.3 || Math.abs(z - cz) > R * 1.3)) { far = true; break; }
        // on the terrain, or on the bridge deck where the line has its height
        // (a section with one end on the bridge and one on the bank: the average of both)
        const yf = Number.isNaN(f[2]) ? this.heightAt(f[0], f[1]) : f[2];
        const yb = Number.isNaN(b[2]) ? this.heightAt(b[0], b[1]) : b[2];
        const y = (yf + yb) / 2;
        this._p.set(x, y, z);
        this._q.setFromAxisAngle(this._up, Math.atan2(dx, dz)); // models face +z
        this.mesh.setMatrixAt(idx, this._m.compose(this._p, this._q, this._one));
      }
      if (far) { a.line = -1; this.hide(i); }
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

/**
 * Read a lines file (roads.bin or transit.bin, same layout, see export_roads in
 * tools/build_city.py) into lists of lines: pick(className) returns the list a
 * line of that class goes into, or null to skip it.
 * transit.bin also has one height per point after the points (the deck height
 * on bridges, NaN on the ground): kept as line.ys when the line crosses a bridge.
 */
function readLines(buf, classes, pick) {
  const head = new Uint32Array(buf, 0, 2);
  const nLines = head[0], nPts = head[1];
  const table = new Uint32Array(buf, 8, nLines * 4);
  const pts = new Float32Array(buf, 8 + nLines * 16, nPts * 2);
  const yOff = 8 + nLines * 16 + nPts * 8;
  const ys = buf.byteLength >= yOff + nPts * 4 ? new Float32Array(buf, yOff, nPts) : null;
  for (let l = 0; l < nLines; l++) {
    const start = table[4 * l], count = table[4 * l + 1];
    const list = pick(classes[table[4 * l + 2]]);
    if (!list || count < 2) continue;
    const p = pts.slice(2 * start, 2 * (start + count));
    const cum = new Float32Array(count); // cumulative length at each point
    for (let k = 1; k < count; k++) cum[k] = cum[k - 1] + Math.hypot(p[2 * k] - p[2 * k - 2], p[2 * k + 1] - p[2 * k - 1]);
    let ly = null;
    if (ys) for (let k = start; k < start + count; k++) if (!Number.isNaN(ys[k])) { ly = ys.slice(start, start + count); break; }
    if (cum[count - 1] > 15) list.push({ pts: p, cum, ys: ly });
  }
}

export class CityLife {
  /** transitBuf: transit.bin (tram and bus lines), or null for cities built without it */
  constructor(roadsBuf, meta, heightAt, isLake, transitBuf = null) {
    this.group = new THREE.Group();
    this.material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.1 });
    // read roads.bin into two lists of lines: streets for cars, footways for people
    const carLines = [], walkLines = [];
    readLines(roadsBuf, meta.roadClasses || [],
      (name) => (CAR_ROADS.has(name) ? carLines : WALK_ROADS.has(name) ? walkLines : null));
    // and transit.bin into tram lines and bus lines (trolleybuses look like buses)
    const tramLines = [], busLines = [];
    if (transitBuf) readLines(transitBuf, meta.transitClasses || [], (name) => (name === 'tram' ? tramLines : busLines));
    this.trams = tramLines.length ? new LineMovers(tramLines, {
      count: 12, radius: 2000, speed: [6, 11], side: 0, oneWay: true, sections: [4, 7.5],
      colours: [meta.tramColour ?? 0x2f6db5], geometry: tramGeometry(),
    }, heightAt, this.material) : null;
    this.buses = busLines.length ? new LineMovers(busLines, {
      count: 20, radius: 1500, speed: [6, 10], side: 1.6, oneWay: true, sections: [2, 6],
      colours: [meta.busColour ?? 0xe8eef2], geometry: busGeometry(),
    }, heightAt, this.material) : null;
    this.cars = carLines.length ? new LineMovers(carLines, {
      count: 70, radius: 1500, speed: [7, 14], side: 1.6, colours: CAR_COLOURS, geometry: carGeometry(),
    }, heightAt, this.material) : null;
    this.people = walkLines.length ? new LineMovers(walkLines, {
      count: 45, radius: 350, speed: [1.0, 1.6], side: 0.6, colours: CLOTHES, geometry: personGeometry(),
    }, heightAt, this.material) : null;
    this.boats = meta.lakeLevel !== null ? new Boats(24, meta, isLake, this.material) : null;
    for (const m of this.all()) this.group.add(m.mesh);
  }

  all() { return [this.cars, this.trams, this.buses, this.people, this.boats].filter(Boolean); }

  update(dt, camera) {
    if (this.cars) this.cars.update(dt, camera);
    if (this.trams) this.trams.update(dt, camera);
    if (this.buses) this.buses.update(dt, camera);
    if (this.people) this.people.update(dt, camera);
    if (this.boats) this.boats.update(dt);
  }

  dispose() {
    for (const m of this.all()) { m.mesh.geometry.dispose(); m.mesh.dispose(); }
    this.material.dispose();
  }
}
