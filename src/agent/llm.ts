import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { config } from '../config';
import { SUBMIT_TOOL } from './prompts';
import type { FinalAnswer, ProposedFix, RootCauseTag } from './types';

/**
 * One provider-neutral interface over Anthropic, OpenAI and a deterministic MOCK.
 * A session owns its provider-native message history (so e.g. Anthropic thinking blocks are
 * passed back untouched); the agent loop only sees turns and tool calls.
 */

export type ToolSpec = { name: string; description: string; inputSchema: Record<string, unknown> };
export type ToolCall = { id: string; name: string; args: unknown };
export type ToolResultIn = { id: string; content: string; isError?: boolean };
export type LlmTurn = { thought?: string; toolCalls: ToolCall[]; stop: 'tool_use' | 'end_turn' | 'refusal' | 'max_tokens' };
export type SessionInput = { text?: string; toolResults?: ToolResultIn[] };

export interface LlmSession {
  send(input: SessionInput): Promise<LlmTurn>;
}
export interface Llm {
  name: string;
  startSession(opts: { model: string; system: string; tools: ToolSpec[] }): LlmSession;
}

// ─── Model routing ─────────────────────────────────────────────────────────

export type Route = { tier: 'simple' | 'complex'; model: string; reason: string };

/**
 * Cheap model for simple, single-entity tickets; stronger model for cross-system ones
 * (goods receipt ↔ inventory ↔ order is the classic multi-hop case).
 */
export function modelRouter(ticket: { title: string; body: string }): Route {
  const text = `${ticket.title}\n${ticket.body}`;
  const entityKinds = new Set((text.match(/\b(ORD|GRN|WH|PR)-[A-Z0-9]+\b/gi) ?? []).map((m) => m.split('-')[0].toUpperCase()));
  const crossSystem = /\b(grn|goods receipt|inventory|movement type|stock)\b/i.test(text);
  const reasons: string[] = [];
  if (crossSystem) reasons.push('cross-system keywords (goods receipt/inventory)');
  if (entityKinds.size >= 2) reasons.push(`${entityKinds.size} entity types referenced`);
  if (ticket.body.length > 400) reasons.push('long ticket body');
  return reasons.length
    ? { tier: 'complex', model: config.modelComplex, reason: reasons.join(', ') }
    : { tier: 'simple', model: config.modelSimple, reason: 'short, single-entity ticket' };
}

export function getLlm(): Llm {
  if (config.mockLlm) return mockLlm;
  if (config.llmProvider === 'openai') {
    if (!config.openaiApiKey) throw new Error('MOCK_LLM=false with LLM_PROVIDER=openai requires OPENAI_API_KEY');
    return openAiLlm();
  }
  // The Anthropic SDK also resolves `ant auth login` profiles etc., so a missing env key isn't fatal here.
  return anthropicLlm();
}

// ─── Anthropic ─────────────────────────────────────────────────────────────

function anthropicLlm(): Llm {
  const client = new Anthropic(config.anthropicApiKey ? { apiKey: config.anthropicApiKey } : {});
  return {
    name: 'anthropic',
    startSession({ model, system, tools }) {
      const messages: Anthropic.Beta.BetaMessageParam[] = [];
      const toolDefs = tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
      }));
      // Server-side refusal fallback is supported on the current Sonnet/Opus models.
      const supportsFallback = /^claude-(sonnet-5-5|opus-5-5|opus-5|fable-5)/.test(model);
      return {
        async send(input) {
          const content: Anthropic.Beta.BetaContentBlockParam[] = [
            ...(input.toolResults ?? []).map(
              (r): Anthropic.Beta.BetaToolResultBlockParam => ({
                type: 'tool_result',
                tool_use_id: r.id,
                content: r.content,
                is_error: r.isError,
              }),
            ),
            ...(input.text ? [{ type: 'text' as const, text: input.text }] : []),
          ];
          messages.push({ role: 'user', content });
          const res = await client.beta.messages.create({
            model,
            max_tokens: 16000,
            system,
            tools: toolDefs,
            messages,
            output_config: { effort: 'medium' },
            ...(supportsFallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
          });
          // Append the full content (incl. thinking blocks) so the next turn continues correctly.
          messages.push({ role: 'assistant', content: res.content as Anthropic.Beta.BetaContentBlockParam[] });
          const thought = res.content
            .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
            .map((b) => b.text)
            .join('\n')
            .trim();
          const toolCalls = res.content
            .filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use')
            .map((b) => ({ id: b.id, name: b.name, args: b.input }));
          const stop =
            res.stop_reason === 'refusal' ? 'refusal' : res.stop_reason === 'max_tokens' ? 'max_tokens' : toolCalls.length ? 'tool_use' : 'end_turn';
          return { thought: thought || undefined, toolCalls, stop };
        },
      };
    },
  };
}

// ─── OpenAI ────────────────────────────────────────────────────────────────

function openAiLlm(): Llm {
  const client = new OpenAI({ apiKey: config.openaiApiKey });
  return {
    name: 'openai',
    startSession({ model, system, tools }) {
      const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [{ role: 'system', content: system }];
      const toolDefs: OpenAI.Chat.ChatCompletionTool[] = tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.inputSchema },
      }));
      return {
        async send(input) {
          for (const r of input.toolResults ?? []) messages.push({ role: 'tool', tool_call_id: r.id, content: r.content });
          if (input.text) messages.push({ role: 'user', content: input.text });
          const res = await client.chat.completions.create({ model, messages, tools: toolDefs });
          const msg = res.choices[0].message;
          messages.push(msg as OpenAI.Chat.ChatCompletionMessageParam);
          const toolCalls = (msg.tool_calls ?? []).flatMap((c) => {
            if (c.type !== 'function') return [];
            let args: unknown;
            try {
              args = JSON.parse(c.function.arguments || '{}');
            } catch {
              args = { __invalid_json: c.function.arguments };
            }
            return [{ id: c.id, name: c.function.name, args }];
          });
          const fr = res.choices[0].finish_reason;
          return {
            thought: msg.content ?? undefined,
            toolCalls,
            stop: fr === 'length' ? 'max_tokens' : fr === 'content_filter' ? 'refusal' : toolCalls.length ? 'tool_use' : 'end_turn',
          };
        },
      };
    },
  };
}

// ─── MOCK: deterministic, keyless reasoning ────────────────────────────────

/**
 * Not a canned answer table: a small rule-based investigator that drives the *same* loop as a
 * real model — it reads the ticket, calls MCP tools, and reasons over what they return. That
 * keeps the whole pipeline (routing, MCP, Zod validation, impact preview, approval) exercised
 * offline. It knows the three planted exception patterns and escalates everything else.
 */
type MockCall = ToolCall & { result?: any; isError?: boolean };

class MockSession implements LlmSession {
  private ticket = '';
  private context = '';
  private calls: MockCall[] = [];
  private pending?: Omit<FinalAnswer, 'confidence'> & { confidence: number };
  private n = 0;

  async send(input: SessionInput): Promise<LlmTurn> {
    if (input.text && !this.ticket) {
      this.ticket = input.text.match(/<ticket>([\s\S]*?)<\/ticket>/)?.[1] ?? input.text;
      this.context = input.text.match(/<context_graph>([\s\S]*?)<\/context_graph>/)?.[1] ?? '';
    }
    for (const r of input.toolResults ?? []) {
      const c = this.calls.find((x) => x.id === r.id);
      if (c) {
        c.isError = r.isError;
        try {
          c.result = JSON.parse(r.content);
        } catch {
          c.result = r.content;
        }
      }
    }
    return this.decide();
  }

  private call(name: string, args: unknown, thought: string): LlmTurn {
    const c = { id: `mock_${++this.n}`, name, args };
    this.calls.push(c);
    return { thought, toolCalls: [c], stop: 'tool_use' };
  }

  private submit(answer: FinalAnswer, thought: string): LlmTurn {
    return this.call(SUBMIT_TOOL, answer, thought);
  }

  private escalate(reason: string, evidence: string[] = [], entities: string[] = []): LlmTurn {
    return this.submit(
      {
        diagnosis: { root_cause_tag: 'escalate', summary: reason, evidence, affected_entities: entities },
        proposed_fix: { kind: 'none', reason },
        confidence: 0.35,
      },
      `I can't identify a safe, specific fix: ${reason} Escalating to a human rather than guessing.`,
    );
  }

  private propose(tag: RootCauseTag, summary: string, evidence: string[], entities: string[], fix: ProposedFix, confidence: number, thought: string) {
    const prior = this.priorResolution(tag);
    if (prior) {
      evidence.push(`Context graph has a past resolution for the same pattern (${prior}).`);
      confidence = Math.min(0.98, confidence + 0.04);
    }
    this.pending = { diagnosis: { root_cause_tag: tag, summary, evidence, affected_entities: entities }, proposed_fix: fix, confidence };
    return this.call('propose_fix', { fix }, thought + ' Checking the fix with propose_fix before submitting.');
  }

  private priorResolution(tag: string): string | undefined {
    const line = this.context.split('\n').find((l) => l.includes('[resolution]') && l.includes(tag));
    return line?.match(/(RES-[\w-]+)/)?.[1];
  }

  private decide(): LlmTurn {
    const text = this.ticket;
    const orderId = text.match(/\bORD-\d+\b/i)?.[0].toUpperCase();
    const grnId = text.match(/\bGRN-\d+\b/i)?.[0].toUpperCase();
    const product = text.match(/\b[A-Z]{3,}-[A-Z]\b/)?.[0];
    const mentionsPrice = /\b(price|pricing|priced|charged|quoted|contract price)\b/i.test(text);
    const last = this.calls[this.calls.length - 1];

    if (!last) {
      const prior = this.context.includes('[resolution]') ? ' The context graph also contains a past resolution that may match.' : '';
      if (orderId)
        return this.call('trace_cross_system', { order_id: orderId }, `The ticket names order ${orderId}. I'll trace it across GRNs, warehouse and pricing.${prior}`);
      if (grnId) return this.call('query_erp', { entity: 'grn', id: grnId }, `The ticket names goods receipt ${grnId} but no order. I'll look up the GRN first.${prior}`);
      if (product && mentionsPrice)
        return this.call('query_erp', { entity: 'pricing_rules_for_product', id: product }, `Pricing complaint about ${product}; I'll read its pricing rules.`);
      return this.escalate('The ticket does not reference any order, goods receipt or product I can look up.');
    }

    if (last.isError) return this.escalate(`A tool call failed: ${String(last.result)}`);

    if (last.name === 'query_erp' && last.result?.entity === 'grn') {
      if (!last.result.found) return this.escalate(`Goods receipt ${grnId} does not exist in the ERP.`, [], grnId ? [grnId] : []);
      const oid = last.result.data.orderId as string;
      return this.call('trace_cross_system', { order_id: oid }, `${grnId} belongs to order ${oid}. Tracing that order end to end.`);
    }

    if (last.name === 'query_erp' && last.result?.entity === 'pricing_rules_for_product') {
      if (!last.result.found) return this.escalate(`No pricing rules exist for ${product}.`);
      const tier = /\bgold\b/i.test(text) ? 'GOLD' : undefined;
      if (!tier) return this.escalate('The pricing complaint does not say which customer tier is affected.');
      return this.analysePricing(last.result.data, tier, [product!]);
    }

    if (last.name === 'trace_cross_system') return this.analyseTrace(last.result, mentionsPrice);

    if (last.name === 'propose_fix') {
      if (!last.result?.valid || !this.pending) return this.escalate(`The candidate fix was rejected by validation: ${last.result?.error}`);
      const p = this.pending;
      const changes = (last.result.impact?.changes ?? []).length;
      return this.submit(p, `propose_fix validated the fix (${changes} field change(s), risk ${last.result.impact?.risk}). Submitting for human approval.`);
    }

    return this.escalate('Investigation ended without a clear finding.');
  }

  private analyseTrace(t: any, mentionsPrice: boolean): LlmTurn {
    if (!t?.found) return this.escalate(`Order ${t?.order_id} does not exist in the ERP.`, [], t?.order_id ? [t.order_id] : []);
    const o = t.order;
    const blocked = o.status === 'blocked';

    const bad = (t.grns as any[]).find((g) => g.movementType === '103');
    if (blocked && bad) {
      return this.propose(
        'grn_wrong_movement_type',
        `Goods receipt ${bad.id} for order ${o.id} was posted with movement type 103 (GR into blocked stock) instead of 101, so the received stock is not usable and allocation fails.`,
        [
          `Order ${o.id} status=${o.status}, blocked_reason="${o.blockedReason}"`,
          `${bad.id}: material ${bad.material}, qty ${bad.qty}, movement_type=103, status=${bad.status}`,
          'Context graph: standard goods receipt is movement type 101 → unrestricted stock (P-GR-STD); 103 → blocked stock (C-MVT-103).',
        ],
        [o.id, bad.id],
        { kind: 'correct_grn', grn_id: bad.id, movement_type: '101' },
        0.93,
        `Cross-reference: ${o.id} is blocked and its goods receipt ${bad.id} has movement type 103, which the context graph marks as blocked stock. That explains "inventory not allocated".`,
      );
    }

    const wh = t.warehouse;
    if (blocked && /allocation/i.test(o.blockedReason ?? '') && o.customerTier === 'GOLD' && wh?.allocationStrategy !== 'PRIORITY') {
      const fromGraph = this.context.match(/"applies_to_warehouses":\["([\w-]+)"/)?.[1];
      const target = fromGraph ?? (t.all_warehouses as any[]).find((w) => w.allocationStrategy === 'PRIORITY')?.id;
      if (!target) return this.escalate('No warehouse supports the GOLD priority override.', [], [o.id]);
      return this.propose(
        'warehouse_allocation_mismatch',
        `GOLD order ${o.id} is routed to ${wh.id}, which allocates ${wh.allocationStrategy}; the GOLD priority override exists only in ${target}, so allocation fails.`,
        [
          `Order ${o.id}: tier GOLD, warehouse ${wh.id} (${wh.allocationStrategy}), blocked_reason="${o.blockedReason}"`,
          `Context graph exception E-GOLD-PRIO: GOLD priority override enabled only in ${target}.`,
        ],
        [o.id, wh.id, target],
        { kind: 'reroute_order_warehouse', order_id: o.id, warehouse_id: target },
        0.86,
        `${o.id} is a GOLD order in a ${wh.allocationStrategy} warehouse. The context graph says the GOLD priority override only exists in ${target} — this is a company-specific difference from standard allocation.`,
      );
    }

    if (mentionsPrice) return this.analysePricing(t.pricing_rules, o.customerTier, [o.id]);

    return this.escalate(`Order ${o.id} looks healthy (status ${o.status}, no anomalous GRNs or routing).`, [`Order ${o.id} status=${o.status}`], [o.id]);
  }

  private analysePricing(rules: any[], tier: string, entities: string[]): LlmTurn {
    const override = rules.find((r) => r.customerTier === tier && r.overridesRuleId);
    if (!override) return this.escalate(`There is no ${tier} pricing override for this product.`, [], entities);
    if (override.active) return this.escalate(`The ${tier} override ${override.id} is already active; the price data looks correct.`, [], [...entities, override.id]);
    const base = rules.find((r) => r.id === override.overridesRuleId);
    return this.propose(
      'pricing_override_not_applied',
      `The ${tier} price rule ${override.id} (${override.price}) that overrides ${override.overridesRuleId} (${base?.price}) is inactive, so ${tier} customers get the standard price.`,
      [
        `${override.id}: tier ${tier}, product ${override.product}, price ${override.price}, overrides ${override.overridesRuleId}, active=false`,
        `${base?.id}: STANDARD price ${base?.price}, active=${base?.active}`,
      ],
      [...entities, override.id],
      { kind: 'activate_pricing_override', rule_id: override.id },
      0.9,
      `Pricing rules show an override ${override.id} for ${tier} that is inactive, so the standard rule wins.`,
    );
  }
}

export const mockLlm: Llm = {
  name: 'mock',
  startSession: () => new MockSession(),
};
