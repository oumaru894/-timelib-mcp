// Stateless OAuth 2.1 provider for the MCP server, so claude.ai web/mobile
// custom connectors (which require OAuth, not a static token) can connect.
//
// "Stateless" = nothing is persisted to disk, so it survives Railway
// redeploys/restarts with no database:
//   - Registered clients are encoded as a signed JWT *as their client_id*.
//   - Access/refresh tokens are signed JWTs.
//   - Only short-lived authorization codes live in memory (fine; ~30s lifespan).
//
// A single owner password (OWNER_PASSWORD) gates the authorize step — you log
// in once per connection to approve access.

import crypto from "node:crypto";
import { InvalidTokenError, InvalidGrantError } from "@modelcontextprotocol/sdk/server/auth/errors.js";

// ---- tiny HS256 JWT (dependency-free) -------------------------------------
const b64url = (buf) =>
  Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlJson = (obj) => b64url(JSON.stringify(obj));
const fromB64url = (s) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString();

function makeJwt(secret) {
  const sign = (data) => b64url(crypto.createHmac("sha256", secret).update(data).digest());

  return {
    sign(payload, { expiresInSeconds } = {}) {
      const header = { alg: "HS256", typ: "JWT" };
      const now = Math.floor(Date.now() / 1000);
      const body = { iat: now, ...payload };
      if (expiresInSeconds) body.exp = now + expiresInSeconds;
      const data = `${b64urlJson(header)}.${b64urlJson(body)}`;
      return `${data}.${sign(data)}`;
    },
    verify(token) {
      const parts = String(token).split(".");
      if (parts.length !== 3) throw new Error("malformed token");
      const [h, p, sig] = parts;
      const expected = sign(`${h}.${p}`);
      const a = Buffer.from(sig);
      const b = Buffer.from(expected);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error("bad signature");
      const payload = JSON.parse(fromB64url(p));
      if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) throw new Error("expired");
      return payload;
    },
  };
}

const escapeHtml = (s = "") =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

function loginPage({ error, fields }) {
  const hidden = Object.entries(fields)
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v ?? "")}">`)
    .join("\n      ");
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>TimeLib — authorize</title>
<style>
  body{font-family:system-ui,sans-serif;background:#0b0b0c;color:#eee;display:grid;place-items:center;height:100vh;margin:0}
  .card{background:#161618;padding:2rem;border-radius:12px;max-width:340px;width:90%;box-shadow:0 8px 30px rgba(0,0,0,.4)}
  h1{font-size:1.15rem;margin:0 0 .25rem} p{color:#9a9a9a;font-size:.85rem;margin:.25rem 0 1rem}
  input[type=password]{width:100%;box-sizing:border-box;padding:.6rem;border-radius:8px;border:1px solid #333;background:#0b0b0c;color:#eee;font-size:1rem}
  button{width:100%;margin-top:.9rem;padding:.6rem;border:0;border-radius:8px;background:#4f46e5;color:#fff;font-size:1rem;cursor:pointer}
  .err{color:#f87171;font-size:.85rem;margin-top:.6rem}
</style></head>
<body><form class="card" method="POST" action="/owner-approve">
  <h1>Authorize TimeLib access</h1>
  <p>An app is requesting access to manage your store. Enter the owner password to approve.</p>
  <input type="password" name="password" placeholder="Owner password" autofocus required>
  ${hidden}
  <button type="submit">Authorize</button>
  ${error ? `<div class="err">${escapeHtml(error)}</div>` : ""}
</form></body></html>`;
}

/**
 * @param {object} opts
 * @param {string} opts.jwtSecret      Secret for signing clients/tokens (OAUTH_JWT_SECRET).
 * @param {string} opts.ownerPassword  Password required to approve authorization (OWNER_PASSWORD).
 * @param {string} opts.issuer         Public issuer URL (the server's base URL).
 * @param {string} [opts.staticToken]  Optional MCP_AUTH_TOKEN also accepted at /mcp (for Claude Code/Desktop).
 * @param {string[]} [opts.scopes]     Supported scopes.
 */
export function createOAuthProvider({ jwtSecret, ownerPassword, issuer, staticToken, scopes = ["store:manage"] }) {
  const jwt = makeJwt(jwtSecret);
  const codes = new Map(); // code -> { clientId, codeChallenge, redirectUri, scopes, resource, exp }
  const ACCESS_TTL = 3600; // 1 hour
  const REFRESH_TTL = 30 * 24 * 3600; // 30 days
  const CODE_TTL = 600; // 10 minutes

  // periodic cleanup of expired codes
  setInterval(() => {
    const now = Math.floor(Date.now() / 1000);
    for (const [c, e] of codes) if (e.exp < now) codes.delete(c);
  }, 60000).unref?.();

  const clientsStore = {
    // client_id IS a signed JWT carrying the client's metadata -> stateless.
    async getClient(clientId) {
      try {
        const p = jwt.verify(clientId);
        if (p.t !== "client") return undefined;
        return {
          client_id: clientId,
          redirect_uris: p.redirect_uris || [],
          token_endpoint_auth_method: "none",
          grant_types: p.grant_types || ["authorization_code", "refresh_token"],
          response_types: p.response_types || ["code"],
          client_name: p.client_name,
          scope: p.scope,
        };
      } catch {
        return undefined;
      }
    },
    async registerClient(client) {
      // Force public (PKCE) clients — no secret to store statelessly.
      const client_id = jwt.sign({
        t: "client",
        redirect_uris: client.redirect_uris,
        grant_types: client.grant_types,
        response_types: client.response_types,
        client_name: client.client_name,
        scope: client.scope,
      });
      return {
        ...client,
        client_id,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_secret: undefined,
        client_secret_expires_at: undefined,
        token_endpoint_auth_method: "none",
      };
    },
  };

  const issueTokens = (clientId, scope, aud) => {
    const access_token = jwt.sign({ t: "access", sub: clientId, scope, aud, iss: issuer }, { expiresInSeconds: ACCESS_TTL });
    const refresh_token = jwt.sign({ t: "refresh", sub: clientId, scope, aud, iss: issuer }, { expiresInSeconds: REFRESH_TTL });
    return { access_token, token_type: "bearer", expires_in: ACCESS_TTL, scope, refresh_token };
  };

  const provider = {
    clientsStore,

    // Render the owner-password login page. Approval + code issuance happens
    // in the /owner-approve route (see completeAuthorization below).
    async authorize(client, params, res) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(
        loginPage({
          fields: {
            client_id: client.client_id,
            redirect_uri: params.redirectUri,
            code_challenge: params.codeChallenge,
            state: params.state,
            scope: (params.scopes || []).join(" "),
            resource: params.resource?.href,
          },
        })
      );
    },

    async challengeForAuthorizationCode(client, code) {
      const entry = codes.get(code);
      if (!entry) throw new InvalidGrantError("Invalid or expired authorization code");
      return entry.codeChallenge;
    },

    async exchangeAuthorizationCode(client, code, _codeVerifier, redirectUri) {
      const entry = codes.get(code);
      if (!entry || entry.exp < Math.floor(Date.now() / 1000)) throw new InvalidGrantError("Invalid or expired authorization code");
      codes.delete(code); // one-time use
      if (entry.clientId !== client.client_id) throw new InvalidGrantError("Code was issued to a different client");
      if (entry.redirectUri && redirectUri && entry.redirectUri !== redirectUri) throw new InvalidGrantError("redirect_uri mismatch");
      const scope = (entry.scopes && entry.scopes.length ? entry.scopes.join(" ") : scopes.join(" "));
      return issueTokens(client.client_id, scope, entry.resource?.href);
    },

    async exchangeRefreshToken(client, refreshToken, requestedScopes) {
      let p;
      try {
        p = jwt.verify(refreshToken);
      } catch {
        throw new InvalidGrantError("Invalid refresh token");
      }
      if (p.t !== "refresh" || p.sub !== client.client_id) throw new InvalidGrantError("Invalid refresh token");
      const scope = requestedScopes && requestedScopes.length ? requestedScopes.join(" ") : p.scope;
      return issueTokens(client.client_id, scope, p.aud);
    },

    async verifyAccessToken(token) {
      // Accept the static token too, so Claude Code/Desktop keep working.
      if (staticToken && token === staticToken) {
        return { token, clientId: "static-cli", scopes: scopes.slice(), expiresAt: Math.floor(Date.now() / 1000) + ACCESS_TTL };
      }
      try {
        const p = jwt.verify(token);
        if (p.t !== "access") throw new Error("wrong token type");
        return {
          token,
          clientId: p.sub,
          scopes: p.scope ? p.scope.split(" ") : [],
          expiresAt: p.exp,
          resource: p.aud ? new URL(p.aud) : undefined,
        };
      } catch (e) {
        throw new InvalidTokenError(e.message || "Invalid token");
      }
    },
  };

  // --- helpers used by the /owner-approve route (not part of the SDK interface) ---
  const helpers = {
    scopes,
    loginPage,
    verifyOwner(password) {
      const a = Buffer.from(String(password));
      const b = Buffer.from(String(ownerPassword));
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    },
    // Called after the owner password is verified. Issues a one-time auth code.
    completeAuthorization({ client, redirectUri, codeChallenge, scope, resource }) {
      const code = crypto.randomBytes(32).toString("hex");
      codes.set(code, {
        clientId: client.client_id,
        codeChallenge,
        redirectUri,
        scopes: scope ? scope.split(" ").filter(Boolean) : [],
        resource: resource ? new URL(resource) : undefined,
        exp: Math.floor(Date.now() / 1000) + CODE_TTL,
      });
      return code;
    },
  };

  return { provider, helpers };
}
