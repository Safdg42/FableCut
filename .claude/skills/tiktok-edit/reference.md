# tiktok-edit: techniques, lessons, limits

## Files

| file | made by | holds |
|---|---|---|
| `inputs.json` | find-inputs.js | music, reference, sources, ambiguity |
| `reference.json`, `sheets/reference.jpg` | reference.js | outro, cuts, shots, transitions, pacing, the reference's music grid, grade stats, `look`, `targetLuma` |
| `music.json` | music.js | `bpm`, `period`, `phase`, `grid` (score, on/off-beat share, drift), `beats`, `downbeats`, `bassEntry`, `drop`, `drops`, `bassHits`, `sections`, `perBeat`, `window` |
| `sources.json`, `shots.json`, `sheets/src_K.jpg` | sources.js | per source: band (letterbox crop), outro, cut threshold, overlays; per shot: start/end, motion, flags |
| `shots_q.json` | shots_q.py | per shot: faces, `faceH`, `size`, `u` (face centre 0–1), `subject` similarity, `quality`, sharpness, blockiness, noise, luma, `dups`, flags |
| `plan.json` | plan.js (then you) | music window, canvas, `look`, `slots[]` {start, dur, role, shot, in, u, pan?, overrides?, grade?} |
| `segments_<mode>.json` | prepare.js | segment files (under `<data>/media/tiktok/<job>/`), enhancement used |
| `build_<mode>.json`, `review.json`, `review_sheet.jpg` | build.js, review.js | the clip report, auto-fixes, measured frames |
| `qc.json`, `transitions_sheet.jpg`, `overview_sheet.jpg` | qc.js | checks of the rendered file |

## Music analysis (music.js)

1. **Onset envelope.** Spectral flux over 0–8 kHz, and a separate bass flux (< 150 Hz) for kick and bass hits.
2. **Tempo.** Autocorrelation of the onset envelope, weighted by a log-gaussian prior centred on 120 BPM, limited to `music.bpmRange`.
3. **Grid fit.** A search over the period (±2.5 %) and the phase finds the grid that best covers the onsets,
   plus an octave check (half or double tempo).
4. **Verification.**
   - `grid.onBeat` is the share of strong onsets within `gridToleranceMs` of a beat.
   - `driftMs` is the worst average offset over any 8-beat window.
   - `score` < `minGridScore` gives a warning. FableCut's own `beats.js` BPM is recorded as `fablecut`, for information only.
     On the reference song it read 117.5 where the true tempo is 115.
5. **Sections.** Bass energy per beat. A **break** is where the bass drops ≥ `breakDropDb` below its 80th percentile.
   The **drop** is the earliest strong return of the bass after a break: a rise ≥ 60 % of the largest one, sustained for ≥ 4 beats.
   Bars are phased on bass hits and drops.
6. **Window.** A bar-aligned range closest to `duration.target` (15–20 s), starting at `--from`.

## Shot analysis

- **Cuts.** ffmpeg `scene` score at 160 px, threshold 0.15. On a 291 s compilation this found 107 of 109 hand-marked cuts with no false ones.
  0.3 missed half of them.
- **Outro / end card.** The end of the video is still (≥ 1 s of near-identical frames). The outro begins at the later of two points:
  - the last scene peak before the still part;
  - the first frame that already looks like the end card.
  The fade-in of a TikTok end card is included.
- **Band.** cropdetect percentiles with the tail excluded: the picture inside a letterboxed 9:16 upload.
  Each edge is then refined by line coverage: a line counts as picture only when some frame has > 50 % of its pixels lit.
  This matters because the TikTok logo and @name sit on the black bar and stretch cropdetect's box by up to 60 px.
- **Per-segment band** (prepare.js). Compilations mix shots that have their own letterbox with shots that don't, so each segment's window is measured again.
  An axis is cropped further only when both of its sides shrink by about the same amount (±1.5 %, under a third in total).
  Without that rule, a dark scene would read as a bar on one side.
- **Overlays / watermarks.** Pixels whose Sobel magnitude is high and constant over about 40 frames, near an edge or corner.
  build.js keeps the frame out of their rows and columns.
- **Faces.** YuNet runs on a brightened copy, because dark TV footage hides faces. SFace embeddings follow.
  - The subject is the face that recurs in the most shots (cosine > 0.363), and the core cluster's mean is its centre.
  - Each sample uses the subject's face, not simply the largest face.
  - `subject` < `subjectSure` (0.45) gives the flag `subject-uncertain`. Dark, small or turned faces of the right person score 0.3–0.45 too, so it is a penalty, not an exclusion.
  - No subject face at all → `other-person`, which is excluded.
- **Size classes** are face height / visible height (a 9:16 crop): ECU > 0.55 > CU > 0.38 > MCU > 0.24 > M > 0.15 > MW > 0.08 > W.
- **Duplicates.** ORB features with a RANSAC similarity transform between shots of all sources; ≥ 25 inliers means the same scene.
  Two fan edits of one character often contain the same moment. Same scene but a different moment is not flagged.
- **In-points** start on a sample where the subject's face is visible and sharp: the opening exactly there, other slots 0.15 s
  before it. Shots often open on someone passing the camera. The opening and intro only take shots that allow this.
- **Quality** = 0.45 · sharpness rank + 0.3 · face exposure (near Y 105) + 0.15 · cleanliness (blockiness) + 0.1 · has a face.

## Moves (moves.js)

Roles are lists of keys, `[[t, v, ease?], …]`. `t` is in seconds; negative counts from the end; `"end"` is the clip's end.
The ease sits on the destination key, as in FableCut. Speed is integrated exactly like FableCut's `mediaTimeAt`,
so the source window a slot uses is known before it is built.
Override anything per slot in plan.json, e.g. `"overrides": {"scale": [[0, 1.0], ["end", 1.03]], "speed": [[0, 0.9]]}`.

| role | what it does |
|---|---|
| opening / intro | slow (0.75–0.8×), gentle zoom, follows the face, never motion blur, no fade on frame 1 |
| hit / pulse | settles on the beat, accelerates into the next |
| breakIn / hold | dip to black, slow motion in the break |
| zoomThrough | holds, then rushes to 1.5× into the drop, blurred only during the rush |
| drop | 0.3× → 1× punch-out from 1.35×, plus an adjustment layer: flash 340 % → 100 %, shake, RGB split |
| ramp | 1.8× → 0.5× velocity ramp |
| spinOut / spinIn | −12° / +12° rotation with a scale pop and 360° shutter blur |
| punchIn / flashIn | push in, white flash into an accent |
| reveal | controlled zoom-out |
| outro | slows down, fades with the music |

## Enhancement (prepare.js)

- **Chain:** crop the band → deblock (only when blockiness > 1.03) → hqdn3d light / medium → CAS 0.5 at source resolution → lanczos to cover the canvas → CRF 14.
- **Rejected filters.** In a side-by-side on 400 kb/s 576p TV rips, nlmeans looked waxy and was rejected. Strong sharpening and
  AI-style upscaling are not used.
- **Resampling is not enhancement.** Resampling to 1080x1920 only fits the canvas and adds no detail. The real cure for a bad shot is to replace it.

## Grade

- **One look** on an adjustment layer: dark, slightly cool and desaturated, lifted shadows, soft highlights, muted greens (`grade.base`).
  It is nudged toward the reference: temperature capped −15…+6, saturation relative to the sources' own.
- **Per-shot balance** (review.js) measures the graded frame FableCut renders. It moves exposure (2.2·log2, damped 0.7)
  toward `targetLuma` and temperature against the shot's cast versus the median.
  Shots still off by > 40 % are flagged for replacement.

## Lessons from the first edits (V2 → V3 → FINAL)

- **Too many extreme close-ups** read as claustrophobic. Prefer medium / waist-up shots with headroom (≥ 65 % of slots); keep close-ups for accents.
- **"Too yellow".** TV footage is warm. Keep temp ≤ 0 on the look and cool warm shots further (−7 … −15 per shot).
- **The opening sets the bar.** Use a sharp face from frame 1: no fade-in, no motion blur, no extreme crop.
  - A night silhouette and a soft shot were both replaced.
  - When a shot looks bad, replacing it beats enhancing it.
- **Watermarks.** A whip transition dragged the source watermark into frame, so build.js now keeps the frame clear of overlay zones.
  A time-limited watermark (e.g. the top-left one in the first 3 s of a source) is **not** detected: watch the review sheet.
- **Loudness.** Music straight from a TikTok download is hot. Deliver at −14 LUFS / −1 dBTP.
- **Drop sync.** Put the drop flash on the frame of the beat (`dropAt` is frame-rounded). qc.js verifies it to ±2 frames.

## Performance (4 CPUs, no GPU)

| step | time |
|---|---|
| analysis, all steps | ≈ 1.5 min for about 6 min of source |
| prepare | 5–15 s preview, ~1 min final |
| review | about 4 min, two passes of 22 frames through headless Chrome |
| export | preview ≈ 2.5 min, final ≈ 7 min |

## Known limits / not verified

- **Speech.** Only fan-edit style sources (TV, film, compilations) were tested. Footage with speech is muted by design.
- **Faces.** If the subject is not human or not facing the camera, faces fail. Use `plan.js --no-faces` and pick by eye.
- **Subject identification** on dark, low-res footage is a soft signal: always check the review sheet.
- **Overlays.** Only static overlays are detected; the source's captions, emoji and stickers are detected only as `text` (glyph density).
- **Vertical framing.** Only horizontal framing (`u`) is chosen automatically. Vertical position follows the cover fit.
- **Black review frames.** The headless compositor occasionally returns a black frame for `fablecut_frame {time}`
  (a video not decoded yet). review.js retries those up to 3 times; the render itself is frame-exact.
- **Cut detection** misses some soft cuts (dissolves, cuts between similar frames) in fan-edit sources.
  qc.js catches the result: an unplanned cut inside a slot. The fix is a re-plan with `--avoid`.
- **Bars check (qc.js).** A line is a bar when its 98th-percentile luma is < 14 and the content 2 lines further in is > 40.
  The edge must also be straight: at ≥ 18 % of the points along it, the picture just inside is > 12 levels brighter than the bar.
  On the test edit, real bars measured 0.22 and dark backgrounds 0.03–0.11, so the margin is thin.
  Look at `overview_sheet.jpg` when the check fires on a dark shot.
- **Review luma is a whole-frame mean.** A well-lit face on a dark background reads as "dark" and gets brightened.
  The balance pass is damped and capped (±1.8 stops), but check the opening on the review sheet.
- **Untested.** Rhythm and tempo outside 70–180 BPM, songs without a clear bass break, and references longer than 60 s.
- **Audio.** The reference's own sound is not used. Separating music from speech is not supported.
