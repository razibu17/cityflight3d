import * as THREE from 'three';

// "Earth" navigation, in the style of Google Earth. The mouse cursor stays
// visible and you move the MAP rather than the camera:
//   left drag                        grab the ground and drag it (the point
//                                    under the cursor stays under the cursor)
//   right drag / Shift+left / middle turn (left-right) and tilt (up-down)
//                                    around the point in the screen centre
//   wheel                            zoom towards the point under the cursor
//   double click                     zoom in on that point
//   arrows                           move;  Shift+arrows: turn and tilt
//   + / - , PageUp / PageDown        zoom in / out
//   U                                look straight down, north up
//
// On a touch screen (phones, tablets):
//   1 finger drag                    grab the ground and drag it
//   2 fingers pinch / spread         zoom (the point between the fingers stays put)
//   2 fingers twist                  turn
//   2 fingers dragged up or down     tilt
//   double tap                       zoom in on that point
//
// The camera's direction is stored like in flight.js as two angles: yaw (turn)
// and pitch (look up/down). Here pitch is always negative: we look down at the map.

const MIN_PITCH = -Math.PI / 2 + 0.001; // straight down (a hair less, to keep the maths stable)
const MAX_PITCH = -0.08;                // nearly horizontal (about 5 degrees down)

// difference between two angles, between -pi and pi
function angleDiff(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

export class EarthControls {
  constructor(camera, dom, heightAt) {
    this.camera = camera;
    this.dom = dom;
    this.heightAt = heightAt;
    this.enabled = false;
    this.keys = new Set();
    this.yaw = 0; this.pitch = -0.6;
    this.drag = null;          // the mouse drag in progress: {kind: 'pan' | 'rotate', ...}
    this.zoom = null;          // a smooth zoom in progress: {anchor point, remaining factor}
    this.panVel = new THREE.Vector3(); // keeps the map gliding a little after a drag ("inertia")
    this.anim = null;          // smooth turn back to "north up, straight down" (U key)
    this._ray = new THREE.Raycaster();
    // touch: the fingers on the screen (pointerId -> {x, y}), the two-finger
    // gesture in progress, and the last tap (to recognise a double tap)
    this.touches = new Map();
    this.gest = null;
    this.tap = null; this.lastTap = null; this.lastTouchEnd = 0;

    // ---- mouse
    this._down = (e) => {
      if (!this.enabled) return;
      if (e.pointerType === 'touch') { this.touchDown(e); return; }
      this.zoom = null; this.anim = null;
      this.panVel.set(0, 0, 0);
      const rotate = e.button === 2 || e.button === 1 || (e.button === 0 && e.shiftKey);
      if (rotate) {
        // turn around the ground point in the middle of the screen
        const pivot = this.groundUnder(0, 0) || this.camera.position.clone().setY(this.heightAt(this.camera.position.x, this.camera.position.z));
        this.drag = { kind: 'rotate', x: e.clientX, y: e.clientY, pivot };
      } else if (e.button === 0) {
        const hit = this.groundUnder(...this.ndc(e));
        if (hit) this.drag = { kind: 'pan', grab: hit, last: performance.now() };
      }
      if (this.drag) { this.dom.setPointerCapture(e.pointerId); e.preventDefault(); }
    };
    this._move = (e) => {
      if (!this.enabled) return;
      if (e.pointerType === 'touch') { this.touchMove(e); return; }
      if (!this.drag) return;
      const d = this.drag;
      if (d.kind === 'pan') {
        this.panTo(d, e);
      } else {
        // 0.005 radians per pixel: a drag across the screen turns about 180 degrees
        const dx = e.clientX - d.x, dy = e.clientY - d.y;
        d.x = e.clientX; d.y = e.clientY;
        this.orbitAround(d.pivot, -dx * 0.005, -dy * 0.004);
      }
    };
    this._up = (e) => {
      if (e.pointerType === 'touch') { this.touchUp(e); return; }
      if (!this.drag) return;
      // no glide if the mouse stood still before being released
      if (this.drag.kind !== 'pan' || performance.now() - this.drag.last > 80) this.panVel.set(0, 0, 0);
      this.drag = null;
      if (this.dom.hasPointerCapture(e.pointerId)) this.dom.releasePointerCapture(e.pointerId);
    };
    // wheel: each notch zooms by 20% towards the point under the cursor
    this._wheel = (e) => {
      if (!this.enabled) return;
      e.preventDefault();
      const notches = THREE.MathUtils.clamp(e.deltaY / 100, -3, 3);
      this.zoomTowards(this.groundUnder(...this.ndc(e)), Math.pow(1.2, notches));
    };
    this._dbl = (e) => {
      // a double tap is handled in touchUp (some browsers also send dblclick for it)
      if (!this.enabled || performance.now() - this.lastTouchEnd < 600) return;
      this.zoomTowards(this.groundUnder(...this.ndc(e)), 0.4);
    };
    // the right mouse button rotates: don't open the browser's context menu
    this._ctx = (e) => { if (this.enabled) e.preventDefault(); };
    // ---- keyboard
    this._kd = (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
      this.keys.add(e.code);
      if (!this.enabled) return;
      if (e.code.startsWith('Arrow') || e.code === 'PageUp' || e.code === 'PageDown') e.preventDefault();
      if (e.code === 'KeyU') this.topDown();
    };
    this._ku = (e) => this.keys.delete(e.code);

    dom.addEventListener('pointerdown', this._down);
    dom.addEventListener('pointermove', this._move);
    dom.addEventListener('pointerup', this._up);
    dom.addEventListener('pointercancel', this._up);
    dom.addEventListener('wheel', this._wheel, { passive: false });
    dom.addEventListener('dblclick', this._dbl);
    dom.addEventListener('contextmenu', this._ctx);
    window.addEventListener('keydown', this._kd);
    window.addEventListener('keyup', this._ku);
    window.addEventListener('blur', () => this.keys.clear());
  }

  // Start using these controls: take over the camera's current direction.
  activate() {
    const e = new THREE.Euler().setFromQuaternion(this.camera.quaternion, 'YXZ');
    this.yaw = e.y;
    this.pitch = THREE.MathUtils.clamp(e.x, MIN_PITCH, MAX_PITCH);
    this.apply();
    this.enabled = true;
    this.dom.style.cursor = 'grab';
  }
  deactivate() {
    this.enabled = false;
    this.drag = null; this.zoom = null; this.anim = null;
    this.panVel.set(0, 0, 0);
    this.dom.style.cursor = '';
  }

  // ---- dragging the map: move the camera so that the grabbed ground point
  // `d.grab` is under the screen position `p` (an event or {clientX, clientY}).
  // Where does the ray through p cross the horizontal plane at the height of
  // the grabbed point? Moving the camera by (grabbed - that) puts it back under p.
  panTo(d, p) {
    const ray = this.rayAt(...this.ndc(p));
    if (ray.direction.y >= -1e-3) return; // above the horizon: nothing to grab
    const t = (d.grab.y - ray.origin.y) / ray.direction.y;
    const hit = ray.origin.clone().addScaledVector(ray.direction, t);
    const shift = d.grab.clone().sub(hit).setY(0);
    // limit one step (far away near the horizon, a pixel is hundreds of metres)
    const maxStep = Math.max(50, this.heightAboveGround() * 3);
    if (shift.length() > maxStep) shift.setLength(maxStep);
    this.camera.position.add(shift);
    // remember the speed for the glide after releasing the button
    const now = performance.now(), dt = Math.max((now - d.last) / 1000, 1 / 240);
    this.panVel.copy(shift).divideScalar(dt);
    d.last = now;
  }

  // ---- touch
  touchDown(e) {
    if (this.touches.size >= 2) return; // a third finger is ignored
    this.zoom = null; this.anim = null;
    this.panVel.set(0, 0, 0);
    this.touches.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });
    this.dom.setPointerCapture(e.pointerId);
    e.preventDefault();
    if (this.touches.size === 1) {
      this.startPan(e);
      this.tap = { x: e.clientX, y: e.clientY, t: performance.now() };
    } else {
      // second finger: from now on a two-finger gesture, not a drag or a tap
      this.drag = null; this.tap = null;
      const g = this.twoFingers();
      g.anchor = this.groundUnder(...this.ndc(g.mid));
      g.mode = null; // decided after the first few pixels: 'tilt' or 'pinch'
      g.start = { ...g, mid: { ...g.mid } }; // the fingers at the start (g itself follows them)
      this.gest = g;
    }
  }
  touchMove(e) {
    const f = this.touches.get(e.pointerId);
    if (!f) return;
    f.clientX = e.clientX; f.clientY = e.clientY;
    if (this.tap && Math.hypot(e.clientX - this.tap.x, e.clientY - this.tap.y) > 10) this.tap = null;
    if (this.touches.size === 1) { if (this.drag) this.panTo(this.drag, e); return; }
    const g = this.gest;
    if (!g || !g.anchor) return;
    const now = this.twoFingers();
    if (!g.mode) {
      // Which gesture? Wait until the fingers have moved 10 px. Both fingers
      // going up or down together, without spreading or turning = tilt.
      const s = g.start;
      const dMidX = now.mid.clientX - s.mid.clientX, dMidY = now.mid.clientY - s.mid.clientY;
      const dDist = Math.abs(now.dist - s.dist), dTurn = Math.abs(angleDiff(now.ang, s.ang)) * now.dist / 2;
      if (Math.max(Math.abs(dMidX), Math.abs(dMidY), dDist, dTurn) < 10) return;
      const together = Math.sign(now.ay - s.ay) === Math.sign(now.by - s.by);
      g.mode = together && Math.abs(dMidY) > 2 * Math.abs(dMidX) && Math.abs(dMidY) > 1.5 * Math.max(dDist, dTurn)
        ? 'tilt' : 'pinch';
    }
    if (g.mode === 'tilt') {
      // dragging up tilts towards the horizon, like the right mouse button
      this.orbitAround(g.anchor, 0, -(now.mid.clientY - g.mid.clientY) * 0.005);
    } else {
      // twist: turn around the point between the fingers
      this.orbitAround(g.anchor, angleDiff(now.ang, g.ang), 0);
      // pinch: closer (fingers spread) or farther, towards that point
      const factor = g.dist / Math.max(now.dist, 1);
      const cam = this.camera.position;
      const next = g.anchor.clone().add(cam.clone().sub(g.anchor).multiplyScalar(factor));
      if (!(factor < 1 && next.y < this.heightAt(next.x, next.z) + 8)) cam.copy(next);
      // and keep that point between the fingers when they move together
      this.panTo({ grab: g.anchor, last: performance.now() - 16 }, now.mid);
      this.panVel.set(0, 0, 0);
    }
    Object.assign(g, { mid: now.mid, dist: now.dist, ang: now.ang });
  }
  touchUp(e) {
    if (!this.touches.has(e.pointerId)) return;
    this.touches.delete(e.pointerId);
    if (this.dom.hasPointerCapture(e.pointerId)) this.dom.releasePointerCapture(e.pointerId);
    this.lastTouchEnd = performance.now();
    if (e.type === 'pointercancel') {
      this.touches.clear(); this.drag = null; this.gest = null; this.tap = null;
      this.panVel.set(0, 0, 0);
      return;
    }
    if (this.touches.size === 1) {
      // two fingers -> one: go on dragging with the remaining finger, without a jump
      this.gest = null;
      this.startPan([...this.touches.values()][0]);
      this.panVel.set(0, 0, 0);
      return;
    }
    if (this.touches.size > 0) return;
    // last finger lifted
    if (this.drag && performance.now() - this.drag.last > 80) this.panVel.set(0, 0, 0); // no glide if it stood still
    this.drag = null; this.gest = null;
    if (this.tap && performance.now() - this.tap.t < 300) {
      const t = this.tap, l = this.lastTap;
      if (l && t.t - l.t < 350 && Math.hypot(t.x - l.x, t.y - l.y) < 30) {
        this.panVel.set(0, 0, 0);
        this.zoomTowards(this.groundUnder(...this.ndc({ clientX: t.x, clientY: t.y })), 0.4);
        this.lastTap = null;
      } else this.lastTap = t;
    }
    this.tap = null;
  }
  startPan(p) {
    const hit = this.groundUnder(...this.ndc(p));
    this.drag = hit ? { kind: 'pan', grab: hit, last: performance.now() } : null;
  }
  // the two fingers: middle point, distance and angle between them
  twoFingers() {
    const [a, b] = [...this.touches.values()];
    return {
      mid: { clientX: (a.clientX + b.clientX) / 2, clientY: (a.clientY + b.clientY) / 2 },
      dist: Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY),
      ang: Math.atan2(b.clientY - a.clientY, b.clientX - a.clientX),
      ay: a.clientY, by: b.clientY,
    };
  }

  // mouse position -> "normalised device coordinates": -1..1 across the canvas, y up
  ndc(e) {
    const r = this.dom.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1];
  }
  rayAt(x, y) {
    // the camera may have moved since the last frame (two fingers send
    // several events per frame): bring its matrix up to date first
    this.camera.updateMatrixWorld();
    this._ray.setFromCamera(new THREE.Vector2(x, y), this.camera);
    return this._ray.ray;
  }
  // The ground (terrain or roof) point seen at screen position (x, y), or null
  // when looking at the sky. We walk along the ray with steps that grow with
  // the distance, then halve the last step a few times for precision.
  groundUnder(x, y) {
    const { origin, direction } = this.rayAt(x, y);
    const p = new THREE.Vector3();
    let t0 = 0, t = 1;
    while (t < 30000) {
      p.copy(origin).addScaledVector(direction, t);
      if (p.y <= this.heightAt(p.x, p.z)) {
        for (let i = 0; i < 12; i++) { // refine between the last point above and this one below
          const m = (t0 + t) / 2;
          p.copy(origin).addScaledVector(direction, m);
          if (p.y <= this.heightAt(p.x, p.z)) t = m; else t0 = m;
        }
        return origin.clone().addScaledVector(direction, t);
      }
      t0 = t;
      t += Math.max(2, t * 0.02);
    }
    return null;
  }
  heightAboveGround() {
    const p = this.camera.position;
    return Math.max(p.y - this.heightAt(p.x, p.z), 1);
  }

  // Turn the camera around `pivot`: dYaw around the vertical axis, dPitch up/down.
  orbitAround(pivot, dYaw, dPitch) {
    const off = this.camera.position.clone().sub(pivot);
    const newPitch = THREE.MathUtils.clamp(this.pitch + dPitch, MIN_PITCH, MAX_PITCH);
    // rotate the offset: first around the vertical axis...
    off.applyAxisAngle(new THREE.Vector3(0, 1, 0), dYaw);
    this.yaw += dYaw;
    // ...then around the horizontal axis pointing to the camera's right
    const right = new THREE.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
    off.applyAxisAngle(right, newPitch - this.pitch);
    this.pitch = newPitch;
    this.camera.position.copy(pivot).add(off);
    this.apply();
  }

  // Start a smooth zoom: factor < 1 = closer (0.5 = half the distance), > 1 = farther.
  zoomTowards(anchor, factor) {
    if (!anchor) { // looking at the sky: zoom along the view direction instead
      anchor = this.camera.position.clone().add(new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion).multiplyScalar(500));
    }
    this.anim = null;
    // several wheel notches in a row add up
    const prev = this.zoom && this.zoom.anchor.distanceTo(anchor) < 1 ? this.zoom.left : 1;
    this.zoom = { anchor, left: prev * factor };
  }

  // U: turn smoothly to "north up, looking straight down" around the screen centre
  topDown() {
    const pivot = this.groundUnder(0, 0);
    if (!pivot) return;
    // shortest way round to yaw 0 (north up)
    let dy = -this.yaw % (Math.PI * 2);
    if (dy > Math.PI) dy -= Math.PI * 2;
    if (dy < -Math.PI) dy += Math.PI * 2;
    this.zoom = null;
    this.anim = { pivot, yawLeft: dy, pitchLeft: MIN_PITCH - this.pitch };
  }

  apply() {
    this.camera.quaternion.setFromEuler(new THREE.Euler(this.pitch, this.yaw, 0, 'YXZ'));
  }

  // Called every frame (dt = seconds since the last frame).
  update(dt) {
    if (!this.enabled) return;
    const cam = this.camera;
    const k = 1 - Math.exp(-dt * 8); // share of the remaining motion done this frame (smooth ease-out)
    // ---- smooth zoom: do part of the remaining zoom factor each frame
    if (this.zoom) {
      const z = this.zoom;
      const step = Math.pow(z.left, k);
      const next = z.anchor.clone().add(cam.position.clone().sub(z.anchor).multiplyScalar(step));
      // don't zoom into the ground: stop 8 m above it
      if (step < 1 && next.y < this.heightAt(next.x, next.z) + 8) this.zoom = null;
      else {
        cam.position.copy(next);
        z.left /= step;
        if (Math.abs(Math.log(z.left)) < 0.002) this.zoom = null;
      }
    }
    // ---- U key animation
    if (this.anim) {
      const a = this.anim;
      const dYaw = a.yawLeft * k, dPitch = a.pitchLeft * k;
      a.yawLeft -= dYaw; a.pitchLeft -= dPitch;
      this.orbitAround(a.pivot, dYaw, dPitch);
      if (Math.abs(a.yawLeft) < 1e-3 && Math.abs(a.pitchLeft) < 1e-3) this.anim = null;
    }
    // ---- glide after a drag, slowing down
    if (!this.drag && this.panVel.lengthSq() > 0.01) {
      cam.position.addScaledVector(this.panVel, dt);
      this.panVel.multiplyScalar(Math.exp(-dt * 4));
    }
    // ---- keyboard
    const has = (...c) => c.some((x) => this.keys.has(x));
    const shift = has('ShiftLeft', 'ShiftRight');
    const ax = (has('ArrowRight') ? 1 : 0) - (has('ArrowLeft') ? 1 : 0);
    const ay = (has('ArrowUp') ? 1 : 0) - (has('ArrowDown') ? 1 : 0);
    if (shift && (ax || ay)) {
      const pivot = this.groundUnder(0, 0);
      if (pivot) this.orbitAround(pivot, -ax * 1.2 * dt, ay * 0.8 * dt);
    } else if (ax || ay) {
      // move over the map, faster when high up (like Google Earth)
      const speed = this.heightAboveGround() * 1.2;
      const fwd = new THREE.Vector3(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
      const right = new THREE.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
      cam.position.addScaledVector(fwd, ay * speed * dt).addScaledVector(right, ax * speed * dt);
    }
    const zin = has('PageUp', 'Equal', 'NumpadAdd'), zout = has('PageDown', 'Minus', 'NumpadSubtract');
    if (zin !== zout) {
      const f = Math.pow(zin ? 0.4 : 2.5, dt); // about 2.5x closer / farther per second
      const pivot = this.groundUnder(0, 0);
      if (pivot) {
        const next = pivot.clone().add(cam.position.clone().sub(pivot).multiplyScalar(f));
        if (!(zin && next.y < this.heightAt(next.x, next.z) + 8)) cam.position.copy(next);
      }
    }
    this.dom.style.cursor = this.drag ? (this.drag.kind === 'pan' ? 'grabbing' : 'move') : 'grab';
  }

  dispose() {
    const d = this.dom;
    d.removeEventListener('pointerdown', this._down);
    d.removeEventListener('pointermove', this._move);
    d.removeEventListener('pointerup', this._up);
    d.removeEventListener('pointercancel', this._up);
    d.removeEventListener('wheel', this._wheel);
    d.removeEventListener('dblclick', this._dbl);
    d.removeEventListener('contextmenu', this._ctx);
    window.removeEventListener('keydown', this._kd);
    window.removeEventListener('keyup', this._ku);
  }
}
