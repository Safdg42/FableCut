---
name: tiktok-edit
description: Make a TikTok / Reels / Shorts fan edit (character edit, velocity edit, montage) from uploaded source videos, a music track and a reference edit, with FableCut. It analyses the reference's style, the music's beat grid and drop, and every shot of the sources (sharpness, compression, exposure, faces, framing, duplicates, outros, watermarks). It picks the canvas from the footage (any aspect — 9:16, 4:5, 1:1, 6:5, 16:9 … — at the source's native resolution and frame rate), plans beat-synced cuts with velocity ramps, camera moves, spins, zooms, flashes, light leaks and a drop hit, grades to one look, proves every frame free of black edges, and renders the final MP4 directly. Use when the user uploads clips + a song (+ an example edit) and asks for an edit "like this", a "TikTok edit", a "velocity edit" or `/tiktok-edit`.
---

# tiktok-edit 2.0 — an autonomous, beat-synced edit on the footage's own canvas

Everything runs on the CPU with free tools: FableCut (this repo), ffmpeg, Node, and OpenCV's YuNet/SFace face
models. Paid APIs are never needed. The scripts do the measuring and the mechanical work. **You** make the
creative calls and **look** at every sheet they produce: a plan is a draft until you have seen it.

- **Talk to the user in Ukrainian** (the project owner's standing instruction). Be brief; they are on an iPhone.
- **Never commit media.** Uploads, music, segments, renders and analyses are private. They live in `media/`,
  `analysis/` and `exports/` (all gitignored) or in `$FABLECUT_DATA_DIR`. Never `git add` them.
- Deeper notes: [reference.md](reference.md) covers techniques, lessons from past edits, limits and tuning.

**The rules of 2.0** (what the approved edits taught):
1. **Strict input separation.** The reference is analysed for *style only* (pace, moves, grade, length). Its
   pictures, sound, captions and overlays never reach the edit — sources.js and prepare.js refuse it as a source,
   even renamed. The edit's sound is only the music the user designated; the sources are muted.
2. **The footage decides the canvas.** No forced 9:16: canvas.js keeps the shape that crops the least of the
   source picture (nudged toward the reference's shape), at the source's own resolution (never upscaled) and its
   real frame rate (a 60 fps file is 60 only if its frames are really distinct).
3. **Minimal processing.** A clean source is used directly (stream copy). Cleaning only where measured
   (blocky → deblock, noisy → denoise, heavily compressed → a light denoise + CAS). Zooms stay ≤ 1.3×.
4. **No black edge, ever.** Only picture-safe transitions (flash, dip, blur, fade at the ends); every other move is
   keyframed on one clip, and build.js raises each clip's scale just enough to cover its rotation, drift, motion
   blur and every shake above it — check.js proves it frame by frame before anything is rendered.
5. **Final render directly.** No full preview unless the user asks for one; a complex transition is checked with
   rendered frames and a 2 s test render.
6. **Clean video.** No text or lyrics unless the user gives lyrics or timed subtitles.

Scripts are in `.claude/skills/tiktok-edit/scripts/`; run them from there (`cd` once). Each takes `--job <name>`:
every file of one edit goes to `<data>/analysis/tiktok/<job>/` (`<data>` = `$FABLECUT_DATA_DIR`, else the repo).
Pick a short job name per edit (e.g. the song's name) and use it everywhere. A `<job>/config.json` (same keys as
`config/defaults.json`) is read by every step: put the job's own overrides there.

## 0. Setup (each fresh cloud session, ~10 s, idempotent)

```bash
bash setup.sh        # checks node/ffmpeg/python, makes ~/.cache/tiktok-edit/venv (opencv, numpy), downloads YuNet + SFace
bash selftest.sh     # optional, ~10 s: synthetic music + video + unit tests (canvas for several shapes / fps,
                     # transform bounds, bar / corner detection); --e2e adds 3 real renders (9:16@30, 16:9@60, 1:1@60)
```
`PY=~/.cache/tiktok-edit/venv/bin/python` below. The FableCut server starts on its own when a script needs it.

## 1. Inputs: music, reference, sources

Take the roles from the user's message when it names them. Otherwise:
```bash
node find-inputs.js --job J          # newest upload batch in ~/.claude/uploads/, deduplicated, classified
```
On any `AMBIGUOUS:` line, ask with **AskUserQuestion** and list the candidates by their original names. Don't guess
which video is the reference. Override with `--music f --reference f --sources f,f`. A reference that also appears
among the sources (the same file under another name) is refused with exit code 3: ask the user.

## 2. Analyse (≈ 1 min; cached — a re-run with the same inputs is instant, `--force` redoes it)

```bash
node reference.js <ref.mp4> --job J            # style: pacing, cuts, transitions, grade, intensity, shape, outro (excluded)
node music.js <music> --job J [--target 24]    # BPM, verified beat grid, bass hits, breaks, the drop, lulls / peaks, window
node sources.js <src1> <src2> … --job J        # shots, band, outro, flags, quality (bits/pixel, real fps), contact sheets
node canvas.js --job J [--aspect 4:5] [--fps 30] # the canvas: aspect, size, fps — and why
$PY shots_q.py <data>/analysis/tiktok/J        # faces, size class (of what the canvas shows), sharpness, blockiness, subject, duplicates, watermarks
```
Then **look** before planning:
- Open `sheets/reference.jpg`. Note the reference's pace, the moves it uses, the mood of its grade and where its
  outro starts (`reference.json → outro`; fix it with `--outro-at <s>`). `intensity` (low / medium / high) scales
  how many effects the plan uses.
- Read `music.json`. Check `grid.score` (≥ 0.55 is good), `warnings`, `drop.t` and `window`. If the grid is weak,
  re-run with `--bpm <n>`. A drop "settled" from a swell (`drop.settledFrom`) is the bass hit itself, as it should be.
  The window defaults to the reference's length (without its outro), on whole bars: a short source is no reason to
  cut the song short — the plan reuses other moments of the best shots instead.
- Read the `canvas:` line. It says which aspect keeps the most of the footage and why; a source flagged
  `HEAVILY COMPRESSED` limits detail whatever the edit does — say so to the user. Override only for a reason
  (the user asked for 9:16, or several sources disagree).
- Open every `sheets/src_<K>.jpg`. Confirm each source's outro / credits are cut off (`--outro-at K=sec` otherwise).
- In `shots_q.json`, check the subject cluster (`subject: anchor …` in the log). If the anchor is the wrong person,
  re-run with `--subject <shotId of a clear frame of the right person>`.

## 3. Plan

```bash
node plan.js --job J [--target 24] [--avoid B13,C4] [--exclude-source A]
```
The plan cuts on the beat and follows the music's structure: slow intro shots until the bass enters, a zoom-through
into the drop, the drop slam (flash + shake + RGB split), then 8-beat phrases whose rhythm follows the song (lulls
hold longer shots, peaks cut faster), and an outro that slows and fades. Moves rotate through families — velocity
ramps, whip-style pushes, directional slides, spins across a cut, flashes, zoom-outs, drifts — never the same family
twice in a row, capped per 30 s by the reference's intensity. One accent per phrase (shake + RGB split on the beat),
light leaks spaced out on whip / zoom-out entries, alternating directions.
For each slot it picks the best unused shot:
- sharp, well exposed, clean, the subject's face;
- **medium / waist-up over close-ups**, alternating sizes, with close-ups only on accent roles;
- never two copies of one scene, never neighbouring shots back to back;
- when the scenes run out, another moment of a good shot (never overlapping, ≥ 5 slots apart); when even that
  fails, a slower version of the move (it needs less footage). Every such fallback is printed as a `WARNING`.

Read the printed table. `WARNING`s mean something needs you. Edit `plan.json` freely: `slots[].shot / in / u / v /
role / dir / overrides / leak / accent`, `look`. Then re-run the later steps (don't re-run plan.js, or use `--keep`).

## 4. Build, review, check (no rendering of the whole edit yet)

```bash
node prepare.js --job J        # footage for every slot: DIRECT (the original stream, remuxed) when it needs no
                               # cleaning, else a segment cut from the original with only the cleaning it measured
node build.js   --job J        # FableCut project "TikTok — J" on the job's canvas: shots, keys, safe transitions,
                               # look, light leaks, accents, drop hit, music; every clip made edge-safe [--lyrics f]
node review.js  --job J        # one graded frame per shot from FableCut, auto-balances exposure / cast, review_sheet.jpg
node check.js   --job J        # every frame's geometry (analytic) + the risky moments rendered and scanned
```
**Open `review_sheet.jpg` and inspect every shot.** Reject and fix:
- wrong person or a crowd;
- an extreme close-up where a medium shot belongs, or a cut-off head or chin;
- soft or blocky frames;
- a watermark or text in frame;
- a shot that repeats another too soon;
- a dark or odd-coloured shot that the balance could not save (`WARNING slot …`);
- a dull first frame. The opening must show a face clearly from frame 1.

Fix it in plan.json (swap `shot`, nudge `in`, set `u` / `v` = the centre 0–1, change `role`), or use `--avoid` and
re-plan. Then prepare → build → review again (prepare reuses what it already made). The `AUTO-FIX` lines from
build.js are corrections it already applied (scale raised to cover a turn or a shake, a moving transition removed,
framing moved away from an edge or a watermark, an in-point kept inside its shot).

**Open `check_sheet.jpg`** (the risky moments: either side of every spin / whip / flash cut, rotation and shake
peaks, the tightest moment of each shot). `check.js` FAILs on any exposed edge or corner, a gap between shots, a
moving transition or a fit that leaves bars. For a transition you are unsure of, render just that stretch:
`node check.js --job J --segment 8.2-10.2` (≈ 1 min for 2 s at 1280², `exports/tiktok-J-test-…mp4`), look at it,
and run `node qc.js --job J --mode test` on it.

## 5. Final render, QC and delivery

```bash
node export.js --job J         # canvas size and fps, H.264 CRF 16 slow, AAC 320k, −14 LUFS / −1 dBTP → exports/tiktok-J-final.mp4
node qc.js     --job J         # checks the file export.js just wrote
```
A preview (half size) only when the user asks for one: `build.js --mode preview`, `export.js --mode preview`.
Long renders: run `export.js` in the background and wait for the notification; don't poll in a tight loop.

QC checks the file for any aspect and frame rate: size and fps against the canvas, length, bitrate, every planned
cut (±2 frames), no unplanned cut inside a shot, black bars (flat black strips with a straight edge — dark scenes,
vignettes and fades are not bars), exposed corners, black frames outside the planned dips / flashes / final fade, the
drop flash on the beat, loudness (−14 LUFS, ≤ −1 dBTP), and it lists the processing time of every step. It writes
`transitions_sheet.jpg` (±2 frames round every cut) and `overview_sheet.jpg` (every 0.5 s). **Open both.** Fix every
`FAIL` (QC prints a `fix:` line with shots to `--avoid`) and re-render.

Deliver the MP4 with **SendUserFile** (status `normal`, display `render`). Report in Ukrainian, briefly: the canvas
and why (aspect, resolution, fps), BPM and drop, what QC checked, the real output properties (size, fps, bitrate,
loudness), the processing time, and anything you could not fix. Keep the previous version's file when re-rendering
(`export.js --name tiktok-J-v3`).

## Lyrics (only when the user provides them)

`node build.js --job J --lyrics lyrics.lrc` (or `.srt` / `.vtt`). Times are in **song** seconds: they are shifted by
the music window's start, clipped to the edit and placed as caption clips on V6 (style `text.style`, default
`minimal`). Without lyrics from the user there is no text at all.

## When the user gives feedback

Map it onto the plan, change only what they asked, and keep the rest (timeline, sync, framing):
- "too zoomed" → wider shots, `overrides.scale`, or a calmer role;
- "too yellow" / "more purple" → `look.temp` / `look.tint` / `look.lift`;
- "the opening is blurry" → swap the opening shot for a sharper one;
- "more energy" → more 1-beat slots, a `high` intensity (`config.json: effects.intensity`);
- "another shape" → `canvas.js --aspect 9:16`, then prepare → build → check → export.
Then rebuild, review, check and export. Don't re-render an approved edit unless something in it changes.
