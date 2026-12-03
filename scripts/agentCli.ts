/**
 * `npm run agent -- --ticket <id>` — run the agent on one ticket from the terminal.
 * `npm run agent -- --list`        — list tickets.
 *
 * Uses the real stdio MCP transport: the tool server runs as a child process. Because PGlite is
 * single-process, this CLI releases the DB while the child holds it, then re-opens it to save the run.
 * The CLI only PROPOSES; approving happens in the UI (the human-in-the-loop gate).
 */
import { closeDb, getDb, schema } from '../src/db/client';
import { config } from '../src/config';
import { connectMcp, runAgent } from '../src/agent/agent';
import { getLlm, modelRouter } from '../src/agent/llm';
import { finishRun, failRun, getTicketOrThrow, startRun } from '../src/server/service';
import type { TraceStep } from '../src/agent/types';

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  magenta: (s: string) => `\x1b[35m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
};

const STYLE: Record<TraceStep['type'], (s: string) => string> = {
  thought: c.cyan,
  tool_call: c.yellow,
  tool_result: c.dim,
  conclusion: (s) => c.bold(c.green(s)),
};

function printStep(s: TraceStep) {
  const label = STYLE[s.type](`${String(s.step).padStart(2)} ${s.type.toUpperCase().padEnd(11)}`);
  const body = s.content.split('\n').join('\n' + ' '.repeat(15));
  console.log(`${label} ${s.type === 'tool_result' ? c.dim(body) : body}`);
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return undefined;
  return process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : 'true';
}

async function main() {
  if (arg('list')) {
    const db = await getDb();
    for (const t of await db.select().from(schema.tickets).orderBy(schema.tickets.id))
      console.log(`#${t.id}  ${t.status.padEnd(18)} ${t.title}`);
    await closeDb();
    return;
  }

  const id = Number(arg('ticket'));
  if (!Number.isInteger(id) || id < 1) {
    console.error('Usage: npm run agent -- --ticket <id>    (or --list)');
    process.exit(2);
  }

  getLlm(); // validate LLM config before touching the DB
  let db = await getDb();
  const ticket = await getTicketOrThrow(db, id);
  const route = modelRouter(ticket);
  const runId = await startRun(db, id, route.model);
  if (!config.databaseUrl) await closeDb(); // hand the PGlite DB to the MCP child process

  console.log(c.bold(`\nERP Support Agent agent · ticket #${ticket.id} · run ${runId}`));
  console.log(c.dim(`"${ticket.title}"\n${ticket.body}\n`));

  const mcp = await connectMcp('stdio');
  let result;
  try {
    result = await runAgent(ticket, { mcp, route, onStep: printStep });
  } catch (e) {
    await mcp.close().catch(() => {});
    db = await getDb();
    await failRun(db, runId, id, e);
    throw e;
  }
  await mcp.close();

  db = await getDb();
  await finishRun(db, runId, id, result);
  await closeDb();

  console.log(c.bold('\n── Proposed (not applied) ──'));
  console.log(`Diagnosis   ${c.magenta(result.diagnosis.root_cause_tag)} · confidence ${result.confidence.toFixed(2)}`);
  console.log(`Fix         ${JSON.stringify(result.proposedFix)}`);
  console.log(`Impact      risk ${result.impactPreview.risk}`);
  for (const ch of result.impactPreview.changes)
    console.log(`            ${ch.table} ${ch.id}.${ch.field}: ${JSON.stringify(ch.from)} → ${JSON.stringify(ch.to)}`);
  for (const d of result.impactPreview.downstream) console.log(`            ↳ ${d}`);
  console.log(`If rejected ${result.impactPreview.if_rejected}`);
  console.log(
    c.dim(
      result.proposedFix.kind === 'none'
        ? `\nTicket #${id} → escalated.`
        : `\nTicket #${id} → awaiting_approval. Approve or reject it in the UI: npm run dev → http://localhost:3000/ticket/${id}`,
    ),
  );
}

main().catch(async (e) => {
  console.error(`\n${e instanceof Error ? e.message : e}`);
  await closeDb().catch(() => {});
  process.exit(1);
});
