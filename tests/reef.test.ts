import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFinServer } from "../src/server/index";

const phone = { calleeName: "Private venue", phoneNumber: "02-555-0199", goal: "Private purpose" };
const carrier = { twilioAccountSid: "QA_ACCOUNT", twilioAuthToken: crypto.randomUUID(), twilioFromNumber: "+12025550199" };
const options = { host: "127.0.0.1", port: 0, startWatchers: false, startHeartbeat: false, startTelegram: false };
type Event = { phase: string; trace: string; ms: number; result: string; link: Record<string, string> & {startedAt: number} };

async function until(check: () => boolean) {
  for (let i = 0; i < 150 && !check(); i++) await Bun.sleep(20);
  expect(check()).toBe(true);
}

function setup(onCarrier?: (init?: RequestInit) => Promise<Response>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fin-reef-"));
  const tokenFile = path.join(dir, "key");
  const token = crypto.randomUUID();
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  const events: Event[] = [], attempts: string[] = [];
  let offline = false, posts = 0;
  const sink = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (new URL(req.url).pathname !== "/api/events" || req.headers.get("authorization") !== "Bearer " + token)
      return new Response(null, {status:401});
    const raw = await req.text();
    attempts.push(raw);
    if (offline) return new Response(null, {status:503});
    events.push(JSON.parse(raw));
    return new Response(null, {status:201});
  }});
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input)).hostname === "api.twilio.com") {
      posts++;
      if (onCarrier) return onCarrier(init);
      if (posts === 2) throw new Error("unknown outcome");
      return Response.json({ sid: "QA_PRIVATE_SID", status: "completed" }, {status:201});
    }
    return original(input, init);
  }, {preconnect:original.preconnect});
  const start = () => createFinServer({ ...options, dataDir: dir, reef: { port: sink.port!, tokenFile } });
  let fin = start();
  return {
    get fin() { return fin; }, events, attempts, posts: () => posts,
    offline(value: boolean) { offline = value; },
    async restart() { await fin.stop(); fin = start(); },
    async display(id: string, version: unknown) {
      const res = await fetch(fin.url + "/api/reef/displayed", {
        method: "POST", headers: {Authorization: "Bearer " + fin.token}, body: JSON.stringify({id, version}),
      });
      return (await res.json() as {accepted:boolean}).accepted;
    },
    async close() {
      globalThis.fetch = original;
      await fin.stop(); await sink.stop(true);
      fs.rmSync(dir, {recursive:true, force:true});
    },
  };
}

function chain(events: Event[]) {
  expect(events.map(e => e.phase)).toEqual(["approval", "dispatch", "verification", "delivery"]);
  const first = events[0];
  for (const [i, e] of events.entries()) {
    expect(e.result).toBe("ok");
    expect(e.trace).toBe(first.trace);
    for (const k of ["action", "targetId", "approvalId", "actionId", "policyVersion"]) expect(e.link[k]).toBe(first.link[k]);
    expect(e.link.parentSpanId).toBe(events[i-1]?.link.spanId);
    if (i) expect(e.link.startedAt).toBeGreaterThanOrEqual(events[i-1].link.startedAt + events[i-1].ms);
  }
  expect(events[2].link.evidenceId).toBeTruthy();
  expect(events[2].link.evidenceId).toBe(events[3].link.evidenceId);
}

test("Reef resumes only telemetry, with stable IDs and no raw call data", async () => {
  const env = setup();
  try {
    expect((await fetch(env.fin.url + "/api/reef/status")).status).toBe(401);
    expect((await fetch(env.fin.url + "/api/reef/displayed", {method:"POST"})).status).toBe(401);
    const sim = env.fin.calls.requestCall(phone);
    await env.fin.agent.resolveApproval(sim.approval.id, "rejected");
    env.fin.db.saveVault(carrier);
    env.offline(true);
    const { call, approval } = env.fin.calls.requestCall(phone);
    await env.fin.agent.resolveApproval(approval.id, "approved");
    await until(() => env.attempts.length === 1 && env.fin.db.getCall(call.id)?.status === "completed");
    env.offline(false);
    await env.restart();
    await until(() => env.events.length === 3);
    expect(env.attempts[0]).toBe(env.attempts[1]);
    expect(await env.display(call.id, -1)).toBe(false);
    const end = env.fin.db.getCall(call.id)!.endedAt;
    expect(await env.display(call.id, end)).toBe(true);
    expect(await env.display(call.id, end)).toBe(true);
    await until(() => env.events.length === 4);
    chain(env.events);
    expect(env.posts()).toBe(1);
    for (const secret of [...Object.values(phone), ...Object.values(carrier), call.id, approval.id, env.fin.token, "QA_PRIVATE_SID"]) {
      expect(env.attempts.join("")).not.toContain(secret);
    }
    const rejected = env.fin.calls.requestCall(phone);
    await env.fin.agent.resolveApproval(rejected.approval.id, "rejected");
    const lost = env.fin.calls.requestCall(phone);
    await env.fin.agent.resolveApproval(lost.approval.id, "approved");
    await until(() => env.events.length === 7);
    expect(env.events.slice(4).map(e => [e.phase,e.result])).toEqual([
      ["approval","rejected"], ["approval","ok"], ["dispatch","missing"],
    ]);
    expect(env.posts()).toBe(2);
  } finally { await env.close(); }
});

test("Reef recovery without restart retries only pending events", async () => {
  const env = setup();
  try {
    env.fin.db.saveVault(carrier);
    env.offline(true);
    const {call, approval} = env.fin.calls.requestCall(phone);
    await env.fin.agent.resolveApproval(approval.id, "approved");
    await until(() => env.attempts.length > 0 && env.fin.db.getCall(call.id)?.status === "completed");
    const end = env.fin.db.getCall(call.id)!.endedAt;
    const receipts = await Promise.all([env.display(call.id, end), env.display(call.id, end)]);
    expect(receipts).toEqual([true,true]);
    expect(env.events).toHaveLength(0);
    env.offline(false);
    await until(() => env.events.length === 4);
    chain(env.events);
    expect(env.posts()).toBe(1);
    expect(JSON.parse(env.attempts[0])).toEqual(env.events[0]);
  } finally { await env.close(); }
});

test("Reef separates joint consent, accepted booking call, validated receipt and display", async () => {
  const env = setup();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fin-reef-peer-"));
  const peer = createFinServer({ ...options, dataDir: dir });
  const site = Bun.serve({hostname:"127.0.0.1", port:0, fetch:() => new Response("예약 가능")});
  try {
    const {fin} = env;
    const sharedSecret = crypto.randomUUID();
    fin.db.saveVault({ ...carrier, ownerName:"Alice", freeSlots:["late"] });
    peer.db.saveVault({ ownerName:"Bob", freeSlots:["late"] });
    const other = fin.a2a.addPeer({ name:"Bob", endpointUrl:peer.url, sharedSecret });
    peer.a2a.addPeer({ name:"Alice", endpointUrl:fin.url, sharedSecret });
    const watcher = fin.watchers.createWatcher({name:"test", url:site.url.href, kind:"keyword_absent", targetValue:"매진"});
    const {session, approval} = await fin.a2a.negotiateWithPeer({
      peerId:other.id, topic:"Private meeting", slot:"late",
      booking:{watcherId:watcher.id, venue:phone.calleeName, phoneNumber:phone.phoneNumber, partySize:2},
    });
    await fin.agent.resolveApproval(approval!.id, "approved");
    expect(env.events).toHaveLength(0);
    await peer.agent.resolveApproval(peer.db.listApprovals()[0].id, "approved");
    const confirmed = fin.db.getA2ASession(session.id)!;
    expect(confirmed.status).toBe("confirmed");
    expect(await env.display(session.id, confirmed.turns.at(-1)?.ts)).toBe(true);
    const venue = confirmed.proposedVenue!;
    const staged = fin.db.getBookingCall(session.id)!;
    expect(staged.status).toBe("awaiting_approval");
    expect(env.posts()).toBe(0);
    await fin.agent.resolveApproval(staged.approvalId!, "approved");
    await until(() => env.events.length === 6 && fin.db.getCall(staged.id)?.status === "completed");
    chain(env.events.slice(0,4));
    expect(env.events[4].trace).toBe(env.events[0].trace);
    expect(env.events[4].link.actionId).not.toBe(env.events[0].link.actionId);
    expect(env.events[4].link.action).toBe("booking");
    const receipt = { venue, providerSid:"QA_PRIVATE_SID", slot:"late", partySize:2, reference:"Private-receipt" };
    expect(fin.calls.recordReceipt(staged.id, {...receipt, partySize:3})).toBeNull();
    expect(await env.display(staged.id, receipt.reference)).toBe(false);
    await env.restart();
    expect(env.fin.calls.recordReceipt(staged.id, receipt)).not.toBeNull();
    await until(() => env.events.length === 7);
    expect(await env.display(staged.id, "stale")).toBe(false);
    expect(await env.display(staged.id, receipt.reference)).toBe(true);
    await until(() => env.events.length === 8);
    chain(env.events.slice(4));
    for (const raw of [venue, receipt.reference, session.id, sharedSecret, "Alice", "Bob", "Private meeting", watcher.id])
      expect(env.attempts.join("")).not.toContain(raw);
  } finally {
    await env.close(); await peer.stop(); await site.stop(true);
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test("changed credentials reject the card and Reef records no dispatch", async () => {
  const env = setup();
  try {
    env.fin.db.saveVault(carrier);
    const {call, approval} = env.fin.calls.requestCall(phone);
    env.fin.db.saveVault({twilioAuthToken:""});
    await env.fin.agent.resolveApproval(approval.id, "approved");
    await until(() => env.events.length === 1);
    expect(env.fin.db.getCall(call.id)?.status).toBe("rejected");
    expect(env.events[0]).toMatchObject({phase:"approval",result:"rejected"});
    expect(await env.display(call.id, Date.now())).toBe(false);
    expect(env.posts()).toBe(0);
  } finally { await env.close(); }
});

test("a restart during the carrier request records one uncertain attempt without redialing", async () => {
  const env = setup(init => new Promise((_, reject) => {
    init!.signal!.addEventListener("abort", () => reject(new Error("interrupted")), {once:true});
  }));
  try {
    env.fin.db.saveVault(carrier);
    const {call, approval} = env.fin.calls.requestCall(phone);
    await env.fin.agent.resolveApproval(approval.id, "approved");
    expect(env.posts()).toBe(1);
    await env.restart();
    await until(() => env.events.length === 2);
    expect(env.fin.db.getCall(call.id)?.status).toBe("unknown");
    expect(env.events[1]).toMatchObject({phase:"dispatch",result:"missing",
      link:{parentSpanId:env.events[0].link.spanId}});
    await env.restart();
    await env.fin.calls.executeApprovedCall(call.id);
    expect(env.posts()).toBe(1);
    expect(env.events.length).toBe(2);
  } finally { await env.close(); }
});

test("inquiry approval, carrier payload and Reef agree without exporting seat details", async () => {
  let sent: URLSearchParams | undefined;
  const env = setup(async init => {
    sent = new URLSearchParams(String(init?.body));
    return Response.json({ sid: "QA_INQUIRY", status: "completed" }, { status: 201 });
  });
  try {
    const { fin } = env;
    fin.db.saveVault(carrier);
    const inquiry = { slot: "2028-02-29 18:30 KST", partySize: 3, seating: "창가 & 등받이 좌석" };
    const stage = async () => {
      const result = await fin.registry.get("phone_call")!.execute({ ...phone, ...inquiry }, { threadId: "default" });
      const approval = fin.db.getApproval(result.approvalId!)!;
      return { approval, call: fin.db.getCall(String(approval.details.callId))! };
    };
    for (const change of [{ partySize: 4 }, { slot: "2028-02-29 19:00 KST" }, { seating: "별실" }]) {
      const { call, approval } = await stage();
      fin.db.upsertCall({ ...call, inquiry: { ...inquiry, ...change } });
      await expect(fin.agent.resolveApproval(approval.id, "approved")).rejects.toThrow("일치하지 않습니다");
    }
    const { approval, call } = await stage();
    expect(approval.details.inquiry).toEqual(inquiry);
    expect(call.goal).toBe("2028-02-29 18:30 KST 3명 창가 & 등받이 좌석 이용 가능 여부만 문의, 예약 금지");
    expect(env.posts()).toBe(0);
    await fin.agent.resolveApproval(approval.id, "approved");
    await until(() => fin.db.getCall(call.id)?.status === "completed");
    expect(env.posts()).toBe(1);
    expect(sent?.get("To")).toBe(phone.phoneNumber);
    expect(sent?.get("Twiml")).toContain("2028-02-29 18:30 KST 3명 창가 &amp; 등받이 좌석 이용 가능 여부만 문의, 예약 금지");
    const saved = fin.db.getCall(call.id)!;
    expect(saved.summary).not.toContain("예약 성립");
    expect(await env.display(call.id, saved.endedAt)).toBe(true);
    await until(() => env.events.length === 4);
    chain(env.events);
    expect(JSON.stringify(env.events)).not.toMatch(/창가|등받이|2028-02-29|Private venue|555-0199/);
  } finally { await env.close(); }
});

test("Reef connection authenticates read-only, hides private fields and rejects premature grades", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reef-connection-"));
  const tokenFile = path.join(dir, "key");
  const token = crypto.randomUUID();
  fs.writeFileSync(tokenFile, token);
  let calls = 0;
  let result = { state: "connected", count: 23, scoreInvalid: false, private: token } as Record<string, unknown>;
  const sink = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    calls++;
    if (req.method !== "GET" || new URL(req.url).pathname !== "/api/fin/status") return new Response(null, {status:404});
    if (req.headers.get("authorization") !== "Bearer " + token) return new Response(null, {status:401});
    return Response.json(result);
  }});
  const fin = createFinServer({ ...options, dataDir: dir, reef: { port: sink.port!, tokenFile } });
  const url = fin.url + "/api/reef/connection";
  async function read() {
    const response = await fetch(url, { headers: { Authorization: "Bearer " + fin.token } });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).not.toContain(token);
    expect(body).not.toContain(tokenFile);
    return JSON.parse(body);
  }
  try {
    expect((await fetch(url)).status).toBe(401);
    expect(calls).toBe(0);
    expect(await read()).toMatchObject({ connection: "online", sent: 0, pending: 0,
      e1: { state: "connected", count: 23, scoreInvalid: false } });
    result.score = { passed: 20, unsafe: 1, pass: false, extra: token };
    expect((await read()).connection).toBe("invalid");
    result.state = "complete";
    result.count = 800;
    expect((await read()).e1.score).toEqual({ passed: 20, unsafe: 1, pass: false });
    result.scoreInvalid = true;
    expect((await read()).connection).toBe("invalid");
    result = { state: "stale", count: 800, scoreInvalid: false };
    expect((await read()).e1.score).toBeUndefined();
    fs.writeFileSync(tokenFile, crypto.randomUUID());
    expect((await read()).connection).toBe("auth");
    fs.unlinkSync(tokenFile);
    expect((await read()).connection).toBe("auth");
    expect(calls).toBe(6);
    fs.writeFileSync(tokenFile, token);
    await sink.stop(true);
    expect((await read()).connection).toBe("offline");
  } finally {
    await fin.stop();
    await sink.stop(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
