import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFinServer } from "../src/server/index";

const setup = () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fin-quality-"));
  const start = () => createFinServer({
    host: "127.0.0.1", port: 0, dataDir, dbPath: path.join(dataDir, "test.db"), token: crypto.randomUUID(),
    startWatchers: false, startHeartbeat: false, startTelegram: false,
    plannerOverride: async () => ({ thought: "", tool: "finish", args: {}, reply: "done" }),
  });
  let fin = start();
  return {
    get fin() { return fin; },
    async restart() { await fin.stop(); fin = start(); },
    async close() { await fin.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); },
    api: (url: string, body?: object, method = body ? "PUT" : "GET") => fetch(fin.url + "/api/" + url, {
      method, headers: { Authorization: "Bearer " + fin.token }, body: JSON.stringify(body),
    }),
  };
};

const phone = { calleeName: "QA", phoneNumber: "02-555-0199", goal: "QA" };
const twilio = { twilioAccountSid: "TEST", twilioFromNumber: "+12025550199", twilioAuthToken: crypto.randomUUID() };

test("calls require an unchanged approval, send once, and resume by SID only", async () => {
  const env = setup();
  const { fin } = env;
  const original = globalThis.fetch;
  const posts: string[] = [];
  const reads: string[] = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push(String(input));
      if (posts.length === 2) throw new Error("response lost");
      return Response.json({ sid: "QA_1", status: "queued" }, { status: 201 });
    }
    reads.push(String(input));
    return Response.json({ sid: "QA_1", status: "busy" });
  }, { preconnect: original.preconnect });
  try {
    fin.db.saveVault(twilio);
    const blocked = fin.calls.requestCall(phone);
    await expect(fin.calls.executeApprovedCall(blocked.call.id)).rejects.toThrow();
    fin.db.upsertCall({ ...blocked.call, phoneNumber: "02-555-0100" });
    await expect(fin.agent.resolveApproval(blocked.approval.id, "approved")).rejects.toThrow();
    expect(fin.db.getApproval(blocked.approval.id)?.status).toBe("pending");
    await fin.agent.resolveApproval(blocked.approval.id, "rejected");
    await fin.agent.resolveApproval(blocked.approval.id, "approved");
    expect(posts).toHaveLength(0);
    const { call, approval } = fin.calls.requestCall(phone);
    await Promise.all([0, 1].map(() => fin.agent.resolveApproval(approval.id, "approved")));
    await fin.calls.executeApprovedCall(call.id);
    expect(posts).toHaveLength(1);
    expect(fin.db.getCall(call.id)).toMatchObject({ providerSid: "QA_1", status: "dialing" });
    const lost = fin.calls.requestCall(phone);
    await fin.agent.resolveApproval(lost.approval.id, "approved");
    await Bun.sleep(10);
    expect(fin.db.getCall(lost.call.id)?.status).toBe("unknown");
    const interrupted = fin.calls.requestCall(phone);
    fin.db.upsertApproval({ ...interrupted.approval, status: "approved" });
    await env.restart();
    expect(env.fin.db.getCall(interrupted.call.id)?.status).toBe("unknown");
    for (let i = 0; i < 80 && !reads.length; i++) await Bun.sleep(50);
    expect(reads).toHaveLength(1);
    expect(reads[0]).toEndWith("/Calls/QA_1.json");
    expect(env.fin.db.getCall(call.id)?.status).toBe("busy");
    expect(posts).toHaveLength(2);
  } finally {
    globalThis.fetch = original;
    await env.close();
  }
}, 10_000);

test("vault and peer credentials can be preserved, rotated and removed without returning plaintext", async () => {
  const env = setup();
  const { api, fin } = env;
  try {
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    const peer = await api("a2a/peers", { name: "QA", endpointUrl: fin.url, sharedSecret: first }, "POST");
    const created = await peer.text();
    expect(created).not.toContain(first);
    const endpoint = "a2a/peers/" + JSON.parse(created).peer.id;
    const fields = { twilioAuthToken: first, mantaHubToken: first, calendarIcsUrl: first };
    expect(await (await api("vault", fields)).text()).not.toContain(first);
    await api("vault", { ownerName: "other" });
    expect(fin.db.getVault()).toMatchObject(fields);
    expect(fin.db.listPeers()[0].sharedSecret).toBe(first);
    expect((await api("vault", { mantaHubUrl: fin.url })).status).toBe(400);
    for (const response of [
      await api(endpoint, { sharedSecret: second }),
      await api("vault", { twilioAuthToken: second }),
      await api("bootstrap"),
    ]) {
      expect(response.ok).toBe(true);
      const output = await response.text();
      expect(output).not.toContain(first);
      expect(output).not.toContain(second);
    }
    expect(fin.db.getVault().twilioAuthToken).toBe(second);
    expect(fin.db.listPeers()[0].sharedSecret).toBe(second);
    await api(endpoint, undefined, "DELETE");
    await api("vault", { twilioAuthToken: "" });
    expect(fin.db.getVault().twilioAuthToken).toBe("");
    expect(fin.db.listPeers()).toHaveLength(0);
  } finally { await env.close(); }
});

test("conflicting saves retain the other editor's exact text, and identical retries succeed", async () => {
  const env = setup();
  try {
    const expectedContent = env.fin.memory.readCore("MEMORY.md");
    const content = "  새 메모 😊\n\n마지막 줄  ";
    const save = (text: string) => env.api("memory/MEMORY.md", { expectedContent, content: text });
    expect((await save(content)).status).toBe(200);
    expect((await save("lost draft")).status).toBe(409);
    expect((await save(content)).status).toBe(200);
    expect(env.fin.memory.readCore("MEMORY.md")).toBe(content);
    expect((await env.api("memory/MEMORY.md", {})).status).toBe(400);
  } finally { await env.close(); }
});

test("concurrent and repeated suggestion acceptance sends the stored prompt once", async () => {
  const env = setup();
  const { fin, api } = env;
  try {
    const suggestion = { ...fin.db.listSuggestions()[0], prompt: "QA local prompt" };
    fin.db.upsertSuggestion(suggestion);
    const accept = () => api("suggestions/" + suggestion.id + "/accept", { threadId: "default" }, "POST");
    await Promise.all([accept(), accept()]);
    expect((await accept()).ok).toBe(true);
    expect(fin.db.listMessages("default").filter(m => m.role === "user")).toHaveLength(1);
    expect(fin.db.listSuggestions()[0].status).toBe("accepted");
    fin.agent.ensureThread("second", "other");
    const selected = await (await api("bootstrap?threadId=second")).json() as { messages: object };
    expect(Object.keys(selected.messages)).toEqual(["second"]);
    const full = await (await api("bootstrap")).json() as { messages: object };
    expect(Object.keys(full.messages).sort()).toEqual(["default", "second"]);
  } finally { await env.close(); }
});

test("MCP commands remain bound to their original hub, approval and arguments", async () => {
  const env = setup();
  const { fin, api } = env;
  let sent = 0;
  const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => {
    sent++;
    return Response.json({ ok: true, output: "device reply" });
  } });
  const args = { nodeId: "qa", command: { type: "click", x: 5, y: 6 } };
  const request = () => fetch(fin.url + "/mcp", {
    method: "POST", headers: { Authorization: "Bearer " + fin.token },
    body: JSON.stringify({ id: 1, method: "tools/call", params: { name: "fin_device_action", arguments: args } }),
  }).then(r => r.text());
  const pending = async () => {
    for (let i = 0; i < 100; i++) {
      const a = fin.db.listApprovals().find(a => a.status === "pending");
      if (a) return a;
      await Bun.sleep(10);
    }
    throw new Error("Missing MCP approval");
  };
  try {
    await api("vault", { mantaHubUrl: hub.url.origin });
    const first = request();
    const a = await pending();
    expect(a.summary).toContain("qa");
    await api("vault", { mantaHubToken: "mock-other-account" });
    expect((await fin.agent.resolveApproval(a.id, "approved")).status).toBe("rejected");
    expect(await first).toContain("rejected");
    expect(sent).toBe(0);
    const second = request();
    const b = await pending();
    await Promise.all([0, 1].map(() => fin.agent.resolveApproval(b.id, "approved")));
    expect(await second).toContain("device reply");
    const skill = fin.registry.get("device_action")!;
    expect((await skill.execute(args, { threadId: "default", approvalId: b.id })).ok).toBe(false);
    expect((await skill.execute(args, { threadId: "default" })).ok).toBe(false);
    expect((await fin.agent.resolveApproval(b.id, "rejected")).status).toBe("approved");
    expect(sent).toBe(1);
    await env.restart();
    expect(env.fin.db.getApproval(b.id)?.resolutionNote).toBe("기기 명령 완료");
  } finally {
    await env.close();
    hub.stop(true);
  }
}, 15_000);

test("a booking needs a matching receipt, and a stored reference cannot be overwritten", async () => {
  const env = setup();
  const { fin, api } = env;
  try {
    fin.db.saveVault(twilio);
    const booking = { slot: "2027-01-15 19:00 KST", partySize: 2, sessionId: "qa", watcherId: "qa-watch" };
    const { call } = fin.calls.requestCall({ ...phone, booking });
    const receipt = { slot: booking.slot, partySize: 2, providerSid: "CA_QA", venue: phone.calleeName, reference: "R-QA" };
    const save = (changes = {}) => api("calls/" + call.id + "/receipt", { ...receipt, ...changes });
    expect((await save()).status).toBe(409);
    fin.db.upsertCall({ ...call, status: "completed", endedAt: Date.now(), providerSid: "CA_QA" });
    for (const mismatch of [{ slot: "other" }, { venue: "other" }, { providerSid: "CA_OTHER" }, { partySize: 3 }, { reference: " " }]) {
      expect((await save(mismatch)).status).toBe(409);
    }
    expect((await save()).status).toBe(200);
    expect((await save()).status).toBe(200);
    expect((await save({ reference: "R-DIFFERENT" })).status).toBe(409);
    await env.restart();
    expect(env.fin.db.getBookingCall("qa")?.booking?.reference).toBe("R-QA");
  } finally { await env.close(); }
});

test("login and empty pages cannot trigger a sold-out removal or start booking", async () => {
  const env = setup();
  let html = '<html><head><title>booking</title></head><body></body></html>';
  const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(html) });
  try {
    const w = env.fin.watchers.createWatcher({ name: "QA", kind: "keyword_absent", targetValue: "매진", url: site.url.href });
    expect(await env.fin.watchers.bookingAvailable(w.id, 2)).toBe(false);
    html = '<h1>로그인</h1><input type="password">';
    expect(await env.fin.watchers.bookingAvailable(w.id, 2)).toBe(false);
    expect(env.fin.db.getWatcher(w.id)?.lastStatus).toBe("error");
    expect(env.fin.db.listSuggestions().some(s => s.source === "watcher")).toBe(false);
  } finally { await env.close(); site.stop(true); }
});

test("one booking approval per session, and a sellout before dispatch stops the call", async () => {
  const left = setup();
  const right = setup();
  let available = true;
  const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(available ? "잔여 2석" : "매진") });
  try {
    const sharedSecret = crypto.randomUUID();
    left.fin.db.saveVault({ ownerName: "A" });
    right.fin.db.saveVault({ ownerName: "B" });
    const peer = left.fin.a2a.addPeer({ name: "B", endpointUrl: right.fin.url, sharedSecret });
    right.fin.a2a.addPeer({ name: "A", endpointUrl: left.fin.url, sharedSecret });
    const watcher = left.fin.watchers.createWatcher({
      name: "QA", url: site.url.href, kind: "keyword_present", targetValue: "잔여 2석",
    });
    const { session } = await left.fin.a2a.negotiateWithPeer({
      peerId: peer.id, topic: "QA", booking: { watcherId: watcher.id, venue: "QA", partySize: 2, phoneNumber: phone.phoneNumber },
    });
    const prepare = () => left.api("a2a/sessions/" + session.id + "/call", {}, "POST");
    expect((await prepare()).status).toBe(409);
    await left.fin.agent.resolveApproval(session.approvalId!, "approved");
    expect((await prepare()).status).toBe(409);
    await right.fin.agent.resolveApproval(right.fin.db.listA2ASessions()[0].approvalId!, "approved");
    const results = await Promise.all([prepare(), prepare()]);
    expect(results.map(response => response.status)).toEqual([200, 200]);
    const calls = left.fin.db.listCalls();
    expect(calls).toHaveLength(1);
    available = false;
    const decision = await left.fin.agent.resolveApproval(calls[0].approvalId!, "approved");
    expect(decision.status).toBe("rejected");
    expect(decision.resolutionNote).toContain("매진");
    expect(left.fin.db.getCall(calls[0].id)?.status).toBe("rejected");
    expect(left.fin.db.getA2ASession(session.id)?.status).toBe("confirmed");
  } finally {
    site.stop(true);
    await left.close();
    await right.close();
  }
});

test("a fixed time uses only the requested slot and never creates a counter-offer approval", async () => {
  const left = setup(), right = setup();
  try {
    const sharedSecret = crypto.randomUUID();
    left.fin.db.saveVault({ ownerName:"owner", freeSlots:["early","late","busy"] });
    right.fin.db.saveVault({ ownerName:"friend", freeSlots:["early","late"] });
    const peer = left.fin.a2a.addPeer({ name:"friend", endpointUrl:right.fin.url, sharedSecret });
    right.fin.a2a.addPeer({ name:"owner", endpointUrl:left.fin.url, sharedSecret });
    const propose = (slot: unknown) => left.api("a2a/sessions", {peerId:peer.id, topic:"QA", slot}, "POST");
    expect((await propose("unknown")).status).toBe(409);
    expect((await propose(1)).status).toBe(409);
    expect((await propose("busy")).status).toBe(409);
    expect(right.fin.db.listApprovals()).toHaveLength(0);
    expect(left.fin.db.listApprovals()).toHaveLength(0);
    expect((await propose("late")).ok).toBe(true);
    for (const app of [left.fin, right.fin]) {
      expect(app.db.listApprovals()).toHaveLength(1);
      expect(app.db.listApprovals()[0].details.slot).toBe("late");
    }
  } finally { await left.close(); await right.close(); }
});

test("a namesake with a different key cannot vote for a meeting or intercept its approval", async () => {
  const left = setup(), right = setup(), other = setup();
  try {
    left.fin.db.saveVault({ownerName:"A",freeSlots:["late"]});
    const friends = [right,other].map(app => {
      app.fin.db.saveVault({ownerName:"민수",freeSlots:["late"]});
      const sharedSecret = crypto.randomUUID();
      const peer = left.fin.a2a.addPeer({name:"민수",endpointUrl:app.fin.url,sharedSecret});
      const back = app.fin.a2a.addPeer({name:"A",endpointUrl:left.fin.url,sharedSecret});
      return {app,peer,back,sharedSecret};
    });
    for (const [i,{app,peer,back}] of friends.entries()) {
      const {session,approval} = await left.fin.a2a.negotiateWithPeer({peerId:peer.id,topic:"점심",slot:"late"});
      const remote = app.fin.db.listA2ASessions()[0];
      expect(remote.peerId).toBe(back.id);
      await left.fin.agent.resolveApproval(approval!.id,"approved");
      const wrong = await fetch(left.fin.url + "/api/a2a/decision", {method:"POST",
        headers:{"x-fin-a2a-secret":friends[1-i].sharedSecret},body:JSON.stringify({
          sessionId:session.id,fromName:"민수",peerSessionId:remote.id,decision:"rejected",
        })});
      expect(wrong.status).toBe(404);
      await app.fin.agent.resolveApproval(remote.approvalId!,"approved");
      expect(left.fin.db.getA2ASession(session.id)?.status).toBe("confirmed");
      expect(app.fin.db.getA2ASession(remote.id)?.status).toBe("confirmed");
      let reason = "";
      const rejected = await left.fin.registry.get("booking_call")!.execute({sessionId:session.id}, {
        threadId:approval!.threadId, onBookingCall: outcome => { if ("error" in outcome) reason = outcome.error; },
      });
      expect(rejected.ok).toBe(false);
      expect(reason).toContain("약속은 확정됐지만 예약 정보가 연결되지 않았습니다");
      expect(left.fin.db.listCalls()).toHaveLength(0);
    }
    const duplicateKey = left.fin.a2a.addPeer({name:"민수",endpointUrl:other.fin.url,sharedSecret:friends[0].sharedSecret});
    const before=left.fin.db.listApprovals().length;
    const attempt=await right.fin.a2a.negotiateWithPeer({peerId:friends[0].back.id,topic:"다음 약속"});
    expect(attempt.session.status).toBe("failed");
    expect(left.fin.db.listApprovals()).toHaveLength(before);
    left.fin.db.deletePeer(duplicateKey.id);
  } finally { await left.close(); await right.close(); await other.close(); }
});

test("booking approval rechecks stock after any earlier read and fails closed on ambiguous content", async () => {
  const left=setup(), right=setup();
  const original=globalThis.fetch;
  let page="", hold=false, reads=0, sent=0;
  const started=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  const site=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(){
    reads++;
    const captured=page;
    if (hold) { started.resolve(); await release.promise; }
    return new Response(captured);
  }});
  globalThis.fetch=Object.assign(async (input:RequestInfo|URL,init?:RequestInit)=>{
    if (new URL(String(input)).hostname==="api.twilio.com") {
      sent++; return Response.json({sid:"QA",status:"completed"},{status:201});
    }
    return original(input,init);
  },{preconnect:original.preconnect});
  try {
    const sharedSecret=crypto.randomUUID();
    left.fin.db.saveVault({...twilio,ownerName:"A",freeSlots:["late"]});
    right.fin.db.saveVault({ownerName:"B",freeSlots:["late"]});
    const peer=left.fin.a2a.addPeer({name:"B",endpointUrl:right.fin.url,sharedSecret});
    right.fin.a2a.addPeer({name:"A",endpointUrl:left.fin.url,sharedSecret});
    const watcher=left.fin.watchers.createWatcher({name:"QA",url:site.url.href,kind:"keyword_absent",targetValue:"매진"});
    for (const html of ["매진","<p>매<em>진</em></p>","로그인 후 이용해 주세요. 카카오로 계속하기",
      "일시 점검 중",'<div>준비 중<span style="display: none !important">예약 가능</span></div>',
      "예약 가능하지 않습니다","매진 예약 가능","잔여 1석","예약 가능 여부 조회","Open menu","in-flight","예약 가능"]) {
      page="예약 가능";
      const plan=await left.api("a2a/sessions",{peerId:peer.id,topic:"QA",slot:"late",
        booking:{watcherId:watcher.id,venue:"QA",partySize:2,phoneNumber:phone.phoneNumber}},"POST");
      expect(plan.ok).toBe(true);
      const {session,approval}=await plan.json() as {session:{id:string};approval:{id:string}};
      await left.fin.agent.resolveApproval(approval.id,"approved");
      const pending=right.fin.db.listApprovals().find(a=>a.status==="pending")!;
      await right.fin.agent.resolveApproval(pending.id,"approved");
      const result=await left.api("a2a/sessions/"+session.id+"/call",{},"POST");
      const {call}=await result.json() as {call:{approvalId:string}};
      if (html==="in-flight") {
        hold=true;
        void left.fin.watchers.checkNow(watcher.id);
        await started.promise;
      }
      page=hold?"매진":html;
      const count=reads;
      const decision=left.fin.agent.resolveApproval(call.approvalId,"approved");
      hold=false;release.resolve();
      expect((await decision).status).toBe(html==="예약 가능"?"approved":"rejected");
      expect(reads-count).toBe(1);
      expect(sent).toBe(html==="예약 가능"?1:0);
    }
  } finally {
    release.resolve();globalThis.fetch=original;site.stop(true);await left.close();await right.close();
  }
}, 30000);

test("shipped skills bind a booking to a watcher, both approvals and the originating chat", async () => {
  const left=setup(), right=setup();
  let page="잔여 2석";
  const site=Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response(page)});
  try {
    const f=left.fin, sharedSecret=crypto.randomUUID();
    f.db.saveVault({ownerName:"A",freeSlots:["late"]});
    right.fin.db.saveVault({ownerName:"B",freeSlots:["late"]});
    const peer=f.a2a.addPeer({name:"B",endpointUrl:right.fin.url,sharedSecret});
    right.fin.a2a.addPeer({name:"A",endpointUrl:f.url,sharedSecret});
    const run=(name:string,args:Record<string,unknown>,threadId="default")=>
      f.registry.get(name)!.execute(args,{threadId});
    const w=await run("watcher_add",{name:"QA",kind:"keyword_present",targetValue:"잔여 2석",url:site.url.href});
    const watcherId=f.db.listWatchers()[0].id;
    expect(w.output).toContain(watcherId);
    const meeting={peerId:peer.id,topic:"식사",slot:"late",venue:"QA",watcherId,phoneNumber:phone.phoneNumber,partySize:2};
    page="매진";
    expect((await run("a2a_schedule",meeting)).ok).toBe(false);
    expect(right.fin.db.listApprovals()).toHaveLength(0);
    page="잔여 2석";
    expect((await run("a2a_schedule",{...meeting,partySize:3})).ok).toBe(false);
    expect(right.fin.db.listApprovals()).toHaveLength(0);
    expect((await run("a2a_schedule",{...meeting,slot:undefined})).ok).toBe(false);
    expect(right.fin.db.listApprovals()).toHaveLength(0);
    const staged=await run("a2a_schedule",meeting);
    const sessionId=f.db.listA2ASessions()[0].id;
    expect(staged.output).toContain(sessionId);
    await f.agent.resolveApproval(staged.approvalId!,"approved");
    expect((await run("booking_call",{sessionId})).ok).toBe(false);
    await right.fin.agent.resolveApproval(right.fin.db.listApprovals()[0].id,"approved");
    expect((await run("booking_call",{sessionId},"other")).ok).toBe(false);
    const stagedCall = f.db.getBookingCall(sessionId)!;
    expect(stagedCall.status).toBe("awaiting_approval");
    expect(f.db.getApproval(stagedCall.approvalId!)?.threadId).toBe("default");
    expect(right.fin.db.listCalls()).toHaveLength(0);
    expect((await run("booking_call", {sessionId, phoneNumber: "02-555-0177"})).ok).toBe(false);
    await f.a2a.syncSession(sessionId);
    expect(f.db.listCalls()).toHaveLength(1);
    let linked = "";
    const request=await f.registry.get("booking_call")!.execute({sessionId}, {
      threadId:"default", onBookingCall: outcome => { if ("callId" in outcome) linked = outcome.callId; },
    });
    expect(linked).toBe(f.db.listCalls()[0].id);
    expect(request.approvalId).toBe(stagedCall.approvalId);
    expect((await run("booking_call",{sessionId})).approvalId).toBe(request.approvalId);
    expect(f.db.listCalls()).toHaveLength(1);
    expect(f.db.listCalls()[0].status).toBe("awaiting_approval");
    page="매진";
    expect((await f.agent.resolveApproval(request.approvalId!,"approved")).status).toBe("rejected");
    const question=await run("phone_call",{...phone,slot:"2027-05-10 18:30 KST",partySize:3,seating:"별실"});
    expect(f.db.getApproval(question.approvalId!)?.details.goal).toContain("3명 별실 이용 가능 여부만 문의, 예약 금지");
  } finally {site.stop(true);await left.close();await right.close();}
});

test("the scheduling skill resolves one exact friend and refuses ambiguous or contradictory names before sharing", async () => {
  const owner = setup(), first = setup(), second = setup();
  try {
    owner.fin.db.saveVault({ownerName:"A", freeSlots:["late"]});
    const register = (friend: typeof first) => {
      const sharedSecret = crypto.randomUUID();
      friend.fin.db.saveVault({ownerName:"민영", freeSlots:["late"]});
      friend.fin.a2a.addPeer({name:"A",endpointUrl:owner.fin.url,sharedSecret});
      return owner.fin.a2a.addPeer({name:"민영",endpointUrl:friend.fin.url,sharedSecret});
    };
    const known = register(first);
    const schedule = (peerName: string, peerId?: string) => owner.fin.registry.get("a2a_schedule")!.execute(
      {peerName,peerId,topic:"저녁",slot:"late"}, {threadId:"default"});
    expect((await schedule("민")).ok).toBe(false);
    expect((await schedule("다른 친구", known.id)).ok).toBe(false);
    expect((await schedule("민영", "missing")).ok).toBe(false);
    expect(first.fin.db.listApprovals()).toHaveLength(0);
    expect((await schedule("민영")).ok).toBe(true);
    const other = register(second);
    expect((await schedule("민영")).ok).toBe(false);
    expect(first.fin.db.listApprovals()).toHaveLength(1);
    expect(second.fin.db.listApprovals()).toHaveLength(0);
    expect((await schedule("민영", other.id)).ok).toBe(true);
    expect(second.fin.db.listApprovals()).toHaveLength(1);
  } finally { await owner.close(); await first.close(); await second.close(); }
});

test("seating inquiries reject partial or impossible inputs before creating a card", async () => {
  const env = setup();
  try {
    const args = { ...phone, slot: "2028-02-29 18:30 KST", partySize: 3, seating: "창가석" };
    const skill = env.fin.registry.get("phone_call")!;
    for (const invalid of [
      { slot: "2027-02-29 18:30 KST" }, { slot: "2028-02-29 24:01 KST" },
      { slot: "2028-02-29 18:30" }, { seating: "좌석\n예약" },
      { seating: " " }, { partySize: 0 }, { partySize: 1.2 }, { seating: null },
    ]) {
      const result = await skill.execute({ ...args, ...invalid }, { threadId: "default" });
      expect(result.ok).toBe(false);
    }
    expect((await env.api("calls", args, "POST")).status).toBe(400);
    expect((await env.api("calls", { ...phone, slot: args.slot }, "POST")).status).toBe(400);
    expect(env.fin.db.listApprovals()).toHaveLength(0);
    expect(env.fin.db.listCalls()).toHaveLength(0);
  } finally { await env.close(); }
});

test("inquiry-only simulation declines booking and keeps the approved conditions after restart", async () => {
  const env = setup();
  const speed = process.env.FIN_FAST_TEST;
  process.env.FIN_FAST_TEST = "1";
  try {
    const inquiry = { slot: "2028-02-29 18:30 KST", partySize: 3, seating: "별실 창가석" };
    const res = await env.api("calls", { ...phone, goal: undefined, ...inquiry }, "POST");
    expect(res.status).toBe(200);
    await env.restart();
    const call = env.fin.db.listCalls()[0];
    expect(call.inquiry).toEqual(inquiry);
    expect(env.fin.db.getApproval(call.approvalId!)!.details.inquiry).toEqual(inquiry);
    await env.fin.agent.resolveApproval(call.approvalId!, "approved");
    for (let i = 0; i < 100 && !env.fin.db.getCall(call.id)?.endedAt; i++) await Bun.sleep(20);
    const saved = env.fin.db.getCall(call.id)!;
    expect(saved.status).toBe("completed");
    expect(saved.booking).toBeUndefined();
    expect(saved.summary).toContain("예약하지 않음");
    expect(saved.transcript.some(l => l.speaker === "fin" && l.text.includes("아니요"))).toBe(true);
    expect(JSON.stringify(saved)).not.toMatch(/접수 완료|접수되었습니다|예약자 성함/);
  } finally {
    if (speed === undefined) delete process.env.FIN_FAST_TEST;
    else process.env.FIN_FAST_TEST = speed;
    await env.close();
  }
});

test("a booking requires current stock and a shared time, even without a fixed slot", async () => {
  const left = setup(), right = setup();
  let page = "";
  const site = Bun.serve({ hostname:"127.0.0.1", port:0, fetch:() => new Response(page) });
  try {
    const f = left.fin, sharedSecret = crypto.randomUUID();
    f.db.saveVault({ ownerName:"A", freeSlots:["early"] });
    right.fin.db.saveVault({ ownerName:"B", freeSlots:["late"] });
    const peer = f.a2a.addPeer({ name:"B", endpointUrl:right.fin.url, sharedSecret });
    right.fin.a2a.addPeer({ name:"A", endpointUrl:f.url, sharedSecret });
    const w = f.watchers.createWatcher({name:"QA", url:site.url.href, kind:"keyword_absent", targetValue:"매진"});
    for (page of ["내일 좌석 오픈", "예약 재개 예정", "좌석 오픈?", "매진", "잔여 1석"]) {
      expect(await f.watchers.bookingAvailable(w.id,2)).toBe(false);
    }
    for (page of ["예약 재개", "좌석 오픈", "좌석 오픈됐습니다!"]) {
      expect(await f.watchers.bookingAvailable(w.id,2)).toBe(true);
    }
    for (page of ["QA / 좌석 오픈", "QA / 예약 재개", "QA / 잔여 3석"]) {
      expect(await f.watchers.bookingAvailable(w.id,2,"QA")).toBe(true);
      expect(await f.watchers.bookingAvailable(w.id,2,"다른 지점")).toBe(false);
      expect(await f.watchers.bookingAvailable(w.id,2)).toBe(false);
    }
    for (page of ["QA / 좌석 오픈 예정", "QA / 어제 예약 재개", "QA / 남은 좌석 오픈?", "QA / 내일 예약 가능", "QA / 잔여 1석", "QA / 예약 재개 후 매진"]) {
      expect(await f.watchers.bookingAvailable(w.id,2,"QA")).toBe(false);
    }
    page="좌석 오픈";
    const booking = {watcherId:w.id, venue:"QA", phoneNumber:"", partySize:2};
    const propose = () => left.api("a2a/sessions",{peerId:peer.id,topic:"QA",booking},"POST");
    expect((await propose()).status).toBe(409);
    expect(f.db.listApprovals()).toHaveLength(0);
    expect(right.fin.db.listA2ASessions()).toHaveLength(0);
    right.fin.db.saveVault({freeSlots:["early"]});
    expect((await propose()).ok).toBe(true);
    const approval = f.db.listApprovals()[0];
    await right.fin.agent.resolveApproval(right.fin.db.listApprovals()[0].id, "approved");
    await f.agent.resolveApproval(approval.id, "approved");
    expect(f.db.listCalls()).toHaveLength(0);
    const call = (phoneNumber:string) => left.api("a2a/sessions/" + approval.details.sessionId + "/call", {phoneNumber},"POST");
    expect((await call(phone.phoneNumber)).ok).toBe(true);
    expect((await call("02-555-0177")).status).toBe(409);
    const staged = f.db.listCalls()[0];
    const confirmed = f.db.getApproval(approval.id)!;
    f.db.upsertApproval({...confirmed, details:{...confirmed.details, booking:{...booking,partySize:3}}});
    expect((await f.agent.resolveApproval(staged.approvalId!,"approved")).status).toBe("rejected");
  } finally { site.stop(true); await left.close(); await right.close(); }
});
