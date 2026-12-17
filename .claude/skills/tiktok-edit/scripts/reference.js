#!/usr/bin/env node
// Reference edit → style profile: pacing (in seconds and in beats), transitions, grade, framing, outro excluded.
// The reference is analysed ONLY: its pixels, sound and overlays never reach the edit (sources.js refuses it as
// footage, prepare.js refuses to cut segments from it). v2 also records its picture shape (canvas.js leans
// toward it) and an effect intensity (pace + flashes) the planner scales its moves by. Cached (--force to redo).
//   node reference.js <ref.mp4> [--job name] [--outro-at sec] [--threshold 0.15] [--force]
// → <job>/reference.json + <job>/sheets/reference.jpg (look at it: the numbers miss zooms, ramps and overlays)
"use strict";
const fs = require("fs"), path = require("path"), cp = require("child_process");
const L = require("./lib"), V = require("./video");
const a = L.args(), cfg = L.config(a), job = L.jobDir(a);
const file = a._[0];
if (!file) { console.error("usage: reference.js <ref.mp4> [--job name] [--outro-at sec]"); process.exit(2); }

const ckey = L.cacheKey({ v: 2, f: L.fileSig(file), o: a["outro-at"] || null, t: a.threshold || null, base: cfg.grade.base });
const hit = L.cached(path.join(job, "reference.json"), ckey, a.force);
if (hit) { console.log(`reference: cached — ${hit.width}x${hit.height}, ${hit.pacing.avgShot}s/shot, intensity ${hit.intensity} (--force to analyse again)\n→ ${path.join(job, "reference.json")}`); process.exit(0); }
const r = V.analyse(file, { outroAt: a["outro-at"], threshold: a.threshold && +a.threshold });
const end = r.outro ? r.outro.at : r.info.duration;
const body = r.stats.filter((s) => s.t < end);
const q = (arr, p) => { const s = [...arr].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : 0; };
const shots = r.shots.filter((s) => !s.flags.includes("short") || s.dur > 0.2);
const lens = shots.map((s) => s.dur);

// music of the reference (its own soundtrack): beat grid → how many beats a shot lasts, how tight cuts sit on beats
let music = null;
if (r.info.audio) {
  const sub = path.join(job, "ref-audio");
  try {
    cp.execFileSync("node", [path.join(__dirname, "music.js"), file, "--job", sub, "--target", String(Math.max(5, end - 1))], { stdio: "pipe" });
    const m = L.jread(path.join(sub, "music.json"));
    const off = r.cuts.map((t) => { const k = Math.round((t - m.phase) / m.period); return t - (m.phase + k * m.period); });
    const beatsPerShot = lens.map((d) => Math.max(0.5, Math.round((d / m.period) * 2) / 2));
    music = { bpm: m.bpm, gridScore: m.grid.score, cutsOnBeat: L.fmt(off.filter((o) => Math.abs(o) < 0.07).length / (off.length || 1), 2),
      beatsPerShot: { median: L.median(beatsPerShot), min: Math.min(...beatsPerShot), max: Math.max(...beatsPerShot) }, drop: m.drop && m.drop.t };
  } catch (e) { music = { error: String(e.message || e).slice(0, 200) }; }
}

// grade: luma levels, saturation, colour cast of the body (outro excluded)
const Y = body.map((s) => s.y), sat = body.map((s) => s.sat || 0);
const u = L.median(body.map((s) => s.u || 128)), v = L.median(body.map((s) => s.v || 128));
const warmth = L.fmt((v - 128) - (u - 128), 1);                 // > 0 amber / orange, < 0 teal / blue
const grade = { lumaMedian: L.fmt(L.median(Y), 1), lumaP5: L.fmt(q(body.map((s) => s.ylow || 0), 0.05), 1), lumaP95: L.fmt(q(body.map((s) => s.yhigh || 255), 0.95), 1),
  saturation: L.fmt(L.median(sat), 1), u: L.fmt(u, 1), v: L.fmt(v, 1), warmth,
  mood: L.median(Y) < 55 ? "dark" : L.median(Y) > 110 ? "bright" : "mid", cast: Math.abs(warmth) < 3 ? "neutral" : warmth > 0 ? "warm" : "cool" };

// look suggestion: the house base look nudged toward the reference. Warmth is CAPPED: a warm reference graded
// onto TV footage read as "too yellow" in review; skin must stay natural.
const base = cfg.grade.base, look = { ...base };
// saturation is set in plan.js, relative to the source footage's own saturation (signalstats SATAVG has no absolute scale)
look.temp = Math.round(Math.max(-15, Math.min(6, base.temp + warmth * 0.6)));
if (grade.mood === "bright") { look.exposure = 0.1; look.highlights = -10; }
if (grade.lumaP95 < 200) look.highSoft = 40;                    // compressed highlights in the reference
const targetLuma = Math.max(30, Math.min(80, grade.lumaMedian));

const trans = r.transitions.reduce((o, t) => ((o[t.type] = (o[t.type] || 0) + 1), o), {});
const avg = lens.reduce((x, y) => x + y, 0) / (lens.length || 1);
const flashes30 = ((trans.flash || 0) * 30) / Math.max(1, end);
const intensity = avg < 0.6 || flashes30 >= 4 ? "high" : avg > 1.5 && flashes30 < 1 ? "low" : "medium";
const pw = r.band ? r.band.w : r.info.video.width, ph = r.band ? r.band.h : r.info.video.height;
const out = {
  _cache: ckey, aspect: L.fmt(pw / ph, 3), intensity, file: path.resolve(file), width: r.info.video.width, height: r.info.video.height, fps: r.info.video.fps, duration: r.info.duration,
  outro: r.outro, analysedUntil: L.fmt(end), band: r.band, cutThreshold: r.threshold,
  cuts: r.cuts, shots: r.shots, transitions: r.transitions, transitionCounts: trans,
  pacing: { shots: lens.length, avgShot: L.fmt(avg, 2), medianShot: L.fmt(L.median(lens), 2), minShot: L.fmt(Math.min(...lens), 2), maxShot: L.fmt(Math.max(...lens), 2),
    cutsPerSecond: L.fmt(r.cuts.length / end, 2), style: avg < 0.6 ? "rapid" : avg < 1.2 ? "fast" : avg < 2.5 ? "medium" : "slow" },
  music, grade, look, targetLuma,
  notes: ["Zooms, speed ramps, shakes and overlays are not measured: look at sheets/reference.jpg and describe them in plan.json."],
};
L.jwrite(path.join(job, "reference.json"), out);

// contact sheet: 4 frames per second of the body, labelled
fs.mkdirSync(path.join(job, "sheets"), { recursive: true });
const cols = 10, n = Math.ceil(end * 4);
cp.execFileSync("ffmpeg", ["-v", "error", "-y", "-t", String(end), "-i", file, "-vf", `fps=4,scale=108:-2,drawtext=text='%{eif\\:t\\:d}.%{eif\\:mod(t*100\\,100)\\:d\\:2}':x=2:y=2:fontsize=10:fontcolor=yellow:box=1:boxcolor=black,tile=${cols}x${Math.ceil(n / cols)}`, "-frames:v", "1", path.join(job, "sheets", "reference.jpg")]);

console.log(`reference: ${out.width}x${out.height} ${out.fps}fps ${out.duration}s — outro ${r.outro ? "from " + r.outro.at + "s (excluded)" : "none found"}`);
console.log(`  picture ${pw}x${ph} (${(pw / ph).toFixed(3)}:1), effect intensity ${intensity} (${flashes30.toFixed(1)} flashes / 30 s)`);
console.log(`  pacing: ${lens.length} shots, avg ${out.pacing.avgShot}s (${out.pacing.style}), ${out.pacing.cutsPerSecond} cuts/s; transitions ${JSON.stringify(trans)}`);
if (music && !music.error) console.log(`  its music: ${music.bpm} BPM (grid ${music.gridScore}), ${Math.round(music.cutsOnBeat * 100)}% cuts on a beat, ${music.beatsPerShot.median} beats/shot`);
console.log(`  grade: ${grade.mood}, luma median ${grade.lumaMedian} (p5 ${grade.lumaP5} / p95 ${grade.lumaP95}), sat ${grade.saturation}, cast ${grade.cast} (${warmth})`);
console.log("→ " + path.join(job, "reference.json") + "  sheet: " + path.join(job, "sheets", "reference.jpg"));
