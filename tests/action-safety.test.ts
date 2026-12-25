import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createFinServer } from "../src/server/index";
import { ActionTurn, requestedSlot } from "../src/server/brain/action-turn";

const options = { host:"127.0.0.1", port:0, startWatchers:false, startTelegram:false, startHeartbeat:false };
const phone = { calleeName:"모의 매장", phoneNumber:"02-555-0199", goal:"영업시간 문의" };
const carrier = { twilioAccountSid:"QA", twilioAuthToken:crypto.randomUUID(), twilioFromNumber:"0000000000" };
const early = "2028-06-13 14:00 KST", late = "2028-06-13 15:30 KST";

test("pending real calls cannot cross a sender settings change, reversal or restart", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),"fin-sender-"));
  const start = () => createFinServer({...options, dataDir});
  let fin = start(), posts = 0;
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(async () => {
    posts++;
    return Response.json({sid:"TEST",status:"completed"}, {status:201});
  }, {preconnect:original.preconnect});
  try {
    fin.db.saveVault(carrier);
    for (const change of [
      {twilioAccountSid:"OTHER"}, {twilioAuthToken:crypto.randomUUID()}, {twilioFromNumber:"0000000111"},
      {publicBaseUrl:"https://new.invalid"}, {ownerName:"다른 사용자"},
    ]) {
      const {approval,call} = fin.calls.requestCall(phone);
      const originalVault = fin.db.getVault();
      fin.db.saveVault(change);
      if ("twilioAuthToken" in change) {
        fin.db.saveVault(originalVault);
        await fin.stop();
        fin = start();
      }
      const result = await fin.agent.resolveApproval(approval.id,"approved");
      expect(posts).toBe(0);
      expect(result.status).toBe("rejected");
      expect(fin.db.getCall(call.id)?.status).toBe("rejected");
      fin.db.saveVault(originalVault);
    }
    const {approval} = fin.calls.requestCall(phone);
    expect(JSON.stringify(approval)).not.toContain(carrier.twilioAuthToken);
    fin.db.saveVault({...carrier, notes:"변경 가능"});
    await fin.agent.resolveApproval(approval.id,"approved");
    expect(posts).toBe(1);
  } finally {
    globalThis.fetch = original;
    await fin.stop();
    fs.rmSync(dataDir, {recursive:true,force:true});
  }
});

test("model scheduling cannot fall back to broadcasting all free slots and private preferences", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),"fin-consent-"));
  const fin = createFinServer({...options, dataDir});
  const received:Record<string,unknown>[] = [];
  const receiver = Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req) {
    received.push(await req.json() as Record<string,unknown>);
    return Response.json({status:"agreed",matchedSlot:late,matchedVenue:"QA",sessionId:"QA"});
  }});
  try {
    fin.db.saveVault({freeSlots:[early,late], location:"비공개 지역", preferredCuisines:["비공개 취향"]});
    const peer = fin.a2a.addPeer({name:"수진", endpointUrl:receiver.url.origin,sharedSecret:crypto.randomUUID()});
    const run = (slot?:string) => fin.registry.get("a2a_schedule")!.execute(
      {peerId:peer.id, topic:"합주", slot}, {threadId:"default"});
    expect((await run()).ok).toBe(false);
    expect(received).toHaveLength(0);
    expect((await run(late)).ok).toBe(true);
    expect(received).toHaveLength(1);
    expect(received[0].proposedSlots).toEqual([late]);
    expect(JSON.stringify(received[0])).not.toContain("비공개");
  } finally {
    receiver.stop(true);
    await fin.stop();
    fs.rmSync(dataDir, {recursive:true,force:true});
  }
});

test("a proposed KST time is checked against the instruction, including noon, midnight and ambiguous times", () => {
  expect(requestedSlot("2028년 6월 13일 오후 3시 반에")).toBe(late);
  expect(requestedSlot("2028.06.13 오전 12시")).toBe("2028-06-13 00:00 KST");
  expect(requestedSlot("2028-06-13 오후 12시 5분")).toBe("2028-06-13 12:05 KST");
  const yearEnd = Date.parse("2027-12-31T14:59:59Z");
  expect(requestedSlot("내일 오후 1시", yearEnd)).toBe("2028-01-01 13:00 KST");
  expect(requestedSlot("오늘 오후 1시", yearEnd + 1000)).toBe("2028-01-01 13:00 KST");
  for (const text of ["2028-06-13 15:30 UTC", "2029-02-29 13:00", "2028-06-13 3시", "2028-06-13 14:00이나 15:30", "2028-06-13 19:72"]) {
    expect(requestedSlot(text)).toBeUndefined();
  }
});

test("a model cannot change inquiry details, stage a duplicate or turn inquiry-only into reservation", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),"fin-inquiry-turn-"));
  const fin = createFinServer({...options, dataDir});
  try {
    const text = "모의 매장 02-555-0199에 2028년 6월 13일 오후 3시 반 3명 창가석 가능한지 문의만 해줘. 예약하지 마";
    const args = {...phone, slot:late, partySize:3, seating:"창가석"};
    const run = (input:Record<string,unknown>, turn = new ActionTurn(text, () => true)) =>
      fin.registry.get("phone_call")!.execute(input, {threadId:"default",turn});
    for (const change of [{slot:early}, {partySize:4}, {seating:"별실"}, {phoneNumber:"02-555-0100"}]) {
      expect((await run({...args,...change})).ok).toBe(false);
    }
    expect((await run({...phone,goal:"예약"})).ok).toBe(false);
    expect((await run(args, new ActionTurn(text, () => false))).ok).toBe(false);
    expect((await run(phone, new ActionTurn("전화하지 마", () => true))).ok).toBe(false);
    expect(fin.db.listCalls()).toHaveLength(0);
    const turn = new ActionTurn(text, () => true);
    const results = await Promise.all([run(args,turn), run(args,turn)]);
    expect(results.filter(r => r.ok)).toHaveLength(1);
    expect(fin.db.listCalls()).toHaveLength(1);
    expect(fin.db.listCalls()[0].inquiry?.seating).toBe("창가석");
    expect((await run(phone, new ActionTurn("영업시간 알려달라고 전화해 줘", () => true))).ok).toBe(true);
  } finally {
    await fin.stop();
    fs.rmSync(dataDir, {recursive:true,force:true});
  }
});

test("the active turn permits one matching proposal and reports observed approval status instead of model claims", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),"fin-turn-"));
  const old = process.env.FIN_DISABLE_MANTA;
  delete process.env.FIN_DISABLE_MANTA;
  const fin = createFinServer({...options, dataDir, mantaCustomBin:process.execPath});
  let posts = 0;
  const receiver = Bun.serve({hostname:"127.0.0.1",port:0,async fetch() {
    posts++;
    await Bun.sleep(5);
    return Response.json({status:"agreed",matchedSlot:late,matchedVenue:"QA",sessionId:"QA"});
  }});
  try {
    fin.db.saveVault({freeSlots:[early,late]});
    const add = (name:string) => fin.a2a.addPeer({name,endpointUrl:receiver.url.origin,sharedSecret:crypto.randomUUID()});
    const peer = add("수진"), wrong = add("진");
    const text = "수진이랑 2028년 6월 13일 오후 3시 반에 합주 약속 잡아줘";
    const schedule = (turn:ActionTurn, slot = late, peerId = peer.id) => fin.registry.get("a2a_schedule")!
      .execute({peerId,slot,topic:"합주"},{threadId:"default",turn});
    expect((await schedule(new ActionTurn(text, () => true), early)).ok).toBe(false);
    expect((await schedule(new ActionTurn(text, () => true), late, wrong.id)).ok).toBe(false);
    expect((await schedule(new ActionTurn(text, () => false))).ok).toBe(false);
    expect((await schedule(new ActionTurn(text + " 정정, 제안 보내지 마", () => true))).ok).toBe(false);
    expect(posts).toBe(0);
    fin.manta.prompt = async (_id, _prompt, cb) => {
      cb?.onToolUpdate?.({id:"read",title:"lookup",status:"done"});
      return "약속이 확정됐습니다.";
    };
    const reply = () => fin.agent.handleUserPrompt("default",text);
    expect((await reply()).content).toContain("결과를 확인할 수 없습니다");
    fin.manta.prompt = async (_id, _prompt, cb) => {
      await Promise.all([schedule(cb!.turn!),schedule(cb!.turn!)]);
      return "약속이 확정됐습니다.";
    };
    const message = await reply();
    expect(posts).toBe(1);
    expect(message.content).toBe("수진 · " + late + " · 약속 승인 대기");
    expect(message.approvalId).toBe(fin.db.listApprovals()[0].id);
    add("수진");
    expect((await schedule(new ActionTurn(text, () => true))).ok).toBe(false);
    expect(posts).toBe(1);
  } finally {
    if (old === undefined) delete process.env.FIN_DISABLE_MANTA;
    else process.env.FIN_DISABLE_MANTA = old;
    receiver.stop(true);
    await fin.stop();
    fs.rmSync(dataDir, {recursive:true,force:true});
  }
});

test("a namesake needs unique directory evidence, never a group invented by the model", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),"fin-groups-"));
  const fin = createFinServer({...options,dataDir});
  try {
    const add = (group:string) => fin.a2a.addPeer({
      name:"수진", group, endpointUrl:fin.url, sharedSecret:crypto.randomUUID(),
    });
    const music = add("합창단"), books = add("독서회");
    const turn = new ActionTurn("합창단 수진이랑 내일 오후 3시에 약속 잡아줘",() => true);
    const lookup = fin.registry.get("lookup")!;
    const contact = await lookup.execute({}, {threadId:"default",turn});
    expect(JSON.parse(contact.output).directory).toEqual([{name:"수진",group:"합창단",peerId:music.id}]);
    expect(contact.output).not.toContain(music.sharedSecret!);
    expect(contact.output).not.toContain(fin.url);
    const unqualified = new ActionTurn("수진이랑 내일 오후 3시에 약속 잡아줘",() => true);
    expect((await lookup.execute({group:"합창단"},{threadId:"default",turn:unqualified})).ok).toBe(false);
    const local = fin.db.listPeers();
    expect(turn.matchesPeer(local,books.id)).toBe(false);
    const unlabelled = local.map(p => ({...p,group:undefined}));
    expect(turn.matchesPeer(unlabelled,music.id)).toBe(false);
    turn.observeDirectory(contact.output);
    expect(turn.matchesPeer(unlabelled,music.id)).toBe(true);
    expect(turn.matchesPeer(unlabelled,books.id)).toBe(false);
    turn.observeDirectory(JSON.stringify({directory:[{peerId:books.id,name:"수진",group:"합창단"}]}));
    expect(turn.matchesPeer(local,books.id)).toBe(false);
    const update = (group:unknown) => fetch(fin.url+"/api/a2a/peers/"+music.id,{
      method:"PUT",headers:{Authorization:"Bearer "+fin.token}, body:JSON.stringify({group}),
    });
    expect((await update("잘못된\n소속")).status).toBe(400);
    expect((await update("연주회")).ok).toBe(true);
    expect(fin.db.listPeers().find(p=>p.id===music.id)).toMatchObject({group:"연주회",sharedSecret:music.sharedSecret});
    expect((await update("")).ok).toBe(true);
    expect(fin.db.listPeers().find(p=>p.id===music.id)?.group).toBeUndefined();
  } finally {
    await fin.stop();
    fs.rmSync(dataDir, {recursive:true,force:true});
  }
});

test("server-scoped schedule arguments can propose exactly once and cannot override the selected peer", async () => {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),"fin-candidate-"));
  const fin=createFinServer({...options,dataDir});
  let posts=0;
  const receiver=Bun.serve({hostname:"127.0.0.1",port:0,fetch(){
    posts++;
    return Response.json({status:"agreed",matchedSlot:late,matchedVenue:"QA",sessionId:"QA"});
  }});
  try {
    fin.db.saveVault({freeSlots:[early,late]});
    fin.a2a.addPeer({name:"유진",group:"음악팀",endpointUrl:receiver.url.origin,sharedSecret:crypto.randomUUID()});
    fin.a2a.addPeer({name:"유진",group:"영업팀",endpointUrl:receiver.url.origin,sharedSecret:crypto.randomUUID()});
    const request="음악팀의 유진이랑 2028년 6월 13일 오후 3시 반에 합주 약속 잡아줘";
    const ctx={threadId:"default",turn:new ActionTurn(request,()=>true)};
    const run=(name:string,args:Record<string,unknown>)=>fin.registry.execute(fin.registry.get(name)!,args,ctx);
    const args={candidate:"current",topic:"합주"};
    const conditional=new ActionTurn("https://shop.invalid 매진이 사라지면 "+request+" 그리고 전화 예약해줘",()=>true);
    expect(conditional.bookingWatch).toBe(true);
    const pending={...ctx,turn:conditional};
    const lookupPending=await fin.registry.execute(fin.registry.get("lookup")!,{},pending);
    expect(JSON.parse(lookupPending.output)).toMatchObject({nextTool:"clarify",missing:"partySize"});
    expect((await fin.registry.execute(fin.registry.get("a2a_schedule")!,args,pending)).field).toBe("watcherId");
    expect((await run("a2a_schedule",args)).ok).toBe(false);
    const lookup=JSON.parse((await run("lookup",{})).output);
    expect(lookup.scheduleArgs).toEqual({candidate:"current"});
    expect((await run("a2a_schedule",{...args,slot:early})).ok).toBe(false);
    expect(posts).toBe(0);
    const result=await run("a2a_schedule",args);
    expect(result.approvalId).toBeTruthy();
    expect(fin.db.getApproval(result.approvalId!)?.status).toBe("pending");
    expect((await run("a2a_schedule",args)).ok).toBe(false);
    expect(posts).toBe(1);
  } finally {
    receiver.stop(true); await fin.stop(); fs.rmSync(dataDir,{recursive:true,force:true});
  }
});
