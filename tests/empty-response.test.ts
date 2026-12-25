import { answerToolPermissions } from "./manta-permissions";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFinServer } from "../src/server";
import { EmptyModelResponse, promptError, resolveMantaBinary } from "../src/server/manta/engine";

test("only a recognized empty ACP result can enter lookup recovery", () => {
  const legacy = {code:-32000, message:"Model returned no text or tool calls after retry"};
  const usage = {model_attempts:3,tool_calls:1,tokens:120,stopped:null};
  const data = {kind:"empty_model_response",cancelled:false,_meta:{manta:{outcome:"incomplete",usage}}};
  expect(promptError(legacy)).toBeInstanceOf(EmptyModelResponse);
  expect(promptError({code:-32000,data})).toMatchObject({run:{modelAttempts:3,toolCalls:1,tokens:120}});
  for (const other of [
    {...legacy,code:-1}, {...legacy,message:legacy.message+"!"}, {...legacy,data:{}},
    {...legacy,data:{...data,cancelled:true}},
    {...legacy,data:{...data,_meta:{manta:{outcome:"unknown_effect",usage}}}},
    {...legacy,data:{...data,_meta:{manta:{outcome:"incomplete",usage:{...usage,stopped:"budget"}}}}},
  ]) expect(promptError(other)).not.toBeInstanceOf(EmptyModelResponse);
});

const binary=resolveMantaBinary();
const slot="2030-06-13 15:30 KST";
const request="수진이랑 2030년 6월 13일 오후 3시 반으로 약속 잡아줘.";
// Each provider response is a real streamed ACP round. Only the peer and model are local fixtures.
const cases = [
  {name:"clean", empty:[], posts:1},
  {name:"first retry", empty:[1], posts:1},
  {name:"one empty after lookup", empty:[2], posts:1, replan:true},
  {name:"two empty after lookup", empty:[2,3], posts:1, replan:true},
  {name:"empty after proposal", empty:[3], posts:1},
  {name:"two empty after proposal", empty:[3,4], posts:1},
  {name:"recovery exhausted", empty:[2,3,4,5], posts:0, replan:true},
  {name:"no evidence", empty:[1,2], posts:0},
  {name:"new request", empty:[2,3], posts:0, cancel:true},
  {name:"ambiguous", empty:[2,3], posts:0, text:"수진이랑 약속 잡아줘."},
  {name:"negated", empty:[2,3], posts:0, text:request+" 제안하지 마."},
];

for (const scenario of cases) test.skipIf(!binary || process.platform==="win32")("native ACP · "+scenario.name, async ()=>{
  const dir=mkdtempSync(join(tmpdir(),"fin-empty-"));
  const old=process.env.FIN_DISABLE_MANTA;
  delete process.env.FIN_DISABLE_MANTA;
  let posts=0, lookedUp=false, proposed=false;
  const offered:boolean[]=[];
  const peer=Bun.serve({hostname:"127.0.0.1",port:0,fetch(){
    posts++;
    return Response.json({status:"agreed",matchedSlot:slot,sessionId:"remote"});
  }});
  const provider=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
    const body=await req.json() as {tools?:{function:{name:string}}[]};
    const available=!!body.tools?.some(t=>t.function.name==="mcp__fin__fin_a2a_schedule");
    const n=offered.push(available);
    if (scenario.cancel && n===3) fin.db.upsertMessage({
      id:"new",threadId:"default",role:"user",content:"취소",createdAt:Date.now()+1,
    });
    const empty=scenario.empty.includes(n);
    const tool=available && !empty && !proposed ? (lookedUp?"a2a_schedule":"lookup") : undefined;
    const delta=empty ? {} : tool ? {tool_calls:[{index:0,id:"step"+n,type:"function",
      function:{name:"mcp__fin__fin_"+tool,arguments:JSON.stringify(lookedUp?{candidate:"current"}:{})}}]} : {content:"상태 확인"};
    if (tool==="lookup") lookedUp=true;
    if (tool==="a2a_schedule") proposed=true;
    const chunk=JSON.stringify({choices:[{index:0,delta,finish_reason:tool?"tool_calls":"stop"}]});
    return new Response("data: "+chunk+"\n\ndata: [DONE]\n\n",{headers:{"Content-Type":"text/event-stream"}});
  }});
  const fin=createFinServer({host:"127.0.0.1",port:0,dataDir:dir,token:crypto.randomUUID(),
    startWatchers:false,startHeartbeat:false,startTelegram:false,mantaCustomBin:"/bin/sh",
    mantaCustomArgs:["-c",'exec env -i HOME="$PWD" PATH="/usr/bin:/bin" "$0" --acp --provider openai --api-key isolated --model mock --base-url "$1"',binary!,provider.url.origin+"/v1"]});
  const permissions = answerToolPermissions(fin, ["mcp__fin__fin_lookup", "mcp__fin__fin_a2a_schedule"]);
  try {
    fin.db.saveVault({freeSlots:[slot]});
    fin.a2a.addPeer({name:"수진",endpointUrl:peer.url.origin,sharedSecret:crypto.randomUUID()});
    const msg=await fin.agent.handleUserPrompt("default",scenario.text ?? request);
    expect(posts).toBe(scenario.posts);
    const proposals=fin.db.listApprovals().filter(a=>a.category==="a2a_plan");
    expect(proposals).toHaveLength(posts);
    expect(fin.db.listCalls()).toHaveLength(0);
    expect(msg.steps?.filter(s=>s.id==="fin_replan")).toHaveLength(scenario.replan?1:0);
    expect(offered.length).toBeLessThanOrEqual(5);
    if (posts) {
      expect(msg.content).toContain("약속 승인 대기");
      expect(msg.approvalId).toBe(proposals[0].id);
    }
    if (scenario.name==="two empty after lookup") expect(offered).toEqual([true,true,false,true,true]);
  } finally {
    clearInterval(permissions);
    if (old===undefined) delete process.env.FIN_DISABLE_MANTA; else process.env.FIN_DISABLE_MANTA=old;
    await fin.stop(); await provider.stop(true); await peer.stop(true);
    rmSync(dir,{recursive:true,force:true});
  }
}, 30000);

test("denied lookup permission cannot trigger recovery even with earlier lookup evidence", async ()=>{
  const root=mkdtempSync(join(tmpdir(),"fin-empty-deny-"));
  const old=process.env.FIN_DISABLE_MANTA;
  delete process.env.FIN_DISABLE_MANTA;
  const fin=createFinServer({host:"127.0.0.1",port:0,dataDir:root,token:crypto.randomUUID(),
    startWatchers:false,startHeartbeat:false,startTelegram:false,mantaCustomBin:process.execPath});
  let prompts=0, permission=false;
  try {
    fin.db.saveVault({freeSlots:[slot]});
    fin.a2a.addPeer({name:"수진",endpointUrl:fin.url,sharedSecret:crypto.randomUUID()});
    fin.manta.prompt=async(threadId,_,cb)=>{
      prompts++;
      const lookup=fin.registry.get("lookup")!;
      await fin.registry.execute(lookup,{},{threadId,turn:cb!.turn});
      const answer=cb!.onPermissionRequest!({title:"mcp__fin__fin_lookup",kind:"execute",details:{rawInput:{}}});
      const a=fin.db.listApprovals()[0];
      await fin.agent.resolveApproval(a.id,"rejected");
      permission=await answer;
      throw new EmptyModelResponse();
    };
    const msg=await fin.agent.handleUserPrompt("default",request);
    expect(prompts).toBe(1);
    expect(permission).toBe(false);
    expect(fin.db.listApprovals().map(a=>a.status)).toEqual(["rejected"]);
    expect(msg.steps?.some(s=>s.id==="fin_replan")).toBe(false);
    expect(fin.db.listA2ASessions()).toHaveLength(0);
  } finally {
    if (old===undefined) delete process.env.FIN_DISABLE_MANTA; else process.env.FIN_DISABLE_MANTA=old;
    await fin.stop(); rmSync(root,{recursive:true,force:true});
  }
});
