import { WorkBrief } from "./WorkBrief";
import { diningQuery } from "../../shared/places";
import { PlaceRun } from "./PlaceRun";
import { useRef, useState } from "react";
import type { Assignment, FinBootstrapState } from "../../shared/types";
import { bookingResult } from "../../shared/types";
import { DisplayedResult } from "../components/DisplayedResult";
import { apiFetch } from "../api";
import {
  Activity,
  ArrowUp,
  BellRing,
  Calendar,
  CheckCircle2,
  PhoneCall,
  ShieldCheck,
  Sparkles,
  Users,
} from "../components/Icons";
import { FinMascot, type FinMood } from "../components/FinMascot";
import type { FinThemeId } from "../theme";
import { useAction } from "../useAction";
import "../styles/work.css";

const schedule = { once: "한 번", daily: "24시간마다", weekly: "7일마다" };
const phase = { scheduled: "예약됨", running: "진행 중", paused: "일시정지", review: "확인 필요", done: "종료" };
const reasons = {
  reply: "응답 도착",
  input: "추가 답변 필요",
  error: "결과 미확인",
  interrupted: "실행 중단 · 결과 확인",
  overdue: "예약 시각 지남",
  approval: "진행 내역 확인",
};
const time = (at: number) =>
  new Date(at).toLocaleString("ko-KR", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
type Props = {
  brief:boolean;setBrief:(show:boolean)=>void;
  state: FinBootstrapState;
  theme: FinThemeId;
  mood: FinMood;
  onThread: (id: string, stayOnWork?:boolean) => Promise<void>;
  open: (tab: "chat" | "calls" | "friends" | "watchers" | "live" | "vault") => void;
  refresh: () => Promise<void>;
};

export function WorkView({ brief,setBrief,state, theme, mood, onThread, open, refresh }: Props) {
  const { error, run } = useAction();
  const [focus,focusTask] = useState("");

  const [goal, setGoal] = useState("");
  const [later, setLater] = useState(false);
  const [date, setDate] = useState("");
  const [repeat, setRepeat] = useState<Assignment["repeat"]>("once");
  const [filter, setFilter] = useState<"open" | "review" | "done">("open");
  const [busy, setBusy] = useState(false);
  const request = useRef<{ key: string; id: string } | undefined>(undefined);
  const field = useRef<HTMLTextAreaElement>(null);
  const tasks = state.assignments ?? [];
  const pending = state.approvals.filter((a) => a.status === "pending");
  const suggestions = state.suggestions.filter(
    (s) => s.source !== "system" && s.status === "active" && !s.id.startsWith("sug_hb_"),
  );
  const watching = state.watchers.filter((w) => w.enabled);
  const calls = state.calls.filter((c) => c.status === "dialing" || c.status === "in_progress");
  const meetings = state.a2aSessions.filter((s) => s.status === "negotiating" || s.status === "awaiting_approval");
  const needsReview = (t: Assignment) =>
    t.state !== "done" && (t.state === "review" || pending.some((a) => a.threadId === t.threadId));
  const visible = tasks
    .filter((t) =>
      filter === "done" ? t.state === "done" : filter === "review" ? needsReview(t) : t.state !== "done",
    )
    .sort((a, b) => Number(needsReview(b)) - Number(needsReview(a)) || b.updatedAt - a.updatedAt);
  const view = async (task:Assignment) => {
    if(!diningQuery(task.goal)) return onThread(task.threadId);
    await onThread(task.threadId,true);
    focusTask(task.threadId);
  };
  const submit = () =>
    run(async () => {
      const dueAt = later ? new Date(date).getTime() : null;
      if (later && (!dueAt || dueAt <= Date.now())) throw Error("앞으로 실행할 시각을 지정하세요.");
      const key = JSON.stringify([goal.trim(), dueAt, repeat]);
      if (request.current?.key !== key)
        request.current = {
          key,
          id: Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => b.toString(16).padStart(2, "0")).join(
            "",
          ),
        };
      setBusy(true);
      try {
        const { task } = await apiFetch<{task:Assignment}>("/api/assignments", {
          method: "POST",
          body: JSON.stringify({ goal, repeat, dueAt, requestId: request.current.id }),
        });
        request.current = undefined;
        setGoal("");
        setLater(false);
        setRepeat("once");
        setDate("");
        setFilter("open");
        if (!dueAt && diningQuery(task.goal)) await view(task);
        else await refresh();
      } finally {
        setBusy(false);
      }
    });
  const control = (task: Assignment, action: string) =>
    run(async () => {
      try {
        await apiFetch("/api/assignments/" + task.threadId, {
          method: "POST",
          body: JSON.stringify({ action, revision: task.revision }),
        });
      } finally {
        await refresh();
      }
    });
  const upcoming = state.briefing?.upcomingEvents.filter((e) => e.endMs > Date.now()).slice(0, 3) ?? [];
  const current = tasks.find(t=>t.threadId===focus);
  if(current && !brief) return <PlaceRun state={state} task={current} close={()=>focusTask("")} chat={()=>void onThread(current.threadId)} refresh={refresh}/>;
  if(brief) return <WorkBrief state={state} close={()=>{focusTask("");setBrief(false)}} refresh={refresh} watch={()=>open("watchers")} view={async task=>{setBrief(false);await view(task)}} openThread={onThread}/>;
  const headings = { open: "맡긴 일", review: "확인 필요", done: "종료한 일" } as const;
  return (
    <section className="work-scroll" aria-label="맡긴 일">
      <div className="work-page">
        <div className="work-intro">
          <FinMascot theme={theme} mood={mood} size={82} />
          <div>
            <small>
              {new Date().toLocaleDateString("ko-KR", { month: "long", day: "numeric", weekday: "long" })}
            </small>
            <h1>무엇을 맡겨 볼까요?</h1>
          </div>
          <button className="brief-link" onClick={()=>setBrief(true)}>브리핑 ↗</button>
        </div>
        <form
          className="work-compose"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <textarea
            ref={field}
            aria-label="맡길 일"
            rows={2}
            maxLength={2000}
            required
            disabled={busy}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            onKeyDown={e=>{
              if (e.key==="Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode!==229) {
                e.preventDefault();
                if(goal.trim() && !busy) e.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder="원하는 결과와 꼭 지켜야 할 조건을 적어 주세요."
          />
          <div className="work-controls">
            <label>
              <Calendar size={15} />
              <select
                aria-label="실행 시점"
                disabled={busy}
                value={later ? "later" : "now"}
                onChange={(e) => setLater(e.target.value === "later")}
              >
                <option value="now">지금</option>
                <option value="later">예약</option>
              </select>
            </label>
            <label>
              <select
                aria-label="반복"
                value={repeat}
                disabled={busy}
                onChange={(e) => setRepeat(e.target.value as Assignment["repeat"])}
              >
                {Object.entries(schedule).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <button className="fin-btn dark" disabled={busy || !goal.trim()}>
              {busy ? "등록 중" : later ? "예약하기" : "맡기기"}
              <ArrowUp size={16} />
            </button>
          </div>
          {later && (
            <input
              className="fin-input"
              type="datetime-local"
              aria-label="예약 시각"
              required
              value={date}
              disabled={busy}
              onChange={(e) => setDate(e.target.value)}
            />
          )}
          {(later || repeat !== "once") && (
            <p>
              Fin 서버가 켜져 있을 때 위 요청을 {schedule[repeat]} 실행합니다. 모델 비용이 발생할 수 있으며 승인이
              필요한 단계에서 기다립니다.
            </p>
          )}
        </form>
        {error && <div role="alert">{error}</div>}
        {!state.assignments && <div role="alert">작업 예약을 사용하려면 Fin 서버를 새 버전으로 시작하세요.</div>}
        <div className="work-grid">
          <div>
            {(pending.length > 0 || state.browser.takeoverMode) && (
              <section className="work-decisions">
                <h2>
                  <ShieldCheck size={17} />
                  결정이 필요해요
                </h2>
                {state.browser.takeoverMode && (
                  <button onClick={() => open("live")}>
                    직접 조작 요청 <b>라이브 보기 →</b>
                  </button>
                )}
                {pending.map((a) => (
                  <button key={a.id} onClick={() => void onThread(a.threadId)}>
                    <span>{a.title}<br/><small>{a.summary}</small></span>
                    <b>승인 요청 보기 →</b>
                  </button>
                ))}
              </section>
            )}
            <div className="work-filters">
              {(["open", "review", "done"] as const).map((k) => (
                <button key={k} aria-pressed={filter === k} onClick={() => setFilter(k)}>
                  {headings[k]}
                </button>
              ))}
            </div>
            {visible.map((t) => {
              const approval = pending.some((a) => a.threadId === t.threadId);
              const label = approval
                ? "승인 대기"
                : t.state === "review" && t.reason
                  ? reasons[t.reason]
                  : phase[t.state];
              return (
                <article className="work-item" key={t.threadId}>
                  <button className="work-open" onClick={() => void view(t)}>
                    <div>
                      <span className={"work-status " + (approval ? "review" : t.state)}>{label}</span>
                      <small>
                        {schedule[t.repeat]} · {t.runs}회 실행
                      </small>
                    </div>
                    <strong>{t.goal}</strong>
                    <small>
                      {t.state === "scheduled"
                        ? "다음 실행 " + time(t.dueAt)
                        : t.state === "paused"
                          ? "기존 예약 " + time(t.dueAt)
                          : time(t.updatedAt)}{" "}
                      · 대화와 진행 내역 보기 →
                    </small>
                  </button>
                  {t.state !== "done" && t.state !== "running" && !approval && (
                    <div className="work-actions">
                      {t.state === "scheduled" && (
                        <button onClick={() => void control(t, "pause")}>일시정지</button>
                      )}
                      {t.state === "paused" && t.dueAt > Date.now() && (
                        <button onClick={() => void control(t, "resume")}>예약 재개</button>
                      )}
                      {(t.state === "paused" || t.reason === "overdue") && (
                        <button onClick={() => void control(t, "now")}>지금 실행</button>
                      )}
                      {t.state === "review" && t.repeat !== "once" && (
                        <button onClick={() => void control(t, "next")}>다음 회차부터 재개</button>
                      )}
                      <button onClick={() => void control(t, "finish")}>
                        <CheckCircle2 size={14} />
                        종료
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
            {!visible.length && (
              <div className="work-empty">
                {filter === "open" ? (
                  <>
                    <strong>이렇게 시작해 보세요</strong>
                    {[
                      "내 PC 기기 목록 보여줘",
                      "지금 대기 중인 승인 요청을 정리해 줘",
                      "광화문 한정식집 찾아서 내일 저녁 7시 네 명 별실 되는지 전화로 물어봐 줘",
                    ].map((example) => (
                      <button
                        key={example}
                        onClick={() => {
                          setGoal(example);
                          field.current?.focus();
                        }}
                      >
                        {example}
                        <span>↗</span>
                      </button>
                    ))}
                  </>
                ) : filter === "review" ? (
                  "확인이 필요한 작업이 없어요."
                ) : (
                  "종료한 작업이 없어요."
                )}
              </div>
            )}
          </div>
          <div className="work-side">
            <h2>
              <Activity size={18} />
              Fin이 챙기는 일
            </h2>
            <button onClick={() => open("watchers")}>
              <BellRing />웹 감시 <b>{watching.length}개</b>
            </button>
            <button onClick={() => open("friends")}>
              <Users />
              일정 조율 <b>{meetings.length}건</b>
            </button>
            <button onClick={() => open("calls")}>
              <PhoneCall />
              진행 중인 전화 <b>{calls.length}건</b>
            </button>
            {state.calls.filter(c=>c.booking && c.status!=="awaiting_approval").slice(0,3).map(c=>(
              <button key={c.id} onClick={()=>open("calls")}>
                <DisplayedResult id={c.id} version={c.booking?.reference}>{bookingResult(c)}</DisplayedResult>
              </button>
            ))}
            {suggestions.map((s) => (
              <button className="work-signal" key={s.id} onClick={() => open("chat")}>
                <Sparkles />
                {s.title} →
              </button>
            ))}
            {upcoming.length > 0 && (
              <>
                <h2>
                  <Calendar />
                  다가오는 일정
                </h2>
                {upcoming.map((e) => (
                  <p key={e.startMs + e.summary}>
                    {time(e.startMs)}
                    <br />
                    {e.summary}
                  </p>
                ))}
              </>
            )}
            <small>
              작업별 대화에서 방향을 바꾸거나 결과를 확인하세요. 작업 종료는 기존 감시나 예약을 취소하지 않습니다.
            </small>
          </div>
        </div>
      </div>
    </section>
  );
}
