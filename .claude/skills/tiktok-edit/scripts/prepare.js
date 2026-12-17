#!/usr/bin/env node
// Source footage for the timeline, with as little processing as possible (v2):
//  * DIRECT — a source that needs no cleaning and no band crop is remuxed once (stream copy, never re-encoded)
//    and every clip reads the original pixels at their native resolution and frame rate.
//  * SEGMENTS — otherwise one short segment per slot is cut from the ORIGINAL file: crop the letterbox band →
//    deblock only when blocky → denoise only when noisy / heavily compressed → lanczos DOWN to cover the canvas
//    (never up: the compositor scales) → a light CAS sharpen only on heavily compressed sources → H.264 at a
//    near-lossless CRF, a keyframe every 10 frames. Native frame rate is kept (no fps filter).
// Resampling only fits the picture to the canvas; it adds no detail and is never counted as an improvement.
//   node prepare.js [--job name] [--mode final|preview|test] [--direct auto|on|off] [--jobs 3] [--force]
// needs plan.json, shots_q.json, sources.json, canvas.json → <DATA>/media/tiktok/<job>/… + <job>/segments_<mode>.json
"use strict";
const fs = require("fs"), path = require("path"), cp = require("child_process");
const L = require("./lib"), M = require("./moves"), V = require("./video");
const a = L.args(), cfg = L.config(a), job = L.jobDir(a);
const mode = ["final", "preview", "test"].includes(a.mode) ? a.mode : "final";
const cv = L.canvas(job, mode === "test" ? "test" : mode, cfg), CW = cv.width, CH = cv.height;
const plan = L.jread(path.join(job, "plan.json"));
const shots = L.jread(path.join(job, "shots_q.json"));
const sources = L.jread(path.join(job, "sources.json"));
const inputs = L.jread(path.join(job, "inputs.json"), {});
const jobName = path.basename(job);
const outDir = path.join(L.DATA, "media", "tiktok", jobName);
fs.mkdirSync(outDir, { recursive: true });
const E = cfg.enhance;
const CRF = typeof E.crf === "number" ? E.crf : E.crf[mode === "final" ? "final" : "preview"];
const noiseMed = L.median(shots.filter((s) => s.noise != null).map((s) => s.noise));
const HANDLE = 0.25;   // seconds of spare footage either side, so in-points can be nudged without re-cutting
const t0 = Date.now();

// input separation: the reference is only ever analysed for style — its pixels never reach the edit
if (inputs.reference && fs.existsSync(inputs.reference)) {
  for (const src of sources) if (path.resolve(src.file) === path.resolve(inputs.reference) || L.sameContent(src.file, inputs.reference)) {
    console.error(`REFUSED: source ${src.key} (${path.basename(src.file)}) is the reference video. Only the sources may appear in the edit.`); process.exit(3);
  }
}

const isCompressed = (src) => !!(src.quality && (src.quality.compressed || src.quality.bpp < E.compressedBpp));
const noisy = (sh) => sh.noise != null && noiseMed != null && sh.noise > noiseMed * (E.noisyFactor || 1.3);
const blocky = (sh) => sh.block != null && sh.block > E.blockinessOn;
function chain(src, sh, bd) {
  const f = [], comp = isCompressed(src), bl = blocky(sh), ns = noisy(sh);
  if (bd) f.push(`crop=${bd.w}:${bd.h}:${bd.x}:${bd.y}`);
  if (bl) f.push(E.deblock);
  const dn = bl || ns ? "medium" : comp ? "light" : null;
  if (dn) f.push(E.denoise[dn]);
  if (comp && E.sharpen.compressed) f.push(E.sharpen.compressed);  // at source resolution (no halo amplification)
  const w = bd ? bd.w : src.info.video.width, h = bd ? bd.h : src.info.video.height;
  const s = Math.max(CW / w, CH / h);                                // cover the canvas…
  let ow = w, oh = h;
  if (s < 0.999) { ow = Math.ceil((w * s) / 2) * 2; oh = Math.ceil((h * s) / 2) * 2; f.push(`scale=${ow}:${oh}:flags=lanczos`); }  // …downscale only
  f.push("setsar=1");
  return { vf: f.join(","), w: ow, h: oh, enhance: { deblock: bl, denoise: dn, sharpen: comp && !!E.sharpen.compressed, resample: s < 0.999 ? L.fmt(s, 3) : null } };
}
/** the band of one slot's footage (compilations mix letterboxed and full-frame scenes) */
function slotBand(src, ss, to) {
  let bd = src.band;
  const sb = V.band(src.file, src.info, to, ss);
  if (!sb) return bd;
  const b0 = bd || { x: 0, y: 0, w: src.info.video.width, h: src.info.video.height };
  // a real letterbox is symmetric; a dark scene reads as "black bars" on one side only, so each axis is
  // taken only when both of its sides shrink by about the same amount (and by under a third in all)
  const axis = (o0, n0, o1, n1) => {
    const p = Math.max(0, o1 - o0), q = Math.max(0, (o0 + n0) - (o1 + n1));
    return Math.abs(p - q) <= Math.max(8, 0.015 * n0) && p + q < n0 / 3 ? [o0 + p, n0 - p - q] : [o0, n0];
  };
  const [x, w] = axis(b0.x, b0.w, sb.x, sb.w), [y, h] = axis(b0.y, b0.h, sb.y, sb.h);
  if (w > 0 && h > 0 && (w < b0.w - 6 || h < b0.h - 6)) return { x: x + (x % 2), y: y + (y % 2), w: w - (w % 2) - 2 * (x % 2), h: h - (h % 2) - 2 * (y % 2) };
  return bd;
}

// ---- 1. per slot: the window, its band, its cleaning chain
const want = [];
plan.slots.forEach((slot, i) => {
  if (!slot.shot) return;
  const sh = shots.find((s) => s.id === slot.shot);
  const src = sources.find((s) => s.key === sh.src);
  const r = M.resolve(slot.role, slot.dur, slot.overrides);
  const used = M.used(r.speed, slot.dur);
  const ss = L.fmt(Math.max(sh.start, slot.in - HANDLE), 3);
  const to = L.fmt(Math.min(sh.end, slot.in + used + HANDLE), 3);
  if (slot.in < sh.start - 0.02 || slot.in + used > sh.end + 0.02) console.warn(`WARNING slot ${i} ${slot.shot}: in ${slot.in}+${used.toFixed(2)} leaves the shot [${sh.start}, ${sh.end}] — the next shot's frames would show`);
  const bd = slotBand(src, ss, to);
  if (bd && bd !== src.band) console.log(`  slot ${i} ${slot.shot}: own letterbox ${bd.w}x${bd.h}+${bd.x}+${bd.y}`);
  want.push({ i, slot, sh, src, ss, to, bd, c: chain(src, sh, bd) });
});

// ---- 2. direct use of a source: nothing to crop or clean, and not so big that playback would crawl
const dmode = String(a.direct || E.direct || "auto");
const directOk = (src) => {
  if (dmode === "off") return false;
  const mine = want.filter((w) => w.src === src);
  const clean = mine.every((w) => !w.bd && w.c.vf === "setsar=1");
  if (dmode === "on") return mine.every((w) => !w.bd);
  const v = src.info.video, s = Math.max(CW / v.width, CH / v.height);
  return clean && s >= 0.45 && ["h264", "hevc", "mpeg4", "av1"].includes(v.codec);
};
const direct = new Map();
for (const src of sources) if (want.some((w) => w.src === src) && directOk(src)) {
  const name = `src_${src.key}${path.extname(src.file).toLowerCase() === ".mov" ? ".mov" : ".mp4"}`;
  const file = path.join(outDir, name), meta = file + ".json", key = JSON.stringify({ f: src.file, sig: L.fileSig(src.file) });
  if (a.force || !fs.existsSync(file) || !fs.existsSync(meta) || fs.readFileSync(meta, "utf8") !== key) {
    const r = cp.spawnSync("ffmpeg", ["-y", "-v", "error", "-i", src.file, "-map", "0:v:0", "-c", "copy", "-an", "-movflags", "+faststart", file], { encoding: "utf8" });
    if (r.status) { console.warn(`direct use of ${src.key} failed (${(r.stderr || "").slice(0, 200)}) — cutting segments instead`); continue; }
    fs.writeFileSync(meta, key);
  }
  direct.set(src, { file, src: `/media/tiktok/${jobName}/${name}` });
  console.log(`  source ${src.key}: DIRECT — the original stream, remuxed (no re-encode, ${src.info.video.width}x${src.info.video.height}@${src.info.video.fps})`);
}

const segs = [];
const jobs = [];
for (const w of want) {
  const { i, slot, src, ss, to, bd, c } = w;
  const d = direct.get(src);
  if (d) {
    segs.push({ slot: i, shot: slot.shot, file: d.file, src: d.src, start: 0, end: L.fmt(src.info.duration, 3), w: src.info.video.width, h: src.info.video.height,
      enhance: { direct: true }, overlays: src.overlays || [] });
    continue;
  }
  const name = `seg_${String(i).padStart(2, "0")}_${slot.shot}_${mode}.mp4`;
  const file = path.join(outDir, name);
  const key = JSON.stringify({ f: src.file, ss, to, vf: c.vf, crf: CRF, mode });
  segs.push({ slot: i, shot: slot.shot, file, src: `/media/tiktok/${jobName}/${name}`, start: ss, end: to, w: c.w, h: c.h, enhance: c.enhance, band: bd || null, overlays: src.overlays || [], key });
  const meta = file + ".json";
  if (!a.force && fs.existsSync(file) && fs.existsSync(meta) && fs.readFileSync(meta, "utf8") === key) continue;
  jobs.push({ file, meta, key, argv: ["-y", "-v", "error", "-ss", String(ss), "-i", src.file, "-t", String(L.fmt(to - ss, 3)), "-an", "-vf", c.vf,
    "-c:v", "libx264", "-preset", mode === "final" ? "slow" : "veryfast", "-crf", String(CRF), "-g", "10", "-pix_fmt", "yuv420p", "-movflags", "+faststart", file] });
}

const par = +(a.jobs || 3);
let next = 0, done = 0, failed = 0;
function start() {
  if (next >= jobs.length) return;
  const j = jobs[next++];
  const p = cp.spawn("ffmpeg", j.argv, { stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  p.stderr.on("data", (d) => (err += d));
  p.on("close", (code) => {
    if (code) { failed++; console.error(`ffmpeg failed for ${path.basename(j.file)}: ${err.slice(0, 400)}`); }
    else fs.writeFileSync(j.meta, j.key);
    if (++done === jobs.length) finish(); else start();
  });
}
function finish() {
  L.jwrite(path.join(job, `segments_${mode}.json`), { mode, canvas: [CW, CH], fps: cv.fps, direct: [...direct.keys()].map((s) => s.key), segments: segs.map(({ key, ...s }) => s) });
  const secs = (Date.now() - t0) / 1000, nd = segs.filter((s) => s.enhance.direct).length;
  L.timing(job, `prepare_${mode}`, secs);
  console.log(`prepare (${mode} ${CW}x${CH}@${cv.fps}): ${segs.length} slots — ${nd} direct from the original, ${jobs.length} segments encoded, ${segs.length - nd - jobs.length} cached, ${failed} failed, ${secs.toFixed(1)}s → ${outDir}`);
  if (failed) process.exit(1);
}
if (!jobs.length) finish(); else for (let k = 0; k < Math.min(par, jobs.length); k++) start();
