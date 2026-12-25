import { watcherError, webUrl } from "../../shared/validation";
import { diningQuery } from "../../shared/places";
import { searchPlaces } from "./place-search";
import { inputs } from "./inputs";
import { parseInquiry, inquiryGoal } from "../voice/inquiry";
import { prepareBookingCall, proposeMeeting } from "../a2a/booking";
import type { FinEvent } from "../../shared/types";
import type { A2AEngine } from "../a2a/protocol";
import type { BrowserSession, PageSnapshot } from "../browser/session";
import type { FinDatabase } from "../db";
import type { MantaHubClient } from "../devices/manta-hub";
import type { MarkdownMemoryStore } from "../memory/store";
import type { PhoneCallAgent } from "../voice/call-agent";
import type { WatcherEngine } from "../watchers/engine";
import type { ToolRegistry } from "./registry";

function pageResult(snap: PageSnapshot) {
  const elements = snap.elements.slice(0, 20)
    .map(e => `[#${e.index} ${e.tag} "${e.text}" @(${e.x},${e.y})]`).join(", ");
  return {
    ok: true,
    page: {url:snap.url, loading:snap.loading, text:snap.textExcerpt.slice(0,700)},
    output: snap.loading ? "페이지가 아직 로딩 중입니다. 같은 동작을 반복하지 말고 화면을 다시 확인하세요." : `Title: ${snap.title}\nURL: ${snap.url}\nText: ${snap.textExcerpt.slice(0, 700)}\nElements: ${elements}`,
    screenshotDataUrl: snap.screenshotDataUrl,
    humanGateDetected: snap.humanGateDetected,
  };
}

export interface BuiltinToolDeps {
  emit: (event: FinEvent) => void;
  db: FinDatabase;
  memory: MarkdownMemoryStore;
  browser: BrowserSession;
  hub: MantaHubClient;
  watchers: WatcherEngine;
  calls: PhoneCallAgent;
  a2a: A2AEngine;
}

/** Registers Fin's core built-in tools with declarative Sentinel risk metadata. */
export function registerBuiltinTools(registry: ToolRegistry, deps: BuiltinToolDeps): void {
  registry.register({
    name: "place_search",
    description: "사용자가 찾는 지역과 음식 종류로 네이버에서 식당을 검색합니다. 광고를 제외하고 요청한 편의시설과 방문자 리뷰 수로 비교합니다. 좌석 여부는 별도 문의가 필요합니다.",
    risk: "taint_source",
    inputSchema: inputs.place_search,
    execute: async (_args, {turn}) => {
      const query=turn && diningQuery(turn.request);
      if (!query || !turn.current()) return {ok:false,output:"검색할 지역과 음식 종류를 알려주세요."};
      try {
        const requirePhone=turn.wantsPlaceCall();
        const criteria=[];
        if(/주차/.test(turn.request) && !/주차.{0,6}(?:무관|상관없|필요\s*없)/.test(turn.request)) criteria.push("주차");
        if(/단체/.test(turn.request) && !/단체.{0,6}(?:무관|상관없|필요\s*없)/.test(turn.request)) criteria.push("단체 이용 가능");
        const places=await searchPlaces(query,{requirePhone,criteria});
        if (!places.total) return {ok:false,places,output:"검색 조건에 맞는 식당을 확인하지 못했어요. 지역이나 조건을 바꿔 보세요."};
        if (!turn.current()) return {ok:false,output:"더 최근 요청이 있어 검색을 중단했습니다."};
        turn.placeCandidates=places.choices;
        const output=places.choices.map((p,i)=>`${i+1}. ${p.name} · 방문자 리뷰 ${p.reviews.toLocaleString("ko-KR")}건${p.phone?" · "+p.phone:""} · ${p.address}`).join("\n");
        return {ok:true,places,output};
      } catch {
        return {ok:false,output:"네이버 검색에 연결하지 못했어요."};
      }
    },
  });

  registry.register({
    name: "lookup",
    description: "현재 요청에서 친구와 약속 시간 후보를 함께 조회합니다. scheduleArgs가 있으면 a2a_schedule에 그대로 사용하세요. 상대의 승인이나 약속 확정은 별도입니다.",
    risk: "safe",
    inputSchema: inputs.lookup,
    execute: async (_args, {turn}) => {
      if (!turn?.current()) return {ok:false, output:"현재 대화에서 친구 이름을 알려주세요."};
      const matches = turn.resolvePeers(deps.db.listPeers());
      if (matches.length !== 1) return turn.refuse("친구 이름과 소속을 함께 알려주세요.", "peerId");
      const [{id:peerId, name, group}] = matches;
      // Disclose at most one requested candidate. A2A must still verify the peer's availability.
      const slots = deps.db.getVault().freeSlots;
      const slot = turn.requestedTime(peerId, slots);
      const candidate = slot && slots.includes(slot) ? {peerId, slot, peerConfirmed:false} : undefined;
      return {ok:true, output:JSON.stringify({directory:[{peerId,name,group}],candidate})};
    },
  });

  registry.register({
    name: "clarify",
    description: "누락된 필드 하나만 질문하고 사용자 답변을 기다립니다. 인원, 매장명, 친구 이름과 소속, 날짜, 날짜와 시각, 시간 선택 기준, 웹 주소, 감시 간격과 문구 중 하나를 지정하세요. 답변을 만들지 마세요.",
    risk: "safe",
    inputSchema: inputs.clarify,
    execute: async (args, {turn}) => turn
      ? turn.ask(String(args.field)) : {ok:false,output:"필요한 내용을 사용자에게 직접 질문해 주세요."},
  });

  registry.register({
    name: "memory_search",
    description: "Search user's transparent Markdown memory (SOUL.md, MEMORY.md, daily logs).",
    risk: "safe",
    inputSchema: inputs.memory_search,
    execute: async (args) => {
      const q = String(args.query || "").trim();
      const hits = deps.memory.search(q);
      return {
        ok: true,
        output:
          hits.length > 0
            ? hits.map((h) => `${h.file}:${h.line}: ${h.snippet}`).join("\n")
            : `No memory matches for "${q}".`,
      };
    },
  });

  registry.register({
    name: "memory_save",
    description: "Append a durable user preference or fact to MEMORY.md transparently.",
    risk: "write",
    approvalCategory: "external_send",
    inputSchema: inputs.memory_save,
    execute: async (args) => {
      const fact = String(args.fact || "").trim();
      if (!fact) return { ok: false, output: "fact is required" };
      deps.memory.appendLongTermMemory(fact);
      deps.memory.appendDailyLog(`장기 기억 저장: ${fact}`);
      return { ok: true, output: `MEMORY.md에 기록했습니다: "${fact}"` };
    },
  });

  registry.register({
    name: "browser_open",
    description: "Open a URL in Fin's native Chromium CDP browser and return title, text, elements, and live screenshot.",
    risk: "taint_source",
    inputSchema: inputs.browser_open,
    checkInput: args => webUrl(String(args.url)) ? undefined : {field:"url",expected:"HTTP(S) URL without credentials"},
    execute: async (args) => {
      const url = String(args.url);
      const snap = await deps.browser.navigate(url);
      return pageResult(snap);
    },
  });

  registry.register({
    name: "browser_click",
    description: "Click (x, y) and return the resulting page text and elements. Use this result directly if it answers the question.",
    risk: "taint_source",
    inputSchema: inputs.browser_click,
    execute: async (args) => {
      const snap = await deps.browser.click(Number(args.x || 0), Number(args.y || 0));
      return pageResult(snap);
    },
  });

  registry.register({
    name: "browser_type",
    description: "Type text (supports Korean/Unicode) into the focused browser input.",
    risk: "write",
    approvalCategory: "booking",
    inputSchema: inputs.browser_type,
    execute: async (args) => {
      const snap = await deps.browser.typeText(String(args.text || ""), Boolean(args.submit));
      return {
        ok: true, output: "입력을 전달했습니다. 제출 결과는 별도로 확인하세요.",
        humanGateDetected:snap.humanGateDetected, screenshotDataUrl:snap.screenshotDataUrl,
      };
    },
  });

  registry.register({
    name: "browser_snapshot",
    description: "Inspect current live CDP browser page title, URL, visible text, and interactive element coordinates.",
    risk: "taint_source",
    inputSchema: inputs.browser_snapshot,
    execute: async () => {
      const snap = await deps.browser.snapshotPage();
      return pageResult(snap);
    },
  });

  registry.register({
    name: "browser_scroll",
    description: "Scroll the browser viewport vertically and read the page.",
    risk: "taint_source",
    inputSchema: inputs.browser_scroll,
    execute: async (args) => {
      const snap = await deps.browser.scroll(Number(args.deltaY));
      return pageResult(snap);
    },
  });

  registry.register({
    name: "watcher_add",
    description: "감시 등록. 사용자가 지정한 URL, 키워드, 주기(초)를 그대로 사용하세요. 조건이 충족된 뒤 약속과 예약을 진행할 때만 forBooking=true를 지정하고, 감지 전에는 제안하지 마세요.",
    risk: "safe",
    inputSchema: inputs.watcher_add,
    checkInput: args => {
      if (!webUrl(String(args.url))) return {field:"url",expected:"HTTP(S) URL without credentials"};
      const error = watcherError(String(args.url),String(args.kind),String(args.targetValue ?? ""),args.intervalSec as number | undefined);
      if (error) return {field:"targetValue",expected:error};
    },
    execute: async (args, ctx) => {
      const mismatch = ctx.turn?.checkWatch(String(args.url),args);
      if (mismatch) return mismatch;
      if (args.forBooking === true && !ctx.turn?.bookingWatch) {
        return { ok: false, output: "현재 요청에서 감시 후 예약 의사를 확인할 수 없습니다. 예약용 감시를 등록하지 않았습니다." };
      }
      const w = deps.watchers.createWatcher({
        name: String(args.name || "웹 감시"),
        url: String(args.url || ""),
        kind:
          (args.kind as "keyword_present" | "keyword_absent" | "text_change" | "price_below") ||
          "text_change",
        targetValue: String(args.targetValue || ""),
        intervalSec: args.intervalSec === undefined ? ctx.turn?.explicitWatch()?.intervalSec : Number(args.intervalSec),
      });
      if (ctx.turn) ctx.turn.watch = {id:w.id, booking:args.forBooking === true};
      const checked = await deps.watchers.checkNow(w.id);
      if (args.forBooking === true && checked.watcher.lastStatus === "ok" && checked.watcher.lastCheckedAt &&
          (w.kind === "keyword_absent" || w.kind === "keyword_present")) {
        ctx.onBookingCall?.({ watchId: w.id, checkedAt: checked.watcher.lastCheckedAt });
      }
      const next = args.forBooking !== true ? "" : checked.watcher.lastStatus === "triggered"
        ? " 조건이 감지됐습니다. 예약 약속은 이 watcherId와 매장·인원·전화번호·공통 시각을 a2a_schedule에 함께 전달하세요."
        : " 조건이 확인되지 않았습니다. 조율이나 발신을 진행하지 말고 감시 상태만 알리세요.";
      deps.memory.appendDailyLog(`웹 감시 등록: ${w.name} (${w.url})`);
      return {
        ok: true,
        receipt:{watcherId:w.id},
        output: `감시 등록 완료: "${w.name}" (${w.url}), 1차 상태: ${checked.watcher.lastStatus}, watcherId=${w.id}` + next,
      };
    },
  });

  registry.register({
    name: "device_list",
    description: "List user's personal PCs and Android devices connected to manta-hub.",
    risk: "safe",
    inputSchema: inputs.device_list,
    execute: async () => {
      const devices = await deps.hub.listDevices();
      if (devices.length === 0) {
        return {
          ok: true,
          output: `연결된 manta-hub(${deps.db.getVault().mantaHubUrl}) 기기가 없습니다.`,
        };
      }
      const lines = devices.map(
        (d) => `- ${d.name} (${d.node_id}, ${d.os}/${d.kind}, ${d.screen_width}x${d.screen_height})`,
      );
      return { ok: true, output: `연결된 기기 ${devices.length}대:\n${lines.join("\n")}` };
    },
  });

  registry.register({
    name: "device_action",
    description: "Send a remote click/type/shell action to a manta-hub device (requires HITL approval).",
    risk: "sensitive",
    approvalCategory: "device_action",
    inputSchema: inputs.device_action,
    execute: async (args, { threadId, approvalId }) => {
      const { nodeId, command } = args;
      if (!approvalId || typeof nodeId !== "string" || !nodeId.trim() ||
          !command || typeof command !== "object" || Array.isArray(command) ||
          typeof (command as Record<string, unknown>).type !== "string" ||
          !deps.db.claimDevice(approvalId, threadId, args)) {
        return { ok: false, output: "승인 정보가 일치하지 않거나 이미 처리된 기기 명령입니다. 실행하지 않았습니다." };
      }
      const result = await deps.hub.sendCommand(nodeId, command as Record<string, unknown>).catch(() => null);
      if (!deps.hub.stopped) {
        deps.db.finishDevice(approvalId, !result ? "unknown" : result.ok ? "completed" : "failed");
        deps.emit({ type: "state_changed" });
      }
      return result ?? { ok: false, output: "기기 실행 결과 미확인 · 기기에서 확인하세요. 자동 재실행하지 않았습니다." };
    },
  });

  registry.register({
    name: "phone_call",
    description: "전화 승인 요청. 좌석 문의는 calleeName(조회한 venue), phoneNumber(조회한 phone), slot(YYYY-MM-DD HH:mm KST), partySize(정수), seating(좌석 이름만, 예: 창가석)을 보냅니다. 일반 전화는 calleeName, phoneNumber, goal을 보냅니다. 누락된 값만 질문하세요. 예약 확정용이 아닙니다.",
    risk: "safe", // PhoneCallAgent itself enforces mandatory approval before dialing!
    approvalCategory: "phone_call",
    inputSchema: inputs.phone_call,
    execute: async (args, ctx) => {
      const phoneNumber = String(args.phoneNumber || "").trim();
      if (!phoneNumber) return { ok: false, output: "전화번호를 확인한 뒤 다시 요청해 주세요." };
      const inquiry = parseInquiry(args);
      if (inquiry === null) return { ok: false, output: "문의 시각(YYYY-MM-DD HH:mm KST), 인원, 좌석 조건을 모두 확인해 주세요." };
      const blocked = ctx.turn?.checkPhone(phoneNumber, inquiry, String(args.calleeName).trim()) || ctx.turn?.claim();
      if (blocked) return blocked;
      const goal = inquiry ? inquiryGoal(inquiry) : String(args.goal || "");
      ctx.onBookingCall?.({ actionStarted: true });
      const { call, approval } = deps.calls.requestCall({
        calleeName: String(args.calleeName || "상대방"),
        phoneNumber,
        goal,
        inquiry,
        threadId: ctx.threadId,
      });
      if (ctx.turn) ctx.turn.phoneId = call.id;
      return {
        ok: true,
        approvalId: approval.id,
        stopLoop: true,
        receipt:{callId:call.id},
        output: `**${call.calleeName}**(${call.phoneNumber})에게 AI 전화를 걸기 전 승인이 필요합니다.\n목표: "${call.goal}"`,
      };
    },
  });

  registry.register({
    name: "booking_call",
    description: "After both approvals, use the exact sessionId returned by a2a_schedule to retrieve the pending booking call and its approval card. It never dials before approval. A store receipt is required to confirm the booking.",
    risk: "safe",
    approvalCategory: "phone_call",
    inputSchema: inputs.booking_call,
    execute: async (args, ctx) => {
      const id = String(args.sessionId || "");
      const session = deps.db.getA2ASession(id);
      const approval = session?.approvalId && deps.db.getApproval(session.approvalId);
      const reject = (error: string) => {
        ctx.onBookingCall?.({ error });
        return { ok: false, output: error };
      };
      if (!approval || approval.threadId !== ctx.threadId) return reject("이 대화의 약속을 확인해 주세요.");
      if (ctx.turn && (!ctx.turn.current() || (ctx.turn.proposalId && ctx.turn.proposalId !== id))) {
        return reject("현재 요청의 약속이 아닙니다. 예약 전화를 요청하지 않았습니다.");
      }
      // Waiting is not a failed dispatch. The approval record can change between graph steps.
      if (ctx.turn && session?.status === "awaiting_approval" && approval.details.booking && approval.status !== "rejected") {
        return {ok:false, stopLoop:true, approvalId:approval.id, output:"두 사람의 약속 승인을 기다리고 있습니다. 전화 요청을 반복하지 마세요."};
      }
      if (ctx.turn && !ctx.turn.proposalId && !deps.db.getBookingCall(id)) {
        const blocked = ctx.turn.claim();
        if (blocked) return reject(blocked.output);
      }
      const result = prepareBookingCall(deps, id, String(args.phoneNumber || ""));
      if ("error" in result) return reject(result.error ?? "예약 요청을 확인할 수 없습니다.");
      const {call} = result;
      ctx.onBookingCall?.({ callId: call.id });
      return {ok:true, stopLoop:true, receipt:{callId:call.id}, approvalId:call.status === "awaiting_approval" ? call.approvalId : undefined,
        output:call.summary || "예약 전화 요청 상태: " + call.status};
    },
  });

  registry.register({
    name: "a2a_schedule",
    description: '약속 제안. lookup이 scheduleArgs를 반환하면 {"candidate":"current"}를 사용하세요. 직접 지정할 때는 candidate 없이 peerId 또는 peerName과 slot(YYYY-MM-DD HH:mm KST)을 보냅니다. 감시 후 예약은 watcherId, venue, partySize, phoneNumber도 필요합니다. 양측 승인이 끝나야 확정됩니다.',
    risk: "safe", // A2AEngine creates mutual pending Approval Cards before confirming!
    approvalCategory: "a2a_plan",
    inputSchema: inputs.a2a_schedule,
    checkInput: args => args.candidate && ["peerName","peerId","slot"].some(k=>args[k] !== undefined)
      ? {field:"candidate",expected:"use current alone or specify a peer and slot"} : undefined,
    execute: async (args, ctx) => {
      if (ctx.turn?.bookingWatch && (!ctx.turn.watch?.booking || args.watcherId !== ctx.turn.watch.id)) {
        return ctx.turn.refuse("이번 요청에서 등록한 예약 감시의 watcherId가 필요합니다. 조건 감지 전에는 약속을 제안할 수 없습니다.", "watcherId", "correct_input");
      }
      if (args.candidate === "current") {
        const candidate = ctx.turn?.meetingCandidate();
        if (!candidate) return {ok:false, output:"이 요청에서 확정된 시간 후보가 없습니다. lookup 결과를 확인하세요.", field:"candidate"};
        if (args.peerName !== undefined || args.peerId !== undefined || args.slot !== undefined) {
          return ctx.turn!.refuse("조회 후보와 별도의 상대 또는 시각을 함께 지정할 수 없습니다.", "candidate", "correct_input");
        }
        args = {...args, ...candidate};
      }
      if ((args.peerId !== undefined && typeof args.peerId !== "string") ||
          (args.peerName !== undefined && typeof args.peerName !== "string")) {
        return { ok: false, output: "친구 정보 형식을 확인해 주세요." };
      }
      const id = args.peerId?.trim();
      const name = args.peerName?.trim();
      if (!id && !name) return { ok: false, output: "친구 탭에 등록한 상대를 알려주세요." };
      const peers = deps.db.listPeers().filter(p => (!id || p.id === id) && (!name || p.name === name));
      if (peers.length !== 1) {
        return { ok: false, output: peers.length
          ? "같은 이름의 친구가 여러 명입니다. 친구 탭에서 상대를 선택해 주세요."
          : "등록된 친구 정보가 일치하지 않습니다. 친구 탭에서 상대를 확인해 주세요." };
      }
      const booking = args.watcherId || args.venue || args.phoneNumber || args.partySize != null
        ? {watcherId:String(args.watcherId || ""), venue:String(args.venue || ""),
           phoneNumber:String(args.phoneNumber || ""), partySize:Number(args.partySize)}
        : undefined;
      if (typeof args.slot !== "string" || !args.slot.trim()) {
        const reason = "약속 날짜와 시간을 확인해 주세요. 상대에게 제안을 보내지 않았습니다.";
        return ctx.turn?.refuse(reason) ?? {ok:false,output:reason};
      }
      if (ctx.turn) {
        const { request } = ctx.turn;
        if (/(?:약속|제안|조율|연락)(?:을|은)?\s*(?:(?:잡지|보내지|하지)\s*(?:마|말)|금지|취소)/.test(request)) {
          return ctx.turn.refuse("제안을 원하지 않는 요청이 있어 상대에게 보내지 않았습니다.");
        }
        if (!ctx.turn.matchesPeer(deps.db.listPeers(), peers[0].id)) {
          return ctx.turn.refuse("요청한 친구를 한 명으로 확인할 수 없습니다. 소속과 이름을 확인해 주세요.", "peerId");
        }
        if (booking && (!booking.venue || !request.includes(booking.venue))) {
          return ctx.turn.refuse("예약할 매장 이름을 확인해 주세요.");
        }
      }
      const blocked = ctx.turn?.checkDetails(args.slot.trim(), booking?.partySize, peers[0].id)
        || (booking && ctx.turn?.checkNumber(booking.phoneNumber, booking.venue)) || ctx.turn?.claim();
      if (blocked) return blocked;
      ctx.onBookingCall?.({ actionStarted: true });
      const result = await proposeMeeting({ ...deps, current:ctx.turn?.current, onStock:ok => ctx.turn?.bookingFlow?.stock(ok) }, {
        peerId: peers[0].id, topic: ctx.turn?.meetingTopic(peers[0].name) || String(args.topic || "약속"),
        slot: args.slot.trim(), threadId: ctx.threadId, booking,
      });
      if ("error" in result) {
        const output = result.error ?? "예약 요청을 확인할 수 없습니다.";
        return ctx.turn?.refuse(output) ?? {ok:false, output};
      }
      const { session, approval } = result;
      if (!approval) {
        return {
          ok: false,
          stopLoop: true,
          output: `친구 Fin(${session.peerName})과 연결에 실패했습니다.`,
        };
      }
      if (ctx.turn) ctx.turn.proposalId = session.id;
      if (booking) ctx.onBookingCall?.({ meetingId: session.id });
      return {
        ok: true,
        approvalId: approval.id,
        stopLoop: true,
        receipt:{sessionId:session.id},
        output: `**${session.peerName}님의 Fin**과 약속을 조율했습니다!\n- 시간: **${session.proposedSlot}**\n- 장소: **${session.proposedVenue}**\n\n두 분 모두 승인해야 확정됩니다. sessionId=${session.id}`,
      };
    },
  });
}
