/** @type {import('next').NextConfig} */
const nextConfig = {
  // PGlite (WASM Postgres) and the MCP SDK must be loaded by Node at runtime, not bundled.
  serverExternalPackages: ['@electric-sql/pglite', '@modelcontextprotocol/sdk', 'pg'],
};
export default nextConfig;
