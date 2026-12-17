#!/usr/bin/env node
// End-to-end render test on SYNTHETIC footage, in a private data folder and on a private port (the user's
// projects and server are never touched): for each canvas (9:16 @ 30 fps from a 16:9 source, 16:9 @ 60 fps from
// a 16:9 source, 1:1 @ 60 from a square source) it builds a 2.5 s timeline with the riskiest moves — a spin out
// and in across a cut, a drift, a drop shake on an adjustment layer — makes it safe with geometry.js exactly as
// build.js does, renders it with FableCut's Fast export (headless Chrome) and checks the FILE: size, frame rate,
// length, and no black bar or exposed corner in any frame. CPU only; about 1–2 min per canvas.
//   node e2e.js [--keep]      (run by `bash selftest.sh --e2e`)
"use strict";
const os = require("os"), fs = require("fs"), path = require("path"), cp = require("child_process");
const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "tt-e2e-"));
process.env.FABLECUT_DATA_DIR = TMP;
process.env.PORT = process.env.FABLECUT_PORT = String(7700 + Math.floor(Math.random() * 80));
process.env.FABLECUT_NO_AUTOSTART = "1";
const L = require("./lib"), M = require("./moves"), G = require("./geometry"), D = require("./detect");
const keep = process.argv.includes("--keep");
let ok = true;
const chk = (c, s) => { console.log((c ? "ok   " : "FAIL ") + s); ok = ok && !!c; };

const CASES = [
  { name: "9x16-30", W: 1080, H: 1920, fps: 30, src: [1920, 1080] },
  { name: "16x9-60", W: 1280, H: 720, fps: 60, src: [1280, 720] },
  { name: "1x1-60", W: 720, H: 720, fps: 60, src: [720, 720] },
];

(async () => {
  const srv = cp.spawn(process.execPath, [path.join(L.REPO, "server.js")], { cwd: L.REPO, env: process.env, stdio: "ignore" });
  try {
    for (let i = 0; i < 40; i++) { await L.sleep(250); try { await L.http("/api/project"); break; } catch (e) { if (i === 39) throw new Error("server did not start"); } }
    for (const k of CASES) {
      const t0 = Date.now();
      const dir = path.join(TMP, "media", "e2e"); fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `src_${k.name}.mp4`);
      cp.execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=s=${k.src[0]}x${k.src[1]}:r=${k.fps}:d=4`, "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-g", "10", "-pix_fmt", "yuv420p", file]);
      const [np] = await L.mcp([["fablecut_projects", { action: "new", name: `e2e ${k.name}`, width: k.W, height: k.H, fps: k.fps }]]);
      if (np.error) throw new Error(np.error);
      const q = (t) => Math.round(t * k.fps) / k.fps, F = Math.sqrt(k.W * k.H) / 1280;
      const media = { id: "m_src", name: path.basename(file), kind: "video", src: `/media/e2e/${path.basename(file)}`, width: k.src[0], height: k.src[1] };
      const shot = (id, role, start, end, inn, dir = 1) => {
        const dur = q(end) - q(start), r = M.resolve(role, dur, { dir });
        const c = { id, mediaId: "m_src", kind: "video", track: "V1", start: q(start), duration: dur, in: inn, props: { fit: "cover", volume: 0 },
          keyframes: { scale: r.scale.map((x) => ({ ...x, v: Math.max(1, x.v) })) } };
        if (r.rot) c.keyframes.rotation = r.rot.map((x) => ({ ...x, v: x.v * dir }));
        if (r.speed.length > 1) c.keyframes.speed = r.speed; else c.props.speed = r.speed[0].v;
        if (r.dx) c.keyframes.x = M.K(dur, [[0, 0], ["end", Math.round(r.dx * F), "ease-in-out"]]);
        if (r.mb) Object.assign(c.props, { motionBlur: r.mb === "default" ? 300 : r.mb, motionBlurSamples: 4 });
        return c;
      };
      const clips = [shot("a", "spinOut", 0, 0.8, 0.2), shot("b", "spinIn", 0.8, 1.6, 1.4, -1), shot("c", "drift", 1.6, 2.5, 2.6)];
      // deliberately unsafe: a sideways move at cover scale and a turn with no zoom — would show black without the fix
      clips[2].keyframes.scale = [{ t: 0, v: 1 }];
      clips[2].keyframes.x = [{ t: 0, v: 0 }, { t: clips[2].duration, v: -Math.round(0.08 * k.W) }];
      clips[2].keyframes.rotation = [{ t: 0, v: 0 }, { t: clips[2].duration, v: 6 }];
      const drop = { id: "hit", kind: "adjust", mediaId: null, track: "V3", start: q(0.8), duration: 0.4, props: { shake: 0 },
        keyframes: { shake: [{ t: 0, v: L.fmt(18 * F, 1) }, { t: 0.4, v: 0, ease: "ease-out" }], rgbSplit: [{ t: 0, v: 5 }, { t: 0.2, v: 0 }] } };
      const fixed = [];
      for (const c of clips) { const r = G.checkClip(c, media, { W: k.W, H: k.H, fps: k.fps, adjusts: [drop] }); if (r.factor > 1) { G.applyFactor(c, r.factor); fixed.push(`${c.id} ×${r.factor.toFixed(3)}`); } }
      chk(fixed.some((x) => x.startsWith("c ")) && clips.every((c) => G.checkClip(c, media, { W: k.W, H: k.H, fps: k.fps, adjusts: [drop] }).factor === 1),
        `${k.name}: geometry fixed ${fixed.join(", ")} and every clip now covers the canvas`);
      const [p] = await L.mcp([["fablecut_patch_project", { ops: [{ op: "addMedia", media }, ...clips.map((c) => ({ op: "addClip", clip: c })), { op: "addClip", clip: drop }] }]]);
      if (p.error) throw new Error(p.error);
      const spec = { preset: "custom", container: "mp4", width: k.W, height: k.H, fps: k.fps, video: { codec: "h264", encoder: "libx264", rate: "crf", crf: 22, speed: "fast", pixFmt: "yuv420p" }, audio: { codec: "none" } };
      const [ex] = await L.mcp([["fablecut_export", { delivery: spec, name: `e2e-${k.name}`, where: "headless", range: "entire" }]]);
      if (ex.error) throw new Error(ex.error);
      const out = path.join(TMP, "exports", (ex.text.match(/exports[\\/]([^\s"')]+\.mp4)/) || [])[1] || `e2e-${k.name}.mp4`);
      const info = L.probe(out);
      chk(info.video.width === k.W && info.video.height === k.H, `${k.name}: ${info.video.width}x${info.video.height} (${k.W}x${k.H})`);
      chk(Math.abs(info.video.fps - k.fps) < 0.01, `${k.name}: ${info.video.fps} fps (${k.fps})`);
      chk(Math.abs(info.duration - 2.5) < 2 / k.fps + 0.05, `${k.name}: ${info.duration.toFixed(3)} s (2.5)`);
      // every frame, small, scanned for bars and exposed corners
      const w = k.W >= k.H ? Math.round((160 * k.W) / k.H / 2) * 2 : 160, h = k.W >= k.H ? 160 : Math.round((160 * k.H) / k.W / 2) * 2, FR = w * h * 3;
      const raw = L.run("ffmpeg", ["-v", "error", "-i", out, "-vf", `scale=${w}:${h}`, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
      const n = Math.floor(raw.length / FR);
      const det = D.detector((f, x, y) => { const o = f * FR + (y * w + x) * 3; return 0.2126 * raw[o] + 0.7152 * raw[o + 1] + 0.0722 * raw[o + 2]; }, w, h);
      const bad = [];
      for (let f = 0; f < n; f++) {
        const s = [0, 1, 2, 3].filter((x) => det.barSize(f, x)), c = det.cornerExposed(f);
        if (s.length || c.length) bad.push(`${(f / k.fps).toFixed(3)}s ${s.map((x) => ["left", "right", "top", "bottom"][x]).concat(c).join("+")}`);
      }
      chk(!bad.length, `${k.name}: ${n} frames, no black edge or exposed corner${bad.length ? " — " + bad.slice(0, 4).join(", ") : ""} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
    }
  } finally {
    srv.kill();
    if (!keep) fs.rmSync(TMP, { recursive: true, force: true }); else console.log("kept " + TMP);
  }
  console.log(ok ? "e2e: PASSED" : "e2e: FAILED");
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error("e2e failed: " + e.message); process.exit(1); });
