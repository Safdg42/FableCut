#!/usr/bin/env node
// Render the built timeline with FableCut's own Fast export (headless Chrome, CPU only) and copy the file
// into the repo's exports/ folder (gitignored) so it can be sent to the user.
//   node export.js [--job name] [--mode preview|final] [--name file-name] [--timeout 1200]
// preview: 720x1280@30 H.264 CRF 20, AAC 192k · final: 1080x1920@30 H.264 CRF 17 (slow preset), AAC 320k
// both normalized to −14 LUFS / −1 dBTP. Prints the path of the MP4.
"use strict";
const fs = require("fs"), path = require("path");
const L = require("./lib");
const a = L.args(), cfg = L.config(a), job = L.jobDir(a);
const mode = a.mode === "final" ? "final" : "preview";
const jobName = path.basename(job);
const name = a.name || `tiktok-${jobName}-${mode}`;
const spec = cfg.export[mode];

(async () => {
  const doc = L.jread(L.projectFile());
  const [W, H] = cfg.canvas[mode];
  if (doc.width !== W || doc.height !== H) console.warn(`WARNING: the open project is ${doc.width}x${doc.height}; ${mode} expects ${W}x${H} — run build.js --mode ${mode} first`);
  const t0 = Date.now();
  const [r] = await L.mcp([["fablecut_export", { delivery: spec, name, where: "headless", wait: false, range: "entire" }]]);
  if (r.error) throw new Error(r.error);
  const id = (r.text.match(/x_[A-Za-z0-9_-]+/) || [])[0];
  if (!id) throw new Error("no export job id in: " + r.text.slice(0, 300));
  const limit = +(a.timeout || (mode === "final" ? 1500 : 600)) * 1000;
  let j, last = -1;
  for (;;) {
    await L.sleep(5000);
    j = await L.http(`/api/export/job?id=${id}`);
    const pc = Math.round((j.progress || 0) * 100);
    if (pc >= last + 10) { console.log(`  ${j.status} ${pc}%  ${((Date.now() - t0) / 1000).toFixed(0)}s`); last = pc; }
    if (["done", "failed", "cancelled"].includes(j.status)) break;
    if (Date.now() - t0 > limit) { await fetch(`http://localhost:${process.env.PORT || 7777}/api/export/job/cancel?id=${id}`, { method: "POST" }); throw new Error("export timed out and was cancelled"); }
  }
  if (j.status !== "done") throw new Error(`export ${j.status}: ${j.error || ""}`);
  const srcFile = path.join(L.DATA, decodeURIComponent(j.src).replace(/^\//, ""));
  const outDir = path.join(L.REPO, "exports");
  fs.mkdirSync(outDir, { recursive: true });
  const dst = path.join(outDir, path.basename(srcFile));
  if (path.resolve(srcFile) !== path.resolve(dst)) fs.copyFileSync(srcFile, dst);
  L.jwrite(path.join(job, `export_${mode}.json`), { mode, file: dst, seconds: (Date.now() - t0) / 1000, report: r.text });
  console.log(`exported in ${((Date.now() - t0) / 1000).toFixed(0)}s → ${dst}`);
})().catch((e) => { console.error("export failed: " + e.message); process.exit(1); });
