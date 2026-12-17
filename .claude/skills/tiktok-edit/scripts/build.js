#!/usr/bin/env node
// plan.json + prepared footage → a FableCut timeline on the job's own canvas (canvas.json: any aspect, native
// fps), written with fablecut_patch_project in ONE patch. Every clip is checked and auto-corrected before it
// is written:
//  * no bars: fit "cover", scale never below cover;
//  * framing: the horizontal (and, when the picture is taller than the canvas, vertical) centre follows the
//    subject, kept inside the picture and clear of burned-in watermarks;
//  * no black edges or exposed corners: geometry.js samples every frame (and motion-blur sub-frame) with the
//    clip's own rotation / drift and every adjustment layer's shake above it, and raises the scale just enough;
//  * only transitions that never move the picture (cfg.effects.safeTransitions); the rest is keyframed motion;
//  * the source window stays inside the shot.
// Layers: V1 shots · V2 the look (grade, vignette, grain) · V3 light leaks · V4 phrase accents · V5 the drop hit
// · (V6 lyrics, only with --lyrics). Motion blur only in final mode.
//   node build.js [--job name] [--mode final|preview|test] [--project "TikTok — name"] [--lyrics file.srt|.vtt|.lrc]
// needs plan.json, segments_<mode>.json (prepare.js), canvas.json → the job's FableCut project (a version is saved first)
"use strict";
const fs = require("fs"), path = require("path");
const L = require("./lib"), M = require("./moves"), G = require("./geometry");
const a = L.args(), cfg = L.config(a), job = L.jobDir(a);
const mode = ["final", "preview", "test"].includes(a.mode) ? a.mode : "final";
const cv = L.canvas(job, mode, cfg), CW = cv.width, CH = cv.height, FPS = cv.fps;
const F = Math.sqrt(CW * CH) / 1280;          // pixel amounts (drift, shake) were tuned on a 1280 x 1280 canvas
const plan = L.jread(path.join(job, "plan.json"));
const segFile = path.join(job, `segments_${mode}.json`);
if (!fs.existsSync(segFile)) { console.error(`no ${path.basename(segFile)} — run prepare.js --mode ${mode} first`); process.exit(2); }
const segs = L.jread(segFile).segments;
const jobName = path.basename(job);
const projName = a.project || `TikTok — ${jobName}`;
const q = (t) => Math.round(t * FPS) / FPS;
const t0 = Date.now();
const SAFE = new Set(cfg.effects.safeTransitions || ["flash", "dip-black", "dip-white", "blur", "fade"]);

// ---- music: FableCut serves /media/… only, so the track is copied next to the footage once
const mdir = path.join(L.DATA, "media", "tiktok", jobName);
fs.mkdirSync(mdir, { recursive: true });
const mext = path.extname(plan.music.file) || ".m4a";
const mdst = path.join(mdir, "music" + mext);
if (!fs.existsSync(mdst) || fs.statSync(mdst).size !== fs.statSync(plan.music.file).size) fs.copyFileSync(plan.music.file, mdst);

const media = [{ id: "tt_music", name: path.basename(plan.music.file), kind: "audio", src: `/media/tiktok/${jobName}/music${mext}` }];
const mediaIds = new Map();                     // footage src → media id (a direct source is one entry for every clip)
const clips = [], report = [], fixes = [], sizes = new Map();
let wide = 0;
const T = q(plan.music.duration);
const last = plan.slots.length - 1;

plan.slots.forEach((slot, i) => {
  const seg = segs.find((s) => s.slot === i && s.shot === slot.shot);
  if (!seg) { report.push(`slot ${i}: no footage for ${slot.shot} — run prepare.js`); return; }
  const r = M.resolve(slot.role, slot.dur, { ...(slot.overrides || {}), dir: slot.dir });
  let mid = mediaIds.get(seg.src);
  if (!mid) {
    mid = seg.enhance && seg.enhance.direct ? `tt_src_${slot.shot.replace(/\d+$/, "") || "A"}_${mediaIds.size}` : `tt_${String(i).padStart(2, "0")}_${slot.shot}`;
    mediaIds.set(seg.src, mid);
    media.push({ id: mid, name: seg.enhance && seg.enhance.direct ? path.basename(seg.file) : `${slot.shot} ${slot.role}`, kind: "video", src: seg.src, width: seg.w, height: seg.h });
    sizes.set(mid, { width: seg.w, height: seg.h });
  }
  // cover geometry: fit:"cover" scales the picture by s0 so it covers the canvas
  const s0 = Math.max(CW / seg.w, CH / seg.h), Wc = seg.w * s0, Hc = seg.h * s0;
  const scale = r.scale.map((k) => ({ ...k, v: Math.max(1, k.v) }));      // never below cover → no bars
  const minS = Math.min(...scale.map((k) => k.v));
  const half = CW / (2 * Wc * minS), halfV = CH / (2 * Hc * minS);
  // the subject centre in picture fractions (the segment may be a band crop of the source: u, v are of the band)
  const safeU = (u) => {
    let lo = half, hi = 1 - half;
    for (const o of seg.overlays || []) {
      const vis = o.y1 > 0.5 - halfV && o.y0 < 0.5 + halfV;
      if (!vis) continue;
      if (o.x0 > 0.5) hi = Math.min(hi, o.x0 - half - 0.005); else if (o.x1 < 0.5) lo = Math.max(lo, o.x1 + half + 0.005);
    }
    if (lo > hi) { fixes.push(`slot ${i} ${slot.shot}: a burned-in overlay cannot be framed out at this scale — check it`); return Math.min(Math.max(u, half), 1 - half); }
    return Math.min(Math.max(u, lo), hi);
  };
  const dir = slot.dir === -1 ? -1 : 1;
  let u0 = slot.u ?? 0.5, u1 = u0;
  if (r.follow && slot.pan) { u0 = slot.pan[0]; u1 = slot.pan[1]; if (Math.abs(u1 - u0) > 0.2) { u1 = u0 + Math.sign(u1 - u0) * 0.2; fixes.push(`slot ${i}: pan limited to 0.2 of the picture`); } }
  const dxU = (r.dx * F) / Wc;
  const su0 = safeU(u0), su1 = safeU(u1 + (r.follow && slot.pan ? 0 : -dxU));
  if (Math.abs(su0 - u0) > 0.01 && half < 0.495) fixes.push(`slot ${i} ${slot.shot}: framing moved ${u0.toFixed(2)}→${su0.toFixed(2)} (edge / overlay)`);
  const xOf = (u) => Math.round((0.5 - u) * Wc);
  const x0 = xOf(su0), x1 = xOf(su1);
  const kf = { scale };
  const props = { fit: "cover", volume: 0, x: x0 };
  if (x1 !== x0) kf.x = M.K(slot.dur, [[0, x0], ["end", x1, "ease-in-out"]]);
  // vertical: only when the picture is taller than the canvas shows (a 16:9 canvas from a square source …)
  if (slot.v != null && Hc * minS > CH + 2) {
    const v = Math.min(Math.max(slot.v, halfV), 1 - halfV), y = Math.round((0.5 - v) * Hc);
    if (Math.abs(y) > 1) props.y = y;
  }
  const sp = r.speed;
  if (sp.length > 1) kf.speed = sp; else if (sp[0].v !== 1) props.speed = sp[0].v;
  // a turn costs zoom in proportion to the canvas's long side: on a wide or tall canvas it is gentler
  const rotK = Math.max(0.55, Math.min(CW, CH) / Math.max(CW, CH));
  if (r.rot) kf.rotation = r.rot.map((k) => ({ ...k, v: L.fmt(k.v * dir * rotK, 2) }));
  const samples = mode === "final" ? cfg.motionBlur.samplesFinal : cfg.motionBlur.samplesPreview;
  if (r.mb && samples > 0) Object.assign(props, { motionBlur: r.mb === "default" ? cfg.motionBlur.shutter : r.mb, motionBlurSamples: samples });
  if (slot.grade) props.grade = slot.grade;
  const used = M.used(sp, slot.dur);
  let inn = L.fmt(slot.in - seg.start, 3);
  if (inn < 0) { fixes.push(`slot ${i}: in-point clamped to the footage start`); inn = 0; }
  if (inn + used > seg.end - seg.start + 1e-3) { const n = L.fmt(Math.max(0, seg.end - seg.start - used - 0.01), 3); fixes.push(`slot ${i}: in-point ${inn}→${n} so the source window fits`); inn = n; }
  // start AND end on frame boundaries, end = the next shot's start exactly: an unquantized length leaves a
  // gap of microseconds that a frame instant can fall into (a black frame in the render)
  const cs = q(slot.start), ce = i === last ? Math.max(q(slot.start + slot.dur), T) : q(slot.start + slot.dur);
  const clip = { id: `tt_v${String(i).padStart(2, "0")}`, mediaId: mid, kind: "video", track: "V1", start: cs, in: inn, duration: ce - cs,
    name: `${slot.shot} ${slot.role}`, props, keyframes: kf };
  // transitions: only picture-safe ones; a fade only at the very ends (mid-edit it would be a dip to black)
  const okTr = (tr, end) => tr && SAFE.has(tr.type) && (tr.type !== "fade" || end);
  if (r.tin && i > 0) { if (okTr(r.tin, false)) clip.transitionIn = r.tin; else fixes.push(`slot ${i}: transition "${r.tin.type}" removed (it would show the background)`); }
  if (r.tout) { if (okTr(r.tout, i === last)) clip.transitionOut = r.tout; else fixes.push(`slot ${i}: transition "${r.tout.type}" removed (it would show the background)`); }
  clip._slot = slot;
  clips.push(clip);
  if (!["CU", "ECU"].includes(slot.size)) wide++;
});

// ---- layers above the shots
const adjusts = [];
clips.push({ id: "tt_look", kind: "adjust", mediaId: null, track: "V2", start: 0, duration: T, name: "Look", props: { vignette: plan.vignette, grain: plan.grain, grade: { ...plan.look } } });
// light leaks (screen blend, faded in and out) on the slots the planner marked
const LK = cfg.effects.lightLeaks;
if (LK && LK.on) {
  let n = 0;
  for (const c of clips.filter((c) => c._slot && c._slot.leak)) {
    const file = LK.files[n % LK.files.length], id = `tt_leak_${n % LK.files.length}`;
    if (!media.some((m) => m.id === id)) media.push({ id, name: path.basename(file), kind: "svg", src: file });
    const st = q(Math.max(0, c.start - 0.1)), du = L.fmt(Math.min(1.0, c.duration + 0.1, T - st), 3);
    clips.push({ id: `tt_lk${String(n).padStart(2, "0")}`, kind: "svg", mediaId: id, track: "V3", start: st, in: 0, duration: du, name: "Light leak",
      props: { blend: "screen", fit: "stretch", opacity: LK.opacity }, transitionIn: { type: "fade", duration: Math.min(0.25, du / 3) }, transitionOut: { type: "fade", duration: Math.min(0.35, du / 3) } });
    n++;
  }
}
// phrase accents: a short shake + RGB split on the beat
const AC = cfg.effects.accents;
if (AC && AC.on) {
  let n = 0;
  for (const c of clips.filter((c) => c._slot && c._slot.accent)) {
    const j = { id: `tt_ac${String(n++).padStart(2, "0")}`, kind: "adjust", mediaId: null, track: "V4", start: c.start, duration: AC.duration, name: "Accent",
      keyframes: { shake: [{ t: 0, v: L.fmt(AC.shake * F, 1) }, { t: AC.duration, v: 0, ease: "ease-out" }], rgbSplit: [{ t: 0, v: L.fmt(AC.rgbSplit * F, 1) }, { t: L.fmt(AC.duration * 0.72, 3), v: 0, ease: "ease-out" }] } };
    clips.push(j); adjusts.push(j);
  }
}
if (plan.music.dropAt != null) {
  const d = q(plan.music.dropAt), D = cfg.effects.drop;
  const j = { id: "tt_drop", kind: "adjust", mediaId: null, track: "V5", start: d, duration: 0.4, name: "Drop hit", props: { shake: 0 },
    keyframes: { brightness: [{ t: 0, v: D.brightness }, { t: 0.067, v: Math.round(D.brightness * 0.88) }, { t: 0.25, v: 100, ease: "ease-out" }],
      shake: [{ t: 0, v: L.fmt(D.shake * F, 1) }, { t: 0.4, v: 0, ease: "ease-out" }], rgbSplit: [{ t: 0, v: L.fmt(D.rgbSplit * F, 1) }, { t: 0.2, v: 0, ease: "ease-out" }] } };
  clips.push(j); adjusts.push(j);
}

// ---- safe transform bounds: every shot, every frame, with the shakes above it
for (const c of clips.filter((c) => c.track === "V1")) {
  const chk = G.checkClip(c, sizes.get(c.mediaId), { W: CW, H: CH, fps: FPS, adjusts });
  for (const s of chk.issues.filter((s) => !s.startsWith("edges"))) fixes.push(`${c.id}: ${s}`);
  if (chk.factor > 1) { G.applyFactor(c, chk.factor); fixes.push(`${c.id}: scale ×${chk.factor.toFixed(3)} so no edge shows (worst at ${chk.worst.t}s)`); }
  const slot = c._slot, sc = (c.keyframes.scale || [{ v: c.props.scale || 1 }]).map((k) => k.v);
  report.push(`${c.id} ${slot.shot.padEnd(5)} ${(slot.size || "").padEnd(4)} ${slot.role.padEnd(11)} ${c.start.toFixed(3)}+${slot.dur.toFixed(3)} in ${c.in} scale ${Math.min(...sc).toFixed(3)}–${Math.max(...sc).toFixed(3)}${c.transitionIn ? " in:" + c.transitionIn.type : ""}${c.transitionOut ? " out:" + c.transitionOut.type : ""}${slot.leak ? " +leak" : ""}${slot.accent ? " +accent" : ""}`);
}
for (const c of clips) delete c._slot;

clips.push({ id: "tt_music", mediaId: "tt_music", kind: "audio", track: "A1", start: 0, in: L.fmt(plan.music.in, 3), duration: T, name: "Music",
  transitionOut: { type: "fade", duration: 0.45, curve: "exp" } });

// ---- optional lyrics: user-supplied .srt / .vtt / .lrc in SONG seconds → shifted to the edit, imported as captions
function lyricsSrt(file) {
  const txt = fs.readFileSync(file, "utf8").replace(/\r/g, "");
  const ts = (s) => { const m = s.trim().replace(",", ".").split(":").map(Number); return m.length === 3 ? m[0] * 3600 + m[1] * 60 + m[2] : m[0] * 60 + m[1]; };
  let cues = [];
  if (/^\s*\[\d+:\d+/m.test(txt) && !/-->/.test(txt)) {               // LRC: [mm:ss.xx] line
    const lines = [...txt.matchAll(/^\[(\d+:\d+(?:\.\d+)?)\](.*)$/gm)].map((m) => ({ s: ts(m[1]), text: m[2].trim() }));
    lines.forEach((l, k) => { if (l.text) cues.push({ s: l.s, e: k + 1 < lines.length ? lines[k + 1].s : l.s + 3, text: l.text }); });
  } else {
    for (const b of txt.split(/\n\s*\n/)) {
      const m = b.match(/([\d:.,]+)\s*-->\s*([\d:.,]+)[^\n]*\n([\s\S]*)/);
      if (m) cues.push({ s: ts(m[1]), e: ts(m[2]), text: m[3].trim() });
    }
  }
  const off = plan.music.in || 0;
  cues = cues.map((c) => ({ s: c.s - off, e: c.e - off, text: c.text })).filter((c) => c.e > 0.05 && c.s < T - 0.05 && c.text)
    .map((c) => ({ ...c, s: Math.max(0, c.s), e: Math.min(T, c.e) }));
  const f = (t) => { const ms = Math.round(t * 1000), h = Math.floor(ms / 3600000), mi = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60; return `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`; };
  const out = path.join(job, "lyrics.srt");
  fs.writeFileSync(out, cues.map((c, k) => `${k + 1}\n${f(c.s)} --> ${f(c.e)}\n${c.text}\n`).join("\n"));
  return { file: out, n: cues.length };
}
const lyricsFile = a.lyrics || (cfg.text && cfg.text.lyrics && typeof cfg.text.lyrics === "string" ? cfg.text.lyrics : null);

(async () => {
  // a dedicated project per job: opened (or created on the job's canvas) so the user's other projects are never touched
  await L.mcp([["fablecut_status", {}]]);
  const list = await L.http("/api/projects");
  const ex = (list.projects || []).find((p) => p.name === projName);
  const [op] = await L.mcp([["fablecut_projects", ex ? { action: "open", id: ex.id } : { action: "new", name: projName, width: CW, height: CH, fps: FPS }]]);
  if (op.error) throw new Error(op.error);
  if (ex) await L.mcp([["fablecut_versions", { action: "save", name: `before tiktok-edit build (${mode})` }]]);
  const doc = L.jread(L.projectFile());
  const ops = [
    ...(doc.clips || []).map((c) => ({ op: "removeClip", id: c.id, force: true })),
    ...(doc.media || []).filter((m) => m.id.startsWith("tt_")).map((m) => ({ op: "removeMedia", id: m.id })),
    { op: "setProject", set: { name: projName, width: CW, height: CH, fps: FPS, background: "#000000", exportFrame: null, inPoint: null, outPoint: null,
      markers: plan.music.dropAt != null ? [{ t: q(plan.music.dropAt), label: "drop", color: "red" }] : [] } },
    ...media.map((m) => ({ op: "addMedia", media: m })),
    ...clips.map((c) => ({ op: "addClip", clip: c })),
  ];
  const [res] = await L.mcp([["fablecut_patch_project", { ops }]]);
  if (res.error) throw new Error(res.error);
  let lyr = null;
  if (lyricsFile) {
    const l = lyricsSrt(lyricsFile);
    const [cr] = await L.mcp([["fablecut_captions", { import: l.file, style: (cfg.text && cfg.text.style) || "minimal", track: "V6" }]]);
    lyr = cr.error ? `lyrics failed: ${cr.error}` : `${l.n} lyric lines placed on V6`;
  }
  const secs = (Date.now() - t0) / 1000;
  L.timing(job, `build_${mode}`, secs);
  L.jwrite(path.join(job, `build_${mode}.json`), { mode, project: projName, canvas: { width: CW, height: CH, fps: FPS }, clips: clips.length, fixes, report, lyrics: lyr });
  console.log(report.join("\n"));
  console.log(`medium-or-wider: ${wide}/${plan.slots.length}; direct footage: ${segs.filter((s) => s.enhance && s.enhance.direct).length}/${segs.length} clips`);
  for (const f of fixes) console.log("AUTO-FIX: " + f);
  if (lyr) console.log(lyr);
  console.log(`built "${projName}" (${mode} ${CW}x${CH}@${FPS}, ${T.toFixed(2)}s, ${secs.toFixed(1)}s): ${(res.text.match(/Patched \(revision \d+\)/) || [""])[0]}, ${(res.text.match(/Now [^.]*/) || [""])[0]}`);
})().catch((e) => { console.error("build failed: " + e.message); process.exit(1); });
