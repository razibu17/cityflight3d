import * as THREE from 'three';

// Simple analytic sky shared by the sky dome, the water reflections and the fog colour,
// so that terrain, haze and sky always blend.

// Values shared by every shader that needs the sky: sky dome, water, fountain.
export const atmoUniforms = {
  uSunDir: { value: new THREE.Vector3(0, 1, 0) },
  uSunColor: { value: new THREE.Color() },
  uHorizon: { value: new THREE.Color() },
  uZenith: { value: new THREE.Color() },
  uGround: { value: new THREE.Color(0x4a4238) },
  uTime: { value: 0 },
  uCloudCover: { value: 0.45 }, // 0 = clear sky, 1 = overcast (HUD slider)
};

// GLSL function pasted into several shaders: colour of the sky in direction d.
// Blend from horizon colour to zenith (straight up) colour, darker below the
// horizon, plus a glow around the sun, (optionally) the sun disc itself,
// and a layer of drifting clouds on top.
export const SKY_GLSL = /* glsl */`
uniform vec3 uSunDir; uniform vec3 uSunColor; uniform vec3 uHorizon; uniform vec3 uZenith; uniform vec3 uGround;
uniform float uTime; uniform float uCloudCover;

// ---- clouds -------------------------------------------------------------------
// "Value noise": random values on a grid, smoothly blended between grid points.
// (the hash uses only fract/dot, which stays precise for large p, unlike the
// common sin()-based one that produces glitchy "shards" far from the origin)
float cHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float cNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f); // smooth blending curve
  return mix(mix(cHash(i), cHash(i + vec2(1.0, 0.0)), f.x),
             mix(cHash(i + vec2(0.0, 1.0)), cHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
// "fbm" (fractal Brownian motion): add 5 layers of noise, each twice as fine and
// half as strong as the previous one. This gives the billowy look of clouds.
float cFbm(vec2 p) {
  float sum = 0.0, amp = 0.5;
  for (int k = 0; k < 5; k++) { sum += amp * cNoise(p); p = p * 2.03 + vec2(1.7, 9.2); amp *= 0.5; }
  return sum;
}
// Clouds for view direction d: returns colour (rgb) and opacity (a).
// The clouds are a flat layer high in the sky: dividing the direction by its
// height (d.y) "projects" it onto that layer, so clouds shrink towards the horizon.
vec4 cloudLayer(vec3 d) {
  if (d.y <= 0.0 || uCloudCover <= 0.0) return vec4(0.0);
  vec2 p = d.xz / (d.y + 0.06) * 1.3 + vec2(uTime * 0.006, uTime * 0.0025); // slow drift with the wind
  float n = cFbm(p);
  float thr = 0.78 - 0.42 * uCloudCover; // more cover = lower threshold = more cloud
  float a = smoothstep(thr, thr + 0.12, n) * smoothstep(0.0, 0.12, d.y); // fade out at the horizon
  // Simple lighting: sample the noise again a little towards the sun. If the
  // cloud is thicker there, this point is in the cloud's own shadow (darker).
  float n2 = cFbm(p + normalize(uSunDir.xz + 1e-4) * 0.08);
  float lit = clamp(0.6 + (n - n2) * 7.0, 0.1, 1.0);
  vec3 shadowCol = mix(uZenith, uHorizon, 0.45) * 0.8;
  vec3 litCol = uHorizon * 0.35 + uSunColor * 0.95;
  vec3 col = mix(shadowCol, litCol, lit);
  // bright "silver lining" around the sun
  col += uSunColor * pow(max(dot(d, uSunDir), 0.0), 12.0) * 0.6;
  return vec4(col, a * 0.96);
}

vec3 skyColor(vec3 d, float withSun) {
  float h = d.y;
  vec3 col = mix(uHorizon, uZenith, pow(clamp(h, 0.0, 1.0), 0.42));
  col = mix(col, mix(uHorizon, uGround, 0.55), smoothstep(0.0, -0.25, h));
  float s = max(dot(d, uSunDir), 0.0);
  col += uSunColor * (pow(s, 5.0) * 0.22 + pow(s, 48.0) * 0.35) * (0.6 + 0.4 * smoothstep(0.4, 0.0, uSunDir.y));
  col += withSun * uSunColor * smoothstep(0.99984, 0.99993, s) * 6.0;
  vec4 cl = cloudLayer(d);
  return mix(col, cl.rgb, cl.a); // clouds cover the sky (and the sun disc)
}`;

/** Sky sphere; follow the camera with it. Radius must stay inside camera.far. */
// The sky is a huge sphere seen from the inside (BackSide) that follows the
// camera, drawn first and without depth test so it is always "behind" everything.
export function createSkyDome(radius = 80000) {
  const mat = new THREE.ShaderMaterial({
    uniforms: atmoUniforms,
    vertexShader: /* glsl */`
      varying vec3 vDir;
      void main() {
        vDir = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */`
      ${SKY_GLSL}
      varying vec3 vDir;
      void main() {
        gl_FragColor = vec4(skyColor(normalize(vDir), 1.0), 1.0);
        // tone mapping + screen colours when drawn straight to the screen (Low quality);
        // with post-processing these lines do nothing (OutputPass does it)
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    side: THREE.BackSide, depthWrite: false, depthTest: false, fog: false,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 48, 24), mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = -1000;
  return mesh;
}

// ---------------------------------------------------------------- time of day
const lerp = (a, b, t) => a + (b - a) * t;
function ramp(keys, e) {
  // keys: [[elev, [r,g,b]], ...] sorted by elev; returns THREE.Color from sRGB bytes
  if (e <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) {
    if (e <= keys[i][0]) {
      const t = (e - keys[i - 1][0]) / (keys[i][0] - keys[i - 1][0]);
      return keys[i - 1][1].map((v, k) => lerp(v, keys[i][1][k], t));
    }
  }
  return keys[keys.length - 1][1];
}
// Colour ramps: [sun elevation in degrees, [r, g, b]]. ramp() interpolates
// between the two entries around the current elevation: red/orange sun at
// sunset, white at noon; blue zenith by day, dark blue at night.
const SUN = [[-6, [40, 40, 70]], [0, [255, 110, 50]], [6, [255, 150, 80]], [14, [255, 196, 130]], [30, [255, 236, 210]], [60, [255, 248, 238]]];
const HORIZON = [[-8, [22, 28, 48]], [-2, [120, 95, 110]], [2, [240, 168, 118]], [10, [236, 196, 160]], [25, [226, 212, 194]], [45, [205, 214, 224]], [60, [190, 208, 226]]];
const ZENITH = [[-8, [8, 12, 30]], [-2, [40, 55, 95]], [4, [72, 100, 150]], [25, [62, 112, 182]], [60, [50, 104, 184]]];

const toColor = (c, rgb) => c.setRGB(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, THREE.SRGBColorSpace);

/** hours -> { dir, elevDeg } — a stylised sun path (east -> south -> west). */
// A simplified sun path: rises at 6:30 in the east, highest (58 deg) at
// 13:00 in the south, sets at 19:30 in the west. Not astronomically exact,
// but it looks right.
export function sunPosition(hours) {
  const t = (hours - 6.5) / 13;
  const elev = 58 * Math.sin(Math.PI * t) - (t < 0 || t > 1 ? 10 * Math.min(Math.abs(t < 0 ? t : t - 1) * 6, 1) : 0);
  const az = THREE.MathUtils.degToRad(90 + t * 180);
  const el = THREE.MathUtils.degToRad(elev);
  const dir = new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el)).normalize();
  return { dir, elev };
}

// Update everything that depends on the time: sun direction and colour, sky
// colours, ambient light, fog colour. Returns day (1 = full day) and night
// (1 = full night) factors that main.js uses for windows and exposure.
export function applyTimeOfDay(hours, { sun, hemi, scene }) {
  const { dir, elev } = sunPosition(hours);
  const u = atmoUniforms;
  u.uSunDir.value.copy(dir);
  toColor(u.uSunColor.value, ramp(SUN, elev));
  toColor(u.uHorizon.value, ramp(HORIZON, elev));
  toColor(u.uZenith.value, ramp(ZENITH, elev));
  const day = THREE.MathUtils.smoothstep(elev, -4, 12);
  sun.color.copy(u.uSunColor.value);
  sun.intensity = 4.2 * THREE.MathUtils.smoothstep(elev, -1, 10) + 0.4 * THREE.MathUtils.smoothstep(elev, 10, 40);
  hemi.color.copy(u.uZenith.value).lerp(new THREE.Color(0xffffff), 0.35);
  hemi.groundColor.set(0x5a4c3c);
  hemi.intensity = 0.2 + 0.5 * day;
  scene.fog.color.copy(u.uHorizon.value).multiplyScalar(0.92 + 0.08 * day);
  scene.environmentIntensity = 0.1 + 0.3 * day;
  const night = 1 - THREE.MathUtils.smoothstep(elev, -5, 5);
  return { dir, elev, day, night };
}
