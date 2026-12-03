import { defineConfig } from 'drizzle-kit';

// Used only to (re)generate SQL migrations from src/db/schema.ts: `npm run db:generate`.
// The seed script applies the generated migrations to PGlite or real Postgres.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
});
