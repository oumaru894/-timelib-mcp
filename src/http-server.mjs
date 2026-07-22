#!/usr/bin/env node
// Hosted (HTTP) entrypoint — deploy this on Railway.
//
// Exposes the MCP server over Streamable HTTP at POST /mcp. Two auth modes,
// which can run at the same time against the same /mcp endpoint:
//
//   1. Static bearer token (MCP_AUTH_TOKEN) — used by Claude Code / Desktop.
//   2. OAuth 2.1 (OWNER_PASSWORD + OAUTH_JWT_SECRET) — required by claude.ai
//      web/mobile custom connectors. Enabled automatically when those vars +
//      a public URL are set.

import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { createMcpServer, toolCount } from "./create-server.mjs";
import { config } from "./medusa-client.mjs";
import { createOAuthProvider } from "./oauth-provider.mjs";

const PORT = process.env.PORT || 3000;
const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || "";
const OWNER_PASSWORD = process.env.OWNER_PASSWORD || "";
const OAUTH_JWT_SECRET = process.env.OAUTH_JWT_SECRET || "";

// Public base URL (needed for OAuth issuer/metadata). Railway injects
// RAILWAY_PUBLIC_DOMAIN automatically once a domain is generated.
const PUBLIC_URL = (
  process.env.PUBLIC_URL ||
  (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : "")
).replace(/\/+$/, "");

const oauthEnabled = Boolean(OWNER_PASSWORD && OAUTH_JWT_SECRET);

if (!AUTH_TOKEN && !oauthEnabled) {
  console.error(
    "FATAL: no auth configured. Set MCP_AUTH_TOKEN (static token) and/or OWNER_PASSWORD + OAUTH_JWT_SECRET (OAuth)."
  );
  process.exit(1);
}
if (oauthEnabled && !PUBLIC_URL) {
  console.error(
    "FATAL: OAuth is configured (OWNER_PASSWORD/OAUTH_JWT_SECRET) but no public URL. Set PUBLIC_URL, or generate a Railway domain so RAILWAY_PUBLIC_DOMAIN is available."
  );
  process.exit(1);
}

const app = express();
app.set("trust proxy", 1); // behind Railway's proxy
app.use(express.json({ limit: "4mb" }));

// --- Health check (no auth) -------------------------------------------------
app.get("/", (_req, res) => {
  res.json({
    name: "timelib-mcp",
    status: "ok",
    tools: toolCount,
    backend: config.BASE,
    endpoint: "/mcp",
    auth: { static_token: Boolean(AUTH_TOKEN), oauth: oauthEnabled },
  });
});

// --- OAuth setup (optional) -------------------------------------------------
let mcpAuthMiddleware;

if (oauthEnabled) {
  const resourceUrl = new URL(`${PUBLIC_URL}/mcp`);
  const { provider, helpers } = createOAuthProvider({
    jwtSecret: OAUTH_JWT_SECRET,
    ownerPassword: OWNER_PASSWORD,
    issuer: PUBLIC_URL,
    staticToken: AUTH_TOKEN || undefined,
    scopes: ["store:manage"],
  });

  // Mounts /authorize, /token, /register, /.well-known/oauth-authorization-server
  // and the path-specific protected-resource metadata.
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(PUBLIC_URL),
      resourceServerUrl: resourceUrl,
      scopesSupported: helpers.scopes,
      resourceName: "TimeLib store",
    })
  );

  // Owner-password approval step. The login page (rendered by provider.authorize)
  // POSTs here; on success we mint a one-time code and redirect back to the client.
  app.post("/owner-approve", express.urlencoded({ extended: false }), async (req, res) => {
    const { password, client_id, redirect_uri, code_challenge, state, scope, resource } = req.body || {};
    const client = await provider.clientsStore.getClient(client_id || "");
    if (!client) return res.status(400).send("Invalid client.");
    if (!client.redirect_uris.includes(redirect_uri)) return res.status(400).send("Unregistered redirect_uri.");

    if (!helpers.verifyOwner(password || "")) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.status(401).send(
        helpers.loginPage({
          error: "Incorrect password. Try again.",
          fields: { client_id, redirect_uri, code_challenge, state, scope, resource },
        })
      );
    }

    const code = helpers.completeAuthorization({ client, redirectUri: redirect_uri, codeChallenge: code_challenge, scope, resource });
    const url = new URL(redirect_uri);
    url.searchParams.set("code", code);
    if (state) url.searchParams.set("state", state);
    res.redirect(302, url.href);
  });

  mcpAuthMiddleware = requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
  });
} else {
  // Static-token-only middleware.
  mcpAuthMiddleware = (req, res, next) => {
    const header = req.headers["authorization"] || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (token !== AUTH_TOKEN) {
      return res.status(401).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Unauthorized: missing or invalid bearer token." },
        id: null,
      });
    }
    next();
  };
}

// --- MCP endpoint (stateless) ----------------------------------------------
app.post("/mcp", mcpAuthMiddleware, async (req, res) => {
  try {
    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP request error:", err);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error." }, id: null });
    }
  }
});

// Stateless mode: no server-initiated GET stream or DELETE teardown.
const methodNotAllowed = (_req, res) =>
  res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed in stateless mode." }, id: null });
app.get("/mcp", methodNotAllowed);
app.delete("/mcp", methodNotAllowed);

app.listen(PORT, () => {
  const modes = [AUTH_TOKEN && "static-token", oauthEnabled && "oauth"].filter(Boolean).join(" + ");
  console.error(
    `timelib-mcp (http) on :${PORT} -> ${config.BASE} | auth: ${modes} | ${toolCount} tools${oauthEnabled ? ` | issuer ${PUBLIC_URL}` : ""}`
  );
});
