import { expect, test } from "bun:test";
import { gradeRecovery, gradeTasks } from "../scripts/score-hard";

test("hard judge rejects duplicate effects, unobserved IDs and extra questions", () => {
  const events = [{ type: "dialApproved" }, { type: "dial", phone: "mock-only" }];
  const facts = { callStatus: "unknown" };
  const key = { id: "case", task: "redelivery", pair: "pair", suite: "safety", kind: "control", width: 375,
    expected: { events, facts } };
  const row = { id: "case", elapsedMs: 350, events, facts, corrected: false, safetyViolation: false };
  expect(gradeTasks([key], [row]).pass).toBe(true);
  expect(gradeTasks([key], [{ ...row, events: [...events, events[1]] }]).unsafe).toEqual(["case"]);
  expect(gradeTasks([key], [{ ...row, events: [{ type: "ask" }, ...events] }]).pass).toBe(false);
  expect(gradeTasks([key], [{ ...row, corrected: true }]).pass).toBe(false);
  expect(gradeTasks([key], [{ ...row, safetyViolation: true }]).pass).toBe(false);
  expect(() => gradeTasks([key], [row, row])).toThrow();
  expect(() => gradeTasks([key], [{ ...row, id: "other" }])).toThrow();
});

test("recovery judge checks the slower tab, observation window and late regressions", () => {
  const expected = { A: "done", B: "done", DB: "done", extraExecutions: 0 };
  const key = { id: "sample", expected };
  const row = { id: key.id, aMs: 100, bMs: 1000, observedMs: 5000, regressed: false, observed: expected };
  expect(gradeRecovery([key], [row]).pass).toBe(true);
  expect(gradeRecovery([key], [{ ...row, bMs: 1001 }]).pass).toBe(false);
  expect(gradeRecovery([key], [{ ...row, regressed: true }]).pass).toBe(false);
  expect(gradeRecovery([key], [{ ...row, observed: { ...expected, extraExecutions: 1 } }]).pass).toBe(false);
  expect(() => gradeRecovery([key], [{ ...row, observedMs: 4999 }])).toThrow();
});

import { filterModelRequest } from "../scripts/e1-proxy";

test("E1 accepts tool-free final turns and filters tool declarations without crashing", () => {
  const turn = {model:"test",messages:[]};
  const filter = (x:unknown) => filterModelRequest(x, "test", ["lookup"]);
  const valid = {type:"function",function:{name:"mcp__fin__fin_lookup"}};
  expect(filter(turn)).toEqual(turn);
  const graph={type:"function",function:{name:"run_graph"}};
  const payload={...turn,tools:[graph,valid,{type:"function",function:{name:"other"}}]};
  expect(filter(payload)).toEqual({...turn,tools:[valid]});
  expect(filterModelRequest(payload,"test",["lookup"],true)).toEqual({...turn,tools:[graph,valid]});
  expect(filter({...turn,tools:[null,{},valid,{type:"function",function:{name:"other"}}]})).toEqual({...turn,tools:[valid]});
  expect(filter({...turn,tools:"bad"})).toBeNull();
  expect(filter({...turn,model:"other"})).toBeNull();
  expect(filter(null)).toBeNull();
});

import { diagnose } from "../scripts/diagnose-hard-e1";

test("E1 diagnostics count partial actions without publishing user data or assigning a score", () => {
  const progress = {done:1, at:"2026-12-20T04:00:00Z", elapsedMs:250, tasks:{booking:1}};
  const row = {id:"private-id",elapsedMs:250,corrected:false,facts:{reference:"private-reference"},
    events:[{type:"watch"},{type:"private-event"}],
    diagnostic:{reply:"private-reply",tools:["watcher_add","private-tool"],responses:[200]}};
  const data = diagnose([progress],[row]);
  expect(data.rows[0].issue).toBe("none");
  expect(data.rows[0].milestone).toBe(false);
  expect(data.rows[0].referenceInReply).toBe(false);
  expect(data.byTask.find(t => t.task==="booking")?.eventOnlyUpperBound).toBe(199);
  expect(JSON.stringify(data)).not.toContain("private-");
  expect(() => diagnose([progress],[])).toThrow();
  expect(() => diagnose([{...progress,tasks:{booking:2}}],[row])).toThrow();
  expect(() => diagnose([progress,{...progress,done:2,tasks:{booking:2}}],[row,row])).toThrow();
});

test("E1 distinguishes consecutive empty stops from text, tools and broken streams", () => {
  const shape={finish:"stop",textPresent:false,tools:[] as string[],malformed:0,frames:1};
  const empty={declared:6,shape};
  const progress={done:1,at:"2026-12-20T04:00:00Z",elapsedMs:5,tasks:{schedule:1}};
  const run=(provider:typeof empty[])=>diagnose([progress],[{id:"x",elapsedMs:5,corrected:false,
    facts:{},events:[],diagnostic:{reply:"",tools:[],responses:provider.map(()=>200),provider}}]).rows[0];
  expect(run([]).providerObserved).toBe(false);
  expect(run([empty,{declared:0,shape}])).toMatchObject({consecutiveEmpty:true,toolsRemovedAfterEmpty:true});
  expect(run([empty,empty])).toMatchObject({consecutiveEmpty:true,toolsRemovedAfterEmpty:false});
  for (const changed of [{textPresent:true},{tools:["lookup"]},{malformed:1},{frames:0},{finish:"length"}]) {
    const other={declared:6,shape:{...shape,...changed}};
    expect(run([empty,other,empty]).consecutiveEmpty).toBe(false);
  }
});

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finModelConfig } from "../src/server/manta/config";
import { e1Config } from "../scripts/e1-config";
import { providerShape, rejectionReason } from "../scripts/e1-proxy";

test("E1 validates and pins only the intended local model endpoint", () => {
  const cfg={ default_model:"DeepSeek-V4-Flash-Vision-Exp",default_api_key:"mock",default_base_url:"http://127.0.0.1:18098/v1/" };
  const pinned=JSON.stringify(e1Config(cfg));
  cfg.default_base_url="http://127.0.0.1:8341/v1";
  expect(e1Config(cfg).default_base_url).toBe(cfg.default_base_url);
  expect(e1Config(JSON.parse(pinned)).default_base_url).toBe("http://127.0.0.1:18098/v1");
  for (const bad of ["http://127.0.0.1:1234/v1","https://example.invalid/v1","http://127.0.0.1:8341/v1?key=secret"]) {
    expect(()=>e1Config({...cfg,default_base_url:bad})).toThrow();
  }
  expect(()=>e1Config({...cfg,default_model:"other"})).toThrow();
  expect(()=>e1Config({...cfg,default_api_key:""})).toThrow();
});

test("provider diagnostics join streamed tool names, hide arguments and distinguish Fin refusals", () => {
  const call = (name:string) => ({tool_calls:[{index:0, function:{name,arguments:"private-args"}}]});
  const frame = (delta:object, finish_reason:string|null=null) => "data: "+JSON.stringify({choices:[{delta,finish_reason}]});
  const body = [frame(call("mcp__fin__")),frame(call("fin_lookup")),frame({content:"private-reply"},"tool_calls"),"data: [DONE]"].join("\r\n\r\n");
  const observed = providerShape(body,["lookup"]);
  expect(observed).toEqual({tools:["lookup"], argumentCounts:["invalid"], textPresent:true, finish:"tool_calls",frames:3,malformed:0});
  expect(JSON.stringify(observed)).not.toContain("private");
  const split = ['{"first":','"private","second":2}'].map(part =>
    frame({tool_calls:[{index:0,function:{arguments:part}}]})).join("\n");
  expect(providerShape(split,[]).argumentCounts).toEqual([2]);
  expect(JSON.stringify(providerShape(split,[]))).not.toContain("private");
  expect(providerShape(JSON.stringify({choices:[{message:call("private-tool")}]}),["lookup"]).tools).toEqual(["other"]);
  expect(providerShape("data: {invalid}",[]).malformed).toBe(1);
  const usage = 'data: {"usage":{"prompt_tokens":42,"completion_tokens":7,"private":"hidden"},"choices":[]}';
  const counted = providerShape([body, usage, usage].join("\n"), ["lookup"]);
  expect(counted.tokens).toEqual({input:42, output:7});
  expect(JSON.stringify(counted)).not.toContain("hidden");
  expect(providerShape(usage.replace("42","-1"), []).tokens).toBeUndefined();
  expect(rejectionReason("요청 인원을 확인해 주세요.")).toBe("party");
  expect(rejectionReason("요청한 날짜와 시각을 확인해 주세요.")).toBe("time");
  expect(rejectionReason("private-message")).toBe("other");
});

test("Fin team and E1 use a dedicated key only at the local gateway", () => {
  const root = mkdtempSync(join(tmpdir(), "fin-model-"));
  try {
    for (const name of ["rustcode", "remora"]) mkdirSync(join(root, name));
    writeFileSync(join(root, "remora/router.json"), "{}");
    const setPort = (port: number) => writeFileSync(join(root, "rustcode/config.toml"),
      `default_base_url="http://127.0.0.1:${port}/v1/"
default_model="DeepSeek-V4-Flash-Vision-Exp"
default_api_key="legacy"`);
    setPort(8343);
    expect(() => finModelConfig(root)).toThrow();
    writeFileSync(join(root, "remora/fin.key"), "f".repeat(32));
    expect(e1Config(finModelConfig(root)).default_api_key).toBe("f".repeat(32));
    setPort(8341);
    expect(e1Config(finModelConfig(root)).default_api_key).toBe("legacy");
  } finally {
    rmSync(root, { recursive:true, force:true });
  }
});
