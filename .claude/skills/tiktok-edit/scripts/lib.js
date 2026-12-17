// Shared helpers for the tiktok-edit skill. Zero npm dependencies (Node ≥ 18, ffmpeg/ffprobe on PATH).
"use strict";
const fs = require("fs"), path = require("path"), cp = require("child_process");

const SKILL = path.resolve(__dirname, "..");
const REPO = path.resolve(SKILL, "../../..");
const DATA = process.env.FABLECUT_DATA_DIR ? path.resolve(process.env.FABLECUT_DATA_DIR) : REPO;
const CACHE = process.env.TT_CACHE || path.join(process.env.HOME || "/tmp", ".cache", "tiktok-edit");

/** --key value / --flag / positional args → {_:[], key:value} */
function args(argv = process.argv.slice(2)) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=");
      if (v !== undefined) o[k] = v;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) o[k] = argv[++i];
      else o[k] = true;
    } else o._.push(a);
  }
  return o;
}

/** The job folder: every analysis, plan, segment and sheet of one edit lives here (gitignored analysis/). */
function jobDir(a) {
  const name = (a && a.job) || process.env.TT_JOB || "current";
  const d = path.isAbsolute(name) ? name : path.join(DATA, "analysis", "tiktok", name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}
const jread = (f, def) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { if (def !== undefined) return def; throw e; } };
const jwrite = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 1)); };

function merge(a, b) {
  if (Array.isArray(b) || typeof b !== "object" || b === null) return b;
  const o = { ...(a || {}) };
  for (const k of Object.keys(b)) o[k] = merge(o[k], b[k]);
  return o;
}
/** defaults.json, then the job's own <job>/config.json (kept with the job, so every step sees the same
 *  overrides), then --config <file> */
function config(a) {
  let c = jread(path.join(SKILL, "config", "defaults.json"));
  const name = (a && a.job) || process.env.TT_JOB || "current";
  const jc = path.join(path.isAbsolute(name) ? name : path.join(DATA, "analysis", "tiktok", name), "config.json");
  if (fs.existsSync(jc)) c = merge(c, jread(jc));
  const extra = (a && a.config) || null;
  if (extra) c = merge(c, jread(extra));
  return c;
}

const run = (cmd, argv, opt = {}) => cp.execFileSync(cmd, argv, { maxBuffer: 1 << 30, stdio: ["ignore", "pipe", opt.quiet === false ? "inherit" : "pipe"], ...opt });

function probe(file) {
  const j = JSON.parse(run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file]).toString());
  const v = j.streams.find((s) => s.codec_type === "video" && !(s.disposition && s.disposition.attached_pic));
  const au = j.streams.find((s) => s.codec_type === "audio");
  const fr = v && (v.avg_frame_rate || v.r_frame_rate || "0/1").split("/").map(Number);
  let w = v ? v.width : 0, h = v ? v.height : 0;
  const rot = v && ((v.tags && +v.tags.rotate) || (v.side_data_list || []).map((s) => s.rotation).find((r) => r != null) || 0);
  if (Math.abs(rot) === 90) [w, h] = [h, w];
  return {
    file, duration: +j.format.duration || 0, size: +j.format.size || 0, bitrate: +j.format.bit_rate || 0,
    video: v ? { codec: v.codec_name, width: w, height: h, fps: fr && fr[1] ? +(fr[0] / fr[1]).toFixed(3) : 0, bitrate: +v.bit_rate || 0 } : null,
    audio: au ? { codec: au.codec_name, channels: au.channels, sampleRate: +au.sample_rate } : null,
  };
}

/** mono float PCM at sr (optionally through an ffmpeg -af chain), optional [ss, t] window */
function pcm(file, sr = 22050, af = null, ss = 0, t = 0) {
  const a = ["-v", "error", ...(ss ? ["-ss", String(ss)] : []), "-i", file, ...(t ? ["-t", String(t)] : []), "-vn", "-ac", "1", "-ar", String(sr), ...(af ? ["-af", af] : []), "-f", "f32le", "-"];
  const b = run("ffmpeg", a);
  return new Float32Array(b.buffer, b.byteOffset, b.length / 4);
}

/** per-frame scene score (0..1) at low res: [[t, score], …]. crop: ffmpeg crop string or null */
function sceneScores(file, crop = null, ss = 0, t = 0) {
  const vf = `${crop ? `crop=${crop},` : ""}scale=160:-2,select='gte(scene,0)',metadata=print:key=lavfi.scene_score:file=-`;
  const out = run("ffmpeg", ["-v", "error", ...(ss ? ["-ss", String(ss)] : []), "-i", file, ...(t ? ["-t", String(t)] : []), "-vf", vf, "-an", "-f", "null", "-"]).toString();
  const r = [], re = /pts_time:([0-9.]+)[\s\S]*?scene_score=([0-9.]+)/g;
  let m; while ((m = re.exec(out))) r.push([+m[1] + ss, +m[2]]);
  return r;
}

/** per-frame signalstats at `fps`: [{t, y, ylow, yhigh, sat, u, v}] */
function frameStats(file, fps = 10, crop = null) {
  const vf = `${crop ? `crop=${crop},` : ""}fps=${fps},scale=160:-2,signalstats,metadata=print:file=-`;
  const out = run("ffmpeg", ["-v", "error", "-i", file, "-vf", vf, "-an", "-f", "null", "-"]).toString();
  const rows = []; let cur = null;
  for (const l of out.split("\n")) {
    const m = l.match(/pts_time:([0-9.]+)/);
    if (m) { cur = { t: +m[1] }; rows.push(cur); continue; }
    const k = l.match(/lavfi\.signalstats\.(YAVG|YLOW|YHIGH|SATAVG|UAVG|VAVG)=([0-9.]+)/);
    if (k && cur) cur[{ YAVG: "y", YLOW: "ylow", YHIGH: "yhigh", SATAVG: "sat", UAVG: "u", VAVG: "v" }[k[1]]] = +k[2];
  }
  return rows;
}

/** letterbox / pillarbox detection: the picture rectangle {w,h,x,y} (even sizes) or null when full frame */
function band(file, info) {
  const dur = info.duration;
  const r = cp.spawnSync("ffmpeg", ["-v", "info", "-ss", String(Math.min(2, dur * 0.1)), "-i", file, "-t", String(Math.min(60, dur * 0.8)), "-vf", "fps=2,cropdetect=limit=24:round=2:reset=1", "-an", "-f", "null", "-"], { encoding: "utf8", maxBuffer: 1 << 28 });
  const c = [...(r.stderr || "").matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)].map((m) => m.slice(1).map(Number));
  if (!c.length || !info.video) return null;
  // the union of what was ever picture (dark shots shrink cropdetect's box): smallest x/y, largest extent
  const x0 = Math.min(...c.map((q) => q[2])), y0 = Math.min(...c.map((q) => q[3]));
  const x1 = Math.max(...c.map((q) => q[2] + q[0])), y1 = Math.max(...c.map((q) => q[3] + q[1]));
  const W = info.video.width, H = info.video.height;
  let w = x1 - x0, h = y1 - y0;
  if (w >= W - 8 && h >= H - 8) return null;
  w -= w % 2; h -= h % 2;
  return { w, h, x: x0, y: y0 };
}

/** MCP client for FableCut's own mcp-server.js (works when the registered MCP server failed to connect). */
async function mcp(calls, opt = {}) {
  const env = { ...process.env, FABLECUT_DATA_DIR: DATA };
  const p = cp.spawn("node", [path.join(REPO, "mcp-server.js")], { stdio: ["pipe", "pipe", "inherit"], env });
  let buf = "", id = 0; const pending = {};
  p.stdout.on("data", (d) => {
    buf += d; let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const l = buf.slice(0, i); buf = buf.slice(i + 1); if (!l.trim()) continue;
      const m = JSON.parse(l); if (pending[m.id]) { pending[m.id](m); delete pending[m.id]; }
    }
  });
  const rpc = (method, params) => new Promise((r) => { const i = ++id; pending[i] = r; p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n"); });
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "tiktok-edit", version: "2" } });
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const res = [];
  for (const [tool, a] of calls) {
    const r = await rpc("tools/call", { name: tool, arguments: a || {} });
    const out = { tool, text: "", images: [], error: null };
    if (r.error) out.error = JSON.stringify(r.error);
    else {
      for (const c of r.result.content) {
        if (c.type === "image") out.images.push(Buffer.from(c.data, "base64"));
        else out.text += c.text + "\n";
      }
      if (r.result.isError) out.error = out.text;
    }
    if (opt.verbose) console.error(`[mcp] ${tool}: ${(out.error || out.text).slice(0, 300)}`);
    res.push(out);
    if (out.error && !opt.continueOnError) break;
  }
  p.kill();
  return res;
}


/** The job's canvas (canvas.js → <job>/canvas.json): {mode: {width, height}, fps, aspect}. Older jobs without
 *  canvas.json fall back to a config that still lists fixed sizes, else to 1080x1920@30. */
function canvas(job, mode = "final", cfg = null) {
  const c = jread(path.join(job, "canvas.json"), null);
  if (c) return { width: c[mode].width, height: c[mode].height, fps: c.fps, aspect: c.aspect, source: c };
  const cc = (cfg && cfg.canvas) || {};
  const wh = Array.isArray(cc[mode]) ? cc[mode] : mode === "final" ? [1080, 1920] : [720, 1280];
  return { width: wh[0], height: wh[1], fps: typeof cc.fps === "number" ? cc.fps : 30, aspect: `${wh[0]}:${wh[1]}`, source: null };
}

/** A cheap signature of a file: size, mtime and a hash of its first MB (for analysis caching and identity checks). */
function fileSig(f) {
  const st = fs.statSync(f), fd = fs.openSync(f, "r"), b = Buffer.alloc(1 << 20);
  const n = fs.readSync(fd, b, 0, b.length, 0); fs.closeSync(fd);
  return `${st.size}:${Math.round(st.mtimeMs)}:${require("crypto").createHash("sha1").update(b.subarray(0, n)).digest("hex").slice(0, 16)}`;
}
/** Content identity (size + first MB), independent of name and mtime: catches the same video uploaded twice. */
function sameContent(f1, f2) { try { const a = fileSig(f1).split(":"), b = fileSig(f2).split(":"); return a[0] === b[0] && a[2] === b[2]; } catch (e) { return false; } }
/** Analysis cache: the result file is reused when its `_cache` key matches (inputs + arguments + script version). */
function cacheKey(parts) { return require("crypto").createHash("sha1").update(JSON.stringify(parts)).digest("hex").slice(0, 20); }
function cached(file, key, force) {
  if (force) return null;
  const j = jread(file, null);
  return j && (Array.isArray(j) ? null : j._cache === key) ? j : null;
}
/** Append a step's wall time to <job>/timings.json (reported at delivery). */
function timing(job, step, seconds) {
  const f = path.join(job, "timings.json"), t = jread(f, {});
  t[step] = fmt(seconds, 1); jwrite(f, t);
}

const projectFile = () => path.join(DATA, "project.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function http(pathq, port = +(process.env.FABLECUT_PORT || process.env.PORT || 7777)) {
  const r = await fetch(`http://localhost:${port}${pathq}`);
  return r.json();
}
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const fmt = (n, d = 3) => +(+n).toFixed(d);

module.exports = { canvas, fileSig, sameContent, cacheKey, cached, timing, SKILL, REPO, DATA, CACHE, args, jobDir, jread, jwrite, merge, config, run, probe, pcm, sceneScores, frameStats, band, mcp, projectFile, sleep, http, median, fmt };
