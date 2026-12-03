import * as THREE from 'three';
import { touchOnly } from '../device.js';

// Adds fine detail to the ground: the ground.jpg texture is only 2 m per
// pixel, which looks blurry close up. We multiply it by a noise texture
// sampled at two scales (7 m and 53 m) using the world position.
//
// Other features can plug their own code into this shader as "parts" (an array
// of objects { key, uniforms, header, before, after }):
//   header - GLSL declarations (uniforms, helper functions)
//   before - runs right after the ground texture is read, before the noise
//            (roads.js swaps in the road-free ground here, groundDetailPart adds detail)
//   after  - runs at the very end (roads.js paints the sharp roads on top here)
// The order of the parts in the array is the order their code runs.
// uPatch: the square where the fine terrain patch is drawn (x0, z0, x1, z1, see
// buildTerrain). The coarse mesh (attribute aFine = 0) leaves that square out.
const uPatch = { value: new THREE.Vector4(0, 0, 0, 0) };

function patchDetail(mat, noise, scale, parts = []) {
  mat.onBeforeCompile = (s) => {
    s.uniforms.uNoise = { value: noise };
    s.uniforms.uPatch = uPatch;
    for (const p of parts) Object.assign(s.uniforms, p.uniforms); // shared objects: later .value changes reach the shader
    s.vertexShader = s.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWP; attribute float aFine; varying float vFine;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvWP = (modelMatrix * vec4(transformed,1.0)).xyz; vFine = aFine;');
    s.fragmentShader = s.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWP; uniform sampler2D uNoise; varying float vFine; uniform vec4 uPatch;\n'
        + parts.map((p) => p.header || '').join('\n'))
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
        // coarse terrain under the fine patch: not drawn
        ${scale === 1 ? 'if (vFine < 0.5 && vWP.x > uPatch.x && vWP.x < uPatch.z && vWP.z > uPatch.y && vWP.z < uPatch.w) discard;' : ''}`)
      .replace('#include <map_fragment>', `#include <map_fragment>
        ${parts.map((p) => p.before || '').join('\n')}
        float d1 = texture2D(uNoise, vWP.xz / ${(7 * scale).toFixed(1)}).r;
        float d2 = texture2D(uNoise, vWP.xz / ${(53 * scale).toFixed(1)}).r;
        diffuseColor.rgb *= 0.80 + 0.22 * d1 + 0.18 * d2;
        ${parts.map((p) => p.after || '').join('\n')}`);
  };
  mat.customProgramCacheKey = () => 'cf-detail-' + scale + parts.map((p) => '-' + p.key).join('');
  mat.needsUpdate = true;
}

/** Add parts (sharp roads, ground detail...) to a city terrain material, before its first use. */
export function setTerrainParts(mat, noise, parts) {
  patchDetail(mat, noise, 1, parts);
}

/**
 * Ground detail part: near the camera, small repeating textures (grass blades,
 * paving slabs, leaf litter) are blended over the ground according to the
 * weights in ground_detail.jpg (red = grass, green = paving, blue = forest floor).
 * The detail fades out with distance (beyond ~450 m it would only shimmer).
 */
export function groundDetailPart(weightsTex, tex) {
  return {
    key: 'gdetail',
    uniforms: {
      uDetailW: { value: weightsTex },
      uDGrass: { value: tex.grass }, uDPave: { value: tex.paving }, uDForest: { value: tex.forest },
    },
    header: 'uniform sampler2D uDetailW, uDGrass, uDPave, uDForest;',
    before: `{
      vec3 w = texture2D(uDetailW, vMapUv).rgb;  // how much of each kind of ground (0..1)
      float fade = 1.0 - smoothstep(60.0, 450.0, length(vViewPosition)); // vViewPosition = position seen from the camera
      if (fade > 0.0) {
        vec2 p = vWP.xz / 3.0; // the detail textures repeat every 3 m
        // the textures are grey around 0.5: times 2 gives a factor around 1.0
        vec3 m = vec3(1.0 - min(w.r + w.g + w.b, 1.0))
               + texture2D(uDGrass, p).rgb * 2.0 * w.r
               + texture2D(uDPave, p).rgb * 2.0 * w.g
               + texture2D(uDForest, p).rgb * 2.0 * w.b;
        diffuseColor.rgb *= mix(vec3(1.0), m, fade);
      }
    }`,
  };
}

/** City terrain from the 4 m height field, plus a skirt to hide cracks against the far terrain. */
// The terrain is a big grid of vertices: one per height-field cell (or every
// `step` cells for big cities, to stay around 1100 x 1100 vertices max).
// Each square of 4 vertices becomes 2 triangles.
//
// Big cities (step > 1: Lausanne, Zurich, Geneva... 12 m triangles) also get a
// FINE PATCH: the full 4 m grid on a square of PATCH cells around the camera,
// moved along as you fly. Without it, where a road runs through a cutting the
// 12 m triangles reach from the road up to the top of the bank, and the road
// painted on them climbs the slope in teeth. The coarse mesh is not drawn
// inside the patch (shader above); the patch's border follows the coarse mesh
// exactly, so no crack shows.
// Phones (device.js) get a patch half as wide: a quarter of the work each time
// it moves, which otherwise makes fast flights stutter there.
const PATCH = touchOnly ? 160 : 320;      // cells (1280 m, 640 m on phones); a multiple of every step used
const PATCH_MOVE = touchOnly ? 80 : 160;  // m: re-centre the patch when the camera is this far from its centre

export function buildTerrain(meta, hf, groundTex, noise) {
  const { cols, rows, res, x0, z0 } = hf;
  const step = Math.max(1, Math.ceil(Math.max(cols, rows) / 1100));
  const nc = Math.floor((cols - 1) / step) + 1, nr = Math.floor((rows - 1) / step) + 1;
  const R = meta.rect, W = R.x1 - R.x0, H = R.z1 - R.z0;
  const pos = new Float32Array(nc * nr * 3), uv = new Float32Array(nc * nr * 2);
  for (let i = 0; i < nr; i++) for (let j = 0; j < nc; j++) {
    const k = i * nc + j, x = x0 + j * step * res, z = z0 + i * step * res;
    pos[3 * k] = x; pos[3 * k + 1] = hf.at(i * step, j * step); pos[3 * k + 2] = z;
    // uv = where this vertex reads the ground texture (0..1 across the whole city)
    uv[2 * k] = (x - R.x0) / W; uv[2 * k + 1] = 1 - (z - R.z0) / H;
  }
  const idx = new Uint32Array((nc - 1) * (nr - 1) * 6);
  let o = 0;
  for (let i = 0; i < nr - 1; i++) for (let j = 0; j < nc - 1; j++) {
    // a b / c d = the 4 corners of one grid square; triangles (a,b,c) and (c,b,d)
    const a = i * nc + j, b = a + nc, c = a + 1, d = b + 1;
    idx[o++] = a; idx[o++] = b; idx[o++] = c; idx[o++] = c; idx[o++] = b; idx[o++] = d;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setAttribute('aFine', new THREE.BufferAttribute(new Float32Array(nc * nr), 1)); // 0: coarse
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.computeVertexNormals();
  // computeVertexNormals (above): which way each vertex faces, needed for lighting
  // (slopes facing the sun are brighter).

  groundTex.colorSpace = THREE.SRGBColorSpace;
  // anisotropic filtering keeps the ground sharp when seen at a low angle
  groundTex.anisotropy = 8;
  const mat = new THREE.MeshStandardMaterial({ map: groundTex, roughness: 0.96, metalness: 0 });
  patchDetail(mat, noise, 1);
  // The mesh is cut into square TILES of TILE x TILE grid squares. They all
  // share the same vertices (position, uv, normal); each tile only has its own
  // list of triangles (index) and its own bounding sphere. three.js then skips
  // the tiles outside the camera's view ("frustum culling"), including those
  // beyond the camera's far distance: on phones (short view, device.js) most
  // of the city's ground is not drawn at all.
  const mesh = new THREE.Group();
  const TILE = 128;
  for (let ti = 0; ti < nr - 1; ti += TILE) for (let tj = 0; tj < nc - 1; tj += TILE) {
    const i1 = Math.min(ti + TILE, nr - 1), j1 = Math.min(tj + TILE, nc - 1);
    const tidx = new Uint32Array((i1 - ti) * (j1 - tj) * 6);
    let lo = Infinity, hi = -Infinity, t = 0;
    for (let i = ti; i < i1; i++) {
      // the rows of the full index are in the same order: copy this tile's part of each row
      tidx.set(idx.subarray((i * (nc - 1) + tj) * 6, (i * (nc - 1) + j1) * 6), t);
      t += (j1 - tj) * 6;
      for (let j = tj; j <= j1; j++) { const y = pos[3 * (i * nc + j) + 1]; if (y < lo) lo = y; if (y > hi) hi = y; }
    }
    const tg = new THREE.BufferGeometry();
    for (const name of ['position', 'uv', 'normal', 'aFine']) tg.setAttribute(name, g.attributes[name]);
    tg.setIndex(new THREE.BufferAttribute(tidx, 1));
    const ax = x0 + tj * step * res, bx = x0 + j1 * step * res, az = z0 + ti * step * res, bz = z0 + i1 * step * res;
    const box = new THREE.Box3(new THREE.Vector3(ax, lo, az), new THREE.Vector3(bx, hi, bz));
    tg.boundingBox = box;
    tg.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
    const tile = new THREE.Mesh(tg, mat);
    tile.receiveShadow = true;
    tile.matrixAutoUpdate = false;
    mesh.add(tile);
  }

  // The far terrain is lowered under the city, so this 'curtain' hides the gap at the city's edge.
  // skirt: vertical strip along the border, down 80 m
  const ring = [];
  for (let j = 0; j < nc; j++) ring.push([0, j]);
  for (let i = 1; i < nr; i++) ring.push([i, nc - 1]);
  for (let j = nc - 2; j >= 0; j--) ring.push([nr - 1, j]);
  for (let i = nr - 2; i > 0; i--) ring.push([i, 0]);
  ring.push(ring[0]);
  const sp = new Float32Array(ring.length * 6), suv = new Float32Array(ring.length * 4);
  ring.forEach(([i, j], n) => {
    const k = i * nc + j;
    sp.set([pos[3 * k], pos[3 * k + 1], pos[3 * k + 2], pos[3 * k], pos[3 * k + 1] - 80, pos[3 * k + 2]], n * 6);
    suv.set([uv[2 * k], uv[2 * k + 1], uv[2 * k], uv[2 * k + 1]], n * 4);
  });
  const si = [];
  for (let n = 0; n < ring.length - 1; n++) { const a = 2 * n; si.push(a, a + 1, a + 2, a + 2, a + 1, a + 3); }
  const sg = new THREE.BufferGeometry();
  sg.setAttribute('position', new THREE.BufferAttribute(sp, 3));
  sg.setAttribute('uv', new THREE.BufferAttribute(suv, 2));
  sg.setIndex(si);
  sg.computeVertexNormals();
  const skirt = new THREE.Mesh(sg, new THREE.MeshStandardMaterial({ map: groundTex, roughness: 1, side: THREE.DoubleSide, color: 0x9a9a9a }));
  skirt.matrixAutoUpdate = false;

  const coarseAt = makeMeshHeight(hf, step, nc, nr);
  uPatch.value.set(0, 0, 0, 0);
  if (step === 1) return { mesh, material: mat, skirt, fine: null, update() {}, heightAt: coarseAt };
  const fine = finePatch(hf, step, nc, nr, coarseAt, R, mat);
  // Near the camera the fine patch is drawn: things standing on the ground use
  // the 4 m grid. Far away they may be up to a metre off the coarse mesh: invisible from there.
  return { mesh, material: mat, skirt, fine: fine.mesh, update: fine.update, heightAt: makeMeshHeight(hf, 1, hf.cols, hf.rows) };
}

/** The fine 4 m terrain patch around the camera (see PATCH above). */
function finePatch(hf, step, nc, nr, coarseAt, R, mat) {
  const n = PATCH + 1, W = R.x1 - R.x0, H = R.z1 - R.z0;
  const pos = new Float32Array(n * n * 3), uv = new Float32Array(n * n * 2), fineA = new Float32Array(n * n).fill(1);
  const idx = new Uint32Array(PATCH * PATCH * 6);
  let o = 0;
  for (let i = 0; i < PATCH; i++) for (let j = 0; j < PATCH; j++) {
    const a = i * n + j, b = a + n, c = a + 1, d = b + 1; // the same 2 triangles per square as the coarse mesh
    idx[o++] = a; idx[o++] = b; idx[o++] = c; idx[o++] = c; idx[o++] = b; idx[o++] = d;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setAttribute('aFine', new THREE.BufferAttribute(fineA, 1));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  const mesh = new THREE.Mesh(g, mat); // the same material: roads, ground detail and shadows apply
  mesh.receiveShadow = true;
  mesh.matrixAutoUpdate = false;
  mesh.visible = false;
  let ci = -1, cj = -1; // first cell of the patch: a multiple of step, so its border runs along coarse vertices
  const update = (camera) => {
    const p = camera.position;
    const cx = hf.x0 + (cj + PATCH / 2) * hf.res, cz = hf.z0 + (ci + PATCH / 2) * hf.res;
    if (ci >= 0 && Math.hypot(p.x - cx, p.z - cz) < PATCH_MOVE) return;
    const maxI = Math.floor(((nr - 1) * step - PATCH) / step) * step, maxJ = Math.floor(((nc - 1) * step - PATCH) / step) * step;
    if (maxI < 0 || maxJ < 0) return; // city smaller than the patch
    ci = Math.min(Math.max(Math.round(((p.z - hf.z0) / hf.res - PATCH / 2) / step) * step, 0), maxI);
    cj = Math.min(Math.max(Math.round(((p.x - hf.x0) / hf.res - PATCH / 2) / step) * step, 0), maxJ);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const k = i * n + j, x = hf.x0 + (cj + j) * hf.res, z = hf.z0 + (ci + i) * hf.res;
      const border = i === 0 || j === 0 || i === n - 1 || j === n - 1;
      pos[3 * k] = x; pos[3 * k + 2] = z;
      // the border takes the coarse mesh's height, so both meet without a crack
      pos[3 * k + 1] = border ? coarseAt(x, z) : hf.at(ci + i, cj + j);
      uv[2 * k] = (x - R.x0) / W; uv[2 * k + 1] = 1 - (z - R.z0) / H;
    }
    g.attributes.position.needsUpdate = true;
    g.attributes.uv.needsUpdate = true;
    g.computeVertexNormals();
    g.computeBoundingSphere();
    uPatch.value.set(hf.x0 + cj * hf.res, hf.z0 + ci * hf.res, hf.x0 + (cj + PATCH) * hf.res, hf.z0 + (ci + PATCH) * hf.res);
    mesh.visible = true;
  };
  return { mesh, update };
}

/**
 * Height of the terrain EXACTLY as drawn. For big cities the mesh uses only every
 * `step`-th grid point, so between those points the drawn ground is a flat
 * triangle, which can be a metre or more above or below the detailed 4 m grid.
 * Things standing on the ground (trees, lamps, cars) must use this height,
 * otherwise they float or sink. Each grid square is cut into the same 2 triangles
 * as in the index buffer above: (a, b, c) and (c, b, d).
 */
function makeMeshHeight(hf, step, nc, nr) {
  const cell = hf.res * step;
  return (x, z) => {
    let fj = (x - hf.x0) / cell, fi = (z - hf.z0) / cell;
    fj = Math.min(Math.max(fj, 0), nc - 1.0001); fi = Math.min(Math.max(fi, 0), nr - 1.0001);
    const j = Math.floor(fj), i = Math.floor(fi), u = fj - j, v = fi - i;
    const H = (ii, jj) => hf.at(ii * step, jj * step); // height of a mesh vertex
    const a = H(i, j), b = H(i + 1, j), c = H(i, j + 1), d = H(i + 1, j + 1);
    // a = (i, j), b = one row further, c = one column further, d = both
    return u + v <= 1 ? a + (c - a) * u + (b - a) * v : d + (b - d) * (1 - u) + (c - d) * (1 - v);
  };
}

/** Surrounding low-res terrain (~40 km) for the horizon, textured with a stylised colour map. */
// Same idea at a much coarser scale: 150 m cells over 80 km, for the horizon.
export function buildFar(meta, buf, tex, noise) {
  const f = meta.far, n = f.n, q = new Uint16Array(buf);
  const pos = new Float32Array(n * n * 3), uv = new Float32Array(n * n * 2);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const k = i * n + j;
    pos[3 * k] = -f.half + j * f.step;
    pos[3 * k + 1] = f.hmin + q[k] * f.hscale;
    pos[3 * k + 2] = -f.half + i * f.step;
    uv[2 * k] = j / (n - 1); uv[2 * k + 1] = 1 - i / (n - 1);
  }
  const idx = new Uint32Array((n - 1) * (n - 1) * 6);
  let o = 0;
  for (let i = 0; i < n - 1; i++) for (let j = 0; j < n - 1; j++) {
    const a = i * n + j, b = a + n, c = a + 1, d = b + 1;
    idx[o++] = a; idx[o++] = b; idx[o++] = c; idx[o++] = c; idx[o++] = b; idx[o++] = d;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.computeVertexNormals();
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  const mat = new THREE.MeshStandardMaterial({ map: tex, roughness: 1, metalness: 0 });
  patchDetail(mat, noise, 6);
  const mesh = new THREE.Mesh(g, mat);
  mesh.matrixAutoUpdate = false;
  mesh.receiveShadow = false;
  return mesh;
}
