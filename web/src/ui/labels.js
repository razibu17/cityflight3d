import * as THREE from 'three';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { VIEW_LIMIT } from '../device.js';

// Landmark labels: priority/distance filter, occlusion by ray-marching the surface grid
// (terrain + roofs), and screen-space decluttering.

// How far away (metres) a label may be seen, by priority (5 = most important).
const MAX_DIST = { 5: 7000, 4: 5000, 3: 3000, 2: 1800, 1: 900 };

// Each label is a normal HTML <div>. three.js' CSS2DRenderer moves these divs
// every frame so they sit on top of a 3D position. Styling is done in
// index.html (.lbl classes). Showing/hiding = adding/removing the CSS class
// "on" (with a CSS fade transition).
export class Labels {
  constructor(list, surface, onClick) {
    this.surface = surface;
    this.group = new THREE.Group();
    // small screens (phones): fewer labels, so the city isn't covered with text
    const small = innerWidth < 700 ? 0.6 : 1;
    this.small = small < 1;
    this.items = list.map((l) => {
      const el = document.createElement('div');
      el.className = 'lbl' + (l.k === 'place' ? ' place' : '');
      const span = document.createElement('span');
      span.textContent = l.n;
      el.appendChild(span);
      el.addEventListener('click', (e) => { e.stopPropagation(); onClick(l); });
      const obj = new CSS2DObject(el);
      obj.position.set(l.x, l.y, l.z);
      // anchor point = middle of the bottom edge: the label sits ABOVE its 3D point
      obj.center.set(0.5, 1);
      obj.visible = false;
      this.group.add(obj);
      // rough width in pixels at font size 17, used for overlap tests (measuring real text sizes would be slow)
      const w = l.n.length * 8.5 + 22;
      return { l, el, span, obj, w, on: false, maxD: Math.min(MAX_DIST[Math.min(l.p, 5)] * (l.k === 'place' ? 1.3 : 1) * small, VIEW_LIMIT * 0.7 || Infinity) };
    });
    this.enabled = true;
    this._t = 0;
    this._v = new THREE.Vector3();
  }

  // Is the landmark hidden behind a hill or building? "Ray-marching": walk
  // along the straight line from the camera to the label in small steps; if at
  // any step the surface (terrain + roofs) is higher than the line, the view is
  // blocked. Much cheaper than real 3D ray casting against all triangles.
  occluded(cam, p) {
    const dx = p.x - cam.x, dy = p.y - cam.y, dz = p.z - cam.z;
    const d = Math.hypot(dx, dz) + Math.abs(dy) * 0.2;
    const n = Math.min(80, Math.max(6, Math.floor(d / 12)));
    for (let k = 1; k < n; k++) {
      const t = k / n;
      if (t * d > d - 30) break; // ignore the landmark's own building
      const x = cam.x + dx * t, y = cam.y + dy * t, z = cam.z + dz * t;
      if (this.surface.inside(x, z) && this.surface.sample(x, z) > y + 1.5) return true;
    }
    return false;
  }

  // Runs every frame but only does work every 0.15 s (labels don't need to be
  // re-evaluated 60 times per second).
  update(camera, width, height, dt) {
    this._t += dt;
    if (this._t < 0.15) return;
    this._t = 0;
    const cam = camera.position, cand = [];
    for (const it of this.items) {
      const p = it.obj.position;
      const d = cam.distanceTo(p);
      let show = this.enabled && d < it.maxD;
      if (show) {
        // project() converts a 3D point to screen coordinates between -1 and +1 ('normalized device coordinates')
        this._v.copy(p).project(camera);
        show = this._v.z < 1 && Math.abs(this._v.x) < 1.05 && Math.abs(this._v.y) < 1.05;
      }
      if (show) {
        // -1..1 -> pixels; screen y grows downwards, hence the minus sign
        it.sx = (this._v.x * 0.5 + 0.5) * width;
        it.sy = (-this._v.y * 0.5 + 0.5) * height;
        it.d = d;
        cand.push(it);
      } else {
        it.obj.visible = false; it.on = false; it.el.classList.remove('on');
      }
    }
    // Most important / closest first: each priority point is worth 1.5 km of distance.
    cand.sort((a, b) => (b.l.p * 1500 - b.d) - (a.l.p * 1500 - a.d));
    const placed = [];
    let shown = 0;
    for (const it of cand) {
      // font size: 19 px close by, shrinking to 13 px far away
      const fs = THREE.MathUtils.clamp(19 - it.d / 450, 13, 19) * (it.l.k === 'place' ? 1.1 : 1) * (this.small ? 0.75 : 1);
      const w = it.w * fs / 17, h = fs + 8;
      // the label's screen rectangle [left, top, right, bottom]
      const r = [it.sx - w / 2, it.sy - h, it.sx + w / 2, it.sy];
      // 'Decluttering': show at most 16 labels (8 on a phone), and never one overlapping an already placed label.
      let ok = shown < (this.small ? 8 : 16) && !placed.some((q) => r[0] < q[2] + 4 && r[2] > q[0] - 4 && r[1] < q[3] + 2 && r[3] > q[1] - 2);
      if (ok && this.occluded(cam, it.obj.position)) ok = false;
      it.obj.visible = true;
      if (ok) {
        placed.push(r); shown++;
        it.span.style.fontSize = fs.toFixed(1) + 'px';
        if (!it.on) { it.el.classList.add('on'); it.on = true; }
      } else if (it.on) { it.el.classList.remove('on'); it.on = false; }
    }
  }

  setEnabled(v) {
    this.enabled = v;
    this._t = 1;
  }

  dispose() {
    for (const it of this.items) it.el.remove();
  }
}
