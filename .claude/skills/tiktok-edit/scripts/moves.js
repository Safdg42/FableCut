// Edit "moves": named roles → speed / scale / rotation / x keyframes, transitions and motion blur.
// v2: the vocabulary of the approved "Paparazzi V2" edit. Every move is a keyframed transform of ONE clip
// (velocity, scale, rotation, drift, motion blur) or a picture-safe transition (flash / dip / fade): moving
// transitions (slide, whip, zoom …) showed black between back-to-back shots and are never used. Zooms are
// tamed (≤ 1.3×) to keep the source's detail; build.js then raises any scale just enough to cover rotations
// and shakes (geometry.js). `fam` groups moves so the planner never repeats one family twice in a row.
// Generalised from the first edits (times in clip seconds,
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
  opening:     { speed: [[0, 0.8]], scale: [[0, 1.04], ["end", 1.0, "ease-in-out"]], follow: true, fam: "calm",
                 why: "slow, clean, sharp — face readable from frame 1; gentle zoom-out; no blur" },
  intro:       { speed: [[0, 0.75]], scale: [[0, 1.0], ["end", 1.035, "ease-in-out"]], dx: -12, follow: true, fam: "calm", why: "slow push, still building" },
  hit:         { speed: [[0, 0.55], ["end", 1.35, "ease-in"]], scale: [[0, 1.06], [0.2, 1.0, "ease-out"], ["end", 1.0]], fam: "beat", why: "bass hit: settle on the beat, accelerate into the next" },
  pulse:       { speed: [[0, 0.75], ["end", 1.2, "ease-in"]], scale: [[0, 1.04], ["end", 1.0, "ease-in-out"]], fam: "beat", why: "gentler hit" },
  breakIn:     { speed: [[0, 0.5]], scale: [[0, 1.0], ["end", 1.05, "ease-in-out"]], dx: -25, tin: { type: "dip-black", duration: 0.3 }, fam: "dip", why: "music drops out: dip to black, slow motion" },
  hold:        { speed: [[0, 0.55]], scale: [[0, 1.0], ["end", 1.05, "ease-in-out"]], dx: -16, fam: "calm", why: "a lull: hold a longer shot in slow motion with a slow push" },
  zoomThrough: { speed: [[0, 0.5], [0.45, 0.5], ["end", 2.4, "ease-in"]], scale: [[0, 1.0], [-0.33, 1.0], ["end", 1.3, "ease-in"]], mb: true, close: true, fam: "zoom",
                 why: "last shot before the drop: hold still, then rush into the cut (blur only on the rush)" },
  drop:        { speed: [[0, 0.3], [0.5, 1.0, "ease-in-out"], ["end", 1.0]], scale: [[0, 1.18], [0.4, 1.0, "ease-out"], ["end", 1.0]], mb: true, close: true, impact: true, fam: "impact",
                 why: "the drop: slow-mo punch-out with flash + shake + RGB split on an adjustment layer" },
  ramp:        { speed: [[0, 1.8], [0.25, 1.8], [0.75, 0.5, "ease-out"], ["end", 0.5]], scale: [[0, 1.0], ["end", 1.04, "ease-in-out"]], fam: "ramp", why: "fast → slow velocity ramp" },
  rampUp:      { speed: [[0, 0.45], [0.55, 0.45], ["end", 1.9, "ease-in"]], scale: [[0, 1.02], ["end", 1.07, "ease-in"]], mb: true, fam: "ramp", why: "slow → fast velocity ramp into the next cut (blurred as it speeds up)" },
  spinOut:     { scale: [[0, 1.0], [-0.2, 1.0], ["end", 1.22, "ease-in"]], rot: [[0, 0], [-0.2, 0], ["end", -12, "ease-in"]], mb: 360, fam: "spin", why: "spin transition (out)" },
  spinIn:      { speed: [[0, 0.6], ["end", 1.1, "ease-in-out"]], scale: [[0, 1.22], [0.35, 1.0, "ease-out"], ["end", 1.0]], rot: [[0, 12], [0.3, 0, "ease-out"]], mb: 360, fam: "spin", why: "spin transition (in)" },
  punchIn:     { speed: [[0, 0.75], ["end", 1.2, "ease-in"]], scale: [[0, 1.0], [-0.15, 1.0], ["end", 1.15, "ease-in"]], mb: true, fam: "flash", why: "quick push into a flash cut" },
  flashIn:     { speed: [[0, 0.5], [0.4, 0.5], ["end", 1.6, "ease-in"]], scale: [[0, 1.12], [0.35, 1.0, "ease-out"], ["end", 1.0]], mb: true, close: true, tin: { type: "flash", duration: 0.2 }, fam: "flash", why: "accent: white flash in" },
  whip:        { speed: [[0, 1.4], [0.25, 0.7, "ease-out"], ["end", 0.9]], scale: [[0, 1.14], [0.3, 1.02, "ease-out"], ["end", 1.02]], dx: -40, mb: true, wide: true, leak: true, fam: "whip",
                 why: "whip-style entry: a fast, motion-blurred push that settles (no transition — nothing to expose)" },
  slide:       { speed: [[0, 0.7], ["end", 1.0, "ease-in"]], scale: [[0, 1.1], [0.4, 1.03, "ease-out"], ["end", 1.03]], dx: -30, mb: true, wide: true, fam: "slide",
                 why: "directional camera move: the frame glides sideways as it settles" },
  dip:         { speed: [[0, 0.55], ["end", 0.75, "ease-in-out"]], scale: [[0, 1.0], ["end", 1.05, "ease-in-out"]], dx: 14, tin: { type: "dip-black", duration: 0.22 }, fam: "dip",
                 why: "moody beat: through black into a slow drift" },
  zoomOut:     { speed: [[0, 0.6], ["end", 0.8]], scale: [[0, 1.1], [0.5, 1.0, "ease-out"], ["end", 1.0]], mb: true, wide: true, leak: true, fam: "zoom", why: "zoom-out entry that opens up the scene" },
  drift:       { speed: [[0, 0.85]], scale: [[0, 1.03], ["end", 1.07, "ease-in-out"]], dx: 22, fam: "calm", why: "smooth camera drift, room to breathe" },
  reveal:      { scale: [[0, 1.12], [0.4, 1.0, "ease-out"], ["end", 1.0]], mb: true, wide: true, fam: "zoom", why: "controlled zoom-out that reveals the scene" },
  accent:      { speed: [[0, 0.75], ["end", 1.2, "ease-in"]], scale: [[0, 1.04], ["end", 1.0, "ease-in-out"]], close: true, fam: "beat", why: "late close-up accent" },
  outro:       { speed: [[0, 0.7], ["end", 0.4, "ease-out"]], scale: [[0, 1.0], ["end", 1.06, "ease-in-out"]], tout: { type: "fade", duration: 0.45 }, fam: "calm", why: "slow down and fade with the music" },
};

/** a role (+ per-slot overrides) for a clip of length dur → {speed, scale, rot, dx, mb, tin, tout, impact} as FableCut keys */
function resolve(role, dur, o = {}) {
  const r = { ...(ROLES[role] || ROLES.pulse), ...o };
  return { speed: K(dur, r.speed || [[0, 1]]), scale: K(dur, r.scale || [[0, 1]]), rot: r.rot ? K(dur, r.rot) : null,
    dx: (r.dx || 0) * (o.dir === -1 ? -1 : 1), leak: !!r.leak, fam: r.fam || "beat", follow: !!r.follow, mb: r.mb === true ? "default" : r.mb || 0, tin: r.tin || null, tout: r.tout || null, impact: !!r.impact, close: !!r.close };
}
module.exports = { EASE, K, chan, used, ROLES, resolve };
