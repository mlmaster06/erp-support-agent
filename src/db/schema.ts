import { boolean, integer, jsonb, numeric, pgTable, real, serial, text, timestamp } from 'drizzle-orm/pg-core';

// ─── Simulated SAP-like ERP ────────────────────────────────────────────────

export const erpPricingRules = pgTable('erp_pricing_rules', {
  id: text('id').primaryKey(), // e.g. PR-101
  customerTier: text('customer_tier').notNull(), // STANDARD | GOLD
  product: text('product').notNull(),
  price: numeric('price', { mode: 'number' }).notNull(),
  overridesRuleId: text('overrides_rule_id'),
  active: boolean('active').notNull().default(true),
});

export const erpWarehouses = pgTable('erp_warehouses', {
  id: text('id').primaryKey(), // WH-A
  name: text('name').notNull(),
  allocationStrategy: text('allocation_strategy').notNull(), // FIFO | PRIORITY
  note: text('note'),
});

export const erpOrders = pgTable('erp_orders', {
  id: text('id').primaryKey(), // ORD-3001
  customerTier: text('customer_tier').notNull(),
  // v1 extension of the spec model: the product on the order, so pricing can be cross-referenced.
  product: text('product').notNull(),
  warehouseId: text('warehouse_id').notNull(),
  status: text('status').notNull(), // open | allocated | blocked
  blockedReason: text('blocked_reason'),
});

export const erpGrns = pgTable('erp_grns', {
  id: text('id').primaryKey(), // GRN-5001
  orderId: text('order_id').notNull(),
  material: text('material').notNull(),
  movementType: text('movement_type').notNull(), // '101' (GR to unrestricted) | '103' (GR to blocked stock)
  qty: integer('qty').notNull(),
  status: text('status').notNull(), // posted | blocked_stock
});

// ─── Context graph ("exception intelligence") ─────────────────────────────

export const contextNodes = pgTable('context_nodes', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(), // rule | config | process | exception | resolution
  label: text('label').notNull(),
  detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
  ref: text('ref'), // id of an ERP row this node describes (nullable)
});

export const contextEdges = pgTable('context_edges', {
  id: serial('id').primaryKey(),
  fromNode: text('from_node').notNull(),
  toNode: text('to_node').notNull(),
  relation: text('relation').notNull(), // overrides | depends_on | differs_from_standard | explains
});

// ─── Tickets, agent runs, audit ───────────────────────────────────────────

export const tickets = pgTable('tickets', {
  id: serial('id').primaryKey(),
  source: text('source').notNull().default('internal'), // internal | jira
  externalKey: text('external_key'),
  title: text('title').notNull(),
  body: text('body').notNull(),
  // open | diagnosing | awaiting_approval | escalated | resolved | rejected
  status: text('status').notNull().default('open'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export type TraceStepRow = { step: number; type: 'thought' | 'tool_call' | 'tool_result' | 'conclusion'; content: string };

export const agentRuns = pgTable('agent_runs', {
  id: serial('id').primaryKey(),
  ticketId: integer('ticket_id').notNull(),
  status: text('status').notNull().default('running'), // running | completed | failed
  modelUsed: text('model_used').notNull(),
  reasoningTrace: jsonb('reasoning_trace').$type<TraceStepRow[]>().notNull().default([]),
  diagnosis: jsonb('diagnosis'),
  proposedFix: jsonb('proposed_fix'),
  impactPreview: jsonb('impact_preview'),
  confidence: real('confidence'),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const auditLog = pgTable('audit_log', {
  id: serial('id').primaryKey(),
  ticketId: integer('ticket_id').notNull(),
  runId: integer('run_id').notNull(),
  action: text('action').notNull(), // applied | rejected | rolled_back
  before: jsonb('before'),
  after: jsonb('after'),
  actor: text('actor').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export type Ticket = typeof tickets.$inferSelect;
export type AgentRunRow = typeof agentRuns.$inferSelect;
export type AuditRow = typeof auditLog.$inferSelect;
export type ContextNode = typeof contextNodes.$inferSelect;
export type ContextEdge = typeof contextEdges.$inferSelect;
