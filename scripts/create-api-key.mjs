#!/usr/bin/env node
// One-time helper: create a Medusa v2 *secret* admin API key using your
// admin email + password, then print the token to paste into .env.
//
// Usage:
//   1. Put MEDUSA_BACKEND_URL, MEDUSA_ADMIN_EMAIL, MEDUSA_ADMIN_PASSWORD in .env
//   2. npm run create-key
//   3. Copy the printed token into MEDUSA_ADMIN_API_KEY in .env
//   4. You can then remove the email/password from .env (the key is enough).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// tiny .env loader (root is one level up from scripts/)
const envPath = path.join(__dirname, "..", ".env");
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i === -1) continue;
    const k = t.slice(0, i).trim();
    let v = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
    if (process.env[k] === undefined) process.env[k] = v;
  }
}

const BASE = (process.env.MEDUSA_BACKEND_URL || "").replace(/\/+$/, "");
const EMAIL = process.env.MEDUSA_ADMIN_EMAIL;
const PASSWORD = process.env.MEDUSA_ADMIN_PASSWORD;

if (!BASE || !EMAIL || !PASSWORD) {
  console.error(
    "Need MEDUSA_BACKEND_URL, MEDUSA_ADMIN_EMAIL and MEDUSA_ADMIN_PASSWORD in .env"
  );
  process.exit(1);
}

const j = async (res) => {
  const t = await res.text();
  try {
    return t ? JSON.parse(t) : {};
  } catch {
    return { raw: t };
  }
};

(async () => {
  // 1. Log in
  const loginRes = await fetch(`${BASE}/auth/user/emailpass`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  const loginData = await j(loginRes);
  if (!loginRes.ok || !loginData.token) {
    console.error("Login failed:", loginRes.status, loginData);
    process.exit(1);
  }

  // 2. Create a secret API key
  const keyRes = await fetch(`${BASE}/admin/api-keys`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${loginData.token}`,
    },
    body: JSON.stringify({ title: "TimeLib MCP agent", type: "secret" }),
  });
  const keyData = await j(keyRes);
  if (!keyRes.ok || !keyData.api_key?.token) {
    console.error("Failed to create API key:", keyRes.status, keyData);
    process.exit(1);
  }

  console.log("\n✅ Secret admin API key created.\n");
  console.log("Paste this into timelib-mcp/.env as MEDUSA_ADMIN_API_KEY:\n");
  console.log("  " + keyData.api_key.token + "\n");
  console.log(
    "(This full token is shown only once. You can revoke it later in the Medusa admin under Settings.)\n"
  );
})();
