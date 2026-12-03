import type { Metadata } from 'next';
import Link from 'next/link';
import './globals.css';

export const metadata: Metadata = {
  title: 'ERP Support Agent',
  description: 'A miniature autonomous ERP-maintenance agent with a human approval gate (independent demo).',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="border-b border-slate-200 bg-white">
          <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3">
            <Link href="/" className="flex items-baseline gap-2">
              <span className="text-lg font-bold">ERP Support Agent</span>
              <span className="text-xs text-slate-500">ticket → context graph → diagnosis → human gate → fix → self-heal</span>
            </Link>
            <span className="text-xs text-slate-400">independent demo · simulated ERP</span>
          </div>
        </header>
        <main className="mx-auto max-w-6xl px-4 py-6">{children}</main>
      </body>
    </html>
  );
}
