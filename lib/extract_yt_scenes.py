import json
import os
import sys
import cv2


def main():
    video_path = sys.argv[1]
    out_dir = sys.argv[2]
    os.makedirs(out_dir, exist_ok=True)

    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        print(json.dumps({"frames": []}))
        return

    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    if fps <= 0 or fps > 120:
        fps = 30.0
    total_frames = cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0
    duration = (total_frames / fps) if total_frames > 0 else 0.0

    # Read sequentially, sampling 1 frame every ~1.5s (much faster than random seeks)
    step_frames = max(1, int(round(fps * 1.5)))
    min_gap_sec = 2.5
    max_gap_sec = 25.0
    max_frames = 240

    prev_hist = None
    last_saved_t = -999.0
    frames_meta = []
    frame_idx = 0

    while len(frames_meta) < max_frames:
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

        small = cv2.resize(frame, (128, 72), interpolation=cv2.INTER_AREA)
        hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)
        hist = cv2.calcHist([hsv], [0, 1], None, [12, 8], [0, 180, 0, 256])
        cv2.normalize(hist, hist)

        is_new_scene = False
        if prev_hist is None:
            is_new_scene = True
        else:
            corr = float(cv2.compareHist(prev_hist, hist, cv2.HISTCMP_CORREL))
            if corr < 0.82 and (t - last_saved_t) >= min_gap_sec:
                is_new_scene = True
            elif (t - last_saved_t) >= max_gap_sec:
                is_new_scene = True

        prev_hist = hist

        if is_new_scene:
            idx = len(frames_meta)
            h, w = frame.shape[:2]
            scale_w = 320
            scale_h = max(1, int(h * (scale_w / max(1, w))))
            thumb = cv2.resize(frame, (scale_w, scale_h), interpolation=cv2.INTER_AREA)
            out_file = os.path.join(out_dir, f"frame-{idx:04d}.jpg")
            cv2.imwrite(out_file, thumb, [int(cv2.IMWRITE_JPEG_QUALITY), 82])

            m = int(t // 60)
            s = int(t % 60)
            frames_meta.append({
                "index": idx,
                "timeSeconds": round(t, 2),
                "label": f"{m}:{s:02d}",
            })
            last_saved_t = t

    cap.release()
    print(json.dumps({"duration": round(duration, 2), "frames": frames_meta}))


if __name__ == "__main__":
    main()
