'use client';

import Link from 'next/link';
import { useState } from 'react';
import { trpc, usePoll } from '@/lib/trpcClient';
import { Badge, ErrorNote } from './components';

function Tile({ label, value, hint }: { label: string; value: string | number; hint?: string }) {
  return (
    <div className="card">
      <div className="label">{label}</div>
      <div className="mt-1 text-2xl font-semibold">{value}</div>
      {hint && <div className="mt-1 text-xs text-slate-500">{hint}</div>}
    </div>
  );
}

export default function Dashboard() {
  const tickets = usePoll(() => trpc.listTickets.query(), 2000);
  const stats = usePoll(() => trpc.stats.query(), 2000);
  const jira = usePoll(() => trpc.jiraInfo.query(), null);
  const [jiraKey, setJiraKey] = useState('ERP-143');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string>();
  const [err, setErr] = useState<string>();
  const [confirmReset, setConfirmReset] = useState(false);

  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    setErr(undefined);
    try {
      await fn();
      setMsg(ok);
      await Promise.all([tickets.refresh(), stats.refresh()]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const s = stats.data;
  const ev = s?.eval;
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Tile label="Open tickets" value={s?.open ?? '–'} hint={s ? `${s.escalated} escalated to humans` : undefined} />
        <Tile label="Awaiting approval" value={s?.awaitingApproval ?? '–'} hint="agent proposed, human decides" />
        <Tile label="Resolved" value={s?.resolved ?? '–'} hint={s ? `${s.rejected} rejected` : undefined} />
        <Tile
          label="Eval accuracy"
          value={ev ? `${(ev.accuracy * 100).toFixed(0)}%` : 'n/a'}
          hint={ev ? `${ev.correct}/${ev.total} · ${ev.mode === 'mock' ? 'mock smoke test — not a real score' : ev.mode}` : 'run `npm run eval`'}
        />
      </div>

      <ErrorNote error={err ?? tickets.error ?? stats.error} />
      {msg && !err && <div className="text-sm text-emerald-700">{msg}</div>}

      <div className="card overflow-x-auto p-0">
        <table className="w-full text-sm">
          <thead className="border-b border-slate-200 bg-slate-50 text-left">
            <tr>
              <th className="px-4 py-2 font-medium">#</th>
              <th className="px-4 py-2 font-medium">Ticket</th>
              <th className="px-4 py-2 font-medium">Source</th>
              <th className="px-4 py-2 font-medium">Status</th>
            </tr>
          </thead>
          <tbody>
            {tickets.data?.map((t) => (
              <tr key={t.id} className="border-b border-slate-100 last:border-0 hover:bg-slate-50">
                <td className="px-4 py-2 text-slate-500">{t.id}</td>
                <td className="px-4 py-2">
                  <Link href={`/ticket/${t.id}`} className="font-medium text-slate-900 hover:underline">
                    {t.title}
                  </Link>
                </td>
                <td className="px-4 py-2 text-slate-600">
                  {t.source}
                  {t.externalKey ? ` · ${t.externalKey}` : ''}
                </td>
                <td className="px-4 py-2">
                  <Badge value={t.status} />
                </td>
              </tr>
            ))}
            {tickets.data?.length === 0 && (
              <tr>
                <td colSpan={4} className="px-4 py-6 text-center text-slate-500">
                  No tickets. Run <code>npm run seed</code> or reset the demo.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <div className="card space-y-2">
          <div className="label">Import from Jira ({jira.data?.mode ?? '…'})</div>
          <div className="flex gap-2">
            {jira.data?.mode === 'simulated' ? (
              <select className="rounded-md border border-slate-300 px-2 py-1 text-sm" value={jiraKey} onChange={(e) => setJiraKey(e.target.value)}>
                {jira.data.keys.map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </select>
            ) : (
              <input className="rounded-md border border-slate-300 px-2 py-1 text-sm" value={jiraKey} onChange={(e) => setJiraKey(e.target.value)} placeholder="PROJ-123" />
            )}
            <button className="btn-ghost" disabled={busy} onClick={() => act(() => trpc.importJira.mutate({ key: jiraKey }), `Imported ${jiraKey}`)}>
              Import
            </button>
          </div>
          <p className="text-xs text-slate-500">Resolutions are posted back to the issue as a comment (logged only in simulated mode).</p>
        </div>
        <div className="card space-y-2">
          <div className="label">Demo</div>
          {confirmReset ? (
            <div className="flex items-center gap-2 text-sm">
              <span>Re-seed ERP, graph and tickets? All runs and audit history are wiped.</span>
              <button className="btn-reject" disabled={busy} onClick={() => act(() => trpc.resetDemo.mutate(), 'Demo reset').then(() => setConfirmReset(false))}>
                Yes, reset
              </button>
              <button className="btn-ghost" onClick={() => setConfirmReset(false)}>
                Cancel
              </button>
            </div>
          ) : (
            <button className="btn-ghost" onClick={() => setConfirmReset(true)}>
              Reset demo data…
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
