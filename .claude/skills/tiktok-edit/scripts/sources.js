#!/usr/bin/env node
// Source footage → individual shots. Fan edits and compilations are split at their cuts; outro / end cards,
// black frames, flashes and effect-heavy segments are flagged so the planner never uses them.
//   node sources.js <video>... [--job name] [--threshold 0.3] [--outro-at key=sec,...]
// → <job>/sources.json, <job>/shots.json, <job>/sheets/src_<KEY>.jpg (contact sheet per source)
"use strict";
const fs = require("fs"), path = require("path"), cp = require("child_process");
const L = require("./lib"), V = require("./video");
const a = L.args(), cfg = L.config(a), job = L.jobDir(a);
const files = a._;
if (!files.length) { console.error("usage: sources.js <video>... [--job name]"); process.exit(2); }
const manualOutro = Object.fromEntries(String(a["outro-at"] || "").split(",").filter(Boolean).map((s) => s.split("=")).map(([k, v]) => [k, +v]));
const keyOf = (i) => (i < 26 ? String.fromCharCode(65 + i) : "S" + i);

const sources = [], shots = [];
fs.mkdirSync(path.join(job, "sheets"), { recursive: true });
files.forEach((file, i) => {
  const key = keyOf(i), t0 = Date.now();
  const r = V.analyse(file, { outroAt: manualOutro[key], threshold: a.threshold && +a.threshold, minShot: cfg.shots.minShot });
  const body = r.stats.filter((q) => q.t < (r.outro ? r.outro.at : r.info.duration));
  sources.push({ key, file: path.resolve(file), name: path.basename(file), info: r.info, band: r.band, outro: r.outro, cutThreshold: r.threshold, cuts: r.cuts.length,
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
  console.log(`${key} ${path.basename(file)}: ${r.info.video.width}x${r.info.video.height} ${r.info.duration.toFixed(1)}s${r.band ? ` band ${r.band.w}x${r.band.h}+${r.band.x}+${r.band.y}` : ""}${r.outro ? ` outro@${r.outro.at}` : ""} — ${n} shots, ${used} usable (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
});
L.jwrite(path.join(job, "sources.json"), sources);
L.jwrite(path.join(job, "shots.json"), shots);
console.log(`→ ${path.join(job, "shots.json")} (${shots.length} shots, ${shots.filter((s) => !s.flags.length).length} usable); sheets in ${path.join(job, "sheets")}`);
