import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFinServer } from "../src/server/index";
import { validateInput, type InputSchema } from "../src/server/tools/contract";
import { inputs } from "../src/server/tools/inputs";
import { MantaHubClient } from "../src/server/devices/manta-hub";

const phone = {calleeName:"매장",phoneNumber:"00000001234"};
const slot = "2027-04-08 15:30 KST";
const url = "https://desk.invalid";
const valid:Record<keyof typeof inputs,object> = {
  place_search:{}, lookup:{}, clarify:{field:"partySize"}, memory_save:{fact:"기억"}, memory_search:{query:"검색"},
  browser_open:{url}, browser_click:{x:0,y:1}, browser_snapshot:{}, browser_scroll:{deltaY:-120},
  browser_type:{text:"메시지",submit:false}, watcher_add:{url,kind:"text_change",intervalSec:15},
  device_list:{}, device_action:{nodeId:"device",command:{type:"click",x:0,y:1}},
  phone_call:{...phone,slot,partySize:3,seating:"창가석"}, a2a_schedule:{peerId:"peer",slot},
  booking_call:{sessionId:"session"}, request_approval:{title:"작업",summary:"승인 요청"}, wait_for_approval:{approvalId:"id"},
};

test("every advertised MCP input matches the dispatcher and rejects extra fields before effects or approval", async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"fin-contract-"));
  const fin=createFinServer({dataDir:dir,port:0,host:"127.0.0.1",startWatchers:false,startHeartbeat:false,startTelegram:false});
  let id=0;
  const request = async (method:string, params={}) => {
    const res=await fetch(fin.url+"/mcp",{method:"POST",headers:{Authorization:"Bearer "+fin.token,"Content-Type":"application/json"},
      body:JSON.stringify({id:++id,method,params})});
    const msg=await res.json() as {id:number;result:{tools:{name:string;inputSchema:InputSchema}[];isError:boolean;
      structuredContent:{code:string;next:string};content:{text:string}[]}};
    expect(msg.id).toBe(id);
    return msg.result;
  };
  try {
    const {tools}=await request("tools/list");
    expect(tools.map(t=>t.name).sort()).toEqual(Object.keys(valid).map(n=>"fin_"+n).sort());
    for (const {name,inputSchema} of tools) {
      const key=name.slice(4) as keyof typeof inputs;
      expect(inputSchema).not.toHaveProperty("anyOf");
      expect(inputSchema).toEqual(JSON.parse(JSON.stringify(inputs[key])));
      expect(validateInput(inputSchema,valid[key])).toBeUndefined();
      const result=await request("tools/call",{name,arguments:{...valid[key],secret_key:"sensitive test value"}});
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({code:"invalid_arguments",next:"correct_input"});
      expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
      expect(JSON.stringify(result)).not.toContain("sensitive test value");
    }
    for (const args of [null,[],true,"{}"]) {
      const result=await request("tools/call",{name:"fin_browser_snapshot",arguments:args});
      expect(result.structuredContent.code).toBe("invalid_arguments");
    }
    for (const [name,args] of [["fin_watcher_add",{kind:"price_below",url,targetValue:"0"}],
      ["fin_browser_open",{url:"https://user:secret@desk.invalid/"}]]) {
      const result=await request("tools/call",{name,arguments:args});
      expect(result.structuredContent.code).toBe("invalid_arguments");
      expect(JSON.stringify(result)).not.toContain("user:secret");
    }
    expect((await request("tools/call",{name:"fin_invented"})).structuredContent.code).toBe("unknown_tool");
    expect(fin.db.listApprovals()).toHaveLength(0);
    expect(fin.db.listWatchers()).toHaveLength(0);
    expect(fin.db.listCalls()).toHaveLength(0);
    expect(fin.sentinel.isTainted("default")).toBe(false);
  } finally {
    await fin.stop();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test("conditional inputs reject partial inquiries, partial bookings, guessed fields and malformed commands", () => {
  const cases:[InputSchema,unknown][]=[
    [inputs.phone_call,{...phone,goal:"문의",slot}], [inputs.phone_call,{...phone,slot,partySize:"3",seating:"창가석"}],
    [inputs.phone_call,{...phone,slot:"2027-04-08 25:75 KST",partySize:2,seating:"창가석"}],
    [inputs.a2a_schedule,{slot}], [inputs.a2a_schedule,{slot,peerId:"p",venue:"매장"}],
    [inputs.a2a_schedule,{candidate:"previous"}], [inputs.a2a_schedule,{candidate:"current",partySize:4}],
    [inputs.a2a_schedule,{}], [inputs.a2a_schedule,{peerId:"p"}],
    [inputs.watcher_add,{url,kind:"keyword_present"}], [inputs.watcher_add,{url,kind:"other"}],
    [inputs.watcher_add,{url,kind:"text_change",intervalSec:14}],
    [inputs.browser_type,{text:"내용",submit:"false"}],[inputs.browser_click,{x:1}],
    [inputs.browser_open,{url:"file:///tmp/invalid"}],[inputs.clarify,{field:"partySize",answer:"3명"}],
    [inputs.request_approval,{title:"test",summary:"test",category:"unknown"}],
    [inputs.device_action,{nodeId:"d",command:{type:"click",x:4}}],
    [inputs.device_action,{nodeId:"d",command:{type:"type_text",text:"text",key:"Enter"}}],
  ];
  for(const [schema,args] of cases) expect(validateInput(schema,args)).toBeDefined();
  expect(validateInput(inputs.phone_call,{...phone,goal:"문의"})).toBeUndefined();
  expect(validateInput(inputs.a2a_schedule,{slot,peerName:"민영",watcherId:"w",venue:"매장",partySize:3})).toBeUndefined();
  expect(validateInput(inputs.a2a_schedule,{candidate:"current",topic:"점심"})).toBeUndefined();
});

test("the Hub adapter reads DeviceView and binary screens and emits one Rust NodeCommand", async () => {
  const sent:unknown[]=[];
  const hub=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req) {
    const route=new URL(req.url).pathname;
    if (route==="/api/devices") return Response.json([{capabilities:{node_id:"qa",name:"QA"},online:true,leased_by:"private"}]);
    if (route==="/api/devices/qa/screen") return new Response(new Uint8Array([1,2,3]),{headers:{"content-type":"image/png"}});
    if (route==="/api/devices/qa/command") {sent.push(await req.json());return Response.json({ok:true,output:"ok"});}
    return new Response(null,{status:404});
  }});
  const client = new MantaHubClient(hub.url.origin);
  try {
    expect(await client.listDevices()).toMatchObject([{node_id:"qa",name:"QA",online:true}]);
    expect(await client.getScreen("qa")).toBe("data:image/png;base64,AQID");
    expect((await client.sendCommand("qa",{type:"click",x:3})).ok).toBe(false);
    expect((await client.sendCommand("qa",{type:"click",x:3,y:4})).ok).toBe(true);
    expect(sent).toEqual([{action:"click",x:3,y:4,button:"left"}]);
  } finally {client.stop();hub.stop(true);}
});
