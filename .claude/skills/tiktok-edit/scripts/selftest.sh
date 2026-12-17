#!/usr/bin/env bash
# Self-test with SYNTHETIC media only (no private files needed): a 128 BPM click track with a bass break
# and a drop (once plainly, once with a bass swell the beat before it), and a test video with hard cuts every
# 1.5 s plus a static end card. Checks that the music grid, the drop (not the swell), the cuts and the outro
# are found, that the reference can never be used as a source, then runs unit.js (canvas choice for several
# shapes and frame rates, safe transform bounds, bar / corner detection). ~10 s. Usage: bash selftest.sh [--e2e]  (--e2e adds real renders, ~1 min, needs Chrome + ffmpeg)
set -euo pipefail
cd "$(dirname "$0")"
T=$(mktemp -d "${TMPDIR:-/tmp}/tt-selftest.XXXX")
trap 'rm -rf "$T"' EXIT
export FABLECUT_DATA_DIR="$T/data"; mkdir -p "$FABLECUT_DATA_DIR"
BPM=128; P=$(python3 -c "print(60/$BPM)")
# music: kick on every beat (sine 55 Hz bursts) for 8 beats, hats only for 8 beats (the break), kick + bass from beat 16 (the drop)
python3 - "$T/music.wav" "$P" "$T/swell.wav" <<'EOF'
import sys, wave, struct, math
out, p, out2 = sys.argv[1], float(sys.argv[2]), sys.argv[3]; sr = 44100; n = int(sr * p * 32)
buf = [0.0] * n
for k in range(32):
    s = int(k * p * sr)
    for i in range(int(0.012 * sr)):                         # hi-hat click on every beat
        if s + i < n: buf[s + i] += 0.25 * math.sin(i * 1.9) * (1 - i / (0.012 * sr))
    if k < 8 or k >= 16:
        for i in range(int(0.18 * sr)):                      # kick
            if s + i < n: buf[s + i] += 0.8 * math.sin(2 * math.pi * 55 * i / sr) * math.exp(-i / (0.06 * sr))
    if k >= 16:
        for i in range(int(p * sr)):                         # sustained bass after the drop
            if s + i < n: buf[s + i] += 0.35 * math.sin(2 * math.pi * 49 * i / sr)
def save(path, b):
    with wave.open(path, "w") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
        w.writeframes(b"".join(struct.pack("<h", max(-32767, min(32767, int(v * 20000)))) for v in b))
save(out, buf)
# the same track with a bass swell rising through beat 15: a naive onset detector calls the drop one beat early
s15 = int(15 * p * sr)
for i in range(int(p * sr)):
    buf[s15 + i] += 0.3 * (i / (p * sr)) ** 2 * math.sin(2 * math.pi * 49 * i / sr)
save(out2, buf)
EOF
ffmpeg -v error -i "$T/music.wav" -c:a aac -b:a 128k "$T/music.m4a"
ffmpeg -v error -i "$T/swell.wav" -c:a aac -b:a 128k "$T/swell.m4a"
# video: 6 different test patterns × 1.5 s, then a 2 s static end card
ARGS=(); for g in "testsrc2=s=640x360:r=30" "smptehdbars=s=640x360:r=30" "mandelbrot=s=640x360:r=30" "rgbtestsrc=s=640x360:r=30" "testsrc=s=640x360:r=30,negate" "color=c=orange:s=640x360:r=30,drawgrid=w=80:h=80:t=6:c=blue"; do ARGS+=(-f lavfi -t 1.5 -i "$g"); done
ARGS+=(-f lavfi -t 2 -i "color=c=black:s=640x360:r=30,drawtext=text=FOLLOW:fontsize=60:fontcolor=white:x=(w-tw)/2:y=(h-th)/2")
ffmpeg -v error "${ARGS[@]}" -filter_complex "concat=n=7:v=1:a=0" -pix_fmt yuv420p "$T/src.mp4"

fail=0
node music.js "$T/music.m4a" --job st >/dev/null
node -e '
const m = require(process.argv[1]); let ok = true;
const chk = (c, s) => { console.log((c ? "ok   " : "FAIL ") + s); ok = ok && c; };
chk(Math.abs(m.bpm - 128) < 1.5, `bpm ${m.bpm} (128)`);
chk(m.drop && Math.abs(m.drop.t - 16 * 60 / 128) < 0.08, `drop ${m.drop && m.drop.t} (${(16 * 60 / 128).toFixed(3)})`);
process.exit(ok ? 0 : 1);' "$FABLECUT_DATA_DIR/analysis/tiktok/st/music.json" || fail=1
node music.js "$T/swell.m4a" --job st2 >/dev/null
node -e '
const m = require(process.argv[1]), want = 16 * 60 / 128;
const ok = m.drop && Math.abs(m.drop.t - want) < 0.08;
console.log((ok ? "ok   " : "FAIL ") + `drop after a bass swell ${m.drop && m.drop.t} (${want.toFixed(3)}, not the swell a beat earlier)`);
process.exit(ok ? 0 : 1);' "$FABLECUT_DATA_DIR/analysis/tiktok/st2/music.json" || fail=1
node sources.js "$T/src.mp4" --job st >/dev/null
node -e '
const s = require(process.argv[1])[0], cuts = require(process.argv[2]).map((x) => x.start).filter((t) => t > 0); let ok = true;
const chk = (c, t) => { console.log((c ? "ok   " : "FAIL ") + t); ok = ok && c; };
const want = [1.5, 3, 4.5, 6, 7.5];
chk(want.every((w) => cuts.some((c) => Math.abs(c - w) < 0.07)), `cuts ${cuts.map((c) => c.toFixed(2)).join(" ")} (1.5 … 7.5)`);
chk(s.outro && Math.abs(s.outro.at - 9) < 0.15, `outro ${s.outro && s.outro.at} (9.0)`);
process.exit(ok ? 0 : 1);' "$FABLECUT_DATA_DIR/analysis/tiktok/st/sources.json" "$FABLECUT_DATA_DIR/analysis/tiktok/st/shots.json" || fail=1
# input separation: the reference video may never become a source
cp "$T/src.mp4" "$T/ref-copy.mp4"
set +e; node sources.js "$T/src.mp4" --job st3 --reference "$T/ref-copy.mp4" >/dev/null 2>&1; rc=$?; set -e
if [ $rc = 3 ]; then echo "ok   the reference (same content, another name) is refused as a source"; else echo "FAIL the reference was accepted as a source (exit $rc)"; fail=1; fi
node unit.js || fail=1
# --e2e: three short real renders (9:16 @30, 16:9 @60, 1:1 @60) on a private server, every frame checked
if [ "${1:-}" = "--e2e" ]; then node e2e.js || fail=1; fi
[ $fail = 0 ] && echo "selftest: PASSED" || { echo "selftest: FAILED"; exit 1; }
