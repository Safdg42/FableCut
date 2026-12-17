#!/usr/bin/env node
// Check the BUILT timeline before the full render, cheaply:
//  1. geometry (analytic, every frame, no rendering): each shot on V1 of the saved project — manual edits
//     included — covers the whole canvas at every frame and motion-blur sub-frame, with its rotation, drift,
//     its own shake and the whole-frame shakes of the adjustment layers above it; no transition that moves the
//     picture between back-to-back shots; no fit that leaves bars.
//  2. representative frames (FableCut's compositor, as export renders them): the risky moments only — the
//     frames either side of cuts into spins, whips, slides and the drop, rotation and shake peaks, the tightest
//     geometry moment of every shot — scanned for flat black edges and exposed corners. Planned dark moments
//     (dip / flash / fade transitions, the outro fade) are not counted.
//  3. --segment a-b: a short test render of that stretch (export.js --mode test) for a transition that needs to
//     be seen in motion. Never the whole edit.
//   node check.js [--job name] [--frames N|all] [--segment a-b] [--width 240]
// → <job>/check.json, <job>/check_sheet.jpg; exit 1 when a geometry or frame check fails
"use strict";
const fs = require("fs"), path = require("path"), cp = require("child_process");
const L = require("./lib"), G = require("./geometry");
const a = L.args(), cfg = L.config(a), job = L.jobDir(a);
const doc = L.jread(L.projectFile());
const W = doc.width, H = doc.height, FPS = doc.fps;
const t0 = Date.now();
const issues = [], notes = [];
const dir = path.join(job, "check");
fs.mkdirSync(dir, { recursive: true });

// ---- 1. geometry
const v1 = (doc.clips || []).filter((c) => c.track === "V1" && ["video", "image"].includes(c.kind) && !c.disabled).sort((p, q) => p.start - q.start);
const adjusts = (doc.clips || []).filter((c) => c.kind === "adjust" && !c.disabled);
const mediaOf = (id) => (doc.media || []).find((m) => m.id === id) || {};
const worst = [];
for (const c of v1) {
  const r = G.checkClip(c, mediaOf(c.mediaId), { W, H, fps: FPS, adjusts, margin: 1 });
  for (const s of r.issues) issues.push(`${c.id} (${c.name || ""}): ${s}`);
  if (r.worst) worst.push({ id: c.id, t: r.worst.t, ratio: r.worst.ratio });
}
// gaps on V1 show the background — even a gap of microseconds, when a frame instant falls inside it
for (let k = 1; k < v1.length; k++) {
  const e = v1[k - 1].start + v1[k - 1].duration, b = v1[k].start;
  if (b <= e + 1e-9) continue;
  const f = Math.ceil(e * FPS - 1e-9);
  if (f / FPS < b - 1e-9) issues.push(`gap ${e.toFixed(6)}–${b.toFixed(6)}s before ${v1[k].id}: frame ${f} (${(f / FPS).toFixed(4)}s) shows the background — end the clip exactly where the next starts`);
}
notes.push(`geometry: ${v1.length} shots checked frame by frame (${FPS} fps, motion-blur sub-frames, ${adjusts.length} adjustment layers)`);

// planned dark windows: through-black / flash transitions and fades at the ends
const dark = [];
for (const c of v1) {
  for (const [tr, at] of [[c.transitionIn, c.start], [c.transitionOut, c.start + c.duration]]) {
    if (!tr) continue;
    const d = tr.duration || 0.5;
    dark.push(tr === c.transitionIn ? [at - 0.05, at + d + 0.05] : [at - d - 0.05, at + 0.05]);
  }
}
const inDark = (t) => dark.some(([x, y]) => t >= x && t <= y);

// ---- 2. representative frames
const risky = new Set();
const rolesRisk = /spin|whip|slide|drop|zoom|reveal|punch|flash/i;
for (let k = 0; k < v1.length; k++) {
  const c = v1[k];
  if (rolesRisk.test(c.name || "") || (c.keyframes && c.keyframes.rotation)) { risky.add(L.fmt(c.start + 1 / FPS, 4)); if (k) risky.add(L.fmt(c.start - 1 / FPS, 4)); }
  if (c.keyframes && c.keyframes.rotation) {
    const ks = c.keyframes.rotation, m = ks.reduce((p, q) => (Math.abs(q.v) > Math.abs(p.v) ? q : p));
    risky.add(L.fmt(Math.min(c.start + c.duration - 0.5 / FPS, c.start + m.t), 4));
  }
}
for (const j of adjusts) if (j.keyframes && j.keyframes.shake) risky.add(L.fmt(j.start + 1 / FPS, 4));
for (const w of worst.sort((p, q) => q.ratio - p.ratio).slice(0, 6)) risky.add(w.t);
// a time a quarter of a frame into the frame: the frame tool may round the time it is given, and a time right
// on a cut could land on the wrong side of it
const onFrame = (t) => (Math.round(t * FPS) + 0.25) / FPS;
let times = [...new Set([...risky].map(onFrame))].filter((t) => t >= 0 && !inDark(t)).sort((p, q) => p - q);
const nMax = a.frames === "all" ? Infinity : +(a.frames || 16);
if (times.length > nMax) { const step = times.length / nMax; times = Array.from({ length: nMax }, (_, i) => times[Math.floor(i * step)]); }
const FW = +(a.width || 240), FH = Math.round((FW * H) / W / 2) * 2;

/** a JPEG → gray pixels at FW × FH */
const gray = (file) => cp.spawnSync("ffmpeg", ["-v", "error", "-i", file, "-vf", `scale=${FW}:${FH}`, "-pix_fmt", "gray", "-f", "rawvideo", "-"], { maxBuffer: 1 << 26 }).stdout;
/** flat black strips along the edges and black corner squares, in a frame whose middle is not dark */
function scan(px) {
  const at = (x, y) => px[y * FW + x];
  let mid = 0, n = 0;
  for (let y = Math.floor(FH * 0.25); y < FH * 0.75; y += 3) for (let x = Math.floor(FW * 0.25); x < FW * 0.75; x += 3) { mid += at(x, y); n++; }
  mid /= n;
  if (mid < 25) return { dark: true, edges: [], corners: [] };
  const edges = [], corners = [];
  const strip = (pts) => { const v = pts.map(([x, y]) => at(x, y)), m = v.reduce((p, q) => p + q, 0) / v.length; const sd = Math.sqrt(v.reduce((p, q) => p + (q - m) ** 2, 0) / v.length); return { max: Math.max(...v), m, sd }; };
  const line = (side, k) => {
    const pts = [];
    if (side === "left" || side === "right") { const x = side === "left" ? k : FW - 1 - k; for (let y = 0; y < FH; y += 2) pts.push([x, y]); }
    else { const y = side === "top" ? k : FH - 1 - k; for (let x = 0; x < FW; x += 2) pts.push([x, y]); }
    return strip(pts);
  };
  for (const side of ["left", "right", "top", "bottom"]) {
    const s = line(side, 0), inner = line(side, 4);
    // a bar: the outermost line black all along (flat), with picture right inside it
    if (s.max < 16 && s.sd < 3 && inner.m > s.m + 18) edges.push(side);
  }
  const C = Math.max(4, Math.round(Math.min(FW, FH) * 0.04));
  for (const [cx, cy, nm] of [[0, 0, "top-left"], [FW - C, 0, "top-right"], [0, FH - C, "bottom-left"], [FW - C, FH - C, "bottom-right"]]) {
    let mx = 0; for (let y = cy; y < cy + C; y++) for (let x = cx; x < cx + C; x++) mx = Math.max(mx, at(x, y));
    // the triangle a rotated picture leaves: the very corner black, the pixels a little inward lit
    const ix = cx === 0 ? C + 2 : FW - C - 3, iy = cy === 0 ? C + 2 : FH - C - 3;
    if (mx < 12 && at(ix, iy) > 30) corners.push(nm);
  }
  return { dark: false, edges, corners, mid: Math.round(mid) };
}

(async () => {
  const frames = [];
  if (times.length && !a["no-frames"]) {
    const res = await L.mcp(times.map((t) => ["fablecut_frame", { time: t, width: FW, where: "headless" }]), { continueOnError: true });
    res.forEach((r, k) => {
      const t = times[k];
      if (!r.images || !r.images.length) { notes.push(`frame ${t}s: ${r.error || "no image"}`); return; }
      const f = path.join(dir, `t_${t.toFixed(3)}.jpg`);
      fs.writeFileSync(f, r.images[0]);
      const s = scan(gray(f));
      frames.push({ t, file: f, ...s });
      if (s.edges.length) issues.push(`frame ${t.toFixed(3)}s: black ${s.edges.join(", ")} edge`);
      if (s.corners.length) issues.push(`frame ${t.toFixed(3)}s: exposed corner (${s.corners.join(", ")})`);
    });
    // a sheet of what was looked at
    const list = path.join(dir, "list.txt");
    fs.writeFileSync(list, frames.map((f) => `file '${f.file}'`).join("\n"));
    const cols = Math.min(8, frames.length);
    if (frames.length) cp.spawnSync("ffmpeg", ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", list, "-vf", `scale=${FW}:${FH},tile=${cols}x${Math.ceil(frames.length / cols)}`, "-frames:v", "1", path.join(job, "check_sheet.jpg")]);
    notes.push(`frames: ${frames.length} risky moments rendered by the compositor and scanned for black edges / corners (${frames.filter((f) => f.dark).length} dark by design)`);
  }

  // ---- 3. a short test render
  let segment = null;
  if (a.segment) {
    const r = cp.spawnSync(process.execPath, [path.join(__dirname, "export.js"), "--job", path.basename(job), "--mode", "test", "--range", String(a.segment)], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
    process.stdout.write(r.stdout || "");
    segment = r.status === 0 ? (L.jread(path.join(job, "export_test.json"), {}).file || null) : null;
    if (!segment) issues.push(`test render of ${a.segment} failed`);
    else notes.push(`test render: ${segment} — look at it (or run qc.js on it) before the full render`);
  }

  const secs = (Date.now() - t0) / 1000;
  L.timing(job, "check", secs);
  const res = { ok: !issues.length, canvas: { W, H, FPS }, issues, notes, frames: frames.map(({ file, ...f }) => f), segment, seconds: L.fmt(secs, 1) };
  L.jwrite(path.join(job, "check.json"), res);
  for (const s of notes) console.log("  " + s);
  for (const s of issues) console.log("  FAIL: " + s);
  console.log(`CHECK ${res.ok ? "PASSED" : `FAILED (${issues.length})`} in ${secs.toFixed(0)}s${frames.length ? ` — sheet ${path.join(job, "check_sheet.jpg")}` : ""}`);
  process.exit(res.ok ? 0 : 1);
})().catch((e) => { console.error("check failed: " + e.message); process.exit(1); });
