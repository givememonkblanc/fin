import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFinServer } from "../src/server";
import { bookingTasks } from "../src/shared/types";
import { prepareBookingCall } from "../src/server/a2a/booking";
import type { TeamSpan } from "../src/server/brain/team";

const slot = "2028-06-13 15:30 KST";
const venue = "하늘정원", phoneNumber = "00000001234";
async function fixture(run:(x:{
  fin:ReturnType<typeof createFinServer>; spans:TeamSpan[]; request:string; url:string;
  traffic:{reads:number;posts:number; stock:string};
})=>Promise<void>) {
  const dir=mkdtempSync(join(tmpdir(),"fin-checklist-"));
  const disabled=process.env.FIN_DISABLE_MANTA;
  delete process.env.FIN_DISABLE_MANTA;
  const traffic={reads:0,posts:0,stock:"입장 가능"};
  const site=Bun.serve({hostname:"127.0.0.1",port:0,fetch(req){
    if (req.method === "POST") {
      traffic.posts++;
      return Response.json({status:"agreed",matchedSlot:slot,matchedVenue:venue,sessionId:"remote"});
    }
    return new Response(++traffic.reads === 1 ? "입장 가능" : traffic.stock);
  }});
  const spans:TeamSpan[]=[];
  const fin=createFinServer({host:"127.0.0.1",port:0,dataDir:dir,dbPath:":memory:",token:crypto.randomUUID(),
    startHeartbeat:false,startTelegram:false,startWatchers:false,mantaCustomBin:process.execPath,
    recordTeam:span=>spans.push(span)});
  try {
    fin.db.saveVault({freeSlots:[slot]});
    fin.a2a.addPeer({name:"수진",endpointUrl:site.url.origin,sharedSecret:crypto.randomUUID()});
    const url=site.url.href;
    const request=url+" 에서 15초마다 '입장 가능'이 보이면 수진이랑 2028년 6월 13일 오후 3시 반으로 조율하고 양쪽 승인 후 하늘정원 "+phoneNumber+"에 3명 전화 예약해줘.";
    await run({fin,spans,request,url,traffic});
  } finally {
    if (disabled===undefined) delete process.env.FIN_DISABLE_MANTA;
    else process.env.FIN_DISABLE_MANTA=disabled;
    site.stop(true);
    await fin.stop();
    rmSync(dir,{recursive:true,force:true});
  }
}

test("only a grounded read can resume once, never a stale, exhausted, ambiguous or uncertain turn", async ()=>{
  await fixture(async ({fin,spans,request,traffic})=>{
    for (const mode of ["resume","incomplete","missing","stale","unknown","budget","invalid","approval","bypass"]) {
      let prompts=0;
      fin.manta.prompt=async (threadId,_,cb)=>{
        prompts++;
        const turn=cb!.turn!;
        const execute=(name:string,args={})=>fin.registry.execute(fin.registry.get(name)!,args,{threadId,turn});
        await execute("lookup");
        if (mode==="stale") fin.db.upsertMessage({threadId,id:"new",role:"user",createdAt:Date.now()+30,content:"그만"});
        if (mode==="invalid") turn.invalidCall("invalid");
        if (mode==="approval") cb?.onBookingCall?.({actionStarted:true});
        if (mode==="bypass") await execute("phone_call",{calleeName:venue,phoneNumber,goal:"예약"});
        cb?.onRun?.({outcome:mode==="unknown"?"unknown_effect":mode==="incomplete"?"incomplete":"turn_finished",
          modelAttempts:1,toolCalls:1,tokens:1,exhausted:mode==="budget"});
        return "매장 예약이 성공했습니다. 확인번호 FAKE";
      };
      const msg=await fin.agent.handleUserPrompt(mode,mode==="missing"?request.replace("3명",""):request);
      expect(prompts).toBe(["resume","incomplete"].includes(mode)?2:1);
      expect(msg.content).not.toContain("FAKE");
      expect(msg.bookingProgress?.state).toBe(mode==="missing" ? "waiting" : "blocked");
      if (mode==="missing") expect(msg.content).toContain("몇 명");
      expect(fin.db.listMessages(mode).find(m=>m.id===msg.id)?.bookingProgress).toEqual(msg.bookingProgress);
    }
    expect(traffic.reads+traffic.posts).toBe(0);
    expect(fin.db.listCalls()).toHaveLength(0);
    expect(spans.filter(s=>s.phase==="fin_replan")).toHaveLength(2);
    expect(JSON.stringify(spans)).not.toContain(phoneNumber);
  });
});

test("recovery rejects a changed interval, keyword or polarity and does not repeat registration",async ()=>{
  await fixture(async ({fin,url,request,traffic})=>{
    for (const change of [{intervalSec:20},{targetValue:"다른 문구"},{kind:"keyword_present"}]) {
      let prompts=0;
      fin.manta.prompt=async (threadId,_,cb)=>{
        const turn=cb!.turn!;
        const tool=++prompts===1 ? "lookup" : "watcher_add";
        await fin.registry.execute(fin.registry.get(tool)!,tool==="lookup"?{}:
          {url,kind:"keyword_absent",targetValue:"매진",intervalSec:15,forBooking:true,...change},{threadId,turn});
        return "예약 확정";
      };
      const msg=await fin.agent.handleUserPrompt("default",request.replace("'입장 가능'이 보이면","‘매진’ 문구가 없어지면"));
      expect(prompts).toBe(2);
      expect(msg.bookingProgress?.state).toBe("blocked");
    }
    expect(traffic.reads).toBe(0);
    expect(fin.db.listWatchers()).toHaveLength(0);
  });
});

for (const stock of ["매진", "잔여 2석", "입장 가능"]) {
  test("linked booking checks fresh stock before one proposal · "+stock, async ()=>{
    await fixture(async ({fin,spans,request,url,traffic})=>{
      traffic.stock=stock;
      let prompts=0;
      fin.manta.prompt=async (threadId,_,cb)=>{
        const turn=cb!.turn!;
        const execute=(name:string,args={})=>fin.registry.execute(fin.registry.get(name)!,args,{threadId,turn,onBookingCall:cb?.onBookingCall});
        if (++prompts===1) await execute("lookup");
        else {
          await execute("watcher_add",{url,kind:"keyword_present",targetValue:"입장 가능",intervalSec:15,forBooking:true});
          await execute("a2a_schedule",{candidate:"current",venue,phoneNumber,partySize:3,watcherId:turn.watch?.id});
        }
        return "매장 예약 확정 FAKE";
      };
      const msg=await fin.agent.handleUserPrompt("default",request);
      expect(prompts).toBe(2);
      expect(msg.content).not.toContain("FAKE");
      expect(traffic.reads).toBe(2);
      expect(fin.db.listWatchers()).toHaveLength(1);
      expect(spans.find(s=>s.phase==="fin_replan")?.result).toBe("ok");
      if (stock!=="입장 가능") {
        expect(traffic.posts).toBe(0);
        expect(msg.bookingProgress?.state).toBe("blocked");
        expect(spans.filter(s=>s.phase==="fin_stock").map(s=>s.result)).toEqual(["rejected"]);
        return;
      }
      expect(traffic.posts).toBe(1);
      expect(msg.bookingProgress?.state).toBe("waiting");
      expect(msg.bookingProgress?.done).toHaveLength(5);
      const id=msg.bookingProgress!.sessionId!;
      const session=fin.db.getA2ASession(id)!;
      const approval=fin.db.getApproval(session.approvalId!)!;
      // Simulate independent late decisions after the model has returned.
      fin.db.upsertApproval({...approval,status:"approved",details:{...approval.details,peerDecision:"approved"}});
      fin.db.upsertA2ASession({...session,status:"confirmed"});
      fin.db.saveVault({twilioAccountSid:"QA",twilioAuthToken:"QA",twilioFromNumber:"0000000000"});
      const prepared=prepareBookingCall(fin,id);
      if (!prepared.call) throw new Error("No call");
      const saved=()=>fin.db.bookingMessage(id)!;
      expect(saved().bookingProgress?.done).toHaveLength(6);
      const call=prepared.call;
      expect(saved().approvalId).toBe(call.approvalId);
      const dial=fin.db.getApproval(call.approvalId!)!;
      fin.db.upsertApproval({...dial,status:"approved"});
      fin.db.upsertCall({...call,status:"completed",mode:"twilio",providerSid:"mock"});
      fin.agent.refreshBooking(id);
      expect(saved().bookingProgress?.done).toHaveLength(8);
      expect(saved().content).toContain("예약 미확인");
      const receipt={providerSid:"mock",venue,slot,partySize:3,reference:"REF-1"};
      expect(fin.calls.recordReceipt(call.id,{...receipt,partySize:4})).toBeNull();
      expect(saved().bookingProgress?.state).toBe("waiting");
      fin.calls.recordReceipt(call.id,receipt);
      fin.agent.refreshBooking(id);
      expect(saved().bookingProgress?.state).toBe("complete");
      expect(saved().content).toContain("REF-1");
      expect(Object.keys(bookingTasks)).toEqual(spans.filter(s=>s.phase!=="fin_replan").map(s=>s.phase));
      expect(new Set(spans.map(s=>s.trace)).size).toBe(1);
      expect(spans.every(s=>s.ms>=0 && s.result==="ok")).toBe(true);
    });
  });
}
