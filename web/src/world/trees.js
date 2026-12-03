import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { VIEW_LIMIT } from '../device.js';

// =============================================================================
//  trees.js: stylised trees, drawn with "instancing"
// =============================================================================
//  One tree model per species is drawn thousands of times by the GPU, each copy
//  ("instance") with its own position, rotation, size and colour.
//
//  What makes these low-poly trees look soft and leafy instead of faceted:
//   1. CROWN NORMALS: a normal says which way a surface faces, and the lighting
//      depends on it. For the leaves we don't use the real normal of each little
//      triangle; we use the direction from the CENTRE OF THE CROWN to the vertex.
//      The whole crown is then lit like one soft ball: bright on the sunny side,
//      darker on the other, without visible facets.
//   2. VOLUME: vertex colours are darker inside and at the bottom of the crown
//      (less light gets there) and lighter on top: a cheap "ambient occlusion".
//   3. LEAF TEXTURE: the shader adds clumpy light/dark patches (noise) so the
//      crown looks made of leaf clusters (see addTreeShader).
//   4. VARIETY: per tree, a random width, depth, lean and colour.
//
//  Trees are placed on the terrain AS IT IS DRAWN (terrain.js, heightAt), and
//  every trunk has a "root" going 1 m into the ground, so no tree floats, even
//  on slopes.
// =============================================================================

const TRUNK = new THREE.Color(0x5e4632);
const LEAF = new THREE.Color(0x5d7d33), LEAF_DARK = new THREE.Color(0x2f4a1c);
const NEEDLE = new THREE.Color(0x3d5c34), NEEDLE_DARK = new THREE.Color(0x1d3320);

// ---- geometry helpers ------------------------------------------------------------------

// Give a geometry one colour per vertex. `shade(x, y, z)` returns a factor
// (0..1) to darken individual vertices (used for the crown "ambient occlusion").
function colored(geo, color, shade = null, dark = null) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const p = g.attributes.position, n = p.count, c = new Float32Array(n * 3);
  const tmp = new THREE.Color();
  for (let i = 0; i < n; i++) {
    tmp.copy(color);
    if (shade) tmp.lerp(dark, 1 - shade(p.getX(i), p.getY(i), p.getZ(i)));
    c.set([tmp.r, tmp.g, tmp.b], i * 3);
  }
  g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  g.deleteAttribute('uv');
  return g;
}

// Replace the normals of a crown piece by "direction from the crown centre"
// (point 1 in the header). `stretch` undoes a vertical stretching of the crown,
// so tall crowns (poplars, conifers) get the right normals too.
function crownNormals(g, cx, cy, cz, stretch = 1) {
  const p = g.attributes.position, n = g.attributes.normal, v = new THREE.Vector3(), real = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.set(p.getX(i) - cx, (p.getY(i) - cy) / stretch, p.getZ(i) - cz).normalize();
    // blend a little of the real normal back in, so the shape stays readable
    v.lerp(real.set(n.getX(i), n.getY(i), n.getZ(i)), 0.25).normalize();
    n.setXYZ(i, v.x, v.y, v.z);
  }
  return g;
}

// A lumpy sphere: an icosahedron whose vertices are pushed in and out by a
// smooth random pattern (so each lump of leaves is irregular).
function lump(r, x, y, z, seed, detail = 1) {
  const g = new THREE.IcosahedronGeometry(r, detail);
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const px = p.getX(i), py = p.getY(i), pz = p.getZ(i);
    const k = 1 + 0.14 * Math.sin(px * 19 + seed) * Math.cos(py * 15 + seed * 2.3) + 0.06 * Math.sin(pz * 31 + seed * 5.1);
    p.setXYZ(i, px * k + x, py * k * 0.88 + y, pz * k + z);
  }
  return g.index ? g.toNonIndexed() : g; // (icosahedrons are already non-indexed)
}

// One tier of a conifer: a cone whose bottom edge is ragged and droops a little,
// like real branches (instead of a perfectly round cone).
function tier(r, h, y, segments, seed, rows = 2) {
  const g = new THREE.ConeGeometry(r, h, segments, rows, true).translate(0, y + h / 2, 0);
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const px = p.getX(i), py = p.getY(i), pz = p.getZ(i);
    const ring = Math.hypot(px, pz) / r; // 1 at the bottom edge, 0 at the tip
    if (ring > 0.6) {
      const a = Math.atan2(pz, px);
      const jag = 1 + 0.16 * Math.sin(a * 5 + seed) + 0.08 * Math.sin(a * 11 + seed * 3);
      p.setXYZ(i, px * jag, py - 0.05 * ring * (jag - 0.8), pz * jag); // ragged, drooping tips
    }
  }
  return g.toNonIndexed();
}

// The trunk: a tapered cylinder from 0.1 units BELOW the ground (the "root")
// up to `top`. With trees 8-25 m tall, 0.1 units = 0.8-2.5 m into the ground.
function trunk(rBottom, rTop, top, segments = 6) {
  const h = top + 0.1;
  return colored(new THREE.CylinderGeometry(rTop, rBottom, h, segments).translate(0, h / 2 - 0.1, 0), TRUNK);
}

// Build a broadleaf crown from several lumps; colours and normals as explained above.
// stretch > 1 for tall narrow crowns (poplars).
function broadCrown(lumps, cx, cy, cz, radius, detail, stretch = 1) {
  const shade = (x, y, z) => {
    // 0 = deep inside/below the crown (dark), 1 = outer top (light)
    const out = Math.min(Math.hypot(x - cx, (y - cy) / stretch, z - cz) / radius, 1);
    const up = THREE.MathUtils.clamp((y - (cy - radius * stretch)) / (2 * radius * stretch), 0, 1);
    return 0.25 + 0.75 * Math.min(1, out * 0.6 + up * 0.55);
  };
  return lumps.map(([r, x, y, z, seed]) => crownNormals(colored(lump(r, x, y, z, seed, detail), LEAF, shade, LEAF_DARK), cx, cy, cz, stretch));
}

function coniferCrown(tiers, bottom, top, radius) {
  const cy = (bottom + top) / 2, stretch = (top - bottom) / (2 * radius);
  const shade = (x, y, z) => {
    const out = Math.min(Math.hypot(x, z) / radius, 1);
    const up = THREE.MathUtils.clamp((y - bottom) / (top - bottom), 0, 1);
    return 0.3 + 0.7 * Math.min(1, out * 0.55 + up * 0.5);
  };
  return tiers.map((t) => crownNormals(colored(t, NEEDLE, shade, NEEDLE_DARK), 0, cy, 0, stretch));
}

/** unit-height tree geometries (ground at y = 0, top at y = 1) */
// 4 species, each in 3 levels of detail (near, far, very far):
//   0 round broadleaf   1 tall poplar   2 fir   3 slim spruce
function treeGeometries() {
  // ---- 0: round broadleaf: a trunk, two short branches and a crown of 7 lumps
  const branch = (dx, dz) => colored(new THREE.CylinderGeometry(0.012, 0.02, 0.22, 4)
    .rotateZ(-dx * 0.9).rotateX(dz * 0.9).translate(dx * 0.07, 0.42, dz * 0.07), TRUNK);
  const roundLumps = [
    [0.24, 0, 0.66, 0, 1], [0.19, 0.15, 0.6, 0.06, 2], [0.19, -0.14, 0.58, -0.07, 3], [0.17, 0.03, 0.82, -0.1, 4],
    [0.16, -0.06, 0.8, 0.13, 5], [0.15, 0.1, 0.5, -0.14, 6], [0.15, -0.08, 0.5, 0.15, 7],
  ];
  const round = mergeGeometries([trunk(0.05, 0.03, 0.5), branch(1, 0.3), branch(-0.7, -0.6),
    ...broadCrown(roundLumps, 0, 0.66, 0, 0.36, 1)]);
  // (the "far" models must stay light: in a forest, tens of thousands are drawn)
  const roundFar = mergeGeometries([trunk(0.05, 0.03, 0.45, 3),
    ...broadCrown([[0.33, 0, 0.68, 0, 1]], 0, 0.66, 0, 0.36, 0)]);

  // ---- 1: poplar: narrow and tall, 5 stacked lumps
  const poplarLumps = [[0.12, 0, 0.32, 0, 4], [0.14, 0.02, 0.46, 0.01, 5], [0.14, -0.02, 0.6, 0, 6],
    [0.12, 0.01, 0.74, -0.01, 8], [0.08, 0, 0.88, 0.01, 9]];
  const poplar = mergeGeometries([trunk(0.035, 0.02, 0.35, 5), ...broadCrown(poplarLumps, 0, 0.6, 0, 0.14, 1, 2.2)]);
  const poplarFar = mergeGeometries([trunk(0.03, 0.02, 0.3, 3),
    ...broadCrown([[0.15, 0, 0.6, 0, 4]], 0, 0.6, 0, 0.14, 0, 2.2).map((g) => g.scale(1, 2.2, 1).translate(0, -0.72, 0))]);

  // ---- 2: fir: 5 broad ragged tiers
  const firTiers = [0, 1, 2, 3, 4].map((k) => tier(0.27 - k * 0.045, 0.3, 0.16 + k * 0.155, 9, k * 1.7));
  const fir = mergeGeometries([trunk(0.04, 0.02, 0.3, 5), ...coniferCrown(firTiers, 0.16, 1, 0.27)]);
  const firFar = mergeGeometries([...coniferCrown([tier(0.25, 0.85, 0.15, 6, 1, 1)], 0.15, 1, 0.25)]);

  // ---- 3: spruce: slim, 6 narrow tiers
  const spruceTiers = [0, 1, 2, 3, 4, 5].map((k) => tier(0.17 - k * 0.024, 0.24, 0.12 + k * 0.14, 8, k * 2.3));
  const spruce = mergeGeometries([trunk(0.03, 0.015, 0.25, 5), ...coniferCrown(spruceTiers, 0.12, 1, 0.17)]);
  const spruceFar = mergeGeometries([...coniferCrown([tier(0.16, 0.88, 0.12, 5, 1, 1)], 0.12, 1, 0.16)]);

  // very far: a 4-sided pyramid (4 triangles), coloured like the crown
  const tiny = (r, col) => colored(new THREE.ConeGeometry(r, 0.85, 4, 1, true).translate(0, 0.55, 0), col);
  return [
    [round, roundFar, tiny(0.3, LEAF)],
    [poplar, poplarFar, tiny(0.15, LEAF)],
    [fir, firFar, tiny(0.22, NEEDLE)],
    [spruce, spruceFar, tiny(0.15, NEEDLE)],
  ];
}

// LOD = "level of detail": detailed trees within 450 m, simpler ones up to
// 1.8 km, tiny pyramids up to 12 km (so forests don't end abruptly), nothing beyond.
const FAR = VIEW_LIMIT || 12000; // phones: nothing beyond the limited view (device.js)
let NEAR = 450, MID = 1800;
/** Low quality swaps to the simpler trees closer to the camera (main.js, setupComposer). */
export function setTreeRange(low) { NEAR = low ? 270 : 450; MID = low ? 1100 : 1800; }
const _c = new THREE.Vector3();
/** call every frame: LOD swap + distance culling per chunk */
export function updateTrees(group, camera) {
  for (const im of group.children) {
    const d = _c.copy(im.userData.center).distanceTo(camera.position);
    im.visible = d < FAR + 400;
    const g = im.userData.geos[d < NEAR ? 0 : d < MID ? 1 : 2];
    if (im.geometry !== g) im.geometry = g;
    // Only trees within ~1 km cast sharp shadows: further away a single tree is smaller
    // than a pixel of the shadow map, and drawing them into it would cost a lot.
    im.castShadow = d < 1000;
  }
}

/**
 * The tree material's shader, extended in two places:
 *  - vertex shader: WIND. Each tree bends a little, more at the top than at the
 *    bottom (height squared), with a speed and phase that depend on the tree's
 *    position, so neighbours don't move in sync.
 *  - fragment shader: LEAF CLUMPS. A noise texture, read at the world position,
 *    darkens and lightens patches of about 1.5 m, so the crown looks made of
 *    clusters of leaves. Only where the colour is green (not on trunks).
 */
function addTreeShader(mat, time, noise) {
  mat.onBeforeCompile = (s) => {
    s.uniforms.uTime = time;
    s.uniforms.uNoise = { value: noise };
    s.vertexShader = s.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nvarying vec3 vTreeWP;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        #ifdef USE_INSTANCING
          vec2 treePos = instanceMatrix[3].xz;                // this tree's position in the world
          float phase = treePos.x * 0.05 + treePos.y * 0.07;
          float sway = (sin(uTime * 1.4 + phase) + 0.4 * sin(uTime * 2.9 + phase * 1.7)) * 0.022;
          float bend = max(transformed.y, 0.0) * max(transformed.y, 0.0); // 0 at the foot, 1 at the top
          transformed.x += sway * bend;
          transformed.z += sway * bend * 0.6;
        #endif`)
      .replace('#include <project_vertex>', `#include <project_vertex>
        #ifdef USE_INSTANCING
          vTreeWP = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz; // world position of this vertex
        #else
          vTreeWP = (modelMatrix * vec4(transformed, 1.0)).xyz;
        #endif`);
    s.fragmentShader = s.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform sampler2D uNoise;\nvarying vec3 vTreeWP;')
      .replace('#include <color_fragment>', `#include <color_fragment>
        {
          // how "green" this pixel is: 1 on leaves, 0 on the brown trunk
          float leafy = smoothstep(0.0, 0.05, diffuseColor.g - diffuseColor.r);
          // two noise lookups at different scales, on two different projections
          float n1 = texture2D(uNoise, vTreeWP.xz / 1.6 + vTreeWP.y * 0.31).r;
          float n2 = texture2D(uNoise, vTreeWP.xy / 0.9 + vTreeWP.z * 0.17).r;
          float clumps = 0.72 + 0.55 * smoothstep(0.35, 0.75, n1 * 0.6 + n2 * 0.4);
          diffuseColor.rgb *= mix(1.0, clumps, leafy);
        }`);
  };
  mat.customProgramCacheKey = () => 'cf-trees-v2';
}

/**
 * trees.bin.gz (see build_city.py): uint32 n, then n int16 x, n int16 z (both in
 * steps of 25 cm), n uint8 heights (steps of 10 cm), n uint8 types
 * (0 = broadleaf, 1 = conifer). Returns the older, simpler layout: 5 floats per
 * tree [x, y, z, height, type], with y = the ground height from heightAt.
 */
function unpackTrees(buf, heightAt) {
  const n = new Uint32Array(buf, 0, 1)[0];
  // slice() copies the bytes, so each typed array starts at a properly aligned position
  const xs = new Int16Array(buf.slice(4, 4 + 2 * n)), zs = new Int16Array(buf.slice(4 + 2 * n, 4 + 4 * n));
  const hs = new Uint8Array(buf, 4 + 4 * n, n), ts = new Uint8Array(buf, 4 + 5 * n, n);
  const a = new Float32Array(5 * n);
  for (let i = 0; i < n; i++) {
    const x = xs[i] * 0.25, z = zs[i] * 0.25;
    a.set([x, heightAt ? heightAt(x, z) : 0, z, hs[i] * 0.1, ts[i]], 5 * i);
  }
  return a;
}

/** trees.bin.gz -> chunked InstancedMeshes */
// We pick a variant per tree, group trees per 500 m chunk and variant, and
// create one InstancedMesh per group.
//   time     = the shared clock uniform (wind)
//   noise    = the noise texture (leaf clumps)
//   heightAt = height of the terrain as drawn (terrain.js), so trees stand ON it
export function buildTrees(buf, meta, time, noise, heightAt) {
  const a = unpackTrees(buf, heightAt);
  const n = a.length / 5;
  const group = new THREE.Group();
  if (!n) return group;
  const geos = treeGeometries();
  // no flatShading any more: the crown normals give the soft look
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0 });
  if (time) addTreeShader(mat, time, noise);
  const size = 500, R = meta.rect;
  // classic shader trick for a cheap pseudo-random number (0..1) from an index
  const rand = (i, k) => { const v = Math.sin(i * 12.9898 + k * 78.233) * 43758.5453; return v - Math.floor(v); };
  const buckets = new Map();
  for (let i = 0; i < n; i++) {
    // variant: broadleaf -> round (75%) or poplar; conifer -> fir (65%) or spruce
    const variant = a[5 * i + 4] ? (rand(i, 1) < 0.65 ? 2 : 3) : (rand(i, 1) < 0.75 ? 0 : 1);
    // group key = 'chunkX_chunkZ_variant'
    const key = `${Math.floor((a[5 * i] - R.x0) / size)}_${Math.floor((a[5 * i + 2] - R.z0) / size)}_${variant}`;
    let b = buckets.get(key);
    if (!b) buckets.set(key, (b = []));
    b.push(i);
  }
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(),
    s = new THREE.Vector3(), p = new THREE.Vector3(), col = new THREE.Color();
  for (const [key, ids] of buckets) {
    const variant = +key.split('_')[2], conifer = variant >= 2;
    const im = new THREE.InstancedMesh(geos[variant][0], mat, ids.length);
    im.userData.geos = geos[variant];
    const cx = Math.floor((a[5 * ids[0]] - R.x0) / size), cz = Math.floor((a[5 * ids[0] + 2] - R.z0) / size);
    im.userData.center = new THREE.Vector3(R.x0 + (cx + 0.5) * size, a[5 * ids[0] + 1], R.z0 + (cz + 0.5) * size);
    ids.forEach((i, k) => {
      const h = a[5 * i + 3], r = rand(i, 0);
      const x = a[5 * i], z = a[5 * i + 2];
      // ground height: the terrain as drawn (fallback: the value from the file)
      const y = heightAt ? heightAt(x, z) : a[5 * i + 1];
      // size: width and depth a bit different (crowns aren't perfectly round)
      const w = h * (conifer ? 0.85 + 0.3 * r : 0.8 + 0.5 * r);
      s.set(w * (0.9 + 0.2 * rand(i, 5)), h, w * (0.9 + 0.2 * rand(i, 6)));
      // rotation: random around the vertical axis + a small lean (up to ~4 degrees)
      e.set((rand(i, 7) - 0.5) * 0.14, r * Math.PI * 2, (rand(i, 8) - 0.5) * 0.14, 'YXZ');
      q.setFromEuler(e);
      p.set(x, y - 0.15, z);
      // matrix = position + rotation + scale
      im.setMatrixAt(k, m4.compose(p, q, s));
      // Instance colour multiplies the model's colours: mostly small variations of
      // green, but ~12% of broadleaf trees get (muted) autumn colours (yellow, orange, red).
      const c = rand(i, 2);
      if (!conifer && c < 0.12) {
        const autumn = [[1.5, 1.25, 0.55], [1.65, 1.0, 0.45], [1.4, 0.78, 0.45], [1.25, 1.15, 0.6]][Math.floor(c / 0.12 * 4)];
        col.setRGB(...autumn);
      } else {
        col.setRGB(0.8 + 0.35 * r, 0.85 + 0.3 * rand(i, 3), 0.72 + 0.25 * rand(i, 4));
      }
      im.setColorAt(k, col);
    });
    im.castShadow = true;
    im.receiveShadow = true;
    im.computeBoundingSphere();
    group.add(im);
  }
  return group;
}
