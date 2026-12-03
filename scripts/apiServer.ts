/**
 * `npm run api` — optional standalone worker on Hono (http://localhost:3001), for running the
 * backend without Next.js (e.g. as a separate worker service). Exposes the same tRPC router plus
 * a couple of plain REST endpoints. Don't run it alongside `npm run dev` on PGlite (single-process DB).
 */
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { appRouter } from '../src/server/trpc';
import { createContext } from '../src/server/context';
import { getRun, startAgentRunInBackground, GateError } from '../src/server/service';

const app = new Hono();

app.get('/health', (c) => c.json({ ok: true }));

app.post('/agent/run/:ticketId', async (c) => {
  try {
    return c.json({ runId: await startAgentRunInBackground(Number(c.req.param('ticketId'))) });
  } catch (e) {
    return c.json({ error: (e as Error).message }, e instanceof GateError ? 400 : 500);
  }
});

app.get('/agent/runs/:runId', async (c) => {
  try {
    return c.json(await getRun(Number(c.req.param('runId'))));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 404);
  }
});

app.all('/trpc/*', (c) =>
  fetchRequestHandler({ endpoint: '/trpc', req: c.req.raw, router: appRouter, createContext: () => createContext({ req: c.req.raw }) }),
);

const port = Number(process.env.API_PORT ?? 3001);
serve({ fetch: app.fetch, port }, () => console.log(`[api] Hono worker on http://localhost:${port}  (GET /health, POST /agent/run/:ticketId, /trpc/*)`));
