import json
import os
import random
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


def detect_faces(frame):
    if YUNET_DETECTOR is None:
        return 0, 0.0
    try:
        small = cv2.resize(frame, (320, 180), interpolation=cv2.INTER_AREA)
        _, faces = YUNET_DETECTOR.detect(small)
        if faces is None or len(faces) == 0:
            return 0, 0.0
        max_area = max((float(f[2]) * float(f[3])) / (320.0 * 180.0) for f in faces)
        return len(faces), max_area
    except Exception:
        return 0, 0.0


def detect_objects(frame, track_low_conf_ids=None):
    """Run COCO MobileNet-SSD to extract semantic object classes, person area, and framing score."""
    if COCO_NET is None:
        return set(), set(), 0.0, 0.5
    try:
        rgb = cv2.cvtColor(cv2.resize(frame, (300, 300)), cv2.COLOR_BGR2RGB)
        COCO_NET.setInput(rgb[np.newaxis, ...].astype(np.uint8))
        boxes, classes, scores, num = COCO_NET.forward(
            ["detection_boxes:0", "detection_classes:0", "detection_scores:0", "num_detections:0"]
        )
        n = min(int(num[0]), 16)
        objs = set()
        low_objs = set()
        person_area = 0.0
        framing = 0.5
        for i in range(n):
            sc = float(scores[0][i])
            cls_id = int(classes[0][i])
            if track_low_conf_ids and cls_id in track_low_conf_ids and sc >= 0.22:
                low_objs.add(cls_id)
            if sc < 0.38:
                continue
            objs.add(cls_id)
            ymin, xmin, ymax, xmax = [float(x) for x in boxes[0][i]]
            area = max(0.0, (ymax - ymin) * (xmax - xmin))
            cx = (xmin + xmax) * 0.5
            cy = (ymin + ymax) * 0.5
            # Reward subjects framed near center or rule-of-thirds
            dist_center = abs(cx - 0.5) + abs(cy - 0.45)
            framing = max(framing, max(0.0, 1.0 - dist_center))
            if cls_id == 1:  # person
                person_area = max(person_area, area)
        return objs, low_objs, person_area, framing
    except Exception:
        return set(), set(), 0.0, 0.5


def classify_scene(hsv, face_count, person_area):
    if face_count > 0 or person_area >= 0.30:
        return "person"
    h = hsv[:, :, 0]
    s = hsv[:, :, 1]
    v = hsv[:, :, 2]
    vivid = s > 35
    green_ratio = float(np.mean((h >= 30) & (h <= 90) & vivid))
    blue_ratio = float(np.mean((h >= 90) & (h <= 135) & vivid & (v > 60)))
    if green_ratio + blue_ratio >= 0.22:
        return "nature"
    if person_area > 0.02:
        return "pov"
    return "indoor"


def frame_signature(frame, prev_gray=None, track_low_conf_ids=None):
    small = cv2.resize(frame, (96, 54), interpolation=cv2.INTER_AREA)
    hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)
    grid = []
    h, w, _ = hsv.shape
    for r in range(3):
        for c in range(3):
            patch = hsv[r * h // 3 : (r + 1) * h // 3, c * w // 3 : (c + 1) * w // 3]
            means = patch.mean(axis=(0, 1))
            grid.extend([float(means[0]) / 180.0, float(means[1]) / 255.0, float(means[2]) / 255.0])

    hist = cv2.calcHist([hsv], [0, 1], None, [12, 8], [0, 180, 0, 256])
    cv2.normalize(hist, hist)
    gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
    luma = float(gray.mean()) / 255.0
    contrast = float(gray.std()) / 128.0
    sharpness = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    motion = float(np.mean(cv2.absdiff(gray, prev_gray))) if prev_gray is not None else 5.0
    face_count, face_area = detect_faces(frame)
    objects, low_objects, person_area, framing = detect_objects(frame, track_low_conf_ids)
    scene_type = classify_scene(hsv, face_count, person_area)

    # Aesthetic quality score (0..15): rewards crispness, balanced exposure, and good framing
    exposure_ok = 1.0 if 0.14 <= luma <= 0.86 else 0.3
    aesthetic = min(7.0, sharpness / 35.0) + (exposure_ok * 4.0) + (framing * 4.0)

    return {
        "grid": np.array(grid, dtype=np.float32),
        "hist": hist.flatten(),
        "luma": luma,
        "contrast": contrast,
        "sharpness": sharpness,
        "motion": motion,
        "face_count": face_count,
        "face_area": face_area,
        "objects": objects,
        "low_objects": low_objects,
        "person_area": person_area,
        "aesthetic": aesthetic,
        "scene_type": scene_type,
        "gray": gray,
    }


def similarity(a, b, need_dur, cand_dur):
    hist_corr = float(cv2.compareHist(a["hist"].reshape(-1, 1), b["hist"].reshape(-1, 1), cv2.HISTCMP_CORREL))
    grid_dist = float(np.mean(np.abs(a["grid"] - b["grid"])))
    luma_dist = abs(a["luma"] - b["luma"])
    contrast_dist = abs(a["contrast"] - b["contrast"])
    motion_dist = abs(a["motion"] - b["motion"])

    # Semantic COCO object overlap
    obj_bonus = 0.0
    if a["objects"] and b["objects"]:
        inter = len(a["objects"] & b["objects"])
        union = len(a["objects"] | b["objects"])
        if union > 0:
            obj_bonus = (inter / union) * 28.0

    # Scene & subject match bonus (person vs nature vs indoor)
    scene_bonus = 18.0 if a["scene_type"] == b["scene_type"] else -14.0
    person_bonus = 0.0
    if a["person_area"] > 0 and b["person_area"] > 0:
        person_bonus = max(0.0, 10.0 - abs(a["person_area"] - b["person_area"]) * 25.0)

    # Mild preference for clips that fit without stretching, without letting duration dominate
    dur_bonus = 3.0 if cand_dur >= need_dur else -4.0

    score = (
        (hist_corr * 28.0)
        + max(0.0, 24.0 - grid_dist * 75.0)
        + max(0.0, 12.0 - luma_dist * 35.0)
        + max(0.0, 4.0 - contrast_dist * 12.0)
        + max(0.0, 8.0 - motion_dist * 0.5)
        + obj_bonus
        + scene_bonus
        + person_bonus
        + (b["aesthetic"] * 0.4)
        + dur_bonus
    )
    if b["sharpness"] < 15.0 or b["luma"] < 0.04:
        score -= 25.0
    return score


def sample_video(video_path, timestamps, track_low_conf_ids=None):
    cap = cv2.VideoCapture(video_path)
    out = []
    if not cap.isOpened():
        return out
    prev_gray = None
    for t in timestamps:
        cap.set(cv2.CAP_PROP_POS_MSEC, max(0.0, float(t)) * 1000.0)
        ok, frame = cap.read()
        if ok and frame is not None:
            sig = frame_signature(frame, prev_gray, track_low_conf_ids)
            prev_gray = sig["gray"]
            out.append((float(t), sig))
    cap.release()
    return out


CACHE_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "storage",
    "insta-library",
    "match-cache.json",
)


def sig_to_cache(sig):
    return {
        "grid": sig["grid"].tolist(),
        "hist": sig["hist"].tolist(),
        "luma": sig["luma"],
        "contrast": sig["contrast"],
        "sharpness": sig["sharpness"],
        "motion": sig["motion"],
        "face_count": sig["face_count"],
        "face_area": sig["face_area"],
        "objects": list(sig["objects"]),
        "low_objects": list(sig["low_objects"]),
        "person_area": sig["person_area"],
        "aesthetic": sig["aesthetic"],
        "scene_type": sig["scene_type"],
    }


def sig_from_cache(d):
    return {
        "grid": np.array(d["grid"], dtype=np.float32),
        "hist": np.array(d["hist"], dtype=np.float32),
        "luma": float(d["luma"]),
        "contrast": float(d["contrast"]),
        "sharpness": float(d["sharpness"]),
        "motion": float(d["motion"]),
        "face_count": int(d["face_count"]),
        "face_area": float(d["face_area"]),
        "objects": set(int(x) for x in d.get("objects", [])),
        "low_objects": set(int(x) for x in d.get("low_objects", [])),
        "person_area": float(d["person_area"]),
        "aesthetic": float(d["aesthetic"]),
        "scene_type": d["scene_type"],
        "gray": None,
    }


def main():
    spec_path = sys.argv[1]
    with open(spec_path, "r", encoding="utf-8") as f:
        spec = json.load(f)

    ref_video = spec["refVideo"]
    shots = spec["shots"]
    sources = spec["sources"]
    raw_penalize = spec.get("penalizeSourceIds") or {}
    if isinstance(raw_penalize, list):
        penalize_counts = {str(sid): 1 for sid in raw_penalize}
    else:
        penalize_counts = {str(k): float(v) for k, v in raw_penalize.items()}

    intent = spec.get("intent") or {}
    lighting_pref = str(intent.get("lightingPreference") or "any").lower()
    exclude_cocos = set(int(x) for x in (intent.get("excludeCocos") or []))
    prefer_cocos = set(int(x) for x in (intent.get("preferCocos") or []))
    exclude_kw = [str(k).lower() for k in (intent.get("excludeKeywords") or []) if k]
    prefer_kw = [str(k).lower() for k in (intent.get("preferKeywords") or []) if k]
    prefer_scenes = set(str(s).lower() for s in (intent.get("preferScenes") or []) if s)
    exclude_scenes = set(str(s).lower() for s in (intent.get("excludeScenes") or []) if s)
    prefer_motion = str(intent.get("preferMotion") or "any").lower()

    ref_times = [s["startAt"] + s["durationSeconds"] * 0.5 for s in shots]
    ref_sigs = sample_video(ref_video, ref_times)
    ref_by_idx = {shots[i]["index"]: sig for i, (_, sig) in enumerate(ref_sigs) if i < len(shots)}

    cache = {}
    if os.path.exists(CACHE_PATH):
        try:
            with open(CACHE_PATH, "r", encoding="utf-8") as cf:
                cache = json.load(cf)
        except Exception:
            cache = {}
    cache_dirty = False
    track_ids_all = {72, 73, 74, 75, 76, 77}

    candidates = []
    many_sources = len(sources) > 40
    for src in sources:
        dur = max(0.5, float(src["durationSeconds"]))
        n = 48 if dur >= 120 else (16 if dur >= 25 else (2 if many_sources else (3 if dur >= 4 else 2)))
        usable = dur * 0.90
        pad = dur * 0.05
        times = [pad + (usable * i) / max(1, n) for i in range(n)]
        meta_text = " ".join([
            str(src.get("name") or ""),
            str(src.get("sceneLabel") or ""),
            " ".join(str(t) for t in (src.get("tags") or [])),
        ]).lower()

        cache_key = f"{src['id']}:{round(dur, 2)}:{n}" if src["sourceType"] == "library" else None
        cached_entries = cache.get(cache_key) if cache_key else None
        if cached_entries:
            sampled = [(float(e["at"]), sig_from_cache(e["sig"])) for e in cached_entries]
        else:
            raw_sampled = sample_video(src["path"], times, track_ids_all)
            sampled = [(t, s) for t, s in raw_sampled]
            if cache_key and sampled:
                cache[cache_key] = [{"at": round(t, 2), "sig": sig_to_cache(s)} for t, s in sampled]
                cache_dirty = True

        for t, sig in sampled:
            candidates.append({
                "sourceId": src["id"],
                "name": src["name"],
                "sourceType": src["sourceType"],
                "durationSeconds": dur,
                "at": round(t, 2),
                "sig": sig,
                "metaText": meta_text,
            })

    if cache_dirty:
        try:
            os.makedirs(os.path.dirname(CACHE_PATH), exist_ok=True)
            with open(CACHE_PATH, "w", encoding="utf-8") as cf:
                json.dump(cache, cf)
        except Exception:
            pass

    used_sources = set()
    source_use_count = {}
    used_windows = []
    prev_source = None
    matches = []

    for shot in shots:
        idx = shot["index"]
        need = float(shot["durationSeconds"])
        rsig = ref_by_idx.get(idx)
        best = None
        best_score = -1e9
        allow_reuse = len(used_sources) >= len(sources)

        for cand in candidates:
            if not allow_reuse and cand["sourceId"] in used_sources:
                continue

            max_start = max(0.0, cand["durationSeconds"] - need)
            in_pt = min(max(0.0, cand["at"] - need * 0.35), max_start)
            out_pt = min(cand["durationSeconds"], in_pt + need)

            overlaps = any(
                u["sourceId"] == cand["sourceId"] and not (out_pt <= u["in"] or in_pt >= u["out"])
                for u in used_windows
            )
            if overlaps:
                continue

            sc = similarity(rsig, cand["sig"], need, cand["durationSeconds"]) if rsig is not None else 0.0

            # Semantic reel-intent rules (night vs daylight, device exclusion, scene & motion preference)
            sig = cand["sig"]
            if lighting_pref == "night":
                if sig["luma"] > 0.40 or (sig["scene_type"] == "nature" and sig["luma"] > 0.30):
                    sc -= 160.0
                elif sig["luma"] <= 0.32:
                    sc += 35.0
            elif lighting_pref == "day":
                if sig["luma"] < 0.20:
                    sc -= 110.0
                elif sig["luma"] >= 0.40:
                    sc += 24.0

            if prefer_scenes and sig["scene_type"] in prefer_scenes:
                sc += 45.0
            if exclude_scenes and sig["scene_type"] in exclude_scenes:
                sc -= 110.0

            if prefer_motion == "high" and sig["motion"] >= 4.5:
                sc += 32.0
            elif prefer_motion == "calm" and sig["motion"] <= 4.5:
                sc += 20.0

            # Always prefer actionable, engaging clips (movement + person/activity) over empty static frames
            is_actionable = sig["motion"] >= 3.2 and (sig["person_area"] > 0.02 or len(sig["objects"]) > 0)
            if is_actionable and prefer_motion != "calm":
                sc += 18.0
            elif sig["motion"] < 1.2 and sig["person_area"] == 0.0 and len(sig["objects"]) == 0:
                sc -= 25.0

            if exclude_cocos and ((sig["objects"] & exclude_cocos) or (sig["low_objects"] & exclude_cocos)):
                sc -= 160.0
            if prefer_cocos and (sig["objects"] & prefer_cocos):
                sc += 24.0

            meta_text = cand.get("metaText", "")
            if exclude_kw and any(kw in meta_text for kw in exclude_kw):
                sc -= 95.0
            if prefer_kw and any(kw in meta_text for kw in prefer_kw):
                sc += 22.0

            prior_uses = penalize_counts.get(cand["sourceId"], 0.0)
            if prior_uses > 0:
                sc -= min(220.0, 55.0 * prior_uses)
            in_reel_uses = source_use_count.get(cand["sourceId"], 0)
            if in_reel_uses > 0:
                sc -= 120.0 * in_reel_uses
            if cand["sourceId"] == prev_source and len(sources) > 1:
                sc -= 80.0
            sc += random.uniform(0.0, 3.5)
            if sc > best_score:
                best_score = sc
                best = (cand, round(in_pt, 2), round(out_pt, 2), sc)

        if best is None and candidates:
            pool = [c for c in candidates if c["sourceId"] not in used_sources] or candidates
            cand = pool[idx % len(pool)]
            in_pt = round(min(cand["at"], max(0.0, cand["durationSeconds"] - need)), 2)
            out_pt = round(min(cand["durationSeconds"], in_pt + need), 2)
            best = (cand, in_pt, out_pt, 0.0)

        if best is None:
            matches.append({
                "index": idx,
                "clipId": None,
                "clipName": None,
                "sourceType": "library",
                "clipIn": 0.0,
                "clipOut": need,
                "matchReason": "No source available",
            })
        else:
            cand, in_pt, out_pt, sc = best
            prev_source = cand["sourceId"]
            used_sources.add(cand["sourceId"])
            source_use_count[cand["sourceId"]] = source_use_count.get(cand["sourceId"], 0) + 1
            used_windows.append({"sourceId": cand["sourceId"], "in": in_pt, "out": out_pt})
            m = int(in_pt // 60)
            s = int(in_pt % 60)
            label = cand["name"] if cand["sourceType"] == "library" else f"{cand['name']} @ {m}:{s:02d}"
            scene_note = f" · {cand['sig']['scene_type']}" if rsig else ""
            matches.append({
                "index": idx,
                "clipId": cand["sourceId"],
                "clipName": label,
                "sourceType": cand["sourceType"],
                "clipIn": in_pt,
                "clipOut": out_pt,
                "matchReason": f"ML{scene_note} + aesthetic match ({max(1, min(99, int(sc)))}%)",
            })

    print(json.dumps({"matches": matches}))


if __name__ == "__main__":
    main()
