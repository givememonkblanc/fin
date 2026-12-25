import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createFinServer } from "../src/server";

async function fixture(run: (get: () => ReturnType<typeof createFinServer>, url: string, restart: () => Promise<void>) => Promise<void>) {
  const dataDir = mkdtempSync(join(tmpdir(), "fin-follow-"));
  const old = process.env.FIN_DISABLE_MANTA;
  delete process.env.FIN_DISABLE_MANTA;
  const site = Bun.serve({hostname:"127.0.0.1", port:0, fetch:() => new Response("준비 중")});
  const start = () => createFinServer({
    dataDir, host:"127.0.0.1", port:0, startWatchers:false, startHeartbeat:false,
    startTelegram:false, mantaCustomBin:process.execPath,
  });
  let fin = start();
  try {
    await run(() => fin, site.url.href, async () => { await fin.stop(); fin = start(); });
  } finally {
    if (old === undefined) delete process.env.FIN_DISABLE_MANTA;
    else process.env.FIN_DISABLE_MANTA = old;
    await fin.stop();
    site.stop(true);
    rmSync(dataDir, {recursive:true, force:true});
  }
}

const goal = "일정한 간격으로 지정할 문구가 나타나면 알려줘";

test("three consecutive clarification replies survive restart, bind the original request and produce a watch receipt", async () => {
  await fixture(async (get, url, restart) => {
    const ask = (s:string) => get().agent.handleUserPrompt("multi", s);
    get().manta.prompt = async () => "unexpected";
    expect((await ask(goal)).content).toContain("주소");
    await Bun.sleep(3);
    expect((await ask(url)).content).toContain("문구");
    await restart();
    let calls = 0;
    get().manta.prompt = async (threadId, _, cb) => {
      calls++;
      const turn = cb!.turn!;
      expect(turn.request).toBe(goal);
      expect(turn.watchEvidence()).toEqual({url, targetValue:"접수 시작", intervalSec:120});
      const fin = get();
      await fin.registry.execute(fin.registry.get("watcher_add")!,
        { url, kind:"keyword_present", targetValue:"접수 시작", intervalSec:120 },{threadId,turn});
      return "이미 접수가 시작됐습니다. 허위 완료";
    };
    expect((await ask("‘접수 시작’")).content).toContain("몇 초");
    await Bun.sleep(3);
    const result = await ask("2분마다");
    expect(calls).toBe(1);
    expect(get().db.listWatchers()).toHaveLength(1);
    expect(result.content).toContain("120초");
    expect(result.content).toContain("접수 시작");
    expect(result.content).not.toContain("허위 완료");
    expect(result.steps?.some(s => s.tool === "fin_watch" && s.status === "done")).toBe(true);
  });
});

test("fabricated completion of a requested watch or browser action cannot reach chat", async () => {
  await fixture(async (get, url) => {
    const fin = get();
    fin.manta.prompt = async () => "성공했어요. 거짓 결과";
    for (const text of [url+" 30초마다 ‘품절’이 사라지면 알려줘", url+" 페이지를 열고 현재 상태를 확인해줘"]) {
      const result = await fin.agent.handleUserPrompt(crypto.randomUUID(), text);
      expect(result.content).not.toContain("거짓 결과");
      expect(result.steps?.find(s => s.tool === "manta_core")?.status).toBe("error");
    }
    expect(fin.db.listWatchers()).toHaveLength(0);
  });
});

test("one read-only recovery after a lost reply uses the screen, never repeats the click and grounds the next question", async () => {
  await fixture(async (get,url,restart) => {
    const fin=get();
    let clicks=0, prompts=0;
    fin.browser.navigate=async () => ({title:"공연",url,textExcerpt:"배치도 보기",elements:[]});
    fin.browser.click=async () => {
      clicks++;
      return {title:"공연",url,textExcerpt:"남은 좌석 · D12 – D15",elements:[]};
    };
    fin.manta.prompt=async (threadId,prompt,cb)=>{
      const turn=cb!.turn!;
      const click=()=>fin.registry.execute(fin.registry.get("browser_click")!,{x:10,y:20},{threadId,turn});
      if (++prompts===1) {
        await fin.registry.execute(fin.registry.get("browser_open")!,{url},{threadId,turn});
        await click();
        return "";
      }
      expect(prompt).toContain("D12 – D15");
      expect((await click()).ok).toBe(false);
      expect(await cb!.onPermissionRequest!({title:"mcp__fin__fin_browser_click",kind:"other",details:{}})).toBe(false);
      return "좌석 D12–D15";
    };
    const result=await fin.agent.handleUserPrompt("show",url+" 좌석 배치도 버튼을 눌러서 자리를 확인해줘");
    expect(result.content).toContain("D12–D15");
    expect(result.steps?.find(s=>s.id==="fin_report")?.status).toBe("done");
    expect(prompts).toBe(2);
    expect(clicks).toBe(1);
    await restart();
    get().manta.prompt=async () => "다른 대화";
    expect((await get().agent.handleUserPrompt("show","그럼 몇 열이야?")).content).toBe("D열이에요. (D12–D15)");
    expect((await get().agent.handleUserPrompt("other","몇 열이야?")).content).toBe("다른 대화");
    expect(get().db.listApprovals()).toHaveLength(0);
  });
});

test("a requested click needs a click receipt, an unchanged button is not clicked twice, and inconsistent ranges are rejected", async () => {
  await fixture(async (get,url) => {
    const fin=get();
    let clicks=0;
    const page={url,title:"콘서트",textExcerpt:"좌석 A12–A15",elements:[]};
    fin.browser.navigate=async () => page;
    fin.browser.click=async () => { clicks++; return page; };
    for(const mode of ["skipped","repeat","changed","gate","loading"]) {
      fin.manta.prompt=async (threadId,_,cb)=>{
        const turn=cb!.turn!;
        const run=(tool:string,args={})=>fin.registry.execute(fin.registry.get(tool)!,args,{threadId,turn});
        fin.browser.navigate=async () => ({...page,loading:mode==="loading",humanGateDetected:mode==="gate"?"로그인 필요":undefined});
        await run("browser_open",{url});
        if (mode==="repeat" || mode==="changed" || mode==="gate") await run("browser_click",{x:55,y:20});
        if (mode==="repeat") await run("browser_click",{y:20,x:55});
        return "좌석 B1–B4";
      };
      const result=await fin.agent.handleUserPrompt(mode,url+" 좌석 버튼을 눌러서 확인해줘");
      expect(result.content).not.toContain("B1");
      expect(result.steps?.find(s=>s.tool==="manta_core")?.status).toBe("error");
      if (mode==="gate") expect(result.content).toContain("로그인");
      if (mode==="repeat") expect(result.content).toContain("다시 누르지");
    }
    expect(clicks).toBe(2);
  });
});

test("status questions use the same thread's last registration without re-registering or trusting an unrelated watch", async () => {
  await fixture(async (get,url) => {
    const fin=get();
    let called=0;
    fin.manta.prompt=async (threadId,_,cb)=>{
      called++;
      await fin.registry.execute(fin.registry.get("watcher_add")!,
        {url,kind:"keyword_absent",targetValue:"매진"}, {threadId,turn:cb!.turn});
      return "성공";
    };
    await fin.agent.handleUserPrompt("a",url+" 90초마다 ‘매진’이 사라지면 알려줘");
    const watch=fin.db.listWatchers()[0];
    expect(watch.intervalSec).toBe(90);
    fin.db.upsertWatcher({...watch,lastStatus:"error"});
    fin.db.upsertWatcher({...watch,id:"other",targetValue:"타인",createdAt:Date.now()+100});
    const result=await fin.agent.handleUserPrompt("a","그 감시 지금 어때?");
    expect(result.content).toContain("실패");
    expect(result.content).not.toContain("타인");
    expect((await fin.agent.handleUserPrompt("b","그 감시 지금 어때?")).content).toContain("찾지 못했어요");
    expect(called).toBe(1);
  });
});

test("clarification expiry is anchored to the first request, and other threads never supply answers", async () => {
  await fixture(async (get,url)=>{
    const fin=get();
    const requests:string[]=[];
    fin.manta.prompt=async (_,__,cb)=>{
      requests.push(cb!.turn!.request);
      return "새 대화";
    };
    await fin.agent.handleUserPrompt("watch",goal);
    const original=fin.db.listMessages("watch")[0];
    await fin.agent.handleUserPrompt("other","2분마다 확인하는 법을 설명해줘");
    await fin.agent.handleUserPrompt("watch",url);
    fin.db.upsertMessage({...original,createdAt:Date.now()-301000});
    await fin.agent.handleUserPrompt("watch","‘접수 시작’");
    expect(requests).not.toContain(goal);
    expect(requests.at(-1)).toBe("‘접수 시작’");
    expect(fin.db.listWatchers()).toHaveLength(0);
  });
});
