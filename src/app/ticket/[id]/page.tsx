'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@/server/trpc';
import type { Diagnosis, ImpactPreview, ProposedFix, TraceStep } from '@/agent/types';
import { trpc, usePoll } from '@/lib/trpcClient';
import { Badge, ErrorNote, fmtVal } from '../../components';

type Detail = inferRouterOutputs<AppRouter>['getTicket'];
type Run = Detail['runs'][number];
type Audit = Detail['audit'][number];

const STEP_STYLE: Record<TraceStep['type'], string> = {
  thought: 'border-sky-300 bg-sky-50',
  tool_call: 'border-amber-300 bg-amber-50',
  tool_result: 'border-slate-200 bg-slate-50 text-slate-600',
  conclusion: 'border-emerald-400 bg-emerald-50 font-medium',
};

function Trace({ run }: { run: Run }) {
  const end = useRef<HTMLDivElement>(null);
  const steps = run.reasoningTrace;
  useEffect(() => {
    if (run.status === 'running') end.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [steps.length, run.status]);
  return (
    <div className="space-y-1.5">
      {steps.map((s) => (
        <div key={s.step} className={`rounded-md border-l-4 px-3 py-1.5 text-sm ${STEP_STYLE[s.type]}`}>
          <div className="flex gap-2">
            <span className="w-24 shrink-0 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              {s.step}. {s.type.replace('_', ' ')}
            </span>
            {s.type === 'tool_result' || s.type === 'tool_call' ? (
              <pre className="max-h-48 flex-1 overflow-auto whitespace-pre-wrap break-all">{s.content}</pre>
            ) : (
              <span className="flex-1 whitespace-pre-wrap">{s.content}</span>
            )}
          </div>
        </div>
      ))}
      {run.status === 'running' && <div className="animate-pulse text-sm text-sky-700">agent is working…</div>}
      {run.status === 'failed' && <ErrorNote error={`Run failed: ${run.error}`} />}
      <div ref={end} />
    </div>
  );
}

function ApprovalGate({ run, canDecide, onDone }: { run: Run; canDecide: boolean; onDone: () => Promise<void> }) {
  const d = run.diagnosis as Diagnosis;
  const fix = run.proposedFix as ProposedFix;
  const impact = run.impactPreview as ImpactPreview;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const conf = run.confidence ?? 0;
  const escalated = fix.kind === 'none';

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setErr(undefined);
    try {
      await fn();
      await onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`card space-y-4 ${canDecide ? 'ring-2 ring-amber-300' : ''}`}>
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">{escalated ? 'Escalated to a human' : 'Approval gate'}</h2>
        <div className="flex items-center gap-2 text-xs text-slate-500">
          model <code>{run.modelUsed}</code>
        </div>
      </div>

      <div>
        <div className="label">Diagnosis</div>
        <div className="mt-1 flex items-center gap-2">
          <Badge value={d.root_cause_tag} />
          <div className="flex items-center gap-2 text-xs text-slate-600">
            confidence
            <div className="h-2 w-28 overflow-hidden rounded bg-slate-200">
              <div className={`h-full ${conf >= 0.8 ? 'bg-emerald-500' : conf >= 0.5 ? 'bg-amber-500' : 'bg-rose-500'}`} style={{ width: `${conf * 100}%` }} />
            </div>
            {conf.toFixed(2)}
          </div>
        </div>
        <p className="mt-2 text-sm">{d.summary}</p>
        {d.evidence.length > 0 && (
          <ul className="mt-2 list-disc space-y-0.5 pl-5 text-sm text-slate-700">
            {d.evidence.map((e, i) => (
              <li key={i}>{e}</li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <div className="label">Proposed fix (structured)</div>
        <pre className="mt-1 rounded bg-slate-900 px-3 py-2 text-slate-100">{JSON.stringify(fix, null, 2)}</pre>
      </div>

      <div>
        <div className="label flex items-center gap-2">
          Impact preview <Badge value={impact.risk} />
        </div>
        {impact.changes.length > 0 ? (
          <table className="mt-1 w-full text-sm">
            <thead className="text-left text-xs text-slate-500">
              <tr>
                <th className="py-1 font-medium">table</th>
                <th className="py-1 font-medium">row</th>
                <th className="py-1 font-medium">field</th>
                <th className="py-1 font-medium">before → after</th>
              </tr>
            </thead>
            <tbody>
              {impact.changes.map((c, i) => (
                <tr key={i} className="border-t border-slate-100">
                  <td className="py-1 font-mono text-xs">{c.table}</td>
                  <td className="py-1 font-mono text-xs">{c.id}</td>
                  <td className="py-1 font-mono text-xs">{c.field}</td>
                  <td className="py-1 font-mono text-xs">
                    <span className="text-rose-700 line-through">{fmtVal(c.from)}</span> → <span className="text-emerald-700">{fmtVal(c.to)}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="mt-1 text-sm text-slate-500">No ERP changes.</p>
        )}
        <ul className="mt-2 space-y-0.5 text-sm text-slate-700">
          {impact.downstream.map((x, i) => (
            <li key={i}>↳ {x}</li>
          ))}
        </ul>
        <p className="mt-2 text-sm">
          <span className="font-medium">If approved:</span> exactly the changes above are applied, the resolution is written to the context graph
          {fix.kind !== 'none' ? ', and the audit log records before/after for rollback.' : '.'}
        </p>
        <p className="text-sm">
          <span className="font-medium">If rejected:</span> {impact.if_rejected}
        </p>
      </div>

      <ErrorNote error={err} />
      {canDecide && !escalated && (
        <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
          <button className="btn-approve" disabled={busy} onClick={() => act(() => trpc.approveFix.mutate({ runId: run.id }))}>
            ✓ Approve &amp; apply
          </button>
          {rejecting ? (
            <>
              <input
                className="flex-1 rounded-md border border-slate-300 px-2 py-1 text-sm"
                placeholder="Reason (optional)"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
              <button className="btn-reject" disabled={busy} onClick={() => act(() => trpc.rejectFix.mutate({ runId: run.id, reason: reason || undefined }))}>
                Confirm reject
              </button>
              <button className="btn-ghost" onClick={() => setRejecting(false)}>
                Cancel
              </button>
            </>
          ) : (
            <button className="btn-reject" disabled={busy} onClick={() => setRejecting(true)}>
              ✗ Reject
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function AuditLog({ audit, onDone }: { audit: Audit[]; onDone: () => Promise<void> }) {
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState<number>();
  if (!audit.length) return null;
  return (
    <div className="card space-y-2">
      <h2 className="font-semibold">Audit log</h2>
      <ErrorNote error={err} />
      {audit.map((a) => {
        const changes = ((a.after as { changes?: { table: string; id: string; after: Record<string, unknown> }[] })?.changes ?? []) as {
          table: string;
          id: string;
          after?: Record<string, unknown>;
          before?: Record<string, unknown>;
        }[];
        return (
          <div key={a.id} className="rounded-md border border-slate-200 p-2 text-sm">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-slate-400">#{a.id}</span>
                <Badge value={a.action} />
                <span className="text-slate-600">
                  run {a.runId} · by {a.actor} · {new Date(a.createdAt).toLocaleString()}
                </span>
                {a.rolledBack && <span className="text-xs text-slate-500">(rolled back)</span>}
              </div>
              {a.action === 'applied' && !a.rolledBack && (
                <button
                  className="btn-ghost"
                  disabled={busy === a.id}
                  onClick={async () => {
                    setBusy(a.id);
                    setErr(undefined);
                    try {
                      await trpc.rollback.mutate({ auditId: a.id });
                      await onDone();
                    } catch (e) {
                      setErr(e instanceof Error ? e.message : String(e));
                    } finally {
                      setBusy(undefined);
                    }
                  }}
                >
                  ↺ Roll back
                </button>
              )}
            </div>
            {a.action !== 'rejected' && (
              <details className="mt-1">
                <summary className="cursor-pointer text-xs text-slate-500">before / after</summary>
                <div className="mt-1 grid gap-2 md:grid-cols-2">
                  <pre className="overflow-auto rounded bg-slate-50 p-2">{JSON.stringify(a.before, null, 2)}</pre>
                  <pre className="overflow-auto rounded bg-slate-50 p-2">{JSON.stringify(a.after, null, 2)}</pre>
                </div>
              </details>
            )}
            {a.action === 'rejected' && (a.after as { reason?: string })?.reason && (
              <div className="mt-1 text-xs text-slate-600">Reason: {(a.after as { reason?: string }).reason}</div>
            )}
            {a.action === 'applied' && (a.after as { graph_node_id?: string })?.graph_node_id && (
              <div className="mt-1 text-xs text-slate-500">
                Context graph write-back: <code>{(a.after as { graph_node_id?: string }).graph_node_id}</code> ({changes.length} row(s) changed)
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export default function TicketPage() {
  const { id } = useParams<{ id: string }>();
  const ticketId = Number(id);
  const [fast, setFast] = useState(false);
  const detail = usePoll(() => trpc.getTicket.query({ id: ticketId }), fast ? 700 : 4000, [ticketId]);
  const [err, setErr] = useState<string>();
  const [starting, setStarting] = useState(false);

  const d = detail.data;
  const latest = d?.runs[0];
  const running = d?.ticket.status === 'diagnosing' || latest?.status === 'running';
  useEffect(() => setFast(Boolean(running)), [running]);

  if (!d) return <div className="text-sm text-slate-500">{detail.error ? <ErrorNote error={detail.error} /> : 'Loading…'}</div>;
  const t = d.ticket;
  const canRun = !running && t.status !== 'resolved';

  return (
    <div className="space-y-4">
      <Link href="/" className="text-sm text-slate-500 hover:underline">
        ← all tickets
      </Link>
      <div className="card">
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-xs text-slate-500">
              #{t.id} · {t.source}
              {t.externalKey ? ` · ${t.externalKey}` : ''} · <Badge value={t.status} />
            </div>
            <h1 className="mt-1 text-lg font-semibold">{t.title}</h1>
            <p className="mt-1 text-sm text-slate-700">{t.body}</p>
          </div>
          <button
            className="btn-primary shrink-0"
            disabled={!canRun || starting}
            onClick={async () => {
              setStarting(true);
              setErr(undefined);
              try {
                await trpc.runAgent.mutate({ ticketId });
                setFast(true);
                await detail.refresh();
              } catch (e) {
                setErr(e instanceof Error ? e.message : String(e));
              } finally {
                setStarting(false);
              }
            }}
          >
            {running ? 'Running…' : latest ? '↻ Re-run agent' : '▶ Run agent'}
          </button>
        </div>
        {t.status === 'resolved' && <p className="mt-2 text-xs text-slate-500">Resolved. Roll back the applied fix to re-open and re-run.</p>}
        <ErrorNote error={err} />
      </div>

      {latest ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="card">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="font-semibold">Reasoning trace · run {latest.id}</h2>
              <Badge value={latest.status} />
            </div>
            <Trace run={latest} />
          </div>
          <div className="space-y-4">
            {latest.status === 'completed' && latest.diagnosis ? (
              <ApprovalGate run={latest} canDecide={t.status === 'awaiting_approval'} onDone={detail.refresh} />
            ) : (
              <div className="card text-sm text-slate-500">The approval gate appears when the agent finishes.</div>
            )}
            <AuditLog audit={d.audit} onDone={detail.refresh} />
          </div>
        </div>
      ) : (
        <div className="card text-sm text-slate-500">No agent runs yet. Click “Run agent”.</div>
      )}

      {d.runs.length > 1 && (
        <div className="card">
          <h2 className="mb-2 font-semibold">Resolution history</h2>
          <div className="space-y-1">
            {d.runs.slice(1).map((r) => (
              <details key={r.id} className="rounded border border-slate-200 p-2 text-sm">
                <summary className="cursor-pointer">
                  run {r.id} · {new Date(r.createdAt).toLocaleString()} · <Badge value={r.status} />{' '}
                  {(r.diagnosis as Diagnosis | null)?.root_cause_tag && <Badge value={(r.diagnosis as Diagnosis).root_cause_tag} />}{' '}
                  {r.confidence != null && <span className="text-slate-500">conf {r.confidence.toFixed(2)}</span>}
                </summary>
                <div className="mt-2">
                  <Trace run={r} />
                </div>
              </details>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
