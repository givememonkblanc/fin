import crypto from "node:crypto";

import type {
  A2ANegotiationTurn,
  A2APeer,
  A2ASession,
  BookingPlan,
  ApprovalRequest,
  FinEvent,
  ProactiveSuggestion,
} from "../../shared/types";
import type { FinDatabase } from "../db";
import { computeFreeSlotsFromEvents, fetchCalendarEvents } from "../proactive/calendar";

export class SlotUnavailableError extends Error {}

export interface IncomingA2APayload {
  fixedSlot?: boolean;
  sessionId?: string;
  fromName: string;
  topic: string;
  proposedSlots: string[];
  preferredCuisines: string[];
  location?: string;
  venue?: string;
}

export interface IncomingA2AResponse {
  sessionId: string;
  status: "agreed" | "counter";
  responderName: string;
  matchedSlot: string;
  matchedVenue: string;
  replyMessage: string;
}

/**
 * Friend-to-Friend Agent-to-Agent (A2A) scheduling protocol.
 * Two Fin instances negotiate overlapping free slots & venues over HTTP JSON,
 * then each raises an explicit Approval Card for its human owner.
 */
export class A2AEngine {
  constructor(
    private readonly db: FinDatabase,
    private readonly emit: (ev: FinEvent) => void,
    private readonly onBookingConfirmed?: (sessionId: string) => void,
  ) {}

  addPeer(params: { name: string; group?: string; endpointUrl: string; sharedSecret?: string }): A2APeer {
    const peer: A2APeer = {
      id: `peer_${crypto.randomBytes(6).toString("hex")}`,
      name: params.name.trim(),
      group: params.group?.trim() || undefined,
      endpointUrl: params.endpointUrl.trim().replace(/\/+$/, ""),
      sharedSecret: params.sharedSecret?.trim() || undefined,
      createdAt: Date.now(),
    };
    this.db.upsertPeer(peer);
    this.emit({ type: "state_changed" });
    return peer;
  }

  /** Handles an incoming scheduling proposal from a friend's Fin over HTTP. */
  handleIncomingNegotiation(payload: IncomingA2APayload, authenticatedPeerId?: string): IncomingA2AResponse | null {
    const vault = this.db.getVault();
    const mySlots = vault.freeSlots.length > 0 ? vault.freeSlots : ["내일 19:00-21:00"];
    const myCuisines = vault.preferredCuisines.length > 0 ? vault.preferredCuisines : ["일식", "한식"];

    const overlapSlot = payload.proposedSlots.find((s) =>
      mySlots.some((m) => normalizeText(m) === normalizeText(s)),
    );
    if ((payload.fixedSlot || payload.venue) && !overlapSlot) return null;
    if (payload.fixedSlot && payload.proposedSlots.length !== 1) return null;
    const overlapCuisine = payload.preferredCuisines.find((c) =>
      myCuisines.some((m) => normalizeText(m) === normalizeText(c)),
    );

    const matchedSlot = overlapSlot || mySlots[0];
    const cuisine = overlapCuisine || myCuisines[0];
    const area = payload.location || vault.location || "강남역";
    const matchedVenue = payload.venue || `${area} 추천 ${cuisine} 식당`;
    const agreed = Boolean(overlapSlot);

    const replyMessage = agreed
      ? `${vault.ownerName}님의 핀입니다! "${matchedSlot}" 시간대가 딱 겹쳐서 좋아요. 장소는 "${matchedVenue}" 어떨까요?`
      : `${vault.ownerName}님의 핀입니다! 제안하신 시간은 어려워 "${matchedSlot}" + "${matchedVenue}"로 역제안드립니다.`;

    const now = Date.now();
    const sessionId = `a2a_${crypto.randomBytes(6).toString("hex")}`;
    const approvalId = `appr_${crypto.randomBytes(6).toString("hex")}`;

    const turns: A2ANegotiationTurn[] = [
      {
        from: `${payload.fromName}의 Fin`,
        kind: "proposal",
        message: `"${payload.topic}" 약속 제안 — 가능 시간: ${payload.proposedSlots.join(", ")}`,
        slot: payload.proposedSlots[0],
        ts: now,
      },
      {
        from: `${vault.ownerName}의 Fin`,
        kind: agreed ? "accept" : "counter",
        message: replyMessage,
        slot: matchedSlot,
        venue: matchedVenue,
        ts: now + 1,
      },
    ];

    const session: A2ASession = {
      id: sessionId,
      peerId: authenticatedPeerId ?? `remote_${payload.fromName}`,
      peerName: payload.fromName,
      topic: payload.topic,
      status: "awaiting_approval",
      proposedSlot: matchedSlot,
      proposedVenue: matchedVenue,
      turns,
      approvalId,
      createdAt: now,
    };
    this.db.upsertA2ASession(session);

    const approval: ApprovalRequest = {
      id: approvalId,
      threadId: "default",
      category: "a2a_plan",
      title: `약속 조율 승인: ${payload.fromName}님과 ${payload.topic}`,
      summary: `${matchedSlot} · ${matchedVenue} (친구의 Fin과 자동 조율됨)`,
      details: {
        sessionId,
        venueRequested: !!payload.venue,
        peerSessionId: payload.sessionId,
        peerName: payload.fromName,
        slot: matchedSlot,
        venue: matchedVenue,
        topic: payload.topic,
      },
      status: "pending",
      createdAt: now,
    };
    this.db.upsertApproval(approval);

    this.emit({ type: "a2a_updated", session });
    this.emit({ type: "approval_created", approval });

    return {
      sessionId,
      status: agreed ? "agreed" : "counter",
      responderName: vault.ownerName,
      matchedSlot,
      matchedVenue,
      replyMessage,
    };
  }

  /** Initiates an outgoing A2A scheduling negotiation with a registered friend's Fin. */
  async negotiateWithPeer(params: {
    peerId: string;
    topic: string;
    threadId?: string;
    booking?: BookingPlan;
    current?: () => boolean;
    slot?: string;
  }): Promise<{ session: A2ASession; approval?: ApprovalRequest }> {
    const peer = this.db.listPeers().find((p) => p.id === params.peerId);
    if (!peer) throw new Error(`A2A peer not found: ${params.peerId}`);

    const vault = this.db.getVault();
    const now = Date.now();
    const sessionId = `a2a_${crypto.randomBytes(6).toString("hex")}`;
    let mySlots = vault.freeSlots.length > 0 ? vault.freeSlots : ["내일 19:00-21:00"];
    if (vault.calendarIcsUrl?.trim()) {
      const calEvents = await fetchCalendarEvents(vault.calendarIcsUrl, now, 4);
      const computed = computeFreeSlotsFromEvents(calEvents, now);
      if (computed.length > 0) mySlots = [...new Set([...computed, ...mySlots])];
    }
    const myCuisines = vault.preferredCuisines.length > 0 ? vault.preferredCuisines : ["일식", "한식"];

    if (params.slot !== undefined) {
      const slot = params.slot;
      if (typeof slot !== "string" || !slot.trim() || !mySlots.includes(slot)) {
        throw new SlotUnavailableError("지정한 시간이 내 가능 시간에 없습니다.");
      }
      mySlots = [slot];
    }
    if (params.current && !params.current()) throw new SlotUnavailableError("새 요청이 있어 제안을 중단했습니다.");
    const initialTurn: A2ANegotiationTurn = {
      from: `${vault.ownerName}의 Fin`,
      kind: "proposal",
      message: `${peer.name}님의 Fin에게 "${params.topic}" 약속을 제안합니다. 가능 시간: ${mySlots.join(", ")}`,
      slot: mySlots[0],
      ts: now,
    };

    const session: A2ASession = {
      id: sessionId,
      peerId: peer.id,
      peerName: peer.name,
      topic: params.topic,
      status: "negotiating",
      turns: [initialTurn],
      createdAt: now,
    };
    this.db.upsertA2ASession(session);
    this.emit({ type: "a2a_updated", session });

    try {
      const headers = peerHeaders(peer);
      const res = await fetch(`${peer.endpointUrl}/api/a2a/negotiate`, {
        method: "POST",
        redirect: "error",
        headers,
        body: JSON.stringify({
          sessionId,
          fromName: vault.ownerName,
          topic: params.topic,
          proposedSlots: mySlots,
          fixedSlot: params.slot !== undefined,
          venue: params.booking?.venue,
          preferredCuisines: params.slot === undefined ? myCuisines : [],
          location: params.slot === undefined ? vault.location : undefined,
        } satisfies IncomingA2APayload),
        signal: AbortSignal.timeout(10_000),
      });
      if ((params.slot !== undefined || params.booking) && res.status === 409) {
        throw new SlotUnavailableError("상대방이 지정한 시간에 약속을 잡을 수 없습니다.");
      }
      if (!res.ok) {
        throw new Error(`Peer returned HTTP ${res.status}`);
      }
      const reply = (await res.json()) as IncomingA2AResponse;

      if ((params.slot !== undefined || params.booking) && (reply.status !== "agreed" || !mySlots.includes(reply.matchedSlot))) {
        throw new SlotUnavailableError("상대방이 지정한 시간에 동의하지 않았습니다.");
      }
      if (params.booking && (reply.matchedVenue !== params.booking.venue || !reply.matchedSlot?.trim() || !reply.sessionId)) {
        throw new Error("약속 장소나 시간 정보를 확인할 수 없습니다.");
      }
      const replyTurn: A2ANegotiationTurn = {
        from: `${reply.responderName || peer.name}의 Fin`,
        kind: reply.status === "agreed" ? "accept" : "counter",
        message: reply.replyMessage,
        slot: reply.matchedSlot,
        venue: reply.matchedVenue,
        ts: Date.now(),
      };

      const approvalId = `appr_${crypto.randomBytes(6).toString("hex")}`;
      const updated: A2ASession = {
        ...session,
        status: "awaiting_approval",
        proposedSlot: reply.matchedSlot,
        proposedVenue: reply.matchedVenue,
        turns: [...session.turns, replyTurn],
        approvalId,
      };
      this.db.upsertA2ASession(updated);

      const approval: ApprovalRequest = {
        id: approvalId,
        threadId: params.threadId || "default",
        category: "a2a_plan",
        title: `친구 약속 최종 승인: ${peer.name}님과 ${params.topic}`,
        summary: params.booking
          ? `${reply.matchedSlot} · ${reply.matchedVenue} · ${params.booking.partySize}명 · 예약 전화는 별도로 승인합니다.`
          : `${reply.matchedSlot} · ${reply.matchedVenue} — 확정할까요?`,
        details: {
          sessionId: updated.id,
          booking: params.booking,
          peerSessionId: reply.sessionId,
          peerName: peer.name,
          slot: reply.matchedSlot,
          venue: reply.matchedVenue,
          topic: params.topic,
        },
        status: "pending",
        createdAt: Date.now(),
      };
      this.db.upsertApproval(approval);

      this.emit({ type: "a2a_updated", session: updated });
      this.emit({ type: "approval_created", approval });
      return { session: updated, approval };
    } catch (err) {
      const failed: A2ASession = {
        ...session,
        status: "failed",
        turns: [
          ...session.turns,
          {
            from: "System",
            kind: "reject",
            message: `상대방 Fin(${peer.endpointUrl}) 연결 실패: ${err instanceof Error ? err.message : String(err)}`,
            ts: Date.now(),
          },
        ],
      };
      this.db.upsertA2ASession(failed);
      this.emit({ type: "a2a_updated", session: failed });
      if (err instanceof SlotUnavailableError) throw err;
      return { session: failed };
    }
  }

  // Only a linked, authenticated peer can supply the other owner's decision.
  receiveDecision(id: string, from: string, peerSessionId: string, decision: string, authenticatedPeerId?: string) {
    const s = this.db.getA2ASession(id);
    const a = s?.approvalId && this.db.getApproval(s.approvalId);
    if (!s || !a || s.peerName !== from || !peerSessionId || a.details.peerSessionId !== peerSessionId) return null;
    if (!s.peerId.startsWith("remote_") && s.peerId !== authenticatedPeerId) return null;
    if (s.peerId.startsWith("remote_") && this.db.listPeers().filter(p => p.name === from).length > 1) return null;
    this.applyDecision(s, a, decision);
    return { decision: a.status };
  }

  async syncSession(id: string): Promise<A2ASession | null> {
    const s = this.db.getA2ASession(id);
    const a = s?.approvalId && this.db.getApproval(s.approvalId);
    if (!s || !a) return null;
    this.applyDecision(s, a);
    const candidates = this.db.listPeers().filter(p =>
      s.peerId.startsWith("remote_") ? p.name === s.peerName : p.id === s.peerId,
    );
    const peer = candidates.length === 1 ? candidates[0] : undefined;
    if (!a.details.peerSessionId) throw new Error("양쪽 Fin을 업데이트한 후 약속을 다시 조율해 주세요.");
    if (!peer) throw new Error("친구의 Fin 주소와 공유 키를 등록해 주세요.");
    const res = await fetch(`${peer.endpointUrl}/api/a2a/decision`, {
      method: "POST", redirect: "error", headers: peerHeaders(peer),
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        sessionId: a.details.peerSessionId, peerSessionId: id,
        fromName: this.db.getVault().ownerName, decision: a.status,
      }),
    });
    if (!res.ok) throw new Error(`약속 동기화 실패 (HTTP ${res.status})`);
    const reply = await res.json() as { decision: string };
    // The peer may have also sent a decision during the HTTP request.
    return this.applyDecision(this.db.getA2ASession(id)!, this.db.getApproval(a.id)!, reply.decision);
  }

  private applyDecision(s: A2ASession, a: ApprovalRequest, decision?: string): A2ASession {
    if (s.status !== "awaiting_approval") return s;
    if ((decision === "approved" || decision === "rejected") && !a.details.peerDecision) {
      a = { ...a, details: { ...a.details, peerDecision: decision } };
      if (decision === "rejected" && a.status === "pending") {
        a = { ...a, status: "rejected", resolvedAt: Date.now(), resolutionNote: "상대방이 거절했습니다." };
      }
      this.db.upsertApproval(a);
      if (a.status === "pending") {
        this.emit({ type: "state_changed" });
      } else {
        this.emit({ type: "approval_resolved", approval: a });
        const thread = this.db.getThread(a.threadId);
        if (thread?.status === "waiting_approval" &&
            !this.db.listApprovals().some((item) => item.threadId === a.threadId && item.status === "pending")) {
          this.db.upsertThread({ ...thread, status: "idle", updatedAt: Date.now() });
          this.emit({ type: "state_changed" });
        }
      }
    }
    const declined = a.status === "rejected" || a.details.peerDecision === "rejected";
    if (!declined && !(a.status === "approved" && a.details.peerDecision === "approved")) return s;
    const updated: A2ASession = {
      ...s,
      status: declined ? "declined" : "confirmed",
      turns: [...s.turns, {
        from: "Fin", kind: declined ? "reject" : "accept",
        message: declined ? "약속 제안이 거절되었습니다." : `두 분 모두 승인했습니다. ${s.proposedSlot} · ${s.proposedVenue}`,
        ts: Date.now(),
      }],
    };
    this.db.upsertA2ASession(updated);
    this.emit({ type: "a2a_updated", session: updated });
    // Only the initiating Fin holds the booking plan. Never dial on meeting consent.
    if (!declined && a.details.booking) this.onBookingConfirmed?.(updated.id);
    // An older bootstrap may still be in flight when the other Fin confirms or declines.
    this.emit({ type: "state_changed" });

    if (!declined && !a.details.booking && !a.details.venueRequested && updated.proposedVenue && updated.proposedSlot) {
      const chainSug: ProactiveSuggestion = {
        id: `sug_a2a_${crypto.randomBytes(5).toString("hex")}`,
        source: "a2a",
        title: `약속 확정! ${updated.proposedVenue} 예약 전화 걸까요?`,
        body: `${updated.peerName}님과 ${updated.proposedSlot} · 핀이 바로 예약 전화를 준비할 수 있어요.`,
        prompt: `${updated.proposedVenue}에 ${updated.proposedSlot} 2명 예약 전화해줘`,
        status: "active",
        createdAt: Date.now(),
      };
      this.db.upsertSuggestion(chainSug);
      this.emit({ type: "suggestion_created", suggestion: chainSug });
    }
    return updated;
  }
}

function normalizeText(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

function peerHeaders(peer: A2APeer): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (peer.sharedSecret) {
    if (/^[\x20-\x7e]+$/.test(peer.sharedSecret)) headers["x-fin-a2a-secret"] = peer.sharedSecret;
    else headers["x-fin-a2a-secret-base64"] = Buffer.from(peer.sharedSecret).toString("base64");
  }
  return headers;
}
