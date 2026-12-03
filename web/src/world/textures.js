import * as THREE from 'three';

// Procedural textures: the facade "atlas" (6 facade styles), night windows, ground detail noise.

// A tiny "linear congruential" random generator: seed -> next seed with one
// multiplication and addition. Same seed = same sequence = same textures every time.
function rng(seed) {
  return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
}

// Shared with buildings.js so wall texture coordinates match the drawing below.
// Each style covers 4 bays (window columns) of 3 m x 4 floors; the 6 styles are
// stacked vertically in one image (an "atlas"), style 0 at the top.
//   0 old town (shutters)   1 classic (stone frames)   2 modern (window bands)
//   3 office (glass)        4 industrial (metal panels)
//   5 plain (no windows: silos, tanks)
export const FACADE = { bayW: 3.0, bays: 4, floors: 4, styles: 6 };

// Draw the facade atlas with the HTML canvas 2D API (like drawing in Paint with
// code), then upload it as a texture. Two canvases of the same layout:
//   c = the colour texture (plaster, windows, shutters, shop fronts...),
//   e = the "emissive" texture: black except windows that are lit at night.
// Inside one style block, the top 3 rows are upper floors and the bottom row is
// the ground floor (buildings.js repeats the upper rows for tall buildings).
export function makeFacadeTextures(renderer, floorH) {
  const W = 512, BH = 512, N = FACADE.styles, H = BH * N;
  const bay = W / 4, fl = BH / 4;
  const pxm = fl / floorH; // pixels per metre (vertical)
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const e = document.createElement('canvas'); e.width = W; e.height = H;
  // willReadFrequently: speckle() reads the pixels back many times (keeps the canvas in memory, not on the GPU)
  const g = c.getContext('2d', { willReadFrequently: true }), ge = e.getContext('2d');
  const r = rng(12345);
  ge.fillStyle = '#000'; ge.fillRect(0, 0, W, H);

  // ---- small drawing helpers -----------------------------------------------------
  // fill the whole canvas with a colour plus random per-pixel noise (plaster, render...)
  const speckle = (oy, base, amount) => {
    g.fillStyle = base; g.fillRect(0, oy, W, BH);
    const img = g.getImageData(0, oy, W, BH);
    for (let i = 0; i < img.data.length; i += 4) {
      const n = (r() - 0.5) * amount;
      img.data[i] += n; img.data[i + 1] += n; img.data[i + 2] += n;
    }
    g.putImageData(img, 0, oy);
  };
  // a window pane with a diagonal gradient (looks like a reflection)
  const glass = (x, y, w, h, tint = ['#7d8994', '#4c5865', '#5b6672']) => {
    const gr = g.createLinearGradient(x, y, x + w * 0.6, y + h);
    gr.addColorStop(0, tint[0]); gr.addColorStop(0.5, tint[1]); gr.addColorStop(1, tint[2]);
    g.fillStyle = gr; g.fillRect(x, y, w, h);
  };
  // with probability p, paint this window as lit in the emissive texture
  const WARM = ['#ffd38a', '#ffe6bd', '#ffc070', '#fff1d8', '#ffb45c'];
  const COOL = ['#e8f0ff', '#fff6e0', '#dfe9ff'];
  const lit = (x, y, w, h, p, cols = WARM) => {
    if (r() > p) return;
    ge.fillStyle = cols[Math.floor(r() * cols.length)];
    ge.globalAlpha = 0.55 + r() * 0.45; ge.fillRect(x, y, w, h); ge.globalAlpha = 1;
  };
  const rect = (col, x, y, w, h) => { g.fillStyle = col; g.fillRect(x, y, w, h); };

  // ---- style 0: old town, shutters ------------------------------------------------
  {
    const oy = 0;
    speckle(oy, '#f0eee9', 14);
    for (let f = 0; f < 3; f++) {
      const y0 = oy + f * fl;
      rect('rgba(0,0,0,0.10)', 0, y0 + fl - 3, W, 3); // floor band
      rect('rgba(255,255,255,0.25)', 0, y0 + fl - 6, W, 3);
      for (let b = 0; b < 4; b++) {
        const ww = 1.0 * pxm, wh = 1.45 * pxm;
        const x = b * bay + (bay - ww) / 2, y = y0 + fl - 0.9 * pxm - wh;
        const shutters = r();
        if (shutters < 0.45) {
          g.fillStyle = shutters < 0.25 ? '#5f7458' : '#6f7779';
          g.fillRect(x - 0.5 * pxm, y, 0.46 * pxm, wh); g.fillRect(x + ww + 0.04 * pxm, y, 0.46 * pxm, wh);
          g.fillStyle = 'rgba(0,0,0,0.25)';
          for (let k = 0; k < wh; k += 5) { g.fillRect(x - 0.5 * pxm, y + k, 0.46 * pxm, 1); g.fillRect(x + ww + 0.04 * pxm, y + k, 0.46 * pxm, 1); }
        }
        rect('#d9d5cc', x - 4, y - 4, ww + 8, wh + 8); // frame
        glass(x, y, ww, wh);
        rect('#e8e4dc', x + ww / 2 - 1.5, y, 3, wh); rect('#e8e4dc', x, y + wh * 0.38, ww, 3); // window cross
        rect('#cfcac0', x - 7, y + wh + 2, ww + 14, 5); // sill
        rect('rgba(0,0,0,0.18)', x - 7, y + wh + 7, ww + 14, 3);
        lit(x, y, ww, wh, 0.34);
      }
    }
    const y0 = oy + 3 * fl; // ground floor: shops or plain windows
    rect('rgba(70,60,50,0.22)', 0, y0, W, fl);
    rect('#9a948a', 0, oy + BH - 0.55 * pxm, W, 0.55 * pxm); // plinth
    rect('rgba(0,0,0,0.18)', 0, y0, W, 4);
    for (let b = 0; b < 4; b++) {
      const shop = r() < 0.6;
      const ww = (shop ? 2.3 : 1.2) * pxm, wh = (shop ? 2.3 : 2.4) * pxm;
      const x = b * bay + (bay - ww) / 2, y = oy + BH - 0.3 * pxm - wh;
      rect('#4a4540', x - 4, y - 4, ww + 8, wh + 4);
      glass(x, y, ww, wh);
      if (shop) rect(['#7a2e2a', '#2f4a5e', '#5a5a52', '#6b5a3a'][b], x - 6, y - 0.32 * pxm, ww + 12, 0.28 * pxm); // awning (kept inside its row)
      lit(x, y, ww, wh, shop ? 0.75 : 0.3);
    }
  }

  // ---- style 1: classic, stone window frames and cornices ------------------------------
  {
    const oy = BH;
    speckle(oy, '#efe9dd', 12);
    for (let f = 0; f < 3; f++) {
      const y0 = oy + f * fl;
      rect('#e3dccd', 0, y0 + fl - 0.25 * pxm, W, 0.25 * pxm); // moulded floor band
      rect('rgba(0,0,0,0.14)', 0, y0 + fl - 0.25 * pxm, W, 2);
      for (let b = 0; b < 4; b++) {
        const ww = 1.05 * pxm, wh = 1.75 * pxm;
        const x = b * bay + (bay - ww) / 2, y = y0 + fl - 0.75 * pxm - wh;
        rect('#d8cfbd', x - 0.18 * pxm, y - 0.18 * pxm, ww + 0.36 * pxm, wh + 0.3 * pxm); // stone surround
        rect('#cfc5b1', x - 0.3 * pxm, y - 0.42 * pxm, ww + 0.6 * pxm, 0.16 * pxm); // little cornice above
        rect('rgba(0,0,0,0.2)', x - 0.3 * pxm, y - 0.26 * pxm, ww + 0.6 * pxm, 2);
        glass(x, y, ww, wh);
        rect('#ebe6db', x + ww / 2 - 1.5, y, 3, wh);
        for (let k = 1; k < 3; k++) rect('#ebe6db', x, y + (wh * k) / 3, ww, 2); // small panes
        lit(x, y, ww, wh, 0.3);
      }
    }
    const y0 = oy + 3 * fl; // ground floor: rusticated stone with tall openings
    rect('#ddd3c0', 0, y0, W, fl);
    for (let k = 0; k < fl; k += 0.42 * pxm) rect('rgba(0,0,0,0.13)', 0, y0 + k, W, 2); // horizontal grooves
    for (let b = 0; b < 4; b++) {
      const door = b === 1;
      const ww = (door ? 1.5 : 1.3) * pxm, wh = (door ? 2.6 : 2.2) * pxm;
      const x = b * bay + (bay - ww) / 2, y = oy + BH - (door ? 0.1 : 0.6) * pxm - wh;
      rect('#c9bea8', x - 0.15 * pxm, y - 0.2 * pxm, ww + 0.3 * pxm, wh + 0.2 * pxm);
      if (door) rect('#4f3a2c', x, y, ww, wh); else glass(x, y, ww, wh);
      lit(x, y, ww, wh, door ? 0.1 : 0.4);
    }
  }

  // ---- style 2: modern residential, horizontal window bands and balconies ------------------
  {
    const oy = 2 * BH;
    speckle(oy, '#f2f1ee', 8);
    for (let f = 0; f < 3; f++) {
      const y0 = oy + f * fl;
      const wy = y0 + fl - 0.85 * pxm - 1.5 * pxm;
      for (let b = 0; b < 4; b++) {
        const x = b * bay + 0.25 * pxm, ww = bay - 0.5 * pxm;
        rect('#3f444a', x - 3, wy - 3, ww + 6, 1.5 * pxm + 6); // dark frame
        glass(x, wy, ww, 1.5 * pxm, ['#8d99a3', '#55616c', '#6a7680']);
        rect('#3f444a', x + ww * 0.5 - 2, wy, 4, 1.5 * pxm); // mullion
        lit(x, wy, ww, 1.5 * pxm, 0.33);
      }
      rect('#b9b9b6', 0, y0 + fl - 0.3 * pxm, W, 0.3 * pxm); // balcony slab
      rect('rgba(150,175,190,0.35)', 0, y0 + fl - 0.3 * pxm - 0.9 * pxm, W, 0.9 * pxm); // glass railing
      rect('rgba(0,0,0,0.18)', 0, y0 + fl - 2, W, 2);
    }
    const y0 = oy + 3 * fl; // ground floor: large glazing
    rect('#55595e', 0, y0, W, fl);
    for (let b = 0; b < 4; b++) {
      const x = b * bay + 0.15 * pxm, ww = bay - 0.3 * pxm, wh = 2.5 * pxm;
      glass(x, oy + BH - 0.1 * pxm - wh, ww, wh, ['#8a959e', '#4d5862', '#626e78']);
      lit(x, oy + BH - 0.1 * pxm - wh, ww, wh, 0.5);
    }
  }

  // ---- style 3: office, glass curtain wall ------------------------------------------
  {
    const oy = 3 * BH;
    rect('#3c4650', 0, oy, W, BH);
    for (let f = 0; f < 4; f++) {
      const y0 = oy + f * fl;
      const gh = (f === 3 ? 0.92 : 0.78) * fl; // glass height (taller lobby on the ground floor)
      glass(0, y0, W, gh, ['#9fb2c2', '#5d7286', '#7b90a2']);
      rect('#2e353d', 0, y0 + gh, W, fl - gh); // dark "spandrel" band at each floor slab
      for (let k = 0; k < 8; k++) rect('#2b3138', k * (W / 8) - 2, y0, 4, gh); // vertical mullions
      for (let k = 0; k < 8; k++) lit(k * (W / 8) + 2, y0, W / 8 - 4, gh, f === 3 ? 0.7 : 0.45, COOL);
    }
  }

  // ---- style 4: industrial, corrugated metal and high window strips ----------------------
  {
    const oy = 4 * BH;
    speckle(oy, '#c9cbc8', 10);
    for (let x = 0; x < W; x += 6) rect(x % 12 ? 'rgba(0,0,0,0.07)' : 'rgba(255,255,255,0.12)', x, oy, 3, BH); // corrugation
    for (let f = 0; f < 3; f++) {
      const y0 = oy + f * fl;
      const wy = y0 + 0.35 * pxm;
      rect('#7c8186', 0, wy - 3, W, 0.7 * pxm + 6);
      for (let b = 0; b < 8; b++) {
        const x = b * (W / 8) + 4;
        glass(x, wy, W / 8 - 8, 0.7 * pxm, ['#9aa6ae', '#66727c', '#7a868f']);
        lit(x, wy, W / 8 - 8, 0.7 * pxm, 0.15, COOL);
      }
    }
    const y0 = oy + 3 * fl; // ground floor: roller doors
    for (let b = 0; b < 4; b++) {
      const door = b % 2 === 0;
      const ww = (door ? 2.5 : 1.0) * pxm, wh = (door ? 2.8 : 1.0) * pxm;
      const x = b * bay + (bay - ww) / 2, y = door ? oy + BH - wh : y0 + 0.9 * pxm;
      if (door) {
        rect('#8b9096', x, y, ww, wh);
        for (let k = 0; k < wh; k += 6) rect('rgba(0,0,0,0.15)', x, y + k, ww, 2); // door ribs
      } else { glass(x, y, ww, wh); lit(x, y, ww, wh, 0.3); }
    }
  }

  // ---- style 5: plain, no windows (silos, tanks): weathered concrete ----------------------
  {
    const oy = 5 * BH;
    speckle(oy, '#cfcdc6', 14);
    // faint vertical seams between the formwork panels / metal sheets
    for (let x = 0; x < W; x += W / 8) rect('rgba(0,0,0,0.06)', x, oy, 2, BH);
    // darker streaks running down from the top (rain)
    for (let k = 0; k < 40; k++) {
      const x = r() * W, h = (0.2 + r() * 0.6) * BH;
      rect(`rgba(60,60,55,${0.03 + r() * 0.05})`, x, oy, 1 + r() * 3, h);
    }
    // (the emissive texture stays black here: no lit windows at night)
  }

  // canvas -> three.js texture that repeats (RepeatWrapping) along long walls
  const mk = (cv, srgb) => {
    const t = new THREE.CanvasTexture(cv);
    t.wrapS = THREE.RepeatWrapping; t.wrapT = THREE.ClampToEdgeWrapping; // styles are stacked: never wrap vertically
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    return t;
  };
  return { map: mk(c, true), emissive: mk(e, true) };
}

// A soft grey "value noise" texture: random pixels at several sizes (32, 16,
// 8... cells), each scaled up smoothly and blended. Used for ground, roof
// and water variation. Drawing it 3x3 times makes it tile without seams.
export function makeNoiseTexture(size = 256, seed = 7) {
  const c = document.createElement('canvas'); c.width = c.height = size;
  const g = c.getContext('2d');
  const r = rng(seed);
  // layered value noise via scaled random blocks
  g.fillStyle = '#808080'; g.fillRect(0, 0, size, size);
  for (const [cell, alpha] of [[32, 0.5], [16, 0.35], [8, 0.25], [4, 0.2], [2, 0.15]]) {
    const n = size / cell;
    const s = document.createElement('canvas'); s.width = s.height = n;
    const sg = s.getContext('2d'); const id = sg.createImageData(n, n);
    for (let i = 0; i < id.data.length; i += 4) { const v = r() * 255; id.data[i] = id.data[i + 1] = id.data[i + 2] = v; id.data[i + 3] = 255; }
    sg.putImageData(id, 0, 0);
    g.globalAlpha = alpha; g.imageSmoothingEnabled = true;
    // draw 3x3 tiled for seamless smoothing
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) g.drawImage(s, dx * size, dy * size, size, size);
  }
  g.globalAlpha = 1;
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.NoColorSpace;
  return t;
}

// Ground detail textures (used by groundDetailPart in terrain.js): small 256 px
// tiles covering 3 m x 3 m, mostly grey around 0.5 so that "x 2" gives a factor
// around 1 that only adds light/dark variation (and a slight tint) to the ground.
// Everything is drawn with "wrap-around" (also at x +/- size, y +/- size), so the
// tiles repeat without visible seams.
export function makeGroundDetailTextures(renderer) {
  const S = 256;
  const r = rng(4242);
  const make = (draw) => {
    const c = document.createElement('canvas'); c.width = c.height = S;
    const g = c.getContext('2d');
    g.fillStyle = '#808080'; g.fillRect(0, 0, S, S);
    // call draw() 9 times shifted by the tile size: anything crossing an edge
    // reappears on the opposite side, which makes the tile seamless
    const wrapped = (fn) => { for (const dx of [-S, 0, S]) for (const dy of [-S, 0, S]) { g.save(); g.translate(dx, dy); fn(g); g.restore(); } };
    draw(g, wrapped);
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = THREE.NoColorSpace; // these are multiplication factors, not colours
    t.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    return t;
  };
  // grass: thousands of short light and dark strokes ("blades"), mostly upright
  const grass = make((g, wrapped) => {
    const blades = [];
    for (let k = 0; k < 2600; k++) {
      blades.push([r() * S, r() * S, (r() - 0.5) * 0.8, 3 + r() * 7, r() < 0.5 ? 'rgba(255,255,230,0.22)' : 'rgba(0,20,0,0.22)']);
    }
    wrapped((c) => {
      c.lineWidth = 1.2;
      for (const [x, y, a, len, col] of blades) {
        c.strokeStyle = col; c.beginPath(); c.moveTo(x, y); c.lineTo(x + Math.sin(a) * len, y - Math.cos(a) * len); c.stroke();
      }
    });
  });
  // paving: 4 x 4 slabs (75 cm) with dark joints and a slightly different shade each
  const paving = make((g) => {
    const n = 4, sz = S / n;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const v = Math.round(118 + r() * 22);
      g.fillStyle = `rgb(${v},${v},${v - 3})`; g.fillRect(i * sz, j * sz, sz, sz);
      for (let k = 0; k < 60; k++) { g.fillStyle = r() < 0.5 ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.08)'; g.fillRect(i * sz + r() * sz, j * sz + r() * sz, 2, 2); }
    }
    g.fillStyle = 'rgba(40,36,32,0.55)';
    for (let k = 0; k < n; k++) { g.fillRect(k * sz, 0, 2, S); g.fillRect(0, k * sz, S, 2); } // joints (at the edges too: seamless)
  });
  // forest floor: overlapping dark and light-brown blotches (leaves, soil, needles)
  const forest = make((g, wrapped) => {
    const spots = [];
    for (let k = 0; k < 900; k++) spots.push([r() * S, r() * S, 1 + r() * 4, r() < 0.55 ? 'rgba(40,25,10,0.18)' : 'rgba(255,220,160,0.16)']);
    wrapped((c) => { for (const [x, y, rad, col] of spots) { c.fillStyle = col; c.beginPath(); c.arc(x, y, rad, 0, 6.2832); c.fill(); } });
  });
  return { grass, paving, forest };
}
