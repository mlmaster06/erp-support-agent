/**
 * tRPC request context. v1 has no auth: every action is attributed to a fixed demo user.
 * TODO(v2): real identity (SSO) + role check so only authorised approvers can pass the gate.
 */
export async function createContext(_opts: { req: Request }) {
  return { actor: 'demo-approver' };
}
export type Context = Awaited<ReturnType<typeof createContext>>;
