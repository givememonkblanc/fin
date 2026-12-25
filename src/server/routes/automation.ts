import { inquiryGoal, parseInquiry } from "../voice/inquiry";
import { prepareBookingCall, proposeMeeting } from "../a2a/booking";
import type { A2APeer, BookingPlan, PublicPeer } from "../../shared/types";
import { callError, watcherError, webUrl } from "../../shared/validation";
import type { ApiRouteContext } from "./api";
import { jsonResponse, readJsonBody } from "./http";

function validGroup(group: unknown): group is string {
  return typeof group === "string" && group.length <= 40 && !/[\x00-\x1f\x7f]/.test(group);
}

export function publicPeer({ sharedSecret, ...peer }: A2APeer): PublicPeer {
  return { ...peer, hasSharedSecret: !!sharedSecret };
}

export async function handleAutomation(
  req: Request,
  pathname: string,
  { db, watchers, emit, calls, a2a }: ApiRouteContext,
): Promise<Response> {
  // Watchers
  if (pathname === "/api/watchers" && req.method === "POST") {
    const body = await readJsonBody<{
      name?: string;
      url?: string;
      kind?: "keyword_present" | "keyword_absent" | "text_change" | "price_below";
      renderMode?: "http" | "cdp";
      targetValue?: string;
      intervalSec?: number;
    }>(req);
    const error = watcherError(body.url || "", body.kind || "text_change", body.targetValue || "", body.intervalSec);
    if (error || !body.url) return jsonResponse({ error }, 400);
    const watcher = watchers.createWatcher({
      name: body.name || "새 감시",
      url: body.url,
      kind: body.kind || "text_change",
      renderMode: body.renderMode || "http",
      targetValue: body.targetValue || "",
      intervalSec: body.intervalSec,
    });
    return jsonResponse({ watcher });
  }
  const watchCheckMatch = pathname.match(/^\/api\/watchers\/([^/]+)\/check$/);
  if (watchCheckMatch && req.method === "POST") {
    return jsonResponse(await watchers.checkNow(decodeURIComponent(watchCheckMatch[1])));
  }
  const watchDelMatch = pathname.match(/^\/api\/watchers\/([^/]+)$/);
  if (watchDelMatch && req.method === "DELETE") {
    const id=decodeURIComponent(watchDelMatch[1]);
    db.deleteWatcher(id);
    await watchers.notifyBooking(id);
    emit({ type: "state_changed" });
    return jsonResponse({ ok: true });
  }

  const receipt = pathname.match(/^\/api\/calls\/([^/]+)\/receipt$/);
  if (receipt && req.method === "PUT") {
    const call = calls.recordReceipt(receipt[1], await readJsonBody(req));
    if (!call) return jsonResponse({ error: "통화와 매장 확인 정보가 일치하지 않습니다." }, 409);
    return jsonResponse({ call });
  }

  const hangup = pathname.match(/^\/api\/calls\/([^/]+)\/hangup$/);
  if (hangup && req.method === "POST") {
    const call = await calls.hangup(hangup[1]).catch(() => null);
    return call ? jsonResponse({ call }) : jsonResponse({ error: "종료를 확인할 수 없습니다. 통화 상태를 다시 확인해 주세요." }, 409);
  }

  // AI Phone Calls
  if (pathname === "/api/calls" && req.method === "POST") {
    const body = await readJsonBody<{
      calleeName?: string;
      phoneNumber?: string;
      goal?: string;
      slot?: string;
      partySize?: number;
      seating?: string;
      threadId?: string;
    }>(req);
    const inquiry = parseInquiry(body);
    if (inquiry === null) return jsonResponse({ error: "문의할 시각, 인원, 좌석 조건을 확인해 주세요." }, 400);
    const goal = inquiry ? inquiryGoal(inquiry) : body.goal || "";
    if (inquiry && body.goal !== undefined && body.goal !== goal) {
      return jsonResponse({ error: "좌석 문의와 다른 통화 목적을 함께 지정할 수 없습니다." }, 400);
    }
    const error = callError(body.calleeName || "", body.phoneNumber || "", goal);
    if (error || !body.calleeName || !body.phoneNumber) return jsonResponse({ error }, 400);
    return jsonResponse(
      calls.requestCall({
        calleeName: body.calleeName,
        phoneNumber: body.phoneNumber,
        goal,
        inquiry,
        threadId: body.threadId,
      }),
    );
  }

  const sync = pathname.match(/^\/api\/a2a\/sessions\/([^/]+)\/sync$/);
  if (sync && req.method === "POST") {
    const session = await a2a.syncSession(decodeURIComponent(sync[1]));
    return session ? jsonResponse({ session }) : jsonResponse({ error: "Unknown session" }, 404);
  }

  // A2A Peers & Sessions
  if (pathname === "/api/a2a/peers" && req.method === "POST") {
    const body = await readJsonBody<{
      name?: string;
      group?: string;
      endpointUrl?: string;
      sharedSecret?: string;
    }>(req);
    if (body.group !== undefined && !validGroup(body.group)) return jsonResponse({error:"소속은 한 줄로 40자까지 입력해 주세요."}, 400);
    if (!body.name?.trim() || !body.endpointUrl || !webUrl(body.endpointUrl)) {
      return jsonResponse({ error: "name and endpointUrl are required" }, 400);
    }
    return jsonResponse({
      peer: publicPeer(a2a.addPeer({
        name: body.name,
        group: body.group,
        endpointUrl: body.endpointUrl,
        sharedSecret: body.sharedSecret,
      })),
    });
  }
  const peerDelMatch = pathname.match(/^\/api\/a2a\/peers\/([^/]+)$/);
  if (peerDelMatch && req.method === "PUT") {
    const peer = db.listPeers().find((p) => p.id === decodeURIComponent(peerDelMatch[1]));
    if (!peer) return jsonResponse({ error: "등록된 친구가 없습니다." }, 404);
    const body = await readJsonBody<{ sharedSecret?: string; group?: string }>(req);
    if (body.group !== undefined && !validGroup(body.group)) return jsonResponse({error:"소속은 한 줄로 40자까지 입력해 주세요."}, 400);
    if ((body.sharedSecret !== undefined || body.group === undefined) &&
        (typeof body.sharedSecret !== "string" || !body.sharedSecret.trim())) {
      return jsonResponse({ error: "새 공유 키를 입력해 주세요." }, 400);
    }
    const updated = { ...peer, sharedSecret: body.sharedSecret?.trim() ?? peer.sharedSecret,
      group: body.group === undefined ? peer.group : body.group.trim() || undefined };
    db.upsertPeer(updated);
    emit({ type: "state_changed" });
    return jsonResponse({ peer: publicPeer(updated) });
  }
  if (peerDelMatch && req.method === "DELETE") {
    db.deletePeer(decodeURIComponent(peerDelMatch[1]));
    emit({ type: "state_changed" });
    return jsonResponse({ ok: true });
  }
  const prepare = pathname.match(/^\/api\/a2a\/sessions\/([^/]+)\/call$/);
  if (prepare && req.method === "POST") {
    const body = await readJsonBody<{ phoneNumber?: string }>(req);
    const result = prepareBookingCall({ db, calls }, prepare[1], body.phoneNumber);
    return "error" in result ? jsonResponse({error:result.error}, result.status) : jsonResponse(result);
  }

  if (pathname === "/api/a2a/sessions" && req.method === "POST") {
    const body = await readJsonBody<{ peerId?: string; topic?: string; slot?: string; threadId?: string; booking?: BookingPlan }>(req);
    const result = await proposeMeeting({ a2a, watchers }, body);
    return "error" in result ? jsonResponse({error:result.error}, result.status) : jsonResponse(result);
  }

  return jsonResponse({ error: "Not found" }, 404);
}
