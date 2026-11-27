import * as THREE from 'three';
import { byteLinear } from '../data.js';

/** bridges.json: { v: [x,y,z...], i: [...], c: [r,g,b bytes...] } -> flat-shaded mesh */
// All bridges of the city in one mesh. The pipeline already computed every
// vertex; here we only copy them into typed arrays. Each triangle gets its own
// 3 vertices (non-indexed) so computeVertexNormals() gives flat faces.
// DoubleSide: draw both sides of each face (parapets are thin single faces).
export function buildBridges(data) {
  if (!data.v.length) return null;
  const idx = data.i, n = idx.length;
  const pos = new Float32Array(n * 3), col = new Float32Array(n * 3);
  for (let k = 0; k < n; k++) {
    const q = idx[k] * 3;
    pos[3 * k] = data.v[q]; pos[3 * k + 1] = data.v[q + 1]; pos[3 * k + 2] = data.v[q + 2];
    col[3 * k] = byteLinear(data.c[q]); col[3 * k + 1] = byteLinear(data.c[q + 1]); col[3 * k + 2] = byteLinear(data.c[q + 2]);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.computeVertexNormals();
  const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, side: THREE.DoubleSide }));
  m.castShadow = m.receiveShadow = true;
  m.matrixAutoUpdate = false;
  return m;
}
