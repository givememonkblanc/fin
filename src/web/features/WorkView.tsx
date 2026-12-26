import { WorkBrief } from "./WorkBrief";
import { diningQuery } from "../../shared/places";
import { PlaceRun } from "./PlaceRun";
import { useRef, useState } from "react";
import type { Assignment, FinBootstrapState } from "../../shared/types";
import { DisplayedResult } from "../components/DisplayedResult";
import { apiFetch } from "../api";
import { bookingResultLabel, localeFor, useLang } from "../i18n";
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

const scheduleLabels = {
  en: { once: "Once", daily: "Every 24h", weekly: "Every 7d" },
  ko: { once: "한 번", daily: "24시간마다", weekly: "7일마다" },
};
const phaseLabels = {
  en: { scheduled: "Scheduled", running: "Running", paused: "Paused", review: "Needs review", done: "Done" },
  ko: { scheduled: "예약됨", running: "진행 중", paused: "일시정지", review: "확인 필요", done: "종료" },
};
const reasonLabels = {
  en: {
    reply: "Reply received",
    input: "Input needed",
    error: "Outcome unconfirmed",
    interrupted: "Interrupted · review outcome",
    overdue: "Past due time",
    approval: "Check progress",
  },
  ko: {
    reply: "응답 도착",
    input: "추가 답변 필요",
    error: "결과 미확인",
    interrupted: "실행 중단 · 결과 확인",
    overdue: "예약 시각 지남",
    approval: "진행 내역 확인",
  },
};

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
  const { lang, t } = useLang();
  const loc = localeFor(lang);
  const schedule = scheduleLabels[lang];
  const phase = phaseLabels[lang];
  const reasons = reasonLabels[lang];
  const time = (at: number) =>
    new Date(at).toLocaleString(loc, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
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
  const needsReview = (task: Assignment) =>
    task.state !== "done" && (task.state === "review" || pending.some((a) => a.threadId === task.threadId));
  const visible = tasks
    .filter((task) =>
      filter === "done" ? task.state === "done" : filter === "review" ? needsReview(task) : task.state !== "done",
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
      if (later && (!dueAt || dueAt <= Date.now())) {
        throw Error(t("Choose a future time for this task.", "앞으로 실행할 시각을 지정하세요."));
      }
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
  const current = tasks.find(task=>task.threadId===focus);
  if(current && !brief) return <PlaceRun state={state} task={current} close={()=>focusTask("")} chat={()=>void onThread(current.threadId)} refresh={refresh}/>;
  if(brief) return <WorkBrief state={state} close={()=>{focusTask("");setBrief(false)}} refresh={refresh} watch={()=>open("watchers")} view={async task=>{setBrief(false);await view(task)}} openThread={onThread}/>;
  const headings = {
    open: t("Active", "맡긴 일"),
    review: t("Needs review", "확인 필요"),
    done: t("Completed", "종료한 일"),
  } as const;
  const examples =
    lang === "ko"
      ? [
          "내 PC 기기 목록 보여줘",
          "지금 대기 중인 승인 요청을 정리해 줘",
          "광화문 한정식집 찾아서 내일 저녁 7시 네 명 별실 되는지 전화로 물어봐 줘",
        ]
      : [
          "List my connected PC devices",
          "Summarize any pending approval requests",
          "Check next week's schedule for overlapping events",
        ];
  return (
    <section className="work-scroll" aria-label={t("Tasks", "맡긴 일")}>
      <div className="work-page">
        <div className="work-intro">
          <FinMascot theme={theme} mood={mood} size={82} />
          <div>
            <small>
              {new Date().toLocaleDateString(loc, { month: "long", day: "numeric", weekday: "long" })}
            </small>
            <h1>{t("What should Fin handle?", "무엇을 맡겨 볼까요?")}</h1>
          </div>
          <button className="brief-link" onClick={()=>setBrief(true)}>{t("Briefing ↗", "브리핑 ↗")}</button>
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
            aria-label={t("Task goal", "맡길 일")}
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
            placeholder={t("Describe the outcome you want and any constraints to follow.", "원하는 결과와 꼭 지켜야 할 조건을 적어 주세요.")}
          />
          <div className="work-controls">
            <label>
              <Calendar size={15} />
              <select
                aria-label={t("When to run", "실행 시점")}
                disabled={busy}
                value={later ? "later" : "now"}
                onChange={(e) => setLater(e.target.value === "later")}
              >
                <option value="now">{t("Now", "지금")}</option>
                <option value="later">{t("Schedule", "예약")}</option>
              </select>
            </label>
            <label>
              <select
                aria-label={t("Repeat", "반복")}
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
              {busy ? t("Saving", "등록 중") : later ? t("Schedule", "예약하기") : t("Delegate", "맡기기")}
              <ArrowUp size={16} />
            </button>
          </div>
          {later && (
            <input
              className="fin-input"
              type="datetime-local"
              aria-label={t("Scheduled time", "예약 시각")}
              required
              value={date}
              disabled={busy}
              onChange={(e) => setDate(e.target.value)}
            />
          )}
          {(later || repeat !== "once") && (
            <p>
              {t(
                `Runs ${schedule[repeat].toLowerCase()} while the Fin server is running. Model usage costs may apply, and Fin waits for approval before side effects.`,
                `Fin 서버가 켜져 있을 때 위 요청을 ${schedule[repeat]} 실행합니다. 모델 비용이 발생할 수 있으며 승인이 필요한 단계에서 기다립니다.`,
              )}
            </p>
          )}
        </form>
        {error && <div role="alert">{error}</div>}
        {!state.assignments && <div role="alert">{t("Restart Fin with a newer server build to use scheduled tasks.", "작업 예약을 사용하려면 Fin 서버를 새 버전으로 시작하세요.")}</div>}
        <div className="work-grid">
          <div>
            {(pending.length > 0 || state.browser.takeoverMode) && (
              <section className="work-decisions">
                <h2>
                  <ShieldCheck size={17} />
                  {t("Needs your decision", "결정이 필요해요")}
                </h2>
                {state.browser.takeoverMode && (
                  <button onClick={() => open("live")}>
                    {t("Takeover requested", "직접 조작 요청")} <b>{t("Open Live →", "라이브 보기 →")}</b>
                  </button>
                )}
                {pending.map((a) => (
                  <button key={a.id} onClick={() => void onThread(a.threadId)}>
                    <span>{a.title}<br/><small>{a.summary}</small></span>
                    <b>{t("Review approval →", "승인 요청 보기 →")}</b>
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
            {visible.map((task) => {
              const approval = pending.some((a) => a.threadId === task.threadId);
              const label = approval
                ? t("Awaiting approval", "승인 대기")
                : task.state === "review" && task.reason
                  ? reasons[task.reason]
                  : phase[task.state];
              return (
                <article className="work-item" key={task.threadId}>
                  <button className="work-open" onClick={() => void view(task)}>
                    <div>
                      <span className={"work-status " + (approval ? "review" : task.state)}>{label}</span>
                      <small>
                        {schedule[task.repeat]} · {t(`${task.runs} ${task.runs === 1 ? "run" : "runs"}`, `${task.runs}회 실행`)}
                      </small>
                    </div>
                    <strong>{task.goal}</strong>
                    <small>
                      {task.state === "scheduled"
                        ? t("Next run ", "다음 실행 ") + time(task.dueAt)
                        : task.state === "paused"
                          ? t("Previously scheduled ", "기존 예약 ") + time(task.dueAt)
                          : time(task.updatedAt)}{" "}
                      · {t("Open chat & progress →", "대화와 진행 내역 보기 →")}
                    </small>
                  </button>
                  {task.state !== "done" && task.state !== "running" && !approval && (
                    <div className="work-actions">
                      {task.state === "scheduled" && (
                        <button onClick={() => void control(task, "pause")}>{t("Pause", "일시정지")}</button>
                      )}
                      {task.state === "paused" && task.dueAt > Date.now() && (
                        <button onClick={() => void control(task, "resume")}>{t("Resume", "예약 재개")}</button>
                      )}
                      {(task.state === "paused" || task.reason === "overdue") && (
                        <button onClick={() => void control(task, "now")}>{t("Run now", "지금 실행")}</button>
                      )}
                      {task.state === "review" && task.repeat !== "once" && (
                        <button onClick={() => void control(task, "next")}>{t("Resume next cycle", "다음 회차부터 재개")}</button>
                      )}
                      <button onClick={() => void control(task, "finish")}>
                        <CheckCircle2 size={14} />
                        {t("Finish", "종료")}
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
                    <strong>{t("Try starting with", "이렇게 시작해 보세요")}</strong>
                    {examples.map((example) => (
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
                  t("No tasks need review.", "확인이 필요한 작업이 없어요.")
                ) : (
                  t("No completed tasks yet.", "종료한 작업이 없어요.")
                )}
              </div>
            )}
          </div>
          <div className="work-side">
            <h2>
              <Activity size={18} />
              {t("Fin is tracking", "Fin이 챙기는 일")}
            </h2>
            <button onClick={() => open("watchers")}>
              <BellRing />{t("Watchers", "웹 감시")} <b>{t(String(watching.length), `${watching.length}개`)}</b>
            </button>
            <button onClick={() => open("friends")}>
              <Users />
              {t("Scheduling", "일정 조율")} <b>{t(String(meetings.length), `${meetings.length}건`)}</b>
            </button>
            <button onClick={() => open("calls")}>
              <PhoneCall />
              {t("Active calls", "진행 중인 전화")} <b>{t(String(calls.length), `${calls.length}건`)}</b>
            </button>
            {state.calls.filter(c=>c.booking && c.status!=="awaiting_approval").slice(0,3).map(c=>(
              <button key={c.id} onClick={()=>open("calls")}>
                <DisplayedResult id={c.id} version={c.booking?.reference}>{bookingResultLabel(c, lang)}</DisplayedResult>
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
                  {t("Upcoming events", "다가오는 일정")}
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
              {t(
                "Open a task's chat to steer it or inspect outcomes. Finishing a task does not cancel existing watchers or bookings.",
                "작업별 대화에서 방향을 바꾸거나 결과를 확인하세요. 작업 종료는 기존 감시나 예약을 취소하지 않습니다.",
              )}
            </small>
          </div>
        </div>
      </div>
    </section>
  );
}
