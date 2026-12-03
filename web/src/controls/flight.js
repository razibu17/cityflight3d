import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EarthControls } from './earth.js';

// Free flight: pointer-lock mouse look + WASD (physical keys, so ZQSD on AZERTY works too).
// Orbit mode (O) for framing screenshots. "Earth" mode (N): Google Earth-style
// map navigation with the mouse (see earth.js).
// The camera never goes below terrain/roofs + clearance.

// Key names are `KeyboardEvent.code` values: they name the PHYSICAL key
// position (as on a US keyboard), not the letter printed on it. That's why
// 'KeyW' is also the Z key on a French AZERTY keyboard.
const KEYS = {
  fwd: ['KeyW', 'ArrowUp'], back: ['KeyS', 'ArrowDown'], left: ['KeyA', 'ArrowLeft'], right: ['KeyD', 'ArrowRight'],
  up: ['Space', 'KeyE', 'PageUp'], down: ['KeyC', 'KeyQ', 'PageDown'], boost: ['ShiftLeft', 'ShiftRight'],
};

// Handles all camera movement. A class bundles data (this.speed, this.yaw...)
// and the functions that use it (update(), lookAt()...).
//
// Orientation is stored as two angles:
//   yaw   = turning left/right around the vertical axis (radians)
//   pitch = looking up/down (clamped so we can't flip over)
export class FlightControls {
  constructor(camera, dom, heightAt) {
    this.camera = camera;
    this.dom = dom;
    this.heightAt = heightAt;
    // codes of the keys currently held down
    this.keys = new Set();
    this.yaw = 0; this.pitch = 0;
    // base speed in metres per second (mouse wheel changes it)
    this.speed = 70;
    // current velocity; smoothed so movement starts and stops softly
    this.vel = new THREE.Vector3();
    // the camera may not leave this square (metres from the centre)
    this.bounds = 30000;
    this.mode = 'fly';
    // when not null, an automatic flight (flyTo) is running
    this.anim = null;
    // three.js' ready-made 'orbit around a point' controls, used in orbit mode
    this.orbit = new OrbitControls(camera, dom);
    this.orbit.enabled = false;
    this.orbit.enableDamping = true;
    this.orbit.maxPolarAngle = Math.PI * 0.495;
    this.orbit.minDistance = 30;
    this.orbit.maxDistance = 12000;
    // touch screens (ui/joystick.js + the handlers below):
    //   stick = the joystick's position, x right, y down, each -1..1
    //   one finger dragged on the view looks around; two fingers pinched change the height
    this.stick = { x: 0, y: 0 };
    this.touches = new Map();
    this.pinch = 0;
    // highest allowed height above the ground (limited on phones, see device.js)
    this.maxAgl = Infinity;
    this.onLockChange = () => {};
    // Google Earth-style navigation (earth.js), used in 'earth' mode
    this.earth = new EarthControls(camera, dom, heightAt);

    // Event handlers. They are stored in properties (this._kd...) so dispose()
    // can remove exactly the same functions later. Arrow functions (=>) keep
    // `this` pointing at our FlightControls object.
    this._kd = (e) => {
      // ignore keys typed into the HUD's slider/select
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
      this.keys.add(e.code);
      // stop the space bar from scrolling the page
      if (e.code === 'Space') e.preventDefault();
    };
    this._ku = (e) => this.keys.delete(e.code);
    // Mouse look only works while the pointer is "locked" (the cursor is hidden
    // and the mouse reports only movements). 0.0021 = sensitivity in radians per pixel.
    this._mm = (e) => {
      if (document.pointerLockElement !== dom || this.mode !== 'fly') return;
      this.yaw -= e.movementX * 0.0021;
      this.pitch = THREE.MathUtils.clamp(this.pitch - e.movementY * 0.0021, -1.55, 1.55);
    };
    // left click on the 3D view captures the mouse (Esc releases it: browser default)
    this._md = (e) => {
      if (this.mode === 'fly' && e.button === 0 && document.pointerLockElement !== dom) dom.requestPointerLock();
    };
    // wheel: multiply/divide the speed by 1.15 per notch, between 5 and 2000 m/s
    this._wheel = (e) => {
      if (this.mode !== 'fly') return;
      this.speed = THREE.MathUtils.clamp(this.speed * (e.deltaY > 0 ? 1 / 1.15 : 1.15), 5, 2000);
    };
    this._pl = () => this.onLockChange(document.pointerLockElement === dom);
    // ---- touch, in fly mode
    this._tdown = (e) => {
      if (e.pointerType !== 'touch' || this.mode !== 'fly' || this.touches.size >= 2) return;
      e.preventDefault(); // no emulated mouse events (no pointer lock on a phone)
      this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this.pinch = this.touches.size === 2 ? this.fingerDist() : 0;
    };
    this._tmove = (e) => {
      const f = this.touches.get(e.pointerId);
      if (!f || this.mode !== 'fly') return;
      const dx = e.clientX - f.x, dy = e.clientY - f.y;
      f.x = e.clientX; f.y = e.clientY;
      if (this.touches.size === 1) {
        // look around: drag right = look right, drag up = look up (like the mouse)
        this.yaw -= dx * 0.005;
        this.pitch = THREE.MathUtils.clamp(this.pitch - dy * 0.005, -1.55, 1.55);
      } else {
        // pinch: fingers apart = down, together = up; faster when high
        const d = this.fingerDist();
        const p = this.camera.position;
        const agl = Math.max(p.y - this.heightAt(p.x, p.z), 1);
        p.y += (this.pinch - d) * (0.3 + agl / 200);
        this.pinch = d;
      }
    };
    this._tup = (e) => {
      if (!this.touches.delete(e.pointerId)) return;
      this.pinch = this.touches.size === 2 ? this.fingerDist() : 0;
    };
    window.addEventListener('keydown', this._kd);
    window.addEventListener('keyup', this._ku);
    // if the window loses focus we would never see the key-up events: forget all keys
    window.addEventListener('blur', () => this.keys.clear());
    document.addEventListener('mousemove', this._mm);
    document.addEventListener('pointerlockchange', this._pl);
    dom.addEventListener('mousedown', this._md);
    dom.addEventListener('wheel', this._wheel, { passive: true });
    dom.addEventListener('pointerdown', this._tdown);
    dom.addEventListener('pointermove', this._tmove);
    dom.addEventListener('pointerup', this._tup);
    dom.addEventListener('pointercancel', this._tup);
  }

  fingerDist() {
    const [a, b] = [...this.touches.values()];
    return Math.hypot(b.x - a.x, b.y - a.y);
  }

  // True if any key bound to the action `name` is held, e.g. this.key('fwd').
  key(name) { return KEYS[name].some((k) => this.keys.has(k)); }

  /** set yaw/pitch so the camera looks at target */
  // atan2 converts a direction vector into angles.
  lookAt(target) {
    const d = target.clone().sub(this.camera.position);
    this.yaw = Math.atan2(-d.x, -d.z);
    this.pitch = Math.atan2(d.y, Math.hypot(d.x, d.z));
    this.applyRotation();
  }

  // Build the camera rotation from yaw then pitch ('YXZ' order: first turn, then tilt).
  applyRotation() {
    this.camera.quaternion.setFromEuler(new THREE.Euler(this.pitch, this.yaw, 0, 'YXZ'));
  }

  // The reverse: read yaw/pitch back from the camera (after orbit mode or an animation).
  syncFromCamera() {
    const e = new THREE.Euler().setFromQuaternion(this.camera.quaternion, 'YXZ');
    this.pitch = e.x; this.yaw = e.y;
  }

  // Switch between 'fly', 'orbit' and 'earth'. In orbit mode we rotate around
  // the ground point in front of the camera.
  setMode(mode, groundPointAhead) {
    if (mode === this.mode) return;
    // first switch the old mode off...
    if (this.mode === 'orbit') this.orbit.enabled = false;
    if (this.mode === 'earth') this.earth.deactivate();
    this.mode = mode;
    this.vel.set(0, 0, 0);
    // ...then the new one on. Orbit and Earth need the normal mouse cursor.
    if (mode !== 'fly' && document.pointerLockElement) document.exitPointerLock();
    if (mode === 'orbit') {
      this.orbit.target.copy(groundPointAhead);
      this.orbit.enabled = true;
      this.orbit.update();
    } else if (mode === 'earth') {
      this.earth.activate();
    } else {
      this.syncFromCamera();
    }
  }

  /** smooth flight to look at a point from a given position */
  // Prepare a smooth automatic flight. q0/q1 are "quaternions": a robust way to
  // store a 3D rotation, which can be blended smoothly ('slerp').
  flyTo(pos, target, duration = 3) {
    this.anim = {
      t: 0, duration,
      p0: this.camera.position.clone(), p1: pos.clone(),
      q0: this.camera.quaternion.clone(),
      q1: new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().lookAt(pos, target, new THREE.Vector3(0, 1, 0))),
      target: target.clone(),
    };
    this.vel.set(0, 0, 0);
  }

  // Called once per frame. dt = seconds since the previous frame (about 1/60).
  // Multiplying speeds by dt makes movement independent of the frame rate.
  update(dt) {
    const cam = this.camera;
    if (this.anim) {
      const a = this.anim;
      a.t += dt;
      // k = progress 0..1; s = 'smoothstep' of k: starts slowly, speeds up, slows down at the end
      const k = Math.min(a.t / a.duration, 1), s = k * k * (3 - 2 * k);
      // arc upward in the middle of long flights
      const lift = Math.sin(Math.PI * s) * Math.min(a.p0.distanceTo(a.p1) * 0.25, 600);
      cam.position.lerpVectors(a.p0, a.p1, s).y += lift;
      // phones: stay within the height limit during the flight too (device.js)
      if (this.maxAgl < Infinity) {
        const p = cam.position;
        p.y = Math.min(p.y, this.heightAt(p.x, p.z) + this.maxAgl);
      }
      cam.quaternion.slerpQuaternions(a.q0, a.q1, Math.min(1, s * 1.4));
      if (k >= 1) {
        this.anim = null;
        if (this.mode === 'orbit') { this.orbit.target.copy(a.target); this.orbit.update(); }
        else if (this.mode === 'earth') this.earth.activate(); // take over the new direction
        else this.syncFromCamera();
      }
      return;
    }
    if (this.mode === 'orbit') {
      this.orbit.update();
      this.clampAboveGround();
      return;
    }
    if (this.mode === 'earth') {
      this.earth.update(dt);
      this.clampAboveGround();
      return;
    }
    // Unit vectors pointing forward (where we look) and to the right, from yaw/pitch.
    const fwd = new THREE.Vector3(-Math.sin(this.yaw) * Math.cos(this.pitch), Math.sin(this.pitch), -Math.cos(this.yaw) * Math.cos(this.pitch));
    const right = new THREE.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
    const want = new THREE.Vector3();
    if (this.key('fwd')) want.add(fwd);
    if (this.key('back')) want.sub(fwd);
    if (this.key('right')) want.add(right);
    if (this.key('left')) want.sub(right);
    if (this.key('up')) want.y += 1;
    if (this.key('down')) want.y -= 1;
    // normalize: diagonal movement (W + D) should not be faster than straight movement
    if (want.lengthSq() > 0) want.normalize();
    // the joystick (touch screens): pushed halfway = half speed
    want.addScaledVector(fwd, -this.stick.y).addScaledVector(right, this.stick.x);
    // speed also scales gently with height above ground
    const agl = Math.max(cam.position.y - this.heightAt(cam.position.x, cam.position.z), 1);
    const sp = this.speed * (this.key('boost') ? 4 : 1) * THREE.MathUtils.clamp(0.6 + agl / 400, 0.6, 3);
    want.multiplyScalar(sp);
    // move the velocity a bit towards the wanted velocity: smooth acceleration ('exponential smoothing')
    this.vel.lerp(want, 1 - Math.exp(-dt * 5));
    // position += velocity * time  (basic physics!)
    cam.position.addScaledVector(this.vel, dt);
    this.applyRotation();
    this.clampAboveGround();
  }

  // Keep the camera inside the map, below 9 km, and at least 4 m above the ground or roofs.
  clampAboveGround() {
    const p = this.camera.position;
    p.x = THREE.MathUtils.clamp(p.x, -this.bounds, this.bounds);
    p.z = THREE.MathUtils.clamp(p.z, -this.bounds, this.bounds);
    const ground = this.heightAt(p.x, p.z);
    p.y = Math.min(p.y, 9000, ground + this.maxAgl);
    const g = ground + 4;
    if (p.y < g) { p.y = g; if (this.vel.y < 0) this.vel.y = 0; }
  }

  // Remove all event listeners (when the controls are not needed any more).
  dispose() {
    window.removeEventListener('keydown', this._kd);
    window.removeEventListener('keyup', this._ku);
    document.removeEventListener('mousemove', this._mm);
    document.removeEventListener('pointerlockchange', this._pl);
    this.dom.removeEventListener('mousedown', this._md);
    this.dom.removeEventListener('wheel', this._wheel);
    this.dom.removeEventListener('pointerdown', this._tdown);
    this.dom.removeEventListener('pointermove', this._tmove);
    this.dom.removeEventListener('pointerup', this._tup);
    this.dom.removeEventListener('pointercancel', this._tup);
    this.orbit.dispose();
    this.earth.dispose();
  }
}
