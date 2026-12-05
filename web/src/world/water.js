import * as THREE from 'three';
import { atmoUniforms, SKY_GLSL } from '../fx/sky.js';

/**
 * Animated water:
 *  - lakes: two wind-driven ripple layers + slow swell, sun glitter, waves lapping on the shore
 *  - rivers: per-vertex current (from OSM waterway direction) advects the ripples with a
 *    two-phase flow map, plus foam streaks that drift downstream
 */
// A ShaderMaterial means we write the GPU programs ourselves, in GLSL:
//   - the VERTEX shader runs once per vertex: computes its screen position,
//   - the FRAGMENT shader runs once per pixel: computes its colour.
// "uniforms" are values sent from JavaScript to the shaders (time, colours...);
// "attributes" are per-vertex values (position, shore, flow);
// "varyings" pass values from the vertex to the fragment shader (interpolated).
// extraUniforms: e.g. the lake reflection's uniforms (fx/reflection.js)
export function createWaterMaterial(normalTex, extraUniforms = {}) {
  normalTex.wrapS = normalTex.wrapT = THREE.RepeatWrapping;
  normalTex.colorSpace = THREE.NoColorSpace;
  return new THREE.ShaderMaterial({
    // atmoUniforms are shared by reference so sun/sky changes apply immediately
    // atmoUniforms (from sky.js) are shared OBJECTS: when the time of day changes
    // the sun direction there, the water sees it immediately.
    uniforms: Object.assign(THREE.UniformsUtils.merge([THREE.UniformsLib.fog, {
      uDeep: { value: new THREE.Color(0x1b3a40) },
      uShallow: { value: new THREE.Color(0x3d625c) },
      uLight: { value: 1 },
    }]), atmoUniforms, extraUniforms, { uNormal: { value: normalTex } }),
    vertexShader: /* glsl */`
      attribute float shore; attribute vec2 flow;
      varying vec3 vWP; varying float vShore; varying vec2 vFlow;
      #include <fog_pars_vertex>
      void main() {
        vShore = shore; vFlow = flow;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWP = wp.xyz;
        vec4 mvPosition = viewMatrix * wp;
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */`
      ${SKY_GLSL}
      // (uTime is declared in SKY_GLSL above)
      uniform sampler2D uNormal; uniform vec3 uDeep; uniform vec3 uShallow; uniform float uLight;
      // lake reflection (fx/reflection.js)
      uniform sampler2D uReflTex; uniform mat4 uReflMatrix; uniform float uReflOn; uniform float uReflLevel;
      varying vec3 vWP; varying float vShore; varying vec2 vFlow;
      #include <fog_pars_fragment>
      // read a normal from the normal-map texture (stored as colours 0..1 -> vectors -1..1)
      vec3 nrm(vec2 uv) { vec3 t = texture2D(uNormal, uv).rgb * 2.0 - 1.0; return vec3(t.x, t.z, t.y); }
      void main() {
        vec2 p = vWP.xz;
        float t = uTime;
        float dist = length(cameraPosition - vWP);
        // 1 close to the camera, 0 far away: fine detail fades with distance
        float near = 1.0 - smoothstep(150.0, 2500.0, dist);

        // wind ripples (drift ~0.5-0.9 m/s) and a long slow swell
        // three ripple layers at different sizes, each sliding in its own direction over time
        vec3 w1 = nrm(p / 29.0 + vec2(0.022, 0.013) * t);
        vec3 w2 = nrm(p / 11.0 + vec2(-0.045, 0.062) * t);
        vec3 w3 = nrm(p / 140.0 + vec2(0.004, -0.003) * t);
        vec3 wind = w1 + w2 + w3;

        // river current: two-phase flow map, the pattern travels along vFlow
        // Flow map: we can't scroll a texture "along a river" directly (rivers bend),
        // so we move the pattern backwards along the local current vFlow. After a
        // while the pattern would stretch too much, so two copies (phases A and B)
        // restart in turn every T seconds and cross-fade (wA): you never see the reset.
        float spd = length(vFlow);
        float river = smoothstep(0.05, 0.45, spd);
        const float T = 2.5;
        float ph0 = fract(t / T), ph1 = fract(t / T + 0.5);
        float wA = 1.0 - abs(1.0 - 2.0 * ph0);
        vec2 uA = p - vFlow * ph0 * T;
        vec2 uB = p - vFlow * ph1 * T + vec2(5.3, 2.9);
        vec3 fl = (nrm(uA / 9.0) + nrm(uA / 21.0)) * wA + (nrm(uB / 9.0) + nrm(uB / 21.0)) * (1.0 - wA);
        vec3 nsum = mix(wind, fl * 1.25 + w3, river);

        float k = mix(0.12, 0.55, near);
        vec3 N = normalize(vec3(nsum.x * k, 1.0, nsum.z * k));
        vec3 V = normalize(cameraPosition - vWP);
        // direction of the reflected view ray: we look up the sky colour there
        vec3 R = reflect(-V, N); R.y = abs(R.y);
        // Fresnel effect: water reflects more when seen at a grazing angle (Schlick's approximation)
        float fres = 0.03 + 0.97 * pow(1.0 - max(dot(N, V), 0.0), 5.0);
        vec3 body = mix(uShallow, uDeep, smoothstep(0.0, 0.8, vShore)) * (0.25 + 0.75 * uLight);
        vec3 refl = skyColor(R, 0.0);
        // On the lake (and only there: rivers lie at other heights), use the picture of
        // the mirrored city instead of the plain sky colour. The waves (N) shift the
        // lookup a little, which makes the reflection wobble.
        if (uReflOn > 0.5 && abs(vWP.y - uReflLevel) < 0.3) {
          vec4 pc = uReflMatrix * vec4(vWP.x, uReflLevel, vWP.z, 1.0);
          vec2 ruv = pc.xy / pc.w + N.xz * 0.035 * near;
          if (ruv.x > 0.0 && ruv.y > 0.0 && ruv.x < 1.0 && ruv.y < 1.0) refl = texture2D(uReflTex, ruv).rgb;
        }
        vec3 col = mix(body, refl, clamp(fres, 0.0, 0.85));
        float sunUp = smoothstep(-0.02, 0.08, uSunDir.y);
        // sun highlight: very bright where the reflected ray points at the sun
        col += uSunColor * pow(max(dot(R, uSunDir), 0.0), 220.0) * 4.0 * sunUp;

        // sun glitter: tiny sharp facets that flicker as the ripples move
        vec3 g = nrm(p / 3.1 + vec2(0.11, -0.07) * t) + nrm(p / 4.3 - vec2(0.05, 0.13) * t);
        vec3 Ng = normalize(vec3(g.x * 0.9, 1.0, g.z * 0.9));
        vec3 Rg = reflect(-V, Ng);
        float glit = pow(max(dot(Rg, uSunDir), 0.0), 1400.0) * smoothstep(1800.0, 200.0, dist);
        col += uSunColor * glit * 14.0 * sunUp;

        float fn = texture2D(uNormal, p / 7.0 + t * 0.01).r;
        // waves lapping on the shore (bands travelling towards the bank)
        float fn2 = texture2D(uNormal, p / 41.0 - t * 0.004).b;
        // moving sine bands near the shore = waves rolling onto the bank
        float lapBand = sin(vShore * 19.0 + t * 1.3 + fn * 5.0 + fn2 * 9.0) * 0.5 + 0.5;
        float lap = smoothstep(0.8, 0.97, lapBand) * (1.0 - smoothstep(0.05, 0.32, vShore))
                  * smoothstep(0.35, 0.6, fn2) * (1.0 - 0.7 * river);
        float edge = (1.0 - smoothstep(0.0, 0.16, vShore)) * smoothstep(0.5, 0.8, fn + (0.16 - vShore));
        // foam streaks drifting downstream in fast water
        float sA = texture2D(uNormal, uA / 6.0).g, sB = texture2D(uNormal, uB / 6.0).g;
        float streak = smoothstep(0.66, 0.86, mix(sB, sA, wA)) * smoothstep(0.5, 1.4, spd) * near;
        float foam = clamp(edge * 0.45 + lap * 0.35 + streak * 0.35, 0.0, 0.6) * uLight;
        col = mix(col, vec3(0.82, 0.85, 0.84), foam);
        gl_FragColor = vec4(col, 1.0);
        #include <fog_fragment>
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    fog: true,
  });
}

// number of floats per vertex in water.bin
const STRIDE = 6; // x, y, z, shore, flowX, flowZ

/** water.bin: [nVerts u32, nIdx u32] [x,y,z,shore,fx,fz f32 * n] [idx u32 * m] */
// Read water.bin (format described in build_city.py) into a group of water tiles.
export function buildWater(buf, mat) {
  const head = new Uint32Array(buf, 0, 2);
  const nv = head[0], ni = head[1];
  if (!nv) return null;
  const v = new Float32Array(buf, 8, nv * STRIDE);
  const idx = new Uint32Array(buf, 8 + nv * STRIDE * 4, ni);
  const pos = new Float32Array(nv * 3), shore = new Float32Array(nv), flow = new Float32Array(nv * 2);
  for (let i = 0; i < nv; i++) {
    const o = STRIDE * i;
    pos[3 * i] = v[o]; pos[3 * i + 1] = v[o + 1] + 0.05; pos[3 * i + 2] = v[o + 2];
    shore[i] = v[o + 3];
    flow[2 * i] = v[o + 4]; flow[2 * i + 1] = v[o + 5];
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('shore', new THREE.BufferAttribute(shore, 1));
  g.setAttribute('flow', new THREE.BufferAttribute(flow, 2));
  // Cut the water into square TILES of TILE metres, like the terrain
  // (terrain.js): all tiles share the same vertices, each has its own list of
  // triangles and its own bounding box. three.js then skips the tiles outside
  // the camera's view or beyond its far distance (on phones most of the lake).
  // A triangle goes to the tile that holds its centre.
  const TILE = 512;
  const tiles = new Map(); // "col,row" -> [triangle numbers]
  for (let t = 0; t < ni / 3; t++) {
    const a = idx[3 * t], b = idx[3 * t + 1], c = idx[3 * t + 2];
    const cx = (pos[3 * a] + pos[3 * b] + pos[3 * c]) / 3, cz = (pos[3 * a + 2] + pos[3 * b + 2] + pos[3 * c + 2]) / 3;
    const key = `${Math.floor(cx / TILE)},${Math.floor(cz / TILE)}`;
    let list = tiles.get(key);
    if (!list) tiles.set(key, list = []);
    list.push(t);
  }
  const group = new THREE.Group();
  for (const list of tiles.values()) {
    const tidx = new Uint32Array(list.length * 3);
    const box = new THREE.Box3();
    const v3 = new THREE.Vector3();
    list.forEach((t, k) => {
      for (let e = 0; e < 3; e++) {
        const vi = idx[3 * t + e];
        tidx[3 * k + e] = vi;
        box.expandByPoint(v3.set(pos[3 * vi], pos[3 * vi + 1], pos[3 * vi + 2]));
      }
    });
    const tg = new THREE.BufferGeometry();
    for (const name of ['position', 'shore', 'flow']) tg.setAttribute(name, g.attributes[name]);
    tg.setIndex(new THREE.BufferAttribute(tidx, 1));
    tg.boundingBox = box;
    tg.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
    const m = new THREE.Mesh(tg, mat);
    m.matrixAutoUpdate = false;
    group.add(m);
  }
  group.matrixAutoUpdate = false;
  return group;
}

/** Lake surface beyond the city rectangle (4 slabs around it). */
// Outside the city rectangle the lake continues as 4 big flat rectangles
// around the city ("slabs"), using the same water material.
export function buildLakePlane(meta, mat) {
  // overlap the city water mesh by a few metres: it stops at the last cell centre,
  // and both surfaces shade identically, so the overlap is invisible
  const O = 6, r = meta.rect;
  const R = { x0: r.x0 + O, x1: r.x1 - O, z0: r.z0 + O, z1: r.z1 - O };
  const H = meta.far.half, y = meta.lakeLevel - 0.02;
  const slabs = [
    [-H, -H, H, R.z0], [-H, R.z1, H, H], [-H, R.z0, R.x0, R.z1], [R.x1, R.z0, H, R.z1],
  ];
  const pos = [], shore = [], idx = [];
  for (const [x0, z0, x1, z1] of slabs) {
    const b = pos.length / 3;
    pos.push(x0, y, z0, x0, y, z1, x1, y, z0, x1, y, z1);
    shore.push(1, 1, 1, 1);
    idx.push(b, b + 1, b + 2, b + 2, b + 1, b + 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('shore', new THREE.Float32BufferAttribute(shore, 1));
  g.setAttribute('flow', new THREE.Float32BufferAttribute(new Float32Array(pos.length / 3 * 2), 2));
  g.setIndex(idx);
  const m = new THREE.Mesh(g, mat);
  m.matrixAutoUpdate = false;
  return m;
}

export { atmoUniforms };
