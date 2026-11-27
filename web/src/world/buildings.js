import * as THREE from 'three';
import { hexLinear, hash01 } from '../data.js';
import { FACADE } from './textures.js';

// Buildings arrive per 500 m chunk. Each building is an array:
//   [rings, base, top, wallColour, roofVerts, roofTris, roofColour, facadeStyle, details]
// Walls are extruded here (indexed quads); roofs and details (eaves, gables,
// dormers, chimneys, parapets) were built by the pipeline (build_city.py).

// Materials decide how surfaces look. MeshStandardMaterial is three.js'
// physically based material (reacts to sun, sky light, shadows).
// vertexColors: each vertex carries its own colour (the building's plaster
// colour), multiplied with the facade texture.
export function createBuildingMaterials(tex, shared) {
  const walls = new THREE.MeshStandardMaterial({
    vertexColors: true, map: tex.map, emissiveMap: tex.emissive, emissive: 0xffd9a0,
    // emissive = light the surface gives off itself: the lit windows at night (intensity set by the time of day)
    emissiveIntensity: 0, roughness: 0.92, metalness: 0,
    // Draw walls from both sides. The real swissBUILDINGS3D walls (detailed.js) are not
    // always turned outwards (e.g. the stepped facades of Basel's Roche Tower), and a
    // one-sided face seen from behind is simply skipped by the graphics card: a hole.
    // With DoubleSide, three.js lights each side correctly by itself.
    side: THREE.DoubleSide,
  });
  // onBeforeCompile lets us edit the GLSL shader code three.js generates for
  // this material, by replacing some of its "#include <...>" chunks with our own code.
  walls.onBeforeCompile = (s) => {
    const N = FACADE.styles.toFixed(1);
    // vertex shader: pass the per-building facade style (attribute "fstyle") to the fragment shader
    s.vertexShader = s.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float fstyle;\nvarying float vStyle;')
      .replace('#include <uv_vertex>', '#include <uv_vertex>\nvStyle = fstyle;');
    s.fragmentShader = s.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vStyle;')
      .replace('#include <map_fragment>', `
        // Each facade style has 4 rows: 1 ground floor (bottom) + 3 upper floors.
        // We remap the vertical texture coordinate so the ground floor appears only
        // once and the 3 upper rows repeat for every higher floor.
        vec2 fuv = vMapUv;
        float fl = fuv.y * 4.0;
        // (clamped a few pixels inside the rows: the texture filter, especially on the
        // smaller "mipmap" copies used from far away, must never pick up the
        // ground-floor row where the upper floors repeat, or thin lines appear)
        if (fl >= 1.0) fl = clamp(1.0 + mod(fl - 1.0, 3.0), 1.02, 3.98);
        else fl = min(fl, 0.98);
        // The texture is an "atlas": the ${N} styles are stacked vertically, style 0
        // at the top. Move into this building's style block, and stay half a texel
        // away from its edges so the neighbouring style never bleeds in.
        float lo = (${N} - 1.0 - vStyle) / ${N};
        fuv.y = clamp(lo + fl / 4.0 / ${N}, lo + 0.0004, lo + 1.0 / ${N} - 0.0004);
        // textureGrad with the ORIGINAL derivatives (scaled to the block height) avoids
        // a visible seam where our remapped coordinate jumps
        vec2 fdx = dFdx(vMapUv) * vec2(1.0, 1.0 / ${N}), fdy = dFdy(vMapUv) * vec2(1.0, 1.0 / ${N});
        diffuseColor *= textureGrad(map, fuv, fdx, fdy);`)
      .replace('#include <emissivemap_fragment>', `
        totalEmissiveRadiance *= textureGrad(emissiveMap, fuv, fdx, fdy).rgb;
        // The lit windows in the texture repeat, so every building would show the
        // same pattern. Switch each window on or off at random: its "cell" (column,
        // floor) and the building's style give a stable random number ("hash").
        vec2 cell = floor(vMapUv * vec2(4.0, 4.0)) + vec2(vStyle * 17.0, 0.0);
        float rnd = fract(sin(dot(cell, vec2(12.9898, 78.233))) * 43758.5453);
        totalEmissiveRadiance *= step(0.35, rnd) * (0.6 + 0.8 * fract(rnd * 7.0)); // ~35% dark, others of varied brightness`);
  };
  // tells three.js this material has a custom shader (so it doesn't reuse a standard one)
  walls.customProgramCacheKey = () => 'cf-walls-atlas2';

  // DoubleSide: the real swissBUILDINGS3D roofs (detailed.js) have overhangs you can see from below
  const roofs = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.78, metalness: 0, side: THREE.DoubleSide });
  // Roof shader: pass the world position (vWP) and normal (vWN) from the vertex
  // to the fragment shader, then darken thin horizontal stripes on sloped
  // roofs to suggest rows of tiles, plus some noise so roofs aren't uniform.
  roofs.onBeforeCompile = (s) => {
    s.uniforms.uNoise = { value: shared.noise };
    s.vertexShader = s.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWP; varying vec3 vWN;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvWP = (modelMatrix * vec4(transformed,1.0)).xyz; vWN = normal;');
    s.fragmentShader = s.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWP; varying vec3 vWN; uniform sampler2D uNoise;')
      .replace('#include <map_fragment>', `
        // 1 on sloped roof faces, 0 on flat roofs (normal points up) AND on vertical
        // faces (gable walls, chimneys, dormer fronts), which should not get tiles
        float ny = abs(normalize(vWN).y);
        float pitched = smoothstep(0.985, 0.93, ny) * smoothstep(0.05, 0.3, ny);
        // repeats every 34 cm of height: one row of tiles
        float course = fract(vWP.y / 0.34);
        float tile = 0.80 + 0.20 * smoothstep(0.0, 0.18, course) * smoothstep(1.0, 0.7, course);
        float nz = texture2D(uNoise, vWP.xz / 9.0).r;
        diffuseColor.rgb *= mix(0.92 + 0.16 * nz, tile * (0.85 + 0.3 * nz), pitched);`);
  };
  roofs.customProgramCacheKey = () => 'cf-roofs';
  return { walls, roofs };
}

/** Build one chunk -> { walls: Mesh, roofs: Mesh } */
// Turn the buildings of one 500 m chunk into 2 meshes (walls + roofs).
// A mesh = geometry (vertex positions, normals, colours, texture coordinates,
// triangles) + material. Putting hundreds of buildings in ONE geometry means
// ONE draw call for the GPU instead of hundreds: the key to good performance.
// Ambient occlusion ("AO") for walls, computed once while building the chunk:
// how much of the sky a point at the foot (or the top) of a wall can see. We
// look at the surface heights (terrain + roofs) at 2, 5, 10 and 20 m in front of
// the wall: a tall building across a narrow street blocks a lot of sky, so the
// wall gets darker there; a wall facing a square stays bright. The two values
// become vertex colour factors, and the GPU blends them up the wall.
const AO_DIST = [2, 5, 10, 20];
function wallAO(surface, mx, mz, nx, nz, ground, top) {
  if (!surface) return [1, 1];
  let occBottom = 0, occTop = 0;
  for (const d of AO_DIST) {
    const x = mx + nx * d, z = mz + nz * d;
    const h = surface.inside(x, z) ? surface.sample(x, z) : ground;
    const eb = Math.max(0, h - ground) / d, et = Math.max(0, h - top) / d; // "steepness" of the obstacle
    occBottom += eb / (eb + 1); // 0 = open sky, towards 1 = blocked
    occTop += et / (et + 1);
  }
  return [1 - 0.55 * occBottom / AO_DIST.length, 1 - 0.55 * occTop / AO_DIST.length];
}

export function buildChunk(chunk, mats, floorH, surface = null) {
  const blds = chunk.b;
  // First count how much space we need, so we can allocate the arrays once (fast).
  let nq = 0, nr = 0;
  for (const b of blds) {
    for (const ring of b[0]) nq += ring.length / 2;
    nr += b[5].length; // roof: 3 indices per triangle = 3 vertices once expanded
    if (b[8]) nr += b[8][1].length * 3; // details: 3 vertices per triangle (one colour per triangle)
  }
  // walls: 4 verts per edge, 6 indices
  // wp positions, wn normals, wc colours (3 floats per vertex), wu texture coords (2 per vertex),
  // ws facade style (1 per vertex), wi triangle indices
  const wp = new Float32Array(nq * 12), wn = new Float32Array(nq * 12), wc = new Float32Array(nq * 12),
    wu = new Float32Array(nq * 8), ws = new Float32Array(nq * 4), wi = new Uint32Array(nq * 6);
  let v = 0, k = 0;
  // the facade texture covers texW metres (4 window bays) x texH metres (4 floors) of wall
  const bayW = FACADE.bayW, texH = FACADE.floors * floorH;
  for (let bi = 0; bi < blds.length; bi++) {
    const [rings, base, top, col] = blds[bi];
    const style = blds[bi][7] ?? 0; // older city data has no style: use the old-town facade
    const [cr, cg, cb] = hexLinear(col);
    // start each building at a different window column, so neighbours don't look identical
    let bays = Math.floor(hash01(bi * 7919 + chunk.cx * 31 + chunk.cz) * 4);
    // windows start at ground level (base sits ~1 m below ground)
    const gy = base + 1.0;
    for (const ring of rings) {
      const n = ring.length / 2;
      for (let e = 0; e < n; e++) {
        const ax = ring[2 * e], az = ring[2 * e + 1];
        const e2 = (e + 1) % n;
        const bx = ring[2 * e2], bz = ring[2 * e2 + 1];
        const dx = bx - ax, dz = bz - az, len = Math.hypot(dx, dz) || 1;
        // Each wall = one quad (4 vertices, 2 triangles) from point a to point b, from base to top.
        const nx = -dz / len, nz = dx / len; // outward for CCW (map) rings, see pipeline
        // Fit a WHOLE number of window columns on each wall (stretching them a
        // little), so windows are never cut in half at a corner. Walls shorter
        // than half a column get none: they show the plaster between two columns.
        // The texture coordinate u counts in "texture widths" (4 columns = 1.0).
        const nb = Math.round(len / bayW);
        const u0 = bays / FACADE.bays, u1 = (bays + nb) / FACADE.bays;
        bays += nb;
        const vb = (base - gy) / texH, vt = (top - gy) / texH;
        const p = v * 3, t = v * 2;
        wp.set([ax, base, az, bx, base, bz, bx, top, bz, ax, top, az], p);
        wn.set([nx, 0, nz, nx, 0, nz, nx, 0, nz, nx, 0, nz], p);
        // darker at the foot of walls in narrow streets (see wallAO above)
        const [aoB, aoT] = wallAO(surface, (ax + bx) / 2 + nx * 0.5, (az + bz) / 2 + nz * 0.5, nx, nz, gy, top);
        wc.set([cr * aoB, cg * aoB, cb * aoB, cr * aoB, cg * aoB, cb * aoB, cr * aoT, cg * aoT, cb * aoT, cr * aoT, cg * aoT, cb * aoT], p);
        wu.set([u0, vb, u1, vb, u1, vt, u0, vt], t);
        ws.set([style, style, style, style], v);
        // 2 triangles: (0,1,2) and (0,2,3) of this quad
        wi.set([v, v + 1, v + 2, v, v + 2, v + 3], k);
        v += 4; k += 6;
      }
    }
  }
  const wg = new THREE.BufferGeometry();
  wg.setAttribute('position', new THREE.BufferAttribute(wp, 3));
  wg.setAttribute('normal', new THREE.BufferAttribute(wn, 3));
  wg.setAttribute('color', new THREE.BufferAttribute(wc, 3));
  wg.setAttribute('uv', new THREE.BufferAttribute(wu, 2));
  wg.setAttribute('fstyle', new THREE.BufferAttribute(ws, 1));
  wg.setIndex(new THREE.BufferAttribute(wi, 1));
  wg.computeBoundingSphere();

  // Roof vertices are NOT shared between triangles, so computeVertexNormals()
  // gives each roof face its own normal: crisp edges between roof faces.
  // roofs: expand to non-indexed for flat shading
  const rp = new Float32Array(nr * 3), rc = new Float32Array(nr * 3);
  let o = 0;
  for (const b of blds) {
    const rv = b[4], rt = b[5];
    const [cr, cg, cb] = hexLinear(b[6]);
    for (let i = 0; i < rt.length; i++) {
      const q = rt[i] * 3;
      rp[o] = rv[q]; rp[o + 1] = rv[q + 1]; rp[o + 2] = rv[q + 2];
      rc[o] = cr; rc[o + 1] = cg; rc[o + 2] = cb;
      o += 3;
    }
    // details: already a list of triangles (9 coordinates each) with one colour per triangle
    if (b[8]) {
      const [dv, dcol] = b[8];
      for (let tI = 0; tI < dcol.length; tI++) {
        const [r, g, bl] = hexLinear(dcol[tI]);
        for (let j = 0; j < 3; j++) {
          const q = tI * 9 + j * 3;
          rp[o] = dv[q]; rp[o + 1] = dv[q + 1]; rp[o + 2] = dv[q + 2];
          rc[o] = r; rc[o + 1] = g; rc[o + 2] = bl;
          o += 3;
        }
      }
    }
  }
  const rg = new THREE.BufferGeometry();
  rg.setAttribute('position', new THREE.BufferAttribute(rp, 3));
  rg.setAttribute('color', new THREE.BufferAttribute(rc, 3));
  rg.computeVertexNormals();
  rg.computeBoundingSphere();

  const walls = new THREE.Mesh(wg, mats.walls);
  const roofs = new THREE.Mesh(rg, mats.roofs);
  // Both meshes cast and receive shadows; matrixAutoUpdate=false because they never move (saves work).
  for (const m of [walls, roofs]) { m.castShadow = true; m.receiveShadow = true; m.matrixAutoUpdate = false; }
  return { walls, roofs };
}
