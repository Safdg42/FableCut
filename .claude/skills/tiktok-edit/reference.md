# tiktok-edit 2.0: techniques, lessons, limits

## Files

| file | made by | holds |
|---|---|---|
| `inputs.json` | find-inputs.js | music, reference, sources, ambiguity |
| `reference.json`, `sheets/reference.jpg` | reference.js | outro, cuts, shots, transitions, pacing, the reference's music grid, grade stats, `look`, `targetLuma` |
| `music.json` | music.js | `bpm`, `period`, `phase`, `grid` (score, on/off-beat share, drift), `beats`, `downbeats`, `bassEntry`, `drop`, `drops`, `bassHits`, `sections`, `perBeat`, `window` |
| `sources.json`, `shots.json`, `sheets/src_K.jpg` | sources.js | per source: band (letterbox crop), outro, cut threshold, overlays; per shot: start/end, motion, flags |
| `shots_q.json` | shots_q.py | per shot: faces, `faceH`, `size`, `u` (face centre 0–1), `subject` similarity, `quality`, sharpness, blockiness, noise, luma, `dups`, flags |
| `canvas.json` | canvas.js | aspect, `final` / `preview` size, `fps`, the crop it costs, `why`, the main source's quality, every candidate's score |
| `plan.json` | plan.js (then you) | music window, canvas, intensity, `look`, `slots[]` {start, dur, role, dir, shot, in, u, v, pan?, leak?, accent?, reuse?, overrides?, grade?} |
| `segments_<mode>.json` | prepare.js | per slot: the footage file (a direct remux of the original, or a segment under `<data>/media/tiktok/<job>/`), its offset, the cleaning used |
| `build_<mode>.json`, `review.json`, `review_sheet.jpg` | build.js, review.js | the clip report, auto-fixes, measured frames |
| `check.json`, `check_sheet.jpg`, `check/` | check.js | geometry and frame checks of the built timeline, the test render |
| `export_<mode>.json` | export.js | the file, the real output properties (size, fps, bitrate), wall time |
| `qc.json` (`qc_test.json`), `transitions_sheet.jpg`, `overview_sheet.jpg` | qc.js | checks of the rendered file |
| `timings.json` | every step | wall time per step, reported by qc.js |
| `config.json` (optional) | you | the job's own overrides of `config/defaults.json`, read by every step |

Analyses are cached by a key of the input files (size, mtime, first MB) and the arguments: re-running a step with the
same inputs returns at once (`--force` redoes it). prepare.js keeps every segment whose source window and filters
have not changed.

## Input separation

- `find-inputs.js` classifies uploads (music / reference / sources) and asks when unsure.
- `sources.js --reference f` (or `inputs.json`) refuses any source that **is** the reference — same path, or the
  same content under another name (size + hash of the first MB) — with exit code 3. prepare.js checks again before
  it cuts a single frame. The reference is only ever read by reference.js (style) and, for its length, by music.js.
- The edit's sound is the designated music only: every video clip has `volume: 0`.

## Canvas (canvas.js)

1. Each source's picture (inside its letterbox band) is weighted by its usable shot seconds; the biggest is the
   **main** source, which decides the size and the frame rate.
2. Candidates: `canvas.candidates` (9:16, 4:5, 1:1, 6:5, 5:4, 4:3, 16:9) plus the main source's native shape.
   Score = the share of the picture cropped away (weighted over all sources) + `refWeight` (0.35) · |log(A / A_ref)|.
   Shapes that crop more than `maxCrop` (35 %) are out unless nothing else is left.
3. Size: the main picture cropped to that shape — never upscaled, capped at `maxLongSide` (2160), raised to
   `minShortSide` (480) only for tiny sources (it adds no detail). Even dimensions (H.264).
4. Frame rate: sources.js measures the share of distinct frames (mpdecimate over up to 8 s mid-source), so a 60 fps
   file that repeats every frame counts as 30. The rate is snapped to 24 / 25 / 30 / 50 / 60 or the NTSC ones.
5. Overrides: `--aspect 9:16|native|…`, `--fps 30|source`, `--width`, or `canvas.aspect` / `canvas.fps` in config.

Examples (unit.js): a 1280² 60 fps source with a 1.2:1 reference → 1280×1280 @ 60; 1920×1080 @ 30 with a 9:16
reference → 1920×1080 @ 30 (9:16 would throw away 68 % of the picture); a 9:16 source with a 1:1 reference → 9:16.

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
- **Size classes** are face height / the height the canvas shows of the picture (any canvas shape): ECU > 0.55 > CU > 0.38 > MCU > 0.24 > M > 0.15 > MW > 0.08 > W.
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

Every move is a keyframed transform of **one** clip. Transitions that move the picture (slide, whip, zoom, spin,
wipe …) are never used between back-to-back shots: in the first V2 render they showed the black background. Only
`effects.safeTransitions` (flash, dip-black / dip-white, blur, and fade at the very ends) are allowed; build.js
removes any other and says so. Zooms are tamed (≤ 1.3×) to keep the source's detail.

| role | family | what it does |
|---|---|---|
| opening / intro | calm | slow (0.75–0.8×), gentle zoom, follows the face, never motion blur, no fade on frame 1 |
| hit / pulse | beat | settles on the beat, accelerates into the next |
| breakIn / dip | dip | through black (0.22–0.3 s) into slow motion |
| hold / drift | calm | slow motion with a slow push or a sideways camera drift |
| zoomThrough | zoom | holds, then rushes to 1.3× into the drop, blurred only during the rush |
| drop | impact | 0.3× → 1× punch-out from 1.18×, plus an adjustment layer: flash 340 % → 100 %, shake, RGB split |
| ramp / rampUp | ramp | 1.8× → 0.5× velocity ramp / 0.45× → 1.9× into the next cut (blurred as it speeds up) |
| whip | whip | a fast, motion-blurred push that settles sideways (a light leak on top) |
| slide | slide | the frame glides sideways as it settles (directional blur) |
| spinOut / spinIn | spin | −12° out of one shot, +12° into the next, scale pop, 360° shutter blur (gentler on wide or tall canvases) |
| punchIn / flashIn | flash | push in, white flash into an accent |
| zoomOut / reveal | zoom | a zoom-out entry that opens up the scene |
| outro | calm | slows down, fades with the music |

`dir` (±1, alternating) mirrors drifts and turns so moves don't all go one way. The planner never repeats a family
in two neighbouring slots and caps whips, slides, spins, flashes, dips and zoom-outs per 30 s
(`effects.max`, scaled 0.5 / 1 / 1.4 by the intensity).

**Layers above the shots** (build.js): V2 the look (grade, vignette, grain) · V3 light leaks (screen blend,
opacity 0.42, faded in and out, ≥ 6 s apart, cycling pink / warm / gold) · V4 accents (a 0.25 s shake + RGB split on
one beat per phrase) · V5 the drop hit · V6 lyrics, only when given. Pixel amounts scale with the canvas
(√(W·H) / 1280).

## Safe transform bounds (geometry.js)

FableCut draws a `fit:"cover"` clip at cover size × scale, centred at (W/2 + x, H/2 + y), turned about that centre.
For every frame of a clip — and, with motion blur, the sub-frames ±shutter/2 around it — geometry.js evaluates the
keyframes exactly as FableCut does (same easing), adds the travel of the clip's own shake and of every adjustment
layer's shake above it (amplitude a moves the frame up to 1.0·a across and 0.85·a down), and computes the scale at
which the picture still covers all four canvas corners. If the clip's scale falls short anywhere, build.js multiplies
its whole scale curve by the worst ratio (+0.5 %), so the move keeps its shape. check.js re-runs the same test on the
saved project (manual edits included) and also catches V1 gaps a frame instant falls into, fits that leave bars and
moving transitions. Clip starts and ends are both frame-quantized (an end 30 µs short of the next start once left a
frame with nothing under it).

## Enhancement (prepare.js)

- **Direct use first.** When a source needs no band crop and no cleaning (not blocky, not noisy, not heavily
  compressed), it is remuxed once with stream copy (`-c copy -movflags +faststart`) and every clip reads the
  original stream: native resolution, native frame rate, zero generation loss.
- **Otherwise one segment per slot**, cut from the original file with ±0.25 s of handles: crop the band → deblock
  (only when blockiness > 1.03) → hqdn3d medium (blocky or noisy shots) or light (heavily compressed sources, below
  0.06 bits per pixel) → CAS 0.15 (heavily compressed sources only) → lanczos **down** to cover the canvas (never up:
  FableCut's compositor scales) → H.264 CRF 8 (final) / 18 (preview), a keyframe every 10 frames. No fps filter:
  the native frame rate is kept.
- **Rejected filters.** In a side-by-side on 400 kb/s 576p TV rips, nlmeans looked waxy and was rejected. Strong
  sharpening and AI-style upscaling are not used: faces must stay natural.
- **Resampling is not enhancement.** It only fits the canvas and adds no detail. The real cure for a bad shot is to replace it.

## Grade

- **One look** on an adjustment layer (`grade.base`, the approved V2 look): natural skin, contrast 1.08 around a
  0.42 pivot, saturation 90, soft highlights (−20, roll-off 35), lifted shadows, a **subtle purple** in the shadows
  and highlights (lift R +0.006 / G −0.01 / B +0.02, gain R +0.01 / B +0.012, tint +4), muted greens, vignette 16, grain 4.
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

## Lessons from the Paparazzi edits (v1 → approved V2)

- **Don't force 9:16.** A square 1280² source cropped to 9:16 lost 44 % of its picture and was upscaled; on its own
  1:1 canvas at 60 fps the same footage looked far better. The reference's shape (1.2:1) only nudges the choice.
- **Don't shorten the song because scenes run out.** v1 was cut to 16 s for lack of scenes; V2 ran the reference's
  length (≈ 24 s) by reusing other moments of the best shots, spaced apart.
- **The drop is the bass kick, not the swell.** A bass swell rising into the drop made the analysis call it one beat
  early; music.js now settles the drop on the first beat whose bass reaches the held level.
- **Moving transitions show black.** whip / slide / zoom transitions between back-to-back clips exposed the
  background in the first V2 render. They were rebuilt as keyframed pushes on one clip: same feel, no black.
- **Zoom costs detail.** Heavily compressed sources (0.025 bits per pixel) fall apart above ~1.3×: zooms were tamed.
- **QC must know what is intentional.** A planned dip to black and the final fade were reported as "black frames",
  and every non-9:16 file as wrong. QC now reads the planned dark moments and the job's canvas.
- **Variety beats repetition.** One family of move after another reads as a pattern; V2 rotates families, mixes shot
  sizes and puts one accent per phrase instead of an effect on every beat.

## Performance (4 CPUs, no GPU; the Paparazzi job: 34 s source 1280² @ 60, 24 s edit)

| step | time |
|---|---|
| analysis, all steps | ≈ 50 s (cached afterwards: instant) |
| prepare | 33 segments, final, ≈ 3 min (direct sources: one remux, seconds) |
| build | < 1 s |
| review | ≈ 4–10 min (one compositor frame per shot; only regraded shots are grabbed again) |
| check | geometry instant; 16 risky frames ≈ 2–3 min; a 2 s test render ≈ 1 min |
| export | final 1280² @ 60 with motion blur ≈ 14.5 min for 24 s (measured: 871 s) |

Time savers: no full preview by default; cached analyses; prepare keeps unchanged segments; check.js renders only the
risky frames; `check.js --segment` renders 2 s instead of the edit.

**Partial re-rendering was investigated and is not implemented.** Splicing a re-rendered stretch into the approved
file needs (1) keyframes at both splice points — FableCut's delivery spec sets a maximum keyframe interval, but x264's
scene-cut detection adds keyframes wherever it likes and none is guaranteed where a change starts; (2) identical
stream parameters across two separate encodes — level, reference frames and the encoder's SEI can differ, and a
stream-copied concat of mismatched H.264 can play on desktop and fail on phones; (3) the audio, normalized to −14 LUFS
as one whole mix, would have to be re-measured anyway. A splice that fails only on some players is worse than a
slower render, so the skill re-renders the whole edit and saves time before that (analysis cache, segment cache,
geometry proof, risky-frame and short test renders) so that full renders are rarely repeated.

## Known limits / not verified

- **Speech.** Only fan-edit style sources (TV, film, compilations) were tested. Footage with speech is muted by design.
- **Faces.** If the subject is not human or not facing the camera, faces fail. Use `plan.js --no-faces` and pick by eye.
- **Subject identification** on dark, low-res footage is a soft signal: always check the review sheet.
- **Overlays.** Only static overlays are detected; the source's captions, emoji and stickers are detected only as `text` (glyph density).
- **Vertical framing** (`v`) is used only when the picture is taller than the canvas shows (e.g. a square source on a
  16:9 canvas); it follows the subject's face height. On the source's own shape there is nothing to move.
- **Spins on wide or tall canvases** cost zoom: a 12° turn needs cos + sin·(long/short) of extra scale. build.js
  gentles turns by the canvas's short/long ratio (≥ 0.55) and geometry.js adds the rest.
- **Several sources of different shapes** share one canvas: the main source keeps its pixels, the others are cropped
  (cover) to it. Mixed 16:9 and 9:16 footage always loses something; say so.
- **Intensity** comes from the reference's pace and flashes only; a calm reference with a hard-hitting song needs
  `--intensity high` by hand.
- **Black review frames.** The headless compositor occasionally returns a black frame for `fablecut_frame {time}`
  (a video not decoded yet). review.js retries those up to 3 times; the render itself is frame-exact.
- **Cut detection** misses some soft cuts (dissolves, cuts between similar frames) in fan-edit sources.
  qc.js catches the result: an unplanned cut inside a slot. The fix is a re-plan with `--avoid`.
- **Bars check (qc.js / detect.js).** A line is a bar when it is flat (std ≤ 3) black (98th-percentile luma < 14) and the content 2 lines further in is > 40.
  The edge must also be straight: at ≥ 18 % of the points along it, the picture just inside is > 12 levels brighter than the bar.
  On the test edit, real bars measured 0.22 and dark backgrounds 0.03–0.11, so the margin is thin.
  Look at `overview_sheet.jpg` when the check fires on a dark shot. Frames inside planned dips, flashes and the final
  fade, and frames darker than luma 20 overall, are not tested for bars (a fade is not a bar).
- **Review luma is a whole-frame mean.** A well-lit face on a dark background reads as "dark" and gets brightened.
  The balance pass is damped and capped (±1.8 stops), but check the opening on the review sheet.
- **Untested.** Rhythm and tempo outside 70–180 BPM, songs without a clear bass break, and references longer than 60 s.
- **Audio.** The reference's own sound is not used. Separating music from speech is not supported.
