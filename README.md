# ERP Support Agent

A small prototype of an AI agent that works ERP support tickets on its own. It finds the root cause, writes up a fix with the exact records it would touch, and then waits for a person to approve before it changes anything.

I built this to see what an autonomous ERP-maintenance agent actually takes to get right: the context it needs to work from, the reasoning loop, and the guardrails around it. It runs against a simulated SAP-style system, not a real one, so you can clone it and try it in a few minutes with no enterprise setup.

## What it does

A ticket comes in, something like "order ORD-3001 blocked, inventory not allocated." The agent pulls only the slice of a context graph that matters for that ticket, reasons about what actually went wrong, and proposes a fix with a before and after of the rows it would change. Nothing is applied until you approve it. Once you do, the fix is written to the mock ERP, the whole thing is logged, and the resolution is folded back into the graph. When a near-identical ticket turns up later, the agent finds that past resolution and its confidence goes up. Any applied change can be rolled back.

Five tickets are seeded in. Three are the main scenarios, each built around the kind of undocumented company rule that makes these systems hard to reason about:

1. A goods receipt note (GRN-5001) posted with movement type 103 instead of 101, which quietly leaves order ORD-3001 blocked.
2. A GOLD order (ORD-1001) routed to warehouse WH-A, when the priority override it needs only exists on WH-B.
3. A pricing rule (PR-101) that should override another one for GOLD customers but is sitting inactive.

The fourth ticket comes in through the simulated Jira connector and is correctly spotted as a repeat of the first. The fifth is deliberately vague ("system slow"), and the agent escalates it instead of guessing.

## Running it

You need Node 20 or newer. It runs with no API key out of the box. There's a mock mode that returns deterministic reasoning, so the first run is quick and costs nothing.

```bash
# copy the env file (PowerShell: copy .env.example .env)
cp .env.example .env

npm install
npm run seed                  # mock ERP, context graph, and the five tickets
npm run dev                   # dashboard on http://localhost:3000
```

Open a ticket, hit "Run agent", and watch it work. You get the reasoning, a confidence number, and a preview of exactly what changes if you approve against what stays put if you don't. Approve, reject, or roll back from there.

To run the agent from the terminal instead of the UI:

```bash
npm run agent -- --ticket 1   # or --list to see all five
npm run eval                  # the 18-case eval harness and its scorecard
```

One gotcha worth knowing up front: the database (PGlite) can only be opened by one process at a time, so stop `npm run dev` before you run `npm run agent` or `npm run seed`. You get a clear lock error if you forget, not corrupted data. The eval uses its own separate database and can run whenever. (There's also an optional `npm run api` Hono worker on :3001, but you don't need it for the dashboard.)

For real reasoning instead of the mock, put an Anthropic (or OpenAI) key in `.env` and set `MOCK_LLM=false`. Short single-system tickets go to a smaller model (Haiku) and the messy cross-system ones to a stronger one (Sonnet). Mock mode exists so the project still runs for anyone without a key, and so I'm not spending a key every time I reload during development.

## How it works

The part I care about most is that the agent isn't a fixed script. It gets four read-only tools through an MCP server (`search_context_graph`, `query_erp`, `trace_cross_system`, `propose_fix`) and decides for itself which to call and in what order, looping until it reaches a diagnosis. Everything it returns is validated against a schema before it touches the database or the screen.

A few decisions I made on purpose:

- The agent can't write anything. All its tools are read-only, and `propose_fix` only validates a fix and works out its impact. The ERP is written in exactly one place, behind the human gate, and that function recomputes the change from live rows. So the model can't describe an impact that differs from what actually happens.
- Approving the same thing twice, rolling back twice, or approving a ticket that should have been escalated all get refused rather than doing something dumb.
- The context graph only ever hands the model the few nodes that matter for the current ticket, with a one-hop expansion so each exception shows up next to the standard behaviour it breaks from. Dumping the whole graph into the prompt is how these agents get slow and start making things up. The retriever is keyword-based for now, with an interface where embeddings would slot in.
- When you approve, a resolution node gets added to the graph pointing at the exception it resolved. That's the self-healing bit, and it's visible in the next ticket's trace. Rollback removes it, and it refuses if the row changed underneath it.

Stack is TypeScript end to end: Next.js and React for the UI, tRPC and Hono on the server, Drizzle over Postgres (PGlite, so there's no database to install), and the Model Context Protocol for the agent's tools.

## Checking how good it actually is

The eval set has 18 cases: six GRN, four warehouse, four pricing, and four that should be escalated rather than fixed.

```bash
npm run eval
```

In mock mode it scores 18 out of 18, but that only proves the plumbing works, it doesn't tell you anything real. For a number that means something, run it with a real key. A case only counts as correct if the root cause and the target rows both match, and proposing a fix on a ticket that should have been escalated counts as wrong, which is the dangerous kind of mistake. It prints a per-case table and an overall score and exits non-zero below a threshold, so it can gate CI later.

## What this is and isn't

It's a prototype. The ERP is simulated, the ticket set is small, and graph retrieval is keyword-based rather than embeddings. The Jira connector runs simulated by default and will talk to a real Jira instance if you give it credentials.

Next things on my list if I kept going: embedding-based retrieval, a bigger and messier eval set, and generating the actual change artifacts (the ABAP side) instead of stopping at the proposed fix.

## Layout

```
src/
  config.ts    env and safe defaults
  db/          schema, seed, and the PGlite client
  erp/         the simulated ERP and its apply and rollback logic
  graph/       context graph and the just-in-time retrieval
  agent/       the loop, the LLM interface (routing + providers), prompts, schemas
  mcp/         the MCP server and the four tools it exposes
  connectors/  Jira (simulated by default)
  server/      the approval gate, shared by the API and the terminal agent
  eval/        the dataset and the scoring script
  app/         Next.js dashboard
```
