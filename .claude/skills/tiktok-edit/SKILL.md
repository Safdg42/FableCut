---
name: tiktok-edit
description: Make a vertical TikTok / Reels / Shorts fan edit (character edit, velocity edit, montage) from uploaded source videos, a music track and a reference edit, with FableCut. It analyses the reference's style, the music's beat grid and drop, and every shot of the sources (sharpness, compression, exposure, faces, framing, duplicates, outros, watermarks). It then plans beat-synced cuts with speed ramps, zooms, spins, flashes and a drop hit, enhances the chosen segments, grades them to one look, checks every shot and transition, and renders a 1080x1920 MP4. Use when the user uploads clips + a song (+ an example edit) and asks for an edit "like this", a "TikTok edit", a "velocity edit" or `/tiktok-edit`.
---

# tiktok-edit — an autonomous, beat-synced vertical edit

Everything runs on the CPU with free tools: FableCut (this repo), ffmpeg, Node, and OpenCV's YuNet/SFace face
models. Paid APIs are never needed. The scripts do the measuring and the mechanical work. **You** make the
creative calls and **look** at every sheet they produce: a plan is a draft until you have seen it.

- **Talk to the user in Ukrainian** (the project owner's standing instruction). Be brief; they are on an iPhone.
- **Never commit media.** Uploads, music, segments, renders and analyses are private. They live in `media/`,
  `analysis/` and `exports/` (all gitignored) or in `$FABLECUT_DATA_DIR`. Never `git add` them.
- Deeper notes: [reference.md](reference.md) covers techniques, lessons from past edits, limits and tuning.

Scripts are in `.claude/skills/tiktok-edit/scripts/`; run them from there (`cd` once). Each takes `--job <name>`:
every file of one edit goes to `<data>/analysis/tiktok/<job>/` (`<data>` = `$FABLECUT_DATA_DIR`, else the repo).
Pick a short job name per edit (e.g. the song's name) and use it everywhere.

## 0. Setup (each fresh cloud session, ~10 s, idempotent)

```bash
bash setup.sh        # checks node/ffmpeg/python, makes ~/.cache/tiktok-edit/venv (opencv, numpy), downloads YuNet + SFace
bash selftest.sh     # optional: synthetic music + video, checks beat grid, drop, cuts, outro (~5 s)
```
`PY=~/.cache/tiktok-edit/venv/bin/python` below. The FableCut server starts on its own when a script needs it.

## 1. Inputs: music, reference, sources

Take the roles from the user's message when it names them. Otherwise:
```bash
node find-inputs.js --job J          # newest upload batch in ~/.claude/uploads/, deduplicated, classified
```
On any `AMBIGUOUS:` line, ask with **AskUserQuestion** and list the candidates by their original names. Don't guess
which video is the reference. Override with `--music f --reference f --sources f,f`.

## 2. Analyse (≈ 1–2 min in total)

```bash
node reference.js <ref.mp4> --job J            # style: pacing, cuts, transitions, grade, outro (excluded)
node music.js <music> --job J [--target 18]    # BPM, verified beat grid, bass hits, breaks, the drop, window
node sources.js <src1> <src2> … --job J        # shots, letterbox band, outro/end card, flags, contact sheets
$PY shots_q.py <data>/analysis/tiktok/J        # faces, size class, sharpness, blockiness, subject, duplicates, watermarks
```
Then **look** before planning:
- Open `sheets/reference.jpg`. Note the reference's pace, the moves it uses, the mood of its grade and where its
  outro starts (`reference.json → outro`; fix it with `--outro-at <s>`).
- Read `music.json`. Check `grid.score` (≥ 0.55 is good), `warnings`, `drop.t` and `window`. If the grid is weak,
  re-run with `--bpm <n>`. If the drop is wrong, use `--from` (or edit plan.json later).
- Open every `sheets/src_<K>.jpg`. Confirm each source's outro / credits are cut off (`--outro-at K=sec` otherwise).
- In `shots_q.json`, check the subject cluster (`subject: anchor …` in the log). If the anchor is the wrong person,
  re-run with `--subject <shotId of a clear frame of the right person>`.

## 3. Plan

```bash
node plan.js --job J [--target 18] [--avoid B13,C4] [--exclude-source A]
```
The plan cuts on the beat. It holds slow intro shots until the bass enters, cuts to bass hits, dips to black in a
break, zooms through into the drop, slams the drop (flash + shake + RGB split), then runs ramp, spin and flash phrases and fades out.
For each slot it picks the best unused shot:
- sharp, well exposed, clean, the subject's face;
- **medium / waist-up over close-ups**, with close-ups only on accent roles;
- never two copies of one scene, never neighbouring shots back to back.

Read the printed table. `WARNING`s mean something needs you. Edit `plan.json` freely: `slots[].shot / in / u / role / overrides`,
`look`. Then re-run the later steps with `plan.js --keep` (or don't re-run plan.js at all).

## 4. Build the preview and review it (the loop)

```bash
node prepare.js --job J --mode preview     # per-slot segments: band crop, adaptive deblock/denoise, CAS, lanczos to cover
node build.js   --job J --mode preview     # FableCut project "TikTok — J": clips, keys, transitions, look, drop hit, music
node review.js  --job J                    # graded frame per shot from FableCut, auto-balances exposure/cast, review_sheet.jpg
```
**Open `review_sheet.jpg` and inspect every shot.** Reject and fix:
- wrong person or a crowd;
- an extreme close-up where a medium shot belongs, or a cut-off head or chin;
- soft or blocky frames;
- bars or edges, a watermark or text in frame;
- a shot that repeats another;
- a dark or odd-coloured shot that the balance could not save (`WARNING slot …`);
- a dull first frame. The opening must show a face clearly from frame 1.

Fix it in plan.json (swap `shot`, nudge `in`, set `u` = the horizontal centre 0–1, change `role`), or use `--avoid` and re-plan.
Then prepare → build → review again. The `AUTO-FIX` lines from build.js are corrections it already applied
(framing moved away from an edge or a watermark, a pan limited, an in-point kept inside its shot).

## 5. Render the preview and QC it

```bash
node export.js --job J --mode preview      # 720x1280@30, ~2–3 min → exports/tiktok-J-preview.mp4
node qc.js ../../../../exports/tiktok-J-preview.mp4 --job J
```
QC checks the file: format, length, every planned cut (±2 frames), no unplanned cut inside a shot, black edges,
black frames, the drop flash on the beat, and loudness (−14 LUFS, ≤ −1 dBTP). It also writes
`transitions_sheet.jpg` (±2 frames round every cut) and `overview_sheet.jpg` (every 0.5 s).
**Open both sheets.** Fix every `FAIL` and anything that looks wrong:
- QC prints a `fix:` line with the shots to `--avoid` (for example, a source window that runs into the next shot).
- Add the shots that review.js warned about.
- Re-plan, rebuild and re-render the preview until QC passes.

## 6. Final render and delivery (default)

```bash
node prepare.js --job J --mode final && node build.js --job J --mode final   # 1080x1920, motion blur on moving shots
node review.js --job J --mode final --no-balance                             # sheet only; plan grades are kept
node export.js --job J --mode final        # H.264 CRF 17 slow, AAC 320k, −14 LUFS; ~7 min → exports/tiktok-J-final.mp4
node qc.js ../../../../exports/tiktok-J-final.mp4 --job J
```
Long renders: run `export.js` in the background and wait for it. Don't poll in a tight loop.
Deliver the MP4 with **SendUserFile** (status `normal`, display `render`). Also send the preview first if the user wants a quick look.
Report in Ukrainian, briefly: which shots, BPM and drop, what QC checked, and anything you could not fix.
Keep the previous version's file when re-rendering (use `--name` with a version suffix).

## When the user gives feedback

Map it onto the plan, change only what they asked, and keep the rest (timeline, sync, framing):
- "too zoomed" → wider shots, `overrides.scale`;
- "too yellow" → `look.temp` / `look.saturation`;
- "the opening is blurry" → swap the opening shot for a sharper one;
- "more energy" → more 1-beat slots after the drop.
Then rebuild, review and export.
