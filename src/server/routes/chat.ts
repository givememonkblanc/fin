import { webUrl } from "../../shared/validation";
import type { ApiRouteContext } from "./api";
import { jsonResponse, readJsonBody } from "./http";

export async function handleChat(
  req: Request,
  pathname: string,
  { agent, db, emit, briefing, browser }: ApiRouteContext,
): Promise<Response> {
  // Threads & Chat
  if (pathname === "/api/threads" && req.method === "POST") {
    const body = await readJsonBody<{ title?: string }>(req);
    return jsonResponse({ thread: agent.ensureThread(undefined, body.title) });
  }

  const sendMatch = pathname.match(/^\/api\/threads\/([^/]+)\/send$/);
  if (sendMatch && req.method === "POST") {
    const threadId = decodeURIComponent(sendMatch[1]);
    const body = await readJsonBody<{ text?: string; team?:boolean; watcherId?: string }>(req);
    if (!body.text?.trim()) return jsonResponse({ error: "text is required" }, 400);
    if (body.team !== undefined && typeof body.team !== "boolean") return jsonResponse({error:"Invalid agent mode"},400);
    if (body.team && !agent.teamAvailable) return jsonResponse({error:"멀티 에이전트 연결을 확인해 주세요."},503);
    let pageUrl: string | undefined;
    if (body.watcherId !== undefined) {
      if (threadId !== "default" || typeof body.watcherId !== "string" || body.team)
        return jsonResponse({error:"첨부한 알림을 확인해 주세요."},400);
      const watch = db.getWatcher(body.watcherId);
      pageUrl = watch?.lastStatus === "triggered" ? webUrl(watch.url) ?? undefined : undefined;
      if (!pageUrl) return jsonResponse({error:"알림 상태가 바뀌었어요. 감시 내역을 확인해 주세요."},409);
    }
    return jsonResponse({ message: await agent.handleUserPrompt(threadId, body.text, {team:body.team===true, pageUrl}) });
  }

  // HITL Approvals
  const apprMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/resolve$/);
  if (apprMatch && req.method === "POST") {
    const id = decodeURIComponent(apprMatch[1]);
    const body = await readJsonBody<{
      decision?: "approved" | "rejected" | "takeover";
      note?: string;
    }>(req);
    if (!body.decision || !["approved", "rejected", "takeover"].includes(body.decision)) {
      return jsonResponse({ error: "decision must be approved | rejected | takeover" }, 400);
    }
    return jsonResponse({ approval: await agent.resolveApproval(id, body.decision, body.note) });
  }

  // Suggestions & Daily Briefing
  const sugMatch = pathname.match(/^\/api\/suggestions\/([^/]+)\/(accept|status)$/);
  if (sugMatch && req.method === "POST") {
    const id = decodeURIComponent(sugMatch[1]);
    const body = await readJsonBody<{ threadId?: string; status?: string }>(req);
    const found = db.listSuggestions().find((s) => s.id === id);
    if (!found) return jsonResponse({ error: "제안을 찾을 수 없습니다." }, 404);
    if (sugMatch[2] === "status") {
      if (body.status !== "dismissed" && body.status !== "accepted") {
        return jsonResponse({ error: "잘못된 제안 상태입니다." }, 400);
      }
      if (found.status === "active" || (found.status === "unknown" && body.status === "dismissed")) {
        db.changeSuggestionStatus(id, found.status, body.status);
        emit({ type: "state_changed" });
      }
      return jsonResponse({ ok: true });
    }
    if (found.status === "accepted") return jsonResponse({ ok: true });
    if (!body.threadId || !db.getThread(body.threadId)) return jsonResponse({ error: "대화를 확인해 주세요." }, 400);
    const prompt = found.prompt.trim();
    // Older watcher alerts embedded the address in a sentence.
    const url = found.source === "watcher"
      ? webUrl(prompt.match(/\((https?:\/\/\S+)\)에서 조건이 감지/)?.[1] ?? prompt) : undefined;
    if (found.source === "watcher" && !url) return jsonResponse({ error: "감시 주소를 확인해 주세요." }, 400);
    if (!db.changeSuggestionStatus(id, "active", "processing")) {
      return jsonResponse({ error: "이미 처리 중이거나 종료된 제안입니다." }, 409);
    }
    emit({ type: "state_changed" });
    try {
      if (url) await browser.navigate(url);
      else {
        const reply = await agent.handleUserPrompt(body.threadId, prompt);
        // The chat API returns a displayable message even when the model failed.
        if (reply.steps?.some(s => (s.tool === "manta_core" || s.tool === "agent") && s.status === "error")) {
          throw new Error("Unverified suggestion outcome");
        }
      }
      db.changeSuggestionStatus(id, "processing", "accepted");
      return jsonResponse({ ok: true });
    } catch {
      db.changeSuggestionStatus(id, "processing", "unknown");
      return jsonResponse({ error: "제안 실행 결과가 불확실합니다. 기록을 확인해 주세요." }, 502);
    } finally {
      emit({ type: "state_changed" });
    }
  }

  if (pathname === "/api/briefing/refresh" && req.method === "POST") {
    const card = await briefing.generate(true);
    emit({ type: "state_changed" });
    return jsonResponse({ briefing: card });
  }

  return jsonResponse({ error: "Not found" }, 404);
}
