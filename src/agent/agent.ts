import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { config } from '../config';
import { createMcpServer } from '../mcp/server';
import { withSpan } from '../telemetry/otel';
import { getLlm, modelRouter, type Llm, type Route, type ToolCall, type ToolResultIn, type ToolSpec } from './llm';
import { NUDGE_SUBMIT, SUBMIT_TOOL, SYSTEM_PROMPT, buildTicketMessage, submitToolSpec } from './prompts';
import { FinalAnswer, ImpactPreview, type AgentRunResult, type TraceStep } from './types';

// ─── MCP client ────────────────────────────────────────────────────────────

export type McpHandle = { client: Client; transport: 'stdio' | 'inmemory'; close: () => Promise<void> };

/**
 * Connect to the MCP tool server.
 *  - 'stdio': spawn `src/mcp/server.ts` as a child process (CLI, eval, `npm run mcp` for inspectors).
 *  - 'inmemory': same server object, linked in-process (Next.js — it already holds the single-process
 *    PGlite database, so a child process could not open it).
 */
export async function connectMcp(transport: 'stdio' | 'inmemory', env: Record<string, string> = {}): Promise<McpHandle> {
  const client = new Client({ name: 'erp-support-agent', version: '0.1.0' });
  if (transport === 'stdio') {
    const t = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', path.join(process.cwd(), 'src', 'mcp', 'server.ts')],
      env: { ...(process.env as Record<string, string>), ...env },
      stderr: 'pipe',
    });
    await client.connect(t);
    return { client, transport, close: () => client.close() };
  }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer();
  await server.connect(serverSide);
  await client.connect(clientSide);
  return {
    client,
    transport,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

async function callMcp(mcp: McpHandle, name: string, args: unknown): Promise<{ text: string; isError: boolean }> {
  return withSpan('mcp.tool', { 'tool.name': name }, async () => {
    const res = (await mcp.client.callTool({ name, arguments: (args ?? {}) as Record<string, unknown> })) as {
      content?: { type: string; text?: string }[];
      isError?: boolean;
    };
    const text = (res.content ?? []).map((c) => c.text ?? '').join('\n');
    return { text, isError: Boolean(res.isError) };
  });
}

// ─── Agent loop ────────────────────────────────────────────────────────────

export type RunOptions = {
  mcp: McpHandle;
  llm?: Llm;
  route?: Route;
  /** Called after every trace step (used to stream the trace to the UI / terminal). */
  onStep?: (step: TraceStep) => void | Promise<void>;
  /** Small pause between steps so a mock run visibly streams in the UI. */
  stepDelayMs?: number;
};

const clip = (s: string, n = 1800) => (s.length > n ? s.slice(0, n) + ` … [${s.length - n} more chars]` : s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fmtCall = (name: string, args: unknown) => `${name}(${JSON.stringify(args)})`;

/**
 * ReAct loop: retrieve context just-in-time → let the model think and call MCP tools → require a
 * Zod-valid final answer → compute the impact preview server-side. Never applies anything.
 */
export async function runAgent(ticket: { id?: number; title: string; body: string }, opts: RunOptions): Promise<AgentRunResult> {
  const llm = opts.llm ?? getLlm();
  const route = opts.route ?? modelRouter(ticket);
  const trace: TraceStep[] = [];
  const push = async (type: TraceStep['type'], content: string) => {
    const step = { step: trace.length + 1, type, content };
    trace.push(step);
    await opts.onStep?.(step);
    if (opts.stepDelayMs) await sleep(opts.stepDelayMs);
  };

  return withSpan('agent.run', { 'ticket.id': ticket.id ?? -1, 'llm.model': route.model, 'llm.provider': llm.name }, async () => {
    await push('thought', `New ticket${ticket.id ? ` #${ticket.id}` : ''}: "${ticket.title}". Starting diagnosis.`);
    await push(
      'thought',
      `Model routing → ${route.tier} model ${route.model} (${route.reason}).${llm.name === 'mock' ? ' MOCK_LLM=true: deterministic mock reasoning stands in for this model.' : ''}`,
    );

    // 1. Discover tools over MCP.
    const listed = await opts.mcp.client.listTools();
    const tools: ToolSpec[] = listed.tools.map((t) => ({
      name: t.name,
      description: t.description ?? '',
      inputSchema: t.inputSchema as Record<string, unknown>,
    }));
    await push('thought', `Connected to MCP server over ${opts.mcp.transport}; tools: ${tools.map((t) => t.name).join(', ')}.`);

    // 2. Just-in-time context: only the subgraph relevant to this ticket.
    const searchArgs = { query: `${ticket.title} ${ticket.body}`, max_nodes: 8 };
    await push('tool_call', fmtCall('search_context_graph', { query: '<ticket title + body>', max_nodes: 8 }));
    const ctx = await callMcp(opts.mcp, 'search_context_graph', searchArgs);
    const subgraph = ctx.isError ? `(context retrieval failed: ${ctx.text})` : (JSON.parse(ctx.text).subgraph as string);
    await push('tool_result', clip(subgraph));

    // 3. Reason + act.
    const session = llm.startSession({ model: route.model, system: SYSTEM_PROMPT, tools: [...tools, submitToolSpec()] });
    let input: { text?: string; toolResults?: ToolResultIn[] } = { text: buildTicketMessage(ticket, subgraph) };
    let final: FinalAnswer | undefined;
    let nudges = 0;

    for (let i = 0; i < config.maxAgentIterations && !final; i++) {
      const turn = await withSpan('llm.call', { 'llm.model': route.model, iteration: i }, () => session.send(input));
      if (turn.thought) await push('thought', turn.thought);

      if (turn.stop === 'refusal' || turn.stop === 'max_tokens') {
        await push('thought', `Model stopped (${turn.stop}); escalating.`);
        break;
      }
      if (!turn.toolCalls.length) {
        if (nudges++ >= 1) break;
        input = { text: NUDGE_SUBMIT };
        continue;
      }

      const results: ToolResultIn[] = [];
      for (const call of turn.toolCalls) results.push(await handleCall(call));
      input = { toolResults: results };
    }

    async function handleCall(call: ToolCall): Promise<ToolResultIn> {
      if (call.name === SUBMIT_TOOL) {
        const parsed = FinalAnswer.safeParse(call.args);
        if (!parsed.success) {
          const msg = `submit_diagnosis rejected by schema validation:\n${z.prettifyError(parsed.error)}`;
          await push('tool_result', msg);
          return { id: call.id, content: msg, isError: true };
        }
        final = parsed.data;
        return { id: call.id, content: 'Received.' };
      }
      await push('tool_call', fmtCall(call.name, call.args));
      const res = await callMcp(opts.mcp, call.name, call.args);
      await push('tool_result', clip(res.isError ? `ERROR: ${res.text}` : res.text));
      return { id: call.id, content: res.text, isError: res.isError };
    }

    if (!final) {
      final = {
        diagnosis: {
          root_cause_tag: 'escalate',
          summary: 'The agent did not reach a validated conclusion within its step budget.',
          evidence: [],
          affected_entities: [],
        },
        proposed_fix: { kind: 'none', reason: 'No validated diagnosis' },
        confidence: 0.2,
      };
    }

    // 4. Impact preview is computed by the tool server from live data — never taken from the model.
    await push('tool_call', `${fmtCall('propose_fix', { fix: final.proposed_fix })}  ← agent-side: authoritative impact preview from live ERP data`);
    const prop = await callMcp(opts.mcp, 'propose_fix', { fix: final.proposed_fix });
    const propJson = prop.isError ? { valid: false, error: prop.text } : JSON.parse(prop.text);
    let impact: ImpactPreview;
    if (propJson.valid) {
      impact = ImpactPreview.parse(propJson.impact);
      await push('tool_result', `Impact: ${impact.changes.length} field change(s), risk ${impact.risk}. ${impact.downstream.join(' ')}`);
    } else {
      await push('tool_result', `Fix failed validation: ${propJson.error}. Downgrading to escalation.`);
      final = {
        diagnosis: { ...final.diagnosis, root_cause_tag: 'escalate', summary: `${final.diagnosis.summary} (proposed fix invalid: ${propJson.error})` },
        proposed_fix: { kind: 'none', reason: `Proposed fix invalid: ${propJson.error}` },
        confidence: Math.min(final.confidence, 0.3),
      };
      impact = ImpactPreview.parse((JSON.parse((await callMcp(opts.mcp, 'propose_fix', { fix: final.proposed_fix })).text) as { impact: unknown }).impact);
    }

    const d = final.diagnosis;
    await push(
      'conclusion',
      d.root_cause_tag === 'escalate'
        ? `Escalate to a human: ${d.summary}`
        : `Root cause [${d.root_cause_tag}]: ${d.summary}\nProposed fix: ${JSON.stringify(final.proposed_fix)} · confidence ${final.confidence.toFixed(2)}.\nAwaiting human approval — nothing has been applied.`,
    );

    return {
      modelUsed: llm.name === 'mock' ? `mock (${route.model})` : route.model,
      trace,
      diagnosis: final.diagnosis,
      proposedFix: final.proposed_fix,
      impactPreview: impact,
      confidence: final.confidence,
    };
  });
}
