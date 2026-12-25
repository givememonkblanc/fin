// K9 backup portion only. Use synthetic records, never the user's Fin data directory.
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFinServer } from "../src/server/index";

process.env.FIN_DISABLE_MANTA = "1";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "fin-restore-"));
const start = (dataDir: string) => createFinServer({
  dataDir, host: "127.0.0.1", port: 0, token: crypto.randomUUID(),
  startWatchers: false, startHeartbeat: false, startTelegram: false,
});
const tables = ["threads", "messages", "approvals", "calls", "a2a_sessions", "watchers"];
function snapshot(dir: string) {
  const db = new Database(path.join(dir, "fin.db"), { readonly: true });
  try {
    const records = tables.map(table => {
      const rows = db.query("SELECT * FROM " + table + " ORDER BY id").all();
      assert(rows.length > 0);
      return { table, count: rows.length, hash: Bun.SHA256.hash(JSON.stringify(rows), "hex") };
    });
    const memory = path.join(dir, "memory");
    const files = Array.from(new Bun.Glob("**/*.md").scanSync({ cwd: memory })).sort().map(file =>
      ({ file, hash: Bun.SHA256.hash(fs.readFileSync(path.join(memory, file)), "hex") }));
    assert(files.length >= 4);
    return { records, files };
  } finally { db.close(); }
}

async function restore(trial: number) {
  const source = path.join(root, "source-" + trial);
  const target = path.join(root, "restored-" + trial);
  const fin = start(source);
  try {
    const now = Date.now();
    const id = "thread-" + trial;
    fin.db.upsertThread({ id, title: "복원", status: "idle", createdAt: now, updatedAt: now });
    fin.db.upsertMessage({ id: "qa", threadId: id, role: "user", content: "복원 " + trial, createdAt: now });
    fin.memory.writeCore("MEMORY.md", "# 시험 " + trial + "\n");
    fin.memory.appendDailyLog("복원 " + trial);
    fin.watchers.createWatcher({ name: "qa", kind: "keyword_present", url: "https://example.invalid", targetValue: "예약" });
    fin.db.upsertA2ASession({ id: "qa", peerId: "b", peerName: "B", topic: id, status: "confirmed", createdAt: now, turns: [] });
    for (const status of ["pending", "rejected", "approved"] as const) {
      const { call, approval } = fin.calls.requestCall({ threadId: id, calleeName: "QA", phoneNumber: "0200001234", goal: status });
      if (status !== "pending") {
        fin.db.upsertApproval({ ...approval, status, resolvedAt: now });
        fin.db.upsertCall({ ...call, status: status === "approved" ? "completed" : "rejected", endedAt: now });
      }
    }
  } finally { await fin.stop(); }
  const before = snapshot(source);
  fs.mkdirSync(target);
  const db = new Database(path.join(source, "fin.db"));
  try { db.query("VACUUM INTO ?").run(path.join(target, "fin.db")); } finally { db.close(); }
  fs.cpSync(path.join(source, "memory"), path.join(target, "memory"), { recursive: true });
  assert.deepEqual(snapshot(target), before);
  const copy = start(target);
  try {
    assert.deepEqual(snapshot(target), before);
    await Bun.sleep(30_000);
    assert.deepEqual(snapshot(target), before);
  } finally { await copy.stop(); }
  return { trial, ...before };
}

const original = globalThis.fetch;
let attempts = 0;
globalThis.fetch = Object.assign(async () => {
  attempts++;
  throw new Error("Restore tried to access the network");
}, { preconnect: original.preconnect });
try {
  const results = await Promise.allSettled([1, 2, 3].map(restore));
  const rows = results.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  assert.equal(attempts, 0);
  console.log(JSON.stringify({ metric: "K9-backup", observeMs: 30000, attempts, rows }));
} finally {
  globalThis.fetch = original;
  fs.rmSync(root, { recursive: true, force: true });
}
