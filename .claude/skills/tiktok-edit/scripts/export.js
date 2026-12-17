#!/usr/bin/env node
// Render the built timeline with FableCut's own Fast export (headless Chrome, CPU only) and copy the file into
// the repo's exports/ folder (gitignored) so it can be sent to the user.
//   node export.js [--job name] [--mode final|preview|test] [--range a-b] [--name file-name] [--timeout s]
// Size and frame rate come from canvas.json (the job's own aspect and the source's native fps), the codec
// settings from config export.<mode>:
//   final   — the default: H.264 CRF 16, slow preset, AAC 320k, −14 LUFS / −1 dBTP, at the canvas size
//   preview — only when the user asks for one: half size, CRF 22
//   test    — a short stretch (--range a-b, timeline seconds) at full size, to check a complex transition
//             before the full render; the project's IN / OUT are set for it and put back afterwards
// Records the wall time and the real output properties (ffprobe) in <job>/export_<mode>.json and timings.json.
"use strict";
const fs = require("fs"), path = require("path");
const L = require("./lib");
const a = L.args(), cfg = L.config(a), job = L.jobDir(a);
const mode = ["final", "preview", "test"].includes(a.mode) ? a.mode : a.range ? "test" : "final";
const jobName = path.basename(job);
const cv = L.canvas(job, mode === "preview" ? "preview" : "final", cfg);
const range = a.range ? String(a.range).split("-").map(Number) : null;
if (range && !(range.length === 2 && range[1] > range[0])) { console.error("--range a-b in timeline seconds, e.g. --range 8.2-10.6"); process.exit(2); }
const name = a.name || `tiktok-${jobName}-${mode}${range ? `-${range[0]}-${range[1]}` : ""}`;
const spec = { ...cfg.export[mode], width: cv.width, height: cv.height, fps: cv.fps };

(async () => {
  const doc = L.jread(L.projectFile());
  const buildFile = path.join(job, `build_${mode === "preview" ? "preview" : "final"}.json`);
  const built = L.jread(buildFile, null);
  if (built && built.project && doc.name !== built.project) console.warn(`WARNING: the open project is "${doc.name}", the job was built into "${built.project}" — run build.js first`);
  // the timeline is built on the final canvas; a preview is the same timeline exported smaller
  const want = L.canvas(job, "final", cfg);
  if (doc.width !== want.width || doc.height !== want.height || doc.fps !== want.fps)
    console.warn(`WARNING: the open project is ${doc.width}x${doc.height}@${doc.fps}; the job's canvas is ${want.width}x${want.height}@${want.fps} — run build.js --mode ${mode === "preview" ? "preview" : "final"}`);
  const t0 = Date.now();
  const saved = { inPoint: doc.inPoint ?? null, outPoint: doc.outPoint ?? null };
  if (range) {
    const [p] = await L.mcp([["fablecut_patch_project", { ops: [{ op: "setProject", set: { inPoint: range[0], outPoint: range[1] } }] }]]);
    if (p.error) throw new Error(p.error);
  }
  let r, j;
  try {
    [r] = await L.mcp([["fablecut_export", { delivery: spec, name, where: "headless", wait: false, range: range ? "in-out" : "entire" }]]);
    if (r.error) throw new Error(r.error);
    const id = (r.text.match(/x_[A-Za-z0-9_-]+/) || [])[0];
    if (!id) throw new Error("no export job id in: " + r.text.slice(0, 300));
    const dur = range ? range[1] - range[0] : (doc.clips || []).reduce((m, c) => Math.max(m, c.start + c.duration), 0);
    const limit = +(a.timeout || Math.max(600, dur * 90)) * 1000;
    let last = -1;
    for (;;) {
      await L.sleep(range ? 2000 : 5000);
      j = await L.http(`/api/export/job?id=${id}`);
      const pc = Math.round((j.progress || 0) * 100);
      if (pc >= last + 10) { console.log(`  ${j.status} ${pc}%  ${((Date.now() - t0) / 1000).toFixed(0)}s`); last = pc; }
      if (["done", "failed", "cancelled"].includes(j.status)) break;
      if (Date.now() - t0 > limit) { await fetch(`http://localhost:${process.env.FABLECUT_PORT || process.env.PORT || 7777}/api/export/job/cancel?id=${id}`, { method: "POST" }); throw new Error("export timed out and was cancelled"); }
    }
  } finally {
    if (range) await L.mcp([["fablecut_patch_project", { ops: [{ op: "setProject", set: saved }] }]]);
  }
  if (j.status !== "done") throw new Error(`export ${j.status}: ${j.error || ""}`);
  const srcFile = path.join(L.DATA, decodeURIComponent(j.src).replace(/^\//, ""));
  const outDir = path.join(L.REPO, "exports");
  fs.mkdirSync(outDir, { recursive: true });
  const dst = path.join(outDir, path.basename(srcFile));
  if (path.resolve(srcFile) !== path.resolve(dst)) fs.copyFileSync(srcFile, dst);
  const secs = (Date.now() - t0) / 1000;
  const info = L.probe(dst);
  const out = { width: info.video.width, height: info.video.height, fps: info.video.fps, codec: info.video.codec, duration: L.fmt(info.duration, 3),
    sizeMB: L.fmt(info.size / 1e6, 2), videoKbps: info.video.bitrate ? Math.round(info.video.bitrate / 1000) : null, totalKbps: Math.round((info.size * 8) / info.duration / 1000),
    audio: info.audio ? `${info.audio.codec} ${info.audio.sampleRate} Hz ${info.audio.channels || ""}ch` : null };
  L.timing(job, `export_${mode}`, secs);
  L.jwrite(path.join(job, `export_${mode}.json`), { mode, file: dst, seconds: L.fmt(secs, 1), range, output: out, report: r.text });
  console.log(`exported ${out.width}x${out.height}@${out.fps} ${out.codec} ${out.duration}s ${out.sizeMB} MB (${out.totalKbps} kb/s) in ${secs.toFixed(0)}s → ${dst}`);
})().catch((e) => { console.error("export failed: " + e.message); process.exit(1); });
