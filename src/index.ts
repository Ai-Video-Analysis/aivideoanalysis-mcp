#!/usr/bin/env node
/**
 * aivideoanalysis-mcp — thin MCP server (stdio) for the AI Video Analysis pose estimation API.
 *
 * Tools:
 *   - pose_from_image  -> POST https://api.aivideoanalysis.com/v1/pose/image
 *   - pose_from_video  -> POST https://api.aivideoanalysis.com/v1/pose/video[?fps=]
 *   - account_balance  -> GET  https://api.aivideoanalysis.com/v1/account/balance
 *
 * The API accepts raw uploaded bytes only (external URLs are never fetched by the API),
 * so *_url inputs are downloaded here and forwarded as raw bytes with the detected media type.
 *
 * MIT License.
 */
import { readFile, stat } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const VERSION = "0.1.0";
const DEFAULT_API_BASE = "https://api.aivideoanalysis.com";
const API_BASE = (process.env.AIVA_API_BASE_URL || DEFAULT_API_BASE).replace(/\/+$/, "");

const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_VIDEO_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_VIDEO_FRAMES = 60; // server-side cap on sampled frames per clip
const FETCH_TIMEOUT_MS = 30_000;
const API_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 3;

type MediaKind = "image" | "video";

class ToolError extends Error {}

function detectMediaType(bytes: Uint8Array, kind: MediaKind): string | null {
  if (bytes.byteLength < 12) return null;
  if (kind === "image") {
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    ) return "image/png";
    if (
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) return "image/webp";
    return null;
  }
  // MP4 / MOV: 'ftyp' at bytes 4..8
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return "video/mp4";
  // WebM / Matroska EBML header
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "video/webm";
  return null;
}

function supportedFormats(kind: MediaKind): string {
  return kind === "image" ? "JPEG, PNG, WebP" : "MP4, MOV, WebM";
}

function maxBytesFor(kind: MediaKind): number {
  return kind === "image" ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES;
}

function mb(bytes: number): string {
  return `${Math.round(bytes / 1048576)} MB`;
}

function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const p = ip.split(".").map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    if (p[0] >= 224) return true;
    return false;
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === "::" || s === "::1") return true;
    if (s.startsWith("fc") || s.startsWith("fd") || s.startsWith("fe8") || s.startsWith("fe9") || s.startsWith("fea") || s.startsWith("feb")) return true;
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    return false;
  }
  return true;
}

async function assertPublicHttpsUrl(raw: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ToolError(`Invalid URL: ${raw}`);
  }
  if (u.protocol !== "https:") throw new ToolError("Only public https:// URLs are supported.");
  if (u.username || u.password) throw new ToolError("URLs with embedded credentials are not supported.");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new ToolError("URL host is not a public host.");
  }
  let addrs: { address: string }[];
  if (isIP(host)) {
    addrs = [{ address: host }];
  } else {
    try {
      addrs = await lookup(host, { all: true });
    } catch {
      throw new ToolError(`Could not resolve host: ${host}`);
    }
  }
  if (addrs.length === 0 || addrs.some((a) => isPrivateAddress(a.address))) {
    throw new ToolError("URL host resolves to a private or reserved address.");
  }
  return u;
}

async function readBodyWithLimit(resp: Response, maxBytes: number, kind: MediaKind): Promise<Uint8Array> {
  const cl = resp.headers.get("content-length");
  if (cl !== null && Number(cl) > maxBytes) {
    throw new ToolError(`Remote ${kind} exceeds the ${mb(maxBytes)} limit.`);
  }
  if (!resp.body) throw new ToolError("Remote URL returned an empty body.");
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch {}
      throw new ToolError(`Remote ${kind} exceeds the ${mb(maxBytes)} limit.`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

async function loadFromUrl(raw: string, kind: MediaKind): Promise<Uint8Array> {
  const maxBytes = maxBytesFor(kind);
  let current = raw;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const u = await assertPublicHttpsUrl(current);
    let resp: Response;
    try {
      resp = await fetch(u, {
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { "User-Agent": `aivideoanalysis-mcp/${VERSION}`, Accept: "*/*" },
      });
    } catch (e) {
      throw new ToolError(`Could not download ${kind} URL: ${(e as Error).message}`);
    }
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get("location");
      try { await resp.body?.cancel(); } catch {}
      if (!loc) throw new ToolError(`Redirect without Location from ${u.host}.`);
      current = new URL(loc, u).toString();
      continue;
    }
    if (!resp.ok) {
      try { await resp.body?.cancel(); } catch {}
      throw new ToolError(`Download failed: HTTP ${resp.status} from ${u.host}.`);
    }
    return readBodyWithLimit(resp, maxBytes, kind);
  }
  throw new ToolError(`Too many redirects (>${MAX_REDIRECTS}).`);
}

async function loadFromPath(path: string, kind: MediaKind): Promise<Uint8Array> {
  const maxBytes = maxBytesFor(kind);
  let st;
  try {
    st = await stat(path);
  } catch {
    throw new ToolError(`File not found: ${path}`);
  }
  if (!st.isFile()) throw new ToolError(`Not a file: ${path}`);
  if (st.size > maxBytes) throw new ToolError(`${kind} file exceeds the ${mb(maxBytes)} limit.`);
  if (st.size === 0) throw new ToolError(`${kind} file is empty.`);
  return new Uint8Array(await readFile(path));
}

async function loadMedia(kind: MediaKind, path?: string, url?: string): Promise<{ bytes: Uint8Array; contentType: string }> {
  if ((path ? 1 : 0) + (url ? 1 : 0) !== 1) {
    throw new ToolError(`Provide exactly one of ${kind}_path (local file) or ${kind}_url (public https URL).`);
  }
  const bytes = path ? await loadFromPath(path, kind) : await loadFromUrl(url as string, kind);
  if (bytes.byteLength === 0) throw new ToolError(`${kind} is empty.`);
  if (bytes.byteLength > maxBytesFor(kind)) throw new ToolError(`${kind} exceeds the ${mb(maxBytesFor(kind))} limit.`);
  const contentType = detectMediaType(bytes, kind);
  if (!contentType) {
    throw new ToolError(`Unsupported ${kind} format. Supported formats: ${supportedFormats(kind)}.`);
  }
  return { bytes, contentType };
}

function apiKey(): string {
  const key = (process.env.AIVA_API_KEY || "").trim();
  if (!key) {
    throw new ToolError(
      "AIVA_API_KEY is not set. Buy prepaid credits at https://aivideoanalysis.com/?ref=mcp to get an API key, then set AIVA_API_KEY in the MCP server environment.",
    );
  }
  return key;
}

async function callApi(method: "GET" | "POST", path: string, body?: Uint8Array, contentType?: string) {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey()}`,
    Accept: "application/json",
    "User-Agent": `aivideoanalysis-mcp/${VERSION}`,
  };
  if (contentType) headers["Content-Type"] = contentType;
  let resp: Response;
  try {
    resp = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: body,
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch (e) {
    throw new ToolError(`API request failed: ${(e as Error).message}`);
  }
  const text = await resp.text();
  let data: unknown;
  try { data = JSON.parse(text); } catch { data = { error: "invalid_response", message: text.slice(0, 500) }; }
  return { status: resp.status, ok: resp.ok, data, requestId: resp.headers.get("x-request-id") };
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(message: string, extra?: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ error: message, ...(extra || {}) }, null, 2) }], isError: true };
}

async function run(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ToolError) return fail(e.message);
    return fail(`Unexpected error: ${(e as Error).message}`);
  }
}

function apiFailure(status: number, data: unknown, requestId: string | null): ToolResult {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  return fail(`API returned HTTP ${status}`, { status, response: d, ...(requestId ? { request_id: requestId } : {}) });
}

export function createServer(): McpServer {
  const server = new McpServer({ name: "aivideoanalysis-mcp", version: VERSION });

  server.registerTool(
    "pose_from_image",
    {
      title: "Pose estimation from an image",
      description:
        "Detect people in a single image and return 2D COCO-17 keypoints (x, y, confidence), bounding boxes [x1, y1, x2, y2], detection scores, processing_ms and cost_usd. " +
        "Provide exactly one of image_path (local file) or image_url (public https URL, downloaded by this server and sent as raw bytes). " +
        "Supported formats: JPEG, PNG, WebP. Limits: 5 MB, 4096x4096 px. Price: $0.01 per image, charged to the AIVA_API_KEY balance.",
      inputSchema: {
        image_path: z.string().min(1).optional().describe("Path to a local JPEG, PNG, or WebP image (max 5 MB)."),
        image_url: z.string().url().optional().describe("Public https:// URL of a JPEG, PNG, or WebP image (max 5 MB)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ image_path, image_url }) =>
      run(async () => {
        apiKey();
        const { bytes, contentType } = await loadMedia("image", image_path, image_url);
        const r = await callApi("POST", "/v1/pose/image", bytes, contentType);
        return r.ok ? ok(r.data) : apiFailure(r.status, r.data, r.requestId);
      }),
  );

  server.registerTool(
    "pose_from_video",
    {
      title: "Pose estimation from a video clip",
      description:
        "Detect people across sampled frames of a short video and return per-frame COCO-17 keypoints, bounding boxes, timestamps, duration_sec, billed_sec, fps_sampled, frames_processed and cost_usd. " +
        "Provide exactly one of video_path (local file) or video_url (public https URL, downloaded by this server and sent as raw bytes). " +
        "Supported formats: MP4, MOV, WebM. Limits: 25 MB, 30 seconds, 4096x4096 px. Optional fps sets the sampling rate (0.5-10, default 2; at most 60 frames per clip). " +
        "Optional max_frames (1-60) trims the returned frames list on this server only; it does not change sampling or price. " +
        "Price: $0.03 per second of video, rounded up to whole seconds (minimum 1 s), charged to the AIVA_API_KEY balance.",
      inputSchema: {
        video_path: z.string().min(1).optional().describe("Path to a local MP4, MOV, or WebM video (max 25 MB, max 30 s)."),
        video_url: z.string().url().optional().describe("Public https:// URL of an MP4, MOV, or WebM video (max 25 MB, max 30 s)."),
        fps: z.number().min(0.5).max(10).optional().describe("Frames per second to sample, 0.5 to 10 (API default 2)."),
        max_frames: z.number().int().min(1).max(MAX_VIDEO_FRAMES).optional().describe(
          "Return at most this many frames (1-60). Applied locally to the response; the API itself always caps sampled frames at 60.",
        ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ video_path, video_url, fps, max_frames }) =>
      run(async () => {
        apiKey();
        const { bytes, contentType } = await loadMedia("video", video_path, video_url);
        const qs = fps !== undefined ? `?fps=${encodeURIComponent(String(fps))}` : "";
        const r = await callApi("POST", `/v1/pose/video${qs}`, bytes, contentType);
        if (!r.ok) return apiFailure(r.status, r.data, r.requestId);
        const data = r.data as Record<string, unknown>;
        if (max_frames !== undefined && data && Array.isArray(data.frames) && data.frames.length > max_frames) {
          const total = data.frames.length;
          return ok({
            ...data,
            frames: data.frames.slice(0, max_frames),
            frames_returned: max_frames,
            note: `frames trimmed locally to max_frames=${max_frames} of ${total} returned frames; frames_processed and cost_usd are unchanged.`,
          });
        }
        return ok(data);
      }),
  );

  server.registerTool(
    "account_balance",
    {
      title: "Account balance",
      description:
        "Return the prepaid credit balance for the account behind AIVA_API_KEY: account_id, key_prefix, balance_micro_usd, balance_usd and status. Free to call.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () =>
      run(async () => {
        const r = await callApi("GET", "/v1/account/balance");
        return r.ok ? ok(r.data) : apiFailure(r.status, r.data, r.requestId);
      }),
  );

  return server;
}

async function main() {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("aivideoanalysis-mcp failed to start:", err);
  process.exit(1);
});
