import { useState } from "react";
import { type Assignment, type FinBootstrapState, callStatusLabels } from "../../shared/types";
import { diningQuery, searchUrl } from "../../shared/places";
import { apiFetch } from "../api";
import { useAction } from "../useAction";
import { ArrowLeft, CheckCircle2, Globe, PhoneCall, ShieldCheck, Sparkles } from "../components/Icons";
import "../styles/place-run.css";

interface Props {
  state: FinBootstrapState;
  task: Assignment;
  close: () => void;
  chat: () => void;
  refresh: () => Promise<void>;
}

export function PlaceRun({ state, task, close, chat, refresh }: Props) {
  const [busy, setBusy] = useState(false);
  const { error, run } = useAction();
  const messages = state.messages[task.threadId] ?? [];
  const msg = [...messages]
    .reverse()
    .find((m) => m.role === "assistant" && m.steps?.some((s) => s.tool === "place_search"));
  const step = msg?.steps?.find((s) => s.tool === "place_search");
  const places = step?.places;
  const first = places?.choices[0];
  const query = places?.query ?? diningQuery(task.goal) ?? "";
  const approval = state.approvals.find((a) => a.id === msg?.approvalId && a.threadId === task.threadId);
  const call = state.calls.find((c) => c.approvalId === msg?.approvalId && msg?.approvalId);
  const pending = approval?.status === "pending" && call?.status === "awaiting_approval";
  const live = call?.status === "dialing" || call?.status === "in_progress";
  const done = call?.status === "completed";
  const reading = (!step && task.state === "running") || step?.status === "running";
  const simulated = call?.mode === "simulator";
  const resolve = (decision: "approved" | "rejected") =>
    void run(async () => {
      if (!pending || !approval || busy) return;
      setBusy(true);
      try {
        await apiFetch("/api/approvals/" + encodeURIComponent(approval.id) + "/resolve", {
          method: "POST",
          body: JSON.stringify({ decision }),
        });
        await refresh();
      } finally {
        setBusy(false);
      }
    });
  const stop = () =>
    void run(async () => {
      if (!call || !live || busy) return;
      setBusy(true);
      try {
        await apiFetch("/api/calls/" + encodeURIComponent(call.id) + "/hangup", { method: "POST" });
        await refresh();
      } finally {
        setBusy(false);
      }
    });
  const lines = call?.transcript.filter((l) => l.speaker !== "system").slice(-3) ?? [];
  const compareOnly = !call && !/전화|통화|문의|연락해|물어봐/.test(task.goal);
  const title =
    compareOnly && first
      ? "이곳을 추천해요"
      : reading
        ? "식당을 찾고 있어요"
        : pending
          ? "한 곳을 골랐어요"
          : live
            ? "Fin이 문의 중이에요"
            : done && simulated && call?.inquiry
              ? `모의 결과 · ${call.inquiry.partySize}명 ${call.inquiry.seating} 이용 가능`
              : done
                ? "통화를 마쳤어요"
                : first
                  ? "검색 결과를 정리했어요"
                  : "검색 결과를 확인해 주세요";
  return (
    <section className="work-scroll" aria-label="식당 검색과 문의">
      <div className="place-run">
        <div className="place-top">
          <button onClick={close}>
            <ArrowLeft /> 맡긴 일
          </button>
          <button onClick={chat}>대화 내역 ↗</button>
        </div>
        <h1 aria-live="polite">{title}</h1>
        <p className="place-goal">{task.goal}</p>
        <div className="place-steps">
          {(compareOnly
            ? ["인터넷 검색", "조건 확인", "후보 비교"]
            : ["인터넷 검색", "후보 비교", "전화 문의", "결과 정리"]
          ).map((text, i) => {
            const index = reading ? 0 : compareOnly && first ? 3 : !call ? 1 : done ? 4 : 2;
            return (
              <span key={i} className={i < index ? "ready" : i === index ? "current" : ""}>
                {i < index ? <CheckCircle2 size={17} /> : <b>{i + 1}</b>}
                {text}
              </span>
            );
          })}
        </div>
        <div className="place-columns">
          <article className="place-results">
            <header>
              <Globe size={19} /> {query}
              <a href={searchUrl(query)} target="_blank" rel="noreferrer">
                네이버 검색 ↗
              </a>
            </header>
            {reading ? (
              <div className="place-loading" role="status">
                네이버에서 매장 정보와 방문자 리뷰를 확인하고 있어요…
              </div>
            ) : !places?.total ? (
              <p>{msg?.content || "조회 결과가 없습니다. 대화 내역을 확인해 주세요."}</p>
            ) : (
              <>
                <p>
                  {places.compared ?? places.total}곳 비교 · {places.total}곳 일치 · 방문자 리뷰순
                </p>
                {places.choices.map((p, index) => (
                  <a
                    key={p.id}
                    href={"https://m.place.naver.com/restaurant/" + p.id + "/home"}
                    target="_blank"
                    rel="noreferrer"
                    className="place-row"
                  >
                    <div className="place-picture">
                      {p.name[0]}
                      {p.photo && (
                        <img
                          src={p.photo}
                          referrerPolicy="no-referrer"
                          alt=""
                          onError={(e) => (e.currentTarget.hidden = true)}
                        />
                      )}
                    </div>
                    <div>
                      <strong>{p.name} ↗</strong>
                      <small>
                        {p.category} · {p.address.split(" ").slice(0, 3).join(" ")}
                      </small>
                      <div className="place-count">
                        <span>
                          <i style={{ width: (100 * p.reviews) / Math.max(1, first?.reviews ?? 1) + "%" }} />
                        </span>{" "}
                        {p.reviews ? p.reviews.toLocaleString("ko-KR") + "건" : "집계 없음"}
                      </div>
                    </div>
                    {index === 0 && call && <em>문의 대상</em>}
                  </a>
                ))}
                <footer>
                  네이버 플레이스 ·{" "}
                  {new Date(places.checkedAt).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" })}{" "}
                  조회
                </footer>
              </>
            )}
          </article>
          {compareOnly ? (
            first &&
            places && (
              <article className="place-contact place-best">
                <header>
                  <Sparkles size={18} /> 방문자 리뷰 {first.reviews.toLocaleString("ko-KR")}건
                </header>
                <h2>{first.name}</h2>
                {places.criteria?.length ? (
                  <div className="place-details">
                    {places.criteria.map((c) => (
                      <span key={c}>✓ {c}</span>
                    ))}
                  </div>
                ) : null}
                <p>{first.address}</p>
              </article>
            )
          ) : (
            <article className="place-contact">
              {!call ? (
                <>
                  <header>
                    <Sparkles /> {reading ? "후보 비교 준비 중" : "검색 결과"}
                  </header>
                  {reading ? (
                    <p>검색 결과에서 광고를 제외하고 방문자 리뷰 수를 비교합니다.</p>
                  ) : (
                    <p>{first ? msg?.content : "발신 요청을 만들지 않았습니다."}</p>
                  )}
                </>
              ) : (
                <>
                  <header>
                    <PhoneCall size={18} />{" "}
                    {simulated
                      ? "모의 전화"
                      : call.mode === "katcloud"
                        ? "KAT Cloud · 실제 전화"
                        : "Twilio · 실제 전화"}
                    <span>{callStatusLabels[call.status]}</span>
                  </header>
                  <h2>{call.calleeName}</h2>
                  <div className="place-number">{call.phoneNumber}</div>
                  {call.inquiry && (
                    <div className="place-details">
                      <span>{call.inquiry.slot.slice(5, 16).replace("-", "/")}</span>
                      <span>{call.inquiry.partySize}명</span>
                      <span>{call.inquiry.seating}</span>
                    </div>
                  )}
                  {pending && (
                    <>
                      {first && first.reviews > 0 && places && (
                        <p className="place-why">후보 {places.total}곳 중 방문자 리뷰가 가장 많아요.</p>
                      )}
                      <p className="place-scope">
                        <ShieldCheck size={18} />
                        가능 여부만 물어보고 예약하지 않아요.
                      </p>
                      <div className="place-buttons">
                        <button disabled={busy} onClick={() => resolve("rejected")}>
                          취소
                        </button>
                        <button disabled={busy} onClick={() => resolve("approved")}>
                          <PhoneCall size={17} /> {simulated ? "모의 전화 승인" : "실제 발신 승인"}
                        </button>
                      </div>
                    </>
                  )}
                  {(live || done) && (
                    <div className="place-dialogue" role="log">
                      {lines.map((l, i) => (
                        <p key={i} className={l.speaker}>
                          <b>{l.speaker === "fin" ? "Fin" : simulated ? "모의 상대" : "상대"}</b> {l.text}
                        </p>
                      ))}
                    </div>
                  )}
                  {live && (
                    <button
                      className="place-end"
                      disabled={busy || (!call.providerSid && !simulated)}
                      onClick={stop}
                    >
                      통화 종료
                    </button>
                  )}
                  {call.summary && <div className="place-outcome">{call.summary}</div>}
                  {approval?.resolutionNote && <p>{approval.resolutionNote}</p>}
                  {simulated && <footer>시뮬레이션 · 실제 매장에 전화하지 않습니다.</footer>}
                </>
              )}
              {error && <p role="alert">{error}</p>}
            </article>
          )}
        </div>
      </div>
    </section>
  );
}
