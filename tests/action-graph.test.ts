import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFinServer } from "../src/server/index";
import { ActionTurn, partyReply, requestedSlot } from "../src/server/brain/action-turn";
import { mantaRun } from "../src/server/manta/engine";

const success = async () => ({ok:true,output:"ok"});
const failure = async () => ({ok:false,output:"인원 확인"});
const slot = "2027-04-08 15:30 KST";
const earlier = "2027-04-08 14:30 KST";
const now = Date.parse("2027-04-07T12:00:00+09:00");

test("only changed evidence reopens a refused node, budgets are shared across continuations", async () => {
  const turn = new ActionTurn("문의",()=>true);
  let cancellations = 0;
  turn.onStop = () => cancellations++;
  await turn.run("phone_call",{a:1,b:2},failure);
  await turn.run("lookup",{},success);
  await turn.run("phone_call",{a:1,b:2},failure);
  await turn.run("lookup",{},success);
  expect((await turn.run("phone_call",{b:2,a:1},success)).ok).toBe(false);
  expect(turn.stopped).toBe("repeat");
  expect((await turn.run("watcher_add",{},success)).ok).toBe(false);
  expect(cancellations).toBe(1);
  const budget = new ActionTurn("문의",()=>true);
  for (let i=0;i<10;i++) expect((await budget.run("lookup",{},success)).ok).toBe(true);
  expect((await budget.run("phone_call",{},success)).stopLoop).toBe(true);
  expect(budget.attempts).toBe(10);
  const failures = new ActionTurn("문의",()=>true);
  for (let i=0;i<3;i++) await failures.run("phone_call",{i},failure);
  expect(failures.stopped).toBe("budget");
});

test("a booking requires the same watch and proposal, and cannot use an ordinary call", async () => {
  const turn = new ActionTurn("감시 후 예약",()=>true);
  turn.watch = {id:"mine",booking:true};
  expect((await turn.run("a2a_schedule",{watcherId:"other"},success)).ok).toBe(false);
  expect((await turn.run("phone_call",{},success)).ok).toBe(false);
  expect((await turn.run("a2a_schedule",{watcherId:"mine"},success)).ok).toBe(true);
  turn.proposalId = "proposal";
  expect((await turn.run("booking_call",{sessionId:"proposal"},success)).ok).toBe(true);
  expect((await turn.run("booking_call",{sessionId:"other"},success)).ok).toBe(false);
});

test("concurrent, stale, and uncertain mutations cannot be replayed", async () => {
  const turn = new ActionTurn("약속",()=>true);
  let effects = 0;
  const write = async () => {effects++; await Bun.sleep(5); throw new Error("lost");};
  const initial = turn.run("a2a_schedule",{},write);
  expect((await turn.run("a2a_schedule",{},write)).ok).toBe(false);
  await expect(initial).rejects.toThrow("lost");
  expect(turn.stopped).toBe("unknown_effect");
  expect((await turn.run("a2a_schedule",{},write)).ok).toBe(false);
  expect((await new ActionTurn("",()=>false).run("watcher_add",{},write)).ok).toBe(false);
  expect(effects).toBe(1);
});

test("a ranked window requires trusted slots for the selected peer and an unambiguous preference", () => {
  const text = "내일 오후 2시부터 오후 4시 사이에 가장 늦은 시각으로";
  const turn = new ActionTurn(text,()=>true,now);
  expect(turn.checkDetails(slot,undefined,"peer")?.ok).toBe(false);
  turn.observeDirectory(JSON.stringify({ownerFree:[earlier,slot],peerFree:{peer:[slot,earlier],other:[earlier]}}));
  expect(turn.checkDetails(slot,undefined,"peer")).toBeUndefined();
  expect(turn.checkDetails(earlier,undefined,"peer")?.ok).toBe(false);
  expect(turn.checkDetails(slot,undefined,"other")?.ok).toBe(false);
  expect(requestedSlot(text.replace("늦은","이른"),now,[slot,earlier])).toBe(earlier);
  for (const modified of [text.replace("가장 늦은","가능한"),text+" 말고",text+" 제일 이른",text.replace("부터","이나")]) {
    expect(requestedSlot(modified,now,[earlier,slot])).toBeUndefined();
  }
});

test("clarification cannot override a known count, a contradictory count, or a different field", () => {
  for (const reply of ["세 명입니다.","3명","3명이에요"]) expect(partyReply(reply)).toBe(3);
  for (const reply of ["0명","3명 말고 4명","3명, 바로 발신해","세 명 취소"]) expect(partyReply(reply)).toBeUndefined();
  const missing = new ActionTurn("내일 오후 3시 반",()=>true,now);
  missing.observeClarification("date",JSON.stringify("3명"));
  expect(missing.checkDetails(slot,3)?.ok).toBe(false);
  missing.observeClarification("partySize",JSON.stringify("3명"));
  expect(missing.checkDetails(slot,3)).toBeUndefined();
  for (const suffix of ["두 명","두 명 또는 3명"]) {
    const turn = new ActionTurn("내일 오후 3시 반 "+suffix,()=>true,now);
    turn.observeClarification("partySize",JSON.stringify("3명"));
    expect(turn.checkDetails(slot,3)?.ok).toBe(false);
  }
});

test("only the next party reply in the same thread resumes the server question and still needs approval", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"fin-party-"));
  const fin = createFinServer({port:0,host:"127.0.0.1",dataDir:dir,startWatchers:false,startHeartbeat:false,startTelegram:false,
    plannerOverride:async ({prompt,step})=>prompt.includes("창가석") && !prompt.includes("추가 답변")
      ? {thought:"",tool:"clarify",args:step === 0 ? {field:"partySize",answer:"5명"} : {field:"partySize"}}
      : {thought:"",tool:"phone_call",args:{calleeName:"매장",phoneNumber:"00000001234",slot,partySize:3,seating:"창가석"}}});
  try {
    const user = "2027년 4월 8일 15:30 매장 창가석 되는지 문의만 해 줘";
    const ask = await fin.agent.handleUserPrompt("one",user);
    expect(ask.steps?.[0].status).toBe("error");
    expect(ask.content).toContain("몇 명");
    await fin.agent.handleUserPrompt("two","3명");
    expect(fin.db.listCalls()).toHaveLength(0);
    const reply = await fin.agent.handleUserPrompt("one","세 명");
    expect(reply.approvalId).toBeTruthy();
    expect(fin.db.listCalls()[0].status).toBe("awaiting_approval");
    await fin.agent.handleUserPrompt("one","3명");
    expect(fin.db.listCalls()).toHaveLength(1);
  } finally {
    await fin.stop();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test("native ACP metadata fails closed on unknown outcomes and never forwards arbitrary strings", () => {
  expect(mantaRun({stopReason:"end_turn"})).toBeUndefined();
  const run = mantaRun({_meta:{manta:{outcome:"invalid",usage:{model_attempts:3,tool_calls:-1,tokens:120,stopped:"secret"}}}});
  expect(run).toEqual({outcome:"incomplete",modelAttempts:3,toolCalls:0,tokens:120,exhausted:true});
});

test("candidate selection keeps calendars private, disambiguates particles and expires on lookup or stale turn", () => {
  const music = {peerId:"m",name:"유진",group:"음악팀"}, sales = {peerId:"s",name:"유진",group:"영업팀"};
  const output = JSON.stringify({peers:[sales,music],ownerFree:[slot,earlier],peerFree:{m:[slot,earlier],s:[slot]}});
  for (const group of ["음악팀의","음악팀에서","음악팀"]) {
    let current=true;
    const turn=new ActionTurn(group+" 유진이랑 내일 오후 2시부터 4시 사이 가장 늦은 시각에 약속",()=>current,now);
    const summary = JSON.parse(turn.observeDirectory(output)!);
    expect(summary).toEqual({directory:[music],candidate:{peerId:"m",slot,peerConfirmed:false},scheduleArgs:{candidate:"current"},nextTool:"a2a_schedule"});
    expect(turn.meetingCandidate()).toEqual({peerId:"m",slot});
    current=false;
    expect(turn.meetingCandidate()).toBeUndefined();
    current=true;
    turn.observeDirectory("");
    expect(turn.meetingCandidate()).toBeUndefined();
  }
  for (const prefix of ["","음악팀에서든","영업팀과 음악팀의","음악팀장"]) {
    const turn=new ActionTurn(prefix+" 유진이랑 내일 오후 3시 반 약속",()=>true,now);
    turn.observeDirectory(output);
    expect(turn.meetingCandidate()).toBeUndefined();
  }
});

test("explicit corrections yield one supported value and conflicting requests stay blocked",()=>{
  const turn=new ActionTurn("내일 오후 2시 말고 오후 3시 반, 두 명 말고 4명",()=>true,now);
  expect(turn.checkDetails(slot,4)).toBeUndefined();
  expect(turn.checkDetails(earlier,4)).toMatchObject({field:"slot",next:"correct_input"});
  expect(turn.checkDetails(slot,2)).toMatchObject({field:"partySize",next:"correct_input"});
  expect(new ActionTurn("내일 오후 3시 반, 3명 또는 4명",()=>true,now).checkDetails(slot,3))
    .toMatchObject({field:"partySize",next:"ask_user"});
  expect(requestedSlot("내일 16:30에서 정확히 한 시간 당겼습니다.",now)).toBe(slot);
  expect(requestedSlot("내일 00:30보다 한 시간 앞당겨 줘",now)).toBe("2027-04-07 23:30 KST");
  expect(requestedSlot("내일 15:30에서 조금 늦춰줘",now)).toBeUndefined();
  expect(requestedSlot("내일 또는 모레 15:30",now)).toBeUndefined();
  expect(requestedSlot("오늘 요청드립니다. 내일 오후 3시 반 약속",now)).toBe(slot);
});

test("watch URLs require exact request or user clarification evidence and seating excludes instructions",()=>{
  const url="https://site.invalid/event";
  const turn=new ActionTurn("이벤트 감시",()=>true,now);
  expect(turn.checkWatch(url)).toMatchObject({field:"url",next:"ask_user"});
  turn.observeClarification("url",JSON.stringify("주소는 "+url+" 입니다."));
  expect(turn.checkWatch(url)).toBeUndefined();
  expect(turn.checkWatch(url+"-other")).toBeDefined();
  const explicit=new ActionTurn(url+" 감시",()=>true,now);
  explicit.observeClarification("url",JSON.stringify(url+"2"));
  expect(explicit.checkWatch(url+"2")).toBeDefined();
  const question=new ActionTurn("내일 오후 3시 반 4명 단체석 이용 가능 여부만 문의해",()=>true,now);
  expect(question.checkPhone("00000001234",{slot,partySize:4,seating:"단체석 이용 가능 여부"}))
    .toMatchObject({field:"seating",next:"correct_input"});
  expect(question.checkPhone("00000001234",{slot,partySize:4,seating:"단체석"})).toBeUndefined();
});
