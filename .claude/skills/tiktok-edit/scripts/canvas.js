#!/usr/bin/env node
// Choose the edit's canvas: aspect ratio, size and frame rate — from the SOURCE footage first, the reference second.
// Nothing is forced to 9:16. The rule is "keep the source's pixels": the shape that crops least of the source
// picture wins, nudged toward the reference's shape; the size is the source's own (never upscaled, capped at
// canvas.maxLongSide); the frame rate is the source's real one (duplicated frames are detected, so a 60 fps
// file that only holds 30 distinct frames a second gives 30).
//   node canvas.js [--job name] [--aspect 9:16|1:1|6:5|…|native] [--fps 30|60|source] [--width px]
// needs sources.json (+ shots.json, reference.json when present) → <job>/canvas.json
"use strict";
const path = require("path");
const L = require("./lib");
const a = L.args(), cfg = L.config(a), job = L.jobDir(a);
const C = cfg.canvas;
const sources = L.jread(path.join(job, "sources.json"));
const shots = L.jread(path.join(job, "shots.json"), []);
const ref = L.jread(path.join(job, "reference.json"), null);

const ratio = (s) => { if (typeof s === "number") return s; const [w, h] = String(s).split(/[:x/]/).map(Number); return w / h; };
const even = (n) => Math.max(2, Math.floor(n / 2) * 2);
const pic = (s) => (s.band ? { w: s.band.w, h: s.band.h } : { w: s.info.video.width, h: s.info.video.height });

// weight each source by its usable footage (the main source decides the size and frame rate)
const usable = (k) => shots.filter((s) => s.src === k && !(s.flags || []).length).reduce((t, s) => t + s.dur, 0);
const srcs = sources.filter((s) => s.info && s.info.video).map((s) => ({ s, p: pic(s), w: usable(s.key) || s.info.duration }));
if (!srcs.length) { console.error("canvas: no video sources in sources.json"); process.exit(2); }
const totalW = srcs.reduce((t, x) => t + x.w, 0);
const main = [...srcs].sort((p, q) => q.w - p.w)[0];

/** fraction of a picture lost when it covers a canvas of aspect A */
const cropOf = (p, A) => { const r = p.w / p.h; return r > A ? 1 - A / r : 1 - r / A; };
const refPic = ref ? (ref.band ? { w: ref.band.w, h: ref.band.h } : { w: ref.width, h: ref.height }) : null;
const Ar = refPic ? refPic.w / refPic.h : null;

const names = [...C.candidates];
const native = `${main.p.w}:${main.p.h}`;
if (!names.some((n) => Math.abs(ratio(n) - main.p.w / main.p.h) < 0.01)) names.push(native);
const cands = names.map((n) => {
  const A = ratio(n);
  const crop = srcs.reduce((t, x) => t + cropOf(x.p, A) * x.w, 0) / totalW;
  const refDist = Ar ? Math.abs(Math.log(A / Ar)) : 0;
  return { aspect: n, A, crop: L.fmt(crop, 3), refDist: L.fmt(refDist, 3), score: L.fmt(crop + C.refWeight * refDist, 3) };
}).sort((p, q) => p.score - q.score);

let pickC;
const why = [];
if (a.aspect && a.aspect !== "auto") {
  const A = a.aspect === "native" ? main.p.w / main.p.h : ratio(a.aspect);
  pickC = cands.find((c) => Math.abs(c.A - A) < 0.005) || { aspect: a.aspect, A, crop: L.fmt(cropOf(main.p, A), 3), refDist: Ar ? L.fmt(Math.abs(Math.log(A / Ar)), 3) : 0 };
  why.push(`aspect ${a.aspect} requested`);
} else if (C.aspect && C.aspect !== "auto") {
  pickC = { aspect: C.aspect, A: ratio(C.aspect), crop: L.fmt(cropOf(main.p, ratio(C.aspect)), 3) };
  why.push(`aspect ${C.aspect} from the config`);
} else {
  const ok = cands.filter((c) => c.crop <= C.maxCrop);
  pickC = (ok.length ? ok : cands)[0];
  why.push(`aspect ${pickC.aspect}: keeps ${Math.round((1 - pickC.crop) * 100)} % of the source picture` + (Ar ? `; the reference is ${refPic.w}x${refPic.h} (${(Ar).toFixed(3)}:1)` : ""));
}
const A = pickC.A;

// size: the main source's picture cropped to A, never upscaled, capped on the long side
let cw = Math.min(main.p.w, main.p.h * A), ch = cw / A;
if (a.width) { cw = +a.width; ch = cw / A; why.push(`width ${a.width} requested`); }
const long = Math.max(cw, ch);
if (long > C.maxLongSide) { const k = C.maxLongSide / long; cw *= k; ch *= k; why.push(`capped to ${C.maxLongSide} px on the long side`); }
if (Math.min(cw, ch) < C.minShortSide) { const k = C.minShortSide / Math.min(cw, ch); cw *= k; ch *= k; why.push(`raised to ${C.minShortSide} px on the short side (the source is smaller: this adds no detail)`); }
const W = even(cw), H = even(ch);

// frame rate: the main source's distinct frames per second
const q = main.s.quality || {};
const srcFps = main.s.info.video.fps || 30;
const eff = q.effectiveFps || srcFps;
const ntsc = [23.976, 29.97, 59.94];
const snap = (f) => ntsc.find((n) => Math.abs(f - n) < 0.02) || cfg.canvas.fpsChoices.reduce((b, c) => (Math.abs(c - f) < Math.abs(b - f) ? c : b));
let fps;
if (a.fps && a.fps !== "auto") { fps = a.fps === "source" ? snap(srcFps) : +a.fps; why.push(`fps ${fps} requested`); }
else if (typeof C.fps === "number") { fps = C.fps; why.push(`fps ${fps} from the config`); }
else { fps = snap(eff); why.push(`fps ${fps}: the source is ${srcFps} fps with ${Math.round((q.uniqueShare ?? 1) * 100)} % distinct frames`); }

const pv = { width: even(W * C.previewScale), height: even(H * C.previewScale) };
const gcd = (x, y) => (y ? gcd(y, x % y) : x);
const g = gcd(W, H);
const out = {
  aspect: pickC.aspect, ratio: L.fmt(A, 4), final: { width: W, height: H }, preview: pv, test: pv, fps,
  exact: `${W / g}:${H / g}`, crop: pickC.crop, why,
  source: { key: main.s.key, picture: main.p, fps: srcFps, effectiveFps: eff, bitrate: main.s.info.video.bitrate, quality: q },
  reference: refPic ? { ...refPic, aspect: L.fmt(Ar, 3) } : null, candidates: cands.map(({ A: _, ...c }) => c),
};
L.jwrite(path.join(job, "canvas.json"), out);
console.log(`canvas: ${W}x${H} (${pickC.aspect}) @ ${fps} fps — ${why.join("; ")}`);
console.log(`  source ${main.s.key}: ${main.p.w}x${main.p.h} ${srcFps} fps, ${q.bpp != null ? q.bpp + " bits/pixel" : "bitrate ?"}${q.compressed ? " — HEAVILY COMPRESSED (re-encoded upload?): detail is limited by the file, not the edit" : ""}`);
console.log(`  candidates: ${cands.slice(0, 5).map((c) => `${c.aspect} crop ${Math.round(c.crop * 100)}% ref ${c.refDist}`).join(" · ")}`);
console.log("→ " + path.join(job, "canvas.json"));
