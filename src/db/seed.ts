import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sql } from 'drizzle-orm';
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator';
import { closeDb, getDb, schema, type Db } from './client';
import { config } from '../config';
import { fetchTicket } from '../connectors/jira';

/**
 * The simulated ERP. Three planted exceptions (the demo scenarios) plus variations used by the
 * eval set, and healthy "control" rows so the agent has to actually look rather than guess.
 */
export const SEED = {
  warehouses: [
    { id: 'WH-A', name: 'Pune DC', allocationStrategy: 'FIFO', note: 'Standard FIFO allocation' },
    { id: 'WH-B', name: 'Bengaluru DC', allocationStrategy: 'PRIORITY', note: 'Priority allocation; GOLD priority override enabled' },
    { id: 'WH-C', name: 'Chennai DC', allocationStrategy: 'FIFO', note: 'Standard FIFO allocation' },
  ],
  pricingRules: [
    { id: 'PR-100', customerTier: 'STANDARD', product: 'WIDGET-X', price: 120, overridesRuleId: null, active: true },
    // Planted exception #2: the GOLD override exists but is inactive, so GOLD customers see 120.
    { id: 'PR-101', customerTier: 'GOLD', product: 'WIDGET-X', price: 100, overridesRuleId: 'PR-100', active: false },
    { id: 'PR-200', customerTier: 'STANDARD', product: 'GADGET-Y', price: 80, overridesRuleId: null, active: true },
    { id: 'PR-201', customerTier: 'GOLD', product: 'GADGET-Y', price: 70, overridesRuleId: 'PR-200', active: true },
    { id: 'PR-300', customerTier: 'STANDARD', product: 'BOLT-Z', price: 5, overridesRuleId: null, active: true },
    { id: 'PR-301', customerTier: 'GOLD', product: 'BOLT-Z', price: 4, overridesRuleId: 'PR-300', active: false },
  ],
  orders: [
    // Planted exception #1: GOLD order routed to a FIFO warehouse; the GOLD priority override only exists in WH-B.
    { id: 'ORD-1001', customerTier: 'GOLD', product: 'GADGET-Y', warehouseId: 'WH-A', status: 'blocked', blockedReason: 'allocation failed: no priority slot for GOLD order' },
    { id: 'ORD-1002', customerTier: 'GOLD', product: 'GADGET-Y', warehouseId: 'WH-B', status: 'allocated', blockedReason: null },
    { id: 'ORD-1003', customerTier: 'STANDARD', product: 'WIDGET-X', warehouseId: 'WH-A', status: 'allocated', blockedReason: null },
    { id: 'ORD-1004', customerTier: 'GOLD', product: 'GADGET-Y', warehouseId: 'WH-C', status: 'blocked', blockedReason: 'allocation failed: no priority slot for GOLD order' },
    { id: 'ORD-2001', customerTier: 'GOLD', product: 'WIDGET-X', warehouseId: 'WH-B', status: 'open', blockedReason: null },
    { id: 'ORD-2002', customerTier: 'GOLD', product: 'GADGET-Y', warehouseId: 'WH-B', status: 'open', blockedReason: null },
    { id: 'ORD-2003', customerTier: 'GOLD', product: 'BOLT-Z', warehouseId: 'WH-B', status: 'open', blockedReason: null },
    // Planted exception #3 (flagship): GRN posted with movement type 103 → stock is blocked → order can't allocate.
    { id: 'ORD-3001', customerTier: 'STANDARD', product: 'WIDGET-X', warehouseId: 'WH-A', status: 'blocked', blockedReason: 'inventory not allocated' },
    { id: 'ORD-3002', customerTier: 'STANDARD', product: 'GADGET-Y', warehouseId: 'WH-A', status: 'allocated', blockedReason: null },
    { id: 'ORD-3003', customerTier: 'STANDARD', product: 'WIDGET-X', warehouseId: 'WH-B', status: 'blocked', blockedReason: 'inventory not allocated' },
    { id: 'ORD-3004', customerTier: 'STANDARD', product: 'GADGET-Y', warehouseId: 'WH-C', status: 'blocked', blockedReason: 'inventory not allocated' },
  ],
  grns: [
    { id: 'GRN-5001', orderId: 'ORD-3001', material: 'WIDGET-X', movementType: '103', qty: 50, status: 'blocked_stock' },
    { id: 'GRN-5002', orderId: 'ORD-3002', material: 'GADGET-Y', movementType: '101', qty: 20, status: 'posted' },
    { id: 'GRN-5003', orderId: 'ORD-3003', material: 'WIDGET-X', movementType: '103', qty: 15, status: 'blocked_stock' },
    { id: 'GRN-5004', orderId: 'ORD-3004', material: 'GADGET-Y', movementType: '103', qty: 30, status: 'blocked_stock' },
  ],
};

/** The company-specific "exception intelligence": how this ERP differs from the standard. */
export const GRAPH = {
  nodes: [
    // Goods receipt
    { id: 'P-GR-STD', kind: 'process', label: 'Standard goods receipt: movement type 101 posts to unrestricted stock', ref: null, detail: { movement_type: '101', effect: 'stock usable for allocation' } },
    { id: 'C-MVT-103', kind: 'config', label: 'Movement type 103: goods receipt into blocked stock (requires 105 release)', ref: null, detail: { movement_type: '103', effect: 'stock not usable for allocation' } },
    { id: 'E-GRN-103', kind: 'exception', label: 'GRN posted with movement type 103 leaves order inventory not allocated', ref: null, detail: { symptom: 'inventory not allocated / order blocked after goods receipt', expected_movement_type: '101', fix_kind: 'correct_grn', root_cause_tag: 'grn_wrong_movement_type' } },
    { id: 'P-ALLOC', kind: 'process', label: 'Order allocation requires unrestricted stock in the order warehouse', ref: null, detail: {} },
    // Warehouse allocation
    { id: 'R-ALLOC-STD', kind: 'rule', label: 'Standard warehouse allocation strategy: FIFO', ref: null, detail: { strategy: 'FIFO' } },
    { id: 'C-WH-A', kind: 'config', label: 'WH-A Pune DC allocates FIFO', ref: 'WH-A', detail: { strategy: 'FIFO' } },
    { id: 'C-WH-B', kind: 'config', label: 'WH-B Bengaluru DC allocates PRIORITY', ref: 'WH-B', detail: { strategy: 'PRIORITY' } },
    { id: 'C-WH-C', kind: 'config', label: 'WH-C Chennai DC allocates FIFO', ref: 'WH-C', detail: { strategy: 'FIFO' } },
    { id: 'E-GOLD-PRIO', kind: 'exception', label: 'GOLD priority override: enabled only in warehouse WH-B', ref: 'WH-B', detail: { tier: 'GOLD', applies_to_warehouses: ['WH-B'], symptom: 'GOLD order allocation failed in a FIFO warehouse', fix_kind: 'reroute_order_warehouse', root_cause_tag: 'warehouse_allocation_mismatch' } },
    // Pricing
    { id: 'P-PRICING', kind: 'process', label: 'Standard pricing: tier-specific rule wins over STANDARD price when active', ref: null, detail: {} },
    { id: 'E-PRICE-OVR', kind: 'exception', label: 'GOLD tier price override only applies when the override rule is active', ref: null, detail: { symptom: 'wrong price shown / GOLD customer charged standard price', fix_kind: 'activate_pricing_override', root_cause_tag: 'pricing_override_not_applied' } },
    { id: 'R-PR-100', kind: 'rule', label: 'WIDGET-X STANDARD price 120', ref: 'PR-100', detail: { product: 'WIDGET-X' } },
    { id: 'R-PR-101', kind: 'rule', label: 'WIDGET-X GOLD price 100 overrides PR-100', ref: 'PR-101', detail: { product: 'WIDGET-X', tier: 'GOLD' } },
    { id: 'R-PR-200', kind: 'rule', label: 'GADGET-Y STANDARD price 80', ref: 'PR-200', detail: { product: 'GADGET-Y' } },
    { id: 'R-PR-201', kind: 'rule', label: 'GADGET-Y GOLD price 70 overrides PR-200', ref: 'PR-201', detail: { product: 'GADGET-Y', tier: 'GOLD' } },
    { id: 'R-PR-300', kind: 'rule', label: 'BOLT-Z STANDARD price 5', ref: 'PR-300', detail: { product: 'BOLT-Z' } },
    { id: 'R-PR-301', kind: 'rule', label: 'BOLT-Z GOLD price 4 overrides PR-300', ref: 'PR-301', detail: { product: 'BOLT-Z', tier: 'GOLD' } },
  ],
  edges: [
    { fromNode: 'E-GRN-103', toNode: 'P-GR-STD', relation: 'differs_from_standard' },
    { fromNode: 'E-GRN-103', toNode: 'C-MVT-103', relation: 'depends_on' },
    { fromNode: 'P-ALLOC', toNode: 'P-GR-STD', relation: 'depends_on' },
    { fromNode: 'E-GOLD-PRIO', toNode: 'R-ALLOC-STD', relation: 'differs_from_standard' },
    { fromNode: 'E-GOLD-PRIO', toNode: 'C-WH-B', relation: 'depends_on' },
    { fromNode: 'C-WH-A', toNode: 'R-ALLOC-STD', relation: 'depends_on' },
    { fromNode: 'C-WH-C', toNode: 'R-ALLOC-STD', relation: 'depends_on' },
    { fromNode: 'E-PRICE-OVR', toNode: 'P-PRICING', relation: 'differs_from_standard' },
    { fromNode: 'R-PR-101', toNode: 'R-PR-100', relation: 'overrides' },
    { fromNode: 'R-PR-201', toNode: 'R-PR-200', relation: 'overrides' },
    { fromNode: 'R-PR-301', toNode: 'R-PR-300', relation: 'overrides' },
    { fromNode: 'R-PR-101', toNode: 'E-PRICE-OVR', relation: 'depends_on' },
  ],
};

const DEMO_TICKETS = [
  {
    title: 'Order ORD-3001 blocked — inventory not allocated',
    body: "Sales order ORD-3001 has been stuck since the goods receipt was posted yesterday. Status says 'inventory not allocated'. The material WIDGET-X was physically received at WH-A. Please investigate.",
  },
  {
    title: 'GOLD order ORD-1001 failed allocation at WH-A',
    body: "Customer Acme (GOLD tier) order ORD-1001 failed allocation in warehouse WH-A. The same customer's orders shipped from Bengaluru go through fine.",
  },
  {
    title: 'Wrong price shown for WIDGET-X on GOLD order ORD-2001',
    body: 'GOLD customer sees price 120 for WIDGET-X on order ORD-2001, but their contract price is 100.',
  },
];

/** Drop everything and recreate the schema from the Drizzle migrations. */
export async function resetSchema(db: Db) {
  await db.execute(sql`DROP SCHEMA IF EXISTS public CASCADE`);
  await db.execute(sql`DROP SCHEMA IF EXISTS drizzle CASCADE`);
  await db.execute(sql`CREATE SCHEMA public`);
  const migrationsFolder = path.join(process.cwd(), 'drizzle');
  if (config.databaseUrl) {
    const { migrate } = await import('drizzle-orm/node-postgres/migrator');
    await migrate(db as never, { migrationsFolder });
  } else {
    await migratePglite(db, { migrationsFolder });
  }
}

export async function seedDatabase(db: Db, opts: { withTickets?: boolean } = {}) {
  await resetSchema(db);
  await db.insert(schema.erpWarehouses).values(SEED.warehouses);
  await db.insert(schema.erpPricingRules).values(SEED.pricingRules);
  await db.insert(schema.erpOrders).values(SEED.orders);
  await db.insert(schema.erpGrns).values(SEED.grns);
  await db.insert(schema.contextNodes).values(GRAPH.nodes);
  await db.insert(schema.contextEdges).values(GRAPH.edges);

  if (opts.withTickets !== false) {
    await db.insert(schema.tickets).values(DEMO_TICKETS.map((t) => ({ ...t, source: 'internal' })));
    // A ticket ingested through the (simulated) Jira connector.
    const jira = await fetchTicket('ERP-142');
    await db.insert(schema.tickets).values({ source: 'jira', externalKey: jira.key, title: jira.title, body: jira.body });
    await db.insert(schema.tickets).values({
      title: 'Reports feel slow this morning',
      body: 'A few users say the system feels slow today. No order numbers or specifics were given.',
    });
  }
}

// CLI entry: `npm run seed`
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  (async () => {
    const db = await getDb();
    await seedDatabase(db);
    const t = await db.select().from(schema.tickets);
    console.log(`Seeded ${config.databaseUrl ? 'Postgres' : `PGlite at ${config.pgliteDir}`}`);
    console.log(
      `  ERP: ${SEED.warehouses.length} warehouses, ${SEED.pricingRules.length} pricing rules, ${SEED.orders.length} orders, ${SEED.grns.length} GRNs`,
    );
    console.log(`  Context graph: ${GRAPH.nodes.length} nodes, ${GRAPH.edges.length} edges`);
    console.log('  Tickets:');
    for (const x of t) console.log(`    #${x.id} [${x.source}${x.externalKey ? ' ' + x.externalKey : ''}] ${x.title}`);
    await closeDb();
  })().catch(async (e) => {
    console.error(e instanceof Error ? e.message : e);
    await closeDb().catch(() => {});
    process.exit(1);
  });
}
