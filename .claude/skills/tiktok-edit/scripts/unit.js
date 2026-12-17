#!/usr/bin/env node
// Unit tests of the v2 decisions, on SYNTHETIC data only (no private media): canvas choice for several source
// shapes and frame rates, safe transform bounds, the planner's input rules, black-bar / corner detection.
// Run by selftest.sh (FABLECUT_DATA_DIR points at a temp folder). Exit 1 on any failure.
"use strict";
const fs = require("fs"), path = require("path"), cp = require("child_process");
const L = require("./lib"), G = require("./geometry"), D = require("./detect");
let ok = true;
const chk = (c, s) => { console.log((c ? "ok   " : "FAIL ") + s); ok = ok && !!c; };

// ---- canvas.js: the shape that keeps the source's pixels, the source's own frame rate
function canvasFor(name, src, ref, extra = []) {
  const job = path.join(L.DATA, "analysis", "tiktok", `unit-${name}`);
  fs.mkdirSync(job, { recursive: true });
  L.jwrite(path.join(job, "sources.json"), [{ key: "A", file: "/dev/null", band: src.band || null,
    info: { duration: 30, video: { codec: "h264", width: src.w, height: src.h, fps: src.fps, bitrate: 4e6 } },
    quality: { bpp: 0.1, uniqueShare: src.unique ?? 0.95, effectiveFps: src.eff ?? src.fps, compressed: false } }]);
  L.jwrite(path.join(job, "shots.json"), [{ id: "A1", src: "A", start: 0, end: 20, dur: 20, flags: [] }]);
  if (ref) L.jwrite(path.join(job, "reference.json"), { width: ref.w, height: ref.h, band: null });
  const r = cp.spawnSync(process.execPath, [path.join(__dirname, "canvas.js"), "--job", `unit-${name}`, ...extra], { encoding: "utf8" });
  if (r.status) { console.log(r.stderr); return null; }
  return L.jread(path.join(job, "canvas.json"));
}
let c = canvasFor("square60", { w: 1280, h: 1280, fps: 60, unique: 0.9, eff: 60 }, { w: 694, h: 576 });
chk(c && c.aspect === "1:1" && c.final.width === 1280 && c.final.height === 1280 && c.fps === 60, `square 60 fps source + 1.2:1 reference → ${c && `${c.final.width}x${c.final.height} ${c.aspect} @${c.fps}`} (1280x1280 1:1 @60)`);
c = canvasFor("land30", { w: 1920, h: 1080, fps: 30 }, { w: 1080, h: 1920 });
chk(c && c.aspect === "16:9" && c.final.width === 1920 && c.fps === 30, `16:9 30 fps source + 9:16 reference → ${c && `${c.final.width}x${c.final.height} ${c.aspect} @${c.fps}`} (no forced 9:16: 1920x1080 @30)`);
c = canvasFor("vert", { w: 1080, h: 1920, fps: 30 }, { w: 1080, h: 1080 });
chk(c && c.aspect === "9:16" && c.final.height === 1920, `9:16 source + 1:1 reference → ${c && `${c.final.width}x${c.final.height} ${c.aspect}`} (9:16)`);
c = canvasFor("dup60", { w: 1920, h: 1080, fps: 60, unique: 0.5, eff: 30 }, null);
chk(c && c.fps === 30, `60 fps file with 50 % duplicated frames → ${c && c.fps} fps (30)`);
c = canvasFor("ntsc", { w: 1280, h: 720, fps: 29.97 }, null);
chk(c && c.fps === 29.97 && c.final.width === 1280, `29.97 fps 720p → ${c && `${c.final.width}x${c.final.height} @${c.fps}`} (1280x720 @29.97, never upscaled)`);
c = canvasFor("near", { w: 1440, h: 1200, fps: 24 }, { w: 1080, h: 1350 });
chk(c && ["6:5", "1440:1200"].includes(c.aspect) && c.crop < 0.01 && c.fps === 24, `6:5 source + 4:5 reference → ${c && `${c.aspect} crop ${c.crop} @${c.fps}`} (6:5, no crop, 24 fps)`);
c = canvasFor("forced", { w: 1920, h: 1080, fps: 30 }, null, ["--aspect", "9:16"]);
chk(c && c.aspect === "9:16" && c.final.width === 606 && c.final.height === 1080, `--aspect 9:16 on 1920x1080 → ${c && `${c.final.width}x${c.final.height}`} (606x1080, the source's own pixels)`);

// ---- geometry.js: safe transform bounds
const W = 1080, H = 1080, media = { width: 1080, height: 1080 };
const base = (kf, props = {}) => ({ start: 0, duration: 1, props: { fit: "cover", ...props }, keyframes: kf });
let g = G.checkClip(base({ scale: [{ t: 0, v: 1 }] }), media, { W, H, fps: 30 });
chk(g.ok && g.factor === 1, `a still clip at scale 1 is safe (factor ${g.factor})`);
g = G.checkClip(base({ scale: [{ t: 0, v: 1 }], rotation: [{ t: 0, v: 0 }, { t: 1, v: 12 }] }), media, { W, H, fps: 30 });
const need12 = Math.cos((12 * Math.PI) / 180) + Math.sin((12 * Math.PI) / 180);
chk(!g.ok && Math.abs(g.factor / 1.005 - need12) < 0.01, `a 12° turn needs scale ${need12.toFixed(3)} (got ${(g.factor / 1.005).toFixed(3)})`);
const fixed = base({ scale: [{ t: 0, v: 1 }], rotation: [{ t: 0, v: 0 }, { t: 1, v: 12 }] }); G.applyFactor(fixed, g.factor);
chk(G.checkClip(fixed, media, { W, H, fps: 30 }).factor === 1, "after applyFactor the turn exposes nothing");
g = G.checkClip(base({ scale: [{ t: 0, v: 1.02 }], x: [{ t: 0, v: 0 }, { t: 1, v: -40 }] }), media, { W, H, fps: 30 });
chk(!g.ok && g.factor > 1.05, `a 40 px drift at scale 1.02 is caught (needs ×${g.factor.toFixed(3)})`);
const shake = { start: 0, duration: 0.4, kind: "adjust", props: {}, keyframes: { shake: [{ t: 0, v: 18 }, { t: 0.4, v: 0 }] } };
g = G.checkClip(base({ scale: [{ t: 0, v: 1 }] }), media, { W, H, fps: 30, adjusts: [shake] });
chk(!g.ok && g.worst.t < 0.05, `an adjustment layer's shake above the clip is caught (worst at ${g.worst.t}s)`);
g = G.checkClip({ ...base({}), props: { fit: "contain" } }, { width: 1920, height: 1080 }, { W, H, fps: 30 });
chk(g.issues.some((s) => /bars/.test(s)), "fit contain on another shape is reported as bars");
g = G.checkClip({ ...base({ scale: [{ t: 0, v: 1 }] }), transitionIn: { type: "whip", duration: 0.2 } }, media, { W, H, fps: 30 });
chk(g.issues.some((s) => /whip/.test(s)), "a moving transition (whip) between back-to-back shots is reported");
const portrait = G.checkClip(base({ scale: [{ t: 0, v: 1 }], x: [{ t: 0, v: 0 }, { t: 1, v: -30 }] }), { width: 1920, height: 1080 }, { W: 1080, H: 1920, fps: 60 });
chk(portrait.ok, "on 9:16 a 16:9 picture in cover has room for a 30 px drift (no fix needed)");

// ---- detect.js: real bars vs dark scenes, exposed corners
function frames(filter, w = 180, h = 180) {
  const raw = cp.execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", filter, "-frames:v", "1", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-f", "rawvideo", "-"], { maxBuffer: 1 << 26 });
  const luma = (f, x, y) => { const o = (y * w + x) * 3; return 0.2126 * raw[o] + 0.7152 * raw[o + 1] + 0.0722 * raw[o + 2]; };
  return D.detector(luma, w, h);
}
const sides = (d) => [0, 1, 2, 3].filter((s) => d.barSize(0, s)).map((s) => ["left", "right", "top", "bottom"][s]);
let d = frames("testsrc2=s=160x180,pad=180:180:20:0:black");
chk(sides(d).join() === "left", `a 20 px pillar bar is found (${sides(d).join() || "none"})`);
d = frames("testsrc2=s=180x150,pad=180:180:0:15:black");
chk(sides(d).sort().join() === "bottom,top", `letterbox bars top and bottom are found (${sides(d).join() || "none"})`);
d = frames("color=c=0x0a0a0a:s=180x180,noise=alls=30:allf=t,drawbox=x=60:y=40:w=60:h=100:c=0xb08060:t=fill");
chk(!sides(d).length, `a dark textured scene is not a bar (${sides(d).join() || "none"})`);
d = frames("testsrc2=s=180x180,vignette=PI/3");
chk(!sides(d).length && !d.cornerExposed(0).length, "a vignette is neither a bar nor an exposed corner");
d = frames("testsrc2=s=180x180,rotate=8*PI/180:c=black");
chk(d.cornerExposed(0).length >= 2, `a picture turned 8° without zoom exposes its corners (${d.cornerExposed(0).join(", ")})`);
d = frames("testsrc2=s=180x180");
chk(!sides(d).length && !d.cornerExposed(0).length, "a full picture has no bars and no exposed corners");

console.log(ok ? "unit: PASSED" : "unit: FAILED");
process.exit(ok ? 0 : 1);
