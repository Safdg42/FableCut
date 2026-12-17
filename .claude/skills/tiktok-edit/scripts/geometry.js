// Safe transform boundaries: does a clip's picture cover the whole canvas at every frame (and every motion-blur
// sub-sample), whatever it is doing — scale, rotation, x / y drift, its own shake, or an adjustment layer's
// whole-frame shake above it? Evaluated exactly like FableCut's evalProps (same keyframe easing) and draw path
// (fit:"cover" → translate(x, y) → rotate → scale about the centre), so a "pass" here means no black edge or
// exposed corner can appear. Used by build.js (to FIX: the scale curve is raised just enough) and check.js
// (to VERIFY the document actually saved, manual edits included).
"use strict";

const EASE = { linear: (u) => u, "ease-in": (u) => u * u, "ease-out": (u) => 1 - (1 - u) * (1 - u),
  "ease-in-out": (u) => (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2) };
/** a keyframed channel at clip-local time, FableCut's interpolation */
function chan(kfs, local, fallback) {
  if (!Array.isArray(kfs) || !kfs.length) return fallback;
  if (local <= kfs[0].t) return kfs[0].v;
  if (local >= kfs[kfs.length - 1].t) return kfs[kfs.length - 1].v;
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i], b = kfs[i + 1];
    if (local >= a.t && local <= b.t) return a.v + (b.v - a.v) * (EASE[b.ease || "ease-in-out"] || EASE.linear)((local - a.t) / Math.max(1e-6, b.t - a.t));
  }
  return fallback;
}
const P = (c, k, local, def) => chan(c.keyframes && c.keyframes[k], local, c.props && c.props[k] != null ? +c.props[k] : def);
function evalAt(c, local) {
  return { x: P(c, "x", local, 0), y: P(c, "y", local, 0), scale: P(c, "scale", local, 1), rotation: P(c, "rotation", local, 0), shake: P(c, "shake", local, 0) };
}

/** Transitions that move, scale, flip or fade the picture itself: between two back-to-back shots they show the
 *  canvas background (black) — the whip / slide / zoom transitions of the first V2 render did exactly that. */
const MOVING = new Set(["slide-left", "slide-right", "slide-up", "slide-down", "zoom", "wipe", "wipe-left", "wipe-right", "wipe-up", "wipe-down",
  "iris", "spin", "whip", "glitch", "pop", "cross-zoom", "zoom-spin", "whip-up", "whip-down", "drop", "flip-x", "flip-y", "squeeze", "rotate", "shake",
  "wipe-diagonal", "wipe-diagonal-reverse", "barn-door", "barn-door-vertical", "clock", "blinds", "blinds-vertical", "heart", "star", "diamond"]);

/** the smallest scale at which a picture of cover size dw × dh, centred at (x, y) and turned by rot°, covers the
 *  canvas W × H grown by margins mx, my (a shake's travel) */
function requiredScale(W, H, dw, dh, x, y, rot, mx = 0, my = 0) {
  const th = (rot * Math.PI) / 180, c = Math.cos(th), s = Math.sin(th);
  let need = 0;
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
    const cx = sx * (W / 2 + mx) - x, cy = sy * (H / 2 + my) - y;
    const px = cx * c + cy * s, py = -cx * s + cy * c;
    need = Math.max(need, (2 * Math.abs(px)) / dw, (2 * Math.abs(py)) / dh);
  }
  return need;
}

/** whole-frame shake from adjustment layers above the clip: travel {mx, my} at timeline time t */
function shakeMargin(adjusts, t) {
  let a = 0;
  for (const j of adjusts) {
    if (t < j.start || t > j.start + j.duration) continue;
    a = Math.max(a, Math.abs(P(j, "shake", t - j.start, 0)));
  }
  return { mx: a * 1.0, my: a * 0.85 };     // the shake's sine sums: |0.6|+|0.4| across, |0.5|+|0.35| down
}

/**
 * Check one video / image clip against the canvas over its whole length.
 * media: {width, height} of what the clip shows; opt: {W, H, fps, shutter (deg), adjusts:[adjust clips], margin}
 * → {ok, worst: {t, need, have}, factor (scale multiplier that makes it safe), issues: [text]}
 */
function checkClip(c, media, opt) {
  const { W, H, fps } = opt, issues = [];
  const fit = (c.props && c.props.fit) || "contain";
  const mw = media.width, mh = media.height;
  if (!mw || !mh) return { ok: true, factor: 1, issues: ["no media size: not checked"], worst: null };
  if (fit !== "cover" && fit !== "stretch") {
    const f = fit === "none" ? 1 : Math.min(W / mw, H / mh);
    if (Math.abs(mw * f - W) > 1 || Math.abs(mh * f - H) > 1) issues.push(`fit "${fit}" leaves bars (${mw}x${mh} on ${W}x${H}) — use fit:"cover"`);
  }
  const f = fit === "cover" ? Math.max(W / mw, H / mh) : fit === "stretch" ? null : fit === "none" ? 1 : Math.min(W / mw, H / mh);
  const dw = f == null ? W : mw * f, dh = f == null ? H : mh * f;
  for (const tr of [c.transitionIn, c.transitionOut]) if (tr && MOVING.has(tr.type)) issues.push(`transition "${tr.type}" moves the picture and shows the background between back-to-back shots`);
  const shutter = (c.props && +c.props.motionBlur) || 0;
  const sub = shutter > 0 ? [-0.5, 0, 0.5].map((k) => (k * shutter) / 360 / fps) : [0];
  const margin = opt.margin ?? 1.005;
  let worst = { t: 0, need: 0, have: 1, ratio: 0 };
  for (let local = 0; local <= c.duration + 1e-9; local += 1 / fps) {
    for (const d of sub) {
      const l = Math.min(c.duration, Math.max(0, local + d)), t = c.start + l;
      const e = evalAt(c, l), sm = shakeMargin(opt.adjusts || [], t);
      const own = Math.abs(e.shake) * 1.0;
      const need = requiredScale(W, H, dw, dh, e.x, e.y, e.rotation + (e.shake ? e.shake * 0.0022 * 57.3 : 0), sm.mx + own, sm.my + own * 0.85);
      const r = need / Math.max(1e-6, e.scale);
      if (r > worst.ratio) worst = { t: +t.toFixed(3), need: +need.toFixed(4), have: +e.scale.toFixed(4), ratio: r };
    }
  }
  // exactly-cover (ratio 1) is fine; anything that would expose more than a hair gets the safety margin on top
  const factor = worst.ratio > 1.0005 ? worst.ratio * margin : 1;
  if (factor > 1) issues.push(`edges exposed at ${worst.t}s: needs scale ${worst.need.toFixed(3)}, has ${worst.have.toFixed(3)}`);
  return { ok: !issues.length, factor, worst, issues };
}

/** raise a clip's scale (static and every key) by factor — keeps the move's shape, removes the exposed edge */
function applyFactor(c, factor) {
  if (!(factor > 1)) return;
  const k = +(factor + 0.0005).toFixed(4);
  if (c.keyframes && Array.isArray(c.keyframes.scale) && c.keyframes.scale.length) c.keyframes.scale = c.keyframes.scale.map((q) => ({ ...q, v: +(q.v * k).toFixed(4) }));
  else { c.props = c.props || {}; c.props.scale = +(((c.props.scale ?? 1) * k)).toFixed(4); }
}

module.exports = { EASE, chan, evalAt, requiredScale, shakeMargin, checkClip, applyFactor, MOVING };
