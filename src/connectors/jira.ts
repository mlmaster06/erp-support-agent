import { config, jiraIsReal } from '../config';

/**
 * Jira connector. Same interface in both modes so the UI/CLI don't care:
 *  - simulated (default, no JIRA_* env): canned Jira-shaped payloads; postResolution() only logs.
 *  - real (JIRA_BASE_URL + JIRA_EMAIL + JIRA_TOKEN set): Jira Cloud REST API v3.
 */
export type JiraTicket = { key: string; title: string; body: string; mode: 'simulated' | 'real' };

const SIMULATED: Record<string, { summary: string; description: string }> = {
  'ERP-142': {
    summary: 'Goods receipt GRN-5003 posted but stock not usable',
    description:
      'Warehouse team posted goods receipt GRN-5003 for order ORD-3003 this morning. The order is still blocked with "inventory not allocated". Customer is waiting.',
  },
  'ERP-143': {
    summary: 'GOLD order ORD-1004 stuck at Chennai DC',
    description: 'Order ORD-1004 for a GOLD tier customer failed allocation at WH-C. Please check.',
  },
  'ERP-144': {
    summary: 'GOLD customer charged standard price for BOLT-Z',
    description: 'On order ORD-2003 the GOLD customer was quoted 5 for BOLT-Z instead of the contract price 4.',
  },
};

export const simulatedJiraKeys = Object.keys(SIMULATED);

function authHeader() {
  return 'Basic ' + Buffer.from(`${config.jira.email}:${config.jira.token}`).toString('base64');
}

/** Flatten Atlassian Document Format to plain text (enough for ticket bodies). */
function adfToText(node: unknown): string {
  if (!node || typeof node !== 'object') return typeof node === 'string' ? node : '';
  const n = node as { type?: string; text?: string; content?: unknown[] };
  if (n.type === 'text') return n.text ?? '';
  const inner = (n.content ?? []).map(adfToText).join('');
  return n.type === 'paragraph' ? inner + '\n' : inner;
}

export async function fetchTicket(key: string): Promise<JiraTicket> {
  if (!jiraIsReal()) {
    const t = SIMULATED[key];
    if (!t) throw new Error(`Simulated Jira has no issue ${key}. Try one of: ${simulatedJiraKeys.join(', ')}`);
    return { key, title: t.summary, body: t.description, mode: 'simulated' };
  }
  const res = await fetch(`${config.jira.baseUrl}/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,description`, {
    headers: { Authorization: authHeader(), Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Jira fetch ${key} failed: ${res.status} ${await res.text()}`);
  const json = (await res.json()) as { key: string; fields: { summary: string; description: unknown } };
  return { key: json.key, title: json.fields.summary, body: adfToText(json.fields.description).trim(), mode: 'real' };
}

export async function postResolution(key: string, text: string): Promise<{ mode: 'simulated' | 'real'; posted: string }> {
  if (!jiraIsReal()) {
    console.log(`[jira:simulated] would post comment on ${key}:\n${text}`);
    return { mode: 'simulated', posted: text };
  }
  const res = await fetch(`${config.jira.baseUrl}/rest/api/3/issue/${encodeURIComponent(key)}/comment`, {
    method: 'POST',
    headers: { Authorization: authHeader(), Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
    }),
  });
  if (!res.ok) throw new Error(`Jira comment on ${key} failed: ${res.status} ${await res.text()}`);
  return { mode: 'real', posted: text };
}
