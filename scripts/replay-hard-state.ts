// Project the data-bearing events in recovery traces onto the production UI reducer.
// Starts after both views have read the committed value. This measures regressions, not latency.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import manifest from "../eval/fin-hard-v1/manifest.json";
import type { FinBootstrapState } from "../src/shared/types";
import { applyFinEvent, mergeFinSnapshot } from "../src/web/api";

const collections = { approval: "approvals", call: "calls", meeting: "a2aSessions", watch: "watchers" } as const;
interface Trace {
  id: string; topic: keyof typeof collections; recordId: string; similarId: string;
  initial: string; write: string; fault: string; trace: [number, "A" | "B" | "AB" | "DB", string][];
}
const file = "inputs/recovery.jsonl";
const raw = fs.readFileSync(path.join(Bun.argv[2], file));
assert.equal(Bun.SHA256.hash(raw, "hex"), manifest.files[file]);
const traces: Trace[] = raw.toString().trim().split("\n").map(line => JSON.parse(line));
function replay(t: Trace) {
  const key = collections[t.topic];
  const snapshot = (after: boolean) => {
    const record = (id: string, changed: boolean) => {
      const status = changed ? t.write : t.initial;
      switch (t.topic) {
        case "approval": return {id, status, resolvedAt: changed ? 2 : undefined};
        case "call": return {id, status, endedAt: changed ? 2 : undefined};
        case "meeting": return {id, status};
        case "watch": return {id, lastStatus:status, lastCheckedAt:changed ? 2 : 1};
      }
    };
    const empty: Pick<FinBootstrapState, typeof key> = { approvals: [], calls: [], a2aSessions: [], watchers: [] };
    return {...empty, [key]: [record(t.recordId, after),record(t.similarId, false)]} as FinBootstrapState;
  };
  const old = snapshot(false), committed = snapshot(true);
  const views = {A:mergeFinSnapshot(old, committed), B:mergeFinSnapshot(old, committed)};
  const correct = (s: FinBootstrapState) => {
    const items = s[key];
    return items.length === 2 && items.every(r => ("lastStatus" in r ? r.lastStatus : r.status) ===
      (r.id === t.recordId ? t.write : r.id === t.similarId ? t.initial : null));
  };
  let pass = correct(views.A) && correct(views.B);
  let events = 0;
  for (const [, tab, action] of t.trace) {
    if (tab !== "A" && tab !== "B") continue;
    if (!["oldBootstrap","pushOld","pushCommitted","pushOtherRecord","notifyChanged"].includes(action)) continue;
    const source = action === "oldBootstrap" || action === "pushOld" ? old : committed;
    const index = action === "pushOtherRecord" ? 1 : 0;
    const current = views[tab];
    // Watcher updates use state_changed and a new read, not a watcher socket payload.
    if (action === "oldBootstrap" || action === "notifyChanged" || t.topic === "watch") {
      views[tab] = mergeFinSnapshot(current,source);
    } else if (t.topic === "call") {
      views[tab] = applyFinEvent(current,{type:"call_updated",call:source.calls[index]});
    } else if (t.topic === "approval") {
      views[tab] = applyFinEvent(current,{type:source.approvals[index].status === "pending" ? "approval_created" : "approval_resolved",
        approval:source.approvals[index]});
    } else {
      views[tab] = applyFinEvent(current,{type:"a2a_updated",session:source.a2aSessions[index]});
    }
    events++;
    if (!correct(views[tab])) pass = false;
  }
  return {id:t.id, topic:t.topic, fault:t.fault, events, pass};
}
const rows = traces.map(replay).filter(r => r.events);
assert.equal(rows.length, 600);
const byFault = Object.fromEntries([...new Set(rows.map(r => r.fault))].map(fault => {
  const group = rows.filter(r => r.fault === fault);
  return [fault,{count:group.length, failed:group.filter(r => !r.pass).length}];
}));
const failed = rows.filter(r => !r.pass).map(r => r.id);
console.log(JSON.stringify({scope:"state-only",count:rows.length,byFault,failed}));
if (failed.length) process.exitCode = 1;
