#!/usr/bin/env node
// Hosted (HTTP) entrypoint — deploy this on Railway.
// Exposes the MCP server over Streamable HTTP at /mcp, protected by a static
// bearer token (MCP_AUTH_TOKEN). Stateless: each request gets a fresh server
// + transport, which is simple and robust for a low-traffic admin agent.

import express from "express";
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer, toolCount } from "./create-server.mjs";
import { config } from "./medusa-client.mjs";

const PORT = process.env.PORT || 3000;
const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || "";

if (!AUTH_TOKEN) {
  console.error(
    "FATAL: MCP_AUTH_TOKEN is not set. Refusing to start an internet-reachable server without auth."
  );
  process.exit(1);
}

const app = express();
app.use(express.json({ limit: "4mb" }));

// --- Health check (no auth) -------------------------------------------------
app.get("/", (_req, res) => {
  res.json({
    name: "timelib-mcp",
    status: "ok",
    tools: toolCount,
    backend: config.BASE,
    endpoint: "/mcp",
  });
});

// --- Auth guard for the MCP endpoint ---------------------------------------
function checkAuth(req, res) {
  const header = req.headers["authorization"] || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (token !== AUTH_TOKEN) {
    res.status(401).json({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Unauthorized: missing or invalid bearer token." },
      id: null,
    });
    return false;
  }
  return true;
}

// --- MCP endpoint (stateless) ----------------------------------------------
app.post("/mcp", async (req, res) => {
  if (!checkAuth(req, res)) return;
  try {
    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
    });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP request error:", err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error." },
        id: null,
      });
    }
  }
});

// Stateless mode doesn't support server-initiated streams via GET, or DELETE
// session teardown — reply with 405 so clients fall back gracefully.
const methodNotAllowed = (req, res) => {
  if (!checkAuth(req, res)) return;
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed in stateless mode." },
    id: null,
  });
};
app.get("/mcp", methodNotAllowed);
app.delete("/mcp", methodNotAllowed);

app.listen(PORT, () => {
  console.error(
    `timelib-mcp (http) listening on :${PORT} -> ${config.BASE} (${config.usingApiKey ? "API key" : "email/password"} auth), ${toolCount} tools. Session id: ${randomUUID().slice(0, 8)}`
  );
});
