import { initTRPC, TRPCError } from '@trpc/server';
import superjson from 'superjson';
import { z } from 'zod';
import type { Context } from './context';
import * as svc from './service';
import { simulatedJiraKeys } from '../connectors/jira';
import { jiraIsReal } from '../config';

const t = initTRPC.context<Context>().create({ transformer: superjson });

/** Gate violations (e.g. approving a stale run) surface as clean 400s, not 500s. */
const procedure = t.procedure.use(async ({ next }) => {
  const res = await next();
  if (!res.ok && res.error.cause instanceof svc.GateError) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: res.error.cause.message });
  }
  return res;
});

const id = z.number().int().positive();

export const appRouter = t.router({
  listTickets: procedure.query(() => svc.listTickets()),
  stats: procedure.query(() => svc.getStats()),
  getTicket: procedure.input(z.object({ id })).query(({ input }) => svc.getTicketDetail(input.id)),
  getRun: procedure.input(z.object({ runId: id })).query(({ input }) => svc.getRun(input.runId)),

  /** Starts the agent; the UI then polls getRun to stream the trace. Proposes only. */
  runAgent: procedure.input(z.object({ ticketId: id })).mutation(async ({ input }) => ({
    runId: await svc.startAgentRunInBackground(input.ticketId),
  })),

  // ── Human-in-the-loop gate ──
  approveFix: procedure.input(z.object({ runId: id })).mutation(({ input, ctx }) => svc.approveFix(input.runId, ctx.actor)),
  rejectFix: procedure
    .input(z.object({ runId: id, reason: z.string().max(500).optional() }))
    .mutation(({ input, ctx }) => svc.rejectFix(input.runId, ctx.actor, input.reason)),
  rollback: procedure.input(z.object({ auditId: id })).mutation(({ input, ctx }) => svc.rollback(input.auditId, ctx.actor)),

  // ── Connector + demo utilities ──
  jiraInfo: procedure.query(() => ({ mode: jiraIsReal() ? 'real' : 'simulated', keys: jiraIsReal() ? [] : simulatedJiraKeys })),
  importJira: procedure.input(z.object({ key: z.string().min(1).max(50) })).mutation(({ input }) => svc.importJiraTicket(input.key)),
  resetDemo: procedure.mutation(() => svc.resetDemo()),
});

export type AppRouter = typeof appRouter;
