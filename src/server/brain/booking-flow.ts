import { bookingResult, bookingTasks, nextBookingTask, type BookingPlan, type BookingProgress, type BookingTask, type ChatMessage } from "../../shared/types";
import type { FinDatabase } from "../db";
import type { ActionTurn } from "./action-turn";
import type { TeamSpan } from "./team";


type RecordSpan = (span:TeamSpan) => void;
const elapsed = (start:number) => Math.min(86_400_000, Math.max(0, Date.now()-start));

// A durable, ordered prefix of server receipts. Reconciliation never performs an external action.
export class BookingFlow {
  readonly plan: BookingProgress;
  private readOnly = true;
  private recoveryStart?: number;

  constructor(readonly msg:ChatMessage, private db:FinDatabase, private save:(msg:ChatMessage)=>void,
    private record?:RecordSpan, trace:string=crypto.randomUUID()) {
    this.plan = msg.bookingProgress ??= {trace, startedAt:Date.now(), done:[], state:"running"};
  }

  get next() { return nextBookingTask(this.plan); }

  private wait(forWhat:NonNullable<BookingProgress["waitingFor"]>) {
    this.plan.state="waiting";
    this.plan.waitingFor=forWhat;
  }

  private get nextLabel() { return this.next ? bookingTasks[this.next] : "완료"; }

  // Compare the original contact and watcher, including a change of endpoint or credentials.
  fingerprint(watcherId:string, peerId:string) {
    const w=this.db.getWatcher(watcherId), peer=this.db.listPeers().find(p=>p.id===peerId);
    if (!w?.enabled || !peer) return;
    return Bun.SHA256.hash(JSON.stringify([w.id,w.createdAt,w.url,w.kind,w.intervalSec,w.targetValue,w.renderMode,
      peer.id,peer.name,peer.group,peer.endpointUrl,peer.sharedSecret]),"hex");
  }

  stop(reason:NonNullable<BookingProgress["stopReason"]>, text:string) {
    this.block(reason==="expired"?"timeout":reason==="unknown_effect"?"failed":reason);
    this.plan.stopReason=reason;
    this.msg.content=text;
    this.save(this.msg);
  }

  resetReadFailures() {
    if (this.plan.readFailures) {
      this.plan.readFailures=0;
      this.wait("signal");
      this.msg.content="감시가 정상화됐습니다. 예약 조건을 기다리고 있습니다.";
      this.save(this.msg);
    }
  }

  signal() {
    this.pass("fin_signal");
    this.plan.readFailures=0;
    this.msg.content="감시 조건을 확인했습니다. 매장과 재고를 다시 확인하고 있습니다.";
    this.save(this.msg);
  }

  retryRead() {
    const count=this.plan.readFailures=(this.plan.readFailures??0)+1;
    if (count>=3) return this.stop("failed","감시 페이지를 연속 3회 확인하지 못해 예약을 중단했습니다. 감시 설정을 확인해 주세요.");
    this.wait("retry");
    this.msg.content="감시 페이지를 읽지 못했습니다. 다음 감시 주기에 다시 확인합니다.";
    this.save(this.msg);
  }

  needsReview() {
    delete this.plan.resume;
    this.wait("review");
    this.msg.content="감시 조건이 충족됐습니다. 감시 탭에서 매장과 약속 조건을 확인한 뒤 예약을 이어가세요.";
    this.save(this.msg);
  }
  private span(phase:TeamSpan["phase"], result:TeamSpan["result"], ms:number) {
    this.record?.({trace:this.plan.trace, phase, result, ms});
  }

  private pass(phase:BookingTask) {
    if (this.next !== phase || this.plan.state === "blocked") return;
    const ms = elapsed(this.plan.startedAt);
    delete this.plan.waitingFor;
    this.plan.done.push({phase, ms});
    this.plan.startedAt = Date.now();
    this.plan.state = this.next ? "running" : "complete";
    this.span(phase,"ok",ms);
  }

  private block(result:TeamSpan["result"]="failed") {
    if (!this.next || this.plan.state === "blocked") return;
    delete this.plan.waitingFor;
    delete this.plan.resume;
    this.plan.stopReason=result==="cancelled" || result==="rejected" ? result : "failed";
    this.plan.state = "blocked";
    this.span(this.next,result,elapsed(this.plan.startedAt));
  }

  // A permission prompt, rejected operation or attempted write disqualifies lookup recovery.
  noReplay() { this.readOnly = false; }

  before(name:string, args:Record<string,unknown>, turn:ActionTurn) {
    if (name === "lookup" || name === "clarify") return;
    this.noReplay();
    if (this.plan.state === "blocked") return turn.refuse("중단된 예약입니다. 실행 내역을 확인해 주세요.");
    if (name === "watcher_add" && this.next === "fin_watch" && turn.bookingInputsReady() &&
        args.forBooking === true && ["keyword_present","keyword_absent"].includes(String(args.kind))) return;
    if (name === "a2a_schedule" && this.next === "fin_stock" && this.plan.watcherId === args.watcherId &&
        turn.bookingInputsReady()) return;
    if (name === "booking_call" && this.next==="fin_dial" && this.plan.sessionId && args.sessionId === this.plan.sessionId) return;
    return turn.refuse("예약 단계 확인이 필요합니다. 다음 단계 · " + this.nextLabel, undefined, "correct_input");
  }

  observe(turn:ActionTurn, publish=true) {
    if (turn.bookingInputsReady()) this.pass("fin_lookup");
    if (turn.watch?.booking && this.plan.waitingFor!=="signal") {
      const w = this.db.getWatcher(turn.watch.id);
      if (w?.enabled && (this.next === "fin_watch" || this.plan.watcherId === w.id)) {
        this.plan.watcherId = w.id;
        this.pass("fin_watch");
        this.endRecovery();
        if (w.lastStatus === "triggered") this.pass("fin_signal");
      }
    }
    if (turn.proposalId && this.next === "fin_proposal") {
      this.plan.sessionId = turn.proposalId;
      delete this.plan.resume;
    }
    if (this.plan.sessionId) this.verify();
    if (publish) this.save(this.msg);
  }

  stock(ok:boolean) {
    if (this.next !== "fin_stock") return;
    if (ok) this.pass("fin_stock");
    else if (this.plan.resume) {
      // No peer request was sent. Only the condition and stock check need new evidence.
      this.span("fin_stock","rejected",elapsed(this.plan.startedAt));
      this.plan.done=this.plan.done.filter(step=>step.phase!=="fin_signal");
      this.plan.startedAt=Date.now();
      this.wait("signal");
      this.msg.content="재고 재확인에서 예약 가능 여부가 바뀌어 감시를 계속합니다.";
    } else {
      this.block("rejected");
      this.msg.content="재고를 다시 확인하지 못해 약속을 제안하지 않았습니다.";
    }
    this.save(this.msg);
  }

  canContinue(turn:ActionTurn) {
    return this.readOnly && !this.plan.replanned && turn.current() && turn.cleanBudget &&
      !turn.blocked && !turn.stopped && !turn.watch && !turn.proposalId && !turn.phoneId && !this.msg.approvalId;
  }

  replan(turn:ActionTurn) {
    if (!this.canContinue(turn) || this.next !== "fin_watch" || !turn.canResumeWatch()) return false;
    this.plan.replanned = true;
    this.recoveryStart = Date.now();
    this.save(this.msg);
    return true;
  }

  endRecovery() {
    if (this.recoveryStart === undefined) return;
    this.span("fin_replan",this.plan.watcherId ? "ok" : "failed",elapsed(this.recoveryStart));
    this.recoveryStart = undefined;
  }

  finish(turn:ActionTurn, interrupted:boolean) {
    this.endRecovery();
    this.observe(turn,false);
    if (this.plan.sessionId || this.plan.state === "complete" || this.plan.state === "blocked") return;
    if (turn.stopped === "waiting_input") this.wait("input");
    else if (turn.stopped || !turn.current() || interrupted) this.block(turn.current() ? "failed" : "cancelled");
    else if ((this.next === "fin_signal" || this.next === "fin_stock") && this.plan.watcherId &&
        !this.msg.approvalId && turn.canProposeBooking) {
      const draft=turn.bookingDraft();
      const fingerprint=draft && this.fingerprint(this.plan.watcherId,draft.peerId);
      if (turn.source && draft && fingerprint) this.plan.resume={...draft,...turn.source,fingerprint};
      if (this.next==="fin_stock") {
        if (!this.plan.resume) this.needsReview();
        return;
      }
      this.wait("signal");
      if (this.db.getWatcher(this.plan.watcherId)?.lastStatus==="error") return this.retryRead();
    }
    else this.block();
    if (turn.stopped || interrupted || !turn.current()) return;
    this.msg.content = turn.blocked || (this.plan.state === "waiting"
      ? "감시 조건이 아직 확인되지 않아 약속이나 예약 전화를 요청하지 않았습니다."
      : this.nextLabel + " 단계에서 멈췄습니다. 예약 기록을 확인하지 못했습니다.");
  }

  verify() {
    const {plan:p, msg, db} = this;
    if (!p.sessionId || p.state === "blocked" || p.state === "complete") return;
    const session = db.getA2ASession(p.sessionId);
    const approval = session?.approvalId ? db.getApproval(session.approvalId) : null;
    const booking = approval?.details.booking as BookingPlan | undefined;
    const invalid = () => { this.block(); msg.content = "승인과 예약 기록이 일치하지 않습니다. 예약 미확인"; };
    if (!session || !approval || approval.category !== "a2a_plan" || !booking || !p.watcherId || booking.watcherId !== p.watcherId ||
        approval.threadId !== msg.threadId || approval.details.sessionId !== session.id ||
        booking.venue !== session.proposedVenue || approval.details.slot !== session.proposedSlot) return invalid();
    if (session.status==="failed") {
      this.block();
      msg.content="약속을 확인하지 못했습니다. 친구 탭에서 진행 기록을 확인해 주세요.";
      return;
    }
    this.pass("fin_proposal");
    this.wait(approval.status==="approved"?"peer":approval.details.peerDecision==="approved"?"owner":"both");
    msg.approvalId = approval.id;
    if (session.status === "declined" || approval.status === "rejected" || approval.details.peerDecision === "rejected") {
      this.block("rejected");
      msg.content = "약속이 거절됐습니다. 예약 전화를 요청하지 않았습니다.";
      return;
    }
    if (session.status !== "confirmed" || approval.status !== "approved" || approval.details.peerDecision !== "approved") {
      msg.content = "두 분의 약속 승인을 기다리고 있습니다. 예약 전화는 별도 승인이 필요합니다.";
      return;
    }
    this.pass("fin_consent");
    this.wait("number");
    const call = db.getBookingCall(session.id);
    if (!call) {
      msg.content = "약속이 확정됐습니다. 친구 탭에서 예약 전화번호를 확인해 주세요.";
      return;
    }
    const dial = call.approvalId ? db.getApproval(call.approvalId) : null;
    const b = call.booking;
    const target = dial?.details.booking as typeof b;
    if (!dial || dial.category !== "phone_call" || !b || !target || dial.threadId !== msg.threadId || dial.details.callId !== call.id ||
        dial.details.mode !== call.mode || dial.details.goal !== call.goal ||
        dial.details.phoneNumber !== call.phoneNumber || dial.details.calleeName !== call.calleeName ||
        b.sessionId !== session.id || b.watcherId !== p.watcherId || b.slot !== session.proposedSlot ||
        b.partySize !== booking.partySize || call.calleeName !== booking.venue ||
        (booking.phoneNumber && booking.phoneNumber !== call.phoneNumber) ||
        target.sessionId !== b.sessionId || target.slot !== b.slot || target.partySize !== b.partySize ||
        target.watcherId !== b.watcherId) return invalid();
    msg.approvalId = dial.id;
    if (dial.status !== "approved" && call.status === "completed") return invalid();
    if (b.reference && (call.mode === "simulator" || !call.providerSid || !b.reference.trim())) return invalid();
    msg.content = bookingResult(call);
    if (dial.status === "approved") this.pass("fin_dial");
    if (dial.status === "rejected" || call.status === "rejected") return this.block("rejected");
    if (call.status === "completed") {
      this.pass("fin_call");
      if (b.reference?.trim()) this.pass("fin_receipt");
      else this.wait("receipt");
    } else if (!["awaiting_approval","dialing","in_progress"].includes(call.status)) this.block();
    else this.wait(dial.status==="approved"?"call":"dial");
  }
}
