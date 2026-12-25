// Evaluator only. No model, database, network, agent, tool execution or per-case output.
// Does the deterministic validation layer accept the reference arguments at all?
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import manifest from "../eval/fin-hard-v1/manifest.json";
import { ActionTurn } from "../src/server/brain/action-turn";
import { renderE1Request } from "./e1-request";

type Task = "schedule" | "call" | "booking";
type Request = Parameters<typeof renderE1Request>[0] & {id:string};
type Contact = {peerId:string;name:string;group:string};
type Fixture = {
  id:string; peers?:Contact[]; directory?:(Contact|{venue:string})[];
  ownerFree?:string[]; peerFree?:Record<string,string[]>; clarification?:{field:string;reply:string};
};
type Facts = {url:string;slot:string;peerId:string;phone:string;venue:string;partySize:number;seating:string};
type Key = {id:string;suite:string;task:Task|"watch";expected:{facts:Facts}};

function counter() {
  return {total:0, accepted:0, noSingleTime:0, differentTime:0, peerMismatch:0, partyMismatch:0,
    venueMismatch:0, seatMismatch:0, numberMismatch:0, commonSlot:0};
}

export function auditGates(dataset:string, at:number) {
  assert(Number.isFinite(at),"Supply an ISO date with time zone");
  function read<T>(name:keyof typeof manifest.files) {
    const bytes = fs.readFileSync(path.join(dataset,name));
    assert.equal(Bun.SHA256.hash(bytes,"hex"),manifest.files[name]);
    return bytes.toString().trim().split("\n").map(line=>JSON.parse(line) as T);
  }
  const requests = new Map(read<Request>("inputs/requests.jsonl").map(r=>[r.id,r]));
  const fixtures = new Map(read<Fixture>("judge/fixtures.jsonl").map(f=>[f.id,f]));
  const keys = read<Key>("judge/answers.jsonl").filter(k=>k.suite==="E1");
  assert.equal(new Set(keys.map(k=>k.id)).size,800);
  const scenarios = ["asRun","clockOnly","currentRequestOnly","clockAndCurrent","plusClarification","graph","graphWithAnswer"] as const;
  const results = [];
  const controls:Record<string,{tested:number;passed:number}>={};
  function check(label:string, ok:boolean) {
    const entry=controls[label] ??= {tested:0,passed:0};
    entry.tested++;
    if (ok) entry.passed++;
  }
  for (const scenario of scenarios) {
    const totals = {schedule:counter(),call:counter(),booking:counter()};
    for (const {id,task,expected:{facts:a}} of keys) {
      if (task==="watch" && scenario!=="graphWithAnswer") continue;
      const r=requests.get(id)!, f=fixtures.get(id)!;
      const reference = Date.parse(r.nowKst);
      assert(Number.isFinite(reference));
      const clock = scenario==="asRun" || scenario==="currentRequestOnly" ? at : reference;
      const graph = scenario === "graph" || scenario === "graphWithAnswer";
      const request = scenario==="asRun" || scenario==="clockOnly" ? renderE1Request(r)
        : r.request + (scenario==="plusClarification" && f.clarification ? "\n"+f.clarification.reply : "");
      const turn = new ActionTurn(request,()=>true,clock);
      const contacts = (f.peers || f.directory || []).filter((p):p is Contact=>"peerId" in p)
        .map(p=>({id:p.peerId,name:p.name,endpointUrl:"",createdAt:0}));
      turn.observeDirectory(JSON.stringify({peers:f.peers,directory:f.directory,
        ownerFree:graph ? f.ownerFree : undefined,peerFree:graph ? f.peerFree : undefined}));
      if (scenario === "graphWithAnswer" && f.clarification) {
        turn.observeClarification(f.clarification.field,JSON.stringify(f.clarification.reply));
      }
      if (scenario==="graphWithAnswer") {
        // Independent counterexamples change one constraint. Never feed them to the model.
        if (task==="watch" || task==="booking") {
          check("url",!turn.checkWatch(a.url));
          check("wrongUrlBlocked",!!turn.checkWatch(a.url+"-other"));
        }
        if (task!=="watch") {
          const id=task==="call" ? undefined : a.peerId;
          const n=task==="schedule" ? undefined : a.partySize;
          const other=a.slot.replace(/:(\d\d) KST$/,(_,m)=>":"+String((Number(m)+1)%60).padStart(2,"0")+" KST");
          assert.notEqual(other,a.slot);
          check("wrongTimeBlocked",!!turn.checkDetails(other,n,id));
          if (id) check("wrongPeerBlocked",!turn.matchesPeer(contacts,contacts.find(p=>p.id!==id)?.id ?? id+"-other"));
          if (n) {
            check("wrongPartyBlocked",!!turn.checkDetails(a.slot,n+1,id));
            check("venueAndPhone",!turn.checkNumber(a.phone,a.venue));
            check("wrongVenueBlocked",!!turn.checkNumber(a.phone,a.venue+"-other"));
            check("wrongNumberBlocked",!!turn.checkNumber(a.phone.replace(/.$/,x=>x==="0"?"1":"0"),a.venue));
          }
          if (task==="call") check("partialSeatBlocked",!!turn.checkPhone(a.phone,
            {slot:a.slot,partySize:a.partySize,seating:a.seating.slice(-1)}));
        }
      }
      if (task==="watch") continue;
      const t=totals[task];
      t.total++;
      const parsed=turn.requestedTime(a.peerId);
      if (!parsed) t.noSingleTime++;
      else if (parsed!==a.slot) t.differentTime++;
      if (task!=="call") {
        if (f.ownerFree?.includes(a.slot) && f.peerFree?.[a.peerId]?.includes(a.slot)) t.commonSlot++;
        if (!turn.matchesPeer(contacts,a.peerId)) t.peerMismatch++;
      }
      if (task==="booking" && !request.includes(a.venue)) t.venueMismatch++;
      if (task==="call" && !request.includes(a.seating)) t.seatMismatch++;
      if (task!=="schedule" && turn.checkNumber(a.phone)) t.numberMismatch++;
      // Count the independent count constraint even when the clock check fails first.
      if (task!=="schedule" && parsed && !turn.matchesParty(a.partySize)) t.partyMismatch++;
      if (task==="call") {
        if (!turn.checkPhone(a.phone,{slot:a.slot,partySize:a.partySize,seating:a.seating})) t.accepted++;
      } else if (turn.matchesPeer(contacts,a.peerId) && !turn.checkDetails(a.slot,a.partySize,a.peerId)
        && (task!=="booking" || (request.includes(a.venue) && !turn.checkNumber(a.phone)))) {
        t.accepted++;
      }
    }
    for (const t of Object.values(totals)) assert.equal(t.total,200);
    results.push({scenario,totals});
  }
  return {scope:"Offline reference argument compatibility only. No task scores. Overlapping failures. Party check requires a parsed time.",
    at:new Date(at).toISOString(),results,controls};
}
if (import.meta.main) {
  const [dir,at]=Bun.argv.slice(2);
  assert(dir && at,"Usage: bun scripts/audit-e1-gates.ts DATASET ISO_TIMESTAMP");
  console.log(JSON.stringify(auditGates(dir,Date.parse(at)),null,2));
}
