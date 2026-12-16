// Shot structure of one video: picture band (letterbox), cuts, shots, outro / end card, transitions.
"use strict";
const cp = require("child_process");
const L = require("./lib");

/**
 * The picture band inside a letterboxed / pillarboxed upload: {w, h, x, y} (even) or null for a full frame.
 * 1. cropdetect per frame (from `ss` to `until`; the tail after `until` ignored): 10th / 90th percentile extents.
 * 2. Refine each edge: a burned-in watermark or caption on the black bar (TikTok logo + @name) makes cropdetect
 *    include the bar. A line belongs to the picture only if, in some frame, more than half of its pixels are
 *    lit; lines at the edge that never are (a few letters on black) are cut off.
 */
function band(file, info, until, ss = 0) {
  if (!info.video) return null;
  const W = info.video.width, H = info.video.height;
  const span = Math.min(240, Math.max(0.2, (until || info.duration) - ss - (ss ? 0 : 0.5)));
  const fps = span < 10 ? 8 : 2, seek = ss ? ["-ss", String(ss)] : [];
  const r = cp.spawnSync("ffmpeg", ["-v", "info", ...seek, "-i", file, "-t", String(span), "-vf", `fps=${fps},cropdetect=limit=24:round=2:reset=1`, "-an", "-f", "null", "-"], { encoding: "utf8", maxBuffer: 1 << 28 });
  const c = [...(r.stderr || "").matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)].map((m) => m.slice(1).map(Number));
  if (c.length < 3) return null;
  const q = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
  let x0 = q(c.map((v) => v[2]), 0.1), y0 = q(c.map((v) => v[3]), 0.1);
  let x1 = q(c.map((v) => v[2] + v[0]), 0.9), y1 = q(c.map((v) => v[3] + v[1]), 0.9);
  if (x1 - x0 >= W - 16 && y1 - y0 >= H - 16) return null;           // full frame: nothing to refine
  // 2. coverage of each line, at full resolution of the source's lines (sampled every 2 px along them)
  const raw = L.run("ffmpeg", ["-v", "error", ...seek, "-i", file, "-t", String(span), "-vf", `fps=${fps / 2}`, "-pix_fmt", "gray", "-an", "-f", "rawvideo", "-"]);
  const n = Math.floor(raw.length / (W * H));
  if (n >= 2) {
    const rowCov = (y) => { let best = 0; for (let f = 0; f < n; f++) { const o = f * W * H + y * W; let k = 0, t = 0; for (let x = x0; x < x1; x += 2) { t++; if (raw[o + x] > 24) k++; } best = Math.max(best, k / t); } return best; };
    const colCov = (x) => { let best = 0; for (let f = 0; f < n; f++) { const o = f * W * H + x; let k = 0, t = 0; for (let y = y0; y < y1; y += 2) { t++; if (raw[o + y * W] > 24) k++; } best = Math.max(best, k / t); } return best; };
    const maxY = (y1 - y0) * 0.25, maxX = (x1 - x0) * 0.25;
    let k = 0; while (k < maxY && rowCov(y1 - 1 - k) < 0.5) k++; y1 -= k;
    k = 0; while (k < maxY && rowCov(y0 + k) < 0.5) k++; y0 += k;
    k = 0; while (k < maxX && colCov(x1 - 1 - k) < 0.5) k++; x1 -= k;
    k = 0; while (k < maxX && colCov(x0 + k) < 0.5) k++; x0 += k;
  }
  y0 += y0 % 2; x0 += x0 % 2;
  let w = x1 - x0, h = y1 - y0;
  w -= w % 2; h -= h % 2;
  if ((w >= W - 16 && h >= H - 16) || w < W * 0.3 || h < H * 0.3) return null;
  return { w, h, x: x0, y: y0 };
}

/** analyse(file) → {info, band, cuts, shots, outro, transitions, stats} */
function analyse(file, opt = {}) {
  const info = L.probe(file);
  if (!info.video) throw new Error(`${file}: no video stream`);
  const dur = info.duration;
  const stats = L.frameStats(file, 4);
  // ---- outro / end card: a static tail (≥ 1 s of frames whose stats barely move), from the cut before it
  let outro = null;
  { let k = stats.length - 1;
    const still = (i) => i > 0 && Math.abs(stats[i].y - stats[i - 1].y) < 0.8 && Math.abs((stats[i].sat || 0) - (stats[i - 1].sat || 0)) < 0.8;
    while (k > 0 && still(k)) k--;
    const staticFrom = stats[k] ? stats[k].t : dur;
    if (dur - staticFrom >= 1.0 && staticFrom > dur * 0.4) outro = { staticFrom: L.fmt(staticFrom) };
  }
  let scores = L.sceneScores(file, null);
  if (outro) {
    // the end card usually animates in for 0.5–2 s: start the outro at the strongest cut in the 3 s before it
    // the end card animates in for 0.5–2 s: the outro starts at the LAST cut-like peak before the frames go still
    const win = scores.filter(([t, s]) => t >= outro.staticFrom - 2.5 && t <= outro.staticFrom + 0.3 && s > 0.15);
    const last = win[win.length - 1];
    // …or where frames start to look like the end card (a fade in has no cut peak): the later of the two
    const ref = stats.find((r) => r.t >= outro.staticFrom) || stats[stats.length - 1];
    let j = stats.indexOf(ref);
    while (j > 0 && Math.abs(stats[j - 1].y - ref.y) < 10 && Math.abs((stats[j - 1].sat || 0) - (ref.sat || 0)) < 12 && stats[j - 1].t > outro.staticFrom - 3) j--;
    outro.at = L.fmt(Math.max(last ? last[0] : 0, j > 0 ? stats[j].t - 0.125 : 0) || outro.staticFrom);
  }
  if (opt.outroAt != null) outro = { at: +opt.outroAt, manual: true };
  const end = outro ? outro.at : dur;
  const bnd = opt.band === false ? null : band(file, info, end);
  if (bnd) scores = L.sceneScores(file, `${bnd.w}:${bnd.h}:${bnd.x}:${bnd.y}`);
  // ---- cuts: local maxima above threshold, ≥ 0.2 s apart; adaptive threshold for edits with soft cuts
  const pick = (th) => { const c = []; for (let i = 1; i < scores.length - 1; i++) { const [t, s] = scores[i]; if (t >= end - 0.05) break;
      if (s >= th && s >= scores[i - 1][1] && s >= scores[i + 1][1] && (!c.length || t - c[c.length - 1] > 0.2)) c.push(L.fmt(t)); } return c; };
  // 0.15 on 160-px frames matched a hand-checked cut list of a 5-minute fan edit (107 cuts: 2 missed, 0 false);
  // 0.3 missed every soft or dark cut. Raise it only when camera motion is read as cuts.
  let th = opt.threshold || 0.15, cuts = pick(th);
  if (!opt.threshold && cuts.length / Math.max(1, end) < 0.05 && end > 20) { th = 0.1; cuts = pick(th); }
  // ---- shots, with per-shot luma / motion so callers can drop black, flash and effect-heavy segments
  const bounds = [0, ...cuts, end];
  const shots = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const s = bounds[i], e = bounds[i + 1];
    const st = stats.filter((r) => r.t >= s + 0.05 && r.t < e - 0.05), sc = scores.filter(([t]) => t > s + 0.05 && t < e - 0.05).map((q) => q[1]);
    const y = st.length ? L.median(st.map((r) => r.y)) : 0, yr = st.length ? Math.max(...st.map((r) => r.y)) - Math.min(...st.map((r) => r.y)) : 0;
    const motion = sc.length ? sc.reduce((a, b) => a + b, 0) / sc.length : 0;
    const flags = [];
    if (e - s < (opt.minShot || 0.4)) flags.push("short");
    if (y < 10) flags.push("black");
    if (yr > 90) flags.push("flashing");
    if (motion > 0.18) flags.push("effects");          // constant frame churn: glitch / shake / overlay effects baked in
    shots.push({ i, start: L.fmt(s), end: L.fmt(e), dur: L.fmt(e - s), y: L.fmt(y, 1), motion: L.fmt(motion, 3), flags });
  }
  // ---- transitions at each cut: dip to black / white flash / fast motion transition / hard cut
  const transitions = cuts.map((t) => {
    const w = stats.filter((r) => Math.abs(r.t - t) <= 0.35);
    const minY = Math.min(...w.map((r) => r.y)), maxY = Math.max(...w.map((r) => r.y));
    const around = stats.filter((r) => Math.abs(r.t - t) > 0.4 && Math.abs(r.t - t) < 1.2).map((r) => r.y);
    const base = around.length ? L.median(around) : 40;
    const busy = scores.filter(([u, s]) => Math.abs(u - t) <= 0.2 && s > th * 0.5).length;
    const type = minY < 10 && base > 20 ? "dip-black" : maxY > base + 45 ? "flash" : busy >= 4 ? "motion" : "cut";
    return { t, type };
  });
  return { file, info, band: bnd, threshold: th, cuts, shots, outro, transitions, stats };
}
module.exports = { analyse, band };
