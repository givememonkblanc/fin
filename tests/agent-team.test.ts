import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFinServer } from "../src/server";
import { localAdvisor, type Advisor, type TeamSpan } from "../src/server/brain/team";

const request = "민영이랑 2027년 4월 8일 15:30에 약속 잡아줘.";
const agreed = {task:"약속조율", slot:"2027-04-08 15:30", partySize:null, preference:"none"};
async function withTeam(advisor:Advisor | undefined, run:(ctx:{
  fin:ReturnType<typeof createFinServer>; spans:TeamSpan[]; prompts:string[]; send:(team?:unknown)=>Promise<Response>;
})=>Promise<void>) {
  const dir=mkdtempSync(join(tmpdir(),"fin-team-"));
  const disabled=process.env.FIN_DISABLE_MANTA;
  delete process.env.FIN_DISABLE_MANTA;
  const spans:TeamSpan[]=[], prompts:string[]=[];
  const fin=createFinServer({host:"127.0.0.1",port:0,dataDir:dir,dbPath:":memory:",token:crypto.randomUUID(),
    startHeartbeat:false,startTelegram:false,startWatchers:false,mantaCustomBin:process.execPath,
    advisor,recordTeam:span=>spans.push(span)});
  fin.manta.prompt=async (_,prompt)=>{prompts.push(prompt); return "확인했습니다.";};
  const send=(team?:unknown)=>fetch(fin.url+"/api/threads/default/send",{
    method:"POST",headers:{Authorization:"Bearer "+fin.token,"Content-Type":"application/json"},
    body:JSON.stringify({text:request,team}),
  });
  try { await run({fin,spans,prompts,send}); }
  finally {
    if (disabled===undefined) delete process.env.FIN_DISABLE_MANTA;
    else process.env.FIN_DISABLE_MANTA=disabled;
    await fin.stop();
    rmSync(dir,{recursive:true,force:true});
  }
}

test("two isolated readers have no tools and forward only validated fields to one Manta turn", async ()=>{
  const bodies:{messages:{content:string}[];tools?:unknown}[]=[];
  const sink=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
    bodies.push(await req.json() as typeof bodies[number]);
    const content=JSON.stringify({...agreed,slot:agreed.slot+(bodies.length===1?" KST":""),extra:"UNTRUSTED_TEXT"});
    return Response.json({choices:[{finish_reason:"stop",message:{content}}]});
  }});
  try {
    const advisor=localAdvisor({base:sink.url.origin+"/v1",model:"test",key:"test"});
    await withTeam(advisor,async ({send,prompts,spans})=>{
      expect((await send(true)).status).toBe(200);
      expect(bodies).toHaveLength(2);
      for (const body of bodies) {
        expect(body.tools).toBeUndefined();
        expect(body.messages).toHaveLength(2);
        expect(JSON.parse(body.messages[1].content)).toMatchObject({request,candidateKst:"2027-04-08 15:30 KST"});
        expect(JSON.stringify(body)).not.toContain("UNTRUSTED_TEXT");
      }
      expect(bodies[0].messages[0].content).not.toBe(bodies[1].messages[0].content);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("약속조율 · 2027-04-08 15:30 KST");
      expect(prompts[0]).not.toContain("UNTRUSTED_TEXT");
      expect(spans.map(s=>s.phase).sort()).toEqual(["fin_execute","fin_plan","fin_review"]);
      expect(spans.every(s=>s.trace===spans[0].trace)).toBe(true);
      // The mock replies without a proposal. Reader success cannot verify execution.
      expect(spans.filter(s=>s.result==="failed").map(s=>s.phase)).toEqual(["fin_execute"]);
      expect(spans.filter(s=>s.result==="ok")).toHaveLength(2);
      expect(JSON.stringify(spans)).not.toContain("민영");
      expect((await send()).status).toBe(200);
      expect(bodies).toHaveLength(2);
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).not.toContain("독립 검토 결과");
    });
  } finally { sink.stop(true); }
});

test("refusal, invalid dates, disagreement and provider failures cannot trigger actions or fallback", async ()=>{
  let other:unknown;
  await withTeam(async role=>{
    if (role==="fin_plan") return agreed;
    if (!other) throw new Error("SECRET");
    return other;
  },async ({fin,send,prompts,spans})=>{
    for (other of [null, {...agreed,slot:"2027-02-29 09:00"}, {...agreed,task:"중단"},
        {...agreed,partySize:3}, {...agreed,slot:null}, {...agreed,preference:"latest"}]) {
      const res=await send(true);
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain("SECRET");
      expect(spans.at(-1)).toMatchObject({phase:"fin_execute",result:"rejected"});
    }
    expect(prompts).toHaveLength(0);
    expect([...fin.db.listApprovals(),...fin.db.listCalls(),...fin.db.listA2ASessions(),...fin.db.listWatchers()]).toHaveLength(0);
  });
  await withTeam(async ()=>({...agreed, slot:"2027-04-08 14:30"}),async ({send,prompts,spans})=>{
    expect((await send(true)).status).toBe(200);
    expect(prompts).toHaveLength(0);
    expect(spans.at(-1)?.result).toBe("rejected");
  });
  await withTeam(undefined,async ({send,prompts})=>{
    expect((await send(true)).status).toBe(503);
    expect((await send("true")).status).toBe(400);
    expect(prompts).toHaveLength(0);
  });
  expect(()=>localAdvisor({base:"https://example.org/v1",model:"test",key:"test"})).toThrow();
});

test("a newer request cancels both readers before either can reach Manta", async ()=>{
  const ready=Promise.withResolvers<void>();
  let count=0;
  await withTeam(async (_,__,signal)=>{
    if (++count===2) ready.resolve();
    await new Promise<void>(resolve=>signal.addEventListener("abort",()=>resolve(),{once:true}));
    return agreed;
  },async ({fin,spans,prompts})=>{
    const old=fin.agent.handleUserPrompt("default",request,{team:true});
    await ready.promise;
    await fin.agent.handleUserPrompt("default","다른 요청");
    const previous=await old;
    expect(previous.steps?.some(s=>s.status==="running")).toBe(false);
    expect(spans.map(s=>s.result)).toEqual(["cancelled","cancelled","cancelled"]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("다른 요청");
  });
});

test("reviewers must not turn a ranked window into an appointment before lookup",async ()=>{
  const range="민영이랑 내일 13:00부터 16:00까지 가장 늦은 시간으로 약속 잡아줘";
  let slot:string|null="2027-04-08 16:00 KST";
  await withTeam(async (_,input)=>{
    if (!JSON.parse(input).calendarRequired) throw Error("missing calendar requirement");
    return {...agreed,slot,preference:"latest"};
  },async ({fin,prompts,spans})=>{
    await fin.agent.handleUserPrompt("window",range,{team:true});
    expect(spans.at(-1)?.result).toBe("rejected");
    expect(prompts).toHaveLength(0);
    slot=null;
    await fin.agent.handleUserPrompt("window",range,{team:true});
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("가장 늦은 공통 시간");
  });
});
