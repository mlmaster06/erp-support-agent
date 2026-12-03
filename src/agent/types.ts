import { z } from 'zod';

/**
 * Every LLM output is parsed through these schemas before it can reach the DB or UI.
 * The fix is *structured* — a discriminated union of the concrete changes this ERP supports —
 * never free text that something downstream would have to interpret.
 */

export const RootCauseTag = z.enum([
  'grn_wrong_movement_type',
  'warehouse_allocation_mismatch',
  'pricing_override_not_applied',
  'escalate', // insufficient info / no anomaly found → hand to a human
]);
export type RootCauseTag = z.infer<typeof RootCauseTag>;

export const Diagnosis = z.object({
  root_cause_tag: RootCauseTag,
  summary: z.string().min(1).describe('One or two sentences: what is wrong and why.'),
  evidence: z.array(z.string()).describe('Concrete facts from tool results that support the diagnosis.'),
  affected_entities: z.array(z.string()).describe('ERP ids involved, e.g. ORD-3001, GRN-5001.'),
});
export type Diagnosis = z.infer<typeof Diagnosis>;

export const ProposedFix = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('correct_grn'),
    grn_id: z.string(),
    movement_type: z.literal('101'),
  }),
  z.object({
    kind: z.literal('reroute_order_warehouse'),
    order_id: z.string(),
    warehouse_id: z.string(),
  }),
  z.object({
    kind: z.literal('activate_pricing_override'),
    rule_id: z.string(),
  }),
  // TODO(stretch): WRICEF/ABAP — { kind: 'generate_abap_enhancement', object, spec } producing a reviewable
  // code draft (not a data change) that goes through the same approval gate.
  z.object({
    kind: z.literal('none'),
    reason: z.string(),
  }),
]);
export type ProposedFix = z.infer<typeof ProposedFix>;

export const FieldChange = z.object({
  table: z.string(),
  id: z.string(),
  field: z.string(),
  from: z.unknown(),
  to: z.unknown(),
});

export const ImpactPreview = z.object({
  changes: z.array(FieldChange),
  downstream: z.array(z.string()),
  if_rejected: z.string(),
  risk: z.enum(['low', 'medium', 'high']),
});
export type ImpactPreview = z.infer<typeof ImpactPreview>;

/** What the model must submit at the end of its loop (via the submit_diagnosis tool). */
export const FinalAnswer = z.object({
  diagnosis: Diagnosis,
  proposed_fix: ProposedFix,
  confidence: z.number().min(0).max(1),
});
export type FinalAnswer = z.infer<typeof FinalAnswer>;

export const TraceStep = z.object({
  step: z.number().int(),
  type: z.enum(['thought', 'tool_call', 'tool_result', 'conclusion']),
  content: z.string(),
});
export type TraceStep = z.infer<typeof TraceStep>;

export const AgentRunResult = z.object({
  modelUsed: z.string(),
  trace: z.array(TraceStep),
  diagnosis: Diagnosis,
  proposedFix: ProposedFix,
  impactPreview: ImpactPreview,
  confidence: z.number().min(0).max(1),
});
export type AgentRunResult = z.infer<typeof AgentRunResult>;
