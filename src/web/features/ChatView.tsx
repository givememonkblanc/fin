import { browserAction } from "../../shared/browser-action";
import { WorkBrief } from "./WorkBrief";
import { SetupCard } from "./SetupCard";
import { PlaceAnswer } from "./PlaceAnswer";
import { firstConflict } from "../../shared/agenda";
import type {FinBootstrapState} from "../../shared/types";
import "../styles/conversation.css";
import { useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  Calendar,
  Globe,
  Hand,
  PhoneCall,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from "../components/Icons";

import type {
  ApprovalRequest,
  ChatMessage,
  ChatThread,
  DailyBriefingCard,
  PhoneCallRecord,
  ProactiveSuggestion,
} from "../../shared/types";
import { useAction } from "../useAction";
import { bookingTasks, bookingWaits, nextBookingTask, bookingResult, callStatusLabels } from "../../shared/types";
import { DisplayedResult } from "../components/DisplayedResult";
import { apiFetch } from "../api";
import { type FinMood, FinMascot } from "../components/FinMascot";
import type { FinThemeId } from "../theme";

function BookingChecklist({plan}:{plan:NonNullable<ChatMessage["bookingProgress"]>}) {
  const next = nextBookingTask(plan);
  const done = new Set(plan.done.map(item=>item.phase));
  const waiting = plan.waitingFor && bookingWaits[plan.waitingFor];
  const state = {running:"진행 중",waiting:waiting ? waiting+" 대기" : "대기",blocked:"중단",complete:"완료"}[plan.state];
  const tasks = Object.entries(bookingTasks);
  return <details className="booking-checklist">
    <summary>예약 진행 {done.size}/{tasks.length} · {next && !waiting ? bookingTasks[next]+" " : ""}{state}</summary>
    <ol>{tasks.map(([key,label]) => <li key={key} aria-current={key === next ? "step" : undefined}>
      {label} · {done.has(key as keyof typeof bookingTasks) ? "완료" : key === next ? state : "예정"}
    </li>)}</ol>
  </details>;
}

interface ChatViewProps {
  state: FinBootstrapState; onOpenWatchers:()=>void;
  teamAvailable?: boolean;
  threadId: string;
  threads: ChatThread[];
  onSelectThread: (id: string) => void;
  messages: ChatMessage[];
  approvals: ApprovalRequest[];
  suggestions: ProactiveSuggestion[];
  briefing: DailyBriefingCard | null;
  calls: PhoneCallRecord[];
  mood: FinMood;
  theme: FinThemeId;
  onRefresh: () => Promise<void>;
  onJumpLive: () => void;
}

const QUICK_PROMPTS = [
  "광화문 한정식집 중 주차 가능한 곳 추천해 줘",
  "내 PC 기기 목록 보여줘",
];

export function ChatView({
  state,onOpenWatchers,
  teamAvailable,
  threadId,
  threads,
  onSelectThread,
  messages,
  approvals,
  suggestions,
  briefing,
  calls,
  mood,
  theme,
  onRefresh,
  onJumpLive,
}: ChatViewProps) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const input = drafts[threadId] ?? "";
  const setInput = (value: string) => setDrafts((prev) => ({ ...prev, [threadId]: value }));
  const { error, run } = useAction();
  const [expandedThread, setExpandedThread] = useState<string>();
  const visible = expandedThread === threadId ? messages : messages.slice(-24);
  const [sending, setSending] = useState(false);
  const composer = useRef<HTMLInputElement>(null);
  const [attached, setAttached] = useState<FinBootstrapState["watchers"][number]>();
  const page = threadId === "default" ? attached : undefined;
  const [teamThread, setTeamThread] = useState<string>();
  const team = !!teamAvailable && teamThread === threadId;
  const endRef = useRef<HTMLDivElement>(null);

  const approvalMap = new Map(approvals.map((a) => [a.id, a]));
  const callMap = new Map(calls.map((c) => [c.id, c]));
  const activeSuggestions = suggestions.filter((s) => ["active", "processing", "unknown"].includes(s.status));

  const home = threadId==="default";
  const change = state.watchers.find(w=>w.lastStatus==="triggered")?.id;
  const conflict = firstConflict(briefing?.upcomingEvents??[]);
  const routine = state.assignments?.find(t=>t.repeat!=="once"&&t.state==="scheduled");
  const confirmed = state.a2aSessions.find(m=>m.status==="confirmed");
  const [readUpdates,setReadUpdates]=useState("");
  const updateKey=[change,conflict?.b.startMs,routine?.dueAt,confirmed?.id].join("/");
  const updates = home && !!(change||conflict||routine||confirmed) && readUpdates!==updateKey;
  const last = messages.at(-1);
  useEffect(() => {
    const el=endRef.current?.closest(".chat-scroll");
    if(el)el.scrollTo({top:el.scrollHeight,behavior:"smooth"});
  }, [threadId,messages.length,approvals.length,last?.content,last?.approvalId,change,conflict?.b.startMs,routine?.dueAt,confirmed?.id]);

  const sendPrompt = async (text: string, suggestion?: ProactiveSuggestion, fromComposer = false) => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setSending(true);
    if(updates)setReadUpdates(updateKey);
    let sent = false;
    try {
      if (suggestion) {
        await apiFetch(`/api/suggestions/${encodeURIComponent(suggestion.id)}/accept`, {
          method: "POST", body: JSON.stringify({ threadId }),
        });
      } else {
        await apiFetch(`/api/threads/${encodeURIComponent(threadId)}/send`, {
          method: "POST", body: JSON.stringify({ text: trimmed, team, watcherId: fromComposer ? page?.id : undefined }),
        });
      }
      sent = true;
      if (fromComposer) {
        setInput("");
        if (page) setAttached(undefined);
      }
      await onRefresh();
      if (suggestion?.source === "watcher") onJumpLive();
    } finally {
      if (!sent && updates) setReadUpdates("");
      setSending(false);
    }
  };

  const resolveApproval = async (
    id: string,
    decision: "approved" | "rejected" | "takeover",
  ) => {
    await apiFetch(`/api/approvals/${encodeURIComponent(id)}/resolve`, {
      method: "POST",
      body: JSON.stringify({ decision }),
    });
    await onRefresh();
    if (decision === "takeover") {
      onJumpLive();
    }
  };

  const dismissSuggestion = async (id: string) => {
    await apiFetch(`/api/suggestions/${encodeURIComponent(id)}/status`, {
      method: "POST",
      body: JSON.stringify({ status: "dismissed" }),
    });
    await onRefresh();
  };

  const attachedIds = new Set(visible.map((m) => m.approvalId).filter(Boolean));
  const orphanPendingApprovals = approvals.filter(
    (a) => a.threadId === threadId && a.status === "pending" && !attachedIds.has(a.id),
  );

  return (
    <div className="chat-wrap">
      <div className="chat-scroll">
        <div className="chat-feed">
          {/* Naver Bird style Daily Briefing Card (shown on fresh chat) */}
          {briefing && !updates && messages.length === 0 && (
            <details className="chat-daily"><summary>{briefing.dateLabel} · 오늘의 브리핑</summary>
            <div className="briefing-card">
              <div className="fin-row" style={{ justifyContent: "space-between" }}>
                <div className="fin-row" style={{ gap: 6 }}>
                  <Calendar size={15} color="var(--brand)" />
                  <strong style={{ fontSize: 14.5 }}>{briefing.dateLabel} 데일리 브리핑</strong>
                </div>
                <button
                  type="button"
                  className="fin-btn soft"
                  style={{ padding: "4px 10px", fontSize: 11.5 }}
                  onClick={async () => {
                    await apiFetch("/api/briefing/refresh", { method: "POST" });
                    await onRefresh();
                  }}
                >
                  <RefreshCw size={11} /> 날씨·새로고침
                </button>
              </div>
              <div className="fin-muted" style={{ fontSize: 12.5 }}>
                {briefing.location}
                {briefing.weatherSummary ? ` · ${briefing.weatherSummary}` : ""} · 대기 승인{" "}
                <strong>{briefing.pendingApprovals}</strong>건 · 감시{" "}
                <strong>{briefing.activeWatchers}</strong>개
              </div>
              {briefing.upcomingEvents.length > 0 && (
                <div className="fin-col" style={{ gap: 4, marginTop: 4 }}>
                  {briefing.upcomingEvents.map((ev, i) => (
                    <div key={i} style={{ fontSize: 13, color: "var(--text)" }}>
                      📅 <strong>{ev.timeLabel}</strong> {ev.summary}
                      {ev.location ? ` (${ev.location})` : ""}
                    </div>
                  ))}
                </div>
              )}
              {briefing.routines.length > 0 && (
                <div className="fin-col" style={{ gap: 4, marginTop: 2 }}>
                  {briefing.routines.map((r, i) => (
                    <div key={i} style={{ fontSize: 13, color: "var(--text)" }}>
                      • {r}
                    </div>
                  ))}
                </div>
              )}
            </div>
            </details>
          )}

          {/* Naver Bird style Proactive Briefing / Suggestion Cards */}
          {activeSuggestions.length > 0 && (
            <details className="chat-daily"><summary>Fin의 제안 {activeSuggestions.length}건</summary>
            <div className="sug-strip">
              {activeSuggestions.map((s) => (
                <div key={s.id} className="sug-card">
                  <div className="fin-row" style={{ justifyContent: "space-between" }}>
                    <span className="fin-pill brand">
                      <Sparkles size={12} /> 먼저 챙겨 드려요
                    </span>
                    <button
                      type="button"
                      className="fin-btn"
                      style={{ padding: "3px 6px", border: "none", background: "transparent" }}
                      disabled={sending || s.status === "processing"}
                      onClick={() => void run(() => dismissSuggestion(s.id))}
                      aria-label="닫기"
                    >
                      <X size={14} />
                    </button>
                  </div>
                  <div style={{ fontWeight: 700, fontSize: 14 }}>{s.title}</div>
                  <div className="fin-muted" style={{ fontSize: 12.5 }}>
                    {s.body}
                  </div>
                  <button
                    type="button"
                    className="fin-btn dark"
                    style={{ marginTop: 4, padding: "9px 12px", fontSize: 12.5 }}
                    disabled={sending || s.status !== "active"}
                    onClick={() => void run(() => sendPrompt(s.prompt, s))}
                  >
                    {s.status === "processing" ? "처리 중" : s.status === "unknown" ? "결과 미확인 · 기록을 확인해 주세요" : "핀에게 맡기기"}
                  </button>
                </div>
              ))}
            </div>
            </details>
          )}

          {messages.length === 0 && !updates && !orphanPendingApprovals.length && (
            <div
              className="fin-card"
              style={{
                textAlign: "center",
                padding: "28px 22px",
                borderRadius: 24,
                borderColor: "rgba(15,23,42,0.06)",
              }}
            >
              <div style={{ display: "flex", justifyContent: "center", marginBottom: 10 }}>
                <FinMascot mood={sending ? "working" : mood} theme={theme} size={96} />
              </div>
              <div style={{ fontSize: 19, fontWeight: 800, marginBottom: 6, letterSpacing: "-0.02em" }}>
                오늘은 뭘 도와드릴까요?
              </div>
              <div className="fin-muted">
                원하는 결과를 편하게 말해 주세요.
              </div>
              <SetupCard />
            </div>
          )}

          {visible.length < messages.length && (
            <button className="fin-btn soft" onClick={() => setExpandedThread(threadId)}>
              이전 메시지 {messages.length - visible.length}개 보기
            </button>
          )}
          {visible.map((m) => {
            const places=m.steps?.find(s=>s.tool==="place_search"&&s.status==="done")?.places;
            const simplePlaces=places?.choices.length && m.steps?.length===1 && !m.approvalId && !m.content.includes("발신하려면");
            const meeting=m.approvalId && state.a2aSessions.find(s=>s.approvalId===m.approvalId);
            const steps=m.steps?.filter(s=>!["fin_skill","manta_core"].includes(s.tool)||s.status==="error");
            const bookings = m.steps?.filter(s => s.tool === "booking_call") ?? [];
            const appr = m.approvalId ? approvalMap.get(m.approvalId) : undefined;
            const callId = typeof appr?.details.callId === "string" ? appr.details.callId : undefined;
            const plan = m.bookingProgress;
            const content = plan && callId ?
              <DisplayedResult id={callId} version={plan.state === "complete" ? callMap.get(callId)?.booking?.reference : undefined}>
                {m.content}
              </DisplayedResult> : !plan && bookings.length ? bookings.map((s, i) => {
              const call = callMap.get(s.id);
              return <DisplayedResult key={s.id} id={s.id} version={call?.booking?.reference}>
                {i > 0 && "\n"}{call?.booking ? bookingResult(call) : "예약 기록을 확인해 주세요."}
              </DisplayedResult>;
            }) : renderInlineBold(m.content);
            const linkedCall = callId ? callMap.get(callId) : undefined;
            const seat=linkedCall?.inquiry;
            const simulatedSeat=seat && linkedCall?.mode==="simulator";

            return (
              <div key={m.id} className={`msg-row ${m.role}`}>
                {simulatedSeat?<article className="chat-inquiry">
                  <header><PhoneCall size={18}/>모의 전화 · {linkedCall.calleeName}<span>{callStatusLabels[linkedCall.status]}</span></header>
                  <strong>{seat.slot.slice(5,16).replace("-","/")} · {seat.partySize}명 · {seat.seating}</strong>
                  {linkedCall.transcript.filter(l=>l.speaker!=="system").map((l,i)=><p key={i}><b>{l.speaker==="fin"?"Fin":"모의 상대"}</b> {l.text}</p>)}
                </article>: simplePlaces&&places ? <PlaceAnswer places={places}/> : <div className="msg-bubble">
                  {!meeting && steps && steps.length > 0 && (
                    <div className="step-list">
                      {steps.map((st) => (
                        <span key={st.id} className="step-chip">
                          {st.label}{st.tool === "manta" && st.status === "error" ? " · 실패" : ""}
                        </span>
                      ))}
                    </div>
                  )}
                  {plan && <BookingChecklist plan={plan} />}
                  <div>{meeting ? meeting.peerName+"님의 Fin과 일정을 맞췄어요."+(meeting.status==="awaiting_approval"?" 두 분이 모두 승인하면 약속이 확정돼요.":"") : content}</div>
                </div>}

                {/* Pickle-style Inline Live Browser Preview Card */}
                {m.screenshotDataUrl && (
                  <div className="inline-widget-card">
                    <div className="inline-widget-head">
                      <div className="inline-widget-icon">
                        <Globe size={16} />
                      </div>
                      <div>
                        <div style={{ fontWeight: 700, fontSize: 13.5 }}>핀의 브라우저</div>
                        <div className="fin-muted" style={{ fontSize: 11.5 }}>
                          실시간 화면 캡처 · 눌러서 직접 조작
                        </div>
                      </div>
                    </div>
                    <img
                      src={m.screenshotDataUrl}
                      alt="Fin live browser"
                      className="inline-shot"
                      onClick={onJumpLive}
                    />
                    <button
                      type="button"
                      className="fin-btn dark"
                      style={{ width: "100%", padding: "10px 14px" }}
                      onClick={onJumpLive}
                    >
                      브라우저 열기
                    </button>
                  </div>
                )}

                {/* Pickle-style Inline Live Phone Call Transcript Card */}
                {!simulatedSeat && linkedCall && linkedCall.transcript.length > 1 && (
                  <div className="inline-widget-card">
                    <div className="inline-widget-head" style={{ justifyContent: "space-between" }}>
                      <div className="fin-row">
                        <div className="inline-widget-icon">
                          <PhoneCall size={15} />
                        </div>
                        <div>
                          <div style={{ fontWeight: 700, fontSize: 13.5 }}>
                            {linkedCall.calleeName}
                          </div>
                          <div className="fin-muted" style={{ fontSize: 11.5 }}>
                            {linkedCall.phoneNumber} · <DisplayedResult id={linkedCall.id}
                              version={linkedCall.mode !== "simulator" && linkedCall.status === "completed" && !linkedCall.booking ? linkedCall.endedAt : undefined}>
                              {callStatusLabels[linkedCall.status]}
                            </DisplayedResult>
                          </div>
                        </div>
                      </div>
                      <span className="fin-pill brand">{linkedCall.mode}</span>
                    </div>
                    <div className="transcript-box">
                      {linkedCall.transcript.slice(-4).map((line, i) => (
                        <div key={`${linkedCall.id}_${i}`} className={`transcript-line ${line.speaker}`}>
                          {line.text}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Meta Muse-style Clean White Approval Card */}
                {appr && (!simulatedSeat || appr.status==="pending") && !(appr.details.mantaPermission && appr.status==="approved" && browserAction(appr.title)) && (
                  <MuseApprovalCard
                    approval={appr} browser={state.browser}
                    onResolve={(d) => void run(() => resolveApproval(appr.id, d))}
                  />
                )}
              </div>
            );
          })}

          {threads.filter((t) => t.id !== threadId).map((t) => {
            const count = approvals.filter((a) => a.status === "pending" && a.threadId === t.id).length;
            return count ? (
              <button key={t.id} className="fin-btn soft" onClick={() => onSelectThread(t.id)}>
                {t.title} · 대기 승인 {count}건 보기
              </button>
            ) : null;
          })}
          {orphanPendingApprovals.map((appr) => (
            <div key={appr.id} className="msg-row assistant">
              <MuseApprovalCard
                approval={appr} browser={state.browser}
                onResolve={(d) => void run(() => resolveApproval(appr.id, d))}
              />
            </div>
          ))}
          {updates && <WorkBrief inline state={state} refresh={onRefresh} watch={onOpenWatchers}
            askAbout={sending || team ? undefined : watcher => {
              setAttached(watcher);
              composer.current?.focus();
            }} openThread={onSelectThread}/>}
          <div ref={endRef} />
        </div>
      </div>

      {/* Pickle & Meta Muse Rounded Pill Composer */}
      <div className="chat-composer">
        <div className="chat-composer-inner">
          {error && <div role="alert">{error} 다시 시도해 주세요.</div>}
          <div className="quick-chips">
            {page && !sending && <button type="button" className="quick-chip" disabled={sending}
              aria-label="첨부한 페이지 제거" onClick={() => setAttached(undefined)}>
              <Globe size={14}/> {page.name.slice(0, 26)} <X size={14}/>
            </button>}
            {teamAvailable && !page && <button type="button" className="quick-chip" disabled={sending}
              aria-pressed={team} title="약속·전화·예약·감시 요청을 두 에이전트가 독립 검토한 뒤 Manta가 실행합니다."
              onClick={()=>setTeamThread(team ? undefined : threadId)}>
              멀티 에이전트 {team ? "켜짐" : "꺼짐"}
            </button>}
            {!messages.length && !updates && QUICK_PROMPTS.map((q) => (
              <button
                key={q}
                type="button"
                className="quick-chip"
                disabled={sending}
                onClick={() => setInput(q)}
              >
                {q}
              </button>
            ))}
          </div>
          <form
            className="pill-input-bar"
            onSubmit={(e) => {
              e.preventDefault();
              void run(() => sendPrompt(input, undefined, true));
            }}
          >
            <input
              ref={composer}
              aria-label="Fin에게 메시지"
              placeholder={sending ? "답변을 기다리는 중" : page ? "이 페이지에서 무엇을 확인할까요?" : team ? "약속·전화·예약·감시 요청" : "메시지 보내기"}
              value={sending ? "" : input}
              onChange={(e) => setInput(e.target.value)}
              disabled={sending}
            />
            <button
              type="submit"
              className="pill-send-btn"
              disabled={sending || !input.trim()}
              aria-label="전송"
            >
              <ArrowUp size={17} />
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}

function renderInlineBold(text: string) {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, i) =>
    part.startsWith("**") && part.endsWith("**") ? (
      <strong key={i}>{part.slice(2, -2)}</strong>
    ) : (
      <span key={i}>{part}</span>
    ),
  );
}

function MuseApprovalCard({
  approval,
  browser,
  onResolve,
}: {
  approval: ApprovalRequest;
  browser: FinBootstrapState["browser"];
  onResolve: (d: "approved" | "rejected" | "takeover") => void;
}) {
  const isPending = approval.status === "pending";
  const action = approval.details.mantaPermission ? browserAction(approval.title) : undefined;
  const args = approval.details.rawInput as {url?: string; x?: number; y?: number; submit?: boolean} | undefined;
  const click = action === "화면 클릭" && isPending && browser.active && browser.lastFrameDataUrl &&
    typeof args?.x === "number" && typeof args.y === "number" ? {x:args.x, y:args.y} : undefined;
  const url = action === "페이지 열기" ? args?.url : isPending ? browser.url : undefined;
  const host = url && URL.canParse(url) ? new URL(url).host : "";
  const summary = action === "화면 클릭" ? (click ? "표시한 위치를 한 번 누를까요?" : "현재 페이지에서 한 번 클릭할까요?")
    : action === "페이지 열기" ? "이 페이지를 열고 내용을 읽을까요?"
    : action === "화면 확인" ? "현재 페이지의 내용을 다시 읽을까요?"
    : action === "내용 입력" ? (args?.submit ? "내용을 입력하고 제출할까요?" : "현재 선택된 곳에 내용을 입력할까요?")
    : action === "화면 스크롤" ? "현재 화면을 스크롤할까요?" : undefined;
  return (
    <div className={`approval-card ${isPending ? "" : "resolved"}`}>
      <div className="fin-row" style={{ justifyContent: "space-between" }}>
        <div className="fin-row" style={{ gap: 7 }}>
          <ShieldCheck size={17} color="var(--brand)" />
          <strong style={{ fontSize: 14.5 }}>{action ? [action, host].filter(Boolean).join(" · ") : approval.title}</strong>
        </div>
        {!isPending && (
          <span className={`fin-pill ${approval.status === "approved" ? "ok" : ""}`}>
            {approval.status === "approved" ? "허용됨" : approval.status === "rejected" ? "거부됨" : approval.status === "expired" ? "만료됨" : approval.status}
          </span>
        )}
      </div>
      <div className="fin-muted" style={{ fontSize: 13 }}>
        {(action && !isPending ? "요청한 동작을 허용하지 않았어요." : summary) ?? (approval.category==="phone_call"&&approval.details.mode==="simulator"&&approval.details.inquiry ? "시뮬레이터에서 좌석 이용 가능 여부만 확인합니다. 실제 발신이나 예약은 하지 않습니다." : approval.summary)}
        {approval.resolutionNote && <div>{approval.resolutionNote}</div>}
      </div>
      {click && <div className="click-preview">
        <img src={browser.lastFrameDataUrl} alt="클릭할 위치가 표시된 현재 페이지" />
        <span style={{left: 100*click.x/browser.width+"%", top: 100*click.y/browser.height+"%"}} />
      </div>}
      {isPending && (
        <>
          <div className="approval-actions">
            <button
              type="button"
              className="fin-btn soft"
              onClick={() => onResolve("rejected")}
            >
              거부
            </button>
            {approval.category !== "takeover" && <button
              type="button"
              className="fin-btn primary"
              onClick={() => onResolve("approved")}
            >
              {approval.category==="a2a_plan"?"약속 승인":approval.category==="phone_call"&&approval.details.mode==="simulator"?"모의 전화 승인":"허용"}
            </button>}
          </div>
          {(approval.category === "takeover" || approval.category === "booking") && (
            <button
              type="button"
              className="fin-btn"
              style={{ width: "100%", border: "none", background: "transparent", color: "var(--text-muted)", fontSize: 12 }}
              onClick={() => onResolve("takeover")}
            >
              <Hand size={13} /> 내가 직접 조작하기 (Takeover)
            </button>
          )}
        </>
      )}
    </div>
  );
}
