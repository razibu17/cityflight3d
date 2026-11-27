import * as THREE from 'three';

// =============================================================================
//  reflection.js: the city mirrored in the lake (High quality only)
// =============================================================================
//  Before the water was only reflecting the sky colour. Here we render the scene
//  a second time, as seen by a "mirror camera" placed below the lake surface,
//  into a half-resolution texture. The water shader then shows that picture
//  (slightly wobbled by the waves) where the water lies at lake level.
//
//  The maths follows three.js' Reflector example (examples/jsm/objects/Reflector.js):
//   1. mirror the camera's position and viewing direction in the water plane,
//   2. remember how world positions map to that picture ("texture matrix"),
//   3. change the mirror camera's projection so everything BELOW the water plane
//      is cut away ("oblique near clip plane"), otherwise the underwater terrain
//      would appear in the reflection.
// =============================================================================

export class LakeReflection {
  constructor(renderer) {
    this.renderer = renderer;
    this.target = new THREE.WebGLRenderTarget(512, 512, { type: THREE.HalfFloatType });
    this.mirrorCam = new THREE.PerspectiveCamera();
    this.uniforms = {
      uReflTex: { value: this.target.texture },
      uReflMatrix: { value: new THREE.Matrix4() }, // world position -> position in the reflection picture
      uReflOn: { value: 0 }, // 1 when the picture is up to date and should be used
      uReflLevel: { value: 0 }, // height of the lake surface
    };
    // helpers, allocated once (creating objects every frame would cost garbage collection)
    this._camPos = new THREE.Vector3(); this._look = new THREE.Vector3(); this._target = new THREE.Vector3();
    this._rot = new THREE.Matrix4(); this._plane = new THREE.Plane(); this._clip = new THREE.Vector4(); this._q = new THREE.Vector4();
    this._normal = new THREE.Vector3(0, 1, 0);
  }

  /** Render target size: a third of the screen (the reflection is wobbly anyway). */
  setSize(width, height) {
    this.target.setSize(Math.max(64, Math.floor(width / 3)), Math.max(64, Math.floor(height / 3)));
  }

  /**
   * Render the reflection for the lake at height `level`.
   * hide = objects to hide while rendering (the water itself).
   */
  render(scene, camera, level, hide) {
    const u = this.uniforms, n = this._normal, mc = this.mirrorCam;
    // Saving time: the reflection is only re-rendered every second frame (the water
    // moves the picture anyway), and the mirror camera does not see "layer 2",
    // where main.js puts small objects (lamps, cars, people) that hardly show in it.
    this._frame = (this._frame || 0) + 1;
    if (this._frame % 2 === 0 && u.uReflOn.value === 1) return;
    u.uReflLevel.value = level;
    this._camPos.setFromMatrixPosition(camera.matrixWorld);
    if (this._camPos.y <= level + 0.5) { u.uReflOn.value = 0; return; } // camera under water: nothing to mirror

    // 1. mirror camera: position reflected in the plane y = level ...
    mc.position.set(this._camPos.x, 2 * level - this._camPos.y, this._camPos.z);
    // ... and the point it looks at, reflected too
    this._rot.extractRotation(camera.matrixWorld);
    this._look.set(0, 0, -1).applyMatrix4(this._rot).add(this._camPos);
    this._target.set(this._look.x, 2 * level - this._look.y, this._look.z);
    mc.up.set(0, 1, 0).applyMatrix4(this._rot).reflect(n);
    mc.lookAt(this._target);
    mc.far = camera.far;
    mc.updateMatrixWorld();
    mc.projectionMatrix.copy(camera.projectionMatrix);

    // 2. texture matrix: clip space (-1..1) -> texture space (0..1), then the mirror camera's view
    u.uReflMatrix.value.set(
      0.5, 0.0, 0.0, 0.5,
      0.0, 0.5, 0.0, 0.5,
      0.0, 0.0, 0.5, 0.5,
      0.0, 0.0, 0.0, 1.0,
    ).multiply(mc.projectionMatrix).multiply(mc.matrixWorldInverse);

    // 3. oblique clip plane (Eric Lengyel's method, as in Reflector.js): replace the
    //    projection's near plane by the water plane, seen from the mirror camera
    this._plane.setFromNormalAndCoplanarPoint(n, new THREE.Vector3(0, level, 0)).applyMatrix4(mc.matrixWorldInverse);
    const c = this._clip.set(this._plane.normal.x, this._plane.normal.y, this._plane.normal.z, this._plane.constant);
    const pm = mc.projectionMatrix, e = pm.elements, q = this._q;
    q.x = (Math.sign(c.x) + e[8]) / e[0];
    q.y = (Math.sign(c.y) + e[9]) / e[5];
    q.z = -1.0;
    q.w = (1.0 + e[10]) / e[14];
    c.multiplyScalar(2.0 / c.dot(q));
    e[2] = c.x; e[6] = c.y; e[10] = c.z + 1.0; e[14] = c.w;

    // render without the water, and without recomputing the sun's shadow map
    const r = this.renderer, prevTarget = r.getRenderTarget(), prevAuto = r.shadowMap.autoUpdate;
    for (const o of hide) o.visible = false;
    r.shadowMap.autoUpdate = false;
    r.setRenderTarget(this.target);
    r.clear();
    r.render(scene, mc);
    r.setRenderTarget(prevTarget);
    r.shadowMap.autoUpdate = prevAuto;
    for (const o of hide) o.visible = true;
    u.uReflOn.value = 1;
  }

  disable() { this.uniforms.uReflOn.value = 0; }
}
