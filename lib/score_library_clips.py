import json
import os
import sys
import cv2
import numpy as np

MODELS_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "storage",
    "models",
)
YUNET_PATH = os.path.join(MODELS_DIR, "yunet.onnx")
COCO_PATH = os.path.join(MODELS_DIR, "ssd-mobilenet-v2-coco.onnx")

YUNET_DETECTOR = None
if os.path.exists(YUNET_PATH):
    try:
        YUNET_DETECTOR = cv2.FaceDetectorYN.create(YUNET_PATH, "", (320, 180), 0.6, 0.3, 50)
    except Exception:
        YUNET_DETECTOR = None

COCO_NET = None
if os.path.exists(COCO_PATH):
    try:
        COCO_NET = cv2.dnn.readNetFromONNX(COCO_PATH)
    except Exception:
        COCO_NET = None


def detect_subject(frame):
    has_face = False
    person_area = 0.0
    framing = 0.40

    if YUNET_DETECTOR is not None:
        try:
            small = cv2.resize(frame, (320, 180), interpolation=cv2.INTER_AREA)
            _, faces = YUNET_DETECTOR.detect(small)
            if faces is not None and len(faces) > 0:
                has_face = True
        except Exception:
            pass

    if COCO_NET is not None:
        try:
            rgb = cv2.cvtColor(cv2.resize(frame, (300, 300)), cv2.COLOR_BGR2RGB)
            COCO_NET.setInput(rgb[np.newaxis, ...].astype(np.uint8))
            boxes, classes, scores, num = COCO_NET.forward(
                ["detection_boxes:0", "detection_classes:0", "detection_scores:0", "num_detections:0"]
            )
            for i in range(min(int(num[0]), 10)):
                if float(scores[0][i]) < 0.42:
                    continue
                ymin, xmin, ymax, xmax = [float(x) for x in boxes[0][i]]
                area = max(0.0, (ymax - ymin) * (xmax - xmin))
                if int(classes[0][i]) == 1:
                    person_area = max(person_area, area)
                cx = (xmin + xmax) * 0.5
                cy = (ymin + ymax) * 0.5
                framing = max(framing, max(0.0, 1.0 - (abs(cx - 0.5) + abs(cy - 0.45))))
        except Exception:
            pass

    return has_face, person_area, framing


def score_clip(clip_id, path):
    cap = cv2.VideoCapture(path)
    if not cap.isOpened():
        return {"id": clip_id, "qualityScore": 10, "sceneLabel": "unreadable", "tags": []}

    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    total = cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0
    dur = (total / fps) if (fps > 0 and total > 0) else 3.0

    mid = max(0.1, dur * 0.45)
    t2 = min(dur - 0.05, mid + 0.15)
    frames = []
    for t in (mid, t2):
        cap.set(cv2.CAP_PROP_POS_MSEC, max(0.0, t) * 1000.0)
        ok, frame = cap.read()
        if ok and frame is not None:
            frames.append(frame)
    cap.release()

    if not frames:
        return {"id": clip_id, "qualityScore": 15, "sceneLabel": "unreadable", "tags": []}

    f1 = frames[0]
    small1 = cv2.resize(f1, (160, 90), interpolation=cv2.INTER_AREA)
    gray1 = cv2.cvtColor(small1, cv2.COLOR_BGR2GRAY)
    hsv1 = cv2.cvtColor(small1, cv2.COLOR_BGR2HSV)

    luma = float(gray1.mean()) / 255.0
    contrast = float(gray1.std())
    sat = float(hsv1[:, :, 1].mean())
    sharpness = float(cv2.Laplacian(gray1, cv2.CV_64F).var())

    motion = 4.0
    if len(frames) == 2:
        gray2 = cv2.cvtColor(cv2.resize(frames[1], (160, 90), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
        motion = float(np.mean(cv2.absdiff(gray1, gray2)))

    has_face, person_area, framing = detect_subject(f1)

    h = hsv1[:, :, 0]
    s = hsv1[:, :, 1]
    v = hsv1[:, :, 2]
    vivid = s > 35
    nature_ratio = float(np.mean(((h >= 30) & (h <= 90) & vivid) | ((h >= 90) & (h <= 135) & vivid & (v > 60))))

    # Only label as "person" when an actual face is visible or a large/full-body person is framed (not just a hand)
    if has_face or person_area >= 0.30:
        scene_label = "person"
    elif nature_ratio >= 0.22:
        scene_label = "nature"
    elif person_area > 0.02:
        scene_label = "pov"
    else:
        scene_label = "indoor"

    # Compute 0..100 aesthetic quality score with meaningful spread
    sharp_pts = min(28.0, sharpness / 18.0)
    exposure_pts = 18.0 if 0.22 <= luma <= 0.78 else (10.0 if 0.12 <= luma <= 0.88 else 2.0)
    contrast_pts = min(14.0, contrast / 4.2)
    color_pts = min(12.0, sat / 11.0)
    if motion > 20.0:
        stability_pts = 2.0
    elif 1.2 <= motion <= 9.0:
        stability_pts = 16.0
    else:
        stability_pts = 9.0
    framing_pts = framing * 12.0

    total_score = int(round(max(5.0, min(99.0, sharp_pts + exposure_pts + contrast_pts + color_pts + stability_pts + framing_pts))))
    energy = "high" if motion > 11.0 else ("medium" if motion > 4.5 else "calm")

    return {
        "id": clip_id,
        "qualityScore": total_score,
        "sceneLabel": scene_label,
        "tags": [scene_label, energy],
    }


def main():
    spec_path = sys.argv[1]
    with open(spec_path, "r", encoding="utf-8") as f:
        items = json.load(f)
    results = [score_clip(it["id"], it["path"]) for it in items]
    print(json.dumps({"results": results}))


if __name__ == "__main__":
    main()
