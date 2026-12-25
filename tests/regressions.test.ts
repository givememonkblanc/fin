import { objectInput } from "../src/server/tools/contract";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "bun:test";

import { FinDatabase } from "../src/server/db";
import { createFinServer } from "../src/server/index";
import { MantaEngineBridge, resolveMantaBinary } from "../src/server/manta/engine";
import { handleFinMcpRequest, McpApprovals } from "../src/server/manta/mcp-endpoint";
import { localIsoDate } from "../src/server/memory/store";
import { fetchCalendarEvents } from "../src/server/proactive/calendar";
import { Sentinel } from "../src/server/security/sentinel";
import { ToolRegistry } from "../src/server/tools/registry";
import type { ApprovalRequest } from "../src/shared/types";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "fin-check-"));
}

const binary = resolveMantaBinary();
test.skipIf(!binary || process.platform === "win32")("installed Manta initializes Fin MCP and discovers authenticated tools", async () => {
  const dir = tempDir();
  const fin = createFinServer({
    port: 0, dataDir: dir, dbPath: ":memory:", token: "test-mcp-token",
    startHeartbeat: false, startTelegram: false, startWatchers: false,
    // Keep the handshake independent of personal Manta settings and external providers.
    mantaCustomBin: "/bin/sh",
    mantaCustomArgs: ["-c", 'export HOME="$PWD" XDG_CONFIG_HOME="$PWD/config" XDG_DATA_HOME="$PWD/data"; exec "$0" --acp', binary!],
  });
  const methods: string[] = [];
  const proxy = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const body = await req.text();
      const response = await fetch(fin.url + "/mcp", { method: "POST", headers: req.headers, body });
      const payload = await response.json() as { result?: { tools?: { name: string }[] } };
      const method = JSON.parse(body).method;
      if (response.ok && req.headers.get("x-fin-thread") === "thr_test" &&
          (method !== "tools/list" || payload.result?.tools?.some((t) => t.name === "fin_browser_open"))) {
        methods.push(method);
      }
      return Response.json(payload, { status: response.status });
    },
  });
  try {
    fin.manta.setFinMcpServer(String(proxy.url), fin.token);
    const sid = await fin.manta.ensureSession("thr_test");
    expect(sid).toBeTruthy();
    expect(await fin.manta.ensureSession("thr_test")).toBe(sid);
    expect(methods).toEqual(["initialize", "notifications/initialized", "tools/list"]);
  } finally {
    proxy.stop(true);
    await fin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

test("concurrent ACP prompts isolate sessions, ignore stray updates and suspend idle timeout during approval", async () => {
  const dir = tempDir();
  const script = path.join(dir, "acp.ts");
  fs.writeFileSync(script, `
    import { createInterface } from "node:readline";
    const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
    let next = 0, current;
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") send({ id, result: {} });
      if (method === "session/new") send({ id, result: { sessionId: "s" + ++next } });
      if (method === "session/prompt") {
        const { sessionId } = params;
        current = { id, sessionId };
        send({ method: "session/request_permission", id: 99, params: {
          sessionId, toolCall: { kind: "execute" }, options: [{ kind: "allow_once", optionId: "yes" }]
        } });
        for (const sid of ["wrong", sessionId]) send({ method: "session/update", params: {
          sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: sid } }
        } });
      }
      if (id === 99 && !method) send({ id: current.id, result: {} });
    }
  `);
  const bridge = new MantaEngineBridge({
    cwd: dir, customBin: process.execPath, customArgs: [script], promptIdleMs: 250,
  });
  try {
    const bound: string[] = [];
    let late: ReturnType<typeof bridge.bookingHandler>;
    const run = (key: string) => bridge.prompt(key, "test", {
      onBookingCall: result => { if ("callId" in result) bound.push(key + "/" + result.callId); },
      onPermissionRequest: async () => {
        late?.({callId:"stale"});
        bridge.bookingHandler("unrelated")?.({callId:"other"});
        late = bridge.bookingHandler(key);
        late?.({callId:"current"});
        await Bun.sleep(400);
        return true;
      },
    });
    expect(await Promise.all([run("web"), run("tg_1"), run("web")])).toEqual(["s1", "s2", "s1"]);
    late?.({callId:"after"});
    expect(bound).toEqual(["web/current", "tg_1/current", "web/current"]);
  } finally {
    bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 10_000);

test("long MCP approvals can be polled only by the originating thread and execute once", async () => {
  const db = new FinDatabase(":memory:");
  const registry = new ToolRegistry();
  let count = 0;
  registry.register({
    name: "example", risk: "sensitive", description: "", inputSchema: objectInput(),
    execute: async () => ({ ok: true, output: "sent " + ++count }),
  });
  const approvals = new McpApprovals(10);
  const { promise, resolve } = Promise.withResolvers<"approved">();
  const call = (id: number, threadId: string, name: string, approvalId?: string) =>
    handleFinMcpRequest({ id, method: "tools/call", params: {
      name, arguments: { approvalId, _threadId: "wrong" },
    } }, {
      db, registry, threadId, approvals, sentinel: new Sentinel(),
      emit: () => {}, getSecrets: () => ({}), waitForApproval: () => promise,
    });
  try {
    const first = await call(1, "tg_1", "fin_example");
    const approval = db.listApprovals()[0];
    expect(approval.threadId).toBe("tg_1");
    expect(JSON.stringify(first.body)).toContain(approval.id);
    expect(count).toBe(0);
    resolve("approved");
    const poll = (id: number, thread: string) => call(id, thread, "fin_wait_for_approval", approval.id);
    expect(JSON.stringify((await poll(2, "web")).body)).toContain("Unknown or expired");
    const ready = await poll(3, "tg_1");
    expect(ready.body.id).toBe(3);
    expect(JSON.stringify(ready.body)).toContain("sent 1");
    await poll(4, "tg_1");
    expect(count).toBe(1);
  } finally {
    db.close();
  }
});

test("startup expires all live approvals beyond the UI limit and keeps ordinary ones", () => {
  const db = new FinDatabase(":memory:");
  try {
    const approval: ApprovalRequest = {
      id: "old", threadId: "default", category: "booking", title: "test", summary: "",
      createdAt: 1, status: "pending", details: { mantaPermission: true },
    };
    db.upsertApproval(approval);
    for (let i = 0; i < 101; ++i) {
      db.upsertApproval({ ...approval, id: String(i), createdAt: i + 2, details: { fromMantaMcp: true } });
    }
    db.upsertApproval({ ...approval, id: "local", details: {} });
    db.expireStaleLiveApprovals();
    expect(db.getApproval("old")?.status).toBe("rejected");
    expect(db.getApproval("100")?.resolutionNote).toContain("만료");
    expect(db.getApproval("local")?.status).toBe("pending");
  } finally {
    db.close();
  }
});

test("calendar shares remote downloads across time windows and logs use local dates", async () => {
  expect(localIsoDate(new Date(2026, 11, 19, 0, 30))).toBe("2026-12-19");
  let hits = 0;
  const feed = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      hits++;
      return new Response("BEGIN:VEVENT\nSUMMARY:Fin\nDTSTART:20261220T020000Z\nEND:VEVENT");
    },
  });
  try {
    const load = (days: number) => fetchCalendarEvents(String(feed.url), Date.UTC(2026, 11, 18), days);
    const [short, long] = await Promise.all([load(1), load(3)]);
    expect(short).toHaveLength(0);
    expect(long).toHaveLength(1);
    expect(await load(3)).toHaveLength(1);
    expect(hits).toBe(1);
  } finally {
    feed.stop(true);
  }
});

test("static assets stay inside the web root and bootstrap does not query the device hub", async () => {
  const dir = tempDir();
  const webDistDir = path.join(dir, "web");
  fs.mkdirSync(webDistDir);
  fs.mkdirSync(path.join(dir, "web-backup"));
  fs.writeFileSync(path.join(dir, "web-backup", "private.txt"), "private");
  fs.writeFileSync(path.join(webDistDir, "index.html"), "app");
  fs.symlinkSync(path.join(dir, "web-backup", "private.txt"), path.join(webDistDir, "link.txt"));
  let hits = 0;
  const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    hits++;
    return Response.json([{ node_id: "test" }]);
  } });
  const fin = createFinServer({
    port: 0, dataDir: dir, dbPath: ":memory:", webDistDir, token: "test-token",
    startHeartbeat: false, startWatchers: false, startTelegram: false,
  });
  const headers = { Authorization: "Bearer " + fin.token };
  try {
    expect(await (await fetch(fin.url + "/link.txt")).text()).toBe("app");
    await fetch(fin.url + "/api/vault", {
      method: "PUT", headers, body: JSON.stringify({ mantaHubUrl: String(hub.url) }),
    });
    await fetch(fin.url + "/api/bootstrap", { headers });
    await Bun.sleep(50);
    expect(hits).toBe(0);
    expect(await (await fetch(fin.url + "/api/devices", { headers })).json()).toEqual({
      devices: [{ node_id: "test" }],
    });
    expect(hits).toBe(1);
  } finally {
    hub.stop(true);
    await fin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("watchers ignore failures, deduplicate alerts across recovery, and rearm on a real transition", async () => {
  const dir = tempDir();
  let page = "매진";
  let status = 200;
  const site = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => new Response(page, { status }),
  });
  const fin = createFinServer({
    port: 0, dataDir: dir, dbPath: ":memory:", token: "test-watcher-token",
    startHeartbeat: false, startTelegram: false, startWatchers: false,
  });
  try {
    const url = site.url.href;
    const watcher = fin.watchers.createWatcher({ name: "ticket", url, kind: "keyword_absent", targetValue: "매진" });
    const check = () => fin.watchers.checkNow(watcher.id);
    expect((await check()).watcher.lastStatus).toBe("ok");
    page = "temporarily unavailable";
    status = 503;
    expect((await check()).watcher.lastStatus).toBe("error");
    expect((await fin.heartbeat.runOnce()).summary).toContain("감시 확인 실패 1건");
    status = 200;
    page = "<body>  </body>";
    expect((await check()).watcher.lastStatus).toBe("error");
    expect(fin.db.listSuggestions().filter((s) => s.source === "watcher")).toHaveLength(0);
    page = "예매 가능";
    await Promise.all([check(), check()]);
    expect(fin.db.listSuggestions().filter((s) => s.source === "watcher")).toHaveLength(1);
    status = 503;
    await check();
    status = 200;
    expect((await check()).suggestion).toBeUndefined();
    page = "매진";
    await check();
    page = "예매 가능";
    expect((await check()).suggestion?.prompt).toBe(url);
    page = "매진";
    await check();
    page = "&#xB9E4;&#51652;";
    expect((await check()).suggestion).toBeUndefined();
    const text = fin.watchers.createWatcher({ name:"본문", url, kind:"text_change", targetValue:"" });
    page = "<p>매진 안내</p>";
    await fin.watchers.checkNow(text.id);
    page = "<title>예매 가능</title><p>매진&nbsp;안내</p><section hidden><span>결제</span></section>";
    expect((await fin.watchers.checkNow(text.id)).watcher.lastStatus).toBe("ok");
    page = "<p>예매 가능</p>";
    expect((await fin.watchers.checkNow(text.id)).suggestion?.prompt).toBe(url);
    for (const price of ["12000원", "12,000원", "₩12000", "₩12,000", "판매가 12,000"]) {
      const priceWatcher = fin.watchers.createWatcher({ name: price, url, kind: "price_below", targetValue: "15,000원" });
      page = "상품 번호 1234 조회수 2,500회 배송비 3,000원 <span hidden>9,000원</span> 정가 16,000원";
      expect((await fin.watchers.checkNow(priceWatcher.id)).watcher.lastStatus).toBe("ok");
      page = price;
      expect((await fin.watchers.checkNow(priceWatcher.id)).watcher.lastStatus).toBe("triggered");
    }
  } finally {
    site.stop(true);
    await fin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid watcher conditions, phone numbers and browser URLs fail before creating work", async () => {
  const dir = tempDir();
  const fin = createFinServer({
    port: 0, dataDir: dir, dbPath: ":memory:", token: "test-validation-token",
    startHeartbeat: false, startTelegram: false, startWatchers: false,
  });
  try {
    const post = (path: string, body: object) => fetch(fin.url + "/api/" + path, {
      method: "POST", headers: { Authorization: `Bearer ${fin.token}` }, body: JSON.stringify(body),
    });
    for (const body of [
      { url: "invalid" },
      { url: fin.url, kind: "keyword_absent", targetValue: " " },
      { url: fin.url, kind: "price_below", targetValue: "-5" },
      { url: fin.url, kind: "price_below", targetValue: "100abc" },
    ]) expect((await post("watchers", body)).status).toBe(400);
    expect((await post("calls", { calleeName: "가게", phoneNumber: "abc", goal: "문의" })).status).toBe(400);
    expect((await post("browser/open", { url: "  " })).status).toBe(400);
    expect((await post("browser/click", { x: 5, y: 10 })).status).toBe(409);
    expect(fin.db.listWatchers()).toHaveLength(0);
    expect(fin.db.listApprovals()).toHaveLength(0);
    expect(fin.db.listCalls()).toHaveLength(0);
    expect(fin.browser.getState().active).toBe(false);
  } finally {
    await fin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("offline assistant preserves precise watcher conditions and does not guess a friend", async () => {
  const dir = tempDir();
  const old = process.env.FIN_DISABLE_MANTA;
  process.env.FIN_DISABLE_MANTA = "1";
  let proposals = 0;
  const local = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (req.method === "POST") proposals++;
    return new Response("대기 접수 중 / 오후반 마감 / 3,750원");
  } });
  const fin = createFinServer({host: "127.0.0.1", port: 0, dataDir: dir, dbPath: ":memory:",
    startHeartbeat: false, startWatchers: false, startTelegram: false });
  const ask = (text: string) => fin.agent.handleUserPrompt("default", text);
  try {
    const url = local.url.href;
    await ask(url + " 이 페이지에서 45초마다 ‘대기 접수’ 문구가 보이면 알려줘");
    expect(fin.db.listWatchers()[0]).toMatchObject({ targetValue:"대기 접수", kind:"keyword_present",
      intervalSec:45, lastStatus:"triggered" });
    await ask(url + " 2분 간격으로 본문에 \"오전반 마감\" 표시가 없어지면 알려주세요");
    expect(fin.db.listWatchers()[0]).toMatchObject({ targetValue:"오전반 마감", kind:"keyword_absent",
      intervalSec:120, lastStatus:"triggered" });
    await ask(url + " 30초마다 최저가 3,750원 이하인지 감시해줘");
    expect(fin.db.listWatchers()[0]).toMatchObject({ targetValue:"3750", kind:"price_below", intervalSec:30 });
    expect((await ask(url + " 2초마다 감시해줘")).content).toContain("15초");
    expect(fin.db.listWatchers()).toHaveLength(3);
    const watch = fin.registry.get("watcher_add")!;
    await watch.execute({name:"QA",url,kind:"text_change",intervalSec:75},{threadId:"default"});
    expect(fin.db.listWatchers()[0].intervalSec).toBe(75);
    const peer = { name:"준하", endpointUrl:local.url.origin, sharedSecret:"test" };
    fin.a2a.addPeer(peer);
    await ask("진우하고 내일 약속 잡아줘");
    await ask("김준하하고 내일 약속 잡아줘");
    fin.a2a.addPeer(peer);
    await ask("준하하고 저녁 약속 잡아줘");
    expect(proposals).toBe(0);
    expect(fin.db.listA2ASessions()).toHaveLength(0);
    fin.db.deletePeer(fin.db.listPeers()[0].id);
    expect((await ask("준하하고 내일 약속 잡아줘")).content).toContain("날짜와 시간");
    expect(proposals).toBe(0);
    fin.db.saveVault({freeSlots:["2028-06-13 15:30 KST"]});
    await ask("준하하고 2028-06-13 15:30 KST 약속 잡아줘");
    expect(proposals).toBe(1);
  } finally {
    if (old === undefined) delete process.env.FIN_DISABLE_MANTA;
    else process.env.FIN_DISABLE_MANTA = old;
    local.stop(true);
    await fin.stop();
    fs.rmSync(dir, {recursive:true,force:true});
  }
});

test("empty, interrupted and failed ACP replies never become success or replay a prompt", async () => {
  const dir = tempDir();
  const script = path.join(dir, "status.ts");
  fs.writeFileSync(script, `
    import { createInterface } from "node:readline";
    const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
    let calls = 0;
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") send({ id, result: {} });
      if (method === "session/new") send({ id, result: { sessionId: "test" } });
      if (method !== "session/prompt") continue;
      calls++;
      if (calls === 5 || calls === 7) {
        send({id, error:{code:-1, message:"private provider error"}});
        continue;
      }
      const text = ["", "   ", "완료했습니다", "완료했습니다", "", "정상 답변 " + calls, "",
        "<｜DSML｜tool_calls><｜DSML｜invoke name='phone_call'>가짜 요청</｜DSML｜invoke></｜DSML｜tool_calls>"][calls - 1];
      if (text) send({method:"session/update",params:{sessionId:params.sessionId,
        update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});
      send({id, result:{stopReason:calls === 3 ? "cancelled" : calls === 4 ? "max_tokens" : "end_turn"}});
    }
  `);
  const old = process.env.FIN_DISABLE_MANTA;
  delete process.env.FIN_DISABLE_MANTA;
  const fin = createFinServer({
    port: 0, dataDir: dir, dbPath: ":memory:", token: crypto.randomUUID(),
    startHeartbeat: false, startTelegram: false, startWatchers: false,
    mantaCustomBin: process.execPath, mantaCustomArgs: [script],
  });
  try {
    for (let i = 0; i < 5; i++) {
      const reply = await fin.agent.handleUserPrompt("default", "문의해 줘");
      expect(reply.content).toContain("결과를 확인할 수 없습니다");
      expect(reply.content).not.toContain("완료했습니다");
      expect(reply.content).not.toContain("private provider error");
      expect(reply.steps?.find(s => s.tool === "manta_core")?.status).toBe("error");
      expect(fin.db.listMessages("default").find(m => m.id === reply.id)?.content).toBe(reply.content);
      expect(fin.db.getThread("default")?.status).toBe("idle");
    }
    const ok = await fin.agent.handleUserPrompt("default", "일반 질문");
    expect(ok.content).toBe("정상 답변 6");
    expect(ok.steps?.find(s => s.tool === "manta_core")?.status).toBe("done");
    fin.db.upsertSuggestion({ id:"unknown-acp", source:"system", title:"QA", body:"QA",
      prompt:"문의해 줘", status:"active", createdAt:Date.now() });
    const accept = () => fetch(fin.url + "/api/suggestions/unknown-acp/accept", {
      method: "POST", headers: { Authorization: "Bearer " + fin.token },
      body: JSON.stringify({ threadId: "default" }),
    });
    expect((await accept()).status).toBe(502);
    expect(fin.db.listSuggestions().find(s => s.id === "unknown-acp")?.status).toBe("unknown");
    expect((await accept()).status).toBe(409);
    expect(fin.db.listMessages("default").filter(m => m.role === "user")).toHaveLength(7);
    const malformed = await fin.agent.handleUserPrompt("default", "전화 문의");
    expect(malformed.content).toContain("결과를 확인할 수 없습니다");
    expect(malformed.content).not.toContain("DSML");
    expect(malformed.steps?.find(s => s.tool === "manta_core")?.status).toBe("error");
    expect(fin.db.listCalls()).toHaveLength(0);
  } finally {
    if (old === undefined) delete process.env.FIN_DISABLE_MANTA;
    else process.env.FIN_DISABLE_MANTA = old;
    await fin.stop();
    fs.rmSync(dir, {recursive:true, force:true});
  }
}, 15_000);

test("booking replies follow the bound call, reject cross-thread records and ignore invented model confirmations", async () => {
  const dir = tempDir();
  const old = process.env.FIN_DISABLE_MANTA;
  delete process.env.FIN_DISABLE_MANTA;
  const fin = createFinServer({
    port: 0, dataDir: dir, dbPath: ":memory:", token: crypto.randomUUID(),
    startHeartbeat: false, startTelegram: false, startWatchers: false, mantaCustomBin: process.execPath,
  });
  try {
    fin.db.saveVault({twilioAccountSid:"QA", twilioAuthToken:"QA-test", twilioFromNumber:"0000000000"});
    const stage = (threadId:string, calleeName:string) => fin.calls.requestCall({
      threadId, calleeName, phoneNumber:"00000001234", goal:"QA",
      booking:{slot:"2027-04-08 15:30 KST",partySize:3,sessionId:threadId,watcherId:"QA"},
    });
    const {call,approval} = stage("default","하늘정원");
    const other = stage("another","다른 매장");
    fin.manta.prompt = async (_thread, _text, callbacks) => {
      callbacks?.onBookingCall?.({callId:call.id});
      callbacks?.onBookingCall?.({callId:other.call.id});
      callbacks?.onBookingCall?.({callId:call.id});
      callbacks?.onTextDelta?.("예약 확정 · 확인번호 FAKE");
      return "예약 확정 · 확인번호 FAKE";
    };
    const run = () => fin.agent.handleUserPrompt("default","예약 확인");
    const pending = await run();
    expect(pending.approvalId).toBe(approval.id);
    expect(pending.content).toBe("하늘정원 · 2027-04-08 15:30 KST · 3명 · 승인 대기 · 예약 미확인");
    expect(pending.steps?.filter(s => s.tool === "booking_call")).toHaveLength(1);
    fin.db.upsertCall({...call, status:"completed", providerSid:"CA_QA", endedAt:Date.now()});
    expect((await run()).content).toContain("통화 종료 · 예약 미확인");
    const receipt = {providerSid:"CA_QA",venue:"하늘정원",slot:call.booking!.slot,partySize:3,reference:"QA-123"};
    expect(fin.calls.recordReceipt(call.id, receipt)).not.toBeNull();
    const confirmed = await run();
    expect(confirmed.content).toBe("하늘정원 · 2027-04-08 15:30 KST · 3명 · 예약 확정 · 확인번호 QA-123");
    expect(fin.db.listCalls()).toHaveLength(2);
    fin.manta.prompt = async (_thread, _text, callbacks) => {
      callbacks?.onBookingCall?.({error:"약속은 확정됐지만 예약 정보가 연결되지 않았습니다."});
      return "상대방 승인 대기";
    };
    const blocked = await run();
    expect(blocked.content).toContain("예약 정보가 연결되지 않았습니다");
    expect(blocked.content).not.toContain("상대방 승인 대기");
    expect(blocked.steps?.find(s => s.tool === "manta_core")?.status).toBe("error");
    fin.manta.prompt = async () => "작업을 완료했습니다.";
    expect((await run()).content).toContain("결과를 확인할 수 없습니다");
    fin.manta.prompt = async (_thread, _text, callbacks) => {
      callbacks?.onToolUpdate?.({id:"only-lookup", title:"lookup", status:"done"});
      return "완료했습니다!";
    };
    expect((await run()).content).toContain("결과를 확인할 수 없습니다");
    fin.manta.prompt = async () => "일반 응답";
    expect((await run()).content).toBe("일반 응답");
  } finally {
    if (old === undefined) delete process.env.FIN_DISABLE_MANTA;
    else process.env.FIN_DISABLE_MANTA = old;
    await fin.stop();
    fs.rmSync(dir, {recursive:true, force:true});
  }
});

test("only a linked, newly matched watch can resume a booking once in the same chat", async () => {
  const dir = tempDir();
  const old = process.env.FIN_DISABLE_MANTA;
  delete process.env.FIN_DISABLE_MANTA;
  let page = "", reads = 0;
  const site = Bun.serve({ hostname:"127.0.0.1", port:0, fetch:() => { reads++; return new Response(page); } });
  const fin = createFinServer({
    host:"127.0.0.1", port:0, dataDir:dir, dbPath:":memory:", token:crypto.randomUUID(),
    startHeartbeat:false, startTelegram:false, startWatchers:false, mantaCustomBin:process.execPath,
  });
  try {
    for (const mode of ["due","refreshed","unmatched","disabled","started","ordinary","slow","superseded","unspecified"]) {
      let turns = 0, id = "";
      page = "준비 중";
      reads = 0;
      fin.manta.prompt = async (threadId, text, callbacks) => {
        callbacks?.onStart?.();
        turns++;
        if (turns === 2) {
          expect(threadId).toBe(mode);
          expect(text).toContain(id);
          expect(text).not.toContain("비공개");
          expect(text).toContain("=== SKILL booking");
          expect(text).toContain("booking_call");
          expect(text).not.toContain("watcher_add");
          return "예약 확정";
        }
        await fin.registry.get("watcher_add")!.execute({
          name:mode, url:site.url.href, kind:"keyword_present", targetValue:"좌석 오픈",
          intervalSec:mode === "slow" ? 60 : 15, forBooking:mode !== "ordinary",
        }, {threadId, turn: callbacks?.turn, onBookingCall: outcome => {
          if (!("watchId" in outcome)) throw new Error("unexpected signal");
          id = outcome.watchId;
          const checkedAt = Date.now() - 61_000;
          fin.db.upsertWatcher({...fin.db.getWatcher(id)!, lastCheckedAt:checkedAt, enabled:mode !== "disabled"});
          callbacks?.onBookingCall?.({watchId:id, checkedAt});
        }});
        if (mode !== "unmatched") page = "좌석 오픈 비공개";
        if (mode === "refreshed") await fin.watchers.checkNow(id);
        if (mode === "started") callbacks?.onBookingCall?.({actionStarted:true});
        if (mode === "superseded") fin.db.upsertMessage({
          id:"new-request", threadId, createdAt:Date.now()+50, role:"user", content:"취소",
        });
        return "감시 등록";
      };
      const result = await fin.agent.handleUserPrompt(mode, site.url.href + " " + (mode === "ordinary" ? "감시해 줘" :
        mode==="unspecified" ? "좌석을 감시하다가 자리가 나면 민지랑 약속 잡고 예약해 줘" :
        (mode==="slow" ? "60" : "15")+"초마다 '좌석 오픈'이 보이면 민지랑 약속 잡고 예약해 줘"));
      if (mode==="unspecified") {
        expect(turns).toBe(1);
        expect(reads).toBe(0);
        expect(fin.db.listWatchers().some(w=>w.name===mode)).toBe(false);
        continue;
      }
      const continued = mode === "due" || mode === "refreshed";
      expect(turns).toBe(continued ? 2 : 1);
      expect(reads).toBe(continued || mode === "unmatched" || mode === "superseded" ? 2 : 1);
      if (continued) expect(result.content).toContain("기록을 확인하지 못했습니다");
      if (mode === "superseded") expect(fin.db.getThread(mode)?.status).toBe("running");
      if (mode === "ordinary") expect(id).toBe("");
    }
    const watch = fin.db.listWatchers().find(w => w.name === "unmatched")!;
    const waiting = fin.watchers.nextBookingSignal(watch.id, watch.lastCheckedAt!);
    fin.watchers.stop();
    expect(await waiting).toBe(false);
    expect(fin.db.listApprovals()).toHaveLength(0);
    expect(fin.db.listCalls()).toHaveLength(0);
  } finally {
    if (old === undefined) delete process.env.FIN_DISABLE_MANTA;
    else process.env.FIN_DISABLE_MANTA = old;
    site.stop(true);
    await fin.stop();
    fs.rmSync(dir, {recursive:true, force:true});
  }
});
