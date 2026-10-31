// Minimal, dependency-free Medusa v2 Admin API client.
// Handles two auth modes:
//   1. Secret admin API key  -> HTTP Basic auth  (recommended, non-expiring)
//   2. Admin email/password  -> JWT bearer       (fallback, refreshed on 401)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load a .env file sitting at the project root (one level up from src/),
// without adding a dependency. Values already in process.env win.
function loadEnvFile() {
  const envPath = path.join(__dirname, "..", ".env");
  if (!fs.existsSync(envPath)) return;
  const text = fs.readFileSync(envPath, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}
loadEnvFile();

const BASE = (process.env.MEDUSA_BACKEND_URL || "").replace(/\/+$/, "");
const API_KEY = process.env.MEDUSA_ADMIN_API_KEY || "";
const EMAIL = process.env.MEDUSA_ADMIN_EMAIL || "";
const PASSWORD = process.env.MEDUSA_ADMIN_PASSWORD || "";

// Public base URL of the storage bucket Medusa uploads land in. Images already
// served from here (or from the backend itself) are considered "ours" and are
// NOT re-hosted. Override with MEDUSA_ASSETS_BASE_URL if your bucket differs.
const ASSETS_BASE = (
  process.env.MEDUSA_ASSETS_BASE_URL ||
  "https://bucket-production-4a2c.up.railway.app"
).replace(/\/+$/, "");

if (!BASE) {
  throw new Error(
    "MEDUSA_BACKEND_URL is not set. Set it in the MCP client config or in timelib-mcp/.env"
  );
}
if (!API_KEY && !(EMAIL && PASSWORD)) {
  throw new Error(
    "No credentials. Set MEDUSA_ADMIN_API_KEY, or both MEDUSA_ADMIN_EMAIL and MEDUSA_ADMIN_PASSWORD."
  );
}

let jwt = null;

async function login() {
  const res = await fetch(`${BASE}/auth/user/emailpass`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.token) {
    throw new Error(
      `Admin login failed (${res.status}): ${data.message || JSON.stringify(data)}`
    );
  }
  jwt = data.token;
}

async function authHeader() {
  if (API_KEY) {
    const basic = Buffer.from(`${API_KEY}:`).toString("base64");
    return `Basic ${basic}`;
  }
  if (!jwt) await login();
  return `Bearer ${jwt}`;
}

function buildUrl(pathname, query) {
  const url = new URL(
    pathname.startsWith("/") ? BASE + pathname : `${BASE}/${pathname}`
  );
  if (query && typeof query === "object") {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      url.searchParams.set(k, Array.isArray(v) ? v.join(",") : String(v));
    }
  }
  return url.toString();
}

/**
 * Perform an authenticated Admin API request.
 * @param {string} method  GET | POST | DELETE | ...
 * @param {string} pathname e.g. "/admin/products"
 * @param {{query?: object, body?: object}} opts
 * @returns {Promise<any>} parsed JSON (or {} for empty body)
 */
export async function medusa(method, pathname, { query, body } = {}) {
  const url = buildUrl(pathname, query);

  const doFetch = async () => {
    const headers = { authorization: await authHeader() };
    const init = { method, headers };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    return fetch(url, init);
  };

  let res = await doFetch();

  // If a JWT expired, re-login once and retry.
  if (res.status === 401 && !API_KEY) {
    jwt = null;
    res = await doFetch();
  }

  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }

  if (!res.ok) {
    const msg = data?.message || data?.error || text || `HTTP ${res.status}`;
    const err = new Error(`Medusa ${method} ${pathname} failed (${res.status}): ${msg}`);
    err.status = res.status;
    err.body = data;
    throw err;
  }
  return data;
}

/**
 * Upload one or more files to Medusa's file module via POST /admin/uploads
 * (multipart/form-data, field name "files"). Uses the same admin auth as
 * medusa(), so a custom File Module Provider (e.g. a watermark provider) still
 * applies. Returns the created file objects, e.g. [{ id, url }, ...].
 *
 * @param {{ data: Buffer|Uint8Array, filename?: string, contentType?: string }[]} files
 * @returns {Promise<{ id: string, url: string }[]>}
 */
export async function uploadFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error("uploadFiles: no files provided");
  }
  const url = buildUrl("/admin/uploads");

  // A FormData body is single-use (its stream is consumed on send), so rebuild
  // it for each attempt in case we have to retry after a 401.
  const buildForm = () => {
    const form = new FormData();
    for (const f of files) {
      const blob = new Blob([f.data], {
        type: f.contentType || "application/octet-stream",
      });
      form.append("files", blob, f.filename || "upload.bin");
    }
    return form;
  };

  const doFetch = async () => {
    // NOTE: do not set content-type here — fetch sets the multipart boundary.
    const headers = { authorization: await authHeader() };
    return fetch(url, { method: "POST", headers, body: buildForm() });
  };

  // Retry transient network errors / 5xx a couple of times (Railway + supplier
  // hiccups), with a short backoff. 401 re-auth is handled separately.
  let res;
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 400 * attempt));
    try {
      res = await doFetch();
    } catch (e) {
      lastErr = e;
      res = null;
      continue;
    }
    if (res.status >= 500) continue;
    break;
  }
  if (!res) {
    throw new Error(`Medusa POST /admin/uploads failed (network): ${lastErr?.message || "unknown"}`);
  }
  if (res.status === 401 && !API_KEY) {
    jwt = null;
    res = await doFetch();
  }

  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }

  if (!res.ok) {
    const msg = data?.message || data?.error || text || `HTTP ${res.status}`;
    const err = new Error(`Medusa POST /admin/uploads failed (${res.status}): ${msg}`);
    err.status = res.status;
    err.body = data;
    throw err;
  }

  const result = data.files || data.uploads || [];
  if (!Array.isArray(result) || result.length === 0) {
    throw new Error(
      `Upload succeeded but response had no files: ${JSON.stringify(data).slice(0, 300)}`
    );
  }
  return result;
}

const ownHosts = new Set(
  [BASE, ASSETS_BASE]
    .map((u) => {
      try {
        return new URL(u).host;
      } catch {
        return null;
      }
    })
    .filter(Boolean)
);

/** True if a URL is already served from our backend or asset bucket. */
export function isAlreadyHosted(u) {
  try {
    return ownHosts.has(new URL(u).host);
  } catch {
    return false;
  }
}

export const config = {
  BASE,
  usingApiKey: Boolean(API_KEY),
  assetsBaseUrl: ASSETS_BASE,
  ownHosts: [...ownHosts],
};
