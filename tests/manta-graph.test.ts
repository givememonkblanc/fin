import { answerToolPermissions } from "./manta-permissions";
import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFinServer } from "../src/server/index";
import { resolveMantaBinary } from "../src/server/manta/engine";

const binary = resolveMantaBinary();

// The real native executor talks only to the local scripted provider and the temporary Fin server.
test.skipIf(!binary || process.platform === "win32")("native run_graph blocks a phone action after failed Fin lookup", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fin-graph-"));
  const tools = ["lookup", "phone_call"].map(n => "mcp__fin__fin_" + n);
  const graph = {nodes:[
    {id:"identify", tool:tools[0], arguments:{}},
    {id:"contact", tool:tools[1], arguments:{phoneNumber:"00000000000",goal:"문의",calleeName:"매장"},depends_on:["identify"]},
  ]};
  let calls = 0, offered = false, blocked = false;
  const provider = Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req) {
    const body = await req.json() as {tools?: {function:{name:string}}[]; messages: {role:string; content:string}[]};
    calls++;
    if (calls === 1) offered = ["run_graph",...tools].every(name => body.tools?.some(t => t.function.name === name));
    else blocked ||= body.messages.some(m => m.role === "tool" && /blocked/i.test(m.content) && /contact/.test(m.content));
    const delta = calls === 1 ? {tool_calls:[{index:0,id:"plan",type:"function",
      function:{name:"run_graph",arguments:JSON.stringify(graph)}}]} : {content:"전화가 완료됐습니다."};
    const chunk = JSON.stringify({choices:[{index:0,delta,finish_reason:calls === 1 ? "tool_calls" : "stop"}]});
    return new Response("data: "+chunk+"\n\ndata: [DONE]\n\n",{headers:{"Content-Type":"text/event-stream"}});
  }});
  const old = process.env.FIN_DISABLE_MANTA;
  delete process.env.FIN_DISABLE_MANTA;
  const fin = createFinServer({host:"127.0.0.1",port:0,dataDir:dir,token:crypto.randomUUID(),
    startTelegram:false,startWatchers:false,startHeartbeat:false,mantaCustomBin:"/bin/sh",
    mantaCustomArgs:["-c",'exec env -i HOME="$PWD" PATH="/usr/bin:/bin" "$0" --acp --provider openai --api-key isolated --model mock --base-url "$1"',binary!,provider.url.origin+"/v1"]});
  const permissions = answerToolPermissions(fin, [tools[0]]);
  try {
    const reply = await fin.agent.handleUserPrompt("graph","친구를 확인한 다음 전화해 줘");
    expect(offered).toBe(true);
    expect(blocked).toBe(true);
    expect(fin.db.listCalls()).toHaveLength(0);
    expect(fin.db.listApprovals().filter(a => !a.details.mantaPermission)).toHaveLength(0);
    expect(fin.db.listApprovals().some(a => a.title === "Manta 실행 승인: " + tools[1])).toBe(false);
    const core = reply.steps?.find(s=>s.tool==="manta_core");
    expect(core?.status).toBe("error");
    expect(core?.outputSummary).toContain("Fin 단계 1회");
    expect(reply.content).not.toContain("완료됐습니다");
  } finally {
    clearInterval(permissions);
    if (old === undefined) delete process.env.FIN_DISABLE_MANTA;
    else process.env.FIN_DISABLE_MANTA = old;
    await fin.stop();
    provider.stop(true);
    fs.rmSync(dir,{force:true,recursive:true});
  }
},30_000);

test("Fin refuses end_turn success text on incomplete, unknown or exhausted runs and preserves ACP Ask for reads", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"fin-outcome-"));
  const script = path.join(dir,"outcomes.ts");
  fs.writeFileSync(script,`
    import { createInterface } from "node:readline";
    const send = data => console.log(JSON.stringify({jsonrpc:"2.0",...data}));
    let n=0, prompt;
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method,result,params} = JSON.parse(line);
      if (method==="initialize") send({id,result:{}});
      if (method==="session/new") send({id,result:{sessionId:"native"}});
      if (method==="session/prompt") {
        n++;
        prompt = id;
        if (n===4) {
          send({id:70,method:"session/request_permission",params:{sessionId:"native",toolCall:{kind:"read",title:"Read"},
            options:[{kind:"allow_once",optionId:"yes"},{kind:"reject_once",optionId:"no"}]}});
          continue;
        }
        send({method:"session/update",params:{sessionId:"native",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"untrusted success"}}}});
        send({id,result:{stopReason:"end_turn",_meta:{manta:{outcome:["","incomplete","unknown_effect","turn_finished"][n],
          usage:{model_attempts:2,tool_calls:1,tokens:33,stopped:n===3?"internal reason":null}}}}});
      }
      if (id===70 && result) {
        send({method:"session/update",params:{sessionId:"native",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:result.outcome.optionId}}}});
        send({id:prompt,result:{stopReason:"end_turn",_meta:{manta:{outcome:"verified"}}}});
      }
    }
  `);
  const old = process.env.FIN_DISABLE_MANTA;
  delete process.env.FIN_DISABLE_MANTA;
  const fin = createFinServer({host:"127.0.0.1",port:0,dataDir:dir,token:crypto.randomUUID(),
    startTelegram:false,startWatchers:false,startHeartbeat:false,mantaCustomBin:process.execPath,mantaCustomArgs:[script]});
  try {
    for (const expected of ["확인할 수 없습니다","불확실","실행 예산"]) {
      const reply = await fin.agent.handleUserPrompt("test","상태 확인");
      expect(reply.content).toContain(expected);
      expect(reply.content).not.toContain("untrusted success");
      expect(reply.steps?.find(s=>s.tool==="manta_core")).toMatchObject({status:"error",outputSummary:"모델 2회 · 도구 1회 · 토큰 33 · Fin 단계 0회"});
    }
    let asked = 0;
    const reply = await fin.manta.prompt("test","read",{onPermissionRequest:async () => { asked++; return false; }});
    expect(asked).toBe(1);
    expect(reply).toBe("no");
  } finally {
    if (old === undefined) delete process.env.FIN_DISABLE_MANTA;
    else process.env.FIN_DISABLE_MANTA = old;
    await fin.stop();
    fs.rmSync(dir,{force:true,recursive:true});
  }
},30_000);

test.skipIf(!binary || process.platform === "win32")("native Manta receives the Fin schema, repairs one rejected call and sees one pending approval", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"fin-tool-repair-"));
  const name = "mcp__fin__fin_phone_call";
  let count=0, schema=false, corrected=false, pending=false;
  const provider = Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req) {
    const body=await req.json() as {tools?:{function:{name:string;parameters:{required:string[]}}}[];
      messages:{role:string;content:string}[]};
    const last = body.messages.filter(m=>m.role==="tool").at(-1)?.content ?? "";
    if (++count===1) schema=!!body.tools?.find(t=>t.function.name===name)?.function.parameters.required.includes("calleeName");
    if (count===2) corrected=last.includes("invalid_arguments") && last.includes("calleeName") && last.includes("correct_input");
    if (count===3) pending=last.includes("await_user_approval") && last.includes("callId");
    const args={phoneNumber:"00000001234",goal:"영업시간 문의",calleeName:count===1 ? undefined : "테스트 매장"};
    const delta=count<=2 ? {tool_calls:[{index:0,id:"request"+count,type:"function",function:{name,arguments:JSON.stringify(args)}}]}
      : {content:"승인 대기"};
    const chunk=JSON.stringify({choices:[{index:0,delta,finish_reason:count<=2?"tool_calls":"stop"}]});
    return new Response("data: "+chunk+"\n\ndata: [DONE]\n\n",{headers:{"Content-Type":"text/event-stream"}});
  }});
  const old=process.env.FIN_DISABLE_MANTA;
  delete process.env.FIN_DISABLE_MANTA;
  const fin=createFinServer({host:"127.0.0.1",port:0,dataDir:dir,token:crypto.randomUUID(),
    startTelegram:false,startWatchers:false,startHeartbeat:false,mantaCustomBin:"/bin/sh",
    mantaCustomArgs:["-c",'exec env -i HOME="$PWD" PATH="/usr/bin:/bin" "$0" --acp --provider openai --api-key isolated --model mock --base-url "$1"',binary!,provider.url.origin+"/v1"]});
  const permissions = answerToolPermissions(fin, [name]);
  try {
    await fin.agent.handleUserPrompt("repair","테스트 매장 00000001234에 전화해서 영업시간을 문의해 주세요");
    expect({schema,corrected,pending,count}).toEqual({schema:true,corrected:true,pending:true,count:3});
    expect(fin.db.listApprovals().filter(a => !a.details.mantaPermission)).toHaveLength(1);
    expect(fin.db.listCalls().map(c=>c.status)).toEqual(["awaiting_approval"]);
    const denied=fin.db.listAudit().filter(a=>a.decision==="deny");
    expect(denied).toHaveLength(1);
    expect(denied[0].reason).toContain("calleeName");
    expect(denied[0].reason).not.toContain("00000001234");
  } finally {
    clearInterval(permissions);
    if (old===undefined) delete process.env.FIN_DISABLE_MANTA;
    else process.env.FIN_DISABLE_MANTA=old;
    await fin.stop();
    provider.stop(true);
    fs.rmSync(dir,{recursive:true,force:true});
  }
},30_000);
