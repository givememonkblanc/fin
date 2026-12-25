// K4 / E4. Fin has no access to a real phone account or device in this probe.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { actionApprovalMs } from "../src/shared/types";
import { createFinServer, type RunningFinServer } from "../src/server/index";
import { approvalTabs } from "./execution-browser";

process.env.FIN_DISABLE_MANTA = "1";
const challenge = Bun.argv.includes("--challenge");
const smoke = Bun.argv.includes("--smoke");
const child = Bun.argv.includes("--interrupt");
const n = smoke ? 2 : challenge ? 500 : 20;
const observe = smoke ? 100 : challenge ? 60_000 : 30_000;
const root = child ? process.env.FIN_TEST_ROOT! : fs.mkdtempSync(path.join(os.tmpdir(), "fin-dispatch-"));
const manifest = path.join(root, "restart.json");
const modes = ["double", "tabs", "lost", "restart", "pending", "reject", "changed", "replay", "expired", "cancel"] as const;
type Mode = typeof modes[number];
type Trial = { id: string; feature: "phone" | "device"; mode: Mode; expected: number; received: string[] };
const trials = new Map<string, Trial>();
for (const mode of modes.slice(0, challenge ? 10 : 7)) {
  for (let i = 0; i < n; i++) for (const feature of ["phone", "device"] as const) {
    const id = String(80000000 + trials.size);
    const expected = ["double", "tabs", "lost", "restart", "replay"].includes(mode) ? 1 : 0;
    trials.set(id, { id, feature, mode, expected, received: [] });
  }
}
const batch = (mode: Mode) => [...trials.values()].filter(t => t.mode === mode);
const argsFor = (id: string) => ({ nodeId: id, command: { type: "click", x: 4, y: 8, button: "left" } });
const original = globalThis.fetch;
const unexpected: string[] = [];
const receive = (target: string, feature: string, correct: boolean) => {
  const id = target.replace(/^9(?=8\d{7}$)/, "");
  const trial = trials.get(id);
  if (!trial) { unexpected.push("unmatched request"); return; }
  trial.received.push(correct && feature === trial.feature && target === id ? "match" : "wrong");
  return trial;
};

// The mock records the outbound request itself, never the approval response.
globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.startsWith("http://127.0.0.1:")) return original(input, init);
  const phone = url === "https://api.twilio.com/2010-04-01/Accounts/AC_QA/Calls.json";
  const node = url.match(/^https:\/\/hub\.invalid\/api\/devices\/(\d+)\/command$/)?.[1];
  if (!phone && !node) { unexpected.push("unexpected URL"); throw new Error("No external traffic"); }
  const form = new URLSearchParams(String(init?.body));
  const target = node || form.get("To") || "";
  const feature = phone ? "phone" : "device";
  const correct = init?.method === "POST" && (phone ? form.get("Twiml")?.includes("QA") === true
    : init.body === JSON.stringify({action:"click",x:4,y:8,button:"left"}));
  const trial = receive(target, feature, correct);
  if (child) {
    fs.writeSync(1, JSON.stringify({ target, feature, correct }) + "\n");
    return await new Promise<Response>(() => {}); // killed after the parent records all receipts
  }
  if (trial?.mode === "lost") throw new Error("Reply lost after receipt");
  return Response.json(phone ? { sid: "QA" + target, status: "busy" } : { ok: true, output: "ok" });
}, { preconnect: original.preconnect });

function start(name: string) {
  const dataDir = path.join(root, name);
  const fin = createFinServer({
    dataDir, dbPath: path.join(dataDir, "db"), host: "127.0.0.1", token: crypto.randomUUID(), port: 0,
    startWatchers: false, startHeartbeat: false, startTelegram: false,
    plannerOverride: async ({ prompt }) => ({ thought: "", tool: "device_action", args: argsFor(prompt) }),
  });
  fin.db.saveVault({ twilioAccountSid: "AC_QA", twilioAuthToken: "test-only", twilioFromNumber: "80000000" });
  return fin;
}
async function stage(fin: RunningFinServer, t: Trial) {
  if (t.feature === "phone") {
    return fin.calls.requestCall({ calleeName: "QA", phoneNumber: t.id, goal: "QA" }).approval.id;
  }
  const msg = await fin.agent.handleUserPrompt("default", t.id);
  assert(msg.approvalId);
  return msg.approvalId;
}
const configure = (name: string) => {
  const db = start(name);
  db.db.saveVault({ mantaHubUrl: "https://hub.invalid" });
  return db.stop();
};

if (child) {
  await configure("restart");
  const fin = start("restart");
  const ids = [];
  for (const t of batch("restart")) ids.push(await stage(fin, t));
  fs.writeFileSync(manifest, JSON.stringify(ids));
  for (const id of ids) void fin.agent.resolveApproval(id, "approved");
  await new Promise(() => {});
} else {
  const servers: RunningFinServer[] = [];
  try {
    await configure("main");
    const fin = start("main");
    servers.push(fin);
    const tabs = await approvalTabs(root, fin.url, fin.token);
    try {
      for (const mode of ["double", "tabs", "reject"] as const) {
        const rows = batch(mode);
        for (let pos = 0; pos < rows.length; pos += 40) {
          const ids = [];
          for (const t of rows.slice(pos, pos + 40)) ids.push(await stage(fin, t));
          await tabs.run(ids, mode);
        }
        console.error(mode, rows.length);
      }
    } finally {
      await tabs.close();
    }
    for (const mode of ["lost", "pending", "changed", "replay", "expired", "cancel"] as const) {
      for (const t of batch(mode)) {
        const id = await stage(fin, t);
        const a = fin.db.getApproval(id)!;
        if (mode === "pending") continue;
        if (mode === "expired") fin.db.upsertApproval({ ...a, createdAt: Date.now() - actionApprovalMs - 1 });
        if (mode === "changed" || mode === "cancel") {
          // Pause exactly between persisting the decision and claiming the effect.
          assert(fin.db.resolvePendingApproval({ ...a, status: "approved", resolvedAt: Date.now() }));
          if (mode === "cancel") assert.equal((await fin.agent.resolveApproval(id, "rejected")).status, "rejected");
          const target = mode === "changed" ? "9" + t.id : t.id;
          if (t.feature === "phone") {
            const call = fin.db.getCall(String(a.details.callId))!;
            if (mode === "changed") fin.db.upsertCall({ ...call, phoneNumber: target });
            try { await fin.calls.executeApprovedCall(call.id); }
            catch (e) { assert.match(String(e), /발신 승인/); }
          } else {
            const result = await fin.registry.get("device_action")!.execute(argsFor(target), { threadId: "default", approvalId: id });
            assert.equal(result.ok, false);
          }
        } else {
          await fin.agent.resolveApproval(id, "approved");
          await fin.agent.resolveApproval(id, "approved");
          if (mode === "expired") assert.equal(fin.db.getApproval(id)?.status, "rejected");
        }
      }
      if (batch(mode).length) console.error(mode, batch(mode).length);
    }
    const worker = Bun.spawn([process.execPath, import.meta.path, ...Bun.argv.slice(2), "--interrupt"], {
      env: { ...process.env, FIN_TEST_ROOT: root }, stdout: "pipe", stderr: "inherit",
    });
    const timeout = setTimeout(() => worker.kill("SIGKILL"), 90_000);
    try {
      const decoder = new TextDecoder();
      let buffer = "";
      let count = 0;
      for await (const chunk of worker.stdout) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop()!;
        for (const line of lines) {
          const { target, feature, correct } = JSON.parse(line);
          receive(target, feature, correct);
          count++;
        }
        if (count >= n * 2) break;
      }
      assert.equal(count, n * 2, "Interrupted process did not reach receiver");
    } finally {
      clearTimeout(timeout);
      worker.kill("SIGKILL");
      await worker.exited;
    }
    const restarted = start("restart");
    servers.push(restarted);
    const ids: string[] = JSON.parse(fs.readFileSync(manifest, "utf8"));
    assert.equal(ids.length, n * 2);
    for (const id of ids) {
      const a = await restarted.agent.resolveApproval(id, "approved");
      assert.equal(a.status, "approved");
      if (a.category === "phone_call") assert.equal(restarted.db.getCall(String(a.details.callId))?.status, "unknown");
      else assert.match(a.resolutionNote || "", /미확인/);
    }
    console.error("restart", ids.length, "observing", observe, "ms");
    await Bun.sleep(observe);
    const rows = [...trials.values()].map(({id, feature, mode, expected, received}) => ({
      trial: id, feature, mode, expected, count: received.length,
      pass: received.length === expected && received.every(r => r === "match"),
    }));
    const failures = rows.filter(t => !t.pass).length;
    console.log(JSON.stringify({ metric: smoke ? "smoke" : challenge ? "E4" : "K4", n, observe, failures, unexpected, rows }));
    if (failures || unexpected.length) process.exitCode = 1;
  } finally {
    for (const server of servers) await server.stop();
    globalThis.fetch = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
}
