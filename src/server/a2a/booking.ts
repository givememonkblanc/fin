import type { BookingPlan } from "../../shared/types";
import { callError } from "../../shared/validation";
import type { FinDatabase } from "../db";
import type { PhoneCallAgent } from "../voice/call-agent";
import type { WatcherEngine } from "../watchers/engine";
import type { A2AEngine } from "./protocol";

// HTTP and MCP share the same booking checks and one-call-per-meeting rule.
export function prepareBookingCall(
  { db, calls }: { db: FinDatabase; calls: PhoneCallAgent }, id: string, phoneNumber?: string,
) {
  const session = db.getA2ASession(id);
  const approval = session?.approvalId ? db.getApproval(session.approvalId) : null;
  const booking = approval?.details.booking as BookingPlan | undefined;
  if (!session || !approval) return { error: "약속 기록을 확인할 수 없습니다.", status: 409 };
  if (session.status === "declined" || approval.status === "rejected" || approval.details.peerDecision === "rejected") {
    return { error: "거절된 약속입니다. 예약 전화를 요청하지 않았습니다.", status: 409 };
  }
  if (session.status !== "confirmed" || approval.status !== "approved" || approval.details.peerDecision !== "approved") {
    return { error: "두 분의 약속 승인이 필요합니다.", status: 409 };
  }
  if (!booking) {
    return { error: "약속은 확정됐지만 예약 정보가 연결되지 않았습니다. 감시 화면에서 매장과 인원을 확인해 주세요.", status: 409 };
  }
  if (!session.proposedSlot || session.proposedVenue !== booking.venue || session.proposedSlot !== approval.details.slot) {
    return { error: "약속과 승인 기록의 장소 또는 시간이 일치하지 않습니다.", status: 409 };
  }
  const previous = db.getBookingCall(session.id);
  const boundPhone = booking.phoneNumber || previous?.phoneNumber;
  if (boundPhone && phoneNumber?.trim() && boundPhone !== phoneNumber.trim()) {
    return { error: "승인한 매장 전화번호와 일치하지 않습니다.", status: 409 };
  }
  if (previous) return { call: previous };
  const phone = booking.phoneNumber || phoneNumber || "";
  const goal = `${session.proposedSlot} ${booking.partySize}명 예약을 요청하고 매장 확인번호를 받아 주세요.`;
  const invalid = callError(booking.venue, phone, goal);
  if (invalid) return { error: invalid, status: 400 };
  return calls.requestCall({
    threadId: approval.threadId, calleeName: booking.venue, phoneNumber: phone, goal,
    booking: { sessionId: session.id, watcherId: booking.watcherId, slot: session.proposedSlot, partySize: booking.partySize },
  });
}

export async function proposeMeeting(
  { a2a, watchers, current, onStock }: { a2a: A2AEngine; watchers: WatcherEngine; current?: () => boolean; onStock?: (ok:boolean) => void },
  body: { peerId?: string; topic?: string; slot?: string; threadId?: string; booking?: BookingPlan },
) {
  if (typeof body.peerId !== "string" || !body.peerId.trim() || typeof body.topic !== "string" || !body.topic.trim()) {
    return { error: "peerId and topic are required", status: 400 };
  }
  let booking: BookingPlan | undefined;
  if (body.booking !== undefined) {
    const plan = body.booking;
    if (!plan || typeof plan.watcherId !== "string" || typeof plan.venue !== "string" ||
        !plan.venue.trim() || plan.venue.length > 100 || typeof plan.phoneNumber !== "string" ||
        !Number.isSafeInteger(plan.partySize) || plan.partySize < 1 ||
        (plan.phoneNumber.trim() && callError(plan.venue, plan.phoneNumber, body.topic))) {
      return { error: "매장명, 전화번호와 인원을 확인해 주세요.", status: 400 };
    }
    if (!plan.watcherId) return { error: "감시 등록 결과의 watcherId가 필요합니다.", status: 400 };
    const available = await watchers.bookingAvailable(plan.watcherId, plan.partySize, plan.venue);
    onStock?.(available);
    if (!available) {
      return { error: "매진이거나 감시 조건을 다시 확인할 수 없어 약속 조율을 중단했습니다.", status: 409 };
    }
    booking = { watcherId: plan.watcherId, venue: plan.venue.trim(), phoneNumber: plan.phoneNumber.trim(), partySize: plan.partySize };
  }
  return a2a.negotiateWithPeer({
    peerId: body.peerId,
    slot: body.slot,
    topic: booking ? `${booking.venue} ${booking.partySize}명 예약` : body.topic,
    booking,
    threadId: body.threadId,
    current,
  });
}
