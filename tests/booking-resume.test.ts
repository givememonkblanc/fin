import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFinServer } from "../src/server";
import type { TeamSpan } from "../src/server/brain/team";
import { nextBookingTask } from "../src/shared/types";

const slot="2030-06-13 15:30 KST", venue="하늘정원";
async function scenario(mode:string) {
  const root=mkdtempSync(join(tmpdir(),"fin-durable-"));
  const old=process.env.FIN_DISABLE_MANTA;
  delete process.env.FIN_DISABLE_MANTA;
  const spans:TeamSpan[]=[];
  let posts=0, reads=0, prompts=0;
  const stock=[mode.startsWith("immediate") ? "입장 가능" : "준비 중"];
  const site=Bun.serve({hostname:"127.0.0.1",port:0,fetch(req){
    if (req.method==="POST") {
      posts++;
      if (mode==="lost") return new Response("",{status:503});
      return Response.json({status:"agreed",matchedSlot:slot,matchedVenue:venue,sessionId:"remote"});
    }
    reads++;
    if (mode==="editing" && reads===2) {
      const w=fin.db.listWatchers()[0];
      fin.db.upsertWatcher({...w,enabled:false});
    }
    const status=stock.shift() ?? "입장 가능";
    return status==="error" ? new Response("",{status:503}) : new Response(status);
  }});
  const start=()=>createFinServer({host:"127.0.0.1",port:0,dataDir:root,token:crypto.randomUUID(),recordTeam:span=>spans.push(span),
    startHeartbeat:false,startWatchers:false,startTelegram:false,mantaCustomBin:process.execPath});
  let fin=start();
  const url=site.url.href;
  try {
    fin.db.saveVault({freeSlots:[slot]});
    fin.a2a.addPeer({name:"수진",endpointUrl:site.url.origin,sharedSecret:crypto.randomUUID()});
    fin.manta.prompt=async(threadId,_,cb)=>{
      prompts++;
      const turn=cb!.turn!;
      const run=(name:string,args={})=>fin.registry.execute(fin.registry.get(name)!,args,{threadId,turn,onBookingCall:cb?.onBookingCall});
      await run("lookup");
      if (mode==="followup" && prompts===1) {
        await run("clarify",{field:"partySize"});
        return "";
      }
      await run("watcher_add",{url,kind:mode==="polarity"?"keyword_absent":"keyword_present",
        targetValue:mode==="keyword"?"매진":"입장 가능",intervalSec:mode==="interval"?120:60,forBooking:true});
      if (mode==="immediate-denied") turn.noteAction("a2a_schedule");
      if (mode==="immediate-unknown") cb?.onRun?.({outcome:"unknown_effect",exhausted:false,modelAttempts:1,toolCalls:2,tokens:1});
      return "";
    };
    const tel=mode==="manual"?"":"00000001234";
    const text=url+" 에서 60초마다 '입장 가능'이 보이면 수진이랑 2030년 6월 13일 오후 3시 반으로 조율하고 양쪽 승인 후 하늘정원 "+tel+"에 3명 전화 예약해줘.";
    if (mode==="followup") await fin.agent.handleUserPrompt("default",text.replace("3명",""));
    const msg=mode==="context"
      ? await fin.agent.handleUserPrompt("default","이전 대화는 취소. https://old.invalid/ 5분마다 확인. 현재 요청 "+text,{request:text,receivedAt:Date.now()})
      : await fin.agent.handleUserPrompt("default",mode==="followup"?"세 명":text);
    const plan=()=>fin.db.listMessages("default").find(m=>m.id===msg.id)!.bookingProgress!;
    if (["polarity","interval","keyword"].includes(mode)) {
      expect(plan().state).toBe("blocked");
      expect(reads+posts).toBe(0);
      expect(fin.db.listWatchers()).toHaveLength(0);
      return;
    }
    const id=plan().watcherId!;
    expect(msg.bookingProgress?.resume).toBeUndefined();
    if (mode.startsWith("immediate")) {
      expect(posts).toBe(mode==="immediate"?1:0);
      expect(plan().state).toBe(mode==="immediate"?"waiting":"blocked");
      expect(fin.db.listCalls()).toHaveLength(0);
      return;
    }
    if (mode==="late") {
      expect(plan().resume?.fingerprint).toBeTruthy();
      const res=await fetch(fin.url+"/api/bootstrap",{headers:{Authorization:"Bearer "+fin.token}});
      expect(res.ok).toBe(true);
      expect(await res.text()).not.toContain(plan().resume!.fingerprint);
    }
    expect(plan().waitingFor).toBe("signal");
    expect(nextBookingTask(plan())).toBe("fin_signal");
    const check=()=>fin.watchers.checkNow(id);
    if (mode==="restart" || mode==="crash") {
      if (mode==="crash") expect(fin.db.claimBooking(fin.db.waitingBooking(id)!)).toBe(true);
      await fin.stop();
      fin=start();
    }
    if (mode==="stale") fin.db.upsertMessage({id:"later",threadId:"default",role:"user",content:"취소",createdAt:Date.now()+1});
    if (mode==="changed") fin.db.upsertWatcher({...fin.db.getWatcher(id)!,intervalSec:120});
    if (mode==="slot") fin.db.saveVault({freeSlots:[]});
    if (mode==="recover") {
      stock.push("error","error","준비 중","error");
      await check(); await check(); await check();
      expect(plan().readFailures).toBe(0);
      await check();
      expect(plan().readFailures).toBe(1);
    }
    if (mode==="error") {
      stock.push("error","error","error");
      await check(); expect(plan().waitingFor).toBe("retry");
      await check(); await check();
    }
    if (mode==="sold-out") {
      stock.push("입장 가능","매진");
      await check();
      expect(posts).toBe(0);
      expect(plan().waitingFor).toBe("signal");
      expect(nextBookingTask(plan())).toBe("fin_signal");
    }
    if (mode==="delete") {
      const res=await fetch(fin.url+"/api/watchers/"+id,{method:"DELETE",headers:{Authorization:"Bearer "+fin.token}});
      expect(res.status).toBe(200);
    } else {
      await Promise.all([check(),check(),check()]);
      await check();
    }
    if (mode==="editing") expect(fin.db.getWatcher(id)?.enabled).toBe(false);
    expect(prompts).toBe(mode==="followup"?2:1);
    expect(fin.db.listCalls()).toHaveLength(0);
    if (mode==="manual") {
      expect(plan().waitingFor).toBe("review");
      expect(posts).toBe(0);
    } else if (["restart","late","sold-out","recover","followup","context"].includes(mode)) {
      expect(posts).toBe(1);
      expect(plan().waitingFor).toBe("both");
      expect(nextBookingTask(plan())).toBe("fin_consent");
      expect(plan().done).toHaveLength(5);
      if (mode==="restart") {
        const trace=plan().trace;
        expect(spans.filter(s=>s.trace===trace).map(s=>s.phase)).toEqual([
          "fin_lookup","fin_watch","fin_signal","fin_stock","fin_proposal"
        ]);
        expect(JSON.stringify(spans)).not.toContain(tel);
      }
      expect(fin.db.listApprovals()).toHaveLength(1);
      expect(plan().resume).toBeUndefined();
    } else {
      expect(plan().state).toBe("blocked");
      expect(posts).toBe(mode==="lost"?1:0);
      expect(fin.db.listApprovals()).toHaveLength(0);
    }
  } finally {
    await fin.stop();site.stop(true);rmSync(root,{recursive:true,force:true});
    if (old===undefined) delete process.env.FIN_DISABLE_MANTA; else process.env.FIN_DISABLE_MANTA=old;
  }
}
for (const mode of ["polarity","keyword","interval","late","followup","context","immediate","immediate-unknown","immediate-denied","editing","recover","restart","crash","stale","changed","slot","error","sold-out","delete","manual","lost"])
  test("persistent booking · "+mode,()=>scenario(mode));
