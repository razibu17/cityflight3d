import * as THREE from 'three';
import { srgbToLinear } from '../data.js';

// =============================================================================
//  roads.js: sharp roads close to the camera
// =============================================================================
//  PROBLEM: the ground image (ground.jpg) has only one pixel every 2-3 m, so a
//  6 m wide street is just 2-3 pixels wide: blurry when you fly low.
//
//  IDEA: the pipeline also saves every road as a centre line (roads.bin). Here we
//  turn those lines into flat 2D ribbons (with kerbs, dashed centre lines and
//  rails) and "photograph" them from straight above with an orthographic camera
//  into a texture (a "render target"). The terrain shader then uses that sharp
//  texture instead of the blurry painted roads.
//
//  Because a texture can't be both huge and sharp, we use two "cascades" that
//  follow the camera:
//     cascade 0: 600 m wide  -> ~0.3 m per pixel (very sharp, near you)
//     cascade 1: 2400 m wide -> ~1.2 m per pixel (sharper than ground.jpg)
//  Beyond that, the normal ground.jpg is used. Each cascade is only re-drawn
//  when the camera has moved far enough (it costs a few milliseconds).
//
//  Why a texture and not real 3D road strips? Strips lying on the terrain would
//  "fight" with it for depth and flicker (z-fighting), and would need to follow
//  every bump of the slope. A texture is painted ON the terrain: no flicker.
// =============================================================================

// ---- road styles ------------------------------------------------------------------
// w = width in metres, c = colour (0xRRGGBB, same colours as in build_city.py),
// kerb = draw a light kerb/sidewalk band this much wider than the road,
// dash = draw a dashed white centre line.
// (exported: lamps.js needs the widths to put the street lamps beside the roads)
export const ROAD_STYLE = {
  motorway: { w: 15, c: 0x58585c, kerb: 3, dash: true },
  trunk: { w: 13, c: 0x5c5c5f, kerb: 3, dash: true },
  primary: { w: 11, c: 0x646362, kerb: 3, dash: true },
  secondary: { w: 10, c: 0x686765, kerb: 3, dash: true },
  tertiary: { w: 8.5, c: 0x6c6b69, kerb: 3, dash: true },
  unclassified: { w: 6.5, c: 0x706f6d, kerb: 2 },
  residential: { w: 6.5, c: 0x706f6d, kerb: 2 },
  living_street: { w: 5.5, c: 0x969187, kerb: 1.5 },
  service: { w: 4.5, c: 0x787774 },
  pedestrian: { w: 6, c: 0xbeb29c },
  footway: { w: 2.2, c: 0xc0b49a },
  path: { w: 1.8, c: 0xaa9b78 },
  cycleway: { w: 2.2, c: 0x968c7d },
  steps: { w: 2.2, c: 0xb4aa96 },
  track: { w: 3, c: 0xa59676 },
  bridleway: { w: 2, c: 0xa59676 },
};
// slip roads ("motorway_link"...) are narrower versions of their parent road
for (const k of ['motorway', 'trunk', 'primary', 'secondary', 'tertiary']) {
  ROAD_STYLE[k + '_link'] = { ...ROAD_STYLE[k], w: 7, dash: false, kerb: 2 };
}
const KERB_COLOUR = 0xa6a094;
const DASH_COLOUR = 0xe6e4dc;
// railways: gravel "ballast" band (none for trams: they run in the street) and two steel rails
export const RAIL_STYLE = {
  'rail:rail': { ballast: 4.2, gauge: 1.435 },
  'rail:light_rail': { ballast: 3.4, gauge: 1.435 },
  'rail:subway': { ballast: 3.4, gauge: 1.435 },
  'rail:narrow_gauge': { ballast: 3.0, gauge: 1.0 },
  'rail:funicular': { ballast: 2.6, gauge: 1.0 },
  'rail:tram': { ballast: 0, gauge: 1.435 },
};
const BALLAST_COLOUR = 0x8c8172;
const STEEL_COLOUR = 0x4e4a46;

// Drawing order: everything lies in the flat 2D "road scene", and the layer is
// used as the height y: the camera looks down, so higher layers cover lower ones.
const LAYER = { ballast: 0, kerb: 1, path: 2, road: 3, major: 4, rail: 5, marking: 6 };

const CHUNK = 500; // metres: geometry is grouped in 500 m squares so the camera can skip far ones

// The two cascades: size of the covered square (m) and texture resolution (pixels).
const CASCADES = [{ size: 600, res: 2048 }, { size: 2400, res: 2048 }];

// sRGB colour 0xRRGGBB -> 3 bytes of LINEAR colour (what the GPU computes with)
function linearBytes(hex) {
  return [16, 8, 0].map((s) => Math.round(srgbToLinear(((hex >> s) & 255) / 255) * 255));
}

// -----------------------------------------------------------------------------------
// A growing list of quads (4 corners each) for one chunk: positions + colours +
// indices, later turned into a three.js BufferGeometry.
// -----------------------------------------------------------------------------------
class QuadBuffer {
  constructor() { this.pos = []; this.col = []; this.idx = []; }

  // a quad from 4 corners (x, z) at height y, all with colour rgb (3 bytes)
  quad(x0, z0, x1, z1, x2, z2, x3, z3, y, rgb) {
    const b = this.pos.length / 3;
    this.pos.push(x0, y, z0, x1, y, z1, x2, y, z2, x3, y, z3);
    for (let k = 0; k < 4; k++) this.col.push(rgb[0], rgb[1], rgb[2]);
    this.idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
  }

  // A straight piece of ribbon from point a to point b, `half` metres to each
  // side of the line, extended by `ext` metres at both ends. The extension
  // makes consecutive segments overlap at bends, so no gaps appear.
  // `off` shifts the ribbon sideways (used for the two rails of a track).
  segment(ax, az, bx, bz, half, ext, off, y, rgb) {
    const dx = bx - ax, dz = bz - az, len = Math.hypot(dx, dz);
    if (len < 1e-3) return;
    const ux = dx / len, uz = dz / len; // unit vector along the segment
    const nx = -uz, nz = ux; // unit vector perpendicular to it (to the left)
    const sx = ax - ux * ext + nx * off, sz = az - uz * ext + nz * off; // start, shifted
    const ex = bx + ux * ext + nx * off, ez = bz + uz * ext + nz * off; // end, shifted
    this.quad(sx + nx * half, sz + nz * half, ex + nx * half, ez + nz * half,
      ex - nx * half, ez - nz * half, sx - nx * half, sz - nz * half, y, rgb);
  }

  // turn the lists into a mesh (null if empty)
  toMesh(material) {
    if (!this.idx.length) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    // colours as bytes (0-255) with normalized=true: the GPU reads them as 0..1, using 4x less memory than floats
    g.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(this.col), 3, true));
    g.setIndex(this.pos.length / 3 > 65535 ? new THREE.Uint32BufferAttribute(this.idx, 1) : new THREE.Uint16BufferAttribute(this.idx, 1));
    g.computeBoundingSphere();
    const m = new THREE.Mesh(g, material);
    m.matrixAutoUpdate = false;
    return m;
  }
}

export class RoadDetail {
  /**
   * buf  = contents of roads.bin (see export_roads() in build_city.py)
   * meta = meta.json of the city (we need meta.roadClasses)
   */
  constructor(renderer, buf, meta) {
    this.renderer = renderer;
    this.scene = new THREE.Scene(); // a separate scene that only contains the 2D roads
    // MeshBasicMaterial = no lighting at all: we want the plain colours in the texture
    this.material = new THREE.MeshBasicMaterial({ vertexColors: true });
    this.buildGeometry(buf, meta.roadClasses || []);

    // One render target (an off-screen image the GPU can draw into) per cascade.
    this.cascades = CASCADES.map((c, i) => {
      const rt = new THREE.WebGLRenderTarget(c.res, c.res, {
        samples: 4, // multisample anti-aliasing: smooth road edges
        generateMipmaps: true, // smaller copies of the image, for clean sampling from far away
        minFilter: THREE.LinearMipmapLinearFilter,
        magFilter: THREE.LinearFilter,
      });
      rt.texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
      // Orthographic camera = no perspective: parallel view straight down, like a map.
      const cam = new THREE.OrthographicCamera(-c.size / 2, c.size / 2, c.size / 2, -c.size / 2, 1, 200);
      cam.up.set(0, 0, -1); // "up" in the picture = north (-z), so the image is a normal map
      cam.layers.enable(1); // layer 1 holds the dashed lines...
      if (i > 0) cam.layers.disable(1); // ...which are too thin for the coarse cascade
      return { ...c, rt, cam, center: null, texel: c.size / c.res };
    });

    // Values handed to the terrain shader (see terrainPart). x, y = corner of
    // the covered square (minimum x and z), z = its size, w = 1 when it holds valid content.
    this.uniforms = {
      uRoadTex0: { value: this.cascades[0].rt.texture },
      uRoadTex1: { value: this.cascades[1].rt.texture },
      uRoadRect0: { value: new THREE.Vector4(0, 0, 1, 0) },
      uRoadRect1: { value: new THREE.Vector4(0, 0, 1, 0) },
      uGroundBase: { value: null },
    };
    this._dir = new THREE.Vector3();
    this._clear = new THREE.Color();
  }

  // ---------------------------------------------------------------------------------
  // Read roads.bin and build the ribbons, grouped in 500 m chunks.
  // ---------------------------------------------------------------------------------
  buildGeometry(buf, classes) {
    const head = new Uint32Array(buf, 0, 2);
    const nLines = head[0], nPts = head[1];
    const table = new Uint32Array(buf, 8, nLines * 4);
    const pts = new Float32Array(buf, 8 + nLines * 16, nPts * 2);
    const chunks = new Map(); // "cx_cz" -> { main: QuadBuffer, dash: QuadBuffer }
    const chunkOf = (x, z) => {
      const key = `${Math.floor(x / CHUNK)}_${Math.floor(z / CHUNK)}`;
      let c = chunks.get(key);
      if (!c) chunks.set(key, (c = { main: new QuadBuffer(), dash: new QuadBuffer() }));
      return c;
    };
    const kerbRgb = linearBytes(KERB_COLOUR), dashRgb = linearBytes(DASH_COLOUR);
    const ballastRgb = linearBytes(BALLAST_COLOUR), steelRgb = linearBytes(STEEL_COLOUR);
    // colour bytes for each road class, computed once
    const fillRgb = Object.fromEntries(Object.entries(ROAD_STYLE).map(([k, s]) => [k, linearBytes(s.c)]));

    for (let l = 0; l < nLines; l++) {
      const start = table[4 * l], count = table[4 * l + 1], name = classes[table[4 * l + 2]];
      const road = ROAD_STYLE[name], rail = RAIL_STYLE[name];
      if (!road && !rail) continue;
      let along = 0; // distance walked along the line, for the dashes
      for (let k = 0; k < count - 1; k++) {
        const ax = pts[2 * (start + k)], az = pts[2 * (start + k) + 1];
        const bx = pts[2 * (start + k + 1)], bz = pts[2 * (start + k + 1) + 1];
        const len = Math.hypot(bx - ax, bz - az);
        const c = chunkOf((ax + bx) / 2, (az + bz) / 2); // chunk of the segment's middle
        if (road) {
          const h = road.w / 2;
          if (road.kerb) c.main.segment(ax, az, bx, bz, h + road.kerb / 2, h + road.kerb / 2, 0, LAYER.kerb, kerbRgb);
          const layer = road.w >= 8 ? LAYER.major : road.w >= 4 ? LAYER.road : LAYER.path;
          c.main.segment(ax, az, bx, bz, h, h, 0, layer, fillRgb[name]);
          if (road.dash) {
            // dashes 3 m long every 9 m, continuing across segment boundaries
            for (let s = Math.ceil(along / 9) * 9; s < along + len; s += 9) {
              const t0 = (s - along) / len, t1 = Math.min((s + 3 - along) / len, 1);
              c.dash.segment(ax + (bx - ax) * t0, az + (bz - az) * t0, ax + (bx - ax) * t1, az + (bz - az) * t1,
                0.15, 0, 0, LAYER.marking, dashRgb);
            }
          }
        } else {
          if (rail.ballast) c.main.segment(ax, az, bx, bz, rail.ballast / 2, 0.5, 0, LAYER.ballast, ballastRgb);
          for (const side of [-1, 1]) c.main.segment(ax, az, bx, bz, 0.09, 0.05, side * rail.gauge / 2, LAYER.rail, steelRgb);
        }
        along += len;
      }
    }
    for (const c of chunks.values()) {
      const main = c.main.toMesh(this.material), dash = c.dash.toMesh(this.material);
      if (main) this.scene.add(main);
      if (dash) { dash.layers.set(1); this.scene.add(dash); }
    }
  }

  // ---------------------------------------------------------------------------------
  // The code this module adds to the terrain shader, as a "part" for
  // setTerrainParts() in terrain.js:
  //   before = where a cascade is active, use the ground image WITHOUT roads,
  //   after  = paint the sharp roads on top (after the ground noise and detail).
  // ---------------------------------------------------------------------------------
  terrainPart(groundBaseTex) {
    groundBaseTex.colorSpace = THREE.SRGBColorSpace;
    groundBaseTex.anisotropy = 8;
    this.uniforms.uGroundBase.value = groundBaseTex;
    return {
      key: 'roads',
      uniforms: this.uniforms,
      header: `
        uniform sampler2D uRoadTex0, uRoadTex1, uGroundBase;
        uniform vec4 uRoadRect0, uRoadRect1;
        // Read one cascade at world position wp. "cover" = how much this cascade
        // should count: 1 inside its square, fading to 0 near the edges (and 0 if it's empty).
        vec4 roadSample(sampler2D tex, vec4 rect, vec3 wp, out float cover) {
          vec2 uv = vec2((wp.x - rect.x) / rect.z, 1.0 - (wp.z - rect.y) / rect.z);
          float edge = min(min(uv.x, uv.y), min(1.0 - uv.x, 1.0 - uv.y));
          cover = smoothstep(0.0, 0.1, edge) * rect.w;
          vec4 c = texture2D(tex, uv);
          // anti-aliased edge pixels are partly transparent and were blended with black:
          // divide by alpha to get the true road colour back ("un-premultiply")
          return vec4(c.rgb / max(c.a, 1e-3), c.a);
        }`,
      before: `
        float rc0, rc1;
        vec4 rr0 = roadSample(uRoadTex0, uRoadRect0, vWP, rc0);
        vec4 rr1 = roadSample(uRoadTex1, uRoadRect1, vWP, rc1);
        // 1. where a cascade is active, swap ground.jpg for the version without roads
        diffuseColor.rgb = mix(diffuseColor.rgb, texture2D(uGroundBase, vMapUv).rgb, max(rc0, rc1));`,
      after: `
        // 2. paint the coarse cascade's roads, but not where the sharp one takes over
        diffuseColor.rgb = mix(diffuseColor.rgb, rr1.rgb, rr1.a * rc1 * (1.0 - rc0));
        // 3. paint the sharp cascade's roads
        diffuseColor.rgb = mix(diffuseColor.rgb, rr0.rgb, rr0.a * rc0);`,
    };
  }

  // ---------------------------------------------------------------------------------
  // Called every frame: move each cascade with the camera, and re-draw it when
  // the camera has moved far enough from the last drawing position.
  // ---------------------------------------------------------------------------------
  update(camera) {
    camera.getWorldDirection(this._dir);
    this._dir.y = 0;
    if (this._dir.lengthSq() < 1e-6) this._dir.set(0, 0, -1);
    this._dir.normalize();
    this.cascades.forEach((c, i) => {
      // centre the square a bit AHEAD of the camera: that's where you are looking
      let cx = camera.position.x + this._dir.x * c.size * 0.25;
      let cz = camera.position.z + this._dir.z * c.size * 0.25;
      // snap to whole texels so the roads don't "swim" by a fraction of a pixel between redraws
      cx = Math.round(cx / c.texel) * c.texel;
      cz = Math.round(cz / c.texel) * c.texel;
      if (c.center && Math.hypot(cx - c.center[0], cz - c.center[1]) < c.size * 0.12) return; // still good
      c.center = [cx, cz];
      this.renderCascade(c, cx, cz);
      this.uniforms[`uRoadRect${i}`].value.set(cx - c.size / 2, cz - c.size / 2, c.size, 1);
    });
  }

  renderCascade(c, cx, cz) {
    const r = this.renderer;
    c.cam.position.set(cx, 100, cz); // high above the flat road layers (y = 0..6)
    c.cam.lookAt(cx, 0, cz);
    c.cam.updateMatrixWorld();
    // remember the renderer's settings, draw into our render target, then restore them
    const prevTarget = r.getRenderTarget(), prevAlpha = r.getClearAlpha();
    r.getClearColor(this._clear);
    r.setRenderTarget(c.rt);
    r.setClearColor(0x000000, 0); // fully transparent where there is no road
    r.clear();
    r.render(this.scene, c.cam);
    r.setRenderTarget(prevTarget);
    r.setClearColor(this._clear, prevAlpha);
  }

  // free the GPU memory (when switching city)
  dispose() {
    this.scene.traverse((o) => { if (o.geometry) o.geometry.dispose(); });
    this.material.dispose();
    for (const c of this.cascades) c.rt.dispose();
    if (this.uniforms.uGroundBase.value) this.uniforms.uGroundBase.value.dispose();
  }
}
