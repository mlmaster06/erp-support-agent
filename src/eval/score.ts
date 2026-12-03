import { z } from 'zod';
import { RootCauseTag, type AgentRunResult } from '../agent/types';

export const EvalCase = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  expected_root_cause_tag: RootCauseTag,
  /** Optional: fields the proposed fix must match (kind + target ids), so "right tag, wrong row" isn't counted as correct. */
  expected_fix: z.record(z.string(), z.string()).optional(),
});
export type EvalCase = z.infer<typeof EvalCase>;

/**
 * - correct:   right root cause (and right target rows), or correctly escalated
 * - escalated: escalated a ticket that had a known root cause (a safe miss)
 * - wrong:     proposed the wrong fix, or a fix where it should have escalated (the dangerous kind)
 */
export type Outcome = 'correct' | 'escalated' | 'wrong';
export type CaseResult = { case: EvalCase; outcome: Outcome; predicted: string; confidence: number; note: string; ms: number };

export function scoreCase(c: EvalCase, r: AgentRunResult): Omit<CaseResult, 'ms'> {
  const predicted = r.diagnosis.root_cause_tag;
  const base = { case: c, predicted, confidence: r.confidence };
  if (predicted === 'escalate') {
    return c.expected_root_cause_tag === 'escalate'
      ? { ...base, outcome: 'correct', note: 'correctly escalated' }
      : { ...base, outcome: 'escalated', note: 'escalated a resolvable ticket' };
  }
  if (predicted !== c.expected_root_cause_tag) {
    return { ...base, outcome: 'wrong', note: c.expected_root_cause_tag === 'escalate' ? 'proposed a fix instead of escalating' : 'wrong root cause' };
  }
  const fix = r.proposedFix as Record<string, unknown>;
  const mismatch = Object.entries(c.expected_fix ?? {}).find(([k, v]) => fix[k] !== v);
  if (mismatch) return { ...base, outcome: 'wrong', note: `right cause, wrong target (${mismatch[0]}=${String(fix[mismatch[0]])}, expected ${mismatch[1]})` };
  return { ...base, outcome: 'correct', note: '' };
}

export function summarize(results: CaseResult[]) {
  const n = (o: Outcome) => results.filter((r) => r.outcome === o).length;
  const correct = n('correct');
  return { total: results.length, correct, escalated: n('escalated'), wrong: n('wrong'), accuracy: results.length ? correct / results.length : 0 };
}
