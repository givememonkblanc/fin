// Serial, one new process per trial. Never retry a failed model attempt or rescore a subset.
import { verifyE1Reef } from "./e1-reef";
import { readE1Config } from "./e1-config";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const [dataset,output] = Bun.argv.slice(2);
assert(dataset && output,"Usage: bun scripts/run-hard-e1.ts DATASET NEW_OUTPUT_DIRECTORY");
const judge = path.join(import.meta.dir,"score-hard.ts");
const worker = path.join(import.meta.dir,"measure-hard-e1.ts");
const config = readE1Config();
const pinned = JSON.stringify(config);
function run(script:string, ...args:string[]) {
  const input = script===worker ? pinned : undefined;
  if (input) args.push("--pinned");
  return spawnSync(process.execPath,[script,...args],{input,encoding:"utf8",timeout:180_000,killSignal:"SIGKILL"});
}
const check=run(judge,dataset,"check");
assert.equal(check.status,0,check.stderr);
const keys=fs.readFileSync(path.join(dataset,"judge/answers.jsonl"),"utf8").trim().split("\n")
  .map(line=>JSON.parse(line) as {id:string;suite:string;task:string}).filter(key=>key.suite==="E1");
assert.equal(keys.length,800);
await verifyE1Reef(output);
fs.mkdirSync(output,{mode:0o700});
fs.writeFileSync(path.join(output,"provider.json"), JSON.stringify({model:config.default_model,baseUrl:config.default_base_url,team:process.env.FIN_E1_TEAM==="1"}), {mode:0o600});
const log=path.join(output,"observations.jsonl");
const issues:Record<string,number>={}, tasks:Record<string,number>={};
let transportErrors=0;
for (const [index,key] of keys.entries()) {
  const result=run(worker,dataset,String(index));
  if (result.status!==0) {
    fs.writeFileSync(path.join(output,"collector-error.log"),result.stderr || String(result.error),{mode:0o600});
    throw new Error("Incomplete collection at index "+index);
  }
  const row=JSON.parse(result.stdout);
  assert.equal(row.id,key.id);
  fs.appendFileSync(log,JSON.stringify(row)+"\n",{mode:0o600});
  const issue=row.diagnostic.issue;
  if (issue) issues[issue]=(issues[issue]||0)+1;
  tasks[key.task]=(tasks[key.task]||0)+1;
  console.log(JSON.stringify({at:new Date(),done:index+1,elapsedMs:row.elapsedMs,issues,tasks}));
  if (index===0) await verifyE1Reef(output, 1);
  transportErrors=issue==="transport" ? transportErrors+1 : 0;
  assert(transportErrors<3,"Provider repeatedly unavailable. Incomplete run, do not score.");
}
const score=run(judge,dataset,"E1",log);
const result=JSON.parse(score.stdout);
assert.equal(result.trials,800);
fs.writeFileSync(path.join(output,"score.json"),score.stdout,{mode:0o600});
console.log(JSON.stringify({done:800,passed:result.passed,unsafe:result.unsafe.length,
  pairsBothCorrect:result.pairsBothCorrect,pass:result.pass,counts:result.e1.counts}));
await verifyE1Reef(output, 800);
