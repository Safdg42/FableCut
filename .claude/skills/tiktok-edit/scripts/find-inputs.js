#!/usr/bin/env node
// Find and classify the inputs of a new edit: music, reference edit, source footage.
// Looks at the paths given, else at the newest upload batch (files uploaded from the Claude app land in
// ~/.claude/uploads/<session>/; a batch = files within 15 min of the newest), else at <DATA>/media/inbox/.
// Duplicates (same size + same first MB) are dropped. Classification:
//   music     — audio only (or a still cover image + audio)
//   reference — a short (≤ 90 s) edited video with sound and a fast cut rate; vertical preferred
//   source    — every other video (long footage, other fan edits, compilations)
// When two videos could each be the reference, or there is no / more than one music file, it says
// AMBIGUOUS and lists the candidates: Claude then asks the user (AskUserQuestion) instead of guessing.
//   node find-inputs.js [paths...] [--job name] [--music f] [--reference f] [--sources f,f]
// → <job>/inputs.json {music, reference, sources, ambiguous, candidates}
"use strict";
const fs = require("fs"), path = require("path"), crypto = require("crypto"), os = require("os");
const L = require("./lib");
const a = L.args(), job = L.jobDir(a);
const VID = /\.(mp4|mov|m4v|mkv|webm|avi)$/i, AUD = /\.(m4a|mp3|wav|aac|flac|ogg|opus)$/i;

function listUploads() {
  const roots = [path.join(os.homedir(), ".claude", "uploads")];
  const files = [];
  for (const r of roots) {
    if (!fs.existsSync(r)) continue;
    for (const d of fs.readdirSync(r)) {
      const dd = path.join(r, d);
      if (!fs.statSync(dd).isDirectory()) continue;
      for (const f of fs.readdirSync(dd)) if (VID.test(f) || AUD.test(f)) files.push(path.join(dd, f));
    }
  }
  if (!files.length) {
    const inbox = path.join(L.DATA, "media", "inbox");
    if (fs.existsSync(inbox)) for (const f of fs.readdirSync(inbox)) if (VID.test(f) || AUD.test(f)) files.push(path.join(inbox, f));
  }
  if (!files.length) return [];
  const newest = Math.max(...files.map((f) => fs.statSync(f).mtimeMs));
  return files.filter((f) => newest - fs.statSync(f).mtimeMs < 15 * 60e3);
}
const fp = (f) => { const fd = fs.openSync(f, "r"), b = Buffer.alloc(1 << 20); const n = fs.readSync(fd, b, 0, b.length, 0); fs.closeSync(fd); return fs.statSync(f).size + ":" + crypto.createHash("sha1").update(b.subarray(0, n)).digest("hex"); };
// uploads are named "<8 hex>-<original name>": show the original name
const pretty = (f) => path.basename(f).replace(/^[0-9a-f]{8}-/, "");

let files = a._.length ? a._.map((f) => path.resolve(f)) : listUploads();
const seen = new Map();
for (const f of files) { const k = fp(f); if (!seen.has(k)) seen.set(k, f); }
files = [...seen.values()];
const items = files.map((f) => {
  const info = L.probe(f);
  const it = { file: f, name: pretty(f), duration: L.fmt(info.duration, 2), width: info.video ? info.video.width : 0, height: info.video ? info.video.height : 0, audio: !!info.audio };
  if (!info.video) { it.kind = "music"; return it; }
  // cut rate over (at most) the first 60 s, low-res
  const sc = L.sceneScores(f, null, 0, Math.min(60, info.duration));
  const cuts = sc.filter(([, s]) => s > 0.15).length;
  it.cutRate = L.fmt(cuts / Math.max(1, Math.min(60, info.duration)), 2);
  const vertical = it.height > it.width * 1.2;
  // reference score: short, edited fast, has a soundtrack, vertical, named like one
  it.refScore = L.fmt((info.duration <= 90 ? 1 : 0) * (0.55 * Math.min(1, it.cutRate / 1.2) + 0.2 * (info.audio ? 1 : 0) + 0.1 * (vertical ? 1 : 0) + 0.15 * (info.duration <= 30 ? 1 : 0)) + (/ref|reference|референс|приклад/i.test(it.name) ? 0.5 : 0), 3);
  it.kind = "video";
  return it;
});
const pick = (o) => items.find((i) => path.resolve(i.file) === path.resolve(o) || i.name === o);
const out = { music: null, reference: null, sources: [], ambiguous: [], candidates: items };
const musics = items.filter((i) => i.kind === "music");
if (a.music) out.music = (pick(a.music) || { file: path.resolve(a.music) }).file;
else if (musics.length === 1) out.music = musics[0].file;
else out.ambiguous.push(musics.length ? `${musics.length} audio files: ${musics.map((m) => m.name).join(", ")} — which is the music?` : "no audio-only file: which track is the music (or should the reference's own sound be used)?");
const vids = items.filter((i) => i.kind === "video").sort((p, q) => q.refScore - p.refScore);
if (a.reference) out.reference = (pick(a.reference) || { file: path.resolve(a.reference) }).file;
else if (vids.length && vids[0].refScore >= 0.55) {
  out.reference = vids[0].file;
  if (vids[1] && vids[1].refScore >= vids[0].refScore * 0.8) out.ambiguous.push(`reference: "${vids[0].name}" (score ${vids[0].refScore}) or "${vids[1].name}" (${vids[1].refScore})?`);
} else out.ambiguous.push("no video looks like a reference edit — is there one?");
out.sources = a.sources ? String(a.sources).split(",").map((f) => (pick(f) || { file: path.resolve(f) }).file) : vids.filter((v) => v.file !== out.reference).map((v) => v.file);
if (!out.sources.length) out.ambiguous.push("no source footage found");
L.jwrite(path.join(job, "inputs.json"), out);
for (const i of items) console.log(`  ${i.kind.padEnd(5)} ${i.name}  ${i.duration}s ${i.width ? i.width + "x" + i.height : ""}${i.cutRate != null ? ` cuts/s ${i.cutRate} refScore ${i.refScore}` : ""}`);
console.log(`music:     ${out.music ? pretty(out.music) : "—"}\nreference: ${out.reference ? pretty(out.reference) : "—"}\nsources:   ${out.sources.map(pretty).join(", ") || "—"}`);
for (const s of out.ambiguous) console.log("AMBIGUOUS: " + s);
console.log("→ " + path.join(job, "inputs.json"));
