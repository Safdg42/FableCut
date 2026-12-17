#!/usr/bin/env node
// Draft an edit plan (v2) from the analyses — the structure of the approved "Paparazzi V2" edit, generalised:
//  · length from the REFERENCE (its body without the outro), bar-aligned on the music, not from the number of
//    scenes: when there are fewer scenes than slots, other moments of the longest good shots are reused
//    (never overlapping, never close together) instead of shortening the edit
//  · cuts on meaningful accents: the music is read in 8-beat phrases; a lull gets longer held shots, a peak
//    (hats / fills) gets 1-beat bursts, the rest mostly 2-beat shots with 1-beat hits — not a cut on every beat
//  · a varied vocabulary (ramps, whip-pushes, spins, flash accents, slides, zoom-outs, drifts, dips), never the
//    same family twice in a row, counts capped per 30 s and scaled by the reference's intensity
//  · wide / medium shots by default, close-ups on accents, sizes alternating
// The DRAFT is a starting point — Claude reviews the sheets and edits plan.json (swap shots, in-points, roles).
//   node plan.js [--job name] [--target sec|auto] [--from 0] [--no-faces] [--avoid A3,B7] [--exclude-source A]
//                [--intensity low|medium|high] [--keep]
// needs: music.json, shots_q.json, sources.json, canvas.json (reference.json optional)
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
const CV = L.canvas(job, "final", cfg);
const avoid = new Set(String(a.avoid || "").split(",").filter(Boolean));
const exclSrc = new Set(String(a["exclude-source"] || "").split(",").filter(Boolean));
const needFace = !a["no-faces"];
const FPS = CV.fps;

// ---- 0. effect intensity: the reference's pace and flashes, unless the config / flag says otherwise
const intensity = a.intensity || (cfg.effects.intensity !== "auto" ? cfg.effects.intensity : (ref && ref.intensity) || "medium");
const IK = { low: 0.5, medium: 1, high: 1.4 }[intensity] || 1;

// ---- 1. the window
const B = music.beats, P = music.period, per = music.perBeat;
let k0 = Math.max(0, B.findIndex((t) => t >= +(a.from || 0) - 0.02));
const tgt = a.target && a.target !== "auto" ? +a.target : typeof cfg.duration.target === "number" ? cfg.duration.target
  : ref && ref.analysedUntil ? ref.analysedUntil : 18;
const target = Math.max(cfg.duration.min, Math.min(cfg.duration.max, tgt));
let drop = music.drop && music.drop.beat >= k0 ? music.drop.beat : null;
// end on a bar line: counted from the drop when there is one (its bars are what the ear follows)
const barBase = drop ?? (music.downbeats.find((k) => k >= k0) ?? k0);
const ends = [];
for (let k = barBase; k < B.length; k += 4) if (k > k0 && B[k] - B[k0] >= Math.min(cfg.duration.min, (B[B.length - 1] - B[k0]) * 0.9)) ends.push(k);
let kEnd = ends.sort((p, q) => Math.abs(B[p] - B[k0] - target) - Math.abs(B[q] - B[k0] - target))[0] ?? Math.min(B.length - 1, k0 + Math.round(target / P));
if (drop != null && (drop > kEnd - 6 || drop < k0 + 0)) drop = null;
const beatT = (k) => Math.round((B[k] - B[k0]) * FPS) / FPS;

// ---- 2. slots
const slots = [];
let k = k0;
const push = (beats, role, extra = {}) => { beats = Math.min(beats, kEnd - k); if (beats <= 0) return; slots.push({ beat: k, beats, role, ...extra }); k += beats; };
const bassOn = (i) => per[i] && per[i].bassOn;
if (drop != null && drop - k0 >= 3) {
  // intro until the drop: a slow opening (≤ 2.4 s), slow intro shots / hits, then a 2-beat zoom-through into it
  const introLen = P * 4 <= 2.4 ? 4 : 2;
  push(Math.min(introLen, drop - k0 - 2), "opening");
  while (k < drop - 2) {
    const left = drop - 2 - k;
    if (bassOn(k)) push(Math.min(left, 1), "hit");
    else push(Math.min(left, introLen), slots.some((s) => s.role === "breakIn") || k === k0 ? "intro" : "breakIn");
  }
  push(drop - k, "zoomThrough");
} else if (drop != null && drop > k0) push(drop - k0, "opening");
if (drop != null) push(2, "drop");
else if (!slots.length) push(4, "opening");

// the body: 8-beat phrases classed by the music, patterns rotated so nothing repeats mechanically
const PAT = {
  normal: [[2, 1, 1, 2, 2], [2, 2, 1, 1, 2], [1, 1, 2, 2, 2], [2, 2, 2, 1, 1]],
  peak: [[1, 1, 1, 1, 2, 2], [2, 1, 1, 1, 1, 2], [1, 1, 2, 1, 1, 2]],
  lull: [[3, 1, 2, 2], [4, 2, 2], [2, 3, 3]],
  calm: [[2, 2, 2, 2], [3, 1, 2, 2]],
};
const outroBeats = kEnd - k >= 12 ? 4 : 2;
const bodyEnd = kEnd - outroBeats;
const pi = { normal: 0, peak: 0, lull: 0, calm: 0 };
let phraseNo = 0;
while (k < bodyEnd) {
  const p1 = Math.min(bodyEnd, k + 8), n = p1 - k;
  const pb = per.slice(k, p1);
  const lull = pb.filter((p) => p.lull).length / n, peak = pb.filter((p) => p.peak).length / n;
  let cls = lull >= 0.4 ? "lull" : peak >= 0.35 ? "peak" : "normal";
  if (intensity === "low" && cls === "normal") cls = "calm";
  if (intensity === "high" && cls === "normal" && phraseNo % 2) cls = "peak";
  const pat = PAT[cls][pi[cls]++ % PAT[cls].length];
  let left = n;
  for (const b of pat) { if (left <= 0) break; const bb = Math.min(b, left); push(bb, "", { cls, phrase: phraseNo }); left -= bb; }
  phraseNo++;
}
push(kEnd - k, "outro");

// shot budget: with few scenes, merge 1+1 pairs (outside peaks) before relying on reuse
const usable = allShots.filter((s) => !s.flags.filter((f) => f !== "subject-uncertain").length && s.quality != null && !avoid.has(s.id) && !exclSrc.has(s.src) && (!needFace || s.faces >= 2));
const scenes = new Set(usable.map((s) => (s.dups && s.dups.length ? [s.id, ...s.dups].sort()[0] : s.id))).size;
for (let i = slots.length - 2; i > 0 && slots.length > scenes * 1.35; i--) {
  const s = slots[i], n = slots[i + 1];
  if (!s.role && !n.role && s.beats === 1 && n.beats === 1 && s.cls !== "peak") { s.beats = 2; slots.splice(i + 1, 1); }
}

// ---- 3. roles: a family wheel for 2-beat slots, hits / pulses on single beats, holds in lulls
const per30 = (n) => Math.max(1, Math.round((n * IK * (B[kEnd] - B[k0])) / 30));
const cap = Object.fromEntries(Object.entries(cfg.effects.max).map(([f, n]) => [f, per30(n)]));
const used = {};
const wheel = ["ramp", "whip", "spin", "rampUp", "slide", "flash", "zoomOut", "ramp", "drift", "spin", "whip", "flash"];
let wi = 0, dir = 1;
const famOf = (r) => (M.ROLES[r] || {}).fam || "beat";
for (let i = 0; i < slots.length; i++) {
  const s = slots[i]; if (s.role) continue;
  const prev = slots[i - 1];
  if (s.beats >= 3) { s.role = "hold"; continue; }
  if (s.beats === 1) { s.role = prev && prev.beats === 1 && prev.role === "hit" ? "pulse" : "hit"; continue; }
  if (s.cls === "lull") { s.role = (used.dip || 0) < cap.dip && !(prev && famOf(prev.role) === "dip") ? "dip" : "drift"; used[famOf(s.role)] = (used[famOf(s.role)] || 0) + 1; continue; }
  // the first eligible move in wheel order; a move skipped here (a spin without its 1-beat lead-in) stays first in line
  let role = null;
  for (let j = 0; j < wheel.length && !role; j++) {
    const w = wheel[(wi + j) % wheel.length];
    const r = w === "spin" ? "spinIn" : w === "flash" ? "flashIn" : w;
    const f = famOf(r);
    if (prev && famOf(prev.role) === f) continue;
    if (cap[f] != null && (used[f] || 0) >= cap[f]) continue;
    if (w === "spin" && !(prev && prev.beats === 1 && ["hit", "pulse"].includes(prev.role))) continue;    // a spin needs its 1-beat spin-out before it
    role = r;
    if (j === 0) wi++; else { wheel.splice((wi + j) % wheel.length, 1); wheel.splice(wi % (wheel.length + 1), 0, w); wi++; }
  }
  s.role = role || "ramp";
  const f = famOf(s.role); used[f] = (used[f] || 0) + 1;
  if (s.role === "spinIn") prev.role = "spinOut";
  if (s.role === "flashIn" && prev && prev.beats === 1 && prev.role !== "spinOut" && prev.role !== "drop") prev.role = "punchIn";
}
// a reveal just before the outro; directions alternate for every move that drifts
{ const o = slots.length - 1; if (slots[o - 1] && slots[o - 1].beats === 1 && ["hit", "pulse"].includes(slots[o - 1].role)) slots[o - 1].role = "reveal"; }
for (const s of slots) if (M.ROLES[s.role] && M.ROLES[s.role].dx) { s.dir = dir; dir = -dir; }
// accents (shake + RGB split): one per phrase, on a 1-beat hit that lands on a peak or a bass hit
const hits = new Set((music.bassHits || []).map((h) => h.beat));
if (cfg.effects.accents.on) {
  const seen = new Set();
  for (const s of slots) if (s.role === "hit" && s.phrase != null && !seen.has(s.phrase) && ((per[s.beat] && per[s.beat].peak) || hits.has(s.beat) || intensity === "high")) { s.accent = true; seen.add(s.phrase); }
}
// light leaks on whip / zoom-out entries, spaced
if (cfg.effects.lightLeaks.on && intensity !== "low") {
  let lastT = -1e9;
  for (const s of slots) if ((M.ROLES[s.role] || {}).leak && beatT(s.beat) - lastT >= cfg.effects.lightLeaks.everySec) { s.leak = true; lastT = beatT(s.beat); }
}
for (const s of slots) { s.start = beatT(s.beat); s.dur = L.fmt(beatT(s.beat + s.beats) - s.start, 4); }

// ---- 4. shots for slots. Unused shots first; then other moments of shots already used (spaced, never overlapping)
const isClose = (s) => s.size === "ECU" || s.size === "CU";
const isWide = (s) => ["M", "MW", "W"].includes(s.size);
const taken = new Map();                                            // shot id → [{slot, in, out}]
const need = (slot) => M.used(M.resolve(slot.role, slot.dur, slot.overrides).speed, slot.dur) + 0.12;
const neighbours = (s, t) => s && t && s.src === t.src && Math.abs(+s.id.slice(1) - +t.id.slice(1)) <= 1;
const shotOf = (i) => slots[i] && slots[i].shot && allShots.find((s) => s.id === slots[i].shot);
function faceStart(sh, role, n, lo = sh.start, hi = sh.end) {
  const lead = role === "opening" ? 0 : 0.15;
  const ok = (sh.samples || []).filter((x) => x.t >= lo && x.faceH != null && (x.subjectSim == null || x.subjectSim >= cfg.shots.subjectSure) && x.sharp >= 0.5 * (sh.sharp || 0));
  const fit = ok.filter((x) => x.t - lead + n <= hi - 0.05);
  return fit.length ? L.fmt(Math.max(lo + 0.05, fit[0].t - lead)) : null;
}
/** free source windows of a shot (gaps between its uses) at least n long */
function freeWindows(sh, n) {
  const uses = (taken.get(sh.id) || []).map((u) => [u.in - 0.1, u.out + 0.1]).sort((p, q) => p[0] - q[0]);
  const w = []; let c = sh.start + 0.05;
  for (const [x, y] of uses) { if (x - c >= n) w.push([c, x]); c = Math.max(c, y); }
  if (sh.end - 0.05 - c >= n) w.push([c, sh.end - 0.05]);
  return w;
}
function pick(slot, i) {
  const r = M.ROLES[slot.role] || {}, wantClose = !!r.close, wantWide = !!r.wide;
  const prev = shotOf(i - 1), next = shotOf(i + 1), n = need(slot);
  const free = (s) => !taken.has(s.id) && !(s.dups || []).some((d) => taken.has(d));
  const score = (s) => {
    let v = s.quality;
    v += wantClose ? (isClose(s) ? 0.25 : 0) : isClose(s) ? -0.35 : s.size === "M" || s.size === "MCU" ? 0.1 : 0;
    if (wantWide && isWide(s)) v += 0.1;
    if (slot.role === "opening" || slot.role === "intro") v += 0.3 * s.quality + (s.faceLuma != null ? Math.min(0.15, s.faceLuma / 800) : 0) - (s.size === "ECU" ? 0.3 : 0);
    if (s.flags.includes("subject-uncertain")) v -= 0.3;
    if ((prev && prev.size === s.size) || (next && next.size === s.size)) v -= 0.05;   // alternate shot sizes
    if (s.motion > 6 && slot.role !== "opening") v += 0.03;
    if ((slot.role === "spinOut" || slot.role === "spinIn") && s.motion > 10) v -= 0.1;
    return v;
  };
  const okNb = (s) => !neighbours(s, prev) && !neighbours(s, next) && (!prev || prev.id !== s.id) && (!next || next.id !== s.id);
  let cands = usable.filter((s) => free(s) && s.dur >= n && okNb(s));
  if (!cands.length) cands = usable.filter((s) => free(s) && s.dur >= n);
  if (needFace && (slot.role === "opening" || slot.role === "intro")) { const f = cands.filter((s) => faceStart(s, slot.role, n) != null); if (f.length) cands = f; }
  if (cands.length) { cands.sort((p, q) => score(q) - score(p)); const sh = cands[0]; return { sh, win: [sh.start + 0.05, sh.end - 0.05], reuse: false }; }
  // reuse another moment of a shot already in the edit
  const gap = slot._gap ?? cfg.reuse.minGapSlots;
  const re = [];
  for (const s of usable) {
    if (!taken.has(s.id) || !(slot._loose ? (!prev || prev.id !== s.id) && (!next || next.id !== s.id) : okNb(s))) continue;
    if (taken.get(s.id).some((u) => Math.abs(u.slot - i) < gap)) continue;
    for (const w of freeWindows(s, n)) re.push({ sh: s, win: w, v: score(s) - cfg.reuse.penalty });
  }
  re.sort((p, q) => q.v - p.v);
  return re[0] ? { sh: re[0].sh, win: re[0].win, reuse: true } : null;
}
const prio = (s) => (s.role === "drop" ? 0 : s.role === "opening" ? 1 : s.role === "zoomThrough" ? 2 : s.role === "outro" ? 3 : s.role === "flashIn" ? 4 : s.accent ? 5 : 6);
const order = slots.map((s, i) => i).sort((p, q) => prio(slots[p]) - prio(slots[q]) || p - q);
const warnings = [];
const SLOWER = { ramp: "drift", rampUp: "drift", whip: "slide", slide: "drift", zoomOut: "drift", flashIn: "drift", spinIn: "drift", drift: "hold", hit: "pulse", outro: "outro" };
for (const i of order) {
  const s = slots[i];
  let got = pick(s, i);
  // not enough footage: closer reuse first, then a slower move (it consumes less source), then both
  if (!got) { s._gap = Math.max(2, Math.floor(cfg.reuse.minGapSlots / 2)); got = pick(s, i); }
  if (!got && SLOWER[s.role]) {
    const was = s.role; s.role = SLOWER[s.role];
    if (s.role === "outro") s.overrides = { ...(s.overrides || {}), speed: [[0, 0.55], ["end", 0.35, "ease-out"]] };
    got = pick(s, i);
    if (got) warnings.push(`slot ${i}: ${was} → ${s.role}${was === "outro" ? " (slower)" : ""} — not enough footage for the faster move`);
  }
  // last resort: any other moment not right next to itself, neighbouring shots allowed
  if (!got) { s._gap = 2; s._loose = true; got = pick(s, i); if (got) warnings.push(`slot ${i}: reused a moment close to its other use (little footage left)`); }
  // very little footage left: slow the slot down until the longest free moment fits (never below 0.35x)
  if (!got) {
    let best = null;
    for (const sh of usable) for (const w of freeWindows(sh, 0.3)) if (!best || w[1] - w[0] > best.w[1] - best.w[0]) best = { sh, w };
    if (best) {
      const sp = Math.max(0.35, (best.w[1] - best.w[0] - 0.12) / s.dur);
      if (sp * s.dur + 0.12 <= best.w[1] - best.w[0] + 1e-6) {
        const was = s.role; s.role = "hold"; s.overrides = { ...(s.overrides || {}), speed: [[0, L.fmt(Math.min(0.55, sp), 3)]] };
        got = pick(s, i);
        if (got) warnings.push(`slot ${i}: ${was} → slow hold at ${s.overrides.speed[0][1]}x — the sources are nearly used up`);
      }
    }
  }
  delete s._gap; delete s._loose;
  if (!got) { warnings.push(`slot ${i} (${s.role}, ${s.dur}s): no shot or free moment is long enough`); continue; }
  const { sh, win, reuse } = got, n = need(s);
  const spare = Math.max(0, win[1] - win[0] - n);
  s.shot = sh.id; s.src = sh.src; s.size = sh.size;
  s.in = L.fmt(win[0] + (reuse ? 0 : spare * 0.35));
  const fs0 = faceStart(sh, s.role, n, win[0], win[1]);
  if (fs0 != null) s.in = fs0;
  if (s.in + n > win[1] + 0.01) s.in = L.fmt(Math.max(win[0], win[1] - n));
  if (reuse) s.reuse = true;
  if (!taken.has(sh.id)) taken.set(sh.id, []);
  taken.get(sh.id).push({ slot: i, in: s.in, out: s.in + n - 0.12 });
  s.u = sh.u ?? 0.5;
  s.v = sh.vFace ?? null;
  if ((M.ROLES[s.role] || {}).follow && sh.uRange && sh.uRange[1] - sh.uRange[0] > 0.12) {
    const smp = (sh.samples || []).filter((x) => x.u != null);
    if (smp.length >= 2) s.pan = [smp[0].u, smp[smp.length - 1].u];
  }
  s.why = (M.ROLES[s.role] || {}).why;
}
const wide = slots.filter((s) => s.size && !["CU", "ECU"].includes(s.size)).length;
if (wide / slots.length < cfg.shots.minWideShare) warnings.push(`only ${wide}/${slots.length} medium-or-wider shots (target ≥ ${Math.round(cfg.shots.minWideShare * 100)} %): replace close-ups on pulse/hit slots`);
const reused = slots.filter((s) => s.reuse).length;

// ---- 5. look: house base nudged toward the reference; saturation relative to the sources' own saturation
const look = { ...(ref ? ref.look : cfg.grade.base) };
const srcSat = L.median(sources.map((s) => s.satMedian || 0).filter(Boolean));
if (ref && ref.grade && srcSat) look.saturation = Math.round(Math.max(60, Math.min(120, cfg.grade.base.saturation * Math.max(0.75, Math.min(1.25, ref.grade.saturation / srcSat)))));
const plan = {
  version: 2, created: new Date().toISOString(), intensity,
  music: { file: music.file, in: B[k0], duration: L.fmt(B[kEnd] - B[k0]), bpm: music.bpm, dropAt: drop != null ? L.fmt(beatT(drop), 3) : null },
  canvas: { width: CV.width, height: CV.height, fps: FPS, aspect: CV.aspect },
  look, targetLuma: ref ? ref.targetLuma : null, vignette: cfg.grade.vignette, grain: cfg.grade.grain,
  text: { lyrics: null }, slots, warnings,
};
L.jwrite(out, plan);
console.log(`plan: ${slots.length} shots over ${plan.music.duration}s (target ${target.toFixed(1)}s, beats ${k0}→${kEnd}, ${music.bpm} BPM), drop at ${plan.music.dropAt ?? "—"}s, intensity ${intensity}, ${reused} reused moments, canvas ${CV.width}x${CV.height}@${FPS}`);
for (const s of slots) console.log(`  ${String(s.start.toFixed(3)).padStart(7)} +${s.dur.toFixed(3)}  ${s.role.padEnd(11)} ${(s.shot || "-").padEnd(5)} ${(s.size || "").padEnd(4)} in ${s.in ?? "-"}${s.reuse ? " (reuse)" : ""}${s.accent ? " +accent" : ""}${s.leak ? " +leak" : ""}${s.pan ? ` pan ${s.pan.join("→")}` : ""}`);
console.log(`  medium-or-wider: ${wide}/${slots.length}; families: ${JSON.stringify(used)}`);
for (const w of warnings) console.log("  WARNING: " + w);
console.log("→ " + out + "   (look at it, edit it, then: node prepare.js …)");
