// Exercise both stores in a fresh directory. Never open a live Fin database.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FinDatabase } from "../src/server/db";
import { MarkdownMemoryStore } from "../src/server/memory/store";

const dir = mkdtempSync(join(tmpdir(), "fin-migration-"));
const path = join(dir, "fin.db");
const token = crypto.randomUUID();
const binary = resolve(process.argv[2] ?? "target/debug/fin");
let child: ReturnType<typeof Bun.spawn> | undefined;
try {
  const old = new FinDatabase(path);
  const memory = new MarkdownMemoryStore(dir);
  memory.writeCore("MEMORY.md", "legacy note");
  old.upsertThread({ id:"default", title:"legacy", status:"idle", createdAt:1, updatedAt:1 });
  old.upsertMessage({id:"old",threadId:"default",role:"user",content:"기존 대화",createdAt:2});
  old.saveVault({ ownerName:"migration-test", mantaHubToken:"private-migration-test" });
  old.close();

  const proc = Bun.spawn([binary], {
    env: { FIN_PORT:"0", FIN_TOKEN:token, FIN_DATA_DIR:dir, FIN_PAUSE_AUTOMATION:"1", FIN_DISABLE_MANTA:"1" },
    stdout:"pipe", stderr:"inherit",
  });
  child = proc;
  const line = await proc.stdout.getReader().read();
  const base = new TextDecoder().decode(line.value).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(base);
  async function api(path:string, method="GET", body?:object) {
    const r = await fetch(base + "/api/" + path, {
      method, headers: {authorization:"Bearer "+token,"content-type":"application/json"},
      body: body && JSON.stringify(body), signal:AbortSignal.timeout(8000),
    });
    assert.equal(r.status,200);
    return await r.json() as any;
  }
  const state = await api("bootstrap");
  assert.equal(state.messages.default[0].content,"기존 대화");
  assert.equal(state.memoryDocs["MEMORY.md"],"legacy note");
  assert.equal(state.ownerName,"migration-test");
  assert.ok(!JSON.stringify(state).includes("private-migration-test"));
  await api("memory/MEMORY.md","PUT",{content:"native note",expectedContent:"legacy note"});
  await api("threads/default/send","POST",{text:"Rust에서 작성"});
  await api("vault","PUT",{ownerName:"native"});
  proc.kill("SIGINT");
  await proc.exited;
  child = undefined;
  const reopened = new FinDatabase(path);
  try {
    assert.equal(reopened.getVault().ownerName,"native");
    assert.equal(reopened.getVault().mantaHubToken,"private-migration-test");
    assert.equal(reopened.listMessages("default").find(m=>m.role==="user" && m.id!=="old")?.content,"Rust에서 작성");
    assert.equal(memory.readCore("MEMORY.md"),"native note");
  } finally { reopened.close(); }
  console.log("Bun → Rust → Bun: SQLite, memory, vault and messages passed");
} finally {
  if (child) { child.kill(); await child.exited; }
  rmSync(dir,{recursive:true,force:true});
}
