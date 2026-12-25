import type { createFinServer } from "../src/server";

// Simulate the test user's ACP clicks. Fin's separate approval for a real action stays pending.
export function answerToolPermissions(fin: ReturnType<typeof createFinServer>, tools: string[]) {
  const titles = new Set(tools.map(name => "Manta 실행 승인: " + name));
  return setInterval(() => {
    for (const a of fin.db.listApprovals()) {
      if (a.status !== "pending" || !a.details.mantaPermission) continue;
      void fin.agent.resolveApproval(a.id, titles.has(a.title) ? "approved" : "rejected");
    }
  }, 10);
}
