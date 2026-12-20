// Loading helpers and the CPU height field used for collision, placement and label occlusion.

// fetch() downloads a URL and returns a "Promise" (a value that arrives later).
// `await` pauses this async function until the answer is there, without
// freezing the page. fetch only fails on network errors, so we also check
// r.ok to turn "404 Not Found" into a real error.
export async function fetchOk(url, options) {
  const r = await fetch(url, options);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r;
}
// Two one-line helpers: download and parse JSON, or download raw bytes (an ArrayBuffer) for our .bin files.
// The JSON files (cities.json, meta.json) are small and say which build is
// online: the browser must always ask the server for them (cache: 'no-cache'),
// never use a copy it kept.
export const loadJSON = async (url) => (await fetchOk(url, { cache: 'no-cache' })).json();
export const loadBin = async (url) => (await fetchOk(url)).arrayBuffer();

// buildings.json.gz is gzip-compressed. Modern browsers can decompress it
// themselves: we "pipe" the download stream through a DecompressionStream.
export async function loadGzJSON(url) {
  const r = await fetchOk(url);
  const stream = r.body.pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(stream).text());
}
// The same for binary files (.bin.gz): the unpacked bytes as an ArrayBuffer.
export async function loadGzBin(url) {
  const r = await fetchOk(url);
  return new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

// The pipeline stores 16-bit grids as "byte planes": first the low byte of every
// value, then the high byte of every value (it compresses better, see
// byte_planes in build_city.py). This puts each value back together.
export function fromBytePlanes(buf) {
  const b = new Uint8Array(buf), n = b.length / 2, q = new Uint16Array(n);
  for (let i = 0; i < n; i++) q[i] = b[i] | (b[n + i] << 8);
  return q;
}

// terrain.bin.gz: each value is the difference to the cell on its left (see
// pack_grid in build_city.py). Adding them up again, row by row, gives the
// heights back. "& 0xffff" undoes the wrap-around of negative differences.
export function unpackGrid(buf, cols) {
  const q = fromBytePlanes(buf);
  for (let i = 0; i < q.length; i += cols)
    for (let j = 1; j < cols; j++) q[i + j] = (q[i + j - 1] + q[i + j]) & 0xffff;
  return q;
}

// surface.bin.gz stores "surface minus terrain": add the terrain back.
export function unpackSurface(buf, terrainQ) {
  const q = fromBytePlanes(buf);
  for (let i = 0; i < q.length; i++) q[i] = (q[i] + terrainQ[i]) & 0xffff;
  return q;
}

/** Uint16-encoded grid -> Float32 heights. Row 0 = north (smallest z). */
// A HeightField is the browser-side twin of the height grids made by the
// Python pipeline. The file stores 16-bit integers; we convert them back to
// heights in metres: height = hmin + stored * hscale.
// It answers "how high is the ground (or roof) at x, z?" — used to keep the
// camera above the ground, to place things and to hide labels behind hills.
export class HeightField {
  constructor(buf, { cols, rows, res, x0, z0, hmin, hscale }) {
    // Typed arrays (Uint16Array, Float32Array...) view raw bytes as numbers: very fast and memory-friendly.
    // buf: the raw file contents, or values already unpacked (a Uint16Array)
    const q = buf instanceof Uint16Array ? buf : new Uint16Array(buf);
    this.data = new Float32Array(q.length);
    for (let i = 0; i < q.length; i++) this.data[i] = hmin + q[i] * hscale;
    Object.assign(this, { cols, rows, res, x0, z0 });
  }
  // Height of grid cell (row i, column j), clamped to the grid so we never read outside it.
  at(i, j) {
    i = Math.min(Math.max(i, 0), this.rows - 1);
    j = Math.min(Math.max(j, 0), this.cols - 1);
    // The 2D grid is stored in one long 1D array, row after row.
    return this.data[i * this.cols + j];
  }
  /** bilinear height at world x,z */
  // Same bilinear blending as City.sample() in build_city.py: smooth height between cells.
  sample(x, z) {
    const fj = (x - this.x0) / this.res, fi = (z - this.z0) / this.res;
    const j = Math.floor(fj), i = Math.floor(fi), tj = fj - j, ti = fi - i;
    return (this.at(i, j) * (1 - tj) + this.at(i, j + 1) * tj) * (1 - ti)
         + (this.at(i + 1, j) * (1 - tj) + this.at(i + 1, j + 1) * tj) * ti;
  }
  // Is (x, z) inside the grid?
  inside(x, z) {
    const fj = (x - this.x0) / this.res, fi = (z - this.z0) / this.res;
    return fj >= 0 && fi >= 0 && fj <= this.cols - 1 && fi <= this.rows - 1;
  }
}

// Colours: images and CSS use "sRGB" values (0-255) which are not
// proportional to light intensity. Lighting maths must happen in "linear"
// space, so we convert. A LUT (look-up table) pre-computes the 256 possible values.
export const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const LUT = new Float32Array(256).map((_, i) => srgbToLinear(i / 255));
/** 0xRRGGBB (sRGB) -> [r,g,b] linear */
export const hexLinear = (h) => [LUT[(h >> 16) & 255], LUT[(h >> 8) & 255], LUT[h & 255]];
export const byteLinear = (b) => LUT[b];

/** small deterministic hash -> [0,1) */
// Turns an integer into a pseudo-random number between 0 and 1, always the
// same for the same input. Used to vary things (e.g. window patterns) in a
// stable way: no flickering between reloads.
export function hash01(n) {
  n = (n ^ 61) ^ (n >>> 16); n = (n + (n << 3)) | 0; n ^= n >>> 4; n = Math.imul(n, 0x27d4eb2d); n ^= n >>> 15;
  return (n >>> 0) / 4294967296;
}
