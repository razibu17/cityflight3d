import * as THREE from 'three';

// =============================================================================
//  farshadow.js: shadows for the whole city, beyond the normal shadow map
// =============================================================================
//  The sun's shadow map (main.js, updateShadow) is sharp but only covers 0.8-4 km
//  around the camera. Further away everything was lit, so the distant city
//  looked flat. This module adds coarse "far shadows" for the entire city.
//
//  IDEA: from the "surface" height grid (terrain + roofs, 4 m cells) we compute,
//  for every spot of the city, the LOWEST HEIGHT AT WHICH A POINT STILL SEES THE
//  SUN: walk from the spot towards the sun, and look at every obstacle (hill,
//  building) on the way:
//
//      needed height = max over the walk of ( obstacle height - distance * tan(sun elevation) )
//
//  A surface at (x, z) with height y is in the sun if y > needed height(x, z).
//  Storing a HEIGHT instead of "shadow yes/no" makes it work for walls too: the
//  lower floors of a facade can be in shadow while the top floors are lit.
//
//  The computation runs on the GPU (a fragment shader writing into a texture),
//  takes a few milliseconds, and is redone only when the time of day changes.
//  Materials read the texture in their lighting code (see patchMaterial).
// =============================================================================

// The shader that fills the "needed height" texture. One fragment = one texel.
const BAKE_FRAG = /* glsl */`
  uniform sampler2D uHeights;  // surface heights (one texel per 4 m grid cell)
  uniform vec2 uGridSize;      // number of columns and rows of that grid
  uniform vec3 uGridOrigin;    // x0, z0 of the first cell centre, cell size
  uniform vec4 uRect;          // the area covered by the output: xmin, zmin, width, depth
  uniform vec3 uSun;           // direction towards the sun
  varying vec2 vUv;

  float heightAt(vec2 xz) {
    vec2 uv = ((xz - uGridOrigin.xy) / uGridOrigin.z + 0.5) / uGridSize;
    if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return -1e4; // outside the city: no obstacle
    return texture2D(uHeights, uv).r;
  }

  void main() {
    vec2 xz = uRect.xy + vUv * uRect.zw;          // world position of this texel
    float flat_ = length(uSun.xz);
    if (uSun.y <= 0.01) { gl_FragColor = vec4(1e4); return; } // sun below the horizon: all dark
    vec2 dir = uSun.xz / flat_;                    // horizontal direction towards the sun
    float slope = uSun.y / flat_;                  // tan(elevation): how fast the sun ray rises per metre
    float need = -1e4;
    // March towards the sun. Steps start small (6 m, to skip our own cell) and grow,
    // so we can look far (long shadows at sunset) with only 110 samples.
    float t = 6.0;
    for (int k = 0; k < 110; k++) {
      need = max(need, heightAt(xz + dir * t) - t * slope);
      t = t * 1.045 + 1.5;
    }
    gl_FragColor = vec4(need, 0.0, 0.0, 1.0);
  }`;

export class FarShadow {
  constructor(renderer) {
    this.renderer = renderer;
    // Uniforms read by the patched materials (shared objects, so updating .value
    // here is seen by every material immediately).
    this.uniforms = {
      uFarShadow: { value: null },
      uFarRect: { value: new THREE.Vector4(0, 0, 1, 1) },
      uFarOn: { value: 0 }, // 0 until a city is loaded
    };
    // A full-screen rectangle with the bake shader, rendered by an orthographic camera.
    this.bakeMat = new THREE.ShaderMaterial({
      uniforms: {
        uHeights: { value: null }, uGridSize: { value: new THREE.Vector2() },
        uGridOrigin: { value: new THREE.Vector3() }, uRect: { value: new THREE.Vector4() },
        uSun: { value: new THREE.Vector3(0, 1, 0) },
      },
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: BAKE_FRAG,
      depthTest: false, depthWrite: false,
    });
    this.quadScene = new THREE.Scene();
    this.quadScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.bakeMat));
    this.quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.target = null;
    this.heightTex = null;
  }

  /** Prepare for a city: upload its surface heights, create the output texture. */
  setCity(surface, meta) {
    this.disposeCity();
    // The height grid as a floating-point texture (one red value per cell).
    this.heightTex = new THREE.DataTexture(surface.data, surface.cols, surface.rows, THREE.RedFormat, THREE.FloatType);
    this.heightTex.needsUpdate = true; // NearestFilter (default for DataTexture): float textures can't always be blended
    const R = meta.rect, W = R.x1 - R.x0, D = R.z1 - R.z0;
    // ~8 m per texel, at most 2048 x 2048 (16 MB)
    const tw = Math.min(2048, Math.ceil(W / 8)), th = Math.min(2048, Math.ceil(D / 8));
    this.target = new THREE.WebGLRenderTarget(tw, th, {
      type: THREE.HalfFloatType, format: THREE.RGBAFormat, // heights up to ~1 km, ~0.5 m precision
      minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false,
    });
    const u = this.bakeMat.uniforms;
    u.uHeights.value = this.heightTex;
    u.uGridSize.value.set(surface.cols, surface.rows);
    u.uGridOrigin.value.set(surface.x0, surface.z0, surface.res);
    u.uRect.value.set(R.x0, R.z0, W, D);
    this.uniforms.uFarShadow.value = this.target.texture;
    this.uniforms.uFarRect.value.set(R.x0, R.z0, W, D);
    this.uniforms.uFarOn.value = 1;
  }

  /** Recompute the shadows for a new sun direction (call when the time of day changes). */
  update(sunDir) {
    if (!this.target) return;
    this.bakeMat.uniforms.uSun.value.copy(sunDir);
    const r = this.renderer, prev = r.getRenderTarget();
    r.setRenderTarget(this.target);
    r.render(this.quadScene, this.quadCam);
    r.setRenderTarget(prev);
  }

  disposeCity() {
    if (this.target) this.target.dispose();
    if (this.heightTex) this.heightTex.dispose();
    this.target = this.heightTex = null;
    this.uniforms.uFarOn.value = 0;
  }

  /**
   * Teach a MeshStandardMaterial to use the far shadows. We edit its shader
   * (onBeforeCompile) in three places:
   *   1. vertex shader: pass the world position to the fragment shader,
   *   2. fragment shader: declare our uniforms and a helper function,
   *   3. the sun-light code: multiply the sun's light by the far shadow,
   *      but only OUTSIDE the area covered by the sharp shadow map.
   */
  patchMaterial(material) {
    const prev = material.onBeforeCompile; // keep any patch the material already has
    const prevKey = material.customProgramCacheKey;
    const uniforms = this.uniforms;
    // The standard lighting code, with one line added after the sun's shadow lookup.
    const SHADOW_LINE = 'vDirectionalShadowCoord[ i ] ) : 1.0;';
    const lights = THREE.ShaderChunk.lights_fragment_begin.replace(SHADOW_LINE,
      SHADOW_LINE + '\n\t\tdirectLight.color *= farShadowFactor( vDirectionalShadowCoord[ i ], geometryNormal );');
    if (lights === THREE.ShaderChunk.lights_fragment_begin) throw new Error('farshadow: three.js lighting code changed');

    material.onBeforeCompile = (s, r) => {
      prev.call(material, s, r);
      Object.assign(s.uniforms, uniforms);
      s.vertexShader = s.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vFarWP;')
        .replace('#include <worldpos_vertex>', `#include <worldpos_vertex>
          #ifdef USE_SHADOWMAP
            vFarWP = worldPosition.xyz; // worldPosition exists whenever shadows are on
          #endif`);
      s.fragmentShader = s.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vFarWP;')
        .replace('#include <shadowmap_pars_fragment>', `#include <shadowmap_pars_fragment>
          #ifdef USE_SHADOWMAP
          uniform sampler2D uFarShadow;
          uniform vec4 uFarRect;
          uniform float uFarOn;
          // 1 = in the sun, 0 = in the far shadow. sc = this point in the sharp
          // shadow map's coordinates (0..1 inside it); n = surface normal (view space).
          float farShadowFactor(vec4 sc, vec3 n) {
            if (uFarOn < 0.5) return 1.0;
            vec3 c = sc.xyz / sc.w;
            float edge = min(min(c.x, c.y), min(1.0 - c.x, 1.0 - c.y));
            float inNear = smoothstep(0.0, 0.06, edge); // 1 well inside the sharp shadow map
            if (inNear >= 1.0) return 1.0;
            // Look up a little in FRONT of the surface (3 m along its normal), so a
            // wall doesn't read the texel of its own roof and shadow itself.
            vec3 nW = inverseTransformDirection(n, viewMatrix);
            vec2 uv = (vFarWP.xz + nW.xz * 3.0 - uFarRect.xy) / uFarRect.zw;
            if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return 1.0;
            float need = texture2D(uFarShadow, uv).r;
            float lit = smoothstep(need - 2.0, need + 2.0, vFarWP.y); // soft 4 m transition
            return mix(lit, 1.0, inNear);
          }
          #endif`)
        .replace('#include <lights_fragment_begin>', lights);
    };
    material.customProgramCacheKey = () => (prevKey ? prevKey.call(material) : '') + '-far';
    material.needsUpdate = true;
  }
}
