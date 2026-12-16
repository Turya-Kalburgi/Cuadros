import json
import sys
import cv2
import numpy as np


def classify_mood(luma, sat, warmth, motion):
    energy = "high" if motion > 14.0 else ("medium" if motion > 5.5 else "calm")
    if luma < 0.34:
        theme = "moody-night" if warmth <= 0 else "warm-midnight"
    elif warmth > 12:
        theme = "warm-golden"
    elif sat > 95 and luma > 0.55:
        theme = "vibrant-day"
    else:
        theme = "clean-aesthetic"
    return energy, theme


def main():
    video_path = sys.argv[1]
    max_clips = int(sys.argv[2]) if len(sys.argv) > 2 else 10
    clip_dur = float(sys.argv[3]) if len(sys.argv) > 3 else 4.0

    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        print(json.dumps({"highlights": []}))
        return

    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    if fps <= 0 or fps > 120:
        fps = 30.0
    total_frames = cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0
    duration = (total_frames / fps) if total_frames > 0 else 0.0
    if duration < 2.0:
        cap.release()
        print(json.dumps({"highlights": []}))
        return

    # Sequential 1.0s sampling across the source video
    step_frames = max(1, int(round(fps * 1.0)))
    samples = []
    prev_gray = None
    prev_hist = None
    frame_idx = 0

    while True:
        ok = cap.grab()
        if not ok:
            break
        if frame_idx % step_frames != 0:
            frame_idx += 1
            continue
        ok_ret, frame = cap.retrieve()
        t = frame_idx / fps
        frame_idx += 1
        if not ok_ret or frame is None:
            continue

        small = cv2.resize(frame, (160, 90), interpolation=cv2.INTER_AREA)
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
        hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)

        luma = float(gray.mean()) / 255.0
        contrast = float(gray.std())
        sat = float(hsv[:, :, 1].mean())
        sharpness = float(cv2.Laplacian(gray, cv2.CV_64F).var())
        b, g, r = [float(x) for x in cv2.mean(small)[:3]]
        warmth = r - b

        motion = 0.0
        if prev_gray is not None:
            motion = float(np.mean(cv2.absdiff(gray, prev_gray)))
        prev_gray = gray

        hist = cv2.calcHist([hsv], [0, 1], None, [12, 8], [0, 180, 0, 256])
        cv2.normalize(hist, hist)
        cut_score = 1.0
        if prev_hist is not None:
            cut_score = float(cv2.compareHist(prev_hist, hist, cv2.HISTCMP_CORREL))
        prev_hist = hist

        # Reject pitch-black, blown-out, blurry, or hard-cut frames
        if luma < 0.08 or luma > 0.94 or sharpness < 25.0 or cut_score < 0.72:
            quality = -1.0
        else:
            # Reward crispness, natural contrast, color richness, and steady/smooth motion
            motion_bonus = 18.0 if 2.0 <= motion <= 18.0 else (8.0 if motion < 2.0 else 4.0)
            quality = (
                min(40.0, sharpness / 12.0)
                + min(20.0, contrast / 2.5)
                + min(15.0, sat / 8.0)
                + motion_bonus
            )

        samples.append({
            "t": round(t, 2),
            "quality": quality,
            "luma": luma,
            "sat": sat,
            "warmth": warmth,
            "motion": motion,
        })

    cap.release()

    # Pick top non-overlapping good windows
    valid = [s for s in samples if s["quality"] > 0 and s["t"] + clip_dur <= duration]
    valid.sort(key=lambda x: x["quality"], reverse=True)

    picked = []
    min_spacing = max(clip_dur + 2.0, duration / max(1, max_clips * 2.2))

    for cand in valid:
        if len(picked) >= max_clips:
            break
        if any(abs(cand["t"] - p["start"]) < min_spacing for p in picked):
            continue
        energy, theme = classify_mood(cand["luma"], cand["sat"], cand["warmth"], cand["motion"])
        picked.append({
            "start": cand["t"],
            "end": round(min(duration, cand["t"] + clip_dur), 2),
            "score": round(cand["quality"], 1),
            "energy": energy,
            "theme": theme,
        })

    picked.sort(key=lambda x: x["start"])
    print(json.dumps({"duration": round(duration, 2), "highlights": picked}))


if __name__ == "__main__":
    main()
