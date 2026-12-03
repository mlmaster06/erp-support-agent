import { z } from 'zod';
import type { Db } from '../db/client';
import { erp, computeImpact, FixValidationError } from '../erp/mockErp';
import { nodesByRefs, renderSubgraph, retrieveSubgraph } from '../graph/contextGraph';
import { ProposedFix } from '../agent/types';

/**
 * The agent's tools. All of them are read-only: `propose_fix` validates a fix and computes its
 * impact preview, but nothing here can write to the ERP. Applying happens only through the
 * human approval gate (src/server/service.ts → approveFix).
 */

const SearchArgs = z.object({
  query: z.string().describe('Keywords: symptoms, entity ids, process names.'),
  max_nodes: z.number().int().min(1).max(12).optional(),
});
const QueryErpArgs = z.object({
  entity: z.enum(['order', 'grn', 'warehouse', 'pricing_rule', 'pricing_rules_for_product']),
  id: z.string().describe('Entity id (ORD-…, GRN-…, WH-…, PR-…) or, for pricing_rules_for_product, a product code like WIDGET-X.'),
});
const TraceArgs = z.object({ order_id: z.string() });
const ProposeArgs = z.object({ fix: ProposedFix });

type ToolDef<A extends z.ZodTypeAny> = {
  name: string;
  description: string;
  args: A;
  run: (db: Db, args: z.infer<A>) => Promise<unknown>;
};
const tool = <A extends z.ZodTypeAny>(t: ToolDef<A>) => t;

export const TOOLS = [
  tool({
    name: 'search_context_graph',
    description:
      'Search the company context graph (rules, configs, processes, known exceptions, past resolutions) for nodes relevant to a query. Returns a small subgraph.',
    args: SearchArgs,
    run: async (db, a) => {
      const g = await retrieveSubgraph(db, a.query, { maxNodes: a.max_nodes ?? 8 });
      return { node_count: g.nodes.length, subgraph: renderSubgraph(g) };
    },
  }),
  tool({
    name: 'query_erp',
    description: 'Read one ERP record (order, GRN, warehouse, pricing rule) or all pricing rules for a product.',
    args: QueryErpArgs,
    run: async (db, a) => {
      const row =
        a.entity === 'order'
          ? await erp.order(db, a.id)
          : a.entity === 'grn'
            ? await erp.grn(db, a.id)
            : a.entity === 'warehouse'
              ? await erp.warehouse(db, a.id)
              : a.entity === 'pricing_rule'
                ? await erp.pricingRule(db, a.id)
                : await erp.pricingRulesForProduct(db, a.id);
      const empty = row === undefined || (Array.isArray(row) && row.length === 0);
      return empty ? { found: false, entity: a.entity, id: a.id } : { found: true, entity: a.entity, data: row };
    },
  }),
  tool({
    name: 'trace_cross_system',
    description:
      'Walk an order across systems: order → goods receipts (GRNs) → warehouse + allocation strategy → pricing rules for its product, plus context-graph nodes attached to those records.',
    args: TraceArgs,
    run: async (db, a) => {
      const order = await erp.order(db, a.order_id);
      if (!order) return { found: false, order_id: a.order_id };
      const [warehouse, grns, pricingRules, allWarehouses] = await Promise.all([
        erp.warehouse(db, order.warehouseId),
        erp.grnsForOrder(db, order.id),
        erp.pricingRulesForProduct(db, order.product),
        erp.warehouses(db),
      ]);
      const refs = [order.id, order.warehouseId, ...grns.map((g) => g.id), ...pricingRules.map((r) => r.id)];
      const context = (await nodesByRefs(db, refs)).map((n) => ({ id: n.id, kind: n.kind, label: n.label, ref: n.ref }));
      return { found: true, order, grns, warehouse, pricing_rules: pricingRules, all_warehouses: allWarehouses, context };
    },
  }),
  tool({
    name: 'propose_fix',
    description:
      'Validate a structured fix against the current ERP state and compute its impact preview (exact rows/fields that would change). Does NOT apply anything.',
    args: ProposeArgs,
    run: async (db, a) => {
      try {
        return { valid: true, fix: a.fix, impact: await computeImpact(db, a.fix) };
      } catch (e) {
        if (e instanceof FixValidationError) return { valid: false, error: e.message };
        throw e;
      }
    },
  }),
] as const;

export type ToolName = (typeof TOOLS)[number]['name'];

/** JSON Schema for each tool's arguments (what MCP `tools/list` advertises). */
export function toolInputSchema(t: (typeof TOOLS)[number]): Record<string, unknown> {
  const { $schema: _s, ...schema } = z.toJSONSchema(t.args, { io: 'input' }) as Record<string, unknown>;
  return schema;
}

export async function runTool(db: Db, name: string, rawArgs: unknown): Promise<unknown> {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`Unknown tool: ${name}`);
  const parsed = t.args.safeParse(rawArgs ?? {});
  if (!parsed.success) throw new Error(`Invalid arguments for ${name}: ${z.prettifyError(parsed.error)}`);
  return (t.run as (db: Db, a: unknown) => Promise<unknown>)(db, parsed.data);
}
