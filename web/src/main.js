// =============================================================================
//  main.js: the entry point of the web app (loaded by index.html).
// =============================================================================
//  It creates the renderer, scene, camera, lights and post-processing, then:
//    - showMenu()   shows the city cards,
//    - loadCity()   downloads a city's files and builds all 3D objects,
//    - frame()      runs ~60 times per second: moves the camera, updates
//                   trees/labels/shadows and draws the image.
//
//  Vocabulary (three.js):
//    renderer : draws the scene into the <canvas> with WebGL (the GPU)
//    scene    : the tree of all 3D objects (meshes, lights, groups)
//    camera   : the point of view (position, direction, field of view)
//    mesh     : geometry (triangles) + material (how it looks)
//
//  Imports: "three" and "three/addons/" are mapped to web/vendor/three/ by the
//  <script type="importmap"> in index.html, so no build tool is needed.
// =============================================================================
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { CSS2DRenderer } from 'three/addons/renderers/CSS2DRenderer.js';

import { loadJSON, loadGzBin, loadGzJSON, unpackGrid, unpackSurface, HeightField } from './data.js';
import { touchOnly, VIEW_LIMIT, MAX_AGL } from './device.js';
import { HAZE_DENSITY } from './fx/haze.js';
import { atmoUniforms, createSkyDome, applyTimeOfDay } from './fx/sky.js';
import { makeFacadeTextures, makeNoiseTexture, makeGroundDetailTextures } from './world/textures.js';
import { createBuildingMaterials, buildChunk } from './world/buildings.js';
import { buildTerrain, buildFar, setTerrainParts, groundDetailPart } from './world/terrain.js';
import { createWaterMaterial, buildWater, buildLakePlane } from './world/water.js';
import { buildTrees, updateTrees, setTreeRange } from './world/trees.js';
import { buildBridges } from './world/bridges.js';
import { createFountainMaterial, buildFountain } from './world/fountain.js';
import { RoadDetail } from './world/roads.js';
import { FarShadow } from './fx/farshadow.js';
import { LakeReflection } from './fx/reflection.js';
import { StreetLamps } from './world/lamps.js';
import { CityLife } from './world/movers.js';
import { Vines } from './world/vines.js';
import { DetailedBuildings, setDetailedRange } from './world/detailed.js';
import { Labels } from './ui/labels.js';
import { FlightControls } from './controls/flight.js';
import { setupJoystick } from './ui/joystick.js';

// The cities offered in the start menu (ids must match tools/cities.json).
const CITIES = [
  { id: 'lausanne', name: 'Lausanne', subtitle: 'Ouchy · Cité · Vernand · Chalet-à-Gobet' },
  { id: 'bern', name: 'Bern', subtitle: 'Altstadt · Aare' },
  { id: 'zurich', name: 'Zürich', subtitle: 'Altstadt · Limmat · See · Oerlikon' },
  { id: 'geneve', name: 'Genève', subtitle: 'Vieille-Ville · Rade · Carouge · Cologny' },
  { id: 'basel', name: 'Basel', subtitle: 'Münster · Rhein · Kleinbasel · Riehen' },
  { id: 'staubin', name: 'St-Aubin (FR)', subtitle: 'Broye · Avenches · Domdidier · Villars-le-Grand' },
  { id: 'lugano', name: 'Lugano', subtitle: 'Centro · Lago · Paradiso · Castagnola' },
  { id: 'neuchatel', name: 'Neuchâtel', subtitle: 'Collégiale · Lac · Serrières · La Coudre' },
  { id: 'sion', name: 'Sion', subtitle: 'Valère · Tourbillon · Rhône' },
  { id: 'luzern', name: 'Luzern', subtitle: 'Altstadt · Reuss · Vierwaldstättersee · Kriens' },
  { id: 'winterthur', name: 'Winterthur', subtitle: 'Altstadt · Töss · Wülflingen · Seen' },
  { id: 'stgallen', name: 'St. Gallen', subtitle: 'Stiftsbezirk · Rosenberg · Bruggen · Neudorf' },
  { id: 'biel', name: 'Biel/Bienne', subtitle: 'Altstadt · Bielersee · Nidau · Bözingen' },
  { id: 'fribourg', name: 'Fribourg', subtitle: 'Bourg · Sarine · Pérolles · Marly' },
  { id: 'schaffhausen', name: 'Schaffhausen', subtitle: 'Altstadt · Munot · Rhein · Rheinfall' },
];
// Short helper: $('menu') returns the HTML element with id="menu".
const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- renderer & scene
// ---- renderer & scene --------------------------------------------------------------
// antialias smooths jagged edges. ACES tone mapping turns the very bright
// values of the lighting (sun > 1.0) into displayable colours, like a camera.
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
$('app').appendChild(renderer.domElement);

// A second renderer that positions the HTML label divs over the 3D view.
const labelRenderer = new CSS2DRenderer({ element: $('labels') });
labelRenderer.setSize(innerWidth, innerHeight);

const scene = new THREE.Scene();
// The haze. Its maths is replaced in fx/haze.js; its colour is set by the time of day.
scene.fog = new THREE.FogExp2(0xd8c0a0, HAZE_DENSITY);
// 55 deg field of view; draw from 2 m (near) to 90 km (far).
// Phones (device.js): only to a bit beyond VIEW_LIMIT; the GPU then skips
// everything farther away, and the haze hides the edge.
// (the main camera also sees layer 2, used for small objects the lake reflection skips)
const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 2, VIEW_LIMIT ? VIEW_LIMIT * 1.1 : 90000);
camera.layers.enable(2);

const sky = createSkyDome();
if (VIEW_LIMIT) sky.scale.setScalar(VIEW_LIMIT / 80000); // keep the sky inside the shorter view
sky.userData.noAO = true;
scene.add(sky);
// The sun: a directional light (parallel rays) that casts shadows. Its
// shadow "camera" covers only the area around the viewer (see updateShadow).
const sun = new THREE.DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.shadow.camera.near = 50;
sun.shadow.camera.far = 9000;
sun.shadow.bias = -0.00004;
sun.shadow.normalBias = 0.4;
scene.add(sun, sun.target);
// Soft ambient light: sky colour from above, ground colour from below.
const hemi = new THREE.HemisphereLight(0xbcd0e8, 0x5a4c3c, 1);
scene.add(hemi);

// environment map from the same sky (for PBR ambient)
// Environment map: a blurred picture of the sky used by materials for
// reflections and soft sky light. Regenerated when the time changes a lot.
const pmrem = new THREE.PMREMGenerator(renderer);
const envScene = new THREE.Scene();
envScene.add(createSkyDome(100));
let envRT = null;
function updateEnv() {
  const rt = pmrem.fromScene(envScene, 0.02, 1, 1000);
  scene.environment = rt.texture;
  if (envRT) envRT.dispose();
  envRT = rt;
}

// shared resources
// Resources shared by all cities (created once, kept when switching city).
const noise = makeNoiseTexture();
const groundDetailTex = makeGroundDetailTextures(renderer); // grass, paving, forest floor (world/textures.js)
const facade = makeFacadeTextures(renderer, 3.1);
const bmats = createBuildingMaterials(facade, { noise });
// Far shadows (fx/farshadow.js): coarse sun shadows for the whole city, beyond the sharp shadow map.
const farShadow = new FarShadow(renderer);
farShadow.patchMaterial(bmats.walls);
farShadow.patchMaterial(bmats.roofs);
const waterNormals = new THREE.TextureLoader().load('assets/waternormals.jpg');
// The city mirrored in the lake (High quality only, see fx/reflection.js)
const lakeRefl = new LakeReflection(renderer);
lakeRefl.setSize(innerWidth, innerHeight);
const waterMat = createWaterMaterial(waterNormals, lakeRefl.uniforms);
const fountainMat = createFountainMaterial();

// ---------------------------------------------------------------- post-processing / quality
// ---- post-processing ------------------------------------------------------------------
// The EffectComposer renders the scene into an image, then applies effects:
//   GTAO  : ambient occlusion (darkens corners and contact areas) - High only
//   Bloom : bright things (sun reflections, lit windows) glow softly
//   Output: tone mapping + conversion to screen colours
// Rebuilt whenever the quality setting changes.
//
// The starting quality: the user's own choice if they made one (remembered by
// the browser), otherwise a guess from the device. Phones, tablets and
// integrated graphics (Intel, phone GPUs, software rendering) start on Low;
// other computers on Medium. High is never chosen automatically.
// touchOnly = a touch screen and no mouse (phones, most tablets), see device.js.
function detectQuality() {
  if (touchOnly) return 'low';
  const gl = renderer.getContext();
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const gpu = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  return /Intel|Mali|Adreno|PowerVR|Apple GPU|SwiftShader|llvmpipe|Microsoft Basic/i.test(gpu || '') ? 'low' : 'medium';
}
const savedQuality = localStorage.getItem('cityflight.quality');
let userQuality = ['high', 'medium', 'low'].includes(savedQuality); // false = chosen automatically
let composer = null, gtao, bloom, quality = userQuality ? savedQuality : detectQuality();
// renderScale < 1 draws fewer pixels when the frame rate is too low (see adaptQuality)
let renderScale = 1;
function setupComposer() {
  // pixel ratio: render at higher resolution on high-DPI screens (costs GPU time)
  const pr = { high: Math.min(devicePixelRatio, 2), medium: Math.min(devicePixelRatio, 1.5), low: 1 }[quality] * renderScale;
  renderer.setPixelRatio(pr);
  setDetailedRange(quality === 'low'); // smaller circle of real 3D buildings
  setTreeRange(quality === 'low');     // simpler trees closer to the camera
  renderer.shadowMap.enabled = quality !== 'low';
  const size = quality === 'high' ? 4096 : 2048;
  if (sun.shadow.mapSize.x !== size) {
    sun.shadow.mapSize.set(size, size);
    if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
  }
  scene.traverse((o) => { if (o.material) [].concat(o.material).forEach((m) => (m.needsUpdate = true)); });
  if (composer) composer.dispose();
  composer = gtao = bloom = null;
  // Low: no post-processing at all. The scene is drawn straight to the screen,
  // which is already antialiased and tone-mapped by the renderer itself. This
  // saves the large off-screen image and a full-screen pass: a lot on weak GPUs.
  if (quality === 'low') return;
  // Antialiasing: `antialias: true` on the renderer only smooths drawing straight to
  // the screen. With post-processing, the scene is first drawn into an off-screen
  // "render target", so that target must be multisampled itself (samples = 4:
  // each pixel stores 4 coverage samples, giving smooth edges). HalfFloat keeps
  // the bright HDR values (sun reflections) for bloom and tone mapping.
  const target = new THREE.WebGLRenderTarget(innerWidth * pr, innerHeight * pr, {
    type: THREE.HalfFloatType, samples: 4,
  });
  composer = new EffectComposer(renderer, target);
  composer.setPixelRatio(pr);
  composer.setSize(innerWidth, innerHeight);
  composer.addPass(new RenderPass(scene, camera));
  if (quality === 'high') {
    gtao = new GTAOPass(scene, camera, innerWidth, innerHeight);
    gtao.updateGtaoMaterial({ radius: 7, distanceExponent: 1.5, thickness: 6, scale: 1.1, samples: 12 });
    gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 12 });
    gtao.blendIntensity = 0.85;
    // keep sky and water out of the AO buffers (flat grazing surfaces darken badly)
    const ov = gtao.overrideVisibility.bind(gtao);
    gtao.overrideVisibility = () => { ov(); scene.traverse((o) => { if (o.userData.noAO) o.visible = false; }); };
    composer.addPass(gtao);
  }
  bloom = new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 0.18, 0.5, 0.92);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());
}
setupComposer();
$('quality').value = quality;

// When the window is resized, update the camera's aspect ratio and all render targets.
addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  if (composer) composer.setSize(innerWidth, innerHeight);
  labelRenderer.setSize(innerWidth, innerHeight);
  lakeRefl.setSize(innerWidth, innerHeight);
});

// ---------------------------------------------------------------- time of day
// ---- time of day ---------------------------------------------------------------------
let timeState = { night: 0, day: 1 }, lastEnvTime = -99;
// `world` = everything about the loaded city (null = none); declared here because
// setTime() below uses it. A `let` variable can't be used above its declaration.
let world = null, controls = null;
// h = hour of the day as a decimal number (17.75 = 17:45).
function setTime(h) {
  timeState = applyTimeOfDay(h, { sun, hemi, scene });
  // windows light up at night
  bmats.walls.emissiveIntensity = timeState.night * 1.6;
  if (world && world.lamps) world.lamps.setNight(timeState.night); // street lamps switch on at dusk
  waterMat.uniforms.uLight.value = 0.15 + 0.85 * timeState.day;
  fountainMat.uniforms.uLight.value = 0.15 + 0.85 * timeState.day;
  fountainMat.uniforms.uNight.value = timeState.night;
  // brighter 'camera exposure' at night, like our eyes adapting
  renderer.toneMappingExposure = 1.05 + 0.5 * timeState.night;
  const hh = Math.floor(h), mm = Math.round((h - hh) * 60);
  $('timeVal').textContent = `${String(hh).padStart(2, '0')}:${String(mm % 60).padStart(2, '0')}`;
  if (Math.abs(h - lastEnvTime) > 0.15) { updateEnv(); lastEnvTime = h; }
  farShadow.update(atmoUniforms.uSunDir.value); // the sun moved: recompute the far shadows
}
setTime(+$('time').value);

// ---------------------------------------------------------------- world
// ---- world --------------------------------------------------------------------------
// `world` holds everything about the currently loaded city (null = none).
// (`world` and `controls` are declared near the top, before setTime() first runs)

// Height of terrain/roofs at x, z: detailed city grid inside, far terrain outside.
function heightAt(x, z) {
  if (!world) return 0;
  return world.surface.inside(x, z) ? world.surface.sample(x, z) : world.farHF.sample(x, z);
}

function setProgress(f, text) {
  $('loadBar').style.width = `${Math.round(f * 100)}%`;
  if (text) $('loadText').textContent = text;
}
// Awaiting nextFrame() lets the browser draw one frame (e.g. update the
// progress bar) before we continue a long loading job.
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));

// Load and build one city. `async` lets us `await` downloads without
// freezing the page; the progress bar moves as files arrive.
async function loadCity(id) {
  const info = CITIES.find((c) => c.id === id);
  $('menu').classList.add('hidden');
  $('hud').style.display = 'none';
  $('loading').style.display = 'block';
  setProgress(0, `Loading ${info.name}…`);
  unloadCity();
  const base = `data/${id}/`;
  const meta = await loadJSON(base + 'meta.json');
  // Every build gets a number (meta.build). Adding it to the file addresses
  // (?v=...) makes the browser download the new files after a rebuild instead
  // of using the copies it kept (the server lets it keep city data for a week).
  const v = meta.build ? `?v=${meta.build}` : '';
  const tl = new THREE.TextureLoader();
  // Start ALL downloads at once (in parallel); each is a Promise.
  const jobs = {
    // every data file is gzip-compressed (.gz): loadGzBin / loadGzJSON unpack it
    terrain: loadGzBin(base + 'terrain.bin.gz' + v), surface: loadGzBin(base + 'surface.bin.gz' + v), far: loadGzBin(base + 'far.bin.gz' + v),
    water: loadGzBin(base + 'water.bin.gz' + v), trees: loadGzBin(base + 'trees.bin.gz' + v),
    buildings: loadGzJSON(base + 'buildings.json.gz' + v), bridges: loadGzJSON(base + 'bridges.json.gz' + v),
    labels: loadGzJSON(base + 'labels.json.gz' + v),
    ground: tl.loadAsync(base + 'ground.jpg' + v), farTex: tl.loadAsync(base + 'far.jpg' + v),
    // sharp roads: optional (.catch -> null: the city still loads without them)
    roads: loadGzBin(base + 'roads.bin.gz' + v).catch(() => null),
    groundBase: tl.loadAsync(base + 'ground_base.jpg' + v).catch(() => null),
    groundDetail: tl.loadAsync(base + 'ground_detail.jpg' + v).catch(() => null), // optional too
    // tram and bus lines, vineyard areas: only in cities built with them (see meta.json)
    transit: meta.transit ? loadGzBin(base + 'transit.bin.gz' + v).catch(() => null) : Promise.resolve(null),
    vineyards: meta.vineyards ? loadGzJSON(base + 'vineyards.json.gz' + v).catch(() => null) : Promise.resolve(null),
  };
  let done = 0;
  const n = Object.keys(jobs).length;
  for (const p of Object.values(jobs)) p.then(() => setProgress((++done / n) * 0.6, `Downloading ${info.name}… ${done}/${n}`));
  // Wait until every download is finished: d.terrain, d.water, d.buildings...
  const d = Object.fromEntries(await Promise.all(Object.entries(jobs).map(async ([k, p]) => [k, await p])));

  // All objects of this city go into one group, so unloading = removing one group.
  const group = new THREE.Group();
  const g = meta.grid;
  // unpack the two height grids (see unpackGrid / unpackSurface in data.js)
  const terrainQ = unpackGrid(d.terrain, g.cols);
  const terrainHF = new HeightField(terrainQ, g);
  const surface = new HeightField(unpackSurface(d.surface, terrainQ), g);
  const f = meta.far;
  const farHF = new HeightField(d.far, { cols: f.n, rows: f.n, res: f.step, x0: -f.half, z0: -f.half, hmin: f.hmin, hscale: f.hscale });

  setProgress(0.65, 'Building terrain…'); await nextFrame();
  const terr = buildTerrain(meta, terrainHF, d.ground, noise);
  const far = buildFar(meta, d.far, d.farTex, noise);
  group.add(terr.mesh, terr.skirt, far);
  if (terr.fine) group.add(terr.fine); // the fine 4 m terrain around the camera (see terrain.js)
  // sharp roads near the camera (see world/roads.js)
  // Extra code for the terrain shader (see setTerrainParts in world/terrain.js),
  // in the order it runs: sharp roads (swap base ground), ground detail, ... roads painted last.
  const parts = [];
  let roads = null;
  if (d.roads && d.groundBase) {
    roads = new RoadDetail(renderer, d.roads, meta);
    parts.push(roads.terrainPart(d.groundBase));
  }
  if (d.groundDetail) parts.push(groundDetailPart(d.groundDetail, groundDetailTex));
  setTerrainParts(terr.material, noise, parts);
  farShadow.patchMaterial(terr.material);
  const water = buildWater(d.water, waterMat);
  const waterMeshes = []; // hidden while rendering the lake reflection
  if (water) { water.userData.noAO = true; group.add(water); waterMeshes.push(water); }
  if (meta.lakeLevel !== null) { const lp = buildLakePlane(meta, waterMat); lp.userData.noAO = true; group.add(lp); waterMeshes.push(lp); }
  for (const f of meta.fountains || []) group.add(buildFountain(f, fountainMat));

  // One walls mesh + one roofs mesh per 500 m chunk. Every 6 chunks we await
  // nextFrame() so the page stays responsive while building.
  const chunks = d.buildings, bchunks = [];
  for (let i = 0; i < chunks.length; i++) {
    const c = buildChunk(chunks[i], bmats, meta.floorH, surface); // surface: for the wall ambient occlusion
    group.add(c.walls, c.roofs);
    if (!c.walls.geometry.boundingSphere) c.walls.geometry.computeBoundingSphere();
    bchunks.push({ meshes: [c.walls, c.roofs], center: c.walls.geometry.boundingSphere.center,
      // replaced = real 3D version shown instead. Chunks marked "keep" hold buildings that
      // exist only in OpenStreetMap: they have no 3D version, so they get their own key.
      key: `${chunks[i].cx}_${chunks[i].cz}${chunks[i].keep ? '_osm' : ''}`, replaced: false });
    if (i % 6 === 0) { setProgress(0.7 + 0.2 * (i / chunks.length), `Building ${meta.counts.buildings.toLocaleString()} buildings…`); await nextFrame(); }
  }
  // The real swissBUILDINGS3D buildings, loaded chunk by chunk near the camera (world/detailed.js)
  const detailed = new DetailedBuildings(base, meta, bmats, new Map(bchunks.map((c) => [c.key, c])), meta.chunk);
  group.add(detailed.group);
  setProgress(0.92, 'Planting trees…'); await nextFrame();
  // uTime: the shared clock (wind); noise: leaf clumps; terr.heightAt: trees stand on the terrain as drawn
  const trees = buildTrees(d.trees, meta, atmoUniforms.uTime, noise, terr.heightAt);
  group.add(trees);
  if (trees.children.length) farShadow.patchMaterial(trees.children[0].material); // all tree meshes share one material
  // rows of vines on the vineyards (world/vines.js)
  let vines = null;
  if (d.vineyards && d.vineyards.length) {
    vines = new Vines(d.vineyards, terr.heightAt);
    group.add(vines.group);
    farShadow.patchMaterial(vines.material);
  }
  const br = buildBridges(d.bridges);
  if (br) { group.add(br); farShadow.patchMaterial(br.material); }
  // street lamps along the roads (world/lamps.js)
  let lamps = null;
  if (d.roads) {
    lamps = new StreetLamps(d.roads, meta, terr.heightAt); // on the terrain as drawn (see terrain.js)
    group.add(lamps.group);
    lamps.group.traverse((o) => o.layers.set(2)); // layer 2: not in the lake reflection (fx/reflection.js)
    lamps.setNight(timeState.night);
    farShadow.patchMaterial(lamps.poleMat);
  }
  // cars, trams, buses, pedestrians and boats (world/movers.js). A point is "on the lake" when
  // the terrain there lies well below the lake surface.
  let life = null;
  if (d.roads) {
    const isLake = (x, z) => meta.lakeLevel !== null && terrainHF.inside(x, z) && terrainHF.sample(x, z) < meta.lakeLevel - 1.5;
    life = new CityLife(d.roads, meta, terr.heightAt, isLake, d.transit);
    group.add(life.group);
    life.group.traverse((o) => o.layers.set(2)); // layer 2: not in the lake reflection
  }
  // compute the far shadows for this city and the current sun position
  farShadow.setCity(surface, meta);
  farShadow.update(atmoUniforms.uSunDir.value);

  // Clicking a label flies the camera to it.
  const labels = new Labels(d.labels, surface, (l) => flyToLabel(l));
  group.add(labels.group);
  labels.setEnabled($('showLabels').checked);
  scene.add(group);

  world = { id, meta, group, surface, farHF, labels, terrainHF, trees, bchunks, roads, groundDetail: d.groundDetail, waterMeshes, lamps, life, terr, detailed, vines, far };
  controls.bounds = f.half * 0.75;

  // landmark list
  const sel = $('landmarks');
  // Fill the 'Landmark' drop-down with the important labels, sorted A-Z.
  sel.innerHTML = '<option value="">Fly to…</option>';
  d.labels.filter((l) => l.k !== 'place' && l.p >= 3).sort((a, b) => a.n.localeCompare(b.n))
    .forEach((l, i) => sel.add(new Option(l.n, String(d.labels.indexOf(l)))));
  world.labelList = d.labels;

  $('cityName').textContent = meta.name;
  // credit line (data sources) + a link to the source code on GitHub
  $('attrib').textContent = meta.attribution + ' · ';
  const src = document.createElement('a');
  src.href = 'https://github.com/razibu17/cityflight3d';
  src.target = '_blank'; src.rel = 'noopener'; // open in a new tab, without access back to this page
  src.textContent = 'Source code on GitHub';
  $('attrib').appendChild(src);
  resetView();
  setProgress(1, 'Ready');
  await nextFrame();
  $('loading').style.display = 'none';
  $('hud').style.display = 'block';
  $('clickhint').style.opacity = 1;
  setTimeout(() => { $('clickhint').style.opacity = 0; }, 7000);
  adapt.wait = 5; adapt.slow = 0;
  // put the city in the URL (#lausanne): reloading the page reopens it
  history.replaceState(null, '', `#${id}`);
}

// Free the GPU memory of the previous city. JavaScript's garbage collector
// frees normal objects, but GPU buffers and textures must be disposed by hand.
function unloadCity() {
  if (!world) return;
  scene.remove(world.group);
  world.labels.dispose();
  if (world.roads) world.roads.dispose();
  if (world.lamps) world.lamps.dispose();
  world.detailed.dispose();
  if (world.life) world.life.dispose();
  if (world.vines) world.vines.dispose();
  if (world.groundDetail) world.groundDetail.dispose();
  farShadow.disposeCity();
  const keep = new Set([bmats.walls, bmats.roofs, waterMat, fountainMat]);
  world.group.traverse((o) => {
    if (o.geometry) o.geometry.dispose();
    if (o.userData.geos) o.userData.geos.forEach((g) => g.dispose());
    for (const m of [].concat(o.material || [])) {
      if (keep.has(m)) continue;
      if (m.map) m.map.dispose();
      m.dispose();
    }
  });
  world = null;
}

// Back to the city's start viewpoint (R key / Reset button).
function resetView() {
  const s = world.meta.start;
  controls.setMode('fly');
  camera.position.fromArray(s.pos);
  controls.vel.set(0, 0, 0);
  controls.anim = null;
  controls.lookAt(new THREE.Vector3().fromArray(s.target));
  controls.setMode(navMode); // back to the chosen navigation (Flight or Earth)
  $('btnOrbit').textContent = 'Orbit (O)';
  modeUI();
}

// Fly to a landmark: approach from the current direction, end up 320 m away
// (900 m for a district name) and above it, looking at it.
function flyToLabel(l) {
  const target = new THREE.Vector3(l.x, l.y - (l.k === 'place' ? 40 : 6), l.z);
  const from = camera.position.clone().sub(target).setY(0);
  if (from.lengthSq() < 1) from.set(0, 0, 1);
  const dist = l.k === 'place' ? 900 : 320;
  const pos = target.clone().add(from.normalize().multiplyScalar(dist));
  pos.y = Math.max(target.y + dist * 0.55, heightAt(pos.x, pos.z) + 40);
  controls.flyTo(pos, target, 3.2);
}

// Where does the view ray hit the ground? Step along it 10 m at a time (used as the orbit centre).
function groundPointAhead() {
  const dir = new THREE.Vector3();
  camera.getWorldDirection(dir);
  const p = camera.position.clone();
  for (let t = 0; t < 8000; t += 10) {
    p.copy(camera.position).addScaledVector(dir, t);
    if (p.y <= heightAt(p.x, p.z)) return p;
  }
  return camera.position.clone().addScaledVector(dir, 600).setY(heightAt(p.x, p.z));
}

// ---------------------------------------------------------------- shadows follow the view
// ---- shadows follow the view ---------------------------------------------------------
// A shadow map can only cover a limited area with good detail. So the sun's
// shadow camera is moved every frame to cover the area in front of the
// viewer, and its size grows with the camera height.
const _lm = new THREE.Matrix4(), _inv = new THREE.Matrix4(), _f = new THREE.Vector3(), _up = new THREE.Vector3(0, 1, 0);
let shadowSize = 0;
function updateShadow() {
  const dir = new THREE.Vector3();
  camera.getWorldDirection(dir);
  dir.y = 0;
  if (dir.lengthSq() < 1e-4) dir.set(0, 0, -1);
  dir.normalize();
  const agl = Math.max(camera.position.y - heightAt(camera.position.x, camera.position.z), 5);
  const size = THREE.MathUtils.clamp(Math.round((agl * 3 + 700) / 100) * 100, 800, 4000);
  _f.copy(camera.position).addScaledVector(dir, size * 0.32);
  _f.y = heightAt(_f.x, _f.z);
  if (size !== shadowSize) {
    shadowSize = size;
    const c = sun.shadow.camera;
    c.left = c.bottom = -size / 2; c.right = c.top = size / 2;
    c.updateProjectionMatrix();
  }
  // snap to shadow texels to avoid shimmering
  // Snap the shadow camera to whole shadow-map pixels ("texels"), otherwise the
  // shadow edges shimmer while the camera moves.
  const sd = atmoUniforms.uSunDir.value;
  _lm.lookAt(sd, new THREE.Vector3(), _up);
  _inv.copy(_lm).invert();
  const texel = size / sun.shadow.mapSize.x;
  _f.applyMatrix4(_inv);
  _f.x = Math.round(_f.x / texel) * texel; _f.y = Math.round(_f.y / texel) * texel;
  _f.applyMatrix4(_lm);
  sun.target.position.copy(_f);
  sun.position.copy(_f).addScaledVector(sd, 4500);
  sun.target.updateMatrixWorld();
}

// ---------------------------------------------------------------- UI wiring
// ---- UI wiring ----------------------------------------------------------------------------
// Connect the HTML controls (slider, buttons, drop-downs) to the functions above.
controls = new FlightControls(camera, renderer.domElement, heightAt);
controls.onLockChange = (locked) => {
  $('crosshair').style.display = locked ? 'block' : 'none';
  if (locked) $('clickhint').style.opacity = 0;
};

$('time').addEventListener('input', (e) => setTime(+e.target.value));
$('clouds').addEventListener('input', (e) => { atmoUniforms.uCloudCover.value = +e.target.value; });
$('quality').addEventListener('change', (e) => {
  quality = e.target.value;
  userQuality = true; // the user's choice: remembered, and never lowered automatically
  localStorage.setItem('cityflight.quality', quality);
  renderScale = 1;
  setupComposer();
  e.target.blur();
});
$('showLabels').addEventListener('change', (e) => world && world.labels.setEnabled(e.target.checked));
$('btnReset').addEventListener('click', () => world && resetView());
$('btnOrbit').addEventListener('click', () => toggleOrbit());
$('btnMenu').addEventListener('click', () => { if (document.pointerLockElement) document.exitPointerLock(); showMenu(); });
$('landmarks').addEventListener('change', (e) => {
  if (e.target.value !== '' && world) flyToLabel(world.labelList[+e.target.value]);
  e.target.value = '';
  e.target.blur();
});

function toggleOrbit() {
  if (!world) return;
  // orbit, or back to the chosen navigation
  controls.setMode(controls.mode === 'orbit' ? navMode : 'orbit', groundPointAhead());
  $('btnOrbit').textContent = controls.mode === 'orbit' ? 'Back (O)' : 'Orbit (O)';
  modeUI();
}

// The two ways to move around: 'fly' (WASD + mouse look) or 'earth' (drag the
// map like in Google Earth, see controls/earth.js). The choice is remembered
// by the browser (localStorage) for the next visit.
// On a touch screen without a mouse, Flight uses the on-screen joystick
// (ui/joystick.js) and one finger to look around; Earth uses finger gestures.
if (touchOnly) {
  $('nav').querySelector('option[value="fly"]').textContent = 'Flight (joystick)';
  $('nav').querySelector('option[value="earth"]').textContent = 'Earth (drag the map)';
  setupJoystick($('stick'), $('knob'), controls);
  controls.maxAgl = MAX_AGL; // limited view: stay low (device.js)
}
let navMode = localStorage.getItem('cityflight.nav') === 'earth' ? 'earth' : 'fly';
// Show the parts of the interface that belong to the current mode.
function modeUI() {
  const m = controls.mode;
  $('compass').style.display = m === 'earth' ? '' : 'none';
  $('stick').style.display = touchOnly && m === 'fly' ? '' : 'none';
}
function setNav(mode) {
  navMode = mode;
  localStorage.setItem('cityflight.nav', mode);
  $('nav').value = mode;
  $('helpFly').style.display = mode === 'fly' && !touchOnly ? '' : 'none';
  $('helpEarth').style.display = mode === 'earth' && !touchOnly ? '' : 'none';
  $('helpStick').style.display = mode === 'fly' && touchOnly ? '' : 'none';
  $('helpTouch').style.display = mode === 'earth' && touchOnly ? '' : 'none';
  $('clickhint').textContent = touchOnly
    ? (mode === 'fly' ? 'Joystick to fly · drag to look around · pinch to go up or down'
      : 'Drag to move · pinch to zoom · twist to turn · two fingers up/down to tilt')
    : mode === 'fly' ? 'Click to look around · WASD to fly'
    : 'Drag to move the map · right-drag to turn · wheel to zoom';
  if (world && controls.mode !== 'orbit') controls.setMode(mode, groundPointAhead());
  modeUI();
}
setNav(navMode);
$('nav').addEventListener('change', (e) => { setNav(e.target.value); e.target.blur(); });

// The settings panel on the right can be folded to its header line, to see
// more of the city. The choice is remembered like the navigation mode.
function setFolded(folded) {
  $('side').classList.toggle('folded', folded);
  $('btnFold').textContent = folded ? '▸' : '▾';
  localStorage.setItem('cityflight.sideFolded', folded ? '1' : '0');
}
// phones start folded (small screen), unless the user unfolded it before
const savedFold = localStorage.getItem('cityflight.sideFolded');
setFolded(savedFold === null ? touchOnly : savedFold === '1');
$('sideHead').addEventListener('click', () => {
  setFolded(!$('side').classList.contains('folded'));
  $('btnFold').blur(); // so Space (flying up) doesn't press the button again
});

// The compass (Earth navigation): its needle points north; a tap turns the
// view back to "north up, looking straight down" (the U key).
$('compass').addEventListener('click', () => { if (controls.mode === 'earth') controls.earth.topDown(); });
// The "?" button shows the help panel on small screens (hidden there by the CSS).
$('btnHelp').addEventListener('click', () => { document.body.classList.toggle('showHelp'); $('btnHelp').blur(); });
// the centre hint disappears at the first touch
renderer.domElement.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'touch') $('clickhint').style.opacity = 0;
});

// Keyboard shortcuts: O orbit, R reset, L labels, T/G time.
addEventListener('keydown', (e) => {
  if (!world || e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  if (e.code === 'KeyO') toggleOrbit();
  if (e.code === 'KeyN') { setNav(navMode === 'fly' ? 'earth' : 'fly'); $('btnOrbit').textContent = 'Orbit (O)'; }
  if (e.code === 'KeyR') resetView();
  if (e.code === 'KeyL') { $('showLabels').checked = !$('showLabels').checked; world.labels.setEnabled($('showLabels').checked); }
  if (e.code === 'KeyT' || e.code === 'KeyG') {
    const t = $('time');
    t.value = THREE.MathUtils.clamp(+t.value + (e.code === 'KeyT' ? 0.25 : -0.25), +t.min, +t.max);
    setTime(+t.value);
  }
});

// How recent the data of a city is, for its card in the start menu (see
// "sources" in meta.json, written by build_city.py). Example:
//   3D buildings: 2016–2023 (mostly 2023)
//   newer buildings: cadastre 29.11.2026, OSM 24.11.2026 · terrain 2021
function dataYears(s) {
  // "2026-11-29" -> "29.11.2026" (the Swiss way of writing dates)
  const day = (d) => d.split('-').reverse().join('.');
  const lines = [];
  if (s.buildings3d) lines.push(`3D buildings: ${s.buildings3d}`);
  const newer = [];
  if (s.cadastre) newer.push(`cadastre ${day(s.cadastre)}`);
  if (s.osm) newer.push(`OSM ${day(s.osm)}`);
  let second = newer.length ? `newer buildings: ${newer.join(', ')}` : '';
  if (s.terrain) second += `${second ? ' · ' : ''}terrain ${s.terrain}`;
  if (second) lines.push(second);
  return lines.join('<br>');
}

// The start screen: one card per city; cities whose data is missing are greyed out.
async function showMenu(errorText) {
  $('hud').style.display = 'none';
  $('menu').classList.remove('hidden');
  let index = [];
  try { index = await loadJSON('data/cities.json'); } catch { /* none built yet */ }
  const built = index.map((c) => c.id);
  const cards = $('cards');
  cards.innerHTML = '';
  for (const c of CITIES) {
    const b = document.createElement('button');
    const ok = built.includes(c.id);
    b.className = 'card' + (ok ? '' : ' missing');
    const src = ok ? index.find((x) => x.id === c.id).sources : null;
    b.innerHTML = `<b class="cond">${c.name}</b><small>${ok ? c.subtitle : 'not built yet'}</small>`
      + (src ? `<small class="years">${dataYears(src)}</small>` : '');
    if (ok) b.addEventListener('click', () => loadCity(c.id).catch(fail));
    cards.appendChild(b);
  }
  $('menuHint').innerHTML = errorText ? `<span class="err">${errorText}</span>`
    : built.length < CITIES.length
      ? 'Build missing cities with <code>flycity_venv\\Scripts\\python tools\\build_city.py &lt;city&gt;</code>'
      : 'Choose a city to start.';
}

// Something went wrong while loading: log it and go back to the menu with the message.
function fail(err) {
  console.error(err);
  $('loading').style.display = 'none';
  showMenu(`Could not load the city: ${err.message}`);
}

// building chunks beyond the haze distance are hidden (they would be ~70% haze anyway)
// Building chunks far away are hidden: beyond ~10 km they would be mostly
// haze anyway, and not drawing them keeps the frame rate high.
const CHUNK_DIST = { high: 14000, medium: 10000, low: VIEW_LIMIT || 6500 };
function cullChunks() {
  const p = camera.position, lim = CHUNK_DIST[quality] + p.y * 2;
  for (const c of world.bchunks) {
    // hidden when too far, or when its real 3D buildings are shown instead (detailed.js)
    const v = !c.replaced && Math.hypot(c.center.x - p.x, c.center.z - p.z) < lim;
    if (c.meshes[0].visible !== v) c.meshes.forEach((m) => { m.visible = v; });
  }
}

// ---------------------------------------------------------------- automatic quality
// If the frame rate stays low (under 25 frames per second, measured over 3 s,
// twice in a row), first draw fewer pixels (render scale 1 -> 0.85 -> 0.7 ->
// 0.6), then go down one quality level, unless the user chose the level
// themselves. The quality is never raised automatically, to avoid going back
// and forth. The first 5 s after loading a city are not measured (downloads).
// (Real time from performance.now(): the frame loop's dt is capped at 0.1 s,
// which would make the 3 s last much longer on a very slow machine.)
const adapt = { t0: 0, frames: 0, slow: 0, wait: 5, until: 0 };
function adaptQuality() {
  const now = performance.now() / 1000;
  if (document.hidden || now < adapt.until) { adapt.t0 = now; adapt.frames = 0; return; }
  if (adapt.wait > 0) { adapt.until = now + adapt.wait; adapt.wait = 0; return; }
  adapt.frames++;
  if (now - adapt.t0 < 3) return;
  const fps = adapt.frames / (now - adapt.t0);
  adapt.t0 = now; adapt.frames = 0;
  adapt.slow = fps < 25 ? adapt.slow + 1 : 0;
  if (adapt.slow < 2) return;
  adapt.slow = 0;
  if (renderScale > 0.65) {
    renderScale = Math.max(0.6, renderScale - 0.15);
    setupComposer();
  } else if (!userQuality && quality !== 'low') {
    quality = quality === 'high' ? 'medium' : 'low';
    renderScale = 1;
    setupComposer();
    $('quality').value = quality;
    toast(`Quality lowered to ${quality === 'low' ? 'Low' : 'Medium'}: change it in Settings`);
  }
  adapt.wait = 2; // let the new settings settle
}

// A short message at the top of the screen, gone after 4 s.
let toastTimer = 0;
function toast(text) {
  $('toast').textContent = text;
  $('toast').classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('on'), 4000);
}

// ---------------------------------------------------------------- loop
// ---- the frame loop -------------------------------------------------------------------
// requestAnimationFrame calls frame() before each screen refresh (~60 times
// per second). Everything that moves or changes is updated here, then drawn.
const clock = new THREE.Clock();
let statT = 0, frames = 0;
function frame() {
  requestAnimationFrame(frame);
  // seconds since the last frame, capped so a hiccup doesn't teleport the camera
  const dt = Math.min(clock.getDelta(), 0.1);
  if (world) {
    controls.update(dt);
    if (renderer.shadowMap.enabled) updateShadow();
    updateTrees(world.trees, camera);
    if (world.lamps) world.lamps.update(camera);
    world.detailed.update(camera); // stream the real 3D buildings near the camera
    if (world.life) world.life.update(dt, camera); // move cars, trams, buses, people, boats
    if (world.vines) world.vines.update(camera); // hide the far vine rows
    world.terr.update(camera); // move the fine terrain patch along
    if (world.roads) world.roads.update(camera); // re-draw the sharp road textures when needed
    cullChunks();
    if (VIEW_LIMIT) {
      // phones: the far terrain (80 km) is only needed near the city's edge
      const p = camera.position, R = world.meta.rect;
      world.far.visible = Math.min(p.x - R.x0, R.x1 - p.x, p.z - R.z0, R.z1 - p.z) < VIEW_LIMIT;
    }
    if (controls.mode === 'earth') { // turn the compass needle with the view
      const yaw = new THREE.Euler().setFromQuaternion(camera.quaternion, 'YXZ').y;
      $('needle').style.transform = `rotate(${yaw}rad)`;
    }
    world.labels.update(camera, innerWidth, innerHeight, dt);
    frames++; statT += dt;
    if (statT > 0.5) {
      const p = camera.position;
      const agl = p.y - heightAt(p.x, p.z);
      $('stats').textContent = `${Math.round(p.y + world.meta.baseAlt)} m a.s.l. · ${Math.round(agl)} m above ground · ` +
        `speed ${Math.round(controls.speed)} · ${Math.round(frames / statT)} fps`;
      frames = 0; statT = 0;
    }
  }
  sky.position.copy(camera.position);
  // lake reflection: High quality only, and only in cities with a lake
  if (world && quality === 'high' && world.meta.lakeLevel !== null) {
    camera.updateMatrixWorld();
    lakeRefl.render(scene, camera, world.meta.lakeLevel + 0.05, world.waterMeshes);
  } else lakeRefl.disable();
  // the shared clock that animates water and fountain
  atmoUniforms.uTime.value += dt;
  if (composer) composer.render(dt);
  else renderer.render(scene, camera); // Low: straight to the screen
  if (world) adaptQuality();
  labelRenderer.render(scene, camera);
}
frame();

// debug handle (console / automation)
// Debug handle: type __cf.info() or __cf.setTime(20) in the browser console
// (F12). Also used by automated screenshot tests.
window.__cf = {
  THREE, camera, scene, renderer, setTime, loadCity,
  farShadow, lakeRefl, get world() { return world; }, get terr() { return world && world.terr; }, get controls() { return controls; },
  ready: () => !!world && $('loading').style.display === 'none',
  info: () => ({
    calls: renderer.info.render.calls, tris: renderer.info.render.triangles,
    pos: camera.position.toArray().map(Math.round), city: world?.id,
  }),
  view(x, y, z, tx, ty, tz) { controls.anim = null; camera.position.set(x, y, z); controls.lookAt(new THREE.Vector3(tx, ty, tz)); },
};

const fromHash = location.hash.slice(1);
showMenu().then(async () => {
  if (fromHash && CITIES.some((c) => c.id === fromHash)) {
    try { await loadJSON(`data/${fromHash}/meta.json`); loadCity(fromHash).catch(fail); } catch { /* not built */ }
  }
});
