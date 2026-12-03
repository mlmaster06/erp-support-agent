import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { closeDb, getDb, type Db } from '../db/client';
import { TOOLS, runTool, toolInputSchema } from './tools';

/**
 * MCP server exposing the ERP/graph tools. Two ways to reach it:
 *  - stdio (`npm run mcp`, and the CLI/eval, which spawn it as a child process)
 *  - in-memory transport (the Next.js server, which already holds the single-process PGlite DB)
 * Both go through the same MCP protocol, list_tools/call_tool, and the same handlers.
 */
export function createMcpServer(db: () => Promise<Db> = getDb): Server {
  const server = new Server({ name: 'erp-support-agent-mcp', version: '0.1.0' }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: toolInputSchema(t) as never })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    try {
      const result = await runTool(await db(), req.params.name, req.params.arguments);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }] };
    }
  });

  return server;
}

// Standalone entry: `npm run mcp` (stdio). stdout is the protocol channel — log to stderr only.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
  console.error(`[mcp] erp-support-agent-mcp listening on stdio (tools: ${TOOLS.map((t) => t.name).join(', ')})`);
  const shutdown = async () => {
    await closeDb().catch(() => {});
    process.exit(0);
  };
  process.stdin.on('close', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
