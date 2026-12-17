#!/usr/bin/env node
// plan.json + prepared segments → a FableCut timeline, written with fablecut_patch_project in ONE patch.
// Every clip is checked before it is written and auto-corrected: no bars (scale ≥ cover), the frame never
// slides past the picture's edge, burned-in watermarks stay outside the frame, the source window stays
// inside the shot. Motion blur only in --mode final (preview renders without multi-sample blur).
//   node build.js [--job name] [--mode preview|final] [--project "TikTok — name"]
// needs plan.json, segments_<mode>.json (prepare.js), music file → the open FableCut project (a version is saved first)
"use strict";
const fs = require("fs"), path = require("path");
const L = require("./lib"), M = require("./moves");
const a = L.args(), cfg = L.config(a), job = L.jobDir(a);
const mode = a.mode === "final" ? "final" : "preview";
const [CW, CH] = cfg.canvas[mode], FPS = cfg.canvas.fps, F = CH / 1280;
const plan = L.jread(path.join(job, "plan.json"));
const segFile = path.join(job, `segments_${mode}.json`);
if (!fs.existsSync(segFile)) { console.error(`no ${path.basename(segFile)} — run prepare.js --mode ${mode} first`); process.exit(2); }
const segs = L.jread(segFile).segments;
const jobName = path.basename(job);
const projName = a.project || `TikTok — ${jobName}`;
const q = (t) => Math.round(t * FPS) / FPS;

// ---- music: FableCut serves /media/… only, so the track is copied next to the segments once
const mdir = path.join(L.DATA, "media", "tiktok", jobName);
const mext = path.extname(plan.music.file) || ".m4a";
const mdst = path.join(mdir, "music" + mext);
if (!fs.existsSync(mdst) || fs.statSync(mdst).size !== fs.statSync(plan.music.file).size) fs.copyFileSync(plan.music.file, mdst);

const media = [{ id: "tt_music", name: path.basename(plan.music.file), kind: "audio", src: `/media/tiktok/${jobName}/music${mext}` }];
const clips = [], report = [], fixes = [];
let wide = 0;
plan.slots.forEach((slot, i) => {
  const seg = segs.find((s) => s.slot === i && s.shot === slot.shot);
  if (!seg) { report.push(`slot ${i}: no segment for ${slot.shot} — run prepare.js`); return; }
  const r = M.resolve(slot.role, slot.dur, slot.overrides);
  const mid = `tt_${String(i).padStart(2, "0")}_${slot.shot}`;
  media.push({ id: mid, name: `${slot.shot} ${slot.role}`, kind: "video", src: seg.src, width: seg.w, height: seg.h });
  // cover geometry: the segment was resampled to cover the canvas; fit:"cover" scales it by s0 (≈1)
  const s0 = Math.max(CW / seg.w, CH / seg.h), Wc = seg.w * s0, Hc = seg.h * s0;
  let scale = r.scale.map((k) => ({ ...k, v: Math.max(1, k.v) }));          // never below cover → no bars
  const minS = Math.min(...scale.map((k) => k.v));
  const half = CW / (2 * Wc * minS), halfV = CH / (2 * Hc * minS);
  // horizontal centre in picture fractions, kept inside the picture and left of / right of burned-in overlays
  const safeU = (u) => {
    let lo = half, hi = 1 - half;
    for (const o of seg.overlays || []) {
      const vis = o.y1 > 0.5 - halfV && o.y0 < 0.5 + halfV;              // the overlay's rows are in frame
      if (!vis) continue;
      if (o.x0 > 0.5) hi = Math.min(hi, o.x0 - half - 0.005); else if (o.x1 < 0.5) lo = Math.max(lo, o.x1 + half + 0.005);
    }
    if (lo > hi) { fixes.push(`slot ${i} ${slot.shot}: a burned-in overlay cannot be framed out at this scale — check it`); return Math.min(Math.max(u, half), 1 - half); }
    return Math.min(Math.max(u, lo), hi);
  };
  let u0 = slot.u ?? 0.5, u1 = u0;
  if (r.follow && slot.pan) { u0 = slot.pan[0]; u1 = slot.pan[1]; if (Math.abs(u1 - u0) > 0.2) { u1 = u0 + Math.sign(u1 - u0) * 0.2; fixes.push(`slot ${i}: pan limited to 0.2 of the picture`); } }
  const dxU = (r.dx * F) / Wc;                                              // the role's drift, in picture fractions
  const su0 = safeU(u0), su1 = safeU(u1 + (r.follow && slot.pan ? 0 : -dxU));
  if (Math.abs(su0 - u0) > 0.01) fixes.push(`slot ${i} ${slot.shot}: framing moved ${u0.toFixed(2)}→${su0.toFixed(2)} (edge / overlay)`);
  const xOf = (u) => Math.round((0.5 - u) * Wc);                           // scale is applied around the centre
  const x0 = xOf(su0), x1 = xOf(su1);
  const kf = { scale };
  const props = { fit: "cover", volume: 0, x: x0 };
  if (x1 !== x0) kf.x = M.K(slot.dur, [[0, x0], ["end", x1, "ease-in-out"]]);
  const sp = r.speed;
  if (sp.length > 1) kf.speed = sp; else if (sp[0].v !== 1) props.speed = sp[0].v;
  if (r.rot) kf.rotation = r.rot;
  if (mode === "final" && r.mb) Object.assign(props, { motionBlur: r.mb === "default" ? cfg.motionBlur.shutter : r.mb, motionBlurSamples: cfg.motionBlur.samplesFinal });
  if (slot.grade) props.grade = slot.grade;
  const used = M.used(sp, slot.dur);
  let inn = L.fmt(slot.in - seg.start, 3);
  if (inn < 0) { fixes.push(`slot ${i}: in-point clamped to the segment start`); inn = 0; }
  if (inn + used > seg.end - seg.start + 1e-3) { const n = L.fmt(Math.max(0, seg.end - seg.start - used - 0.01), 3); fixes.push(`slot ${i}: in-point ${inn}→${n} so the source window fits the shot`); inn = n; }
  const clip = { id: `tt_v${String(i).padStart(2, "0")}`, mediaId: mid, kind: "video", track: "V1", start: q(slot.start), in: inn, duration: slot.dur,
    name: `${slot.shot} ${slot.role}`, props, keyframes: kf };
  if (r.tin && i > 0) clip.transitionIn = r.tin;                            // never fade in frame 1: a face from the first frame
  if (r.tout) clip.transitionOut = r.tout;
  clips.push(clip);
  if (!["CU", "ECU"].includes(slot.size)) wide++;
  report.push(`${clip.id} ${slot.shot.padEnd(5)} ${(slot.size || "").padEnd(4)} ${slot.role.padEnd(11)} ${clip.start.toFixed(3)}+${slot.dur.toFixed(3)} in ${inn}+${used.toFixed(2)} scale ${minS}–${Math.max(...scale.map((k) => k.v))} u ${su0.toFixed(2)}${su1 !== su0 ? "→" + su1.toFixed(2) : ""} edge ±${Math.round((Wc * minS - CW) / 2)}px`);
});
const T = q(plan.music.duration);
const look = { ...plan.look };
clips.push({ id: "tt_look", kind: "adjust", mediaId: null, track: "V2", start: 0, duration: T, name: "Look", props: { vignette: plan.vignette, grain: plan.grain, grade: look } });
if (plan.music.dropAt != null) {
  const d = q(plan.music.dropAt);
  clips.push({ id: "tt_drop", kind: "adjust", mediaId: null, track: "V3", start: d, duration: 0.4, name: "Drop hit", props: { shake: 0 },
    keyframes: { brightness: [{ t: 0, v: 340 }, { t: 0.067, v: 300 }, { t: 0.25, v: 100, ease: "ease-out" }],
      shake: [{ t: 0, v: L.fmt(18 * F, 1) }, { t: 0.4, v: 0, ease: "ease-out" }], rgbSplit: [{ t: 0, v: L.fmt(5 * F, 1) }, { t: 0.2, v: 0, ease: "ease-out" }] } });
}
clips.push({ id: "tt_music", mediaId: "tt_music", kind: "audio", track: "A1", start: 0, in: L.fmt(plan.music.in, 3), duration: T, name: "Music",
  transitionOut: { type: "fade", duration: 0.45, curve: "exp" } });

(async () => {
  // a dedicated project per job: opened (or created) so the user's other projects are never touched
  await L.mcp([["fablecut_status", {}]]);
  const list = await L.http("/api/projects");
  const ex = (list.projects || []).find((p) => p.name === projName);
  const [op] = await L.mcp([["fablecut_projects", ex ? { action: "open", id: ex.id } : { action: "new", name: projName, template: "vertical-1080", fps: FPS }]]);
  if (op.error) throw new Error(op.error);
  if (ex) await L.mcp([["fablecut_versions", { action: "save", name: `before tiktok-edit build (${mode})` }]]);
  const doc = L.jread(L.projectFile());
  const ops = [
    ...(doc.clips || []).map((c) => ({ op: "removeClip", id: c.id, force: true })),
    ...(doc.media || []).filter((m) => m.id.startsWith("tt_")).map((m) => ({ op: "removeMedia", id: m.id })),
    { op: "setProject", set: { name: projName, width: CW, height: CH, fps: FPS, background: "#000000", markers: plan.music.dropAt != null ? [{ t: q(plan.music.dropAt), label: "drop", color: "red" }] : [] } },
    ...media.map((m) => ({ op: "addMedia", media: m })),
    ...clips.map((c) => ({ op: "addClip", clip: c })),
  ];
  const [res] = await L.mcp([["fablecut_patch_project", { ops }]]);
  if (res.error) throw new Error(res.error);
  L.jwrite(path.join(job, `build_${mode}.json`), { mode, project: projName, clips: clips.length, fixes, report });
  console.log(report.join("\n"));
  console.log(`medium-or-wider: ${wide}/${plan.slots.length}`);
  for (const f of fixes) console.log("AUTO-FIX: " + f);
  console.log(`built "${projName}" (${mode} ${CW}x${CH}@${FPS}, ${T.toFixed(2)}s): ${(res.text.match(/Patched \(revision \d+\)/) || [""])[0]}, ${(res.text.match(/Now [^.]*/) || [""])[0]}`);
})().catch((e) => { console.error("build failed: " + e.message); process.exit(1); });
