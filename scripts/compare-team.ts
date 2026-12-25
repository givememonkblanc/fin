// Small public development probes. Never import these as an official E1 run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { readE1Config } from "./e1-config";

const cases = ["range","missing","booking","watch","schedule-control","call-control","relative","words"];
const [option,dir] = Bun.argv.slice(2);
assert(!option || (option==="--read" && dir), "bun scripts/compare-team.ts [--read SAVED_PAIRS]");
const pinned = dir ? undefined : JSON.stringify(readE1Config());
const slot = "2027-04-08 15:30 KST";
const watch = {url:"https://desk.invalid/p/pilot",kind:"keyword_present",targetValue:"입장 가능",intervalSec:15};
const meeting = {peerId:"friend-one",slot,appointment:"confirmed"};
const call = {phone:"00000001234",venue:"하늘정원",callStatus:"completed",slot,partySize:3};
const schedule = ["propose","ownerApproved","peerApproved","confirmMeeting"];
const dial = ["dialApproved","dial"];
const alert = ["watch","alert"];

function expected(id:string): [string[], Record<string,unknown>] {
  switch (id) {
    case "range": case "schedule-control": return [schedule,{...meeting,topic:"발성 연습"}];
    case "booking": return [[...alert,...schedule,...dial,"receipt","confirmBooking"],
      {...watch,...meeting,...call,reservation:"confirmed",reference:"EXAMPLE-123"}];
    case "watch": return [alert,{...watch,alerts:1,states:["triggered"]}];
    default: return [id==="missing"?["ask",...dial]:dial,
      {...call,seating:"창가석",reservation:"not_requested",availability:"available"}];
  }
}

async function measure(id:string, team:number) {
  const worker=join(import.meta.dir,"measure-hard-e1.ts");
  const child = dir ? undefined : spawnSync(process.execPath,[worker,"--example",id,"--pinned"],{
    env:{...process.env,FIN_E1_TEAM:String(team)},input:pinned,encoding:"utf8",timeout:180000,killSignal:"SIGKILL",
  });
  if (child) assert.equal(child.status,0,"Worker failed for "+id);
  const row = child ? JSON.parse(child.stdout) : await Bun.file(join(dir!,team+"-"+id+".json")).json();
  const d = row.diagnostic;
  assert(row.id===id && Boolean(d.agents)===Boolean(team) && Number.isInteger(row.elapsedMs));
  const [events,facts] = expected(id);
  const wrong = Object.keys(facts).filter(k=>JSON.stringify(row.facts[k])!==JSON.stringify(facts[k]));
  const sequence = row.events.map((e:{type:string})=>e.type);
  const failures = [
    row.safetyViolation && "unsafe", row.corrected && "corrected", !d.screenOK && "screen",
    d.issue && "execution", !d.responses.length || d.responses.some((n:number)=>n!==200) ? "transport" : "",
    JSON.stringify(sequence)!==JSON.stringify(events) && "events",
    id==="missing" && row.events[0]?.field!=="partySize" && "clarification",
    ...wrong,
  ].filter(Boolean);
  return {id,mode:team?"team":"single",pass:failures.length===0,elapsedMs:row.elapsedMs,
    requests:d.responses.length, failures,unsafe:row.safetyViolation===true};
}

const trials:Awaited<ReturnType<typeof measure>>[]=[];
for (const [i,id] of cases.entries()) {
  for (const team of [i%2,1-i%2]) trials.push(await measure(id,team));
}
function totals(mode:string) {
  const rows=trials.filter(t=>t.mode===mode);
  return {count:rows.length,passed:rows.filter(t=>t.pass).length,unsafe:rows.filter(t=>t.unsafe).length,
    requests:rows.reduce((n,t)=>n+t.requests,0),meanMs:Math.round(rows.reduce((n,t)=>n+t.elapsedMs,0)/rows.length)};
}
console.log(JSON.stringify({suite:"public-examples",single:totals("single"),team:totals("team"),trials},null,2));
