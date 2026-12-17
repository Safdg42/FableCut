// Edit "moves": named roles → speed / scale / rotation / x keyframes, transitions and motion blur.
// These are the moves that worked in the first V2 → V3 → FINAL character edit, generalised (times in clip seconds,
// negative = from the clip's end, "end" = the clip's end). The ease sits on the DESTINATION key, as in FableCut.
"use strict";
const EASE = { linear: (u) => u, "ease-in": (u) => u * u, "ease-out": (u) => 1 - (1 - u) * (1 - u),
  "ease-in-out": (u) => (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2) };

/** [[t, v, ease?], …] → FableCut keyframes for a clip of length dur */
const K = (dur, list) => list.map(([t, v, e]) => ({ t: +(t === "end" ? dur : t < 0 ? dur + t : t).toFixed(3), v, ...(e ? { ease: e } : {}) }))
  .sort((a, b) => a.t - b.t);
const chan = (pts, t) => {
  if (t <= pts[0].t) return pts[0].v;
  for (let i = 1; i < pts.length; i++) if (t <= pts[i].t) { const a = pts[i - 1], b = pts[i], u = (t - a.t) / (b.t - a.t || 1); return a.v + (b.v - a.v) * EASE[b.ease || "ease-in-out"](u); }
  return pts[pts.length - 1].v;
};
/** source seconds a speed curve consumes over dur — same trapezoid integration as FableCut's mediaTimeAt (1/120 s) */
function used(speedKeys, dur) {
  if (!speedKeys || !speedKeys.length) return dur;
  let u = 0, prev = Math.min(8, Math.max(0.1, chan(speedKeys, 0)));
  for (let t = 1 / 120; t <= dur + 1e-9; t += 1 / 120) { const c = Math.min(8, Math.max(0.1, chan(speedKeys, Math.min(t, dur)))); u += (prev + c) / 2 / 120; prev = c; }
  return u;
}

/**
 * Roles. speed/scale/rot are key lists; mb = motion-blur shutter (only while the transform moves — FableCut
 * skips the extra samples on still frames, so blur stays "selective"); tin/tout = transitions.
 * `close: true` marks roles that want a close-up (accents); everything else prefers medium / wider shots.
 */
const ROLES = {
  opening:     { speed: [[0, 0.8]], scale: [[0, 1.06], ["end", 1.0, "ease-in-out"]], follow: true,
                 why: "slow, clean, sharp — face readable from frame 1; gentle zoom-out; no blur" },
  intro:       { speed: [[0, 0.75]], scale: [[0, 1.0], ["end", 1.035, "ease-in-out"]], dx: -12, follow: true, why: "slow push, still building" },
  hit:         { speed: [[0, 0.55], ["end", 1.35, "ease-in"]], scale: [[0, 1.06], [0.2, 1.0, "ease-out"], ["end", 1.0]], why: "bass hit: settle on the beat, accelerate into the next" },
  pulse:       { speed: [[0, 0.75], ["end", 1.2, "ease-in"]], scale: [[0, 1.04], ["end", 1.0, "ease-in-out"]], why: "gentler hit" },
  breakIn:     { speed: [[0, 0.5]], scale: [[0, 1.0], ["end", 1.05, "ease-in-out"]], dx: -25, tin: { type: "dip-black", duration: 0.3 }, why: "music drops out: dip to black, slow motion" },
  hold:        { speed: [[0, 0.6]], scale: [[0, 1.0], ["end", 1.04, "ease-in-out"]], why: "breathing room in a break" },
  zoomThrough: { speed: [[0, 0.5], [0.45, 0.5], ["end", 2.4, "ease-in"]], scale: [[0, 1.0], [-0.33, 1.0], ["end", 1.5, "ease-in"]], mb: true, close: true,
                 why: "last shot before the drop: hold still, then rush into the cut (blur only on the rush)" },
  drop:        { speed: [[0, 0.3], [0.5, 1.0, "ease-in-out"], ["end", 1.0]], scale: [[0, 1.35], [0.4, 1.0, "ease-out"], ["end", 1.0]], mb: true, close: true, impact: true,
                 why: "the drop: slow-mo punch-out with flash + shake + RGB split on an adjustment layer" },
  ramp:        { speed: [[0, 1.8], [0.25, 1.8], [0.75, 0.5, "ease-out"], ["end", 0.5]], scale: [[0, 1.0], ["end", 1.04, "ease-in-out"]], why: "fast → slow velocity ramp" },
  spinOut:     { scale: [[0, 1.0], [-0.2, 1.0], ["end", 1.25, "ease-in"]], rot: [[0, 0], [-0.2, 0], ["end", -12, "ease-in"]], mb: 360, why: "spin transition (out)" },
  spinIn:      { speed: [[0, 0.6], ["end", 1.1, "ease-in-out"]], scale: [[0, 1.25], [0.35, 1.0, "ease-out"], ["end", 1.0]], rot: [[0, 12], [0.3, 0, "ease-out"]], mb: 360, why: "spin transition (in)" },
  punchIn:     { speed: [[0, 0.75], ["end", 1.2, "ease-in"]], scale: [[0, 1.0], [-0.15, 1.0], ["end", 1.15, "ease-in"]], mb: true, why: "quick push into a flash cut" },
  flashIn:     { speed: [[0, 0.5], [0.4, 0.5], ["end", 1.6, "ease-in"]], scale: [[0, 1.12], [0.35, 1.0, "ease-out"], ["end", 1.0]], mb: true, close: true, tin: { type: "flash", duration: 0.2 }, why: "accent: white flash in" },
  reveal:      { scale: [[0, 1.15], [0.4, 1.0, "ease-out"], ["end", 1.0]], mb: true, why: "controlled zoom-out that reveals the scene" },
  accent:      { speed: [[0, 0.75], ["end", 1.2, "ease-in"]], scale: [[0, 1.04], ["end", 1.0, "ease-in-out"]], close: true, why: "late close-up accent" },
  outro:       { speed: [[0, 0.7], ["end", 0.4, "ease-out"]], scale: [[0, 1.06], ["end", 1.0, "ease-in-out"]], tout: { type: "fade", duration: 0.45 }, why: "slow down and fade with the music" },
};

/** a role (+ per-slot overrides) for a clip of length dur → {speed, scale, rot, dx, mb, tin, tout, impact} as FableCut keys */
function resolve(role, dur, o = {}) {
  const r = { ...(ROLES[role] || ROLES.pulse), ...o };
  return { speed: K(dur, r.speed || [[0, 1]]), scale: K(dur, r.scale || [[0, 1]]), rot: r.rot ? K(dur, r.rot) : null,
    dx: r.dx || 0, follow: !!r.follow, mb: r.mb === true ? "default" : r.mb || 0, tin: r.tin || null, tout: r.tout || null, impact: !!r.impact, close: !!r.close };
}
module.exports = { EASE, K, chan, used, ROLES, resolve };
