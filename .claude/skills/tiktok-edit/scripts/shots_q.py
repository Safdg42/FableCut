#!/usr/bin/env python3
"""Per-shot visual quality + framing, one decode pass per source (CPU only).

  python shots_q.py <job_dir> [--model yunet.onnx]

Reads <job>/sources.json + shots.json, writes <job>/shots_q.json and adds `overlays`
(burned-in watermarks / logos: static high-edge regions near the frame edges) to sources.json.

Per shot: YuNet face size (fraction of the height the job's canvas shows: canvas.json, any aspect) → shot size class, face centre u/v
(fractions of the picture band), face top (headroom); sharpness (Laplacian variance of the face
normalised to 128 px, else of the frame), 8x8 blockiness, noise, luma, saturation, colour cast,
motion, a text-likeness score (credits / title cards) and a 0..1 quality score.
"""
import json, os, subprocess, sys
import numpy as np
import cv2

job = sys.argv[1]
model = None
if "--model" in sys.argv:
    model = sys.argv[sys.argv.index("--model") + 1]
else:
    model = os.path.join(os.environ.get("TT_CACHE", os.path.expanduser("~/.cache/tiktok-edit")), "models", "face_detection_yunet_2023mar.onnx")
cfg = json.load(open(os.path.join(os.path.dirname(__file__), "..", "config", "defaults.json")))
SIZE = cfg["shots"]["sizeClass"]
sources = json.load(open(os.path.join(job, "sources.json")))
_cv = os.path.join(job, "canvas.json")
ASPECT = json.load(open(_cv))["ratio"] if os.path.exists(_cv) else None   # None: the picture's own shape (no crop)
shots = json.load(open(os.path.join(job, "shots.json")))
yn = cv2.FaceDetectorYN.create(model, "", (320, 320), 0.6) if os.path.exists(model) else None
sface_path = os.path.join(os.path.dirname(model), "face_recognition_sface_2021dec.onnx")
sf = cv2.FaceRecognizerSF.create(sface_path, "") if os.path.exists(sface_path) else None
subject = sys.argv[sys.argv.index("--subject") + 1] if "--subject" in sys.argv else None
if yn is None:
    print("WARNING: YuNet model missing (run setup.sh) — shot sizes fall back to 'unknown'", file=sys.stderr)
FPS = 5


def frames(src, end):
    """stream BGR frames of the picture band at FPS: yields (t, frame)"""
    b = src.get("band")
    w, h = (b["w"], b["h"]) if b else (src["info"]["video"]["width"], src["info"]["video"]["height"])
    vf = (f"crop={b['w']}:{b['h']}:{b['x']}:{b['y']}," if b else "") + f"fps={FPS}"
    p = subprocess.Popen(["ffmpeg", "-v", "error", "-nostdin", "-i", src["file"], "-t", str(end), "-vf", vf,
                          "-pix_fmt", "bgr24", "-f", "rawvideo", "-"], stdout=subprocess.PIPE)
    n, size = 0, w * h * 3
    while True:
        buf = p.stdout.read(size)
        if len(buf) < size:
            break
        yield n / FPS, np.frombuffer(buf, np.uint8).reshape(h, w, 3)
        n += 1
    p.wait()


def block(g, ox, oy):
    """mean |diff| across 8-px block edges / mean |diff| elsewhere (>1.03 = visible blocking)"""
    dx = np.abs(np.diff(g, axis=1))
    cols = np.arange(dx.shape[1])
    edge = ((cols + ox) % 8) == 7
    return float(dx[:, edge].mean() / (dx[:, ~edge].mean() + 1e-6))


def faces(img):
    """up to 3 largest faces: [{x,y,w,h (px), emb (SFace, unit) or None}]"""
    if yn is None:
        return []
    H, W = img.shape[:2]
    yn.setInputSize((W, H))
    _, f = yn.detect(cv2.convertScaleAbs(img, alpha=1.8, beta=15))   # brightened: dark TV footage hides faces
    if f is None or not len(f):
        return []
    res = []
    for row in sorted(f, key=lambda r: -r[2] * r[3])[:3]:
        x, y, w, h = [float(v) for v in row[:4]]
        emb = None
        if sf is not None and h > 24:
            try:
                emb = sf.feature(sf.alignCrop(img, row)).flatten()
                emb = emb / (np.linalg.norm(emb) + 1e-9)
            except cv2.error:
                emb = None
        res.append({"x": x, "y": y, "w": w, "h": h, "emb": emb})
    return res


def text_score(g):
    e = cv2.Canny(g, 80, 200)
    n, _, st, _ = cv2.connectedComponentsWithStats(cv2.dilate(e, np.ones((2, 2), np.uint8)))
    H = g.shape[0]
    hs = st[1:, 3]; ws = st[1:, 2]
    glyph = ((hs > 0.012 * H) & (hs < 0.06 * H) & (ws < hs * 2.5)).sum()
    return int(glyph)


out, allobs = [], []
for src in sources:
    key = src["key"]
    end = (src.get("outro") or {}).get("at") or src["info"]["duration"]
    mine = [s for s in shots if s["src"] == key]
    want = {}
    for s in mine:
        if "short" in s["flags"] or "black" in s["flags"]:
            continue
        d = s["end"] - s["start"]
        for k in range(5):
            want.setdefault(round((s["start"] + 0.1 + (d - 0.2) * k / 4) * FPS), []).append(s["id"])
    b = src.get("band") or {}
    ox, oy = b.get("x", 0), b.get("y", 0)
    obs = {}
    edges_acc = []          # for overlay detection: Sobel magnitude of ~40 frames spread over the source
    every = max(1, int(end * FPS / 40))
    prev = None
    for t, img in frames(src, end):
        n = round(t * FPS)
        g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
        if n % every == 0:
            sm = cv2.resize(g, (g.shape[1] // 2, g.shape[0] // 2)).astype(np.float32)
            edges_acc.append(cv2.magnitude(cv2.Sobel(sm, cv2.CV_32F, 1, 0), cv2.Sobel(sm, cv2.CV_32F, 0, 1)))
        small = cv2.resize(g, (96, int(96 * g.shape[0] / g.shape[1]))).astype(np.float32)
        motion = float(np.abs(small - prev).mean()) if prev is not None and prev.shape == small.shape else 0.0
        prev = small
        if n not in want:
            continue
        H, W = g.shape
        visH = min(H, W / ASPECT) if ASPECT else H      # the height a canvas of this shape shows of the picture
        f = faces(img)
        gf = g.astype(np.float32)
        r = {"t": round(t, 2), "motion": round(motion, 2), "luma": round(float(gf.mean()), 1),
             "block": round(block(gf, ox, oy), 3), "text": text_score(g)}
        hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
        # scene fingerprint for duplicate detection across sources: the picture itself, small and grey
        r["_g"] = cv2.resize(g, (320, max(2, int(320 * g.shape[0] / g.shape[1]))))
        r["sat"] = round(float(hsv[..., 1].mean()), 1)
        yuv = cv2.cvtColor(img, cv2.COLOR_BGR2YCrCb)
        r["warmth"] = round(float(yuv[..., 1].mean() - yuv[..., 2].mean()), 1)     # Cr - Cb: > 0 warm
        hp = gf - cv2.GaussianBlur(gf, (0, 0), 1.2)
        lap = np.abs(cv2.Laplacian(gf, cv2.CV_32F))
        flat = cv2.blur(lap, (16, 16)) < np.percentile(lap, 30)
        r["noise"] = round(float(np.median(np.abs(hp[flat]))) if flat.any() else 0.0, 2)
        r["faces"] = []
        for fc in f:
            x, y, w, h = fc["x"], fc["y"], fc["w"], fc["h"]
            x0, y0 = max(int(x), 0), max(int(y), 0)
            fr = g[y0:int(y + h), x0:int(x + w)]
            if fr.size <= 64:
                continue
            fr = cv2.resize(fr, (int(128 * fr.shape[1] / fr.shape[0]), 128)).astype(np.float32)
            r["faces"].append({"faceH": round(h / visH, 3), "u": round((x + w / 2) / W, 3), "v": round((y + h / 2) / H, 3),
                               "top": round(y / H, 3), "faceLuma": round(float(fr.mean()), 1),
                               "sharp": round(float(cv2.Laplacian(fr, cv2.CV_32F).var()), 1), "emb": fc["emb"]})
        r["frameSharp"] = round(float(cv2.Laplacian(cv2.resize(gf, (256, int(256 * H / W))), cv2.CV_32F).var()), 1)
        for sid in want[n]:
            obs.setdefault(sid, []).append(r)
    # ---- overlays: high edge energy that never moves (watermark / logo / channel bug), near the borders
    overlays = []
    if len(edges_acc) >= 8:
        E = np.stack(edges_acc)
        mean, std = E.mean(0), E.std(0)
        mask = ((mean > np.percentile(mean, 97)) & (std < 0.6 * mean)).astype(np.uint8)
        mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((9, 9), np.uint8))
        n, _, st, _ = cv2.connectedComponentsWithStats(mask)
        h2, w2 = mask.shape
        for i in range(1, n):
            x, y, w, h, area = st[i]
            if area < 0.0008 * w2 * h2 or w > 0.6 * w2:
                continue
            cx, cy = (x + w / 2) / w2, (y + h / 2) / h2
            if min(cx, 1 - cx) < 0.3 or min(cy, 1 - cy) < 0.2:       # near an edge or a corner
                overlays.append({"x0": round(float(x / w2), 3), "y0": round(float(y / h2), 3), "x1": round(float((x + w) / w2), 3), "y1": round(float((y + h) / h2), 3)})
    src["overlays"] = overlays
    for s in mine:
        allobs.append((dict(s), obs.get(s["id"], [])))
    print(f"{key}: {len([s for s in mine if s['id'] in obs])} shots measured, overlays: {overlays}", flush=True)

# ---- the subject: the face that recurs most across shots (SFace cosine > 0.363 = same person).
#      --subject <shotId> pins it (its largest face). Each sample then uses the SUBJECT's face, not merely the largest.
SAME = 0.363
centre = None
big = []
for q, o in allobs:
    em = [x["faces"][0]["emb"] for x in o if x.get("faces") and x["faces"][0]["emb"] is not None]
    if em:
        m = np.mean(em, 0); big.append((q["id"], m / (np.linalg.norm(m) + 1e-9)))
if len(big) >= 3:
    E = np.stack([e for _, e in big]); S = E @ E.T
    ids = [i for i, _ in big]
    anchor = ids.index(subject) if subject in ids else int(np.argmax((S > SAME).sum(1)))
    core = np.where(S[anchor] > SAME)[0]
    centre = E[core].mean(0); centre /= np.linalg.norm(centre) + 1e-9
    print(f"subject: anchor {ids[anchor]}, {len(core)} shots in the core cluster")
for q, o in allobs:
    pick = []
    for x in o:
        fs = x.pop("faces", [])
        sub = None
        if centre is not None:
            sims = [(float(fc["emb"] @ centre) if fc["emb"] is not None else -1, fc) for fc in fs]
            good = [p for p in sims if p[0] > 0.3]
            if good:
                sub = max(good, key=lambda p: p[0])[1]
                x["subjectSim"] = round(max(good, key=lambda p: p[0])[0], 3)
                x["dominant"] = sub is fs[0] or sub["faceH"] >= 0.8 * fs[0]["faceH"]
            x["otherFaces"] = len(fs) - (1 if sub else 0)
        elif fs:
            sub = fs[0]
        if sub:
            x.update({k: v for k, v in sub.items() if k != "emb"})
        x["sharp"] = sub["sharp"] if sub else x["frameSharp"]
        pick.append(x)
    if o:
        fh = sorted(x["faceH"] for x in o if "faceH" in x)
        q["faces"] = len(fh)
        q["faceH"] = fh[len(fh) // 2] if fh else None
        us = [x["u"] for x in o if "u" in x]
        q["u"] = round(float(np.median(us)), 3) if us else 0.5
        q["uRange"] = [min(us), max(us)] if us else None
        q["top"] = min((x["top"] for x in o if "top" in x), default=None)
        q["vFace"] = round(float(np.median([x["v"] for x in o if "v" in x])), 3) if fh else None
        for k in ("sharp", "block", "noise", "luma", "sat", "warmth", "motion", "text"):
            q[k] = round(float(np.median([x[k] for x in o])), 3)
        fl = [x["faceLuma"] for x in o if "faceLuma" in x]
        q["faceLuma"] = round(float(np.median(fl)), 1) if fl else None
        gs = [x.pop("_g") for x in o if "_g" in x]
        if gs:
            q["_g"] = [gs[len(gs) // 2], gs[0], gs[-1]]
        q["samples"] = o
        c = q["faceH"]
        q["size"] = "none" if c is None else next((k for k in ("ECU", "CU", "MCU", "M", "MW") if c > SIZE[k]), "W")
        if q["text"] > 60 and not fh:
            q["flags"] = q["flags"] + ["text"]
        if centre is not None:
            withf = [x for x in o if "otherFaces" in x]
            sims = [x.get("subjectSim", 0) for x in withf]
            q["subject"] = round(float(np.median(sims)), 3) if sims else None
            anyface = sum(1 for x in withf if x.get("faceH") or x["otherFaces"])
            if anyface >= 2 and q["faces"] < 2:
                q["flags"] = q["flags"] + ["other-person"]      # faces, but not the subject's
            elif q["subject"] is not None and q["subject"] < cfg["shots"].get("subjectSure", 0.45):
                q["flags"] = q["flags"] + ["subject-uncertain"]  # dark / small / another actor: Claude checks the sheet
            if q["faces"] >= 2 and "other-person" not in q["flags"] and sum(1 for x in o if x.get("dominant") is False) > q["faces"] / 2:
                q["flags"] = q["flags"] + ["subject-not-dominant"]
    out.append(q)

# ---- quality score 0..1: sharpness (rank), exposure of the face, clean compression, a face present
ms = [q for q in out if "sharp" in q]
sh = sorted(q["sharp"] for q in ms)
for q in ms:
    rank = sh.index(q["sharp"]) / max(1, len(sh) - 1)
    lum = q["faceLuma"] if q.get("faceLuma") is not None else q["luma"]
    expo = max(0.0, 1 - abs(lum - 105) / 105)
    blk = max(0.0, 1 - max(0.0, q["block"] - 1.0) * 6)
    q["quality"] = round(0.45 * rank + 0.3 * expo + 0.15 * blk + 0.1 * (1 if q.get("faces") else 0), 3)
# ---- duplicates: the same scene in two sources (two fan edits often cut the same moment), or twice in one.
#      ORB features + RANSAC similarity transform: robust to each source's crop, scale and grade.
orb = cv2.ORB_create(600)
bf = cv2.BFMatcher(cv2.NORM_HAMMING)
DUPIN = cfg["shots"].get("duplicateInliers", 25)
hq = [q for q in out if "_g" in q]
feats = {}
for q in hq:
    feats[q["id"]] = [orb.detectAndCompute(cv2.equalizeHist(im), None) for im in q["_g"]]


def same_scene(fa, fb):
    best = 0
    for ka, da in fa[:1]:                               # the middle frame of one shot …
        for kb, db in fb:                               # … against three frames of the other
            if da is None or db is None or len(ka) < 20 or len(kb) < 20:
                continue
            good = [m[0] for m in bf.knnMatch(da, db, k=2) if len(m) == 2 and m[0].distance < 0.75 * m[1].distance]
            if len(good) < 12:
                continue
            A = np.float32([ka[m.queryIdx].pt for m in good]); B = np.float32([kb[m.trainIdx].pt for m in good])
            M, inl = cv2.estimateAffinePartial2D(A, B, method=cv2.RANSAC, ransacReprojThreshold=4)
            if M is not None:
                sc = float(np.hypot(M[0, 0], M[1, 0]))
                if 0.4 < sc < 2.5:
                    best = max(best, int(inl.sum()))
    return best


for i, p in enumerate(hq):
    for r in hq[i + 1:]:
        if p["src"] == r["src"] and abs(int(p["id"][1:]) - int(r["id"][1:])) <= 1:
            continue                                     # neighbours in one source: the planner keeps them apart
        n = max(same_scene(feats[p["id"]], feats[r["id"]]), same_scene(feats[r["id"]], feats[p["id"]]))
        if n >= DUPIN:
            p.setdefault("dups", []).append(r["id"]); r.setdefault("dups", []).append(p["id"])
for q in out:
    q.pop("_g", None)
json.dump(out, open(os.path.join(job, "shots_q.json"), "w"), indent=0)
json.dump(sources, open(os.path.join(job, "sources.json"), "w"), indent=1)
cnt = {}
for q in out:
    cnt[q.get("size", "-")] = cnt.get(q.get("size", "-"), 0) + 1
print("sizes:", cnt, "→", os.path.join(job, "shots_q.json"))
