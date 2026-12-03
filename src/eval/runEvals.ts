/**
 * `npm run eval` — run the agent over eval/dataset.json and print a scorecard.
 *
 * Runs against an isolated, freshly seeded PGlite DB (.data/pglite-eval) through the stdio MCP
 * server, so results are reproducible and never touched by demo approvals in the UI.
 *
 * With MOCK_LLM=true this is only a plumbing smoke test (the mock knows the planted patterns).
 * The meaningful number comes from MOCK_LLM=false + an API key.
 *
 * Flags: --only E07   run a single case
 */
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { z } from 'zod';
import { config } from '../config';
import { schema } from '../db/client';
import { seedDatabase } from '../db/seed';
import { connectMcp, runAgent } from '../agent/agent';
import { getLlm, modelRouter } from '../agent/llm';
import { EVAL_RESULT_FILE, type EvalSummary } from '../server/service';
import { EvalCase, scoreCase, summarize, type CaseResult } from './score';

const EVAL_DB_DIR = path.join(process.cwd(), '.data', 'pglite-eval');

async function seedEvalDb() {
  fs.rmSync(EVAL_DB_DIR, { recursive: true, force: true });
  fs.mkdirSync(EVAL_DB_DIR, { recursive: true });
  const client = new PGlite(EVAL_DB_DIR);
  await seedDatabase(drizzle(client, { schema }), { withTickets: false });
  await client.close();
}

const pad = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s.padEnd(n));

async function main() {
  const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : undefined;
  const all = z.array(EvalCase).parse(JSON.parse(fs.readFileSync(path.join(process.cwd(), 'src', 'eval', 'dataset.json'), 'utf8')));
  const cases = only ? all.filter((c) => c.id === only) : all;

  const llm = getLlm();
  const mode = llm.name === 'mock' ? 'mock' : `${llm.name} (${config.modelSimple} / ${config.modelComplex})`;
  console.log(`\nERP Support Agent eval · ${cases.length} cases · LLM: ${mode}`);
  if (llm.name === 'mock') {
    console.log('\x1b[33m⚠  MOCK_LLM=true — this is a harness smoke test, NOT an accuracy measurement.\x1b[0m');
    console.log('\x1b[33m   Set MOCK_LLM=false and add an API key in .env for a real score.\x1b[0m');
  }

  await seedEvalDb();
  const mcp = await connectMcp('stdio', { PGLITE_DIR: EVAL_DB_DIR, DATABASE_URL: '' });

  const results: CaseResult[] = [];
  try {
    for (const c of cases) {
      const t0 = Date.now();
      try {
        const r = await runAgent({ title: c.title, body: c.body }, { mcp, llm, route: modelRouter(c) });
        results.push({ ...scoreCase(c, r), ms: Date.now() - t0 });
      } catch (e) {
        results.push({ case: c, outcome: 'wrong', predicted: 'ERROR', confidence: 0, note: e instanceof Error ? e.message : String(e), ms: Date.now() - t0 });
      }
      const r = results[results.length - 1];
      process.stdout.write(r.outcome === 'correct' ? '.' : r.outcome === 'escalated' ? 'e' : 'x');
    }
  } finally {
    await mcp.close().catch(() => {});
  }
  console.log('\n');

  const icon = { correct: '\x1b[32m✔\x1b[0m', escalated: '\x1b[33m↑\x1b[0m', wrong: '\x1b[31m✘\x1b[0m' };
  console.log(`   ${pad('id', 5)}${pad('expected', 31)}${pad('predicted', 31)}${pad('conf', 6)}${pad('ms', 7)}note`);
  for (const r of results) {
    console.log(
      `${icon[r.outcome]}  ${pad(r.case.id, 5)}${pad(r.case.expected_root_cause_tag, 31)}${pad(r.predicted, 31)}${pad(r.confidence.toFixed(2), 6)}${pad(String(r.ms), 7)}${r.note}`,
    );
  }

  const s = summarize(results);
  const pct = (s.accuracy * 100).toFixed(1);
  console.log('\n── Scorecard ──────────────────────────────');
  console.log(`resolved correctly   ${s.correct}/${s.total}  (incl. correct escalations)`);
  console.log(`escalated (safe miss) ${s.escalated}`);
  console.log(`wrong                ${s.wrong}`);
  console.log(`accuracy             ${pct}%   threshold ${(config.evalThreshold * 100).toFixed(0)}%${llm.name === 'mock' ? '   [mock smoke test]' : ''}`);

  if (!only) {
    const summary: EvalSummary = { accuracy: s.accuracy, correct: s.correct, total: s.total, mode, ranAt: new Date().toISOString() };
    fs.mkdirSync(path.dirname(EVAL_RESULT_FILE), { recursive: true });
    fs.writeFileSync(EVAL_RESULT_FILE, JSON.stringify(summary, null, 2));
  }

  if (s.accuracy < config.evalThreshold) {
    console.log(`\n\x1b[31mBelow threshold — exiting with code 1.\x1b[0m`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
