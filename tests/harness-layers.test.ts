import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { testTabs } from "../scripts/test-tabs";
import { findChromiumBinary } from "../src/server/browser/cdp";
import { createFinServer } from "../src/server/index";
import { instructions } from "../src/server/instructions";
import { checkSkills, selectSkills, skills } from "../src/server/skills/catalog";
import { ToolRegistry } from "../src/server/tools/registry";

async function withFin(run: (fin: ReturnType<typeof createFinServer>, dir: string) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fin-harness-"));
  const old = process.env.FIN_DISABLE_MANTA;
  delete process.env.FIN_DISABLE_MANTA;
  const fin = createFinServer({ host: "127.0.0.1", port: 0, dataDir: dir, dbPath: ":memory:",
    token: crypto.randomUUID(), startHeartbeat: false, startTelegram: false, startWatchers: false,
    mantaCustomBin: process.execPath });
  try { await run(fin, dir); }
  finally {
    if (old === undefined) delete process.env.FIN_DISABLE_MANTA;
    else process.env.FIN_DISABLE_MANTA = old;
    await fin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("skills reference registered tools and match the current task", () => {
  expect(() => checkSkills(new ToolRegistry())).toThrow("Unknown tool");
  const names = (text: string) => selectSkills(text).map(s => s.name);
  expect(names("https://example.com/booking/watch 열어 줘")).toEqual(["browser"]);
  expect(names("취소표가 뜨면 민지와 약속 잡고 예약해")).toEqual(["booking"]);
  expect(names("전화로 좌석 문의만 해. 예약하지 마")).toEqual(["phone"]);
  expect(names("강남 스시집 02-555-0199 내일 저녁 7시 예약 전화해줘")).toEqual(["phone"]);
  expect(names("전화번호 기억해 줘")).toEqual(["memory"]);
  expect(names("민지랑 내일 약속 잡아")).toEqual(["schedule"]);
  expect(names("https://example.com 에서 품절이 사라지면 알려줘")).toEqual(["watch"]);
  expect(names("내 PC 기기 이름을 기억해")).toEqual(["device", "memory"]);
  expect(names("안녕하세요")).toEqual([]);
});

test("authenticated preview agrees with MCP and the agent without creating work", () => withFin(async fin => {
  let calls = 0, prompt = "";
  fin.manta.prompt = async (_, text) => { calls++; prompt = text; return "번호를 알려주세요."; };
  const headers = { Authorization: "Bearer " + fin.token, "Content-Type": "application/json" };
  const connection = await fetch(fin.url + "/api/reef/connection", { headers });
  expect(await connection.json()).toEqual({ enabled: false });
  const url = fin.url + "/api/harness";
  const preview = (request: unknown) => fetch(url + "/preview", {
    headers, method: "POST", body: JSON.stringify({request}),
  });
  expect((await fetch(url)).status).toBe(401);
  expect((await fetch(url + "/preview", {method: "POST"})).status).toBe(401);
  const result = await fetch(url, { headers });
  const catalog = await result.json() as { tools: ReturnType<ToolRegistry["catalog"]>; instructions: unknown; skills: unknown };
  expect(catalog.instructions).toEqual(instructions);
  expect(catalog.skills).toEqual(skills);
  const mcp = await fetch(fin.url + "/mcp", { method: "POST", headers,
    body: JSON.stringify({jsonrpc:"2.0", id:1, method:"tools/list"}) });
  const {result: {tools}} = await mcp.json() as {result:{tools:{name:string; inputSchema:unknown}[]}};
  expect(tools.map(({name, inputSchema}) => ({name, inputSchema}))).toEqual(
    catalog.tools.map(t => ({name:"fin_"+t.name, inputSchema:t.inputSchema})));
  expect(tools).toHaveLength(18);
  for (const invalid of [" ", 12, "x".repeat(4001)]) expect((await preview(invalid)).status).toBe(400);
  const before = fin.db.listMessages("default");
  const request = "식당에 전화로 문의해 줘";
  expect(await (await preview(request)).json()).toEqual({skills:["phone"], tools:["lookup","place_search","clarify","phone_call"]});
  expect(calls).toBe(0);
  expect(fin.db.listMessages("default")).toEqual(before);
  const reply = await fin.agent.handleUserPrompt("default", "이전 대화 · 취소표 감시 후 약속과 예약\n" + request,
    {request, receivedAt: Date.now()});
  expect(calls).toBe(1);
  for (const rule of instructions) expect(prompt).toContain(rule.text);
  for (const skill of skills) expect(prompt.includes(skill.procedure)).toBe(skill.name === "phone");
  expect(reply.steps?.find(step => step.tool === "fin_skill")?.outputSummary).toContain("phone");
  await fin.agent.handleUserPrompt("default", "안녕하세요");
  expect(prompt).not.toContain("=== SKILL ");
  process.env.FIN_DISABLE_MANTA = "1";
  const blocked = await fin.agent.handleUserPrompt("default", "https://example.com 감시 후 민지와 약속 잡고 예약해");
  expect(blocked.content).toContain("Manta 연결");
  expect(fin.db.listWatchers()).toHaveLength(0);
  expect(fin.db.listCalls()).toHaveLength(0);
}));

test.skipIf(!findChromiumBinary() || !fs.existsSync("dist/web/index.html"))(
  "Vault harness tabs and preview work at phone width", () => withFin(async (fin, dir) => {
    const browser = await testTabs(dir);
    try {
      const tab = browser.tabs[0];
      const evaluate = (script: string) => browser.evaluate(tab, script);
      await tab.send("Emulation.setDeviceMetricsOverride", {width:375, height:812, deviceScaleFactor:1, mobile:true});
      await tab.send("Page.navigate", {url: fin.url + "/?token=" + fin.token});
      const click = async (text: string) => {
        for (let i=0; i<100; i++) {
          if (await evaluate(`(() => {const btn = [...document.querySelectorAll('button')].find(b =>
            b.textContent.includes("${text}") && !b.disabled); btn?.click(); return !!btn;})()`)) return;
          await Bun.sleep(50);
        }
        throw new Error("Missing button " + text);
      };
      await click("볼트");
      await click("도구 · 지침 · 스킬");
      for (const [title, count] of [["도구",18],["지침",5],["스킬",7]] as const) {
        await click(title + " " + count);
        await Bun.sleep(60);
        expect(await evaluate("document.querySelectorAll('.fin-harness details').length")).toBe(count);
        await evaluate("document.querySelector('.fin-harness summary').click()");
        expect(await evaluate("!!document.querySelector('.fin-harness details[open]')")).toBe(true);
        expect(await evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
      }
      await evaluate(`(() => {const el=document.querySelector('#harness-request');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'민지랑 약속 잡아');
        el.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      await click("실행 없이 확인");
      for (let i=0; i<60 && !(await evaluate("document.querySelector('.fin-harness [role=status] strong') !== null")); i++) await Bun.sleep(50);
      expect(await evaluate("document.querySelector('.fin-harness [role=status]').textContent")).toContain("a2a_schedule");
      expect(await evaluate("document.querySelector('.fin-reef .fin-pill').textContent")).toBe("미설정");
      expect(await evaluate("document.querySelectorAll('.fin-reef a').length")).toBe(0);
    } finally { await browser.close(); }
  }), 30_000);

test("a model cannot promote a watch or a quoted phrase into a booking", () => withFin(async fin => {
  let calls = 0;
  fin.manta.prompt = async (threadId, _, callbacks) => {
    calls++;
    const turn = callbacks!.turn!;
    expect(turn.bookingWatch).toBe(false);
    const res = await fin.registry.execute(fin.registry.get("watcher_add")!, {
      name: "영업", url: fin.url, kind: "keyword_present", targetValue: "예약해", intervalSec: 15, forBooking: true,
    }, {threadId, turn, onBookingCall: callbacks?.onBookingCall});
    expect(res.ok).toBe(false);
    expect(turn.watch).toBeUndefined();
    return "등록하지 않았습니다.";
  };
  await fin.agent.handleUserPrompt("default", "https://example.invalid ‘예약해’가 나타나면 알려줘. 예약하지 마.");
  expect(calls).toBe(1);
  expect(fin.db.listWatchers()).toHaveLength(0);
  expect(fin.db.listApprovals()).toHaveLength(0);
  expect(fin.db.listCalls()).toHaveLength(0);
}));

test("offline routing does not partially execute a multi-skill request or a negated phone call", () => withFin(async fin => {
  process.env.FIN_DISABLE_MANTA = "1";
  const multi = await fin.agent.handleUserPrompt("default", "민지랑 약속 잡고 02-555-0123에 전화해서 주차 문의해");
  expect(multi.content).toContain("여러 업무");
  await fin.agent.handleUserPrompt("default", "02-555-0123에 전화하지 마");
  expect(fin.db.listCalls()).toHaveLength(0);
  expect(fin.db.listApprovals()).toHaveLength(0);
}));

test("E1 verifies the configured Reef source and observation count without disclosing paths", async () => {
  const { checkE1Source } = await import("../scripts/e1-reef");
  const output = path.resolve("private-sample/results");
  let target = "";
  let source = "current";
  const server = Bun.serve({hostname:"127.0.0.1", port:0, fetch(req) {
    target = req.url;
    if (new URL(req.url).searchParams.get("id") !== Bun.SHA256.hash(output,"hex")) return new Response(null,{status:404});
    return Response.json({id:source, state:"connected", count:3});
  }});
  try {
    expect((await checkE1Source(output, server.port!, 3)).count).toBe(3);
    expect(target).not.toContain("private-sample");
    await expect(checkE1Source(output,server.port!,4)).rejects.toThrow();
    await expect(checkE1Source("other",server.port!)).rejects.toThrow();
    source = "skills";
    expect((await checkE1Source(output, server.port!, 3)).id).toBe("skills");
    source = "unknown";
    await expect(checkE1Source(output, server.port!)).rejects.toThrow();
  } finally { server.stop(true); }
});

test("lookup identifies the missing field and a synchronous question provider cannot ask twice",()=>withFin(async fin=>{
  const {ActionTurn}=await import("../src/server/brain/action-turn");
  const turn=new ActionTurn("수진과 2028년 2월 29일 13:00부터 15:00까지 약속을 잡아 주세요. 이른 순인지 늦은 순인지 먼저 물어 주세요. 전화는 하지 마세요.",()=>true);
  const slots=["2028-02-29 13:00 KST","2028-02-29 14:30 KST"];
  const lookup=fin.registry.get("lookup")!, question=fin.registry.get("clarify")!;
  const ctx={threadId:"default",turn};
  let asked=0;
  const data={peers:[{peerId:"a",name:"수진"}],ownerFree:slots,peerFree:{a:slots}};
  const result=await fin.registry.execute({...lookup,execute:async()=>({ok:true,output:JSON.stringify(data)})},{},ctx);
  expect(JSON.parse(result.output)).toEqual({missing:"preference",nextTool:"clarify",clarifyArgs:{field:"preference"}});
  const ask=(field:string)=>fin.registry.execute({...question,execute:async()=>{
    asked++;return {ok:true,output:JSON.stringify("가장 늦은 시간입니다.")};
  }},{field},ctx);
  expect((await ask("preference")).ok).toBe(true);
  expect(turn.meetingCandidate()?.slot).toBe(slots[1]);
  expect(turn.resumeAction()?.tool).toBe("a2a_schedule");
  expect((await ask("slot")).ok).toBe(false);
  expect((await ask("preference")).ok).toBe(false);
  expect(asked).toBe(1);
}));
