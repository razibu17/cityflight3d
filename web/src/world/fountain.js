import * as THREE from 'three';
import { atmoUniforms, SKY_GLSL } from '../fx/sky.js';

/**
 * Tall water jet (e.g. Geneva's Jet d'eau, 140 m) as GPU particles. Every particle is
 * animated in the vertex shader from its random seed and the shared clock (no CPU work per frame):
 *   kind 0 – the jet: ballistic droplets, a narrow rising column falling back downwind
 *   kind 1 – mist: large soft puffs torn off the column and carried by the wind
 *   kind 2 – splash: short hops where the water lands back in the lake
 * The spray glows when you look towards the sun, and floodlights light it at night.
 */
// number of particles of each kind: jet droplets, mist puffs, splashes
const COUNTS = [4200, 2600, 900];

export function createFountainMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: Object.assign(THREE.UniformsUtils.merge([THREE.UniformsLib.fog, {
      uHeight: { value: 140 },
      uWind: { value: new THREE.Vector3(-1.9, 0, 1.6) }, // m/s, client axes (x east, z south): the bise blows towards the SW
      uViewH: { value: 900 },
      uLight: { value: 1 },
      uNight: { value: 0 },
    }]), atmoUniforms),
    vertexShader: /* glsl */`
      attribute vec4 aRnd; attribute float aKind;
      uniform float uTime; uniform float uHeight; uniform vec3 uWind; uniform float uViewH;
      varying float vAlpha; varying float vH; varying vec3 vWP;
      #include <fog_pars_vertex>
      const float G = 9.81;
      void main() {
        // physics: launch speed needed to reach height H is sqrt(2 g H) (about 52 m/s for 140 m)
        float v0 = sqrt(2.0 * G * uHeight);
        float tUp = v0 / G;
        vec3 p; float size; float alpha;
        float ang = aRnd.w * 6.2831853;
        vec3 radial = vec3(cos(ang), 0.0, sin(ang));
        if (aKind < 0.5) {
          // jet droplets: slightly varied launch speed, spreading as they rise and fall
          float v = v0 * mix(0.9, 1.0, sqrt(aRnd.x));
          // Each particle loops forever: its age tau goes 0 -> L, then restarts.
          // aRnd.y shifts the start, so particles are spread over the cycle.
          float L = 2.0 * v / G;
          float tau = fract(uTime / L + aRnd.y) * L;
          // height of a thrown object: y = v t - g t^2 / 2  (school physics!)
          float y = v * tau - 0.5 * G * tau * tau;
          float fall = max(tau - tUp, 0.0);
          float spread = 0.3 + min(tau, tUp) * mix(0.04, 0.45, aRnd.z * aRnd.z) + fall * mix(0.3, 2.2, aRnd.z);
          p = vec3(0.0, y, 0.0) + radial * spread + uWind * (0.015 * tau * tau + 0.35 * fall);
          size = mix(1.0, 3.2, smoothstep(0.0, uHeight, y)) + fall * 0.7;
          // the rising column is dense, the falling water a thin veil
          alpha = mix(0.7, 0.16, smoothstep(0.0, 1.5, fall)) * smoothstep(0.0, 0.25, tau)
                * (1.0 - smoothstep(0.8, 1.0, tau / L));
        } else if (aKind < 1.5) {
          // mist puffs leaving the upper column and drifting downwind
          float L = mix(8.0, 15.0, aRnd.x);
          float ph = fract(uTime / L + aRnd.y);
          float tau = ph * L;
          float h0 = uHeight * mix(0.6, 1.0, sqrt(aRnd.z));
          p = vec3(0.0, h0 - 1.8 * tau, 0.0) + uWind * (0.7 * tau) + radial * (0.6 + 0.8 * tau);
          p.y = max(p.y, 2.0);
          size = mix(5.0, 18.0, ph) * mix(0.7, 1.2, aRnd.w);
          alpha = 0.08 * smoothstep(0.0, 0.15, ph) * (1.0 - smoothstep(0.5, 1.0, ph));
        } else {
          // splash where the jet comes down
          float L = mix(1.2, 2.4, aRnd.x);
          float tau = fract(uTime / L + aRnd.y) * L;
          float vy = mix(5.0, 12.0, aRnd.z);
          float tLand = 2.0 * tUp;
          vec3 land = uWind * (0.015 * tLand * tLand + 0.35 * tUp);
          p = land + radial * (4.0 + 14.0 * fract(aRnd.z * 7.31)) * (0.6 + 0.4 * tau / L)
            + vec3(0.0, max(vy * tau - 0.5 * G * tau * tau, 0.0), 0.0);
          size = mix(2.5, 6.0, tau / L);
          alpha = 0.4 * (1.0 - tau / L);
        }
        if (p.y < 0.0) alpha = 0.0;
        vAlpha = alpha;
        vH = p.y / uHeight;
        vec4 wp = modelMatrix * vec4(p, 1.0);
        vWP = wp.xyz;
        vec4 mvPosition = viewMatrix * wp;
        gl_Position = projectionMatrix * mvPosition;
        // point sprites: a size in metres converted to pixels (smaller when far away); 0 = invisible
        gl_PointSize = alpha > 0.0 ? min(size * projectionMatrix[1][1] * 0.5 * uViewH / -mvPosition.z, 600.0) : 0.0;
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */`
      ${SKY_GLSL}
      uniform float uLight; uniform float uNight;
      varying float vAlpha; varying float vH; varying vec3 vWP;
      #include <fog_pars_fragment>
      void main() {
        vec2 c = gl_PointCoord * 2.0 - 1.0;
        float r2 = dot(c, c);
        if (r2 > 1.0) discard;
        float a = vAlpha * (1.0 - r2) * (1.0 - r2);
        vec3 V = normalize(cameraPosition - vWP);
        float sunUp = smoothstep(-0.03, 0.1, uSunDir.y);
        // spray glows when the sun is behind it (light scattering by droplets)
        float mie = pow(max(dot(-V, uSunDir), 0.0), 6.0);       // glows against the light
        vec3 amb = skyColor(vec3(0.0, 1.0, 0.0), 0.0) * 0.85 + vec3(0.12);
        vec3 col = amb * (0.35 + 0.65 * uLight) + uSunColor * sunUp * (0.45 + 1.8 * mie);
        // floodlights from the jetty at night
        col += vec3(1.0, 0.96, 0.88) * uNight * (0.45 - 0.25 * vH);
        gl_FragColor = vec4(col, a);
        #include <fog_fragment>
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    transparent: true,
    depthWrite: false,
    fog: true,
  });
}

/** One water jet at f.pos ([x, waterY, z] in client space) with f.height metres. */
// All particles share one geometry; their positions are computed entirely in
// the vertex shader from random numbers (aRnd) and the time, so the CPU has
// no work per frame. The "position" attribute is required by three.js but unused.
export function buildFountain(f, mat) {
  const n = COUNTS[0] + COUNTS[1] + COUNTS[2];
  const rnd = new Float32Array(n * 4), kind = new Float32Array(n);
  // seeded random numbers: the same fountain every time
  let s = 12345;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 4; k++) rnd[4 * i + k] = rand();
    kind[i] = i < COUNTS[0] ? 0 : i < COUNTS[0] + COUNTS[1] ? 1 : 2;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  g.setAttribute('aRnd', new THREE.BufferAttribute(rnd, 4));
  g.setAttribute('aKind', new THREE.BufferAttribute(kind, 1));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, f.height / 2, 0), f.height * 1.2);
  const pts = new THREE.Points(g, mat);
  pts.position.set(f.pos[0], f.pos[1] + 0.3, f.pos[2]);
  pts.updateMatrix();
  pts.matrixAutoUpdate = false;
  pts.renderOrder = 10;
  pts.userData.noAO = true;
  const size = new THREE.Vector2();
  // point sizes are in pixels, so the shader needs the canvas height
  pts.onBeforeRender = (renderer) => {
    renderer.getDrawingBufferSize(size);
    mat.uniforms.uHeight.value = f.height;
    mat.uniforms.uViewH.value = size.y;
  };
  return pts;
}
