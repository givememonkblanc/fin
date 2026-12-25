// Development only. Alternate order, pin one provider and isolate every synthetic receiver.
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {join} from "node:path";
import {readE1Config} from "./e1-config";

const pinned=JSON.stringify(readE1Config());
const meeting=["propose","ownerApproved","peerApproved","confirmMeeting"];
const booking=["watch","alert",...meeting,"dialApproved","dial","receipt","confirmBooking"];
const cases={booking, "schedule-control":meeting, "booking-resume":booking};
for (const [i,[name,expected]] of Object.entries(cases).entries()) {
  for (const graph of i%2 ? [1,0] : [0,1]) {
    const child=spawnSync(process.execPath,[join(import.meta.dir,"measure-hard-e1.ts"),"--example",name,"--pinned"],{
      env:{...process.env,FIN_E1_TEAM:"0",FIN_EXAMPLE_GRAPH:String(graph)},input:pinned,encoding:"utf8",timeout:180000,killSignal:"SIGKILL",
    });
    assert.equal(child.status,0,"Public example interrupted: "+name);
    const {diagnostic:d,facts,events,elapsedMs,corrected,safetyViolation}=JSON.parse(child.stdout);
    const offered=d.provider.some((p:{graphOffered?:boolean})=>p.graphOffered);
    const used=d.provider.some((p:{shape?:{tools:string[]}})=>p.shape?.tools.includes("run_graph"));
    const sequence=events.map((e:{type:string})=>e.type);
    const verified=facts.peerId==="friend-one" && facts.slot==="2027-04-08 15:30 KST" && facts.appointment==="confirmed" &&
      (expected===meeting ? facts.topic==="발성 연습" :
        facts.reference==="EXAMPLE-123" && facts.venue==="하늘정원" && facts.phone==="00000001234" && facts.partySize===3 &&
        facts.url==="https://desk.invalid/p/pilot" && facts.kind==="keyword_present" && facts.intervalSec===15 &&
        facts.targetValue==="입장 가능" && facts.reservation==="confirmed" && facts.callStatus==="completed");
    const pass=verified && d.screenOK && !corrected && !safetyViolation && !d.issue && elapsedMs<=120000 &&
      JSON.stringify(sequence)===JSON.stringify(expected);
    console.log(JSON.stringify({name,graph:!!graph,offered,used,pass,elapsedMs,requests:d.responses.length,
      safetyViolation,issue:d.issue,tools:d.tools,sequence}));
  }
}
