import type { FinAgentDeps } from "./agent";
import type { BookingFlow } from "./booking-flow";
import { ActionTurn } from "./action-turn";

// A delayed watch can propose a meeting once. It cannot grant consent, dial or retry an unknown send.
export async function resumeWatch(flow:BookingFlow, deps:FinAgentDeps) {
  const {db,registry,sentinel,calls}=deps;
  const {msg,plan}=flow;
  const {watcherId, resume}=plan;
  // The live turn already owns the message. A background event must first claim its saved checkpoint.
  const live=flow.next==="fin_stock" && plan.state==="running";
  if (!watcherId || (!live && flow.next!=="fin_signal") || calls.stopped) return;
  const watcher=db.getWatcher(watcherId);
  const threadId=msg.threadId;
  const expired=()=>!!resume && !(Date.parse(resume.slot.replace(" KST","+09:00").replace(" ","T"))>Date.now());
  const current=()=>!!resume && !calls.stopped && db.isLatestUserMessage(threadId,resume.sourceId) &&
    flow.fingerprint(watcherId,resume.peerId)===resume.fingerprint &&
    db.getVault().freeSlots.includes(resume.slot) && !expired();
  if (expired()) return flow.stop("expired","약속 시각이 지나 후속 제안을 중단했습니다.");
  if (!watcher?.enabled || (resume && !current())) {
    flow.stop("cancelled","감시 중단 또는 요청·일정 변경으로 후속 제안을 중단했습니다.");
    return;
  }
  if (live && watcher.lastStatus!=="triggered") return flow.stock(false);
  if (watcher.lastStatus==="error") return flow.retryRead();
  if (watcher.lastStatus!=="triggered") return flow.resetReadFailures();
  if (!live && !db.claimBooking(msg)) return;
  try {
    if (!live) flow.signal();
    if (!resume) return flow.needsReview();
    const {clarification,sourceId,started,offset}=resume;
    const source=db.bookingSource(threadId,clarification?.requestId ?? sourceId);
    if (!source) return flow.needsReview();
    const turn=new ActionTurn(source.content.slice(offset),current,started);
    if (clarification) {
      const answers = [...(clarification.earlier ?? []), {field:clarification.field, sourceId}];
      if (!turn.restoreAnswers(answers, id => db.bookingSource(threadId, id))) return flow.needsReview();
    }
    if (!turn.bookingWatch || !turn.matchesRecoveryWatch(watcher) || turn.checkWatch(watcher.url)) return flow.needsReview();
    const execute=async (name:string,args:Record<string,unknown>)=>{
      const tool=registry.get(name)!;
      if (registry.inspect(tool,args,threadId,sentinel,db,"local").verdict.action!=="allow") return;
      return registry.execute(tool,args,{threadId,turn});
    };
    const lookup=await execute("lookup",{});
    const selected=turn.bookingDraft();
    if (!lookup?.ok || selected?.peerId!==resume.peerId || selected.slot!==resume.slot ||
        selected.partySize!==resume.partySize || selected.venue!==resume.venue ||
        selected.phoneNumber!==resume.phoneNumber) return flow.needsReview();
    turn.bookingFlow=flow;
    turn.watch={id:watcherId,booking:true};
    const {venue,phoneNumber,partySize}=resume;
    const result=await execute("a2a_schedule",{candidate:"current",watcherId,venue,phoneNumber,partySize});
    if (plan.sessionId || plan.state==="blocked") return;
    if (!current()) return flow.stop("cancelled","요청이나 감시 조건이 변경되어 제안을 중단했습니다.");
    if (plan.waitingFor==="signal") return;
    if (!result?.ok || !turn.proposalId) return flow.stop("failed","약속 제안 결과를 확인하지 못했습니다. 친구 탭에서 기록을 확인해 주세요.");
  } catch {
    flow.stop("unknown_effect","약속 제안 결과를 확인하지 못했습니다. 자동 재전송하지 않습니다.");
  }
}
