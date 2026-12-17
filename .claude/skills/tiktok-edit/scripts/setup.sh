#!/usr/bin/env bash
# Restore everything the tiktok-edit skill needs in a fresh (CPU-only) cloud session. Idempotent; ~1 min first time.
#   bash .claude/skills/tiktok-edit/scripts/setup.sh
# Installs nothing system-wide: a Python venv + the YuNet face model go to $TT_CACHE (default ~/.cache/tiktok-edit).
set -euo pipefail
CACHE="${TT_CACHE:-$HOME/.cache/tiktok-edit}"
mkdir -p "$CACHE/models"
ok=1
for t in node ffmpeg ffprobe python3; do
  if command -v "$t" >/dev/null; then echo "ok  $t: $($t -version 2>/dev/null | head -1 || $t --version | head -1)"; else echo "MISSING $t"; ok=0; fi
done
FL="$(ffmpeg -hide_banner -filters 2>/dev/null)"; EN="$(ffmpeg -hide_banner -encoders 2>/dev/null)"
[ "$(grep -cE " (deblock|cas|hqdn3d) " <<<"$FL")" -ge 3 ] && echo "ok  ffmpeg filters deblock/hqdn3d/cas" || echo "WARN ffmpeg lacks deblock/cas: enhancement falls back to hqdn3d+unsharp"
grep -q libx264 <<<"$EN" && echo "ok  libx264" || { echo "MISSING libx264"; ok=0; }
B=""; for c in "${FABLECUT_CHROME:-}" /opt/pw-browsers/chromium /usr/bin/google-chrome /usr/bin/chromium; do [ -n "$c" ] && [ -e "$c" ] && B="$c" && break; done
[ -n "$B" ] && echo "ok  browser for headless export: $B" || echo "WARN no Chrome/Chromium found: FableCut export needs one (set FABLECUT_CHROME)"
# Python venv with OpenCV (YuNet face detection lives in opencv ≥ 4.8)
if [ ! -x "$CACHE/venv/bin/python" ]; then python3 -m venv "$CACHE/venv"; fi
"$CACHE/venv/bin/python" -c "import cv2, numpy" 2>/dev/null || "$CACHE/venv/bin/pip" install -q --disable-pip-version-check opencv-python-headless numpy
"$CACHE/venv/bin/python" -c "import cv2; assert hasattr(cv2, 'FaceDetectorYN'); print('ok  opencv', cv2.__version__)"
# YuNet (Apache-2.0, OpenCV Zoo). github.com/raw may answer with a JSON error behind proxies: use the LFS media host.
M="$CACHE/models/face_detection_yunet_2023mar.onnx"
if [ ! -s "$M" ] || [ "$(stat -c %s "$M")" -lt 200000 ]; then
  for u in https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx \
           https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx; do
    curl -fsSL "$u" -o "$M.part" && [ "$(stat -c %s "$M.part")" -gt 200000 ] && mv "$M.part" "$M" && break || rm -f "$M.part"
  done
fi
# SFace (Apache-2.0, OpenCV Zoo): face embeddings, so the edit stays on ONE subject (other actors are flagged)
F="$CACHE/models/face_recognition_sface_2021dec.onnx"
if [ ! -s "$F" ] || [ "$(stat -c %s "$F")" -lt 1000000 ]; then
  curl -fsSL https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/face_recognition_sface/face_recognition_sface_2021dec.onnx -o "$F.part" \
    && [ "$(stat -c %s "$F.part")" -gt 1000000 ] && mv "$F.part" "$F" || { rm -f "$F.part"; echo "WARN SFace model not downloaded: subject matching off"; }
fi
[ -s "$F" ] && echo "ok  SFace model ($(stat -c %s "$F") bytes)"
[ -s "$M" ] && echo "ok  YuNet model ($(stat -c %s "$M") bytes)" || { echo "MISSING YuNet model — shot sizes will be unknown"; ok=0; }
echo "PY=$CACHE/venv/bin/python"
[ $ok = 1 ] && echo "setup: READY" || { echo "setup: INCOMPLETE (see MISSING above)"; exit 1; }
