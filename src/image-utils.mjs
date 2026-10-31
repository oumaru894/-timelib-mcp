// Image ingestion helpers: download-from-URL or decode-from-base64, validate
// type/size, and (re)host into Medusa's file module so every product image
// ends up on our own bucket. Dependency-free; relies on Node 18+ global
// fetch / Blob / Buffer.

import { uploadFiles, isAlreadyHosted } from "./medusa-client.mjs";

// Max bytes for a single image. Override with MAX_IMAGE_BYTES (bytes).
export const MAX_IMAGE_BYTES = Number(process.env.MAX_IMAGE_BYTES) || 10 * 1024 * 1024;

// Allowed content types -> file extension.
const ALLOWED = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

// Browser-ish headers to reduce hotlink/expiry blocks from suppliers
// (1688 / alicdn / Alibaba, etc.).
const DOWNLOAD_HEADERS = {
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
};

/** Normalize `image/jpg` and parameterized types to a canonical content type. */
function normalizeContentType(ct) {
  if (!ct) return null;
  const base = String(ct).split(";")[0].trim().toLowerCase();
  if (base === "image/jpg") return "image/jpeg";
  return base;
}

/** Detect content type from magic bytes. Returns null if unrecognized. */
function sniffContentType(buf) {
  if (!buf || buf.length < 12) {
    if (buf && buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return "image/jpeg";
    }
    return null;
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

/**
 * Resolve the final content type for raw bytes: trust a declared allowed type,
 * otherwise sniff. Throws a clear error if neither yields an allowed image.
 */
function resolveContentType(declared, buf) {
  const norm = normalizeContentType(declared);
  if (norm && ALLOWED[norm]) return norm;
  const sniffed = sniffContentType(buf);
  if (sniffed && ALLOWED[sniffed]) return sniffed;
  const seen = norm || sniffed || "unknown";
  throw new Error(
    `unsupported image type (${seen}); allowed: JPEG, PNG, WEBP`
  );
}

function assertSize(byteLength) {
  if (byteLength > MAX_IMAGE_BYTES) {
    throw new Error(
      `image too large (${byteLength} bytes > limit ${MAX_IMAGE_BYTES})`
    );
  }
  if (byteLength === 0) throw new Error("image is empty (0 bytes)");
}

/** Build a safe filename with an extension matching the content type. */
function ensureFilename(name, contentType) {
  const ext = ALLOWED[contentType] || "img";
  let base = (name || "").trim().replace(/[^\w.\-]+/g, "_").replace(/^_+/, "");
  if (!base) base = `image-${Date.now()}`;
  if (!/\.[a-z0-9]{2,5}$/i.test(base)) base += `.${ext}`;
  return base;
}

/** Short, non-spammy label for an input (never echoes a full base64 blob). */
export function describeEntry(entry) {
  if (typeof entry === "string") return entry.slice(0, 160);
  if (entry && typeof entry === "object") {
    if (entry.url) return String(entry.url).slice(0, 160);
    if (entry.base64) return `base64(${entry.filename || "image"})`;
  }
  return JSON.stringify(entry).slice(0, 160);
}

/** Normalize a string / { url } / { base64, filename } entry to an object. */
function normalizeEntry(entry) {
  if (typeof entry === "string") return { url: entry };
  if (entry && typeof entry === "object") return entry;
  throw new Error("invalid image entry (expected string, { url } or { base64 })");
}

/** Decode a base64 (optionally data:-prefixed) string into an upload descriptor. */
export function decodeBase64Image(base64, filename) {
  if (typeof base64 !== "string" || !base64.trim()) {
    throw new Error("empty base64 image data");
  }
  let declared = null;
  let payload = base64.trim();
  const m = /^data:([^;,]+)?(?:;base64)?,(.*)$/is.exec(payload);
  if (m) {
    declared = m[1] || null;
    payload = m[2];
  }
  payload = payload.replace(/\s+/g, "");
  let data;
  try {
    data = Buffer.from(payload, "base64");
  } catch {
    throw new Error("could not decode base64 image data");
  }
  assertSize(data.length);
  const contentType = resolveContentType(declared, data);
  return { data, filename: ensureFilename(filename, contentType), contentType };
}

/** Download a URL into an upload descriptor, validating type and size. */
export async function downloadImage(url, filename) {
  let res;
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 400 * attempt));
    try {
      res = await fetch(url, { headers: DOWNLOAD_HEADERS, redirect: "follow" });
    } catch (e) {
      lastErr = e;
      res = null;
      continue;
    }
    if (res.status >= 500) continue; // transient server error, retry
    break;
  }
  if (!res) throw new Error(`download failed: ${lastErr?.message || "network error"}`);
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);

  const declaredLen = Number(res.headers.get("content-length"));
  if (Number.isFinite(declaredLen) && declaredLen > MAX_IMAGE_BYTES) {
    throw new Error(
      `image too large (${declaredLen} bytes > limit ${MAX_IMAGE_BYTES})`
    );
  }

  const data = Buffer.from(await res.arrayBuffer());
  assertSize(data.length);
  const contentType = resolveContentType(res.headers.get("content-type"), data);

  // Prefer an explicit filename, else derive from the URL path.
  let name = filename;
  if (!name) {
    try {
      name = decodeURIComponent(new URL(url).pathname.split("/").pop() || "");
    } catch {
      name = "";
    }
  }
  return { data, filename: ensureFilename(name, contentType), contentType };
}

/** Turn any entry into an upload descriptor (always produces bytes). */
export async function toDescriptor(entry) {
  const e = normalizeEntry(entry);
  if (e.base64) return decodeBase64Image(e.base64, e.filename);
  if (e.url) return downloadImage(e.url, e.filename);
  throw new Error("image entry has neither `url` nor `base64`");
}

/**
 * Upload a single entry to Medusa, returning { id, url, filename }.
 * Always ingests the bytes (used by upload_product_image / add_product_images).
 */
export async function uploadEntry(entry) {
  const desc = await toDescriptor(entry);
  const [uploaded] = await uploadFiles([desc]);
  return { id: uploaded.id, url: uploaded.url, filename: desc.filename };
}

/**
 * Resolve a list of image entries to final bucket URLs, re-hosting anything not
 * already on our storage. Never throws for a single bad image: failures are
 * collected and returned so the caller can proceed and report them.
 *
 * @returns {Promise<{ urls: string[], failed: { input: string, error: string }[] }>}
 */
export async function rehostEntries(entries) {
  const list = Array.isArray(entries) ? entries : [entries];
  const urls = [];
  const failed = [];
  for (const entry of list) {
    try {
      const e = normalizeEntry(entry);
      // Pass through URLs already on our own bucket/backend untouched.
      if (e.url && !e.base64 && isAlreadyHosted(e.url)) {
        urls.push(e.url);
        continue;
      }
      const { url } = await uploadEntry(e);
      urls.push(url);
    } catch (err) {
      failed.push({ input: describeEntry(entry), error: err.message });
    }
  }
  return { urls, failed };
}

/** De-duplicate URLs while preserving order. */
export function dedupeUrls(urls) {
  const seen = new Set();
  const out = [];
  for (const u of urls) {
    if (u && !seen.has(u)) {
      seen.add(u);
      out.push(u);
    }
  }
  return out;
}
