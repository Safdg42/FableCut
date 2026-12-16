#!/usr/bin/env node
// Draft an edit plan from the analyses: beat slots shaped by the music's sections, a role (move) per slot,
// and the best-fitting shot for each. The DRAFT is a starting point — Claude reviews the sheets and edits
// plan.json (swap shots, in-points, roles) before building. Re-running overwrites plan.json unless --keep.
//   node plan.js [--job name] [--target 18] [--from 0] [--no-faces] [--avoid A3,B7] [--exclude-source A]
// needs: music.json, shots_q.json, sources.json (reference.json optional)
"use strict";
const path = require("path"), fs = require("fs");
const L = require("./lib"), M = require("./moves");
const a = L.args(), cfg = L.config(a), job = L.jobDir(a);
const out = path.join(job, "plan.json");
if (a.keep && fs.existsSync(out)) { console.log("plan.json kept (--keep)"); process.exit(0); }
const music = L.jread(path.join(job, "music.json"));
const ref = L.jread(path.join(job, "reference.json"), null);
const sources = L.jread(path.join(job, "sources.json"));
const allShots = L.jread(path.join(job, "shots_q.json"));
const avoid = new Set(String(a.avoid || "").split(",").filter(Boolean));
const exclSrc = new Set(String(a["exclude-source"] || "").split(",").filter(Boolean));
const needFace = !a["no-faces"];

// ---- 1. the window: music.json's suggestion, or --from / --target
const B = music.beats, P = music.period;
let k0 = music.window.fromBeat, kEnd = music.window.toBeat;
if (a.from != null || a.target != null) {
  k0 = Math.max(0, B.findIndex((t) => t >= +(a.from || 0) - 0.02));
  const target = +(a.target || cfg.duration.target);
  const bars = music.downbeats.filter((k) => k > k0);
  kEnd = bars.sort((p, q) => Math.abs(B[p] - B[k0] - target) - Math.abs(B[q] - B[k0] - target))[0] || Math.min(B.length - 1, k0 + Math.round(target / P));
}
const beatT = (k) => Math.round((B[k] - B[k0]) * cfg.canvas.fps) / cfg.canvas.fps;   // timeline seconds, on whole frames

// ---- 2. slots by section. Unit = the reference's beats per shot (clamped 1–2), else 1.
const per = music.perBeat;
const drop = music.drop && music.drop.beat > k0 + 2 && music.drop.beat < kEnd - 2 ? music.drop.beat : null;
const unit = ref && ref.music && !ref.music.error && ref.music.gridScore >= 0.45 ? Math.max(1, Math.min(2, Math.round(ref.music.beatsPerShot.median))) : 1;
const introLen = P * 4 <= 2.4 ? 4 : 2;                                   // intro shots ≈ a bar, never > 2.4 s
const slots = [];
let k = k0;
const push = (beats, role) => { beats = Math.min(beats, kEnd - k); if (beats <= 0) return; slots.push({ beat: k, beats, role }); k += beats; };
const bassOn = (i) => per[i] && per[i].bassOn;
// intro: until the bass first enters (or the drop), long slow shots
while (k < kEnd && !bassOn(k) && (drop == null || k < drop - 4)) push(Math.min(introLen, (drop ?? kEnd) - k), slots.length ? "intro" : "opening");
if (!slots.length) push(introLen, "opening");
if (slots.length === 1 && k < (drop ?? kEnd) - introLen && !bassOn(k)) push(introLen, "intro");
// before the drop: bass hits get 1-beat cuts; a break (bass out) gets slower 2-beat shots; the last one zooms through
if (drop != null) {
  while (k < drop) {
    const left = drop - k;
    if (left <= 2) { push(left, "zoomThrough"); break; }
    if (bassOn(k)) push(unit, "hit");
    else push(2, slots.some((s) => s.role === "breakIn") ? "hold" : "breakIn");
  }
  push(2, "drop");
}
// after the drop (or the whole body without a drop): [1,1,2] phrases, with one spin, one flash accent, a reveal
const pattern = unit === 2 ? [2, 2, 2, 1, 1] : [1, 1, 2];
let pi = 0, phrase = 0;
while (k < kEnd) {
  const left = kEnd - k;
  if (left <= 2) { push(left, "outro"); break; }
  const beats = pattern[pi++ % pattern.length];
  const role = beats >= 2 ? (phrase === 1 ? "spinIn" : phrase === 3 ? "flashIn" : "ramp") : "pulse";
  if (beats >= 2) phrase++;
  push(beats, role);
}
// the slot before a spinIn spins out; before a flashIn pushes in; the 1-beat slot two before the outro reveals
slots.forEach((s, i) => { const n = slots[i + 1]; if (n && n.role === "spinIn" && s.beats === 1) s.role = "spinOut"; if (n && n.role === "flashIn" && s.beats === 1) s.role = "punchIn"; });
{ const o = slots.length - 1; for (let i = o - 1; i > o - 4 && i > 0; i--) if (slots[i].beats === 1 && slots[i].role === "pulse") { slots[i].role = "reveal"; if (slots[i + 1] && slots[i + 1].beats === 1 && slots[i + 1].role === "pulse") slots[i + 1].role = "accent"; break; } }
for (const s of slots) { s.start = beatT(s.beat); s.dur = L.fmt(beatT(s.beat + s.beats) - s.start, 4); }

// ---- 3. shots for slots. Close-ups only where the role asks; quality first; no repeats; variety of sources.
const usable = allShots.filter((s) => !s.flags.filter((f) => f !== "subject-uncertain").length && s.quality != null && !avoid.has(s.id) && !exclSrc.has(s.src) && (!needFace || s.faces >= 2));
const isClose = (s) => s.size === "ECU" || s.size === "CU";
const taken = new Set();
const need = (slot) => M.used(M.resolve(slot.role, slot.dur).speed, slot.dur) + 0.12;
const neighbours = (s, t) => s.src === t.src && Math.abs(+s.id.slice(1) - +t.id.slice(1)) <= 1;
// the window's start on a sample where the subject's face is visible and sharp (shots often open on someone
// passing the camera, or on a soft frame); the opening must show the face on frame 1. null = no such window.
function faceStart(sh, role, n) {
  const lead = role === "opening" ? 0 : 0.15;
  const ok = (sh.samples || []).filter((x) => x.faceH != null && (x.subjectSim == null || x.subjectSim >= cfg.shots.subjectSure) && x.sharp >= 0.5 * (sh.sharp || 0));
  const fit = ok.filter((x) => x.t - lead + n <= sh.end - 0.05);
  return fit.length ? L.fmt(Math.max(sh.start + 0.05, fit[0].t - lead)) : null;
}
function pick(slot, i) {
  const r = M.ROLES[slot.role] || {}, wantClose = !!r.close, prev = slots[i - 1] && slots[i - 1].shot && allShots.find((s) => s.id === slots[i - 1].shot);
  const n = need(slot);
  const free = (s) => !taken.has(s.id) && !(s.dups || []).some((d) => taken.has(d));   // one copy of a scene only
  let cands = usable.filter((s) => free(s) && s.dur >= n && (!prev || !neighbours(s, prev)));
  if (!cands.length) cands = usable.filter((s) => free(s) && s.dur >= n);
  if (needFace && (slot.role === "opening" || slot.role === "intro")) { const f = cands.filter((s) => faceStart(s, slot.role, n) != null); if (f.length) cands = f; }
  const score = (s) => {
    let v = s.quality;
    v += (wantClose ? (isClose(s) ? 0.25 : 0) : isClose(s) ? -0.35 : s.size === "M" || s.size === "MCU" ? 0.1 : 0);
    if (slot.role === "opening" || slot.role === "intro") v += 0.3 * s.quality + (s.faceLuma != null ? Math.min(0.15, s.faceLuma / 800) : 0) - (s.size === "ECU" ? 0.3 : 0);
    if (s.flags.includes("subject-uncertain")) v -= 0.3;                          // maybe not the subject
    if (prev && prev.src === s.src) v -= 0.05;
    if (s.motion > 6 && slot.role !== "opening") v += 0.03;                     // a bit of life in the shot
    if ((slot.role === "spinOut" || slot.role === "spinIn") && s.motion > 10) v -= 0.1;
    return v;
  };
  cands.sort((p, q) => score(q) - score(p));
  return cands[0] || null;
}
// order of filling: the drop and the opening get the best material, then the rest in time order
const order = slots.map((s, i) => i).sort((p, q) => {
  const pr = (s) => (s.role === "drop" ? 0 : s.role === "opening" ? 1 : s.role === "zoomThrough" ? 2 : s.role === "flashIn" ? 3 : 4);
  return pr(slots[p]) - pr(slots[q]) || p - q;
});
const warnings = [];
for (const i of order) {
  const s = slots[i], sh = pick(s, i);
  if (!sh) { warnings.push(`slot ${i} (${s.role}, ${s.dur}s): no unused shot is long enough`); continue; }
  taken.add(sh.id);
  const n = need(s);
  const spare = Math.max(0, sh.dur - n - 0.1);
  s.shot = sh.id; s.src = sh.src; s.size = sh.size;
  s.in = L.fmt(sh.start + 0.05 + spare * 0.35);
  const fs0 = faceStart(sh, s.role, n);
  if (fs0 != null) s.in = fs0;
  s.u = sh.u ?? 0.5;
  if ((M.ROLES[s.role] || {}).follow && sh.uRange && sh.uRange[1] - sh.uRange[0] > 0.12) {
    const smp = (sh.samples || []).filter((x) => x.u != null);
    if (smp.length >= 2) s.pan = [smp[0].u, smp[smp.length - 1].u];
  }
  s.why = (M.ROLES[s.role] || {}).why;
}
const wide = slots.filter((s) => s.size && !["CU", "ECU"].includes(s.size)).length;
if (wide / slots.length < cfg.shots.minWideShare) warnings.push(`only ${wide}/${slots.length} medium-or-wider shots (target ≥ ${Math.round(cfg.shots.minWideShare * 100)} %): replace close-ups on pulse/hit slots`);

// ---- 4. look: house base nudged toward the reference; saturation relative to the sources' own saturation
const look = { ...(ref ? ref.look : cfg.grade.base) };
const srcSat = L.median(sources.map((s) => s.satMedian || 0).filter(Boolean));
if (ref && ref.grade && srcSat) look.saturation = Math.round(Math.max(60, Math.min(120, cfg.grade.base.saturation * Math.max(0.75, Math.min(1.25, ref.grade.saturation / srcSat)))));
const plan = {
  version: 1, created: new Date().toISOString(),
  music: { file: music.file, in: B[k0], duration: L.fmt(B[kEnd] - B[k0]), bpm: music.bpm, dropAt: drop != null ? L.fmt(beatT(drop), 3) : null },
  canvas: { width: cfg.canvas.final[0], height: cfg.canvas.final[1], fps: cfg.canvas.fps },
  look, targetLuma: ref ? ref.targetLuma : null, vignette: cfg.grade.vignette, grain: cfg.grade.grain,
  slots, warnings,
};
L.jwrite(out, plan);
console.log(`plan: ${slots.length} shots over ${plan.music.duration}s (beats ${k0}→${kEnd}, ${music.bpm} BPM), drop at ${plan.music.dropAt ?? "—"}s, unit ${unit} beat(s)`);
for (const s of slots) console.log(`  ${String(s.start.toFixed(3)).padStart(7)} +${s.dur.toFixed(3)}  ${s.role.padEnd(11)} ${(s.shot || "-").padEnd(5)} ${(s.size || "").padEnd(4)} in ${s.in ?? "-"}${s.pan ? ` pan ${s.pan.join("→")}` : ""}`);
console.log(`  medium-or-wider: ${wide}/${slots.length}`);
for (const w of warnings) console.log("  WARNING: " + w);
console.log("→ " + out + "   (edit it, then: node build.js --job …)");
