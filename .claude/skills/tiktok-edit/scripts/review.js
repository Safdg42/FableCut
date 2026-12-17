#!/usr/bin/env node
// Look at the BUILT timeline (FableCut's own compositor, graded, exactly as export renders it):
// one frame per shot, measured, auto-balanced toward one consistent look, and tiled into a review sheet
// that Claude must open and inspect (framing, faces, edges, overlays) before exporting.
// Any canvas shape: the sheet's cells follow the job's aspect. Only the shots a balance pass regraded are
// grabbed again on the next pass (each grab renders through the headless compositor, the slow part).
//   node review.js [--job name] [--mode final|preview] [--no-balance] [--passes 2]
// → <job>/review/slot_NN.jpg, <job>/review_sheet.jpg, plan.json slots[].grade (balance), <job>/review.json
"use strict";
const fs = require("fs"), path = require("path");
const L = require("./lib");
const a = L.args(), cfg = L.config(a), job = L.jobDir(a);
const mode = a.mode === "preview" ? "preview" : "final";
const cv = L.canvas(job, "final", cfg);
const CELLW = 240, CELLH = Math.round((CELLW * cv.height) / cv.width / 2) * 2;
const t0 = Date.now();
const planFile = path.join(job, "plan.json");
const plan = L.jread(planFile);
const dir = path.join(job, "review");
fs.mkdirSync(dir, { recursive: true });
const B = cfg.grade.balance;

/** Y (0–255), warmth (V − U) and luma spread of a JPEG, via ffmpeg signalstats */
function measure(file) {
  const out = L.run("ffmpeg", ["-v", "error", "-i", file, "-vf", "signalstats,metadata=print:file=-", "-f", "null", "-"]).toString();
  const g = (k) => +((out.match(new RegExp(`signalstats\\.${k}=([\\d.]+)`)) || [])[1] || 0);
  return { y: g("YAVG"), lo: g("YLOW"), hi: g("YHIGH"), warmth: L.fmt(g("VAVG") - g("UAVG"), 2), sat: g("SATAVG") };
}

async function grab(prev = null, only = null) {
  const mids = plan.slots.map((s) => L.fmt(s.start + s.dur * 0.45, 3));       // before any fade-out
  const shots = prev ? prev.slice() : new Array(mids.length);
  let todo = only ? [...only] : mids.map((_, i) => i);
  // the headless compositor occasionally returns a black frame (a video not decoded yet): retry those
  for (let round = 0; round < 3 && todo.length; round++) {
    const res = await L.mcp(todo.map((i) => ["fablecut_frame", { time: mids[i], width: 320, where: "headless" }]), { continueOnError: true });
    const again = [];
    res.forEach((r, k) => {
      const i = todo[k], f = path.join(dir, `slot_${String(i).padStart(2, "0")}.jpg`);
      if (!r.images.length) { shots[i] = { slot: i, error: r.error || "no image" }; again.push(i); return; }
      fs.writeFileSync(f, r.images[0]);
      shots[i] = { slot: i, t: mids[i], file: f, ...measure(f) };
      if (shots[i].y < 4) again.push(i);
    });
    todo = again;
  }
  for (const i of todo) if (shots[i] && !shots[i].error) shots[i].warning = "frame stays black: check this shot in the editor";
  return shots;
}
/** the very first frame of the edit: it must show the subject's face (the hook) */
async function firstFrame() {
  const [r] = await L.mcp([["fablecut_frame", { time: 0.02, width: 320, where: "headless" }]]);
  if (!r.images.length) return null;
  const f = path.join(dir, "frame_1.jpg"); fs.writeFileSync(f, r.images[0]);
  return f;
}

(async () => {
  const passes = a["no-balance"] ? 1 : +(a.passes || 2);
  let shots, regraded = null;
  for (let p = 0; p < passes; p++) {
    shots = await grab(shots, regraded);
    const ok = shots.filter((s) => !s.error);
    const target = plan.targetLuma || L.median(ok.map((s) => s.y));
    const warmMed = L.median(ok.map((s) => s.warmth));
    if (p === passes - 1 || a["no-balance"]) { shots.forEach((s) => (s.target = target)); break; }
    const ops = [];
    regraded = [];
    for (const s of ok) {
      const slot = plan.slots[s.slot], g = { ...(slot.grade || {}) };
      let changed = false;
      if (Math.abs(s.y - target) > B.lumaTolerance && s.y > 4) {          // exposure: display luma → linear stops (γ 2.2), damped
        const de = 0.7 * 2.2 * Math.log2(target / s.y);
        g.exposure = L.fmt(Math.max(-B.maxExposure, Math.min(B.maxExposure, (g.exposure || 0) + de)), 2); changed = true;
      }
      if (Math.abs(s.warmth - warmMed) > B.castTolerance) {             // colour cast vs the rest of the edit
        g.temp = Math.round(Math.max(-B.maxTemp, Math.min(B.maxTemp, (g.temp || 0) - (s.warmth - warmMed) * 1.6))); changed = true;
      }
      if (s.y < target * 0.6) { g.shadows = Math.min(30, (g.shadows || 0) + 12); changed = true; }   // lift faces out of crushed shadows
      if (changed) { slot.grade = g; regraded.push(s.slot); ops.push({ op: "setGrade", id: `tt_v${String(s.slot).padStart(2, "0")}`, grade: g }); }
    }
    if (!ops.length) { shots.forEach((s) => (s.target = target)); break; }
    L.jwrite(planFile, plan);
    const [r] = await L.mcp([["fablecut_patch_project", { ops }]]);
    if (r.error) throw new Error(r.error);
    console.log(`balance pass ${p + 1}: ${ops.length} shots regraded toward luma ${target.toFixed(0)}, warmth ${warmMed}`);
  }
  // review sheet: 6 per row, labelled with slot, shot, role and the measured luma
  const py = path.join(L.CACHE, "venv", "bin", "python");
  const f1 = await firstFrame();
  const labels = ["FRAME 1 (needs a face)", ...shots.map((s) => `${s.slot} ${plan.slots[s.slot].shot} ${plan.slots[s.slot].role} Y${Math.round(s.y || 0)}`)];
  const sheet = path.join(job, "review_sheet.jpg");
  const code = `import cv2,sys,json,numpy as np
fs,lb,out,W,H=json.loads(sys.argv[1]),json.loads(sys.argv[2]),sys.argv[3],int(sys.argv[4]),int(sys.argv[5])
ims=[]
for f,l in zip(fs,lb):
  im=cv2.imread(f) if f else None
  im=np.zeros((H,W,3),np.uint8) if im is None else cv2.resize(im,(W,H))
  cv2.rectangle(im,(0,0),(W,22),(0,0,0),-1); cv2.putText(im,l,(4,16),cv2.FONT_HERSHEY_SIMPLEX,0.42,(0,255,255),1)
  ims.append(im)
while len(ims)%6: ims.append(np.zeros_like(ims[0]))
cv2.imwrite(out,np.vstack([np.hstack(ims[i:i+6]) for i in range(0,len(ims),6)]),[cv2.IMWRITE_JPEG_QUALITY,85])`;
  if (fs.existsSync(py)) L.run(py, ["-c", code, JSON.stringify([f1 || "", ...shots.map((s) => s.file || "")]), JSON.stringify(labels), sheet, String(CELLW), String(CELLH)]);
  const target = shots.find((s) => s.target) ? shots.find((s) => s.target).target : 0;
  for (const s of shots) if (!s.error && target && (s.y < target * 0.6 || s.y > target * 1.6)) s.warning = `luma ${s.y.toFixed(0)} vs ${target.toFixed(0)} even after balancing — replace this shot (plan.js --avoid ${plan.slots[s.slot].shot})`;
  L.jwrite(path.join(job, "review.json"), { mode, shots });
  L.timing(job, "review", (Date.now() - t0) / 1000);
  for (const s of shots) console.log(s.error ? `slot ${s.slot}: ERROR ${s.error}` : `slot ${String(s.slot).padStart(2)} ${plan.slots[s.slot].shot.padEnd(5)} Y ${s.y.toFixed(0).padStart(3)} (${s.lo}–${s.hi}) warmth ${s.warmth}${plan.slots[s.slot].grade ? " grade " + JSON.stringify(plan.slots[s.slot].grade) : ""}`);
  for (const s of shots) if (s.warning) console.log(`WARNING slot ${s.slot}: ${s.warning}`);
  console.log(`→ ${sheet}   (OPEN IT: check every shot's framing, face, edges, watermarks)`);
})().catch((e) => { console.error("review failed: " + e.message); process.exit(1); });
