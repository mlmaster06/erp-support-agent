import fs from 'node:fs';
import path from 'node:path';
import { and, desc, eq, sql } from 'drizzle-orm';
import { getDb, schema, type Db } from '../db/client';
import { connectMcp, runAgent } from '../agent/agent';
import { modelRouter, getLlm } from '../agent/llm';
import { ProposedFix, Diagnosis, type AgentRunResult, type TraceStep } from '../agent/types';
import { applyFix, restoreRows, FixValidationError, type RowChange } from '../erp/mockErp';
import { removeNode, writeResolution } from '../graph/contextGraph';
import { fetchTicket, postResolution } from '../connectors/jira';
import { seedDatabase } from '../db/seed';

/**
 * Application service: persistence of agent runs + the human-in-the-loop gate.
 * The ONLY code path that writes to the ERP is approveFix() (and its inverse, rollback()).
 */

export class GateError extends Error {}

// ─── Runs ──────────────────────────────────────────────────────────────────

export async function getTicketOrThrow(db: Db, id: number) {
  const [t] = await db.select().from(schema.tickets).where(eq(schema.tickets.id, id));
  if (!t) throw new GateError(`Ticket #${id} not found`);
  return t;
}

export async function startRun(db: Db, ticketId: number, modelUsed: string): Promise<number> {
  const t = await getTicketOrThrow(db, ticketId);
  if (t.status === 'diagnosing') throw new GateError(`Ticket #${ticketId} is already being diagnosed`);
  if (t.status === 'resolved') throw new GateError(`Ticket #${ticketId} is resolved; roll back first to re-run`);
  const [run] = await db.insert(schema.agentRuns).values({ ticketId, modelUsed, status: 'running' }).returning();
  await db.update(schema.tickets).set({ status: 'diagnosing' }).where(eq(schema.tickets.id, ticketId));
  return run.id;
}

export async function saveTrace(db: Db, runId: number, trace: TraceStep[]) {
  await db.update(schema.agentRuns).set({ reasoningTrace: trace }).where(eq(schema.agentRuns.id, runId));
}

export async function finishRun(db: Db, runId: number, ticketId: number, r: AgentRunResult) {
  await db
    .update(schema.agentRuns)
    .set({
      status: 'completed',
      modelUsed: r.modelUsed,
      reasoningTrace: r.trace,
      diagnosis: r.diagnosis,
      proposedFix: r.proposedFix,
      impactPreview: r.impactPreview,
      confidence: r.confidence,
    })
    .where(eq(schema.agentRuns.id, runId));
  const status = r.proposedFix.kind === 'none' ? 'escalated' : 'awaiting_approval';
  await db.update(schema.tickets).set({ status }).where(eq(schema.tickets.id, ticketId));
}

export async function failRun(db: Db, runId: number, ticketId: number, err: unknown) {
  await db
    .update(schema.agentRuns)
    .set({ status: 'failed', error: err instanceof Error ? err.message : String(err) })
    .where(eq(schema.agentRuns.id, runId));
  await db.update(schema.tickets).set({ status: 'open' }).where(eq(schema.tickets.id, ticketId));
}

/**
 * In-process run (used by the web UI): starts the run, returns its id immediately, and keeps
 * writing the growing trace to the DB so the UI can poll it step by step.
 */
export async function startAgentRunInBackground(ticketId: number): Promise<number> {
  const db = await getDb();
  const ticket = await getTicketOrThrow(db, ticketId);
  getLlm(); // fail fast on misconfiguration (e.g. MOCK_LLM=false without a key)
  const route = modelRouter(ticket);
  const runId = await startRun(db, ticketId, route.model);
  const trace: TraceStep[] = [];
  void (async () => {
    const mcp = await connectMcp('inmemory');
    try {
      const result = await runAgent(ticket, {
        mcp,
        route,
        stepDelayMs: 450, // makes the (instant) mock run visibly stream; negligible next to real LLM latency
        onStep: async (s) => {
          trace.push(s);
          await saveTrace(db, runId, trace);
        },
      });
      await finishRun(db, runId, ticketId, result);
    } catch (e) {
      console.error('[agent] run failed', e);
      await failRun(db, runId, ticketId, e);
    } finally {
      await mcp.close().catch(() => {});
    }
  })();
  return runId;
}

// ─── Human-in-the-loop gate ────────────────────────────────────────────────

type AuditBefore = { changes: Pick<RowChange, 'table' | 'id' | 'before'>[] };
type AuditAfter = { changes: Pick<RowChange, 'table' | 'id' | 'after'>[]; graph_node_id?: string; rolls_back_audit_id?: number };

async function loadGateRun(db: Db, runId: number) {
  const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId));
  if (!run) throw new GateError(`Run ${runId} not found`);
  if (run.status !== 'completed') throw new GateError(`Run ${runId} is ${run.status}, not completed`);
  const ticket = await getTicketOrThrow(db, run.ticketId);
  if (ticket.status !== 'awaiting_approval') throw new GateError(`Ticket #${ticket.id} is ${ticket.status}, not awaiting approval`);
  const [latest] = await db
    .select({ id: schema.agentRuns.id })
    .from(schema.agentRuns)
    .where(eq(schema.agentRuns.ticketId, ticket.id))
    .orderBy(desc(schema.agentRuns.id))
    .limit(1);
  if (latest.id !== run.id) throw new GateError(`Run ${runId} is stale; a newer run exists for ticket #${ticket.id}`);
  return { run, ticket };
}

export async function approveFix(runId: number, actor = 'human') {
  const db = await getDb();
  const { run, ticket } = await loadGateRun(db, runId);
  const fix = ProposedFix.parse(run.proposedFix);
  const diagnosis = Diagnosis.parse(run.diagnosis);
  if (fix.kind === 'none') throw new GateError('This run escalated; there is no fix to approve');

  let changes: RowChange[];
  try {
    changes = await applyFix(db, fix);
  } catch (e) {
    if (e instanceof FixValidationError) throw new GateError(`Fix no longer applies: ${e.message}`);
    throw e;
  }

  // Self-healing: record the resolution in the context graph.
  const graphNodeId = await writeResolution(db, {
    ticketId: ticket.id,
    runId: run.id,
    rootCauseTag: diagnosis.root_cause_tag,
    summary: diagnosis.summary,
    fix,
    entities: diagnosis.affected_entities,
  });

  const before: AuditBefore = { changes: changes.map(({ table, id, before }) => ({ table, id, before })) };
  const after: AuditAfter = { changes: changes.map(({ table, id, after }) => ({ table, id, after })), graph_node_id: graphNodeId };
  const [audit] = await db.insert(schema.auditLog).values({ ticketId: ticket.id, runId: run.id, action: 'applied', before, after, actor }).returning();
  await db.update(schema.tickets).set({ status: 'resolved' }).where(eq(schema.tickets.id, ticket.id));

  let jira: Awaited<ReturnType<typeof postResolution>> | undefined;
  if (ticket.source === 'jira' && ticket.externalKey) {
    jira = await postResolution(
      ticket.externalKey,
      `Resolved by ERP Support Agent (approved by ${actor}). Root cause: ${diagnosis.summary} Fix applied: ${JSON.stringify(fix)}.`,
    ).catch((e) => {
      console.error('[jira] postResolution failed', e);
      return undefined;
    });
  }
  return { auditId: audit.id, graphNodeId, changes, jira };
}

export async function rejectFix(runId: number, actor = 'human', reason?: string) {
  const db = await getDb();
  const { run, ticket } = await loadGateRun(db, runId);
  const [audit] = await db
    .insert(schema.auditLog)
    .values({ ticketId: ticket.id, runId: run.id, action: 'rejected', before: null, after: { reason: reason ?? null }, actor })
    .returning();
  await db.update(schema.tickets).set({ status: 'rejected' }).where(eq(schema.tickets.id, ticket.id));
  return { auditId: audit.id };
}

export async function rollback(auditId: number, actor = 'human') {
  const db = await getDb();
  const [entry] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.id, auditId));
  if (!entry) throw new GateError(`Audit entry ${auditId} not found`);
  if (entry.action !== 'applied') throw new GateError(`Only 'applied' entries can be rolled back (this one is '${entry.action}')`);
  const already = await db
    .select({ id: schema.auditLog.id })
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.action, 'rolled_back'), sql`${schema.auditLog.after}->>'rolls_back_audit_id' = ${String(auditId)}`));
  if (already.length) throw new GateError(`Audit entry ${auditId} was already rolled back`);

  const before = entry.before as AuditBefore;
  const after = entry.after as AuditAfter;
  const changes: RowChange[] = before.changes.map((b) => ({
    table: b.table,
    id: b.id,
    before: b.before,
    after: after.changes.find((a) => a.table === b.table && a.id === b.id)!.after,
  }));
  try {
    await restoreRows(db, changes);
  } catch (e) {
    if (e instanceof FixValidationError) throw new GateError(e.message);
    throw e;
  }
  if (after.graph_node_id) await removeNode(db, after.graph_node_id);

  const [audit] = await db
    .insert(schema.auditLog)
    .values({
      ticketId: entry.ticketId,
      runId: entry.runId,
      action: 'rolled_back',
      before: { changes: after.changes },
      after: { changes: before.changes, rolls_back_audit_id: auditId },
      actor,
    })
    .returning();
  await db.update(schema.tickets).set({ status: 'open' }).where(eq(schema.tickets.id, entry.ticketId));
  return { auditId: audit.id };
}

// ─── Queries for the UI ────────────────────────────────────────────────────

export const EVAL_RESULT_FILE = path.join(process.cwd(), '.data', 'last-eval.json');
export type EvalSummary = { accuracy: number; correct: number; total: number; mode: string; ranAt: string };

export function readLastEval(): EvalSummary | null {
  try {
    return JSON.parse(fs.readFileSync(EVAL_RESULT_FILE, 'utf8')) as EvalSummary;
  } catch {
    return null;
  }
}

export async function listTickets() {
  const db = await getDb();
  return db.select().from(schema.tickets).orderBy(schema.tickets.id);
}

export async function getStats() {
  const db = await getDb();
  const rows = await db.select({ status: schema.tickets.status, n: sql<number>`count(*)::int` }).from(schema.tickets).groupBy(schema.tickets.status);
  const by = Object.fromEntries(rows.map((r) => [r.status, r.n]));
  return {
    open: (by.open ?? 0) + (by.diagnosing ?? 0),
    awaitingApproval: by.awaiting_approval ?? 0,
    escalated: by.escalated ?? 0,
    resolved: by.resolved ?? 0,
    rejected: by.rejected ?? 0,
    eval: readLastEval(),
  };
}

export async function getTicketDetail(id: number) {
  const db = await getDb();
  const ticket = await getTicketOrThrow(db, id);
  const runs = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.ticketId, id)).orderBy(desc(schema.agentRuns.id));
  const audit = await db.select().from(schema.auditLog).where(eq(schema.auditLog.ticketId, id)).orderBy(desc(schema.auditLog.id));
  const rolledBack = new Set(
    audit.filter((a) => a.action === 'rolled_back').map((a) => (a.after as AuditAfter).rolls_back_audit_id),
  );
  return { ticket, runs, audit: audit.map((a) => ({ ...a, rolledBack: rolledBack.has(a.id) })) };
}

export async function getRun(runId: number) {
  const db = await getDb();
  const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId));
  if (!run) throw new GateError(`Run ${runId} not found`);
  return run;
}

export async function importJiraTicket(key: string) {
  const db = await getDb();
  const existing = await db.select().from(schema.tickets).where(eq(schema.tickets.externalKey, key));
  if (existing.length) return existing[0];
  const j = await fetchTicket(key);
  const [t] = await db.insert(schema.tickets).values({ source: 'jira', externalKey: j.key, title: j.title, body: j.body }).returning();
  return t;
}

export async function resetDemo() {
  const db = await getDb();
  await seedDatabase(db);
}
