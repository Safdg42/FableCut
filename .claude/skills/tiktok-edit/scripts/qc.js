#!/usr/bin/env node
// Quality control of a rendered edit, against the plan. Measures the FILE, not the project:
//  · format: size, fps, length (vs the music window), codecs
//  · cuts: every planned cut is in the file (±2 frames), and no unplanned cut appears inside a shot
//    (= the source window ran into the neighbouring shot)
//  · black edges / bars on any side, black frames (outside intentional dips), the drop's flash on time
//  · loudness (EBU R128 integrated, true peak) and that the audio covers the whole video
//  · sheets for Claude: transitions_sheet.jpg (±2 frames round every cut) and overview_sheet.jpg (every 0.5 s)
//   node qc.js [file.mp4] --job name [--mode preview|final]   → <job>/qc.json; exit code 1 when a hard check fails
//   without a file: the one export.js last wrote for that mode (it may carry a _1 suffix when the name was taken)
"use strict";
const fs = require("fs"), path = require("path");
const L = require("./lib");
const a = L.args(), cfg = L.config(a), job = L.jobDir(a);
const last = path.join(job, `export_${a.mode || "preview"}.json`);
const file = a._[0] || (fs.existsSync(last) && L.jread(last).file);
if (!file) { console.error("usage: qc.js [file.mp4] --job name [--mode preview|final]"); process.exit(2); }
console.log(`qc: ${file}`);
const plan = L.jread(path.join(job, "plan.json"));
const info = L.probe(file);
const fps = cfg.canvas.fps, W = 180, H = 320, FR = W * H * 3;
const issues = [], notes = [];
const hard = (s) => issues.push(s);

// ---- format
const [cw, ch] = [info.video.width, info.video.height];
if (Math.abs(info.video.fps - fps) > 0.01) hard(`frame rate ${info.video.fps}, expected ${fps}`);
if (cw * 16 !== ch * 9) hard(`picture ${cw}x${ch} is not 9:16`);
const want = plan.music.duration;
if (Math.abs(info.duration - want) > 2 / fps + 0.05) hard(`length ${info.duration.toFixed(3)}s, plan ${want}s`);
if (!info.audio) hard("no audio stream");
notes.push(`${cw}x${ch} ${info.video.fps} fps ${info.video.codec}/${info.audio ? info.audio.codec + " " + info.audio.sampleRate + " Hz" : "-"} ${info.duration.toFixed(2)}s ${(info.size / 1e6).toFixed(1)} MB`);

// ---- one small decode of every frame
const raw = L.run("ffmpeg", ["-v", "error", "-i", file, "-vf", `scale=${W}:${H}`, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
const n = Math.floor(raw.length / FR);
const lumaAt = (f, x, y) => { const o = f * FR + (y * W + x) * 3; return 0.2126 * raw[o] + 0.7152 * raw[o + 1] + 0.0722 * raw[o + 2]; };
const frameY = [], diff = [];
for (let f = 0; f < n; f++) {
  let s = 0, d = 0;
  for (let y = 0; y < H; y += 4) for (let x = 0; x < W; x += 4) { const v = lumaAt(f, x, y); s += v; if (f) d += Math.abs(v - lumaAt(f - 1, x, y)); }
  frameY.push(s / ((H / 4) * (W / 4))); diff.push(f ? d / ((H / 4) * (W / 4)) : 0);
}
// cuts = frame differences well above their neighbourhood
const cutsAt = [];
for (let f = 1; f < n; f++) {
  const nb = diff.slice(Math.max(1, f - 6), f).concat(diff.slice(f + 1, f + 7));
  const base = L.median(nb);
  if (diff[f] > 18 && diff[f] > 2.2 * base + 6 && diff[f] >= Math.max(diff[f - 1], diff[f + 1] || 0)) cutsAt.push(f / fps);
}
const planned = plan.slots.slice(1).map((s) => s.start);
const soft = new Set(plan.slots.map((s, i) => ((s.role === "breakIn" || s.role === "flashIn" || s.role === "spinIn") ? i : -1)).filter((i) => i >= 0));
const tol = 2.5 / fps;
const missed = planned.filter((t, k) => !soft.has(k + 1) && !cutsAt.some((c) => Math.abs(c - t) <= tol));
const extra = cutsAt.filter((c) => !planned.some((t) => Math.abs(c - t) <= tol + 0.1) && !(plan.music.dropAt != null && Math.abs(c - plan.music.dropAt) < 0.45));
const slotOf = (t) => plan.slots.findIndex((s) => t >= s.start - 1e-6 && t < s.start + s.dur);
for (const t of missed) notes.push(`planned cut at ${t.toFixed(3)}s not visible (similar shots either side?) — check the transitions sheet`);
for (const t of extra) { const i = slotOf(t); hard(`unplanned cut at ${t.toFixed(3)}s inside slot ${i} (${plan.slots[i] && plan.slots[i].shot}) — its source window runs into another shot: move its in-point`); }

// ---- edges and black frames
// a bar = lines at an edge that are black while the picture next to them is not (thin or thick)
const lineY = (f, side, k) => {           // brightest pixel (≈ 98th percentile) of line k (0 = outermost) on a side:
  const v = [];                           // a real bar is black all along; dark clothing has highlights
  if (side < 2) { const x = side === 0 ? k : W - 1 - k; for (let y = 0; y < H; y += 2) v.push(lumaAt(f, x, y)); }
  else { const y = side === 2 ? k : H - 1 - k; for (let x = 0; x < W; x += 2) v.push(lumaAt(f, x, y)); }
  v.sort((p, q) => p - q);
  return v[Math.floor(v.length * 0.98)];
};
const barSize = (f, side) => {
  const max = Math.floor((side < 2 ? W : H) * 0.25);
  let k = 0;
  while (k < max && lineY(f, side, k) < 14) k++;
  if (!(k >= 1 && k < max && lineY(f, side, k + 2) > 40)) return 0;
  // a real bar ends in a straight edge: the line just inside is clearly brighter than the bar along a good part of the edge.
  // A dark background next to the frame edge only brightens in patches, so it is not a bar.
  let up = 0, all = 0;
  const step = (x, y, x2, y2) => { all++; if (lumaAt(f, x2, y2) - lumaAt(f, x, y) > 12) up++; };
  if (side < 2) { const x = side === 0 ? k - 1 : W - k, x2 = side === 0 ? k + 2 : W - 3 - k; for (let y = 0; y < H; y += 2) step(x, y, x2, y); }
  else { const y = side === 2 ? k - 1 : H - k, y2 = side === 2 ? k + 2 : H - 3 - k; for (let x = 0; x < W; x += 2) step(x, y, x, y2); }
  return up >= 0.18 * all ? k : 0;   // measured: real bars 0.22+, dark backgrounds 0.03–0.11
};
const dips = plan.slots.flatMap((s) => (s.role === "breakIn" || s.role === "flashIn" ? [[s.start - 0.35, s.start + 0.35]] : s.role === "outro" ? [[s.start + s.dur - 0.5, s.start + s.dur + 1]] : []));
const inDip = (t) => dips.some(([x, y]) => t >= x && t <= y);
const bars = {}, blacks = [];
for (let f = 0; f < n; f++) {
  const t = f / fps;
  if (frameY[f] < 6 && !inDip(t)) blacks.push(t);
  for (let side = 0; side < 4; side++) if (barSize(f, side)) (bars[["left", "right", "top", "bottom"][side]] ||= []).push(t);
}
for (const [side, ts] of Object.entries(bars)) if (ts.length >= 2) { const sl = [...new Set(ts.map(slotOf))]; hard(`black ${side} edge in ${ts.length} frames (${ts.slice(0, 6).map((t) => t.toFixed(2)).join(" ")}…), slots ${sl.join(",")} (${sl.map((i) => plan.slots[i] && plan.slots[i].shot).join(",")})`); }
if (blacks.length) hard(`${blacks.length} black frames outside planned dips (first ${blacks[0].toFixed(2)}s)`);
// the drop: the flash should be the brightest moment within ±0.3 s of the planned drop
if (plan.music.dropAt != null) {
  const d = Math.round(plan.music.dropAt * fps);
  let best = d;
  for (let f = Math.max(0, d - 9); f < Math.min(n, d + 10); f++) if (frameY[f] > frameY[best]) best = f;
  const off = (best - d) / fps;
  if (Math.abs(off) > 2 / fps) hard(`drop flash at ${(best / fps).toFixed(3)}s, planned ${plan.music.dropAt}s (${(off * 1000).toFixed(0)} ms off)`);
  else notes.push(`drop flash on time (${(off * 1000).toFixed(0)} ms)`);
}

// ---- loudness
let loud = null;
if (info.audio) {
  const all = require("child_process").spawnSync("ffmpeg", ["-v", "info", "-nostats", "-i", file, "-filter_complex", "ebur128=peak=true", "-f", "null", "-"], { encoding: "utf8", maxBuffer: 1 << 26 }).stderr;
  const I = +((all.match(/I:\s+(-?[\d.]+) LUFS/g) || []).pop() || "").replace(/[^\d.-]/g, "");
  const TP = +((all.match(/Peak:\s+(-?[\d.]+) dBFS/g) || []).pop() || "").replace(/[^\d.-]/g, "");
  loud = { I, TP };
  const tgt = cfg.export.final.audio.loudness;
  if (Number.isFinite(I) && Math.abs(I - tgt) > 1.5) hard(`loudness ${I} LUFS, target ${tgt}`);
  if (Number.isFinite(TP) && TP > -0.5) hard(`true peak ${TP} dBFS (ceiling −1)`);
  notes.push(`loudness ${I} LUFS, true peak ${TP} dBFS`);
}

// ---- sheets (PPM → JPEG through ffmpeg)
function sheet(frames, cols, out, cellW = 90, cellH = 160) {
  const rows = Math.ceil(frames.length / cols), SW = cols * cellW, SH = rows * cellH, buf = Buffer.alloc(SW * SH * 3);
  frames.forEach((f, i) => {
    if (f == null || f < 0 || f >= n) return;
    const ox = (i % cols) * cellW, oy = Math.floor(i / cols) * cellH;
    for (let y = 0; y < cellH; y++) for (let x = 0; x < cellW; x++) {
      const sx = Math.floor((x * W) / cellW), sy = Math.floor((y * H) / cellH), so = f * FR + (sy * W + sx) * 3, d = ((oy + y) * SW + ox + x) * 3;
      buf[d] = raw[so]; buf[d + 1] = raw[so + 1]; buf[d + 2] = raw[so + 2];
    }
  });
  const ppm = out + ".ppm";
  fs.writeFileSync(ppm, Buffer.concat([Buffer.from(`P6 ${SW} ${SH} 255\n`), buf]));
  L.run("ffmpeg", ["-y", "-v", "error", "-i", ppm, "-q:v", "3", out]); fs.unlinkSync(ppm);
}
const tFrames = planned.flatMap((t) => { const c = Math.round(t * fps); return [c - 2, c - 1, c, c + 1, c + 2]; });
sheet(tFrames, 10, path.join(job, "transitions_sheet.jpg"));
sheet(Array.from({ length: Math.ceil(n / (fps / 2)) }, (_, i) => i * (fps / 2)), 12, path.join(job, "overview_sheet.jpg"));

const avoid = [...new Set(extra.map((t) => plan.slots[slotOf(t)]).filter(Boolean).map((s) => s.shot))];
const res = { file, ok: !issues.length, issues, notes, avoid, cuts: { planned: planned.length, found: cutsAt.length, missed, extra }, loudness: loud };
L.jwrite(path.join(job, "qc.json"), res);
for (const s of notes) console.log("  " + s);
for (const s of issues) console.log("  FAIL: " + s);
if (avoid.length) console.log(`  fix: node plan.js --job ${path.basename(job)} --avoid ${avoid.join(",")}   (plus any review warnings), then prepare → build → review → export → qc`);
console.log(`QC ${res.ok ? "PASSED" : "FAILED (" + issues.length + ")"} — sheets: ${path.join(job, "transitions_sheet.jpg")} (5 frames round each cut, 2 cuts per row), ${path.join(job, "overview_sheet.jpg")} (every 0.5 s)`);
process.exit(res.ok ? 0 : 1);
