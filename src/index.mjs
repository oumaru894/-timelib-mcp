#!/usr/bin/env node
// Local (stdio) entrypoint — used when Claude launches the server on your machine.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer, toolCount } from "./create-server.mjs";
import { config } from "./medusa-client.mjs";

const server = createMcpServer();
const transport = new StdioServerTransport();
await server.connect(transport);

// Log to stderr so it doesn't corrupt the stdio JSON-RPC stream.
console.error(
  `timelib-mcp (stdio) connected to ${config.BASE} (${config.usingApiKey ? "API key" : "email/password"} auth), ${toolCount} tools available.`
);
