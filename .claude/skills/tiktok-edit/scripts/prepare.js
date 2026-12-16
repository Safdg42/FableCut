#!/usr/bin/env node
// Cut and clean one short segment per planned slot, sized for the canvas — instead of processing whole files.
// Per segment: crop the letterbox band → adaptive deblock / denoise → lanczos resample to cover the canvas →
// light CAS sharpen → H.264 CRF 14, every 10th frame a keyframe (fast seeking in the compositor).
// Resampling only fits the picture to the canvas; it adds no detail and is never counted as an improvement.
//   node prepare.js [--job name] [--mode preview|final] [--jobs 3] [--force]
// needs plan.json, shots_q.json, sources.json → <DATA>/media/tiktok/<job>/seg_*.mp4 + <job>/segments.json
"use strict";
const fs = require("fs"), path = require("path"), cp = require("child_process");
const L = require("./lib"), M = require("./moves"), V = require("./video");
const a = L.args(), cfg = L.config(a), job = L.jobDir(a);
const mode = a.mode === "final" ? "final" : "preview";
const [CW, CH] = cfg.canvas[mode];
const plan = L.jread(path.join(job, "plan.json"));
const shots = L.jread(path.join(job, "shots_q.json"));
const sources = L.jread(path.join(job, "sources.json"));
const jobName = path.basename(job);
const outDir = path.join(L.DATA, "media", "tiktok", jobName);
fs.mkdirSync(outDir, { recursive: true });
const E = cfg.enhance;
const noiseMed = L.median(shots.filter((s) => s.noise != null).map((s) => s.noise));
const HANDLE = 0.25;   // seconds of spare footage either side, so in-points can be nudged without re-cutting

function chain(src, sh, bd) {
  const f = [];
  if (bd) f.push(`crop=${bd.w}:${bd.h}:${bd.x}:${bd.y}`);
  const blocky = sh.block != null && sh.block > E.blockinessOn;
  if (blocky) f.push(E.deblock);
  f.push(blocky || (sh.noise != null && sh.noise > noiseMed * 1.3) ? E.denoise.medium : E.denoise.light);
  const w = bd ? bd.w : src.info.video.width, h = bd ? bd.h : src.info.video.height;
  const s = Math.max(CW / w, CH / h);                        // cover the canvas, no more
  const ow = Math.ceil((w * s) / 2) * 2, oh = Math.ceil((h * s) / 2) * 2;
  f.push(E.sharpen.soft);                                    // sharpen at source resolution (no halo amplification)
  f.push(`scale=${ow}:${oh}:flags=lanczos`, "setsar=1");
  return { vf: f.join(","), w: ow, h: oh, enhance: { deblock: blocky, denoise: blocky || sh.noise > noiseMed * 1.3 ? "medium" : "light" } };
}

const jobs = [];
const segs = [];
plan.slots.forEach((slot, i) => {
  if (!slot.shot) return;
  const sh = shots.find((s) => s.id === slot.shot);
  const src = sources.find((s) => s.key === sh.src);
  const r = M.resolve(slot.role, slot.dur, slot.overrides);
  const used = M.used(r.speed, slot.dur);
  const ss = L.fmt(Math.max(sh.start, slot.in - HANDLE), 3);
  const to = L.fmt(Math.min(sh.end, slot.in + used + HANDLE), 3);
  if (slot.in < sh.start - 0.02 || slot.in + used > sh.end + 0.02) console.warn(`WARNING slot ${i} ${slot.shot}: in ${slot.in}+${used.toFixed(2)} leaves the shot [${sh.start}, ${sh.end}] — the next shot's frames would show`);
  // the band of THIS segment: compilations mix shots with and without their own letterbox (2.39:1 film
  // scenes inside a 16:9 episode), so the source's band is not enough; keep the smaller of the two
  let bd = src.band;
  const sb = V.band(src.file, src.info, to, ss);
  if (sb) {
    const b0 = bd || { x: 0, y: 0, w: src.info.video.width, h: src.info.video.height };
    // a real letterbox is symmetric; a dark scene reads as "black bars" on one side only, so each axis is
    // taken only when both of its sides shrink by about the same amount (and by under a third in all)
    const axis = (o0, n0, o1, n1) => {
      const a = Math.max(0, o1 - o0), b = Math.max(0, (o0 + n0) - (o1 + n1));
      return Math.abs(a - b) <= Math.max(8, 0.015 * n0) && a + b < n0 / 3 ? [o0 + a, n0 - a - b] : [o0, n0];
    };
    const [x, w] = axis(b0.x, b0.w, sb.x, sb.w), [y, h] = axis(b0.y, b0.h, sb.y, sb.h);
    if (w > 0 && h > 0 && (w < b0.w - 6 || h < b0.h - 6)) { bd = { x: x + (x % 2), y: y + (y % 2), w: w - (w % 2) - 2 * (x % 2), h: h - (h % 2) - 2 * (y % 2) }; console.log(`  slot ${i} ${slot.shot}: own letterbox ${bd.w}x${bd.h}+${bd.x}+${bd.y}`); }
  }
  const c = chain(src, sh, bd);
  const name = `seg_${String(i).padStart(2, "0")}_${slot.shot}_${mode}.mp4`;
  const file = path.join(outDir, name);
  const key = JSON.stringify({ f: src.file, ss, to, vf: c.vf, crf: E.crf });
  segs.push({ slot: i, shot: slot.shot, file, src: `/media/tiktok/${jobName}/${name}`, start: ss, end: to, w: c.w, h: c.h, enhance: c.enhance, overlays: src.overlays || [], key });
  const meta = file + ".json";
  if (!a.force && fs.existsSync(file) && fs.existsSync(meta) && fs.readFileSync(meta, "utf8") === key) return;
  jobs.push({ file, meta, key, argv: ["-y", "-v", "error", "-ss", String(ss), "-i", src.file, "-t", String(L.fmt(to - ss, 3)), "-an", "-vf", c.vf,
    "-c:v", "libx264", "-preset", mode === "final" ? "slow" : "veryfast", "-crf", String(E.crf), "-g", "10", "-pix_fmt", "yuv420p", "-movflags", "+faststart", file] });
});

const par = +(a.jobs || 3);
let next = 0, done = 0, failed = 0;
const t0 = Date.now();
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
  L.jwrite(path.join(job, `segments_${mode}.json`), { mode, canvas: [CW, CH], segments: segs.map(({ key, ...s }) => s) });
  console.log(`prepare (${mode} ${CW}x${CH}): ${segs.length} segments, ${jobs.length} encoded, ${segs.length - jobs.length} cached, ${failed} failed, ${((Date.now() - t0) / 1000).toFixed(1)}s → ${outDir}`);
  if (failed) process.exit(1);
}
if (!jobs.length) finish(); else for (let k = 0; k < Math.min(par, jobs.length); k++) start();
