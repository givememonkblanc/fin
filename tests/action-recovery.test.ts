import {test,expect} from "bun:test";
import {ActionTurn} from "../src/server/brain/action-turn";
import {inquiryAvailability} from "../src/server/voice/inquiry";
import {createFinServer} from "../src/server";
import {mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";

const slot="2028-03-10 15:00 KST";
const request="민지하고 합창 연습 때문에 2028년 3월 10일 오후 3시에 약속 잡아 주세요.";
const inquiry={slot,partySize:3,seating:"창가석"};

test("a store's answer must refer to this inquiry, not a different option or an uncertain promise",()=>{
  for (const text of ["다른 시간은 불가하지만 요청하신 시간은 가능합니다.","그 시간 세 분 창가석 가능합니다.","요청하신 인원 모두 앉을 수 있어요."])
    expect(inquiryAvailability(text,inquiry)).toBe("available");
  for (const text of ["다른 좌석만 가능합니다. 창가석은 만석입니다.","가능합니다. 정정합니다. 한 자리 부족합니다.","해당 시간은 불가합니다.","지금은 자리가 없습니다."])
    expect(inquiryAvailability(text,inquiry)).toBe("unavailable");
  for (const text of ["","두 분은 가능합니다.","일반석 가능합니다.","다른 지점은 가능합니다.","내일은 가능합니다.","아마 가능합니다.","확인이 안 됩니다.",
    "가능합니다. 불가합니다.","가능할까요?", "대기 후 가능합니다.","포장만 가능합니다.","담당자가 없어 확인할 수 없습니다.","주차 가능합니다.",
    "일반석은 만석입니다.","네 분은 자리가 없습니다.","내일은 불가합니다.","문제 없습니다.","가능한지 알 수 없습니다."])
    expect(inquiryAvailability(text,inquiry)).toBe("unverified");
});

test("only unambiguous, user-supplied meeting topics and watch answers carry over",()=>{
  const turn=new ActionTurn(request,()=>true);
  expect(turn.meetingTopic("민지")).toBe("합창 연습");
  expect(turn.meetingTopic("지")).toBeUndefined();
  expect(new ActionTurn(request+" 주제는 보내지 마세요.",()=>true).meetingTopic("민지")).toBeUndefined();
  expect(new ActionTurn("주연하고 면담 때문에 약속 잡아줘",()=>true).meetingTopic("민지")).toBeUndefined();
  const url="https://example.org/event";
  const watch=new ActionTurn(url+" 일정한 간격으로 ‘마감’이 사라지면 알려줘",()=>true);
  expect(watch.missingActionField()).toBe("intervalSec");
  watch.observeClarification("intervalSec",JSON.stringify("2초마다"));
  expect(watch.hasReply("intervalSec")).toBe(false);
  watch.observeClarification("intervalSec",JSON.stringify("2분 간격으로요."));
  expect(watch.watchEvidence().intervalSec).toBe(120);
  expect(watch.checkWatch(url,{intervalSec:15})?.ok).toBe(false);
  const target=new ActionTurn(url+" 30초마다 지정할 문구가 나오면 알려 주세요.",()=>true);
  expect(target.missingActionField()).toBe("targetValue");
  target.observeClarification("targetValue",JSON.stringify("“접수 시작”입니다."));
  expect(target.checkWatch(url,{kind:"keyword_present",targetValue:"다른 문구"})?.ok).toBe(false);
  expect(target.checkWatch(url,{kind:"keyword_present",targetValue:"접수 시작"})).toBeUndefined();
});

test("a read-only scheduling turn resumes once and never sends a proposal after interruption or rejection",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"fin-replan-"));
  const disabled=process.env.FIN_DISABLE_MANTA;
  delete process.env.FIN_DISABLE_MANTA;
  let posts=0;
  const site=Bun.serve({hostname:"127.0.0.1",port:0,fetch(){
    posts++;
    return Response.json({status:"agreed",matchedSlot:slot,matchedVenue:"연습실",sessionId:"mock"});
  }});
  const fin=createFinServer({host:"127.0.0.1",port:0,dataDir:dir,dbPath:":memory:",token:crypto.randomUUID(),
    startHeartbeat:false,startTelegram:false,startWatchers:false,mantaCustomBin:process.execPath});
  try {
    fin.db.saveVault({freeSlots:[slot]});
    fin.a2a.addPeer({name:"민지",endpointUrl:site.url.origin,sharedSecret:crypto.randomUUID()});
    for(const mode of ["unknown","budget","stale","invalid","denied","read-only","resume"]) {
      let attempts=0;
      fin.manta.prompt=async(threadId,_text,cb)=>{
        const turn=cb!.turn!;
        const run=(name:string,args={})=>fin.registry.execute(fin.registry.get(name)!,args,{threadId,turn});
        if (++attempts===1) {
          await run("lookup");
          if (mode==="invalid") turn.invalidCall("invalid");
          if (mode==="denied") turn.noteAction();
          if (mode==="stale") fin.db.upsertMessage({id:"new",threadId,role:"user",content:"취소",createdAt:Date.now()+50});
          cb?.onRun?.({outcome:mode==="unknown"?"unknown_effect":"incomplete",modelAttempts:1,toolCalls:1,tokens:1,exhausted:mode==="budget"});
        } else {
          await run("a2a_schedule",{candidate:"current"});
        }
        return "약속이 확정됐습니다.";
      };
      const msg=await fin.agent.handleUserPrompt(mode,request+(mode==="read-only"?" 조회만 해 주세요.":""));
      expect(attempts).toBe(mode==="resume"?2:1);
      expect(posts).toBe(mode==="resume"?1:0);
      expect(msg.content).not.toContain("확정됐습니다");
      if (mode==="resume") {
        expect(msg.content).toContain("승인 대기");
        expect(fin.db.listA2ASessions()[0]?.topic).toBe("합창 연습");
      }
    }
  } finally {
    if (disabled===undefined) delete process.env.FIN_DISABLE_MANTA; else process.env.FIN_DISABLE_MANTA=disabled;
    site.stop(true);await fin.stop();rmSync(dir,{recursive:true,force:true});
  }
});

test("watch recovery requires one explicit condition and retains the requested scope",()=>{
  const url="https://example.org/notice";
  const text=url+" 30초마다 본문이 처음과 달라질 때만 알려 주세요. 구매는 하지 마세요.";
  const turn=new ActionTurn(text,()=>true);
  const next=turn.resumeAction();
  expect(next?.tool).toBe("watcher_add");
  const args=JSON.parse(next!.data!);
  expect(args).toEqual({url,kind:"text_change",intervalSec:30});
  turn.recoveryTool="watcher_add";
  expect(turn.resumeAction()).toBeUndefined();
  expect(turn.checkWatch(url,args)).toBeUndefined();
  expect(turn.checkWatch(url,{...args,kind:"keyword_present",targetValue:"판매"})).toBeDefined();
  expect(turn.checkWatch(url,{...args,intervalSec:60})).toBeDefined();
  for (const invalid of [text+" 감시하지 마세요.",text+" 20초마다.",text+" "+url,text.replace("30초","5초"),
    text.replace("본문","가격"),text.replace("본문","‘본문’"),text+" 감시 중단."])
    expect(new ActionTurn(invalid,()=>true).resumeAction()).toBeUndefined();
  const watch=new ActionTurn(url+" 30초마다 ‘마감’이 사라지면 알려줘",()=>true);
  expect(JSON.parse(watch.resumeAction()!.data!)).toMatchObject({kind:"keyword_absent",targetValue:"마감"});
  watch.noteAction();
  expect(watch.resumeAction()).toBeUndefined();
});

test("a seating inquiry can forbid a reservation, while a ban on calling always stops recovery",async()=>{
  const directory=[{venue:"하늘정원",phone:"00000001234"}];
  const prefix="하늘정원에 2030년 6월 13일 15:30에 3명 창가석 가능한지 ";
  for (const [suffix,allowed] of [
    ["전화해줘. 예약하지 마.",true],["전화로 문의해 주세요. 예약은 하지 마세요.",true],
    ["전화하지 마.",false],["전화해줘. 발신 금지.",false],["전화해줘. 취소해.",false],
    ["전화해도 될까?",false],["전화해줘. 전화는 걸지 마세요.",false],
  ] as const) {
    const turn=new ActionTurn(prefix+suffix,()=>true);
    const output=JSON.stringify({directory});
    await turn.run("lookup",{},async()=>({ok:true,output}));
    turn.observeDirectory(output);
    expect(turn.resumeAction()?.tool,suffix).toBe(allowed?"phone_call":undefined);
  }
});

test("a missing store question is scoped to one registered answer and cannot be repeated",async()=>{
  const directory=[{venue:"하늘정원",phone:"00000001234"},{venue:"푸른정원",phone:"00000005678"}];
  const turn=new ActionTurn("2030년 6월 13일 15:30에 3명 창가석 되는지 전화해줘.",()=>true);
  const output=JSON.stringify({directory});
  await turn.run("lookup",{},async()=>({ok:true,output}));
  expect(JSON.parse(turn.observeDirectory(output)!)).toMatchObject({missing:"venue",nextTool:"clarify",clarifyArgs:{field:"venue"}});
  expect(turn.missingActionField()).toBe("venue");
  expect(turn.canClarify("venue")).toBe(true);
  turn.observeClarification("venue",JSON.stringify("푸른정원입니다."));
  expect(turn.canClarify("venue")).toBe(false);
  expect(JSON.parse(turn.lookupSummary()!).inquiryArgs).toMatchObject({calleeName:"푸른정원",phoneNumber:"00000005678"});
  expect(turn.checkNumber("00000001234","하늘정원")?.ok).toBe(false);
});
