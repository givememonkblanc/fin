import { useState } from "react";
import type { FinBootstrapState, Assignment } from "../../shared/types";
import { calendarFile, firstConflict } from "../../shared/agenda";
import {
  ArrowLeft,
  ArrowDown,
  Globe,
  Users,
  BellRing,
  CalendarCheck,
  RefreshCw,
  Sparkles,
} from "../components/Icons";
import { apiFetch } from "../api";
import { useAction } from "../useAction";
import { localeFor, useLang } from "../i18n";
import "../styles/work-brief.css";

type Props = {
  state: FinBootstrapState;
  refresh: () => Promise<void>;
  close?: () => void;
  view?: (t: Assignment) => Promise<void>;
  watch: () => void;
  inline?: boolean;
  askAbout?: (watcher: FinBootstrapState["watchers"][number]) => void;
  openThread: (id: string) => void;
};
export function WorkBrief({ state, refresh, close, view, watch, inline, askAbout, openThread }: Props) {
  const { lang, t } = useLang();
  const loc = localeFor(lang);
  const clock = (ms: number) =>
    new Date(ms).toLocaleTimeString(loc, { hour: "2-digit", minute: "2-digit", hour12: false });
  const day = (ms: number) =>
    new Date(ms).toLocaleDateString(loc, { month: "long", day: "numeric", weekday: "short" });
  const [busy, setBusy] = useState(false);
  const { run, error } = useAction();
  const meeting =
    state.a2aSessions.find((m) => m.status === "awaiting_approval") ??
    state.a2aSessions.find((m) => m.status === "confirmed");
  const approval = state.approvals.find(
    (a) => a.id === meeting?.approvalId && a.category === "a2a_plan" && a.status === "pending",
  );
  const file = meeting && calendarFile(meeting);
  const watcher = state.watchers.find((w) => w.lastStatus === "triggered") ?? state.watchers.find((w) => w.enabled);
  const routine = state.assignments
    ?.filter((item) => item.repeat !== "once" && item.state === "scheduled")
    .sort((a, b) => a.dueAt - b.dueAt)[0];
  const conflict = firstConflict(state.briefing?.upcomingEvents ?? []);
  const search = inline
    ? undefined
    : Object.values(state.messages)
        .flat()
        .sort((a, b) => b.createdAt - a.createdAt)
        .flatMap(
          (m) =>
            m.steps?.flatMap((s) =>
              s.places?.choices.length ? [{ threadId: m.threadId, places: s.places }] : [],
            ) ?? [],
        )[0];
  const approve = () =>
    void run(async () => {
      if (!approval || busy) return;
      setBusy(true);
      try {
        await apiFetch("/api/approvals/" + encodeURIComponent(approval.id) + "/resolve", {
          method: "POST",
          body: JSON.stringify({ decision: "approved" }),
        });
        await refresh();
      } finally {
        setBusy(false);
      }
    });
  const triggered = watcher?.lastStatus === "triggered";
  const cards = (
    <>
      {!inline && (
        <>
          <button className="brief-back" onClick={close}>
            <ArrowLeft size={17} />
            {t("Tasks", "맡긴 일")}
          </button>
          <h1>
            {t("Fin Briefing", "Fin 브리핑")} <small>{day(Date.now())}</small>
          </h1>
        </>
      )}
      <div className="brief-grid">
        {search && (
          <article className="brief-place">
            <header>
              <Globe />
              {t("Search results", "검색 결과")}<span>{t("Naver", "네이버")}</span>
            </header>
            <h2>{search.places.choices[0].name}</h2>
            <p>
              {search.places.query} · {t(`${search.places.compared ?? search.places.total} compared`, `${search.places.compared ?? search.places.total}곳 비교`)}
            </p>
            <div>
              {search.places.criteria?.join(" · ") || t("By visitor reviews", "방문자 리뷰순")}
              <b>{t(`${search.places.total} matched`, `${search.places.total}곳 일치`)}</b>
            </div>
            <button onClick={() => openThread(search.threadId)}>{t("Compare candidates ↗", "후보 비교 보기 ↗")}</button>
          </article>
        )}
        {!inline && meeting && (
          <article className="brief-meet">
            <header>
              <Users />
              {t("Scheduling", "약속 조율")}
              <span>
                {meeting.status === "confirmed"
                  ? t("Both approved", "양쪽 승인 완료")
                  : approval
                    ? t("Approval needed", "승인 요청")
                    : t("Awaiting friend", "상대 승인 대기")}
              </span>
            </header>
            <h2>{meeting.topic}</h2>
            <p>
              {t(`With ${meeting.peerName} at ${meeting.proposedVenue}`, `${meeting.peerName}님과 ${meeting.proposedVenue}`)}
            </p>
            <div>{meeting.proposedSlot}</div>
            {approval && !approval.details.booking ? (
              <button disabled={busy} onClick={approve}>
                {t("Approve this schedule", "이 약속 승인하기")}
              </button>
            ) : (
              <footer>
                {meeting.status === "confirmed"
                  ? t("Confirmed by both sides.", "두 사람의 약속이 확정됐어요.")
                  : t("Confirms once both sides approve.", "양쪽이 승인하면 확정돼요.")}
              </footer>
            )}
            {error && <p role="alert">{error}</p>}
          </article>
        )}
        {file && meeting && (
          <article className="brief-file">
            <header>
              <CalendarCheck />
              {t("Calendar", "캘린더")}<span>{t("File ready", "파일 준비 완료")}</span>
            </header>
            <h2>{meeting.topic}</h2>
            <p>{meeting.proposedSlot}</p>
            <div>
              <CalendarCheck size={19} /> Fin.ics <b>{t("1 event", "일정 1개")}</b>
            </div>
            <a href={"data:text/calendar;charset=utf-8," + encodeURIComponent(file)} download="Fin.ics">
              <ArrowDown size={17} />
              {t("Download .ics file", "일정 파일 받기")}
            </a>
          </article>
        )}
        {watcher && (!inline || triggered) && (
          <article className="brief-watch">
            <header>
              <BellRing />
              {t("Watcher", "변화 감지")}
              <span>
                {triggered
                  ? t("Matched", "조건 충족")
                  : watcher.lastStatus === "error"
                    ? t("Check failed", "확인 실패")
                    : t("Watching", "확인 중")}
              </span>
            </header>
            <h2>{watcher.name}</h2>
            <p>
              {watcher.kind === "keyword_absent"
                ? triggered
                  ? t(`"${watcher.targetValue}" is no longer on the page.`, `‘${watcher.targetValue}’ 문구가 사라졌어요.`)
                  : t(`Watching for "${watcher.targetValue}" to disappear.`, `‘${watcher.targetValue}’ 문구가 사라지면 알려드려요.`)
                : triggered
                  ? t("The watched condition matched.", "지정한 조건을 감지했어요.")
                  : t("Checking the page for changes.", "페이지 변화를 확인하고 있어요.")}
            </p>
            <div>
              {t(`Every ${watcher.intervalSec}s`, `${watcher.intervalSec}초 간격`)}
              <b>
                {watcher.lastCheckedAt
                  ? t(`Checked ${clock(watcher.lastCheckedAt)}`, `${clock(watcher.lastCheckedAt)} 확인`)
                  : t("Pending first check", "첫 확인 대기")}
              </b>
            </div>
            {askAbout && triggered && (
              <button onClick={() => askAbout(watcher)}>{t("Ask about this page", "이 페이지에 대해 묻기")}</button>
            )}
            <button onClick={watch}>{t("View watchers ↗", "감시 내역 보기 ↗")}</button>
          </article>
        )}
        {routine && (
          <article className="brief-routine">
            <header>
              <RefreshCw />
              {t("Recurring task", "반복 업무")}<span>{t("Scheduled", "예약됨")}</span>
            </header>
            <h2>{routine.goal}</h2>
            <p>
              {routine.repeat === "weekly"
                ? t(
                    `Every ${new Date(routine.dueAt).toLocaleDateString(loc, { weekday: "long" })}`,
                    `매주 ${new Date(routine.dueAt).toLocaleDateString("ko-KR", { weekday: "long" })}`,
                  )
                : t("Daily", "매일")}{" "}
              {clock(routine.dueAt)}
            </p>
            <div>
              {t("Next run", "다음 실행")}
              <b>
                {day(routine.dueAt)} {clock(routine.dueAt)}
              </b>
            </div>
            <button onClick={() => void run(async () => (view ? view(routine) : openThread(routine.threadId)))}>
              {t("View task history ↗", "작업 내역 보기 ↗")}
            </button>
          </article>
        )}
        {conflict && (
          <article className="brief-conflict">
            <header>
              <Sparkles />
              {t("Schedule suggestion", "일정 제안")}<span>{day(conflict.b.startMs)}</span>
            </header>
            <h2>{t(`Events overlap by ${conflict.minutes} min`, `일정이 ${conflict.minutes}분 겹쳐요`)}</h2>
            {[conflict.a, conflict.b].map((e, i) => (
              <div key={i}>
                {e.summary}
                <b>
                  {clock(e.startMs)} – {clock(e.endMs)}
                </b>
              </div>
            ))}
            <footer>
              {t(
                `Move "${conflict.b.summary}" to start at ${day(conflict.a.endMs)} ${clock(conflict.a.endMs)}?`,
                `‘${conflict.b.summary}’ 시작을 ${day(conflict.a.endMs)} ${clock(conflict.a.endMs)}로 미뤄 볼까요?`,
              )}
            </footer>
          </article>
        )}
        {!inline && !meeting && !watcher && !routine && !conflict && !search && (
          <p>{t("No briefing items yet.", "아직 브리핑에 표시할 활동이 없어요.")}</p>
        )}
      </div>
    </>
  );
  return inline ? (
    <div className="chat-updates">{cards}</div>
  ) : (
    <section className="work-scroll" aria-label={t("Briefing", "브리핑")}>
      <div className="brief-page">{cards}</div>
    </section>
  );
}
