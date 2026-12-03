import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle as drizzlePglite, type PgliteDatabase } from 'drizzle-orm/pglite';
import { drizzle as drizzleNodePg } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { config } from '../config';
import * as schema from './schema';

/**
 * One Drizzle handle over either PGlite (default: Postgres-in-WASM, on disk, no server) or a
 * real Postgres when DATABASE_URL is set. Both speak the same Postgres dialect, so the rest of
 * the code doesn't care. (Typed as the PGlite flavour; the node-postgres API is identical.)
 */
export type Db = PgliteDatabase<typeof schema>;

type Handle = { db: Db; close: () => Promise<void> };
const g = globalThis as unknown as { __erpSupportAgentDb?: Promise<Handle> };

/**
 * PGlite is a single-process database: two processes opening the same data dir will corrupt it.
 * A tiny pid lockfile turns that into a clear error message instead.
 */
function acquireLock(dir: string) {
  const lock = path.join(dir, '.erp-support-agent.lock');
  if (fs.existsSync(lock)) {
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    let alive = false;
    if (pid && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
    }
    if (alive) {
      throw new Error(
        `The PGlite database at ${dir} is in use by another process (pid ${pid}). ` +
          `PGlite is single-process: stop the other process (e.g. \`npm run dev\`) and retry, ` +
          `or set DATABASE_URL to use a real Postgres.`,
      );
    }
  }
  fs.writeFileSync(lock, String(process.pid));
  const release = () => {
    try {
      if (fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === String(process.pid)) fs.unlinkSync(lock);
    } catch {
      /* ignore */
    }
  };
  process.once('exit', release);
  return release;
}

async function open(): Promise<Handle> {
  if (config.databaseUrl) {
    const pool = new pg.Pool({ connectionString: config.databaseUrl });
    const db = drizzleNodePg(pool, { schema }) as unknown as Db;
    return { db, close: () => pool.end() };
  }
  fs.mkdirSync(config.pgliteDir, { recursive: true });
  const release = acquireLock(config.pgliteDir);
  const client = new PGlite(config.pgliteDir);
  await client.waitReady;
  const db = drizzlePglite(client, { schema });
  return {
    db,
    close: async () => {
      await client.close();
      release();
    },
  };
}

/** Process-wide singleton (survives Next.js hot reloads via globalThis). */
export async function getDb(): Promise<Db> {
  if (!g.__erpSupportAgentDb) {
    g.__erpSupportAgentDb = open();
    g.__erpSupportAgentDb.catch(() => (g.__erpSupportAgentDb = undefined));
  }
  return (await g.__erpSupportAgentDb).db;
}

export async function closeDb(): Promise<void> {
  const h = g.__erpSupportAgentDb;
  g.__erpSupportAgentDb = undefined;
  if (h) await (await h).close();
}

export { schema };
