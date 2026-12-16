import { execFile } from "child_process";
import { promises as fs } from "fs";
import path from "path";
import { promisify } from "util";
import { generateJson } from "./ai";
import { resolveFfmpeg, resolveYtDlp, ytDlpCommonArgs, ytDlpCookieVariants } from "./binaries";
import { downloadAudioToDir, downloadVideoToDir } from "./ingest";
import { probeAudioDuration, probeMedia } from "./media";
import { analyzeSongBeats, rankSongResults, searchMusic } from "./music";
import {
  PROJECT_ROOT,
  ensureInstaUploadDirs,
  instaUploadDir,
  instaUploadMetaPath,
  instaUploadRoot,
  readJson,
  writeJson,
} from "./paths";
import { detectSceneCuts } from "./recreate";
import { extractMeanColor } from "./recreate-helpers";
import { renderTextPngs } from "./reel_text";
import type {
  InstaColorGrade,
  InstaDetectedSong,
  InstaShotMatch,
  InstaUploadJobMeta,
  LibraryClip,
} from "./types";

const execFileAsync = promisify(execFile);

type YtDlpReelMetadata = {
  title: string | null;
  description: string | null;
  track: string | null;
  artist: string | null;
  uploader: string | null;
};

async function inspectReelMetadata(url: string): Promise<YtDlpReelMetadata> {
  const empty: YtDlpReelMetadata = {
    title: null,
    description: null,
    track: null,
    artist: null,
    uploader: null,
  };
  const ytDlp = await resolveYtDlp();
  if (!ytDlp) return empty;

  const common = ytDlpCommonArgs();
  for (const cookies of ytDlpCookieVariants()) {
    try {
      const { stdout } = await execFileAsync(
        ytDlp,
        [...common, ...cookies, "--dump-json", "--no-playlist", "--no-warnings", url],
        { timeout: 25000, maxBuffer: 16 * 1024 * 1024 },
      );
      const line = stdout.trim().split("\n").find(Boolean);
      if (!line) continue;
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const str = (k: string) =>
        typeof parsed[k] === "string" && (parsed[k] as string).trim()
          ? (parsed[k] as string).trim()
          : null;
      return {
        title: str("title"),
        description: str("description"),
        track: str("track"),
        artist: str("artist") ?? str("creator"),
        uploader: str("uploader") ?? str("channel"),
      };
    } catch {
      /* try next cookie variant */
    }
  }
  return empty;
}

function isAuthorPlaceholder(raw: string | null | undefined): boolean {
  if (!raw) return true;
  return /^(video|reel|clip|post)\s+by\s+/i.test(raw.trim());
}

function cleanReelTitle(raw: string | null | undefined): string {
  if (!raw || isAuthorPlaceholder(raw)) return "";
  const firstLine = raw.split(/\r?\n/)[0] ?? "";
  return firstLine
    .replace(/#\S+/g, "")
    .replace(/@\S+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 96);
}

async function sampleOpeningFrames(
  videoPath: string,
  durationSeconds: number,
  workDir: string,
): Promise<{
  frames: Array<{ atSeconds: number; base64Jpeg: string }>;
  filePaths: string[];
}> {
  const ffmpeg = await resolveFfmpeg();
  if (!ffmpeg) return { frames: [], filePaths: [] };
  const timestamps = [0.4, 1.2, 2.2].filter((t) => t < Math.max(0.5, durationSeconds - 0.2));
  const frames: Array<{ atSeconds: number; base64Jpeg: string }> = [];
  const filePaths: string[] = [];
  for (let i = 0; i < timestamps.length; i++) {
    const t = timestamps[i];
    const out = path.join(workDir, `ref-title-frame-${i}.jpg`);
    try {
      await execFileAsync(ffmpeg, [
        "-y",
        "-ss",
        t.toFixed(2),
        "-i",
        videoPath,
        "-frames:v",
        "1",
        "-vf",
        "scale=960:-2",
        "-q:v",
        "4",
        out,
      ]);
      const buf = await fs.readFile(out);
      frames.push({ atSeconds: t, base64Jpeg: buf.toString("base64") });
      filePaths.push(out);
    } catch {
      /* skip failed frame */
    }
  }
  return { frames, filePaths };
}

async function ocrOpeningFrames(framePaths: string[]): Promise<string> {
  if (framePaths.length === 0) return "";
  try {
    const { stdout } = await execFileAsync(
      "swift",
      [path.join(PROJECT_ROOT, "lib", "ocr_title.swift"), ...framePaths],
      { timeout: 20000 },
    );
    return stdout.trim().slice(0, 96);
  } catch {
    return "";
  }
}

type CaptionSegment = {
  file: string;
  text: string;
  style: "center";
  start: number;
  end: number;
};

function captionWords(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 2),
  );
}

function captionsSimilar(a: string, b: string): boolean {
  const wa = captionWords(a);
  const wb = captionWords(b);
  if (wa.size === 0 || wb.size === 0) return a.trim().toLowerCase() === b.trim().toLowerCase();
  let inter = 0;
  for (const w of wa) {
    if (wb.has(w)) inter += 1;
  }
  const union = wa.size + wb.size - inter;
  return union > 0 && inter / union >= 0.5;
}

async function detectCaptionSegments(opts: {
  videoPath: string;
  durationSeconds: number;
  exactTitle: string;
  titleMode: "as-in-reel" | "custom";
  workDir: string;
}): Promise<CaptionSegment[]> {
  const endAll = Math.max(1.5, Math.round(opts.durationSeconds * 100) / 100);
  const singleFallback: CaptionSegment[] = [
    { file: "exact-title.png", text: opts.exactTitle, style: "center", start: 0.15, end: endAll },
  ];
  if (opts.titleMode === "custom") return singleFallback;

  const ffmpeg = await resolveFfmpeg();
  if (!ffmpeg || opts.durationSeconds < 2.0) return singleFallback;

  const count = Math.min(9, Math.max(5, Math.round(opts.durationSeconds / 1.4)));
  const startT = 0.3;
  const endT = Math.max(0.6, opts.durationSeconds - 0.35);
  const points = Array.from({ length: count }, (_, i) =>
    Math.round((startT + ((endT - startT) * i) / Math.max(1, count - 1)) * 100) / 100,
  );

  const readings = await Promise.all(
    points.map(async (t, i) => {
      const framePath = path.join(opts.workDir, `cap-scan-${i}.jpg`);
      try {
        await execFileAsync(ffmpeg, [
          "-y",
          "-ss",
          t.toFixed(2),
          "-i",
          opts.videoPath,
          "-frames:v",
          "1",
          "-vf",
          "scale=720:-2",
          "-q:v",
          "5",
          framePath,
        ]);
        const ocr = (await ocrOpeningFrames([framePath])).trim();
        const valid =
          ocr.replace(/\s+/g, "").length >= 4 && !isAuthorPlaceholder(ocr) ? ocr : "";
        return { t, text: valid };
      } catch {
        return { t, text: "" };
      } finally {
        await fs.unlink(framePath).catch(() => undefined);
      }
    }),
  );

  const nonEmpty = readings.filter((r) => r.text.length > 0);
  if (nonEmpty.length === 0) return singleFallback;

  const groups: Array<{ text: string; startT: number; endT: number; count: number }> = [];
  for (const r of nonEmpty) {
    const last = groups[groups.length - 1];
    if (last && captionsSimilar(last.text, r.text)) {
      last.endT = r.t;
      last.count += 1;
      if (r.text.length > last.text.length) last.text = r.text;
    } else {
      groups.push({ text: r.text, startT: r.t, endT: r.t, count: 1 });
    }
  }

  // Merge away single-frame OCR noise if flanked by the same caption
  const cleaned: typeof groups = [];
  for (let i = 0; i < groups.length; i++) {
    const cur = groups[i];
    const prev = cleaned[cleaned.length - 1];
    const next = groups[i + 1];
    if (cur.count === 1 && prev && next && captionsSimilar(prev.text, next.text)) {
      prev.endT = next.endT;
      prev.count += next.count;
      i += 1;
      continue;
    }
    if (prev && captionsSimilar(prev.text, cur.text)) {
      prev.endT = cur.endT;
      prev.count += cur.count;
      continue;
    }
    cleaned.push({ ...cur });
  }

  if (cleaned.length <= 1) {
    return singleFallback;
  }

  const segments: CaptionSegment[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    const g = cleaned[i];
    const start =
      i === 0 ? 0.15 : Math.round(((cleaned[i - 1].endT + g.startT) / 2) * 100) / 100;
    const end =
      i === cleaned.length - 1
        ? endAll
        : Math.round(((g.endT + cleaned[i + 1].startT) / 2) * 100) / 100;
    if (end - start < 0.6) continue;
    segments.push({
      file: `caption-${segments.length}.png`,
      text: adaptTitleForGirlCreator(g.text),
      style: "center",
      start,
      end,
    });
  }

  if (segments.length <= 1) return singleFallback;
  segments[0].start = 0.15;
  segments[segments.length - 1].end = endAll;
  return segments;
}

async function burnCaptionsAndAudio(opts: {
  silentConcatPath: string;
  refAudioPath: string;
  hasAudio: boolean;
  segments: CaptionSegment[];
  workDir: string;
  outputPath: string;
  durationSeconds: number;
}): Promise<boolean> {
  await renderTextPngs(opts.segments, opts.workDir, 2160, 3840);
  const activeSegs: Array<CaptionSegment & { pngPath: string }> = [];
  for (const seg of opts.segments) {
    const pngPath = path.join(opts.workDir, seg.file);
    const exists = await fs
      .access(pngPath)
      .then(() => true)
      .catch(() => false);
    if (exists) activeSegs.push({ ...seg, pngPath });
  }

  const titleBurned = activeSegs.length > 0;
  const args: string[] = ["-y", "-i", opts.silentConcatPath];
  for (const s of activeSegs) args.push("-i", s.pngPath);
  if (opts.hasAudio) args.push("-i", opts.refAudioPath);

  if (titleBurned) {
    const filters: string[] = [];
    for (let i = 0; i < activeSegs.length; i++) {
      const s = activeSegs[i];
      const inVideo = i === 0 ? "[0:v]" : `[v${i - 1}]`;
      const outVideo = i === activeSegs.length - 1 ? "[v]" : `[v${i}]`;
      const fullSpan =
        activeSegs.length === 1 && s.start <= 0.25 && s.end >= opts.durationSeconds - 0.25;
      filters.push(
        fullSpan
          ? `${inVideo}[${i + 1}:v]overlay=0:0${outVideo}`
          : `${inVideo}[${i + 1}:v]overlay=0:0:enable='between(t,${s.start.toFixed(2)},${s.end.toFixed(2)})'${outVideo}`,
      );
    }
    args.push("-filter_complex", filters.join(";"), "-map", "[v]");
    if (opts.hasAudio) args.push("-map", `${activeSegs.length + 1}:a`);
  } else {
    args.push("-map", "0:v");
    if (opts.hasAudio) args.push("-map", "1:a");
  }

  args.push(
    "-c:v",
    titleBurned ? "libx264" : "copy",
    ...(titleBurned ? ["-preset", "fast", "-crf", "16", "-pix_fmt", "yuv420p"] : []),
    ...(opts.hasAudio
      ? [
          "-af",
          `afade=t=in:st=0:d=0.35,afade=t=out:st=${Math.max(0.5, opts.durationSeconds - 0.55).toFixed(2)}:d=0.5`,
          "-c:a",
          "aac",
          "-b:a",
          "192k",
          "-shortest",
        ]
      : ["-an"]),
    "-movflags",
    "+faststart",
    opts.outputPath,
  );

  await runFfmpeg(args);
  return titleBurned;
}

async function detectSongAndTitle(opts: {
  meta: YtDlpReelMetadata;
  fallbackTitle: string | null;
  titleMode: "as-in-reel" | "custom";
  titleOverride?: string;
  durationSeconds: number;
  audioMode: "exact-reel-audio" | "youtube-matched" | "match-footage" | "both";
  frames: Array<{ atSeconds: number; base64Jpeg: string }>;
  framePaths: string[];
}): Promise<{ song: InstaDetectedSong; exactTitle: string }> {
  const { meta, fallbackTitle, titleMode, titleOverride, durationSeconds, audioMode, frames, framePaths } = opts;

  let track = meta.track;
  let artist = meta.artist;
  let source: InstaDetectedSong["source"] = track ? "metadata" : "reel-audio";
  let exactTitle = titleMode === "custom" ? (titleOverride ?? "").trim() : "";

  if (!track || !exactTitle) {
    const context = [
      meta.description ? `Description: ${meta.description.slice(0, 400)}` : "",
      !isAuthorPlaceholder(meta.title) && meta.title ? `Title: ${meta.title}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    if (frames.length > 0 || context) {
      const { data } = await generateJson(
        `Look closely at the attached frames from the Instagram Reel (and description below).
1. "exactTitle": Read the EXACT on-screen title / hook text shown in the reel frames word-for-word, keeping exact wording and casing. Do NOT return the author's name or "Video by ...".
2. "track": the background song title if visible or mentioned, else null.
3. "artist": the song artist if visible or mentioned, else null.

Metadata:
${context || "(none)"}

Respond with ONLY JSON: {"exactTitle": "...", "track": string|null, "artist": string|null}`,
        frames,
      );
      if (data && typeof data === "object") {
        const d = data as Record<string, unknown>;
        if (!exactTitle && typeof d.exactTitle === "string" && d.exactTitle.trim() && !isAuthorPlaceholder(d.exactTitle)) {
          exactTitle = d.exactTitle.trim().slice(0, 96);
        }
        if (!track && typeof d.track === "string" && d.track.trim()) {
          track = d.track.trim();
          source = "ai";
        }
        if (!artist && typeof d.artist === "string" && d.artist.trim()) {
          artist = d.artist.trim();
        }
      }
    }
  }

  // Local macOS Vision OCR fallback when no AI key is configured
  if (!exactTitle) {
    const ocrText = await ocrOpeningFrames(framePaths);
    if (ocrText && !isAuthorPlaceholder(ocrText)) {
      exactTitle = ocrText;
    }
  }

  if (!exactTitle) {
    exactTitle =
      cleanReelTitle(meta.description) ||
      cleanReelTitle(meta.title) ||
      cleanReelTitle(fallbackTitle) ||
      "Insta Reel";
  }

  const query = [track, artist].filter(Boolean).join(" ").trim();
  let matchedYoutubeUrl: string | null = null;
  let matchedYoutubeTitle: string | null = null;

  if (query) {
    try {
      const results = await searchMusic(query);
      if (results.length > 0) {
        const ranked = rankSongResults(results, {
          title: track ?? query,
          artist: artist ?? "",
        });
        matchedYoutubeUrl = ranked[0]?.url ?? null;
        matchedYoutubeTitle = ranked[0]?.title ?? null;
      }
    } catch {
      /* YouTube lookup is best-effort */
    }
  }

  return {
    exactTitle,
    song: {
      title: track,
      artist,
      query: query || "Original Reel Audio",
      source,
      matchedYoutubeUrl,
      matchedYoutubeTitle,
      partStartSeconds: 0,
      partEndSeconds: Math.round(durationSeconds * 100) / 100,
      audioMode,
    },
  };
}

type ReelIntent = {
  lightingPreference: "night" | "day" | "any";
  excludeCocos: number[];
  preferCocos: number[];
  excludeKeywords: string[];
  preferKeywords: string[];
  preferScenes: string[];
  excludeScenes: string[];
  preferMotion: "high" | "calm" | "any";
};

function preserveCaseReplace(word: string, replacement: string): string {
  if (word === word.toUpperCase()) return replacement.toUpperCase();
  if (word[0] && word[0] === word[0].toUpperCase()) {
    return replacement[0].toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

function adaptTitleForGirlCreator(title: string): string {
  const pairs: Array<[RegExp, string]> = [
    [/\bmasculine\b/gi, "feminine"],
    [/\bguys\b/gi, "girls"],
    [/\bguy\b/gi, "girl"],
    [/\bboys\b/gi, "girls"],
    [/\bboy\b/gi, "girl"],
    [/\bmen\b/gi, "women"],
    [/\bman\b/gi, "woman"],
    [/\bhimself\b/gi, "herself"],
    [/\bhis\b/gi, "her"],
    [/\bhim\b/gi, "her"],
    [/\bhe's\b/gi, "she's"],
    [/\bhe\b/gi, "she"],
  ];
  let out = title;
  for (const [re, rep] of pairs) {
    out = out.replace(re, (m) => preserveCaseReplace(m, rep));
  }
  return out;
}

async function analyzeReelIntent(
  title: string,
  description: string | null,
): Promise<ReelIntent> {
  const text = `${title} ${description ?? ""}`.toLowerCase();
  let lightingPreference: ReelIntent["lightingPreference"] = "any";
  const excludeCocos = new Set<number>();
  const preferCocos = new Set<number>();
  const excludeKeywords = new Set<string>();
  const preferKeywords = new Set<string>();
  const preferScenes = new Set<string>();
  const excludeScenes = new Set<string>();
  let preferMotion: ReelIntent["preferMotion"] = "any";

  if (
    /\b(midnight|night|late\s*night|tonight|dark|after\s*hours|insomnia|sleepless|moonlight|1\s*am|2\s*am|3\s*am|4\s*am)\b/.test(
      text,
    )
  ) {
    lightingPreference = "night";
    excludeKeywords.add("daylight");
    excludeKeywords.add("sunny");
    excludeKeywords.add("morning");
    preferKeywords.add("night");
    preferKeywords.add("midnight");
  } else if (
    /\b(morning|sunrise|daylight|sunny|sunshine|golden\s*hour|6\s*am|7\s*am|8\s*am)\b/.test(text)
  ) {
    lightingPreference = "day";
    excludeKeywords.add("midnight");
    preferKeywords.add("morning");
    preferKeywords.add("daylight");
  }

  // Anti-phone / digital detox / "it was that damn phone" -> exclude devices & prefer nature clips
  if (
    /\b(damn\s*phone|that\s*phone|your\s*phone|my\s*phone|no\s*phone|off\s*phone|screen\s*time|digital\s*detox|doom\s*scroll|scrolling|devices?|screens?)\b/.test(
      text,
    )
  ) {
    for (const id of [77, 73, 72, 74, 75, 76]) excludeCocos.add(id);
    for (const kw of ["phone", "laptop", "screen", "scroll", "typing"]) excludeKeywords.add(kw);
    preferScenes.add("nature");
    for (const kw of ["nature", "outdoor", "tree", "sky", "park"]) preferKeywords.add(kw);
  }

  if (/\b(bike|biking|ride|riding|motorcycle|cycling)\b/.test(text)) {
    preferCocos.add(2);
    preferCocos.add(4);
    preferScenes.add("nature");
    preferMotion = "high";
    for (const kw of ["bike", "ride", "cycling", "road"]) preferKeywords.add(kw);
  }
  const isAntiDevice =
    /\b(damn\s*phone|that\s*phone|your\s*phone|my\s*phone|no\s*phone|off\s*phone|screen\s*time|digital\s*detox|doom\s*scroll|scrolling|devices?|screens?)\b/.test(
      text,
    );
  if (
    /\b(workout|gym|pushups?|exercise|exercising|fitness|training|comeback|build\s*yourself|discipline|grind|skill|hustle|focus|productive|schedule|character\s*development|work)\b/.test(
      text,
    )
  ) {
    preferMotion = "high";
    if (!isAntiDevice) {
      preferCocos.add(73); // laptop / computer work
      preferCocos.add(76); // keyboard
    }
    for (const kw of ["pushup", "workout", "gym", "exercise", "fitness", "run", "laptop", "computer", "typing", "bike"]) {
      preferKeywords.add(kw);
    }
  }
  if (/\b(coffee|tea|cook|cooking|cozy|calm|peace|enjoy\s*it|alone|chill)\b/.test(text)) {
    if (preferMotion === "any") preferMotion = "calm";
    preferCocos.add(47);
    preferCocos.add(50);
    preferCocos.add(51);
    for (const kw of ["coffee", "tea", "cook", "cozy", "calm"]) preferKeywords.add(kw);
  }

  try {
    const { data } = await generateJson(
      `Analyze this Instagram Reel's title and description for a female creator to decide which clips from her library should be INCLUDED or EXCLUDED.
Title: "${title}"
Description: "${(description ?? "").slice(0, 300)}"

Rules:
- If the reel is about midnight/night/late-night, set "lightingPreference": "night" (so daylight clips are excluded).
- If the reel is about morning/daylight/sunrise, set "lightingPreference": "day".
- If the reel criticizes phones/screens/devices (e.g. "mom was right, it was that damn phone"), set "avoidDevices": true so clips where she uses a phone/laptop/screen are excluded.
- Give short lowercase "preferKeywords" (e.g. ["night","cozy","workout","bike"]) and "excludeKeywords".

Respond ONLY with JSON: {"lightingPreference": "night"|"day"|"any", "avoidDevices": boolean, "preferKeywords": string[], "excludeKeywords": string[]}`,
      [],
    );
    if (data && typeof data === "object") {
      const d = data as Record<string, unknown>;
      if (lightingPreference === "any" && (d.lightingPreference === "night" || d.lightingPreference === "day")) {
        lightingPreference = d.lightingPreference;
      }
      if (d.avoidDevices === true) {
        for (const id of [77, 73, 72, 74, 75, 76]) excludeCocos.add(id);
        for (const kw of ["phone", "laptop", "screen", "scroll"]) excludeKeywords.add(kw);
        preferScenes.add("nature");
      }
      if (Array.isArray(d.preferKeywords)) {
        for (const k of d.preferKeywords) {
          if (typeof k === "string" && k.trim()) preferKeywords.add(k.trim().toLowerCase());
        }
      }
      if (Array.isArray(d.excludeKeywords)) {
        for (const k of d.excludeKeywords) {
          if (typeof k === "string" && k.trim()) excludeKeywords.add(k.trim().toLowerCase());
        }
      }
    }
  } catch {
    /* local intent rules already applied */
  }

  return {
    lightingPreference,
    excludeCocos: Array.from(excludeCocos),
    preferCocos: Array.from(preferCocos),
    excludeKeywords: Array.from(excludeKeywords),
    preferKeywords: Array.from(preferKeywords),
    preferScenes: Array.from(preferScenes),
    excludeScenes: Array.from(excludeScenes),
    preferMotion,
  };
}

type MatchSource = {
  id: string;
  path: string;
  durationSeconds: number;
  sourceType: "library" | "youtube";
  name: string;
  tags?: string[];
  sceneLabel?: string;
};

async function ingestYoutubeSources(opts: {
  youtubeUrls: string[];
  workDir: string;
  onStatus: (detail: string) => void;
}): Promise<{ sources: MatchSource[]; errors: string[] }> {
  const sources: MatchSource[] = [];
  const errors: string[] = [];
  const ytRoot = path.join(opts.workDir, "yt-sources");
  await fs.mkdir(ytRoot, { recursive: true });

  for (let idx = 0; idx < opts.youtubeUrls.length; idx++) {
    const url = opts.youtubeUrls[idx];
    const dir = path.join(ytRoot, `yt-${idx}`);
    await fs.mkdir(dir, { recursive: true });
    opts.onStatus(`Fetching YouTube source ${idx + 1}/${opts.youtubeUrls.length}…`);
    try {
      const dl = await downloadVideoToDir(url, dir, undefined, `yt-${idx}`, 2160);
      const probe = await probeMedia(dl.filePath);
      if (probe.durationSeconds < 1) {
        errors.push(`YouTube ${idx + 1}: video duration too short`);
        continue;
      }
      sources.push({
        id: `yt-${idx}`,
        path: dl.filePath,
        durationSeconds: probe.durationSeconds,
        sourceType: "youtube",
        name: (dl.title || `YouTube ${idx + 1}`).slice(0, 42),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`YouTube ${idx + 1}: ${msg}`);
    }
  }

  return { sources, errors };
}

async function matchClipsVisually(opts: {
  refVideo: string;
  shots: Array<{ index: number; startAt: number; durationSeconds: number }>;
  sources: MatchSource[];
  workDir: string;
  penalizeClipIds?: Record<string, number>;
  intent?: ReelIntent;
}): Promise<InstaShotMatch[]> {
  const specPath = path.join(opts.workDir, "match-spec.json");
  await fs.writeFile(
    specPath,
    JSON.stringify({
      refVideo: opts.refVideo,
      shots: opts.shots,
      sources: opts.sources,
      penalizeSourceIds: opts.penalizeClipIds ?? {},
      intent: opts.intent ?? null,
    }),
    "utf8",
  );

  try {
    const { stdout } = await execFileAsync(
      "python3",
      [path.join(PROJECT_ROOT, "lib", "insta_match.py"), specPath],
      { timeout: 300000, maxBuffer: 16 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout) as {
      matches?: Array<{
        index: number;
        clipId: string | null;
        clipName: string | null;
        sourceType?: "library" | "youtube";
        clipIn: number;
        clipOut: number;
        matchReason: string;
      }>;
    };
    const byIdx = new Map((parsed.matches ?? []).map((m) => [m.index, m]));
    return opts.shots.map((shot) => {
      const m = byIdx.get(shot.index);
      return {
        index: shot.index,
        startAt: shot.startAt,
        durationSeconds: shot.durationSeconds,
        refDescription: `Shot ${shot.index + 1} (${shot.durationSeconds.toFixed(1)}s)`,
        clipId: m?.clipId ?? null,
        clipName: m?.clipName ?? null,
        sourceType: m?.sourceType ?? "library",
        clipIn: m?.clipIn ?? 0,
        clipOut: m?.clipOut ?? shot.durationSeconds,
        matchReason: m?.matchReason ?? "Visual composition match",
      };
    });
  } finally {
    await fs.unlink(specPath).catch(() => undefined);
  }
}

function buildColorGradeFilter(
  grade: InstaColorGrade,
  refColor: { r: number; g: number; b: number } | null,
  clipColor?: { r: number; g: number; b: number } | null,
): string {
  switch (grade) {
    case "natural":
      return "null";
    case "cinematic-warm":
      return "eq=contrast=1.03:saturation=1.08:brightness=0.02,colorbalance=rs=0.02:gs=0.005:bs=-0.02:rm=0.015:bm=-0.01,unsharp=5:5:0.35:5:5:0.0";
    case "crisp-editorial":
      return "eq=contrast=1.04:saturation=1.03:brightness=0.02,unsharp=5:5:0.45:5:5:0.0";
    case "moody-film":
      return "eq=contrast=1.04:saturation=0.95:brightness=0.01,colorbalance=rs=-0.01:bs=0.02:rh=0.01,unsharp=5:5:0.35:5:5:0.0";
    case "vibrant-clean":
      return "eq=contrast=1.03:saturation=1.10:brightness=0.02,unsharp=5:5:0.4:5:5:0.0";
    case "match-reel":
    default: {
      // Ultra-light natural polish — never darkens or over-grades clips
      const target = refColor ?? { r: 132, g: 128, b: 122 };
      const clip = clipColor ?? target;
      const clipLuma = (clip.r + clip.g + clip.b) / (3 * 255);
      const targetLuma = (target.r + target.g + target.b) / (3 * 255);
      const brightDelta = Math.max(0.0, Math.min(0.06, (targetLuma - clipLuma) * 0.25 + 0.01));
      const clamp = (v: number) => Math.max(-0.035, Math.min(0.035, v)).toFixed(3);
      const rs = clamp((target.r - clip.r) / 1400);
      const gs = clamp((target.g - clip.g) / 1400);
      const bs = clamp((target.b - clip.b) / 1400);
      return `eq=contrast=1.02:saturation=1.04:brightness=${brightDelta.toFixed(3)},colorbalance=rs=${rs}:gs=${gs}:bs=${bs},unsharp=5:5:0.35:5:5:0.0`;
    }
  }
}

function scaleFilterForDimension(dimension: "fit" | "fill" | "square" | "4x5" = "fit"): string[] {
  switch (dimension) {
    case "fill":
      return [
        "scale=2160:3840:force_original_aspect_ratio=increase:flags=lanczos",
        "crop=2160:3840",
      ];
    case "square":
      return [
        "scale=2160:2160:force_original_aspect_ratio=increase:flags=lanczos",
        "crop=2160:2160",
        "pad=2160:3840:(ow-iw)/2:(oh-ih)/2:color=black",
      ];
    case "4x5":
      return [
        "scale=2160:2700:force_original_aspect_ratio=increase:flags=lanczos",
        "crop=2160:2700",
        "pad=2160:3840:(ow-iw)/2:(oh-ih)/2:color=black",
      ];
    case "fit":
    default:
      return [
        "scale=2160:3840:force_original_aspect_ratio=decrease:flags=lanczos",
        "pad=2160:3840:(ow-iw)/2:(oh-ih)/2:color=black",
      ];
  }
}

async function renderShotSegment(opts: {
  srcPath: string;
  segPath: string;
  clipIn: number;
  clipOut: number;
  durationSeconds: number;
  colorGrade: InstaColorGrade;
  refColor: { r: number; g: number; b: number } | null;
  dimension?: "fit" | "fill" | "square" | "4x5";
}): Promise<void> {
  const clipColor = await extractMeanColor(
    opts.srcPath,
    opts.clipIn + Math.max(0.2, (opts.clipOut - opts.clipIn) * 0.5),
  ).catch(() => null);
  const gradeFilter = buildColorGradeFilter(opts.colorGrade, opts.refColor, clipColor);

  const available = Math.max(0.5, opts.clipOut - opts.clipIn);
  const needsStretch = available < opts.durationSeconds - 0.05;
  const ptsFactor = needsStretch
    ? Math.min(1.6, opts.durationSeconds / available)
    : 1.0;

  const filter = [
    ...(ptsFactor > 1.01 ? [`setpts=${ptsFactor.toFixed(4)}*PTS`] : []),
    gradeFilter,
    ...scaleFilterForDimension(opts.dimension ?? "fit"),
    "fps=60",
    "format=yuv420p",
  ].join(",");

  await runFfmpeg([
    "-y",
    "-ss",
    opts.clipIn.toFixed(2),
    "-t",
    opts.durationSeconds.toFixed(2),
    "-i",
    opts.srcPath,
    "-vf",
    filter,
    "-t",
    opts.durationSeconds.toFixed(2),
    "-an",
    "-c:v",
    "libx264",
    "-preset",
    "fast",
    "-crf",
    "16",
    "-movflags",
    "+faststart",
    opts.segPath,
  ]);
}

async function runFfmpeg(args: string[], cwd?: string): Promise<void> {
  const ffmpeg = await resolveFfmpeg();
  if (!ffmpeg) throw new Error("FFmpeg not found.");
  await execFileAsync(ffmpeg, args, { maxBuffer: 64 * 1024 * 1024, cwd });
}

async function selectSongMatchingFootage(opts: {
  sourcePaths: string[];
  clips: LibraryClip[];
  refDuration: number;
  refAudioPath: string;
  hasRefAudio: boolean;
  workDir: string;
  exactTitle: string;
}): Promise<{
  song: InstaDetectedSong;
  audioPath: string;
  beatTimes: number[];
} | null> {
  const { sourcePaths, clips, refDuration, refAudioPath, hasRefAudio, workDir, exactTitle } = opts;
  if (sourcePaths.length === 0) return null;

  let energy: "calm" | "medium" | "high" = "medium";
  let theme = "aesthetic";
  let musicQuery = "aesthetic indie song official audio";

  const [footageResult, refBeats] = await Promise.all([
    execFileAsync(
      "python3",
      [path.join(PROJECT_ROOT, "lib", "footage_analyzer.py"), ...sourcePaths.slice(0, 24)],
      { timeout: 60000, maxBuffer: 8 * 1024 * 1024 },
    ).catch(() => null),
    hasRefAudio ? analyzeSongBeats(refAudioPath).catch(() => null) : Promise.resolve(null),
  ]);

  if (footageResult?.stdout) {
    try {
      const parsed = JSON.parse(footageResult.stdout) as {
        energy?: "calm" | "medium" | "high";
        theme?: string;
        musicQuery?: string;
      };
      if (parsed.energy) energy = parsed.energy;
      if (parsed.theme) theme = parsed.theme;
      if (parsed.musicQuery) musicQuery = parsed.musicQuery;
    } catch {
      /* use defaults */
    }
  }

  const refBpm = refBeats?.bpm ?? null;
  if (refBpm && refBpm < 95 && energy === "high") energy = "medium";
  if (refBpm && refBpm >= 115 && energy === "calm") energy = "medium";

  const tagContext = clips
    .slice(0, 12)
    .map((c) => `${c.name} (${c.tags.join(",")})`)
    .join("; ");
  const { data: aiQuery } = await generateJson(
    `Choose a single real song search query (NOT a playlist or compilation) that matches:
- Energy: "${energy}"${refBpm ? ` (around ${Math.round(refBpm)} BPM)` : ""}
- Theme: "${theme}"
- Reel title: "${exactTitle}"
- Clips: ${tagContext || "(none)"}
Respond with ONLY JSON: {"query": "song or artist + mood, 3-6 words, no playlist"}`,
  );
  if (aiQuery && typeof aiQuery === "object" && typeof (aiQuery as { query?: unknown }).query === "string") {
    const q = (aiQuery as { query: string }).query.trim();
    if (q) musicQuery = q.slice(0, 120);
  }

  try {
    const results = await searchMusic(musicQuery);
    if (results.length === 0) return null;
    const ranked = rankSongResults(results, { title: musicQuery, artist: "" });
    const pick = ranked[0] ?? results[0];
    if (!pick?.url) return null;

    const dl = await downloadAudioToDir(pick.url, workDir, "matched-song");
    const songDur = await probeAudioDuration(dl.filePath).catch(() => 0);
    const beats = await analyzeSongBeats(dl.filePath).catch(() => null);

    // Pick the densest beat/chorus window in the middle 20%..75% of the song
    const maxStart = Math.max(0, songDur - refDuration - 1);
    let startAt = Math.min(maxStart, songDur > refDuration * 2 ? songDur * 0.28 : 0);
    const onsets = beats?.onsets ?? [];
    if (onsets.length > 4 && maxStart > 2) {
      let bestCount = -1;
      let bestStart = startAt;
      const minWin = Math.min(maxStart, songDur * 0.18);
      const maxWin = Math.min(maxStart, songDur * 0.78);
      for (const onset of onsets) {
        if (onset < minWin || onset > maxWin) continue;
        const count = onsets.filter((o) => o >= onset && o <= onset + refDuration).length;
        if (count > bestCount) {
          bestCount = count;
          bestStart = onset;
        }
      }
      startAt = bestStart;
    }

    const outAudio = path.join(workDir, "exact-song-part.m4a");
    await runFfmpeg([
      "-y",
      "-ss",
      startAt.toFixed(2),
      "-t",
      refDuration.toFixed(2),
      "-i",
      dl.filePath,
      "-vn",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      outAudio,
    ]);

    const relativeBeats = onsets
      .map((t) => Math.round((t - startAt) * 100) / 100)
      .filter((t) => t > 0.4 && t < refDuration - 0.4);

    return {
      audioPath: outAudio,
      beatTimes: relativeBeats,
      song: {
        title: pick.title,
        artist: pick.channel,
        query: musicQuery,
        source: "ai",
        matchedYoutubeUrl: pick.url,
        matchedYoutubeTitle: pick.title,
        partStartSeconds: Math.round(startAt * 100) / 100,
        partEndSeconds: Math.round((startAt + refDuration) * 100) / 100,
        audioMode: "match-footage",
        energy,
        theme,
      },
    };
  } catch {
    return null;
  }
}

export type RunInstaUploadInput = {
  id: string;
  reelUrl: string;
  clips: LibraryClip[];
  clipPaths: Map<string, string>;
  youtubeUrls?: string[];
  colorGrade: InstaColorGrade;
  titleMode?: "as-in-reel" | "custom";
  titleOverride?: string;
  audioMode: "exact-reel-audio" | "youtube-matched" | "match-footage" | "both";
  initialMeta: InstaUploadJobMeta;
  penalizeClipIds?: Record<string, number>;
  useSelectedSequence?: boolean;
  fixedClipDuration?: number;
  titleTiming?: "till-end" | "sync-captions";
};

function buildBeatSyncedBoundaries(
  cuts: number[],
  beatTimes: number[],
  refDuration: number,
): number[] {
  const sortedBeats = [...beatTimes]
    .filter((t) => Number.isFinite(t) && t > 0.45 && t < refDuration - 0.45)
    .sort((a, b) => a - b);

  // 1. Snap inspiration-reel cuts to the nearest beat within 0.38s
  const snapped = cuts
    .filter((c) => Number.isFinite(c) && c > 0.45 && c < refDuration - 0.45)
    .map((c) => {
      if (sortedBeats.length === 0) return c;
      const nearest = sortedBeats.reduce((b, cur) =>
        Math.abs(cur - c) < Math.abs(b - c) ? cur : b,
      );
      return Math.abs(nearest - c) <= 0.38 ? nearest : c;
    })
    .sort((a, b) => a - b);

  // Deduplicate cuts closer than 0.55s
  const mergedCuts: number[] = [];
  for (const c of snapped) {
    const prev = mergedCuts.length > 0 ? mergedCuts[mergedCuts.length - 1] : 0;
    if (c - prev >= 0.55 && refDuration - c >= 0.55) {
      mergedCuts.push(c);
    }
  }

  // 2. Intelligently subdivide shots (>1.85s) on strong song beats
  const baseBounds = [0, ...mergedCuts, refDuration];
  if (sortedBeats.length === 0) return baseBounds;

  const finalCuts = [...mergedCuts];
  const maxTotalShots = 20;
  for (let i = 0; i < baseBounds.length - 1; i++) {
    if (finalCuts.length + 1 >= maxTotalShots) break;
    const segStart = baseBounds[i];
    const segEnd = baseBounds[i + 1];
    if (segEnd - segStart <= 1.85) continue;

    let cursor = segStart;
    for (const beat of sortedBeats) {
      if (finalCuts.length + 1 >= maxTotalShots) break;
      if (beat - cursor >= 0.90 && segEnd - beat >= 0.85) {
        finalCuts.push(beat);
        cursor = beat;
        if (segEnd - cursor <= 1.75) break;
      }
    }
  }

  return [0, ...Array.from(new Set(finalCuts)).sort((a, b) => a - b), refDuration];
}

export async function getRecentUsedClipCounts(limitJobs = 12): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  try {
    const root = instaUploadRoot();
    const dirs = await fs.readdir(root);
    const metas: InstaUploadJobMeta[] = [];
    for (const id of dirs) {
      const m = await readJson<InstaUploadJobMeta>(instaUploadMetaPath(id)).catch(() => null);
      if (m && m.status === "ready") metas.push(m);
    }
    metas.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const m of metas.slice(0, limitJobs)) {
      const seenInJob = new Set(
        (m.shots ?? []).map((s) => s.clipId).filter((cid): cid is string => Boolean(cid)),
      );
      for (const cid of seenInJob) {
        counts[cid] = (counts[cid] ?? 0) + 1;
      }
    }
  } catch {
    /* ignore if no jobs yet */
  }
  return counts;
}

export async function runInstaUploadJob(input: RunInstaUploadInput): Promise<InstaUploadJobMeta> {
  const { id, reelUrl, clips, clipPaths, colorGrade, titleOverride, audioMode } = input;
  const titleMode = input.titleMode ?? "as-in-reel";
  const youtubeUrls = input.youtubeUrls ?? [];
  const jobDir = instaUploadDir(id);
  const workDir = path.join(jobDir, "work");
  const metaPath = instaUploadMetaPath(id);
  await ensureInstaUploadDirs(id);

  let meta: InstaUploadJobMeta = { ...input.initialMeta };
  const save = async (patch: Partial<InstaUploadJobMeta>) => {
    meta = { ...meta, ...patch, updatedAt: new Date().toISOString() };
    await writeJson(metaPath, meta);
  };

  try {
    // 1. Download inspiration reel + inspect metadata
    await save({
      status: "downloading",
      progress: 10,
      detail: "Fetching inspiration reel & metadata…",
    });

    const [reelMeta, download] = await Promise.all([
      inspectReelMetadata(reelUrl),
      downloadVideoToDir(
        reelUrl,
        jobDir,
        (pct) => {
          void save({ progress: Math.min(28, 10 + Math.round(pct * 0.18)) });
        },
        "reference",
      ),
    ]);

    const probe = await probeMedia(download.filePath);
    const refDuration = Math.max(3, Math.min(90, probe.durationSeconds));

    // 2. Detect song, exact part, and exact title from reel frames
    await save({
      status: "detecting-song",
      progress: 35,
      detail: "Reading reel frames for exact title & detecting song…",
      reelTitle: isAuthorPlaceholder(reelMeta.title) ? null : reelMeta.title,
    });

    const { frames: openingFrames, filePaths: openingFramePaths } = await sampleOpeningFrames(
      download.filePath,
      refDuration,
      workDir,
    );
    const { song, exactTitle: rawTitle } = await detectSongAndTitle({
      meta: reelMeta,
      fallbackTitle: download.title,
      titleMode,
      titleOverride,
      durationSeconds: refDuration,
      audioMode,
      frames: openingFrames,
      framePaths: openingFramePaths,
    });
    const exactTitle =
      titleMode === "as-in-reel" ? adaptTitleForGirlCreator(rawTitle) : rawTitle;
    const reelIntent = await analyzeReelIntent(exactTitle, reelMeta.description);
    await Promise.all(openingFramePaths.map((p) => fs.unlink(p).catch(() => undefined)));

    const refAudioPath = path.join(workDir, "exact-song-part.m4a");
    let hasAudio = false;
    if (probe.hasAudio) {
      await runFfmpeg([
        "-y",
        "-i",
        download.filePath,
        "-t",
        refDuration.toFixed(2),
        "-vn",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        refAudioPath,
      ]);
      hasAudio = true;
    }

    // 3. Gather all candidate video sources (Insta Library + YouTube videos)
    const allSources: MatchSource[] = [];
    const sourcePathMap = new Map<string, string>();
    for (const clip of clips) {
      const p = clipPaths.get(clip.id);
      if (p) {
        allSources.push({
          id: clip.id,
          path: p,
          durationSeconds: clip.durationSeconds,
          sourceType: "library",
          name: clip.name,
          tags: clip.tags,
          sceneLabel: clip.sceneLabel,
        });
        sourcePathMap.set(clip.id, p);
      }
    }

    let ytErrors: string[] = [];
    if (youtubeUrls.length > 0) {
      const ytResult = await ingestYoutubeSources({
        youtubeUrls,
        workDir,
        onStatus: (detail) => {
          void save({ status: "matching", progress: 48, detail });
        },
      });
      for (const s of ytResult.sources) {
        allSources.push(s);
        sourcePathMap.set(s.id, s.path);
      }
      ytErrors = ytResult.errors;
    }

    if (allSources.length === 0) {
      throw new Error(
        ytErrors.length > 0
          ? ytErrors.join(" | ")
          : "No usable clips or YouTube video moments could be loaded.",
      );
    }

    // 4. Analyze footage energy/theme & song beats according to audioMode
    let activeSong = song;
    let beatTimes: number[] = [];
    if (audioMode === "match-footage") {
      await save({
        status: "detecting-song",
        progress: 50,
        detail: "Analyzing your library footage energy & theme to pick a matching song…",
        exactTitle,
      });
      const matchedAudio = await selectSongMatchingFootage({
        sourcePaths: allSources.map((s) => s.path),
        clips,
        refDuration,
        refAudioPath,
        hasRefAudio: hasAudio,
        workDir,
        exactTitle,
      });
      if (matchedAudio) {
        activeSong = matchedAudio.song;
        beatTimes = matchedAudio.beatTimes;
        hasAudio = true;
      }
    } else if (audioMode === "both") {
      await save({
        status: "detecting-song",
        progress: 50,
        detail: "Matching footage energy + syncing to exact reel song beats…",
        exactTitle,
      });
      const [footageRes, refBeats] = await Promise.all([
        execFileAsync(
          "python3",
          [path.join(PROJECT_ROOT, "lib", "footage_analyzer.py"), ...allSources.slice(0, 24).map((s) => s.path)],
          { timeout: 60000, maxBuffer: 8 * 1024 * 1024 },
        ).catch(() => null),
        hasAudio ? analyzeSongBeats(refAudioPath).catch(() => null) : Promise.resolve(null),
      ]);
      if (refBeats?.onsets?.length) {
        beatTimes = refBeats.onsets.filter((t) => t > 0.4 && t < refDuration - 0.4);
      }
      if (footageRes?.stdout) {
        try {
          const parsed = JSON.parse(footageRes.stdout) as {
            energy?: "calm" | "medium" | "high";
            theme?: string;
          };
          activeSong = {
            ...song,
            audioMode: "both",
            energy: parsed.energy,
            theme: parsed.theme,
          };
        } catch {
          /* keep song */
        }
      }
    } else if (hasAudio) {
      const refBeats = await analyzeSongBeats(refAudioPath).catch(() => null);
      if (refBeats?.onsets?.length) {
        beatTimes = refBeats.onsets.filter((t) => t > 0.4 && t < refDuration - 0.4);
      }
    }

    // 5. Visually match each shot of the inspiration reel to the best source moments
    await save({
      status: "matching",
      progress: 56,
      detail:
        beatTimes.length > 0
          ? `Syncing ${beatTimes.length} song beats with reel cuts & matching clips…`
          : "Visually matching your clips to each shot…",
      exactTitle,
      detectedSong: activeSong,
    });

    const rawShots: Array<{ index: number; startAt: number; durationSeconds: number }> = [];
    let effectiveDuration = refDuration;
    if (input.fixedClipDuration && input.fixedClipDuration > 0.5) {
      const count = input.useSelectedSequence
        ? allSources.length
        : Math.max(1, Math.round(refDuration / input.fixedClipDuration));
      let cursor = 0;
      for (let i = 0; i < count; i++) {
        const dur = input.fixedClipDuration;
        rawShots.push({
          index: i,
          startAt: Math.round(cursor * 100) / 100,
          durationSeconds: dur,
        });
        cursor += dur;
      }
      effectiveDuration = Math.round(cursor * 100) / 100;
      if (hasAudio && effectiveDuration > refDuration + 0.2) {
        // Re-extract audio up to effectiveDuration if clips total longer than reference
        const refExtAudio = path.join(workDir, "exact-song-part-ext.m4a");
        await runFfmpeg([
          "-y",
          "-stream_loop",
          "-1",
          "-i",
          refAudioPath,
          "-t",
          effectiveDuration.toFixed(2),
          "-c:a",
          "aac",
          "-b:a",
          "192k",
          refExtAudio,
        ]).catch(() => undefined);
        const extExists = await fs
          .access(refExtAudio)
          .then(() => true)
          .catch(() => false);
        if (extExists) {
          await fs.rename(refExtAudio, refAudioPath);
        }
      }
    } else {
      const cuts = await detectSceneCuts(download.filePath, refDuration);
      const boundaries = buildBeatSyncedBoundaries(cuts, beatTimes, refDuration);
      for (let i = 0; i < boundaries.length - 1; i++) {
        const dur = boundaries[i + 1] - boundaries[i];
        if (dur < 0.45) continue;
        rawShots.push({
          index: rawShots.length,
          startAt: Math.round(boundaries[i] * 100) / 100,
          durationSeconds: Math.round(dur * 100) / 100,
        });
      }
      if (rawShots.length === 0) {
        rawShots.push({ index: 0, startAt: 0, durationSeconds: refDuration });
      }
    }

    const seqShots =
      input.useSelectedSequence && allSources.length > 0 && rawShots.length > allSources.length
        ? rawShots.slice(0, allSources.length).map((s, idx) =>
            idx === allSources.length - 1
              ? {
                  ...s,
                  durationSeconds: Math.round((effectiveDuration - s.startAt) * 100) / 100,
                }
              : s,
          )
        : rawShots;

    const matchedShots: InstaShotMatch[] =
      input.useSelectedSequence && allSources.length > 0
        ? seqShots.map((shot, idx) => {
            const src = allSources[idx];
            const clipOut = Math.round(Math.min(src.durationSeconds, shot.durationSeconds) * 100) / 100;
            return {
              index: shot.index,
              startAt: shot.startAt,
              durationSeconds: shot.durationSeconds,
              refDescription: `Shot ${shot.index + 1} (${shot.durationSeconds.toFixed(1)}s)`,
              clipId: src.id,
              clipName: src.name,
              sourceType: src.sourceType,
              clipIn: 0,
              clipOut,
              matchReason: `Selected sequence (#${idx + 1})`,
            };
          })
        : await matchClipsVisually({
            refVideo: download.filePath,
            shots: rawShots,
            sources: allSources,
            workDir,
            penalizeClipIds: input.penalizeClipIds,
            intent: reelIntent,
          });

    await save({
      shots: matchedShots,
      progress: 64,
      detail: `Color grading & rendering ${matchedShots.length} landscape-in-vertical shots…`,
      status: "rendering",
    });

    // 6. Render each shot in landscape inside a 9:16 vertical frame + per-clip auto color grade
    const overallRefColor = await extractMeanColor(download.filePath, refDuration / 2).catch(() => null);
    const segmentFiles: string[] = [];

    for (let i = 0; i < matchedShots.length; i++) {
      const shot = matchedShots[i];
      const srcPath = shot.clipId ? sourcePathMap.get(shot.clipId) : null;
      if (!srcPath) continue;

      const shotRefColor =
        (await extractMeanColor(download.filePath, shot.startAt + shot.durationSeconds * 0.5).catch(
          () => null,
        )) ?? overallRefColor;
      const segPath = path.join(workDir, `seg-${String(i).padStart(3, "0")}.mp4`);
      await renderShotSegment({
        srcPath,
        segPath,
        clipIn: shot.clipIn,
        clipOut: shot.clipOut,
        durationSeconds: shot.durationSeconds,
        colorGrade,
        refColor: shotRefColor,
      });
      segmentFiles.push(segPath);
      await save({
        progress: 65 + Math.round(((i + 1) / matchedShots.length) * 20),
      });
    }

    if (segmentFiles.length === 0) {
      throw new Error("Could not render any matched clips.");
    }

    const concatListPath = path.join(workDir, "concat.txt");
    await fs.writeFile(
      concatListPath,
      segmentFiles.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join("\n"),
      "utf8",
    );

    const silentConcatPath = path.join(workDir, "concat.mp4");
    await runFfmpeg([
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatListPath,
      "-c:v",
      "copy",
      silentConcatPath,
    ]);

    // 6. Burn exact centered title / timed changing captions + mux exact song part
    await save({ progress: 90, detail: "Syncing caption timing & exact song part…" });

    const captionSegments =
      input.titleTiming === "sync-captions"
        ? await detectCaptionSegments({
            videoPath: download.filePath,
            durationSeconds: effectiveDuration,
            exactTitle,
            titleMode,
            workDir,
          })
        : [
            {
              file: "exact-title.png",
              text: exactTitle,
              style: "center" as const,
              start: 0.15,
              end: Math.max(1.5, effectiveDuration),
            },
          ];
    await writeJson(path.join(workDir, "caption-segments.json"), captionSegments).catch(() => undefined);

    const outputFileName = "insta-reel.mp4";
    const outputPath = path.join(jobDir, outputFileName);
    const titleBurned = await burnCaptionsAndAudio({
      silentConcatPath,
      refAudioPath,
      hasAudio,
      segments: captionSegments,
      workDir,
      outputPath,
      durationSeconds: effectiveDuration,
    });

    const clipsUsed = Array.from(
      new Set(matchedShots.map((s) => s.clipName).filter((n): n is string => Boolean(n))),
    );

    await save({
      status: "ready",
      progress: 100,
      detail: "Exact Insta reel ready!",
      result: {
        fileName: outputFileName,
        durationSeconds: Math.round(effectiveDuration * 100) / 100,
        shotsCount: matchedShots.length,
        clipsUsed,
        titleBurned,
      },
    });
    return meta;
  } catch (err) {
    const message = err instanceof Error ? err.message : "Insta reel generation failed.";
    await save({ status: "error", detail: message, error: message });
    return meta;
  }
}

export async function retitleInstaUploadJob(
  id: string,
  newTitle: string,
  preserveSegments = false,
  titleDurationSeconds: number | "full" = "full",
): Promise<InstaUploadJobMeta> {
  const metaPath = instaUploadMetaPath(id);
  const meta = await readJson<InstaUploadJobMeta>(metaPath);
  if (!meta) {
    throw new Error("Insta job not found.");
  }
  const cleanTitle = newTitle.trim().slice(0, 96);
  if (!cleanTitle) {
    throw new Error("Title cannot be empty.");
  }

  const jobDir = instaUploadDir(id);
  const workDir = path.join(jobDir, "work");
  const silentConcatPath = path.join(workDir, "silent-concat.mp4");
  const refAudioPath = path.join(workDir, "exact-song-part.m4a");
  const outputPath = path.join(jobDir, meta.result?.fileName || "insta-reel.mp4");
  const tmpOutPath = path.join(workDir, `retitle-${Date.now()}.mp4`);

  await fs.access(silentConcatPath).catch(() => {
    throw new Error("Base rendered video not found for this reel; cannot re-burn title.");
  });
  const hasAudio = await fs
    .access(refAudioPath)
    .then(() => true)
    .catch(() => false);

  const dur = meta.result?.durationSeconds ?? 12;
  let segments: CaptionSegment[] | null = null;
  if (preserveSegments) {
    const savedSegs = await readJson<CaptionSegment[]>(
      path.join(workDir, "caption-segments.json"),
    ).catch(() => null);
    if (Array.isArray(savedSegs) && savedSegs.length > 0) {
      segments = savedSegs.map((s, idx) =>
        idx === savedSegs.length - 1 ? { ...s, end: Math.max(s.start + 0.8, dur) } : s,
      );
    }
  }
  if (!segments) {
    const endAt =
      titleDurationSeconds === "full"
        ? Math.max(1.5, dur)
        : Math.min(dur, Math.max(1.0, titleDurationSeconds));
    const startAt = titleDurationSeconds === "full" ? 0.0 : 0.15;
    segments = [
      { file: "exact-title.png", text: cleanTitle, style: "center", start: startAt, end: endAt },
    ];
    await writeJson(path.join(workDir, "caption-segments.json"), segments).catch(() => undefined);
  }

  const titleBurned = await burnCaptionsAndAudio({
    silentConcatPath,
    refAudioPath,
    hasAudio,
    segments,
    workDir,
    outputPath: tmpOutPath,
    durationSeconds: dur,
  });
  await fs.rename(tmpOutPath, outputPath);

  const updated: InstaUploadJobMeta = {
    ...meta,
    titleMode: preserveSegments ? meta.titleMode : "custom",
    exactTitle: cleanTitle,
    detail: preserveSegments ? meta.detail : "Title updated!",
    updatedAt: new Date().toISOString(),
    result: meta.result ? { ...meta.result, titleBurned } : meta.result,
  };
  await writeJson(metaPath, updated);
  return updated;
}

export async function replaceInstaShotClip(opts: {
  id: string;
  shotIndex: number;
  newClipId: string;
  newClipPath: string;
  newClipName: string;
  newClipDuration: number;
  clipIn?: number;
  durationSeconds?: number;
  dimension?: "fit" | "fill" | "square" | "4x5";
}): Promise<InstaUploadJobMeta> {
  const metaPath = instaUploadMetaPath(opts.id);
  const meta = await readJson<InstaUploadJobMeta>(metaPath);
  if (!meta) throw new Error("Insta job not found.");

  const shotIdx = meta.shots.findIndex((s) => s.index === opts.shotIndex);
  if (shotIdx === -1) throw new Error("Shot not found.");
  const targetShot = meta.shots[shotIdx];

  const jobDir = instaUploadDir(opts.id);
  const workDir = path.join(jobDir, "work");
  const refVideoPath = path.join(jobDir, "reference.mp4");
  const silentConcatPath = path.join(workDir, "silent-concat.mp4");
  const concatListPath = path.join(workDir, "concat.txt");

  const nextDuration =
    typeof opts.durationSeconds === "number" && Number.isFinite(opts.durationSeconds)
      ? Math.max(0.5, Math.min(15, Math.round(opts.durationSeconds * 100) / 100))
      : targetShot.durationSeconds;

  const maxStart = Math.max(0, opts.newClipDuration - nextDuration);
  const clipIn =
    typeof opts.clipIn === "number" && Number.isFinite(opts.clipIn)
      ? Math.max(0, Math.min(opts.clipIn, maxStart))
      : 0;
  const clipOut = Math.min(opts.newClipDuration, clipIn + nextDuration);

  const hasRef = await fs
    .access(refVideoPath)
    .then(() => true)
    .catch(() => false);
  const refColor = hasRef
    ? await extractMeanColor(
        refVideoPath,
        targetShot.startAt + targetShot.durationSeconds * 0.5,
      ).catch(() => null)
    : null;

  const nextDimension = opts.dimension ?? targetShot.dimension ?? "fit";
  const segPath = path.join(workDir, `seg-${String(shotIdx).padStart(3, "0")}.mp4`);
  await renderShotSegment({
    srcPath: opts.newClipPath,
    segPath,
    clipIn,
    clipOut,
    durationSeconds: nextDuration,
    colorGrade: meta.colorGrade,
    refColor,
    dimension: nextDimension,
  });

  const segmentFiles: string[] = [];
  for (let i = 0; i < meta.shots.length; i++) {
    const p = path.join(workDir, `seg-${String(i).padStart(3, "0")}.mp4`);
    const exists = await fs
      .access(p)
      .then(() => true)
      .catch(() => false);
    if (exists) segmentFiles.push(p);
  }
  if (segmentFiles.length === 0) {
    throw new Error("Rendered segments missing for this reel.");
  }

  await fs.writeFile(
    concatListPath,
    segmentFiles.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join("\n"),
    "utf8",
  );
  await runFfmpeg([
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    concatListPath,
    "-c:v",
    "copy",
    silentConcatPath,
  ]);

  let cursor = 0;
  const nextShots = meta.shots.map((s, idx) => {
    const dur = idx === shotIdx ? nextDuration : s.durationSeconds;
    const startAt = Math.round(cursor * 100) / 100;
    cursor += dur;
    if (idx === shotIdx) {
      return {
        ...s,
        startAt,
        durationSeconds: dur,
        clipId: opts.newClipId,
        clipName: opts.newClipName,
        sourceType: "library" as const,
        clipIn: Math.round(clipIn * 100) / 100,
        clipOut: Math.round(clipOut * 100) / 100,
        matchReason: "Manual edit",
        dimension: nextDimension,
      };
    }
    return { ...s, startAt };
  });
  const totalDuration = Math.round(cursor * 100) / 100;
  const clipsUsed = Array.from(
    new Set(nextShots.map((s) => s.clipName).filter((n): n is string => Boolean(n))),
  );
  const updatedPre: InstaUploadJobMeta = {
    ...meta,
    shots: nextShots,
    detail: "Shot clip updated!",
    updatedAt: new Date().toISOString(),
    result: meta.result
      ? { ...meta.result, clipsUsed, durationSeconds: totalDuration }
      : meta.result,
  };
  await writeJson(metaPath, updatedPre);

  // Re-burn existing captions + audio onto the updated silent concat
  return retitleInstaUploadJob(opts.id, meta.exactTitle, true);
}

export async function updateInstaJobShots(opts: {
  id: string;
  action: "remove" | "move" | "shuffle" | "reorder";
  shotIndex?: number;
  direction?: -1 | 1;
  toIndex?: number;
}): Promise<InstaUploadJobMeta> {
  const metaPath = instaUploadMetaPath(opts.id);
  const meta = await readJson<InstaUploadJobMeta>(metaPath);
  if (!meta) throw new Error("Insta job not found.");

  const jobDir = instaUploadDir(opts.id);
  const workDir = path.join(jobDir, "work");
  const silentConcatPath = path.join(workDir, "silent-concat.mp4");
  const concatListPath = path.join(workDir, "concat.txt");

  // Pair each shot with its existing segment file
  const paired: Array<{ shot: InstaUploadJobMeta["shots"][number]; segPath: string }> = [];
  for (let i = 0; i < meta.shots.length; i++) {
    const segPath = path.join(workDir, `seg-${String(i).padStart(3, "0")}.mp4`);
    const exists = await fs
      .access(segPath)
      .then(() => true)
      .catch(() => false);
    if (exists) paired.push({ shot: meta.shots[i], segPath });
  }
  if (paired.length === 0) throw new Error("Rendered segments missing for this reel.");

  if (opts.action === "remove") {
    if (paired.length <= 1) throw new Error("Reel must have at least 1 clip.");
    const idx = paired.findIndex((p) => p.shot.index === opts.shotIndex);
    if (idx === -1) throw new Error("Shot not found.");
    paired.splice(idx, 1);
  } else if (opts.action === "move") {
    const idx = paired.findIndex((p) => p.shot.index === opts.shotIndex);
    const target = idx + (opts.direction ?? 0);
    if (idx === -1 || target < 0 || target >= paired.length) {
      return meta;
    }
    const tmp = paired[idx];
    paired[idx] = paired[target];
    paired[target] = tmp;
  } else if (opts.action === "reorder") {
    const fromIdx = paired.findIndex((p) => p.shot.index === opts.shotIndex);
    const toIdx = typeof opts.toIndex === "number" ? opts.toIndex : -1;
    if (fromIdx === -1 || toIdx < 0 || toIdx >= paired.length || fromIdx === toIdx) {
      return meta;
    }
    const [moved] = paired.splice(fromIdx, 1);
    paired.splice(toIdx, 0, moved);
  } else if (opts.action === "shuffle") {
    for (let i = paired.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = paired[i];
      paired[i] = paired[j];
      paired[j] = tmp;
    }
  }

  // Copy segments to temp names, then rename sequentially so seg-000..seg-NNN stay aligned with shot.index
  const tmpSegs: string[] = [];
  for (let i = 0; i < paired.length; i++) {
    const tmpPath = path.join(workDir, `reord-${Date.now()}-${i}.mp4`);
    await fs.copyFile(paired[i].segPath, tmpPath);
    tmpSegs.push(tmpPath);
  }
  const existingSegs = (await fs.readdir(workDir)).filter((f) => /^seg-\d{3}\.mp4$/.test(f));
  await Promise.all(existingSegs.map((f) => fs.unlink(path.join(workDir, f)).catch(() => undefined)));

  const finalSegs: string[] = [];
  let cursor = 0;
  const nextShots: InstaUploadJobMeta["shots"] = [];
  for (let i = 0; i < paired.length; i++) {
    const destPath = path.join(workDir, `seg-${String(i).padStart(3, "0")}.mp4`);
    await fs.rename(tmpSegs[i], destPath);
    finalSegs.push(destPath);
    const s = paired[i].shot;
    const startAt = Math.round(cursor * 100) / 100;
    cursor += s.durationSeconds;
    nextShots.push({ ...s, index: i, startAt });
  }

  await fs.writeFile(
    concatListPath,
    finalSegs.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join("\n"),
    "utf8",
  );
  await runFfmpeg([
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    concatListPath,
    "-c:v",
    "copy",
    silentConcatPath,
  ]);

  const totalDuration = Math.round(cursor * 100) / 100;
  const clipsUsed = Array.from(
    new Set(nextShots.map((s) => s.clipName).filter((n): n is string => Boolean(n))),
  );
  await writeJson(metaPath, {
    ...meta,
    shots: nextShots,
    detail:
      opts.action === "shuffle"
        ? "Clips shuffled!"
        : opts.action === "remove"
          ? "Shot removed!"
          : "Shot reordered!",
    updatedAt: new Date().toISOString(),
    result: meta.result
      ? { ...meta.result, shotsCount: nextShots.length, clipsUsed, durationSeconds: totalDuration }
      : meta.result,
  });

  return retitleInstaUploadJob(opts.id, meta.exactTitle);
}

export async function replaceInstaJobAudio(opts: {
  id: string;
  youtubeUrl?: string;
  songQuery?: string;
  startSeconds?: number;
  useOriginalReelAudio?: boolean;
}): Promise<InstaUploadJobMeta> {
  const metaPath = instaUploadMetaPath(opts.id);
  const meta = await readJson<InstaUploadJobMeta>(metaPath);
  if (!meta) throw new Error("Insta job not found.");

  const jobDir = instaUploadDir(opts.id);
  const workDir = path.join(jobDir, "work");
  const refAudioPath = path.join(workDir, "exact-song-part.m4a");
  const refVideoPath = path.join(jobDir, "reference.mp4");
  const dur = meta.result?.durationSeconds ?? 12;
  const startAt = Math.max(0, Number(opts.startSeconds ?? 0));

  let songLabel = meta.detectedSong?.title ?? "Custom Song";
  let sourceUrl: string | null = opts.youtubeUrl?.trim() || null;

  if (opts.useOriginalReelAudio) {
    await runFfmpeg([
      "-y",
      "-i",
      refVideoPath,
      "-t",
      dur.toFixed(2),
      "-vn",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      refAudioPath,
    ]);
    songLabel = "Original Reel Audio";
  } else {
    if (!sourceUrl && opts.songQuery?.trim()) {
      const results = await searchMusic(opts.songQuery.trim());
      if (results.length === 0) {
        throw new Error(`No YouTube audio found for "${opts.songQuery.trim()}".`);
      }
      sourceUrl = results[0].url;
      songLabel = results[0].title;
    }
    if (!sourceUrl) {
      throw new Error("Provide a YouTube link, song name, or choose Original Reel Audio.");
    }
    const dlDir = path.join(workDir, `custom-audio-${Date.now()}`);
    await fs.mkdir(dlDir, { recursive: true });
    try {
      const dl = await downloadAudioToDir(sourceUrl, dlDir, "track");
      songLabel = dl.title || songLabel;
      await runFfmpeg([
        "-y",
        "-ss",
        startAt.toFixed(2),
        "-i",
        dl.filePath,
        "-t",
        dur.toFixed(2),
        "-vn",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        refAudioPath,
      ]);
    } finally {
      await fs.rm(dlDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  const updatedMeta: InstaUploadJobMeta = {
    ...meta,
    detectedSong: {
      title: songLabel,
      artist: null,
      query: opts.songQuery?.trim() || songLabel,
      source: opts.useOriginalReelAudio ? "reel-audio" : "metadata",
      matchedYoutubeUrl: sourceUrl,
      matchedYoutubeTitle: songLabel,
      partStartSeconds: startAt,
      partEndSeconds: Math.round((startAt + dur) * 100) / 100,
      audioMode: meta.detectedSong?.audioMode ?? "exact-reel-audio",
    },
    updatedAt: new Date().toISOString(),
  };
  await writeJson(metaPath, updatedMeta);

  return retitleInstaUploadJob(opts.id, meta.exactTitle);
}
