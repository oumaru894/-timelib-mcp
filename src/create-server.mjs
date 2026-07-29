// Builds a configured MCP Server instance from the shared tool definitions.
// Used by both the stdio (local) and HTTP (hosted) entrypoints.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { tools as medusaTools, fail } from "./tools.mjs";
import { sanityTools } from "./sanity-tools.mjs";
import { sanityConfig } from "./sanity-client.mjs";

// Sanity (frontend content) tools are only exposed when Sanity is configured.
const tools = sanityConfig.configured ? [...medusaTools, ...sanityTools] : medusaTools;

const toolMap = new Map(tools.map((t) => [t.name, t]));

export function createMcpServer() {
  const server = new Server(
    { name: "timelib-mcp", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = toolMap.get(req.params.name);
    if (!tool) return fail(`Unknown tool: ${req.params.name}`);
    try {
      return await tool.handler(req.params.arguments || {});
    } catch (err) {
      return fail(err?.message || String(err));
    }
  });

  return server;
}

export const toolCount = tools.length;
