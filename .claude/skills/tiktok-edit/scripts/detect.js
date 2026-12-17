// Black-bar and exposed-corner detection on decoded frames, shared by qc.js and the self-test.
// A BAR is a strip along an edge that is flat black all along (no texture) and ends in a straight edge where the
// picture starts; a dark background, a vignette or a fade is not one. An EXPOSED CORNER is the black triangle a
// rotated or shaken picture leaves: the corner square black while the pixels just inside it are lit.
"use strict";
/** lumaAt(f, x, y) → 0…255 for frame f of a W × H picture */
function detector(lumaAt, W, H) {
  // a bar = lines at an edge that are black while the picture next to them is not (thin or thick)
  const lineY = (f, side, k) => {           // brightest pixel (≈ 98th percentile) of line k (0 = outermost) on a side:
    const v = [];                           // a real bar is black all along; dark clothing has highlights
    if (side < 2) { const x = side === 0 ? k : W - 1 - k; for (let y = 0; y < H; y += 2) v.push(lumaAt(f, x, y)); }
    else { const y = side === 2 ? k : H - 1 - k; for (let x = 0; x < W; x += 2) v.push(lumaAt(f, x, y)); }
    v.sort((p, q) => p - q);
    return v[Math.floor(v.length * 0.98)];
  };
  const lineSd = (f, side, k) => {
    const v = [];
    if (side < 2) { const x = side === 0 ? k : W - 1 - k; for (let y = 0; y < H; y += 2) v.push(lumaAt(f, x, y)); }
    else { const y = side === 2 ? k : H - 1 - k; for (let x = 0; x < W; x += 2) v.push(lumaAt(f, x, y)); }
    const m = v.reduce((p, q) => p + q, 0) / v.length;
    return Math.sqrt(v.reduce((p, q) => p + (q - m) ** 2, 0) / v.length);
  };
  /** the black triangle a rotated or shaken picture leaves in a corner, while the frame itself is lit */
  const cornerExposed = (f) => {
    const C = Math.max(3, Math.round(Math.min(W, H) * 0.04)), out = [];
    for (const [cx, cy, nm] of [[0, 0, "top-left"], [W - C, 0, "top-right"], [0, H - C, "bottom-left"], [W - C, H - C, "bottom-right"]]) {
      let mx = 0; for (let y = cy; y < cy + C; y++) for (let x = cx; x < cx + C; x++) mx = Math.max(mx, lumaAt(f, x, y));
      const ix = cx === 0 ? C + 2 : W - C - 3, iy = cy === 0 ? C + 2 : H - C - 3;
      if (mx < 10 && lumaAt(f, ix, iy) > 35) out.push(nm);
    }
    return out;
  };
  const barSize = (f, side) => {
    const max = Math.floor((side < 2 ? W : H) * 0.25);
    let k = 0;
    while (k < max && lineY(f, side, k) < 14) k++;
    if (k >= 1 && lineSd(f, side, 0) > 3) return 0;        // a bar is flat black; a dark scene has texture
    if (!(k >= 1 && k < max && lineY(f, side, k + 2) > 40)) return 0;
    // a real bar ends in a straight edge: the line just inside is clearly brighter than the bar along a good part of the edge.
    // A dark background next to the frame edge only brightens in patches, so it is not a bar.
    let up = 0, all = 0;
    const step = (x, y, x2, y2) => { all++; if (lumaAt(f, x2, y2) - lumaAt(f, x, y) > 12) up++; };
    if (side < 2) { const x = side === 0 ? k - 1 : W - k, x2 = side === 0 ? k + 2 : W - 3 - k; for (let y = 0; y < H; y += 2) step(x, y, x2, y); }
    else { const y = side === 2 ? k - 1 : H - k, y2 = side === 2 ? k + 2 : H - 3 - k; for (let x = 0; x < W; x += 2) step(x, y, x, y2); }
    return up >= 0.18 * all ? k : 0;   // measured: real bars 0.22+, dark backgrounds 0.03–0.11
  };
  return { barSize, cornerExposed, lineY, lineSd };
}
module.exports = { detector };
