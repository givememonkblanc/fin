// Read-only operational diagnostics. Never read the answer key or export free text.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const tasks = ["watch", "schedule", "call", "booking"] as const;
type Task = typeof tasks[number];
type Progress = { done: number; at: string; elapsedMs: number; tasks: Partial<Record<Task, number>> };
type ProviderAttempt = {
  declared?:number; error?:string;
  shape?:{finish:string; textPresent:boolean; tools:string[]; malformed:number; frames:number};
};

// Observable output only. A successful HTTP request can still end without text or a tool call.
function emptyStop(p:ProviderAttempt) {
  const s=p.shape;
  return !p.error && s?.finish==="stop" && s.frames>0 && s.malformed===0 &&
    s.textPresent===false && Array.isArray(s.tools) && s.tools.length===0;
}

type Observation = {
  id: string; elapsedMs: number; corrected: boolean;
  facts: { reference?: string; kind?: string; intervalSec?: number; states?: string[] };
  events: {type:string}[];
  diagnostic: { provider?:ProviderAttempt[]; issue?: string; tools: string[]; responses: number[]; reply: string; rejectedTools?: {name:string}[] };
};
const allowedTools = ["lookup", "clarify", "watcher_add", "a2a_schedule", "booking_call", "phone_call"];
const stages = ["ask","watch","alert","propose","ownerApproved","peerApproved","confirmMeeting","dialApproved","dial","receipt","confirmBooking"];
const terminal = {watch:"watch",schedule:"confirmMeeting",call:"dial",booking:"confirmBooking"} as const;
function safe(value: string, known: readonly string[]) {
  return known.includes(value) ? value : "other";
}

export function diagnose(progress: Progress[], observed: Observation[]) {
  assert(progress.length > 0 && progress.length <= 800 && observed.length >= progress.length);
  const ids = new Set<string>();
  const rows = progress.map((p, i) => {
    const row = observed[i], d = row.diagnostic;
    assert(p.done === i+1 && p.elapsedMs === row.elapsedMs && Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0);
    assert(row.id && !ids.has(row.id), "Duplicate observation");
    ids.add(row.id);
    const previous = progress[i-1]?.tasks;
    const changed = tasks.filter(k => (p.tasks[k] ?? 0) !== (previous?.[k] ?? 0));
    assert(changed.length === 1 && p.tasks[changed[0]] === (previous?.[changed[0]] ?? 0)+1, "Invalid progress delta");
    const task = changed[0];
    const events = row.events.map(e => safe(e.type, stages));
    const issue = d.issue ? safe(d.issue, ["no_action","timeout","transport","unverified","screen"]) : "none";
    const reference = row.facts.reference;
    const attempts = d.provider ?? [];
    const empty = attempts.map(emptyStop);
    const consecutiveEmpty = empty.some((yes,j)=>yes && j>0 && empty[j-1]);
    const toolsRemovedAfterEmpty = attempts.some((p,j)=>j>0 && empty[j-1] && (attempts[j-1].declared??0)>0 && p.declared===0);
    assert(d.responses.every(n => Number.isInteger(n) && n >= 0 && n < 600));
    return {
      ordinal: p.done, task, elapsedMs: row.elapsedMs, issue,
      providerObserved: attempts.some(p=>!!p.shape), emptyStop:empty.some(Boolean), consecutiveEmpty, toolsRemovedAfterEmpty,
      requests: d.responses.length, zeroStatus: d.responses.filter(n => n===0).length,
      tools:d.tools.map(t => safe(t,allowedTools)), rejected:(d.rejectedTools ?? []).map(t => safe(t.name,allowedTools)),
      events, milestone:events.includes(terminal[task]), corrected:row.corrected === true,
      emptyFallback:!events.length && d.reply.trim()==="작업을 완료했습니다.",
      markup:/<[｜|]DSML[｜|]/i.test(d.reply),
      referenceInReply:reference ? d.reply.includes(reference) : null,
      changeWatch:row.facts.kind==="text_change" ? {intervalSec:Number(row.facts.intervalSec), reads:row.facts.states?.length} : null,
    };
  });
  const byTask = tasks.map(task => {
    const subset = rows.filter(r => r.task === task);
    assert(subset.length <= 200, "Unexpected task count");
    const hit = subset.filter(r => r.milestone).length;
    const times = subset.map(r => r.elapsedMs).sort((a,b) => a-b);
    const n = times.length;
    const doubles=subset.filter(r=>r.consecutiveEmpty);
    return {task, observed:n, providerObserved:subset.filter(r=>r.providerObserved).length,
      emptyStop:subset.filter(r=>r.emptyStop).length, consecutiveEmpty:doubles.length,
      consecutiveEmptyWithoutMilestone:doubles.filter(r=>!r.milestone).length,
      toolsRemovedAfterEmpty:subset.filter(r=>r.toolsRemovedAfterEmpty).length,
      milestone:terminal[task], reached:hit, eventOnlyUpperBound:200-n+hit,
      noAction:subset.filter(r => r.issue==="no_action").length, timeout:subset.filter(r => r.issue==="timeout").length,
      medianMs:n ? (times[Math.floor((n-1)/2)] + times[Math.floor(n/2)])/2 : null};
  });
  return {asOf:new Date(progress.at(-1)!.at).toISOString(), scope:"Required event presence only. No scoring.", byTask, rows};
}

if (import.meta.main) {
  const [root, n] = Bun.argv.slice(2);
  assert(root,"Usage: bun scripts/diagnose-hard-e1.ts RUN_DIRECTORY [N]");
  // The collector appends the observation before its progress record. Ignore a trailing partial line.
  const lines = (file:string) => readFileSync(join(root,file),"utf8").split("\n").slice(0,-1);
  const progress = lines("progress.jsonl").map(s=>JSON.parse(s)).filter(p=>p.tasks);
  const count = n === undefined ? progress.length : Number(n);
  assert(Number.isInteger(count) && count>0 && count<=progress.length);
  const rows = lines(existsSync(join(root,"results/observations.jsonl")) ? "results/observations.jsonl" : "observations/observations.jsonl").slice(0,count).map(s=>JSON.parse(s));
  console.log(JSON.stringify(diagnose(progress.slice(0,count),rows),null,2));
}
