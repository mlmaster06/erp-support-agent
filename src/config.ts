import dotenv from 'dotenv';
import path from 'node:path';

dotenv.config({ quiet: true });

const env = process.env;
const bool = (v: string | undefined, dflt: boolean) =>
  v === undefined || v.trim() === '' ? dflt : ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
const str = (v: string | undefined) => (v && v.trim() !== '' ? v.trim() : undefined);

const provider = str(env.LLM_PROVIDER) === 'openai' ? 'openai' : 'anthropic';

export const config = {
  /** Deterministic, keyless reasoning. Default true so the repo runs offline. */
  mockLlm: bool(env.MOCK_LLM, true),
  llmProvider: provider as 'anthropic' | 'openai',
  anthropicApiKey: str(env.ANTHROPIC_API_KEY),
  openaiApiKey: str(env.OPENAI_API_KEY),
  modelSimple: str(env.MODEL_SIMPLE) ?? (provider === 'openai' ? 'gpt-5-mini' : 'claude-haiku-5-5'),
  modelComplex: str(env.MODEL_COMPLEX) ?? (provider === 'openai' ? 'gpt-5' : 'claude-sonnet-5-5'),
  /** Real Postgres if set; otherwise PGlite on disk. */
  databaseUrl: str(env.DATABASE_URL),
  /** PGlite data directory (overridable so the eval harness can use an isolated DB). */
  pgliteDir: str(env.PGLITE_DIR) ?? path.join(process.cwd(), '.data', 'pglite'),
  jira: {
    baseUrl: str(env.JIRA_BASE_URL),
    email: str(env.JIRA_EMAIL),
    token: str(env.JIRA_TOKEN),
  },
  evalThreshold: Number(str(env.EVAL_THRESHOLD) ?? '0.8'),
  otelConsole: bool(env.OTEL_CONSOLE, false),
  maxAgentIterations: 8,
} as const;

export const jiraIsReal = () => Boolean(config.jira.baseUrl && config.jira.email && config.jira.token);
