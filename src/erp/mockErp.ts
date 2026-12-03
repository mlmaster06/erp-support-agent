import { and, eq } from 'drizzle-orm';
import { schema, type Db } from '../db/client';
import type { ImpactPreview, ProposedFix } from '../agent/types';

/**
 * A simulated SAP-like ERP over four tables. The one important idea here:
 * `planFix()` computes exactly which rows/fields a fix would change. The impact preview shown to
 * the human and the change that `applyFix()` performs are both derived from that same plan, so
 * what you approve is precisely what gets applied.
 */

const TABLES = {
  erp_grns: schema.erpGrns,
  erp_orders: schema.erpOrders,
  erp_warehouses: schema.erpWarehouses,
  erp_pricing_rules: schema.erpPricingRules,
} as const;
export type ErpTable = keyof typeof TABLES;

type Row = Record<string, unknown>;
export type RowChange = { table: ErpTable; id: string; before: Row; after: Row };
export type FixPlan = { changes: RowChange[]; downstream: string[]; risk: ImpactPreview['risk'] };

export class FixValidationError extends Error {}

// TODO(stretch): job-performance optimisation — add an erp_jobs table (runtime history) and a
// scheduled detector that opens tickets on regressions, so the agent finds problems before users do.

// ─── Reads ─────────────────────────────────────────────────────────────────

export const erp = {
  order: async (db: Db, id: string) => (await db.select().from(schema.erpOrders).where(eq(schema.erpOrders.id, id)))[0],
  grn: async (db: Db, id: string) => (await db.select().from(schema.erpGrns).where(eq(schema.erpGrns.id, id)))[0],
  warehouse: async (db: Db, id: string) =>
    (await db.select().from(schema.erpWarehouses).where(eq(schema.erpWarehouses.id, id)))[0],
  pricingRule: async (db: Db, id: string) =>
    (await db.select().from(schema.erpPricingRules).where(eq(schema.erpPricingRules.id, id)))[0],
  warehouses: (db: Db) => db.select().from(schema.erpWarehouses),
  grnsForOrder: (db: Db, orderId: string) => db.select().from(schema.erpGrns).where(eq(schema.erpGrns.orderId, orderId)),
  pricingRulesForProduct: (db: Db, product: string) =>
    db.select().from(schema.erpPricingRules).where(eq(schema.erpPricingRules.product, product)),
  ordersFor: (db: Db, product: string, tier: string) =>
    db
      .select()
      .from(schema.erpOrders)
      .where(and(eq(schema.erpOrders.product, product), eq(schema.erpOrders.customerTier, tier))),
};

// ─── Planning (pure read) ──────────────────────────────────────────────────

export async function planFix(db: Db, fix: ProposedFix): Promise<FixPlan> {
  switch (fix.kind) {
    case 'correct_grn': {
      const grn = await erp.grn(db, fix.grn_id);
      if (!grn) throw new FixValidationError(`GRN ${fix.grn_id} does not exist`);
      if (grn.movementType === fix.movement_type) throw new FixValidationError(`GRN ${grn.id} already has movement type ${grn.movementType}`);
      const changes: RowChange[] = [
        { table: 'erp_grns', id: grn.id, before: { ...grn }, after: { ...grn, movementType: '101', status: 'posted' } },
      ];
      const order = await erp.order(db, grn.orderId);
      const downstream = [
        `${grn.qty} units of ${grn.material} move from blocked stock to unrestricted stock (SAP equivalent: release/repost as movement type 101).`,
      ];
      if (order && order.status === 'blocked' && order.blockedReason?.includes('inventory')) {
        changes.push({ table: 'erp_orders', id: order.id, before: { ...order }, after: { ...order, status: 'allocated', blockedReason: null } });
        downstream.push(`Order ${order.id} is unblocked and allocated from ${order.warehouseId}.`);
      }
      return { changes, downstream, risk: 'low' };
    }
    case 'reroute_order_warehouse': {
      const order = await erp.order(db, fix.order_id);
      if (!order) throw new FixValidationError(`Order ${fix.order_id} does not exist`);
      const target = await erp.warehouse(db, fix.warehouse_id);
      if (!target) throw new FixValidationError(`Warehouse ${fix.warehouse_id} does not exist`);
      if (order.warehouseId === target.id) throw new FixValidationError(`Order ${order.id} is already routed to ${target.id}`);
      return {
        changes: [
          {
            table: 'erp_orders',
            id: order.id,
            before: { ...order },
            after: { ...order, warehouseId: target.id, status: 'allocated', blockedReason: null },
          },
        ],
        downstream: [
          `Order ${order.id} ships from ${target.id} (${target.name}, ${target.allocationStrategy}) instead of ${order.warehouseId}; delivery lead time may change.`,
          `No other orders are re-routed.`,
        ],
        risk: 'medium',
      };
    }
    case 'activate_pricing_override': {
      const rule = await erp.pricingRule(db, fix.rule_id);
      if (!rule) throw new FixValidationError(`Pricing rule ${fix.rule_id} does not exist`);
      if (rule.active) throw new FixValidationError(`Pricing rule ${rule.id} is already active`);
      if (!rule.overridesRuleId) throw new FixValidationError(`Pricing rule ${rule.id} is not an override rule`);
      const affected = (await erp.ordersFor(db, rule.product, rule.customerTier)).filter((o) => o.status !== 'allocated');
      return {
        changes: [{ table: 'erp_pricing_rules', id: rule.id, before: { ...rule }, after: { ...rule, active: true } }],
        downstream: [
          `All ${rule.customerTier} customers are priced ${rule.price} for ${rule.product} (overriding ${rule.overridesRuleId}).`,
          affected.length
            ? `Open ${rule.customerTier} orders re-priced: ${affected.map((o) => o.id).join(', ')}.`
            : `No open orders are currently affected.`,
        ],
        risk: 'medium',
      };
    }
    case 'none':
      return { changes: [], downstream: ['No ERP change proposed — escalated to a human.'], risk: 'low' };
  }
}

/** The human-facing preview: field-level diff + downstream effects + what rejecting means. */
export async function computeImpact(db: Db, fix: ProposedFix): Promise<ImpactPreview> {
  const plan = await planFix(db, fix);
  const changes = plan.changes.flatMap((c) =>
    Object.keys(c.after)
      .filter((k) => c.before[k] !== c.after[k])
      .map((field) => ({ table: c.table, id: c.id, field, from: c.before[field], to: c.after[field] })),
  );
  return {
    changes,
    downstream: plan.downstream,
    if_rejected: 'Nothing changes in the ERP; the ticket is marked rejected and stays with a human.',
    risk: plan.risk,
  };
}

// ─── Writes (only ever called from the approval gate / rollback) ───────────

async function writeRow(db: Db, table: ErpTable, id: string, values: Row) {
  const t = TABLES[table];
  const { id: _omit, ...rest } = values;
  // Loosely typed on purpose: the plan was built from rows of this very table.
  await db.update(t).set(rest as never).where(eq(t.id, id));
}

export async function applyFix(db: Db, fix: ProposedFix): Promise<RowChange[]> {
  const plan = await planFix(db, fix);
  await db.transaction(async (tx) => {
    for (const c of plan.changes) await writeRow(tx as unknown as Db, c.table, c.id, c.after);
  });
  return plan.changes;
}

/** Restore `before` images. Refuses if a row has drifted since the fix was applied. */
export async function restoreRows(db: Db, changes: RowChange[]): Promise<void> {
  for (const c of changes) {
    const t = TABLES[c.table];
    const [current] = (await db.select().from(t).where(eq(t.id, c.id))) as Row[];
    if (!current) throw new FixValidationError(`${c.table} ${c.id} no longer exists`);
    for (const k of Object.keys(c.after)) {
      if (current[k] !== c.after[k]) {
        throw new FixValidationError(
          `Cannot roll back: ${c.table} ${c.id}.${k} changed since the fix was applied (now ${JSON.stringify(current[k])}).`,
        );
      }
    }
  }
  await db.transaction(async (tx) => {
    for (const c of changes) await writeRow(tx as unknown as Db, c.table, c.id, c.before);
  });
}
