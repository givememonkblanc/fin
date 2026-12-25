import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFinServer } from "../src/server/index";
import type { Assignment } from "../src/shared/types";

async function sandbox(fn: (ctx: ReturnType<typeof setup>) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "fin-work-"));
  const ctx = setup(dir);
  try {
    await fn(ctx);
  } finally {
    await ctx.fin.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}
function setup(dataDir: string) {
  const requests: string[] = [];
  const start = () =>
    createFinServer({
      port: 0,
      host: "127.0.0.1",
      dataDir,
      startHeartbeat: false,
      startTelegram: false,
      startWatchers: false,
      plannerOverride: async ({ prompt }) => {
        requests.push(prompt);
        if (prompt === "fail") throw Error("deliberate error");
        return { thought: "", tool: "finish", args: {}, reply: "검토할 결과" };
      },
    });
  let fin = start();
  const post = async (data: object, suffix = "") =>
    fetch(fin.url + "/api/assignments" + suffix, {
      method: "POST",
      headers: { Authorization: "Bearer " + fin.token, "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
  const create = async (data: object) => {
    const response = await post(data);
    expect(response.status).toBe(201);
    return ((await response.json()) as { task: Assignment }).task;
  };
  return {
    get fin() {
      return fin;
    },
    requests,
    post,
    create,
    async restart() {
      await fin.stop();
      fin = start();
    },
  };
}
const spec = () => ({
  goal: "정리 부탁해",
  repeat: "once",
  requestId: crypto.randomUUID(),
  dueAt: Date.now() + 60000,
});
async function settled(ctx: ReturnType<typeof setup>, id: string) {
  for (let i = 0; i < 100; i++) {
    const task = ctx.fin.db.assignment(id)!;
    if (task.state !== "running") return task;
    await Bun.sleep(10);
  }
  throw Error("Still running");
}

test("one goal, one private thread and no duplicate delivery after retries or restart", () =>
  sandbox(async (c) => {
    const data = { ...spec(), dueAt: null };
    const task = await c.create(data);
    expect((await c.post(data)).status).toBe(200);
    expect((await c.post({ ...data, goal: "다른 요청" })).status).toBe(409);
    expect((await settled(c, task.threadId)).reason).toBe("reply");
    await c.restart();
    c.fin.assignments.tick();
    expect(c.requests).toEqual([data.goal]);
    expect(c.fin.db.listMessages(task.threadId).map((m) => m.role)).toEqual(["user", "assistant"]);
    for (let i = 0; i < 52; i++) c.fin.agent.ensureThread();
    const res = await fetch(c.fin.url + "/api/bootstrap?threadId=" + task.threadId, {
      headers: { Authorization: "Bearer " + c.fin.token },
    });
    const snapshot = (await res.json()) as { messages: Record<string, unknown[]> };
    expect(snapshot.messages[task.threadId]).toHaveLength(2);
  }));

test("pause survives restart, stale controls fail, recurrence stops on user steering", () =>
  sandbox(async (c) => {
    const task = await c.create({ ...spec(), repeat: "daily" });
    const path = "/" + task.threadId;
    expect((await c.post({ revision: 1, action: "pause" }, path)).ok).toBe(true);
    await c.restart();
    expect((await c.post({ revision: 1, action: "resume" }, path)).status).toBe(409);
    expect((await c.post({ revision: 2, action: "resume" }, path)).ok).toBe(true);
    c.fin.db.updateAssignment(c.fin.db.assignment(task.threadId)!, "scheduled", undefined, Date.now() - 100);
    c.fin.assignments.tick();
    c.fin.assignments.tick();
    const saved = await settled(c, task.threadId);
    expect(saved.state).toBe("scheduled");
    expect(saved.dueAt).toBeGreaterThan(Date.now() + 86000000);
    expect(c.requests.length).toBe(1);
    await c.fin.agent.handleUserPrompt(task.threadId, "변경 사항이 있어");
    expect(c.fin.db.assignment(task.threadId)?.state).toBe("paused");
  }));

test("uncertain outcomes, missed windows and pending approvals never trigger silent retries", () =>
  sandbox(async (c) => {
    const a = await c.create(spec()),
      b = await c.create(spec()),
      d = await c.create(spec());
    c.fin.db.updateAssignment(a, "running");
    c.fin.db.updateAssignment(b, "scheduled", undefined, Date.now() - 3600000);
    c.fin.db.updateAssignment(d, "scheduled", undefined, Date.now() - 1);
    c.fin.db.upsertApproval({
      threadId: d.threadId,
      id: "pending",
      status: "pending",
      category: "payment",
      title: "test",
      summary: "test",
      details: {},
      createdAt: Date.now(),
    });
    await c.restart();
    c.fin.assignments.tick();
    expect([a, b, d].map((task) => c.fin.db.assignment(task.threadId)?.reason)).toEqual([
      "interrupted",
      "overdue",
      "approval",
    ]);
    expect(c.requests.length).toBe(0);
    const failed = await c.create({ ...spec(), goal: "fail", dueAt: null, repeat: "weekly" });
    expect((await settled(c, failed.threadId)).reason).toBe("error");
    expect((await c.post({ revision: 2, action: "finish" }, "/" + d.threadId)).status).toBe(409);
  }));

test("protected assignment API rejects invalid schedules and redacts vault credentials before storage", () =>
  sandbox(async (c) => {
    const key = crypto.randomUUID();
    c.fin.db.saveVault({ mantaHubToken: key });
    expect((await fetch(c.fin.url + "/api/assignments", { method: "POST" })).status).toBe(401);
    expect((await c.post({ ...spec(), dueAt: -1 })).status).toBe(400);
    expect((await c.post({ ...spec(), repeat: "minute" })).status).toBe(400);
    const task = await c.create({ ...spec(), goal: "token " + key });
    expect(task.goal).not.toContain(key);
    expect(c.fin.db.getThread(task.threadId)?.title).not.toContain(key);
  }));

test("a due assignment runs without a browser, while paused work stays dormant", () =>
  sandbox(async (c) => {
    const task = await c.create(spec());
    const paused = await c.create(spec());
    c.fin.db.updateAssignment(task, "scheduled", undefined, Date.now() - 1);
    c.fin.db.updateAssignment(paused, "paused", undefined, Date.now() - 1);
    c.fin.assignments.start();
    expect((await settled(c, task.threadId)).reason).toBe("reply");
    expect(c.requests.length).toBe(1);
    expect(c.fin.db.assignment(paused.threadId)?.runs).toBe(0);
    expect((await c.post({ revision: 2, action: "finish" }, "/" + paused.threadId)).ok).toBe(true);
    expect((await c.post({ revision: 3, action: "now" }, "/" + paused.threadId)).status).toBe(409);
  }));
