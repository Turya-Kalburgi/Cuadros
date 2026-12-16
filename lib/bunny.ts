import { createReadStream } from "fs";
import { promises as fs } from "fs";
import https from "https";
import path from "path";
import { STORAGE_ROOT } from "./paths";

const ZONE = process.env.BUNNY_STORAGE_ZONE?.trim() ?? "";
const API_KEY = process.env.BUNNY_API_KEY?.trim() ?? "";
const REGION = process.env.BUNNY_REGION?.trim() ?? "";
const RAW_CDN_BASE = process.env.BUNNY_CDN_BASE?.trim().replace(/\/$/, "") ?? "";
const CDN_BASE =
  RAW_CDN_BASE && !/^https?:\/\//i.test(RAW_CDN_BASE)
    ? `https://${RAW_CDN_BASE}`
    : RAW_CDN_BASE;
const API_BASE =
  process.env.BUNNY_STORAGE_API_URL?.trim().replace(/\/$/, "") ??
  (REGION ? `https://${REGION}.storage.bunnycdn.com` : "https://storage.bunnycdn.com");

export type BunnyStatus = {
  configured: boolean;
  zone: string | null;
  cdnBase: string | null;
  region: string | null;
};

export function bunnyStatus(): BunnyStatus {
  return {
    configured: Boolean(ZONE && API_KEY && CDN_BASE),
    zone: ZONE || null,
    cdnBase: CDN_BASE || null,
    region: REGION || null,
  };
}

export function bunnyConfigured(): boolean {
  return Boolean(ZONE && API_KEY && CDN_BASE);
}

export function storageApiConfigured(): boolean {
  return Boolean(ZONE && API_KEY);
}

function remotePath(localFile: string): string {
  const relative = path.relative(STORAGE_ROOT, localFile).split(path.sep).join("/");
  return relative.startsWith("..") ? path.basename(localFile) : relative;
}

function encodedPath(remote: string): string {
  return remote.split("/").map(encodeURIComponent).join("/");
}

export function bunnyUrl(remote: string): string {
  return CDN_BASE ? `${CDN_BASE}/${encodedPath(remote)}` : "";
}

export function bunnyUrlForFile(localFile: string): string {
  return bunnyUrl(remotePath(localFile));
}

function putFileViaHttps(
  targetUrl: string,
  localFile: string,
  size: number,
  apiKey: string,
): Promise<boolean> {
  return new Promise((resolve) => {
    const url = new URL(targetUrl);
    const req = https.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: "PUT",
        headers: {
          AccessKey: apiKey,
          "Content-Type": "application/octet-stream",
          "Content-Length": String(size),
        },
        timeout: 15 * 60 * 1000,
      },
      (res) => {
        res.resume();
        res.on("end", () => {
          resolve(Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 300));
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("Upload timeout"));
    });
    req.on("error", () => resolve(false));
    const stream = createReadStream(localFile);
    stream.on("error", () => {
      req.destroy();
      resolve(false);
    });
    stream.pipe(req);
  });
}

export async function uploadToBunny(localFile: string): Promise<string | null> {
  if (!storageApiConfigured()) return null;
  const remote = remotePath(localFile);
  const target = `${API_BASE}/${encodeURIComponent(ZONE)}/${encodedPath(remote)}`;
  try {
    const stat = await fs.stat(localFile);
    for (let attempt = 0; attempt < 2; attempt++) {
      const ok = await putFileViaHttps(target, localFile, stat.size, API_KEY);
      if (ok) return bunnyUrl(remote);
    }
    return null;
  } catch {
    return null;
  }
}

export async function deleteFromBunny(localFile: string): Promise<boolean> {
  if (!storageApiConfigured()) return false;
  const target = `${API_BASE}/${encodeURIComponent(ZONE)}/${encodedPath(remotePath(localFile))}`;
  try {
    const response = await fetch(target, {
      method: "DELETE",
      headers: { AccessKey: API_KEY },
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function listLocalFiles(root?: string): Promise<string[]> {
  const base = root ?? STORAGE_ROOT;
  const found: string[] = [];
  const walk = async (dir: string) => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) found.push(full);
    }
  };
  await walk(base);
  return found;
}

export type SyncResult = { uploaded: number; failed: number; total: number };

export async function syncFilesToBunny(files: string[]): Promise<SyncResult> {
  let uploaded = 0;
  let failed = 0;
  for (const file of files) {
    const url = await uploadToBunny(file);
    if (url) uploaded++;
    else failed++;
  }
  return { uploaded, failed, total: files.length };
}
