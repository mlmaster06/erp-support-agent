'use client';

const STATUS: Record<string, string> = {
  open: 'bg-slate-100 text-slate-700',
  diagnosing: 'bg-sky-100 text-sky-800 animate-pulse',
  awaiting_approval: 'bg-amber-100 text-amber-800',
  escalated: 'bg-violet-100 text-violet-800',
  resolved: 'bg-emerald-100 text-emerald-800',
  rejected: 'bg-rose-100 text-rose-800',
  running: 'bg-sky-100 text-sky-800 animate-pulse',
  completed: 'bg-slate-100 text-slate-700',
  failed: 'bg-rose-100 text-rose-800',
  applied: 'bg-emerald-100 text-emerald-800',
  rolled_back: 'bg-slate-200 text-slate-700',
  low: 'bg-emerald-100 text-emerald-800',
  medium: 'bg-amber-100 text-amber-800',
  high: 'bg-rose-100 text-rose-800',
};

export function Badge({ value }: { value: string }) {
  return (
    <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${STATUS[value] ?? 'bg-slate-100 text-slate-700'}`}>
      {value.replace(/_/g, ' ')}
    </span>
  );
}

export function ErrorNote({ error }: { error?: string }) {
  if (!error) return null;
  return <div className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</div>;
}

export const fmtVal = (v: unknown) => (v === null || v === undefined ? '∅' : typeof v === 'string' ? v : JSON.stringify(v));
