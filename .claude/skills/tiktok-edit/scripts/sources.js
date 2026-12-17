#!/usr/bin/env node
// Source footage → individual shots. Fan edits and compilations are split at their cuts; outro / end cards,
// black frames, flashes and effect-heavy segments are flagged so the planner never uses them.
// Also measures each source's real quality: bits per pixel (a re-encoded / transfer-compressed upload has very
// few) and the share of distinct frames (a "60 fps" file holding duplicated 30 fps frames). canvas.js uses both.
// The reference edit is never accepted as a source (same content = refused), so its pixels cannot reach the edit.
// Cached: re-running with the same files and arguments reuses the result (--force to redo).
//   node sources.js <video>... [--job name] [--threshold 0.3] [--outro-at key=sec,...] [--reference ref.mp4] [--force]
// → <job>/sources.json, <job>/shots.json, <job>/sheets/src_<KEY>.jpg (contact sheet per source)
"use strict";
const fs = require("fs"), path = require("path"), cp = require("child_process");
const L = require("./lib"), V = require("./video");
const a = L.args(), cfg = L.config(a), job = L.jobDir(a);
const files = a._;
if (!files.length) { console.error("usage: sources.js <video>... [--job name]"); process.exit(2); }
const manualOutro = Object.fromEntries(String(a["outro-at"] || "").split(",").filter(Boolean).map((s) => s.split("=")).map(([k, v]) => [k, +v]));
// input separation: the reference (from --reference or inputs.json) must not be used as footage
const inputs = L.jread(path.join(job, "inputs.json"), {});
const refFile = a.reference || inputs.reference;
if (refFile) for (const f of files) if (path.resolve(f) === path.resolve(refFile) || L.sameContent(f, refFile)) {
  console.error(`REFUSED: ${path.basename(f)} is the reference edit — the reference is used for style analysis only, never as footage`); process.exit(3);
}
const ckey = L.cacheKey({ v: 2, files: files.map((f) => [path.resolve(f), L.fileSig(f)]), t: a.threshold || null, o: a["outro-at"] || null, m: cfg.shots.minShot });
const hit = L.cached(path.join(job, "sources.cache.json"), ckey, a.force);
if (hit && require("fs").existsSync(path.join(job, "shots.json"))) { console.log(`sources: cached (${hit.n} sources) — --force to analyse again\n→ ${path.join(job, "shots.json")}`); process.exit(0); }

/** real quality of a file: bits per pixel per frame, and the share of distinct frames over ≤ 8 s from its middle */
function quality(file, info) {
  const v = info.video, bpp = v.bitrate && v.fps ? v.bitrate / (v.width * v.height * v.fps) : null;
  const span = Math.min(8, info.duration * 0.6), ss = Math.max(0, info.duration / 2 - span / 2);
  let share = null;
  try {
    const r = cp.spawnSync("ffmpeg", ["-v", "info", "-ss", String(ss), "-i", file, "-t", String(span), "-vf", "scale=320:-2,mpdecimate", "-an", "-f", "null", "-"], { encoding: "utf8", maxBuffer: 1 << 26 });
    const kept = +((r.stderr.match(/frame=\s*(\d+)/g) || []).pop() || "").replace(/\D/g, "");
    const total = Math.round(span * v.fps);
    if (kept && total) share = Math.min(1, kept / total);
  } catch (e) { /* optional */ }
  const eff = share != null && share < cfg.canvas.uniqueFrameShare ? L.fmt(v.fps * share, 2) : v.fps;
  return { bpp: bpp != null ? L.fmt(bpp, 4) : null, uniqueShare: share != null ? L.fmt(share, 3) : null, effectiveFps: eff,
    compressed: bpp != null && bpp < cfg.enhance.compressedBpp };
}

const keyOf = (i) => (i < 26 ? String.fromCharCode(65 + i) : "S" + i);

const sources = [], shots = [];
fs.mkdirSync(path.join(job, "sheets"), { recursive: true });
files.forEach((file, i) => {
  const key = keyOf(i), t0 = Date.now();
  const r = V.analyse(file, { outroAt: manualOutro[key], threshold: a.threshold && +a.threshold, minShot: cfg.shots.minShot });
  const body = r.stats.filter((q) => q.t < (r.outro ? r.outro.at : r.info.duration));
  const qa = quality(file, r.info);
  sources.push({ key, file: path.resolve(file), name: path.basename(file), info: r.info, quality: qa, band: r.band, outro: r.outro, cutThreshold: r.threshold, cuts: r.cuts.length,
    lumaMedian: L.fmt(L.median(body.map((q) => q.y)), 1), satMedian: L.fmt(L.median(body.map((q) => q.sat || 0)), 1) });
  let n = 0;
  for (const s of r.shots) {
    const flags = [...s.flags];
    if (s.dur < cfg.shots.minShot && !flags.includes("short")) flags.push("short");
    shots.push({ id: `${key}${++n}`, src: key, start: s.start, end: s.end, dur: s.dur, y: s.y, motion: s.motion, flags });
  }
  // contact sheet: 2 frames/s (≤ 120 tiles), picture band only, labelled with time
  const end = r.outro ? r.outro.at : r.info.duration, fps = Math.min(2, 120 / end);
  const crop = r.band ? `crop=${r.band.w}:${r.band.h}:${r.band.x}:${r.band.y},` : "";
  const tiles = Math.ceil(end * fps), cols = 12;
  cp.execFileSync("ffmpeg", ["-v", "error", "-y", "-t", String(end), "-i", file, "-vf", `${crop}fps=${fps},scale=-2:120,drawtext=text='${key} %{eif\\:t\\:d}.%{eif\\:mod(t*10\\,10)\\:d}':x=2:y=2:fontsize=11:fontcolor=yellow:box=1:boxcolor=black,tile=${cols}x${Math.ceil(tiles / cols)}`, "-frames:v", "1", path.join(job, "sheets", `src_${key}.jpg`)]);
  const used = shots.filter((s) => s.src === key && !s.flags.length).length;
  console.log(`${key} ${path.basename(file)}: ${r.info.video.width}x${r.info.video.height} ${r.info.video.fps} fps (${qa.uniqueShare != null ? Math.round(qa.uniqueShare * 100) + "% distinct frames, " : ""}${qa.bpp ?? "?"} bpp${qa.compressed ? ", HEAVILY COMPRESSED" : ""}) ${r.info.duration.toFixed(1)}s${r.band ? ` band ${r.band.w}x${r.band.h}+${r.band.x}+${r.band.y}` : ""}${r.outro ? ` outro@${r.outro.at}` : ""} — ${n} shots, ${used} usable (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
});
L.jwrite(path.join(job, "sources.json"), sources);
L.jwrite(path.join(job, "shots.json"), shots);
L.jwrite(path.join(job, "sources.cache.json"), { _cache: ckey, n: sources.length });
console.log(`→ ${path.join(job, "shots.json")} (${shots.length} shots, ${shots.filter((s) => !s.flags.length).length} usable); sheets in ${path.join(job, "sheets")}`);
