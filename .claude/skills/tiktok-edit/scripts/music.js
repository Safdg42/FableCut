#!/usr/bin/env node
// Music analysis that does not trust one number: tempo, a VERIFIED steady beat grid, bass hits,
// energy per beat, breaks (bass drops out), drops, bars, and a suggested edit window.
// v2: the drop lands on the beat where the bass is actually IN (a riser / swell before it no longer pulls it a
// beat early), and every beat carries mid (voice / lead) and high (hats, fills) energy, so the planner can find
// lulls and peaks. Cached per file + arguments (--force to redo).
//   node music.js <audio-or-video> [--job name] [--target 18|auto] [--from 0] [--bpm <n> (force a tempo)] [--force]
// → <job>/music.json, and a one-screen summary on stdout.
"use strict";
const path = require("path");
const L = require("./lib");
const a = L.args(), cfg = L.config(a), job = L.jobDir(a);
const file = a._[0];
if (!file) { console.error("usage: music.js <file> [--job name] [--target sec] [--bpm forced]"); process.exit(2); }

const ckey = L.cacheKey({ v: 2, f: L.fileSig(file), bpm: a.bpm || null, from: a.from || null, target: a.target || null, cfgM: cfg.music, d: cfg.duration, ref: (L.jread(path.join(job, "reference.json"), {}) || {}).analysedUntil || null });
const hit = L.cached(path.join(job, "music.json"), ckey, a.force);
if (hit) { console.log(`music: cached — ${hit.bpm} BPM, drop ${hit.drop ? hit.drop.t + "s" : "none"} (--force to analyse again)\n→ ${path.join(job, "music.json")}`); process.exit(0); }
const SR = 22050, H = 128, hop = H / SR;
const x = L.pcm(file, SR), xb = L.pcm(file, SR, "lowpass=f=150,lowpass=f=150");
const dur = x.length / SR;
const logEnv = (s, h) => { const n = Math.floor(s.length / h), e = new Float64Array(n);
  for (let i = 0; i < n; i++) { let q = 0; for (let j = 0; j < h; j++) { const v = s[i * h + j]; q += v * v; } e[i] = Math.log(Math.sqrt(q / h) + 1e-4); } return e; };
const flux = (e, lag = 4) => e.map((v, i) => (i < lag ? 0 : Math.max(0, v - e[i - lag])));
const eF = logEnv(x, H), eB = logEnv(xb, H), fl = flux(eF), flB = flux(eB);
const N = fl.length;

// ---- 1. tempo candidates: autocorrelation of a coarse onset envelope, with a soft prior near 120 BPM
const G = 4, oc = []; for (let i = 0; i + G <= N; i += G) { let s = 0; for (let j = 0; j < G; j++) s += fl[i + j] + 0.5 * flB[i + j]; oc.push(s); }
const ch = hop * G, [bLo, bHi] = cfg.music.bpmRange;
const ac = [];
for (let bpm = 55; bpm <= 210; bpm += 0.5) {
  const lag = 60 / bpm / ch, l0 = Math.floor(lag), fr = lag - l0; let s = 0;
  for (let i = 0; i + l0 + 1 < oc.length; i++) s += oc[i] * (oc[i + l0] * (1 - fr) + oc[i + l0 + 1] * fr);
  const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 0.9, 2));
  ac.push({ bpm, s, w: s * prior });
}
ac.sort((p, q) => q.w - p.w);
let bpm0 = a.bpm ? +a.bpm : ac[0].bpm;
while (bpm0 > bHi) bpm0 /= 2; while (bpm0 < bLo) bpm0 *= 2;

// ---- 2. grid fit: period ±2.5 % and phase that put the most onset energy on the grid
const score = (p, ph, from = 0, to = dur, f = fl) => { let s = 0, n = 0; for (let t = ph; t < to; t += p) { if (t < from) continue; const i = Math.round(t / hop); for (let k = -2; k <= 2; k++) s += f[i + k] || 0; n++; } return n ? s / n : 0; };
function fit(pc, span = 0.025, from = 0, to = dur) {
  let best = { s: -1 };
  const p0 = 60 / pc;
  for (let p = p0 * (1 - span); p <= p0 * (1 + span); p += 0.0002) for (let ph = 0; ph < p; ph += 0.003) {
    const s = score(p, ph, from, to); if (s > best.s) best = { s, p, ph };
  }
  // refine
  const b = best; for (let p = b.p - 0.0003; p <= b.p + 0.0003; p += 0.00002) for (let ph = b.ph - 0.004; ph <= b.ph + 0.004; ph += 0.0005) {
    const s = score(p, ((ph % p) + p) % p, from, to); if (s > best.s) best = { s, p, ph: ((ph % p) + p) % p };
  }
  return best;
}
const span = dur > 120 ? 120 : dur;          // fit on the first 2 minutes (enough for an edit; keeps it fast)
let best = fit(bpm0, a.bpm ? 0.004 : 0.025, 0, span);
// octave check: half / double tempo, keep the one whose grid is clearly better per beat inside range
for (const m of [2, 0.5]) {
  const c = bpm0 * m; if (c < bLo || c > bHi) continue;
  const alt = fit(c, 0.01, 0, span);
  if (alt.s > best.s * (m === 2 ? 1.35 : 1.0)) best = alt;
}
const period = best.p, phase = best.ph, bpm = 60 / period;
const beats = []; for (let t = phase; t < dur - 0.05; t += period) beats.push(L.fmt(t));

// ---- 3. verify the grid: strong onsets near beats, and local phase drift in 8-beat windows
const peaks = []; for (let i = 3; i < N - 3; i++) { let m = 0, c = 0; for (let j = Math.max(0, i - 80); j < Math.min(N, i + 80); j++) { m += fl[j]; c++; } m /= c;
  if (fl[i] > fl[i - 1] && fl[i] >= fl[i + 1] && fl[i] > m * 2.5 + 0.05 && (!peaks.length || i * hop - peaks[peaks.length - 1][0] > 0.09)) peaks.push([i * hop, fl[i]]); }
const strong = peaks.filter((p) => p[1] >= L.median(peaks.map((q) => q[1])));
const tol = cfg.music.gridToleranceMs / 1000;
const near = (t, grid, off = 0) => { const k = Math.round((t - phase - off) / period); return Math.abs(t - (phase + off + k * period)); };
const onBeat = strong.filter((p) => near(p[0], beats) <= tol).length / (strong.length || 1);
const offBeat = strong.filter((p) => near(p[0], beats, period / 2) <= tol).length / (strong.length || 1);
const drift = [];
for (let k = 0; k + 8 <= beats.length && beats[k] < span; k += 8) {
  let bo = 0, bs = -1; for (let o = -0.06; o <= 0.06; o += 0.002) { let s = 0; for (let j = k; j < k + 8; j++) { const i = Math.round((beats[j] + o) / hop); for (let q = -2; q <= 2; q++) s += fl[i + q] || 0; } if (s > bs) { bs = s; bo = o; } }
  drift.push(Math.round(bo * 1000));
}
const warnings = [];
const gridScore = L.fmt(onBeat + 0.5 * offBeat, 2);
if (gridScore < cfg.music.minGridScore) warnings.push(`weak grid: only ${Math.round(onBeat * 100)}% of strong onsets on the beat (${Math.round(offBeat * 100)}% off-beat) — check by ear / pass --bpm`);
if (drift.filter((d) => Math.abs(d) > cfg.music.gridToleranceMs).length > drift.length / 4) warnings.push(`grid drifts (window offsets ms: ${drift.join(" ")}) — tempo may change; consider fitting sections separately`);
if (offBeat > onBeat * 1.2) warnings.push("more strong onsets fall between beats than on them: phase may be off by half a beat");

// FableCut's own beat finder, for comparison only (it once drifted onto off-beats in a quiet intro)
let fablecut = null;
try { const FB = require(path.join(L.REPO, "beats.js")); const r = FB.analyze(x); fablecut = { bpm: r.bpm && L.fmt(r.bpm, 1), drop: r.drop }; } catch (e) { /* optional */ }

// ---- 4. per-beat energy, bass hits, breaks, drops, bars
const rmsDb = (s, t0, t1) => { const i0 = Math.max(0, Math.floor(t0 * SR)), i1 = Math.min(s.length, Math.floor(t1 * SR)); let q = 0; for (let i = i0; i < i1; i++) q += s[i] * s[i]; return 10 * Math.log10(q / Math.max(1, i1 - i0) + 1e-12); };
const xm = L.pcm(file, SR, "highpass=f=300,lowpass=f=2500"), xh = L.pcm(file, SR, "highpass=f=5000");
const per = beats.map((t, k) => ({ t, full: L.fmt(rmsDb(x, t, t + period), 1), bass: L.fmt(rmsDb(xb, t, t + period), 1),
  mid: L.fmt(rmsDb(xm, t, t + period), 1), high: L.fmt(rmsDb(xh, t, t + period), 1) }));
const bassRef = [...per.map((p) => p.bass)].sort((p, q) => q - p)[Math.floor(per.length * 0.2)] || -20;
per.forEach((p) => (p.bassOn = p.bass > bassRef - cfg.music.breakDropDb));
const bassHits = [];
{ const pk = []; for (let i = 3; i < N - 3; i++) { let m = 0, c = 0; for (let j = Math.max(0, i - 60); j < Math.min(N, i + 60); j++) { m += flB[j]; c++; } m /= c;
    if (flB[i] > flB[i - 1] && flB[i] >= flB[i + 1] && flB[i] > m * 2.2 + 0.08 && (!pk.length || i * hop - pk[pk.length - 1][0] > 0.15)) pk.push([i * hop, flB[i]]); }
  for (const [t, s] of pk) { const k = Math.round((t - phase) / period); if (k >= 0 && k < beats.length && Math.abs(t - beats[k]) < 0.07 && per[k].bassOn) bassHits.push({ beat: k, t: beats[k], strength: L.fmt(s, 2) }); } }
const runs = []; { let s = 0; for (let k = 1; k <= per.length; k++) if (k === per.length || per[k].bassOn !== per[s].bassOn) { runs.push({ on: per[s].bassOn, from: s, to: k }); s = k; } }
const sections = runs.map((r) => ({ type: r.on ? (r.from === 0 ? "full" : "full") : r.from === 0 ? "intro" : "break", fromBeat: r.from, toBeat: r.to, start: beats[r.from], end: beats[r.to] || L.fmt(dur) }));
const mean = (k0, k1, key) => { let s = 0, c = 0; for (let k = Math.max(0, k0); k < Math.min(per.length, k1); k++) { s += per[k][key]; c++; } return c ? s / c : -60; };
const drops = [];
for (const r of runs) if (r.on && r.from > 0 && r.from - (runs[runs.indexOf(r) - 1] || { from: 0 }).from >= 2) {
  const k = r.from, rise = mean(k, k + 4, "full") - mean(k - 4, k, "full") + 0.5 * (mean(k, k + 4, "bass") - mean(k - 4, k, "bass"));
  const prev = runs[runs.indexOf(r) - 1];
  drops.push({ beat: k, t: beats[k], rise: L.fmt(rise, 1), after: prev.from === 0 ? "intro" : "break", breakBeats: prev.to - prev.from });
}
// the edit's drop: the EARLIEST strong return of the bass after a break (≥ 60 % of the biggest rise, ≥ 4 beats long),
// at or after --from; an intro→full entry only when no break qualifies
const fromT = +(a.from || 0), maxRise = Math.max(0, ...drops.map((d) => d.rise));
const runLen = (k) => { const r = runs.find((q) => q.from === k); return r ? r.to - r.from : 0; };
const ok = drops.filter((d) => d.t >= fromT - 0.02 && d.rise >= 0.6 * maxRise && runLen(d.beat) >= 4).sort((p, q) => p.t - q.t);
let drop = ok.find((d) => d.after === "break") || ok[0] || drops[0] || null;
// the bass often SWELLS in over a beat or two (a riser, a sub sweep): the hit is the first beat whose bass is
// within 4 dB of the level it then holds — not the first beat that crosses the break threshold
function settle(k) {
  const held = L.median(per.slice(k + 2, k + 10).map((p) => p.bass));
  for (let j = k; j <= Math.min(k + 3, per.length - 1); j++) if (per[j].bass >= held - 4) return j;
  return k;
}
if (drop) { const j = settle(drop.beat); if (j !== drop.beat) drop = { ...drop, beat: j, t: beats[j], settledFrom: drop.t }; }
const bassEntry0 = (runs.find((r) => r.on && r.from > 0) || {}).from;
const bassEntry = bassEntry0 != null ? settle(bassEntry0) : bassEntry0;
// lulls (voice / lead drops out) and peaks (hats, fills) per beat, relative to the song's own median
{ const mm = L.median(per.map((p) => p.mid)), hm = L.median(per.map((p) => p.high));
  per.forEach((p) => { p.lull = p.mid < mm - 4; p.peak = p.high > hm + 4; }); }
// bar phase: the offset (0–3) whose beats carry the most bass hits and section starts
let barOff = 0, barBest = -1;
for (let o = 0; o < 4; o++) { let s = 0; for (const h of bassHits) if ((h.beat - o) % 4 === 0) s += h.strength; for (const d of drops) if ((d.beat - o) % 4 === 0) s += 3; for (const r of runs) if (r.from > 0 && (r.from - o) % 4 === 0) s += 1; if (s > barBest) { barBest = s; barOff = o; } }
const downbeats = beats.map((t, k) => k).filter((k) => (k - barOff) % 4 === 0);

// ---- 5. suggested edit window: start at --from (default 0), end on a bar line near the target length,
//         at least two bars after the drop when there is one
const refJ = L.jread(path.join(job, "reference.json"), null);
const autoT = refJ && refJ.analysedUntil ? Math.max(cfg.duration.min, Math.min(cfg.duration.max, refJ.analysedUntil)) : 18;
const target = a.target && a.target !== "auto" ? +a.target : typeof cfg.duration.target === "number" ? cfg.duration.target : autoT, from = +(a.from || 0);
const k0 = beats.findIndex((t) => t >= from - 0.02);
let endK = downbeats.filter((k) => beats[k] - beats[k0] >= cfg.duration.min && beats[k] - beats[k0] <= cfg.duration.max + 0.01)
  .sort((p, q) => Math.abs(beats[p] - beats[k0] - target) - Math.abs(beats[q] - beats[k0] - target))[0];
if (endK == null) endK = Math.min(beats.length - 1, k0 + Math.round(target / period));
const out = {
  _cache: ckey, file: path.resolve(file), duration: L.fmt(dur), bpm: L.fmt(bpm, 2), period: L.fmt(period, 5), phase: L.fmt(phase, 4),
  grid: { score: gridScore, onBeat: L.fmt(onBeat, 2), offBeat: L.fmt(offBeat, 2), driftMs: drift, candidates: ac.slice(0, 5).map((c) => c.bpm) },
  fablecut, warnings, beats, barOffset: barOff, downbeats, bassEntry: bassEntry != null ? { beat: bassEntry, t: beats[bassEntry] } : null,
  drop, drops, bassHits, sections, perBeat: per,
  window: { fromBeat: k0, toBeat: endK, start: beats[k0], end: beats[endK], beats: endK - k0 },
};
L.jwrite(path.join(job, "music.json"), out);
console.log(`music: ${out.duration}s  BPM ${out.bpm} (period ${out.period}s, phase ${out.phase}s)  grid score ${gridScore} (on ${Math.round(onBeat * 100)}% / off ${Math.round(offBeat * 100)}%)`);
console.log(`  bars start at beat ${barOff}; bass entry ${out.bassEntry ? out.bassEntry.t + "s" : "-"}; drop ${drop ? `${drop.t}s (beat ${drop.beat}, +${drop.rise} dB after ${drop.after}${drop.settledFrom != null ? `; the bass swells in from ${drop.settledFrom}s` : ""})` : "none"}`);
console.log(`  sections: ${sections.map((s) => `${s.type} ${s.start}-${s.end}`).join(" | ")}`);
console.log(`  bass hits: ${bassHits.length}; window ${out.window.start}→${out.window.end}s (${out.window.beats} beats)`);
if (fablecut) console.log(`  (FableCut beats.js says ${fablecut.bpm} BPM — informational)`);
for (const w of warnings) console.log("  WARNING: " + w);
console.log("→ " + path.join(job, "music.json"));
