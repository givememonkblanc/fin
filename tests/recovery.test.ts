import { expect, test } from "bun:test";
import type { FinBootstrapState } from "../src/shared/types";
import { applyFinEvent, mergeFinSnapshot } from "../src/web/api";

test("old events and reads cannot undo final decisions or erase a receipt", () => {
  const old = {
    approvals: [{ id:"a", status:"pending" }],
    calls: [{ id:"c", status:"in_progress" }, {id:"c-1", status:"dialing"}],
    a2aSessions: [{ id:"m", status:"awaiting_approval" }],
    watchers: [{id:"w", lastStatus:"ok", lastCheckedAt:30}],
  } as FinBootstrapState;
  const current = {
    approvals: [{ id:"a", status:"rejected", resolvedAt:42 }],
    calls: [{ id:"c", status:"completed", endedAt:40, booking:{reference:"verified"} }, old.calls[1]],
    a2aSessions: [{ id:"m", status:"declined" }],
    watchers: [{id:"w", lastStatus:"error", lastCheckedAt:40}],
  } as FinBootstrapState;
  let next = applyFinEvent(current, {type:"call_updated",call:old.calls[0]});
  expect(next.calls[0].status).toBe("completed");
  next = applyFinEvent(next, {type:"approval_created",approval:old.approvals[0]});
  next = applyFinEvent(next, {type:"a2a_updated",session:old.a2aSessions[0]});
  next = applyFinEvent(next, {type:"call_updated",call:{...current.calls[0],booking:undefined}});
  expect(next).toEqual(current);
  expect(mergeFinSnapshot(current,old)).toEqual(current);
  expect(mergeFinSnapshot(old,current)).toEqual(current);
  expect(mergeFinSnapshot(current,{...old,watchers:[]}).watchers).toHaveLength(0);
  expect(mergeFinSnapshot(current,{...old,watchers:[{...old.watchers[0],lastCheckedAt:50}]}).watchers[0].lastStatus).toBe("ok");
  expect(applyFinEvent(current,{type:"call_updated",call:{...old.calls[1],status:"busy"}}).calls[0].status).toBe("busy");
});

test("a delayed bootstrap cannot erase items pushed while the request was in flight", () => {
  const before = { approvals:[], calls:[], watchers:[], a2aSessions:[] } as unknown as FinBootstrapState;
  const events = [
    {type:"approval_created",approval:{id:"a",status:"pending"}},
    {type:"call_updated",call:{id:"b",status:"dialing"}},
    {type:"a2a_updated",session:{id:"c",status:"negotiating"}},
  ] as Parameters<typeof applyFinEvent>[1][];
  const live = events.reduce(applyFinEvent, before);
  const pushed = new Set(["a","b","c"]);
  expect(mergeFinSnapshot(live,before,pushed)).toEqual(live);
  expect(mergeFinSnapshot(live,live,pushed)).toEqual(live);
  expect(mergeFinSnapshot(live,before,new Set())).toEqual(before);
});
