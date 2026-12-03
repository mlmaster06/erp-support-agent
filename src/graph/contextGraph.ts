import { eq, inArray, or } from 'drizzle-orm';
import { schema, type Db } from '../db/client';
import type { ContextEdge, ContextNode } from '../db/schema';

/**
 * The context graph: company-specific rules/exceptions layered over "standard" ERP behaviour.
 *
 * `retrieveSubgraph` is deliberately just-in-time and minimal: it returns the handful of nodes
 * relevant to one ticket, never the whole graph. Scoring is pluggable (`Retriever`) so the v1
 * keyword scorer can be swapped for embeddings without touching callers.
 */

export type Subgraph = { nodes: ContextNode[]; edges: ContextEdge[] };

export interface Retriever {
  score(query: string, node: ContextNode): number;
}

const STOP = new Set(
  'a an and are as at be but by for from has have in is it of on or our please same since so that the their this to was were with not no why what when'.split(' '),
);

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? [])
    .filter((t) => t.length > 1 && !STOP.has(t))
    .map((t) => (t.length > 4 && t.endsWith('s') && !t.includes('-') ? t.slice(0, -1) : t));
}

/** v1: keyword overlap + exact ERP-id match on `ref`, with a nudge towards exceptions/resolutions. */
export const keywordRetriever: Retriever = {
  score(query, node) {
    const q = new Set(tokenize(query));
    const hay = new Set(tokenize(`${node.label} ${JSON.stringify(node.detail)} ${node.ref ?? ''}`));
    let s = 0;
    for (const t of q) if (hay.has(t)) s += t.includes('-') ? 2 : 1;
    if (node.ref && q.has(node.ref.toLowerCase())) s += 3;
    if (s > 0 && (node.kind === 'exception' || node.kind === 'resolution')) s *= 1.25;
    return s;
  },
};
// TODO(v2): embeddingRetriever — embed label+detail once, cosine-score against the ticket embedding.

export async function retrieveSubgraph(
  db: Db,
  query: string,
  opts: { maxNodes?: number; retriever?: Retriever } = {},
): Promise<Subgraph> {
  const maxNodes = opts.maxNodes ?? 8;
  const retriever = opts.retriever ?? keywordRetriever;
  // TODO(v2): push scoring into SQL (tsvector / pgvector) instead of scanning; fine at demo scale.
  const all = await db.select().from(schema.contextNodes);
  const edges = await db.select().from(schema.contextEdges);

  const scored = all
    .map((n) => ({ n, s: retriever.score(query, n) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s);
  // Relevance cut-off: drop weak matches rather than padding the context to maxNodes.
  const top = scored[0]?.s ?? 0;
  const relevant = scored.filter((x) => x.s >= top * 0.4);

  // Seeds: the strongest matches. Then expand one hop so each exception arrives with the
  // standard behaviour it differs from (that contrast is what makes it useful to the model).
  const picked = new Map<string, ContextNode>();
  for (const { n } of relevant.slice(0, Math.ceil(maxNodes / 2))) picked.set(n.id, n);
  const byId = new Map(all.map((n) => [n.id, n]));
  for (const seed of [...picked.keys()]) {
    for (const e of edges) {
      if (picked.size >= maxNodes) break;
      const other = e.fromNode === seed ? e.toNode : e.toNode === seed ? e.fromNode : null;
      if (other && !picked.has(other) && byId.has(other)) picked.set(other, byId.get(other)!);
    }
  }
  for (const { n } of relevant) {
    if (picked.size >= maxNodes) break;
    picked.set(n.id, n);
  }

  const nodes = [...picked.values()];
  const ids = new Set(nodes.map((n) => n.id));
  return { nodes, edges: edges.filter((e) => ids.has(e.fromNode) && ids.has(e.toNode)) };
}

export async function nodesByRefs(db: Db, refs: string[]): Promise<ContextNode[]> {
  if (!refs.length) return [];
  return db.select().from(schema.contextNodes).where(inArray(schema.contextNodes.ref, refs));
}

/** Compact text rendering for prompts / tool results. */
export function renderSubgraph(g: Subgraph): string {
  const lines = g.nodes.map((n) => `- [${n.kind}] ${n.id}: ${n.label}${n.ref ? ` (ref ${n.ref})` : ''} ${JSON.stringify(n.detail)}`);
  const rels = g.edges.map((e) => `- ${e.fromNode} --${e.relation}--> ${e.toNode}`);
  return `Nodes:\n${lines.join('\n') || '- (none)'}\nEdges:\n${rels.join('\n') || '- (none)'}`;
}

// ─── Self-healing write-back ───────────────────────────────────────────────

/**
 * After a human approves a fix, record it as a `resolution` node that `explains` the exception
 * it resolved (and points at the ERP rows involved). Future tickets with similar wording retrieve
 * this node, so the agent sees "this has happened before, here is what fixed it".
 */
export async function writeResolution(
  db: Db,
  input: { ticketId: number; runId: number; rootCauseTag: string; summary: string; fix: unknown; entities: string[] },
): Promise<string> {
  const id = `RES-${input.ticketId}-${input.runId}`;
  await db.insert(schema.contextNodes).values({
    id,
    kind: 'resolution',
    label: `Resolved ticket #${input.ticketId}: ${input.summary}`,
    ref: input.entities[0] ?? null,
    detail: { root_cause_tag: input.rootCauseTag, fix: input.fix, entities: input.entities, run_id: input.runId },
  });
  // Link to the exception node(s) carrying the same root-cause tag.
  const exceptions = (await db.select().from(schema.contextNodes).where(eq(schema.contextNodes.kind, 'exception'))).filter(
    (n) => (n.detail as { root_cause_tag?: string }).root_cause_tag === input.rootCauseTag,
  );
  if (exceptions.length) {
    await db.insert(schema.contextEdges).values(exceptions.map((e) => ({ fromNode: id, toNode: e.id, relation: 'explains' })));
  }
  return id;
}

export async function removeNode(db: Db, id: string): Promise<void> {
  await db.delete(schema.contextEdges).where(or(eq(schema.contextEdges.fromNode, id), eq(schema.contextEdges.toNode, id)));
  await db.delete(schema.contextNodes).where(eq(schema.contextNodes.id, id));
}
