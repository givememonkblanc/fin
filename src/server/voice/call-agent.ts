import crypto from "node:crypto";

import { actionApprovalMs, callStatusLabels } from "../../shared/types";
import { inquiryGoal, inquiryResult, parseInquiry } from "./inquiry";
import { katRequest, KatDeclined, validKatConfig } from "./katcloud";
import { callError } from "../../shared/validation";
import type { ApprovalRequest, FinEvent, PhoneCallLine, PhoneCallRecord } from "../../shared/types";
import type { FinDatabase } from "../db";

/**
 * AI Phone Call engine with strict HITL approval before dialing.
 * - Real Twilio mode when Account SID + Auth Token + From Number are configured in Vault.
 * - Built-in live-transcript Simulator mode so users can experience & test full call workflows immediately.
 */
export class PhoneCallAgent {
  private disposed = false;
  private readonly abort = new AbortController();

  constructor(
    private readonly db: FinDatabase,
    private readonly emit: (ev: FinEvent) => void,
    private readonly issueWebhookToken: (callId: string) => string,
    private readonly onDispatch?: (call: PhoneCallRecord) => void,
  ) {}

  get stopped(): boolean {
    return this.disposed;
  }

  stop(): void {
    this.disposed = true;
    this.abort.abort();
  }

  /** Stages a phone call and creates a mandatory approval request before dialing. */
  requestCall(params: {
    calleeName: string;
    phoneNumber: string;
    goal: string;
    threadId?: string;
    booking?: PhoneCallRecord["booking"];
    inquiry?: PhoneCallRecord["inquiry"];
  }): { call: PhoneCallRecord; approval: ApprovalRequest } {
    if (params.inquiry && (params.booking || !parseInquiry(params.inquiry) || params.goal !== inquiryGoal(params.inquiry))) {
      throw new Error("좌석 문의 조건과 통화 목적이 일치하지 않습니다.");
    }
    const error = callError(params.calleeName, params.phoneNumber, params.goal);
    if (error) throw new Error(error);
    const vault = this.db.getVault();
    const hasTwilio = Boolean(
      vault.twilioAccountSid.trim() &&
        vault.twilioAuthToken.trim() &&
        vault.twilioFromNumber.trim(),
    );
    const mode = vault.phoneProvider === "auto" ? (hasTwilio ? "twilio" : "simulator") : vault.phoneProvider;
    if (mode === "katcloud" && (!validKatConfig(vault) || params.goal.length > 4000)) {
      throw new Error("KAT Cloud 설정과 통화 목적(4,000자 이내)을 확인해 주세요.");
    }
    const carrier = mode === "katcloud" ? "KAT Cloud" : "Twilio";
    const now = Date.now();
    const callId = `call_${crypto.randomBytes(6).toString("hex")}`;
    const approvalId = `appr_${crypto.randomBytes(6).toString("hex")}`;

    const call: PhoneCallRecord = {
      id: callId,
      calleeName: params.calleeName.trim(),
      phoneNumber: params.phoneNumber.trim(),
      goal: params.goal.trim(),
      booking: params.booking,
      inquiry: params.inquiry,
      mode,
      status: "awaiting_approval",
      transcript: [
        {
          speaker: "system",
          text:
            mode === "simulator" ? "모의 전화 승인 대기 중" : `실제 ${carrier} 발신 승인 대기 중`,
          ts: now,
        },
      ],
      approvalId,
      createdAt: now,
    };

    const approval: ApprovalRequest = {
      id: approvalId,
      threadId: params.threadId || "default",
      category: "phone_call",
      title: call.inquiry ? `좌석 문의 승인 · 예약 금지 · ${call.calleeName}` : `AI 전화 발신 승인: ${call.calleeName}`,
      summary: `[${mode === "simulator" ? "모의 전화" : "실제 전화 · " + carrier}] ${call.phoneNumber}로 전화를 걸어 "${call.goal}"을(를) 대신 진행합니다. (15분 내 승인)`,
      details: {
        callId,
        calleeName: call.calleeName,
        phoneNumber: call.phoneNumber,
        goal: call.goal,
        mode,
        senderRevision: mode !== "simulator" ? this.db.senderRevision() : undefined,
        booking: params.booking,
        inquiry: params.inquiry,
      },
      status: "pending",
      createdAt: now,
    };

    this.db.stageCall(call, approval);
    this.emit({ type: "call_updated", call });
    this.emit({ type: "approval_created", approval });
    return { call, approval };
  }

  validateTarget(approval: ApprovalRequest): void {
    const call = this.db.getCall(String(approval.details.callId));
    if (!call || call.approvalId !== approval.id || approval.category !== "phone_call" ||
        approval.details.callId !== call.id || approval.details.phoneNumber !== call.phoneNumber ||
        approval.details.goal !== call.goal || approval.details.mode !== call.mode ||
        JSON.stringify(approval.details.inquiry) !== JSON.stringify(call.inquiry) ||
        (call.inquiry && (call.booking || !parseInquiry(call.inquiry) || call.goal !== inquiryGoal(call.inquiry))) ||
        JSON.stringify(approval.details.booking) !== JSON.stringify(call.booking) ||
        approval.details.calleeName !== call.calleeName) {
      throw new Error("발신 승인과 요청 정보가 일치하지 않습니다. 요청을 취소하고 다시 만들어 주세요.");
    }
  }

  recordReceipt(callId: string, receipt: Record<string, unknown>): PhoneCallRecord | null {
    const call = this.db.getCall(callId);
    const booking = call?.booking;
    const reference = typeof receipt?.reference === "string" ? receipt.reference.trim() : "";
    if (!call || call.mode === "simulator" || call.status !== "completed" || !booking ||
        !call.providerSid || call.providerSid !== receipt.providerSid || call.calleeName !== receipt.venue ||
        booking.slot !== receipt.slot || booking.partySize !== receipt.partySize ||
        !reference || reference.length > 100 || /[\r\n]/.test(reference)) return null;
    if (booking.reference) return booking.reference === reference ? call : null;
    const updated: PhoneCallRecord = {
      ...call, booking: { ...booking, reference },
      summary: `예약 확정 · ${call.calleeName} · ${booking.slot} · ${booking.partySize}명 · 등록한 확인번호 ${reference}`,
    };
    this.db.upsertCall(updated);
    this.emit({ type: "call_updated", call: updated });
    return updated;
  }

  async executeApprovedCall(callId: string): Promise<PhoneCallRecord> {
    const call = this.db.getCall(callId);
    if (!call) throw new Error(`Call not found: ${callId}`);

    if (call.status !== "awaiting_approval") return call;
    const approval = call.approvalId && this.db.getApproval(call.approvalId);
    if (!approval || approval.status !== "approved" || approval.details.callId !== call.id ||
        Date.now() - approval.createdAt >= actionApprovalMs) {
      throw new Error("발신 승인이 필요합니다.");
    }
    this.validateTarget(approval);
    if (call.mode !== "simulator" && approval.details.senderRevision !== this.db.senderRevision()) {
      throw new Error("발신 설정이 변경됐습니다. 새 승인이 필요합니다.");
    }
    if (!this.db.claimCall(callId, approval.id)) return this.db.getCall(callId)!;
    if (call.mode === "katcloud") {
      this.onDispatch?.(call);
      try {
        const current = await this.katUpdate(call, "dial");
        return this.followStatus(current);
      } catch (error) {
        return error instanceof KatDeclined
          ? this.updateCall(call, "failed", "KAT Cloud가 발신 요청을 거절했습니다. 키와 발신 설정을 확인해 주세요.")
          : this.updateCall(call, "unknown", "KAT Cloud 발신 결과 미확인 · 자동 재발신하지 않습니다.");
      }
    }
    if (call.mode === "twilio") {
      return this.runTwilioCall(call);
    }
    return this.runSimulatedCall(call);
  }

  rejectCall(callId: string, reason?: string): PhoneCallRecord | null {
    const call = this.db.getCall(callId);
    if (!call || call.status !== "awaiting_approval") return null;
    const updated: PhoneCallRecord = {
      ...call,
      status: "rejected",
      endedAt: Date.now(),
      transcript: [
        ...call.transcript,
        { speaker: "system", text: reason || "사용자가 전화 발신을 거절했습니다.", ts: Date.now() },
      ],
    };
    this.db.upsertCall(updated);
    this.emit({ type: "call_updated", call: updated });
    return updated;
  }

  private async runTwilioCall(call: PhoneCallRecord): Promise<PhoneCallRecord> {
    const vault = this.db.getVault();
    const owner = vault.ownerName || "사용자";
    this.updateCall(call, "dialing", "통신사에 발신을 요청했습니다.");
    if (!vault.twilioAccountSid || !vault.twilioAuthToken || !vault.twilioFromNumber) {
      return this.updateCall(call, "failed", "전화 설정이 변경되어 발신을 중단했습니다.");
    }

    try {
      const publicUrl = vault.publicBaseUrl?.trim().replace(/\/+$/, "");
      const form = new URLSearchParams({
        To: call.phoneNumber,
        From: vault.twilioFromNumber,
      });
      if (publicUrl && process.env.OPENAI_API_KEY) {
        // Bidirectional Twilio Media Streams <-> Realtime Voice (authenticated via per-call stream token)
        const st = this.issueWebhookToken(call.id);
        form.set(
          "Url",
          `${publicUrl}/api/voice/twilio/twiml/${encodeURIComponent(call.id)}?st=${encodeURIComponent(st)}`,
        );
        form.set("Method", "POST");
      } else {
        const twiml = `<?xml version="1.0" encoding="UTF-8"?><Response><Say language="ko-KR">안녕하세요. ${escapeXml(owner)}님의 AI 비서 핀입니다. ${escapeXml(call.goal)} 관련해서 연락드렸습니다.</Say><Pause length="2"/></Response>`;
        form.set("Twiml", twiml);
      }
      const auth = Buffer.from(`${vault.twilioAccountSid}:${vault.twilioAuthToken}`).toString(
        "base64",
      );
      this.onDispatch?.(call);
      const res = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(vault.twilioAccountSid)}/Calls.json`,
        {
          method: "POST",
          headers: {
            Authorization: `Basic ${auth}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
          redirect: "error",
          signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(15_000)]),
        },
      );
      if (!res.ok) {
        const rejected = res.status >= 400 && res.status < 500 && res.status !== 408;
        return this.updateCall(call, rejected ? "failed" : "unknown",
          `통신사 요청 ${rejected ? "거절" : "결과 미확인"} (HTTP ${res.status})`);
      }
      const data = await res.json() as { sid?: string; status?: string };
      if (!data.sid) return this.updateCall(call, "unknown", "통화 ID를 확인할 수 없습니다.");
      const current = this.recordStatus(call, data.sid, data.status);
      return this.followStatus(current);
    } catch {
      return this.updateCall(call, "unknown", "통신사 응답이 없어 발신 여부를 확인할 수 없습니다. 재발신하지 않았습니다.");
    }
  }

  // After a restart only GET the existing call. Never repeat a possibly accepted POST.
  resumePending(): void {
    for (const call of this.db.unfinishedCalls()) {
      if (call.providerSid) void this.followStatus(call);
      else this.updateCall(call, "unknown", "서버 재시작으로 발신 결과를 확인할 수 없습니다.");
    }
  }

  private async katUpdate(call: PhoneCallRecord, action: "dial" | "poll" | "end") {
    const { sid, status } = await katRequest(this.db.getVault(), call, action, this.abort.signal);
    const text = status === "completed" ? "통화 종료 · 대화 결과는 KAT Cloud 통화 기록에서 확인해 주세요." : callStatusLabels[status];
    return this.updateCall(call, status, text, sid);
  }

  async hangup(id: string): Promise<PhoneCallRecord | null> {
    const call = this.db.getCall(id);
    if (!call || !["dialing", "in_progress"].includes(call.status)) return null;
    if (call.mode === "simulator") return this.updateCall(call, "canceled", "사용자가 모의 통화를 종료했습니다.");
    if (!call.providerSid) return null;
    if (call.mode === "katcloud") return this.katUpdate(call, "end");
    const { twilioAccountSid, twilioAuthToken } = this.db.getVault();
    if (!twilioAccountSid || !twilioAuthToken) return null;
    const sid = call.providerSid;
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twilioAccountSid)}/Calls/${encodeURIComponent(sid)}.json`, {
      method: "POST", redirect: "error",
      headers: { Authorization: "Basic " + Buffer.from(`${twilioAccountSid}:${twilioAuthToken}`).toString("base64") },
      body: new URLSearchParams({ Status: "completed" }),
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(5000)]),
    });
    if (!res.ok) return null;
    const data = await res.json() as { sid: string; status: string };
    return data.sid === sid ? this.recordStatus(call, sid, data.status) : null;
  }

  private async followStatus(call: PhoneCallRecord): Promise<PhoneCallRecord> {
    const sid = call.providerSid;
    if (!sid) return call;
    const deadline = Date.now() + 30 * 60_000;
    let errors = 0;
    while (!this.disposed && ["dialing", "in_progress"].includes(call.status)) {
      await Bun.sleep(2000);
      if (this.disposed) return call;
      if (call.mode === "katcloud") {
        if (Date.now() > deadline) break;
        try { call = await this.katUpdate(call, "poll"); errors = 0; }
        catch { if (++errors >= 3) break; }
        continue;
      }
      const { twilioAccountSid, twilioAuthToken } = this.db.getVault();
      if (!twilioAccountSid || !twilioAuthToken || Date.now() > deadline) break;
      const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twilioAccountSid)}/Calls/${encodeURIComponent(sid)}.json`;
      try {
        const res = await fetch(url, {
          headers: { Authorization: "Basic " + Buffer.from(`${twilioAccountSid}:${twilioAuthToken}`).toString("base64") },
          redirect: "error",
          signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(5000)]),
        });
        if (!res.ok) throw new Error("Status unavailable");
        const data = await res.json() as { sid?: string; status?: string };
        if (data.sid !== sid) throw new Error("Unexpected call");
        call = this.recordStatus(call, sid, data.status);
        errors = 0;
      } catch {
        if (++errors >= 3) break;
      }
    }
    if (this.disposed || !["dialing", "in_progress"].includes(call.status)) return call;
    return this.updateCall(call, "unknown", "통화 결과를 확인하지 못했습니다. 통신사 기록을 확인해 주세요.");
  }

  private recordStatus(call: PhoneCallRecord, sid: string, raw?: string): PhoneCallRecord {
    const states = new Map<string, PhoneCallRecord["status"]>([
      ["queued", "dialing"], ["initiated", "dialing"], ["ringing", "dialing"],
      ["in-progress", "in_progress"], ["completed", "completed"], ["no-answer", "no_answer"],
      ["busy", "busy"], ["canceled", "canceled"], ["failed", "failed"],
    ]);
    const status = states.get(raw || "") ?? "unknown";
    const text = status === "completed" ? (call.inquiry
      ? "좌석 문의 통화가 종료됐습니다. 이용 가능 여부는 매장 답변을 확인해 주세요."
      : "통화가 종료됐습니다. 예약 성립 여부는 확인되지 않았습니다. 매장에 확인해 주세요.")
      : status === "dialing" ? "통신사 접수 · 연결 대기 중" : callStatusLabels[status];
    return this.updateCall(call, status, text, sid);
  }

  private updateCall(call: PhoneCallRecord, status: PhoneCallRecord["status"], text: string, sid?: string) {
    if (this.disposed) return call;
    const latest = this.db.getCall(call.id)!;
    if (latest.endedAt || latest.status === "unknown") return latest;
    if (latest.status === "in_progress" && status === "dialing") status = "in_progress";
    if (sid && latest.providerSid === sid && latest.status === status) return latest;
    const pending = status === "dialing" || status === "in_progress";
    if (status==="completed" && latest.inquiry) {
      const speech=latest.transcript.filter(line=>line.speaker==="callee").map(line=>line.text).join("\n");
      text=inquiryResult(latest.inquiry,speech);
    }
    const next: PhoneCallRecord = {
      ...latest, status, providerSid: sid ?? latest.providerSid,
      transcript: [...latest.transcript, { speaker: "system", text, ts: Date.now() }],
      summary: pending ? undefined : `${call.calleeName} · ${text}`,
      endedAt: pending || status === "unknown" ? undefined : Date.now(),
    };
    this.db.upsertCall(next);
    this.emit({ type: "call_updated", call: next });
    return next;
  }

  private async runSimulatedCall(call: PhoneCallRecord): Promise<PhoneCallRecord> {
    const vault = this.db.getVault();
    const owner = vault.ownerName || "도현";

    const append = (status: PhoneCallRecord["status"], line: PhoneCallLine, summary?: string) => {
      if (this.disposed) return call;
      const latest = this.db.getCall(call.id) || call;
      if (latest.endedAt) return latest;
      const next: PhoneCallRecord = {
        ...latest,
        status,
        transcript: [...latest.transcript, line],
        summary: summary ?? latest.summary,
        endedAt: status === "completed" ? Date.now() : latest.endedAt,
      };
      this.db.upsertCall(next);
      this.emit({ type: "call_updated", call: next });
      return next;
    };

    const delayMs = process.env.FIN_FAST_TEST === "1" ? 15 : 550;
    append("dialing", { speaker: "system", text: `${call.calleeName}(${call.phoneNumber}) 연결 중...`, ts: Date.now() });
    await Bun.sleep(delayMs);
    if (this.disposed) return call;

    const when = call.inquiry && new Date(call.inquiry.slot.slice(0,16).replace(" ","T")+"+09:00")
      .toLocaleString("ko-KR", {month:"long",day:"numeric",hour:"numeric",minute:"2-digit",timeZone:"Asia/Seoul"});
    const script: Array<{ speaker: PhoneCallLine["speaker"]; text: string }> = call.inquiry ? [
      { speaker: "fin", text: `안녕하세요. AI 비서 핀입니다. ${when}에 ${call.inquiry.partySize}명이 ${call.inquiry.seating}${call.inquiry.seating.endsWith("자리") ? "를" : "을"} 이용할 수 있을까요?` },
      { speaker: "callee", text: "네, 말씀하신 조건으로 이용 가능합니다. 예약해 드릴까요?" },
      { speaker: "fin", text: "아니요, 가능 여부만 확인했습니다. 감사합니다." },
    ] : [
      { speaker: "callee", text: `여보세요, ${call.calleeName}입니다. 무엇을 도와드릴까요?` },
      {
        speaker: "fin",
        text: `안녕하세요! ${owner}님의 AI 비서 핀(Fin)입니다. 대신 연락드렸습니다. ${call.goal} 가능할지 확인 부탁드립니다.`,
      },
      { speaker: "callee", text: "네, 문의하신 내용을 확인했습니다." },
      { speaker: "fin", text: "답변 감사합니다. 통화를 마치겠습니다." },
    ];

    for (const line of script) {
      if (this.disposed) return call;
      const latest = this.db.getCall(call.id);
      if (latest?.endedAt) return latest;
      append("in_progress", { speaker: line.speaker, text: line.text, ts: Date.now() });
      await Bun.sleep(delayMs);
    }

    if (this.disposed) return call;
    const summary = call.inquiry
      ? `[모의 문의 완료] ${call.calleeName} · ${call.inquiry.slot} · ${call.inquiry.partySize}명 · ${call.inquiry.seating} 이용 가능 · 예약하지 않음`
      : `[모의 통화 완료] ${call.calleeName}(${call.phoneNumber}) — "${call.goal}" 관련 모의 통화가 종료되었습니다. 실제 접수나 예약은 이루어지지 않았습니다.`;
    return append("completed", { speaker: "system", text: "통화가 종료되었습니다.", ts: Date.now() }, summary);
  }
}

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
