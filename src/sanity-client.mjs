// Minimal, dependency-free Sanity Content Lake client (query + mutate + asset upload).
// Lets the agent edit frontend content (hero carousel, blog, site settings) that
// the Next.js storefront reads from Sanity.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load timelib-mcp/.env if present (idempotent; existing env wins).
(function loadEnvFile() {
  const envPath = path.join(__dirname, "..", ".env");
  if (!fs.existsSync(envPath)) return;
  for (const rawLine of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
})();

const PROJECT_ID = process.env.SANITY_PROJECT_ID || "";
const DATASET = process.env.SANITY_DATASET || "production";
const TOKEN = process.env.SANITY_API_TOKEN || "";
const API_VERSION = process.env.SANITY_API_VERSION || "2026-06-06";

export const sanityConfig = {
  configured: Boolean(PROJECT_ID && TOKEN),
  projectId: PROJECT_ID,
  dataset: DATASET,
  apiVersion: API_VERSION,
};

const API_BASE = `https://${PROJECT_ID}.api.sanity.io/v${API_VERSION}`;

function ensureConfigured() {
  if (!PROJECT_ID || !TOKEN) {
    throw new Error(
      "Sanity is not configured. Set SANITY_PROJECT_ID and SANITY_API_TOKEN (and optionally SANITY_DATASET) in the MCP server env."
    );
  }
}

/** Run a GROQ query. params are passed through as $-prefixed query args. */
export async function sanityQuery(groq, params = {}) {
  ensureConfigured();
  const url = new URL(`${API_BASE}/data/query/${DATASET}`);
  url.searchParams.set("query", groq);
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(`$${k}`, JSON.stringify(v));
  }
  const res = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Sanity query failed (${res.status}): ${data?.error?.description || JSON.stringify(data)}`);
  }
  return data.result;
}

/**
 * Apply an array of mutations. Returns created/updated ids and documents.
 * See https://www.sanity.io/docs/http-mutations for mutation shapes.
 */
export async function sanityMutate(mutations, { returnDocuments = true } = {}) {
  ensureConfigured();
  const url = new URL(`${API_BASE}/data/mutate/${DATASET}`);
  url.searchParams.set("returnIds", "true");
  if (returnDocuments) url.searchParams.set("returnDocuments", "true");
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ mutations: Array.isArray(mutations) ? mutations : [mutations] }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const desc = data?.error?.description || data?.error?.items?.[0]?.error?.description || JSON.stringify(data);
    throw new Error(`Sanity mutate failed (${res.status}): ${desc}`);
  }
  return data;
}

/**
 * Download an image from a public URL and upload it to Sanity as an asset.
 * Returns the asset document (its _id is the reference to use in image fields).
 */
export async function sanityUploadImageFromUrl(imageUrl, filename) {
  ensureConfigured();
  const imgRes = await fetch(imageUrl);
  if (!imgRes.ok) throw new Error(`Could not fetch image (${imgRes.status}): ${imageUrl}`);
  const contentType = imgRes.headers.get("content-type") || "image/jpeg";
  const buf = Buffer.from(await imgRes.arrayBuffer());

  const url = new URL(`${API_BASE}/assets/images/${DATASET}`);
  if (filename) url.searchParams.set("filename", filename);
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "content-type": contentType },
    body: buf,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Sanity asset upload failed (${res.status}): ${data?.error?.description || JSON.stringify(data)}`);
  }
  return data.document; // { _id, url, ... }
}
