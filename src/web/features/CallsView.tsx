import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Lock, MessageCircle, PhoneCall, Plus } from "../components/Icons";
import type { ApprovalRequest, PhoneCallRecord, PublicVault } from "../../shared/types";
import { useAction } from "../useAction";
import { callError } from "../../shared/validation";
import { DisplayedResult } from "../components/DisplayedResult";
import { apiFetch } from "../api";
import { PhoneSettings } from "./PhoneSettings";
import { callStatusLabel, localeFor, useLang } from "../i18n";
import "../styles/phone.css";

interface CallsViewProps {
  threadId: string;
  calls: PhoneCallRecord[];
  approvals: ApprovalRequest[];
  vault: PublicVault;
  onRefresh: () => Promise<void>;
}

const active = (c: PhoneCallRecord) => c.status === "in_progress" || c.status === "dialing";
const carrierLabels = {
  en: { katcloud: "KAT Cloud · Real call", twilio: "Twilio · Real call", simulator: "Simulated call" },
  ko: { katcloud: "KAT Cloud · 실제 전화", twilio: "Twilio · 실제 전화", simulator: "모의 전화" },
};
const keys = ["", "", "ABC", "DEF", "GHI", "JKL", "MNO", "PQRS", "TUV", "WXYZ"];

function Clock({ call }: { call: PhoneCallRecord }) {
  const { lang, t } = useLang();
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (call.status !== "in_progress") return;
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [call.status]);
  if (call.status !== "in_progress") return <>{callStatusLabel(call.status, lang)}</>;
  const start = call.transcript.find((l) => l.speaker !== "system" || l.text === "통화 중")?.ts ?? now;
  const secs = Math.max(0, Math.floor((now - start) / 1000));
  return (
    <>
      {t("In progress", "통화 중")} · {[Math.floor(secs / 60), secs % 60].map((n) => String(n).padStart(2, "0")).join(":")}
    </>
  );
}

export function CallsView({ threadId, calls, approvals, vault, onRefresh }: CallsViewProps) {
  const { lang, t } = useLang();
  const carrier = carrierLabels[lang];
  const date = new Intl.DateTimeFormat(localeFor(lang), {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const [view, show] = useState(
    () =>
      calls.find(active)?.id ??
      calls.find((c) => c.status === "awaiting_approval")?.id ??
      calls[0]?.id ??
      "new",
  );
  const [phoneNumber, number] = useState("");
  const [calleeName, name] = useState("");
  const [goal, setGoal] = useState("");
  const [inquiryOnly, inquiry] = useState(false);
  const [slot, time] = useState("");
  const [partySize, size] = useState("");
  const [seating, seat] = useState("");
  const [busy, setBusy] = useState(false);
  const [captions, toggle] = useState(true);
  const [ending, end] = useState("");
  const { error, run } = useAction();
  const c = calls.find((item) => item.id === view);
  const appr = c && approvals.find((a) => a.id === c.approvalId);
  const transcript = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
  }, [view, c?.transcript.length, captions]);
  const mode =
    vault.phoneProvider === "auto"
      ? vault.twilioAccountSid.trim() && vault.configured.twilioAuthToken && vault.twilioFromNumber.trim()
        ? "twilio"
        : "simulator"
      : vault.phoneProvider;
  const act = (action: () => Promise<void>) =>
    void run(async () => {
      setBusy(true);
      try {
        await action();
        await onRefresh();
      } finally {
        setBusy(false);
      }
    });
  const request = async () => {
    const invalid = callError(calleeName, phoneNumber, inquiryOnly ? "좌석 문의" : goal, lang);
    if (invalid) throw new Error(invalid);
    if (inquiryOnly && !seating.trim()) throw new Error(t("Enter a seating preference.", "좌석 조건을 입력해 주세요."));
    const result = await apiFetch<{ call: PhoneCallRecord }>("/api/calls", {
      method: "POST",
      body: JSON.stringify({
        calleeName,
        phoneNumber,
        threadId,
        ...(inquiryOnly
          ? { slot: slot.replace("T", " ") + " KST", partySize: Number(partySize), seating }
          : { goal }),
      }),
    });
    show(result.call.id);
    toggle(true);
    number("");
    name("");
    setGoal("");
    inquiry(false);
    time("");
    size("");
    seat("");
  };
  const resolve = (decision: "approved" | "rejected") =>
    act(async () => {
      await apiFetch(`/api/approvals/${encodeURIComponent(appr!.id)}/resolve`, {
        method: "POST",
        body: JSON.stringify({ decision }),
      });
    });
  const back = (
    <button className="phone-back" onClick={() => show("list")}>
      <ArrowLeft />
      {t("Recent calls", "최근 통화")}
    </button>
  );
  return (
    <div className="fin-content phone-page">
      <div className={"phone-shell " + (view === "list" ? "show-list" : "")}>
        <aside className="phone-recent">
          <h2>
            {t("Calls", "전화")}
            <button onClick={() => show("settings")} aria-label={t("Phone provider settings", "전화 연결 설정")}>
              <Lock size={18} />
            </button>
          </h2>
          <button className={"phone-new " + (view === "new" ? "chosen" : "")} onClick={() => show("new")}>
            <Plus size={19} />{t("New call", "새 전화")}
          </button>
          <h3>{t("Recent calls", "최근 통화")}</h3>
          {!calls.length && <p>{t("No call history yet.", "아직 통화 기록이 없습니다.")}</p>}
          {calls.map((item) => (
            <button
              key={item.id}
              className={"phone-row " + (item === c ? "chosen" : "")}
              onClick={() => {
                show(item.id);
                toggle(true);
              }}
            >
              <span className="phone-initial">{Array.from(item.calleeName)[0]}</span>
              <span>
                <b>{item.calleeName}</b>
                <small>
                  {callStatusLabel(item.status, lang)} · {item.mode === "simulator" ? t("Simulated", "모의") : t("Real", "실제")}
                </small>
                <small>{date.format(item.createdAt)}</small>
              </span>
            </button>
          ))}
          <button className="phone-setup" onClick={() => show("settings")}>
            <Lock size={14} />
            {t("KAT Cloud settings", "KAT Cloud 설정")}
          </button>
        </aside>
        <section className="phone-pane">
          {back}
          {error && <div role="alert">{error}</div>}
          {view === "settings" ? (
            <PhoneSettings vault={vault} onRefresh={onRefresh} />
          ) : !c ? (
            <form
              className="phone-dial"
              onSubmit={(e) => {
                e.preventDefault();
                act(request);
              }}
            >
              <div className="phone-keypad">
                <span className="fin-pill brand">{carrier[mode]}</span>
                <input
                  type="tel"
                  aria-label={t("Phone number", "전화번호")}
                  placeholder={t("Enter phone number", "전화번호 입력")}
                  value={phoneNumber}
                  onChange={(e) => number(e.target.value)}
                />
                <div className="phone-keys">
                  {["1", "2", "3", "4", "5", "6", "7", "8", "9", "+", "0", "⌫"].map((k) => (
                    <button
                      type="button"
                      key={k}
                      aria-label={k === "⌫" ? t("Backspace", "한 자리 지우기") : k}
                      onClick={() => number((prev) => (k === "⌫" ? prev.slice(0, -1) : prev + k))}
                    >
                      {k}
                      <small>{keys[Number(k)]}</small>
                    </button>
                  ))}
                </div>
              </div>
              <div className="phone-brief">
                <h2>{t("Hand Fin a call", "Fin에게 전화 맡기기")}</h2>
                <label>
                  {t("Recipient", "상대방")}
                  <input
                    className="fin-input"
                    required
                    placeholder={t("Name or venue", "이름 또는 매장명")}
                    value={calleeName}
                    onChange={(e) => name(e.target.value)}
                  />
                </label>
                <label className="phone-check">
                  <input type="checkbox" checked={inquiryOnly} onChange={(e) => inquiry(e.target.checked)} />
                  {t("Check seat availability only · No booking", "좌석 가능 여부만 문의 · 예약 금지")}
                </label>
                {inquiryOnly ? (
                  <>
                    <label>
                      {t("Date & time (KST)", "한국 시각 (KST)")}
                      <input
                        className="fin-input"
                        required
                        type="datetime-local"
                        value={slot}
                        onChange={(e) => time(e.target.value)}
                      />
                    </label>
                    <label>
                      {t("Party size", "인원")}
                      <input
                        className="fin-input"
                        required
                        type="number"
                        min="1"
                        step="1"
                        value={partySize}
                        onChange={(e) => size(e.target.value)}
                      />
                    </label>
                    <label>
                      {t("Seating", "좌석 조건")}
                      <input
                        className="fin-input"
                        required
                        placeholder={t("e.g. Window table", "예) 창가석")}
                        value={seating}
                        onChange={(e) => seat(e.target.value)}
                      />
                    </label>
                  </>
                ) : (
                  <label>
                    {t("Call goal", "통화 목적")}
                    <textarea
                      className="fin-input"
                      rows={4}
                      required
                      placeholder={t("Describe what Fin should ask on your behalf.", "대신 물어볼 내용을 적어 주세요.")}
                      value={goal}
                      onChange={(e) => setGoal(e.target.value)}
                    />
                  </label>
                )}
                <button type="submit" className="phone-request" disabled={busy}>
                  <PhoneCall size={18} />
                  {t("Request call approval", "발신 승인 요청")}
                </button>
                <small>{t("Fin only dials after you review and approve the recipient and goal.", "상대방과 목적을 확인하고 승인해야 연결됩니다.")}</small>
              </div>
            </form>
          ) : (
            <div className={"phone-stage " + (active(c) ? "is-live" : "")}>
              <div className="phone-state">
                <span>{carrier[c.mode]}</span>
                {c.inquiry && <span>{t("Inquiry only", "문의 전용")}</span>}
              </div>
              <div className="phone-avatar">{Array.from(c.calleeName)[0]}</div>
              <h1>{c.calleeName}</h1>
              <div className="phone-number">{c.phoneNumber}</div>
              <div className="phone-duration" role="status">
                <Clock key={c.id} call={c} />
              </div>
              <p className="phone-task">
                {c.inquiry && lang === "en"
                  ? `Check ${c.inquiry.seating} availability for ${c.inquiry.partySize} ${c.inquiry.partySize === 1 ? "guest" : "guests"} on ${c.inquiry.slot} (inquiry only, no booking)`
                  : c.goal}
              </p>
              {captions && (
                <div ref={transcript} className="phone-lines" role="log">
                  {c.transcript
                    .filter((l) => l.speaker !== "system")
                    .map((line, i) => (
                      <div key={i} className={"phone-line " + line.speaker}>
                        <b>{line.speaker === "fin" ? "Fin" : c.calleeName}</b> {line.text}
                      </div>
                    ))}
                  {active(c) && c.mode === "katcloud" && (
                    <small>{t("Check the KAT Cloud call log for full audio and transcripts.", "대화 내용은 KAT Cloud 통화 기록에서 확인하세요.")}</small>
                  )}
                </div>
              )}
              {c.booking && (
                <div>
                  {c.booking.slot} · {t(`${c.booking.partySize} guests`, `${c.booking.partySize}명`)} ·{" "}
                  {c.mode === "simulator" ? (
                    t("Simulated booking", "모의 예약")
                  ) : c.booking.reference ? (
                    <DisplayedResult id={c.id} version={c.booking.reference}>
                      {t(`Confirmation #${c.booking.reference}`, `확인번호 ${c.booking.reference}`)}
                    </DisplayedResult>
                  ) : c.status === "rejected" ? (
                    t("Call canceled · schedule kept", "발신 취소 · 약속 유지")
                  ) : (
                    t("Booking unconfirmed", "예약 미확인")
                  )}
                </div>
              )}
              {appr?.resolutionNote && <div>{appr.resolutionNote}</div>}
              {c.summary && (
                <div className="phone-summary">
                  <DisplayedResult
                    id={c.id}
                    version={
                      c.mode !== "simulator" && c.status === "completed" && !c.booking ? c.endedAt : undefined
                    }
                  >
                    {c.summary}
                  </DisplayedResult>
                </div>
              )}
              <div className="phone-controls">
                {appr?.status === "pending" && c.status === "awaiting_approval" ? (
                  <>
                    <button disabled={busy} onClick={() => resolve("rejected")}>
                      <span className="hang">
                        <PhoneCall size={25} />
                      </span>
                      {t("Cancel", "취소")}
                    </button>
                    <button disabled={busy} onClick={() => resolve("approved")}>
                      <span className="answer">
                        <PhoneCall size={25} />
                      </span>
                      {t("Approve call", "발신 승인")}
                    </button>
                  </>
                ) : (
                  <>
                    {c.mode !== "katcloud" && (active(c) || c.transcript.some((l) => l.speaker !== "system")) && (
                      <button aria-pressed={captions} onClick={() => toggle(!captions)}>
                        <span>
                          <MessageCircle size={23} />
                        </span>
                        {captions ? t("Hide captions", "자막 숨기기") : t("Show captions", "자막 보기")}
                      </button>
                    )}
                    {active(c) ? (
                      <button
                        disabled={busy || (!c.providerSid && c.mode !== "simulator")}
                        onClick={() =>
                          act(async () => {
                            await apiFetch(`/api/calls/${encodeURIComponent(c.id)}/hangup`, { method: "POST" });
                            end(c.id);
                          })
                        }
                      >
                        <span className="hang">
                          <PhoneCall size={25} />
                        </span>
                        {ending === c.id ? t("Ending...", "종료 요청 중") : t("End call", "통화 종료")}
                      </button>
                    ) : (
                      <button
                        onClick={() => {
                          number(c.phoneNumber);
                          name(c.calleeName);
                          show("new");
                        }}
                      >
                        <span className="answer">
                          <PhoneCall size={24} />
                        </span>
                        {t("New call", "새 전화")}
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
