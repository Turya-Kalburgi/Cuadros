import json
import sys
import cv2
import numpy as np


def analyze_clip(path):
    cap = cv2.VideoCapture(path)
    if not cap.isOpened():
        return None
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    total = cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0
    dur = (total / fps) if (fps > 0 and total > 0) else 3.0

    # Measure true short-interval motion (t and t+0.15s) at midpoint
    mid = max(0.1, dur * 0.45)
    lumas, sats, warmths, diffs = [], [], [], []
    for t in (mid, min(dur - 0.05, mid + 0.15)):
        cap.set(cv2.CAP_PROP_POS_MSEC, max(0.0, t) * 1000.0)
        ok, frame = cap.read()
        if not ok or frame is None:
            continue
        small = cv2.resize(frame, (128, 72), interpolation=cv2.INTER_AREA)
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
        hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)
        lumas.append(float(gray.mean()) / 255.0)
        sats.append(float(hsv[:, :, 1].mean()))
        b, g, r = [float(x) for x in cv2.mean(small)[:3]]
        warmths.append(r - b)
        if len(lumas) == 2:
            diffs.append(float(np.mean(cv2.absdiff(gray, prev_gray))))
        prev_gray = gray
    cap.release()
    if not lumas:
        return None
    return {
        "luma": float(np.mean(lumas)),
        "sat": float(np.mean(sats)),
        "warmth": float(np.mean(warmths)),
        "motion": float(np.mean(diffs)) if diffs else 3.0,
    }


def main():
    paths = sys.argv[1:]
    stats = [s for p in paths if (s := analyze_clip(p)) is not None]
    if not stats:
        print(json.dumps({
            "energy": "medium",
            "theme": "aesthetic",
            "musicQuery": "aesthetic indie song official audio",
        }))
        return

    luma = float(np.mean([s["luma"] for s in stats]))
    sat = float(np.mean([s["sat"] for s in stats]))
    warmth = float(np.mean([s["warmth"] for s in stats]))
    motion = float(np.mean([s["motion"] for s in stats]))

    if motion > 11.0:
        energy = "high"
    elif motion > 4.5:
        energy = "medium"
    else:
        energy = "calm"

    if luma < 0.36 and warmth > 4:
        theme = "warm late night"
        query = "joji slow dancing in the dark instrumental" if energy == "calm" else "aesthetic indie pop night drive song"
    elif luma < 0.36:
        theme = "moody dark"
        query = "cigarettes after sex instrumental aesthetic" if energy == "calm" else "dark aesthetic synthwave song"
    elif warmth > 12:
        theme = "warm golden hour"
        query = "warm acoustic indie folk song" if energy == "calm" else "upbeat warm indie pop song"
    elif sat > 95 and luma > 0.55:
        theme = "vibrant energetic"
        query = "upbeat feel good indie pop song" if energy == "high" else "sunny indie chill song"
    else:
        theme = "clean minimal aesthetic"
        query = "calm aesthetic piano indie song" if energy == "calm" else "aesthetic vlog indie pop song"

    print(json.dumps({
        "energy": energy,
        "theme": theme,
        "luma": round(luma, 3),
        "warmth": round(warmth, 1),
        "motion": round(motion, 1),
        "musicQuery": query,
    }))


if __name__ == "__main__":
    main()
