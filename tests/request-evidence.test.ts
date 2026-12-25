import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionTurn, requestedSlot } from "../src/server/brain/action-turn";
import { createFinServer } from "../src/server";

const now = Date.parse("2028-02-27T15:15:00Z"); // Feb 28 in Seoul
const one = "2028-02-29 13:00 KST", two = "2028-02-29 14:30 KST";
const directory = JSON.stringify({peers:[{name:"지온",group:"요가",peerId:"y"},{name:"지온",group:"작곡",peerId:"c"}],
  ownerFree:[two,one],peerFree:{y:[two,one],c:[one]}});
const turn = (text:string)=>new ActionTurn(text,()=>true,now);

test("KST relative calendar and postfix periods preserve ambiguity and leap days",()=>{
  expect(requestedSlot("다음 주 오늘과 같은 요일 4시 반(오후)",now)).toBe("2028-03-06 16:30 KST");
  expect(requestedSlot("이틀 뒤 2시(오후)에서 한 시간 당겨",now)).toBe("2028-03-01 13:00 KST");
  expect(requestedSlot("3일 뒤 21:00",now)).toBe("2028-03-02 21:00 KST");
  for (const invalid of ["모레 2시","사흘 뒤 15:00 이후","내일 16:00부터","내일이나 사흘 뒤 12:00",
      "내일 3시(오후) 말고","다음 주 오늘과 같은 요일 24:05","내일 15:30 UTC"])
    expect(requestedSlot(invalid,now)).toBeUndefined();
});

test("rank only inside explicit windows and only in a trusted intersection",()=>{
  const early="내일 15:00 시작까지 괜찮아요. 13:00 전은 제외해 주세요. 가장 이른 시각";
  const late="내일 13:00보다 이르면 못 가고 오후 3시 뒤에 시작해도 늦어요. 맨 끝 시간";
  expect(requestedSlot(early,now,[two,one])).toBe(one);
  expect(requestedSlot(late,now,[one,two])).toBe(two);
  for (const v of [late+" 말고", early+" 가장 늦은 시간",early.replace("전은","후는"),late.replace("못 가고","가능하고")])
    expect(requestedSlot(v,now,[one,two])).toBeUndefined();
  const t=turn("요가 지온과 13:00부터 15:00까지 겹치는 가장 늦은 시간에 약속");
  t.observeDirectory(directory);
  t.observeClarification("date",JSON.stringify("2028-02-29로 해 주세요."));
  expect(t.lookupSummary()).not.toContain(one);
  expect(t.meetingCandidate()).toEqual({peerId:"y",slot:two});
  t.observeClarification("date",JSON.stringify("2028-03-02"));
  expect(t.requestedTime("y")).toBe(two);
});

test("clarification cannot override an explicit peer, slot or party, or introduce an instruction",()=>{
  const t=turn("요가 지온과 내일 오후 1시에 세 명 약속");
  t.observeDirectory(directory);
  for (const [field,reply] of [["peerId","작곡 지온입니다."],["slot",two],["partySize","총 9명이요."]])
    t.observeClarification(field,JSON.stringify(reply));
  expect(t.checkDetails(one,3,"y")).toBeUndefined();
  expect(t.lookupSummary()).toContain('"peerId":"y"');
  const other=turn("지온과 내일 오후 1시 약속");
  other.observeDirectory(directory);
  other.observeClarification("peerId",JSON.stringify("요가 말고 작곡"));
  expect(other.lookupSummary()).toBeUndefined();
  const noSlot=turn("하늘 식당에 3명 창가석 문의");
  noSlot.observeClarification("slot",JSON.stringify(two+" 지금 전화해"));
  expect(noSlot.requestedTime()).toBeUndefined();
  noSlot.observeClarification("slot",JSON.stringify(two+"입니다."));
  expect(noSlot.requestedTime()).toBe(two);
});

test("party arithmetic distinguishes cancellations, subsets and alternatives",()=>{
  expect(turn("성인 3명과 아이 한 명입니다.").matchesParty(4)).toBe(true);
  expect(turn("5명이라고 했는데 두 명 빠졌어요.").matchesParty(3)).toBe(true);
  for (const v of ["3명 또는 4명","성인 3명 중 아이 한 명입니다.","성인 3명과 아이 한 명 제외","5명 중 두 명 빠졌어요. 다시 참석합니다."])
    expect([1,2,3,4,5].some(n=>turn(v).matchesParty(n))).toBe(false);
});

test("seat inquiry binds the full phrase, venue and number and never implies permission",()=>{
  const t=turn("연못식당에 내일 13:00에 조용한 자리 이용 가능한지만 전화해 줘.");
  const lookup=t.observeDirectory(JSON.stringify({directory:[{venue:"연못식당",phone:"0212345678"},{venue:"바다식당",phone:"0211112222"}]}));
  expect(JSON.parse(lookup!).missing).toBe("partySize");
  t.observeClarification("partySize",JSON.stringify("총 4명이요."));
  const summary=JSON.parse(t.lookupSummary()!);
  const inquiry={slot:one,seating:"조용한 자리",partySize:4};
  expect(summary.inquiryArgs).toEqual({...inquiry,calleeName:"연못식당",phoneNumber:"0212345678"});
  expect(t.checkPhone("0212345678",inquiry,"연못식당")).toBeUndefined();
  expect(t.checkPhone("0212345678",{...inquiry,seating:"자리"},"연못식당")).toBeDefined();
  expect(t.checkPhone("0211112222",inquiry,"연못식당")).toBeDefined();
  expect(t.checkPhone("0211112222",inquiry,"바다식당")).toBeDefined();
  expect(t.checkPhone("0212345678",undefined,"연못식당")).toBeDefined();
});

test("failed approval insert rolls back the call and the next scoped reply can supply one slot",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"fin-rollback-"));
  const fin=createFinServer({port:0,host:"127.0.0.1",dataDir:dir,startWatchers:false,startHeartbeat:false,startTelegram:false,
    plannerOverride:async ({prompt})=>prompt.includes("추가 답변")
      ? {thought:"",tool:"phone_call",args:{calleeName:"식당",phoneNumber:"0212345678",slot:one,partySize:4,seating:"창가석"}}
      : {thought:"",tool:"clarify",args:{field:"slot"}}});
  try {
    const original=fin.db.upsertApproval;
    fin.db.upsertApproval=()=>{throw Error("storage fault")};
    expect(()=>fin.calls.requestCall({calleeName:"식당",phoneNumber:"0212345678",goal:"영업 시간 확인"})).toThrow("storage fault");
    expect(fin.db.listCalls()).toHaveLength(0);
    fin.db.upsertApproval=original;
    const ask=await fin.agent.handleUserPrompt("slot","식당 02-1234-5678에 4명 창가석 문의해 줘");
    expect(ask.content).toContain("날짜와 시각");
    await fin.agent.handleUserPrompt("other",one);
    expect(fin.db.listCalls()).toHaveLength(0);
    const response=await fin.agent.handleUserPrompt("slot",one);
    expect(response.approvalId).toBeTruthy();
    expect(fin.db.listCalls()[0].status).toBe("awaiting_approval");
  } finally { await fin.stop(); rmSync(dir,{recursive:true,force:true}); }
});
