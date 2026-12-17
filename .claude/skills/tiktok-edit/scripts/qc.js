#!/usr/bin/env node
// Quality control of a rendered edit, against the plan. Measures the FILE, not the project. Works for any
// aspect and frame rate: the expected size and fps come from canvas.json (the job's own canvas).
//  · format: size and aspect, fps, length (vs the music window), codecs, bitrate, the source's native fps kept
//  · cuts: every planned cut is in the file (±2 frames), and no unplanned cut appears inside a shot
//    (= the source window ran into the neighbouring shot)
//  · black bars on any side (a FLAT black strip ending in a straight edge — a dark background or a vignette is
//    not a bar), exposed corners (the black triangle a rotated picture leaves), black frames outside the planned
//    dark moments (dip / flash transitions, the final fade), the drop's flash on time
//  · loudness (EBU R128 integrated, true peak) and that the audio covers the whole video
//  · sheets for Claude: transitions_sheet.jpg (±2 frames round every cut) and overview_sheet.jpg (every 0.5 s)
//   node qc.js [file.mp4] --job name [--mode final|preview|test]   → <job>/qc.json; exit code 1 when a hard check fails
//   without a file: the one export.js last wrote for that mode (it may carry a _1 suffix when the name was taken)
"use strict";
const fs = require("fs"), path = require("path");
const L = require("./lib");
const a = L.args(), cfg = L.config(a), job = L.jobDir(a);
const mode = ["final", "preview", "test"].includes(a.mode) ? a.mode : "final";
const last = path.join(job, `export_${mode}.json`);
const exp = fs.existsSync(last) ? L.jread(last) : {};
const file = a._[0] || exp.file;
if (!file) { console.error("usage: qc.js [file.mp4] --job name [--mode preview|final]"); process.exit(2); }
console.log(`qc: ${file}`);
const plan = L.jread(path.join(job, "plan.json"));
const info = L.probe(file);
const cv = L.canvas(job, mode === "preview" ? "preview" : "final", cfg);
const fps = cv.fps;
// analysis size: about 180 px on the short side, in the canvas's shape
const sh0 = 180, W = cv.width <= cv.height ? sh0 : Math.round((sh0 * cv.width) / cv.height / 2) * 2, H = cv.width <= cv.height ? Math.round((sh0 * cv.height) / cv.width / 2) * 2 : sh0, FR = W * H * 3;
const range = exp.range && a._[0] == null ? exp.range : null;     // a test render covers [a, b] of the timeline
const T0 = range ? range[0] : 0;
const issues = [], notes = [];
const hard = (s) => issues.push(s);

// ---- format
const [cw, ch] = [info.video.width, info.video.height];
if (Math.abs(info.video.fps - fps) > 0.01) hard(`frame rate ${info.video.fps}, expected ${fps}`);
if (cw !== cv.width || ch !== cv.height) hard(`picture ${cw}x${ch}, the canvas is ${cv.width}x${cv.height} (${cv.aspect})`);
const want = range ? range[1] - range[0] : plan.music.duration;
if (Math.abs(info.duration - want) > 2 / fps + 0.05) hard(`length ${info.duration.toFixed(3)}s, plan ${want}s`);
if (!info.audio) hard("no audio stream");
const kbps = Math.round((info.size * 8) / info.duration / 1000);
notes.push(`${cw}x${ch} (${cv.aspect}) ${info.video.fps} fps ${info.video.codec}/${info.audio ? info.audio.codec + " " + info.audio.sampleRate + " Hz" : "-"} ${info.duration.toFixed(2)}s ${(info.size / 1e6).toFixed(1)} MB, ${kbps} kb/s${info.video.bitrate ? ` (video ${Math.round(info.video.bitrate / 1000)})` : ""}`);
if (cv.source && cv.source.source && cv.source.source.effectiveFps && fps + 0.01 < Math.min(60, cv.source.source.effectiveFps) - 1) notes.push(`the source moves at ${cv.source.source.effectiveFps} fps, the edit is ${fps} fps (canvas.json says why)`);
const bpp = info.video.bitrate ? info.video.bitrate / (cw * ch * info.video.fps) : (info.size * 8) / info.duration / (cw * ch * info.video.fps);
if (mode === "final" && bpp < 0.04) notes.push(`low bitrate for the picture: ${bpp.toFixed(3)} bits per pixel`);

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
const planned = plan.slots.slice(1).map((s) => s.start - T0).filter((t) => t > 0.02 && t < want - 0.02);
const softRole = /breakIn|flashIn|spinIn|dip/;
const softAt = plan.slots.filter((s) => softRole.test(s.role)).map((s) => s.start - T0);
const tol = 2.5 / fps;
const dropT = plan.music.dropAt != null ? plan.music.dropAt - T0 : null;
const missed = planned.filter((t) => !softAt.some((x) => Math.abs(x - t) < 1e-3) && !cutsAt.some((c) => Math.abs(c - t) <= tol));
const extra = cutsAt.filter((c) => !planned.some((t) => Math.abs(c - t) <= tol + 0.1) && !(dropT != null && Math.abs(c - dropT) < 0.45) && !softAt.some((x) => Math.abs(c - x) < 0.4));
const slotOf = (t) => plan.slots.findIndex((s) => t + T0 >= s.start - 1e-6 && t + T0 < s.start + s.dur);
for (const t of missed) notes.push(`planned cut at ${t.toFixed(3)}s not visible (similar shots either side?) — check the transitions sheet`);
for (const t of extra) { const i = slotOf(t); hard(`unplanned cut at ${t.toFixed(3)}s inside slot ${i} (${plan.slots[i] && plan.slots[i].shot}) — its source window runs into another shot: move its in-point`); }

// ---- edges and black frames
const { barSize, cornerExposed } = require("./detect").detector(lumaAt, W, H);
// planned dark moments: from the plan's roles AND the built clips' own transitions (dip / flash / fade)
const M = require("./moves");
const dips = [];
for (const s of plan.slots) {
  const r = M.resolve(s.role, s.dur, s.overrides || {});
  if (r.tin) dips.push([s.start - 0.1 - (r.tin.duration || 0.3), s.start + (r.tin.duration || 0.3) + 0.1]);
  if (r.tout) dips.push([s.start + s.dur - (r.tout.duration || 0.45) - 0.1, s.start + s.dur + 1]);
  if (s.role === "outro") dips.push([s.start + s.dur - 0.6, s.start + s.dur + 1]);
}
dips.push([plan.music.duration - 0.6, plan.music.duration + 1]);         // the music's fade-out
const inDip = (t) => dips.some(([x, y]) => t + T0 >= x && t + T0 <= y);
const bars = {}, blacks = [], corners = {};
let fadeFrames = 0;
for (let f = 0; f < n; f++) {
  const t = f / fps;
  if (inDip(t)) { if (frameY[f] < 30) fadeFrames++; continue; }      // intentional: not a bar, not a black frame
  if (frameY[f] < 6) { blacks.push(t); continue; }
  if (frameY[f] < 20) continue;                                       // too dark to tell a bar from the scene
  for (let side = 0; side < 4; side++) if (barSize(f, side)) (bars[["left", "right", "top", "bottom"][side]] ||= []).push(t);
  for (const c of cornerExposed(f)) (corners[c] ||= []).push(t);
}
if (fadeFrames) notes.push(`${fadeFrames} dark frames inside planned dips / flashes / the final fade (intentional)`);
for (const [c, ts] of Object.entries(corners)) if (ts.length >= 2) hard(`exposed ${c} corner in ${ts.length} frames (${ts.slice(0, 6).map((t) => (t + T0).toFixed(2)).join(" ")}…)`);
for (const [side, ts] of Object.entries(bars)) if (ts.length >= 2) { const sl = [...new Set(ts.map(slotOf))]; hard(`black ${side} edge in ${ts.length} frames (${ts.slice(0, 6).map((t) => (t + T0).toFixed(2)).join(" ")}…), slots ${sl.join(",")} (${sl.map((i) => plan.slots[i] && plan.slots[i].shot).join(",")})`); }
if (blacks.length) hard(`${blacks.length} black frames outside planned dips (first ${(blacks[0] + T0).toFixed(2)}s)`);
// the drop: the flash should be the brightest moment within ±0.3 s of the planned drop
if (dropT != null && dropT > 0.3 && dropT < want - 0.3) {
  const d = Math.round(dropT * fps);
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
  const tgt = (cfg.export[mode] && cfg.export[mode].audio.loudness) ?? null;
  if (tgt != null && Number.isFinite(I) && want >= 3 && Math.abs(I - tgt) > 1.5) hard(`loudness ${I} LUFS, target ${tgt}`);
  if (Number.isFinite(TP) && TP > -0.5) hard(`true peak ${TP} dBFS (ceiling −1)`);
  notes.push(`loudness ${I} LUFS, true peak ${TP} dBFS`);
}

// ---- sheets (PPM → JPEG through ffmpeg)
function sheet(frames, cols, out, cellW = Math.round(W / 2), cellH = Math.round(H / 2)) {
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
const tFrames = planned.flatMap((t) => { const c = Math.round(t * fps), k = Math.max(1, Math.round(fps / 30)); return [c - 2 * k, c - k, c, c + k, c + 2 * k]; });
sheet(tFrames, 10, path.join(job, "transitions_sheet.jpg"));
sheet(Array.from({ length: Math.ceil(n / (fps / 2)) }, (_, i) => Math.round(i * (fps / 2))), 12, path.join(job, "overview_sheet.jpg"));

const avoid = [...new Set(extra.map((t) => plan.slots[slotOf(t)]).filter(Boolean).map((s) => s.shot))];
const timings = L.jread(path.join(job, "timings.json"), {});
if (Object.keys(timings).length) notes.push(`processing time: ${Object.entries(timings).map(([k, v]) => `${k} ${v}s`).join(", ")}`);
const res = { file, ok: !issues.length, output: { width: cw, height: ch, aspect: cv.aspect, fps: info.video.fps, duration: info.duration, sizeMB: L.fmt(info.size / 1e6, 2), kbps, bpp: L.fmt(bpp, 4) }, issues, notes, avoid, cuts: { planned: planned.length, found: cutsAt.length, missed, extra }, loudness: loud };
L.jwrite(path.join(job, mode === "test" ? "qc_test.json" : "qc.json"), res);
for (const s of notes) console.log("  " + s);
for (const s of issues) console.log("  FAIL: " + s);
if (avoid.length) console.log(`  fix: node plan.js --job ${path.basename(job)} --avoid ${avoid.join(",")}   (plus any review warnings), then prepare → build → review → export → qc`);
console.log(`QC ${res.ok ? "PASSED" : "FAILED (" + issues.length + ")"} — sheets: ${path.join(job, "transitions_sheet.jpg")} (5 frames round each cut, 2 cuts per row), ${path.join(job, "overview_sheet.jpg")} (every 0.5 s)`);
process.exit(res.ok ? 0 : 1);
