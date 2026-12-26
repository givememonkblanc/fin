import React, { useState } from "react";
import { CalendarCheck, CheckCircle2, Copy, Trash2, UserPlus, Users, XCircle } from "../components/Icons";

import type { BookingPlan, PublicPeer, A2ASession, ApprovalRequest, WatcherItem } from "../../shared/types";
import { useAction } from "../useAction";
import { webUrl } from "../../shared/validation";
import { DisplayedResult } from "../components/DisplayedResult";
import { apiFetch } from "../api";
import { useLang } from "../i18n";

interface FriendsViewProps {
  threadId: string;
  selfCard: { name: string; endpointUrl: string; protocol: string };
  peers: PublicPeer[];
  sessions: A2ASession[];
  watcher?: WatcherItem;
  clearBooking: () => void;
  onShowCalls: () => void;
  approvals: ApprovalRequest[];
  onRefresh: () => Promise<void>;
}

export function FriendsView({
  threadId,
  selfCard,
  peers,
  sessions,
  watcher,
  clearBooking,
  onShowCalls,
  approvals,
  onRefresh,
}: FriendsViewProps) {
  const { lang, t } = useLang();
  const { error, run } = useAction();
  const [peerName, setPeerName] = useState("");
  const [group, setGroup] = useState("");
  const [editingGroup, setEditingGroup] = useState<{id:string; value:string} | null>(null);
  const [peerUrl, setPeerUrl] = useState("");
  const [sharedSecret, setSharedSecret] = useState("");
  const [changing, setChanging] = useState("");
  const [newKey, setNewKey] = useState("");
  const [venue, setVenue] = useState(watcher?.name || "");
  const [phone, setPhone] = useState("");
  const [party, setParty] = useState("2");
  const [contacts, setContacts] = useState<Record<string, string>>({});
  const [topic, setTopic] = useState(() => (lang === "ko" ? "이번 주 저녁 식사 약속" : "Dinner this week"));
  const addressRef = React.useRef<HTMLSpanElement>(null);
  const [copied, setCopied] = useState(false);
  const [busyPeer, setBusyPeer] = useState<string | null>(null);

  const approvalMap = new Map(approvals.map((a) => [a.id, a]));

  const addPeer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!peerName.trim() || !webUrl(peerUrl) || !sharedSecret.trim())
      throw new Error(t("Check the friend's name, http(s) server URL, and shared key.", "친구 이름, http(s) 서버 주소, 공유 키를 확인해 주세요."));
    await apiFetch("/api/a2a/peers", {
      method: "POST",
      body: JSON.stringify({ name: peerName.trim(), group: group.trim(), endpointUrl: peerUrl.trim(), sharedSecret: sharedSecret.trim() }),
    });
    setPeerName("");
    setGroup("");
    setPeerUrl("");
    setSharedSecret("");
    await onRefresh();
  };

  const addSelfTestPeer = async () => {
    await apiFetch("/api/a2a/peers", {
      method: "POST",
      body: JSON.stringify({
        name: selfCard.name,
        sharedSecret: Array.from(crypto.getRandomValues(new Uint8Array(24))).join("-"),
        endpointUrl: window.location.origin,
      }),
    });
    await onRefresh();
  };

  const startNegotiate = async (peerId: string) => {
    setBusyPeer(peerId);
    try {
      await apiFetch("/api/a2a/sessions", {
        method: "POST",
        body: JSON.stringify({
          threadId, peerId, topic: topic.trim() || t("Dinner plan", "저녁 약속"),
          booking: watcher ? { watcherId: watcher.id, venue, phoneNumber: phone, partySize: Number(party) } : undefined,
        }),
      });
      clearBooking();
      await onRefresh();
    } finally {
      setBusyPeer(null);
    }
  };

  const prepareCall = async (id: string) => {
    await apiFetch(`/api/a2a/sessions/${encodeURIComponent(id)}/call`, {
      method: "POST", body: JSON.stringify({ phoneNumber: contacts[id] }),
    });
    await onRefresh();
    onShowCalls();
  };

  const resolve = async (approvalId: string, decision: "approved" | "rejected") => {
    await apiFetch(`/api/approvals/${encodeURIComponent(approvalId)}/resolve`, {
      method: "POST",
      body: JSON.stringify({ decision }),
    });
    await onRefresh();
  };

  const saveGroup = async () => {
    if (!editingGroup) return;
    await apiFetch(`/api/a2a/peers/${encodeURIComponent(editingGroup.id)}`, {
      method:"PUT", body:JSON.stringify({group:editingGroup.value.trim()}),
    });
    setEditingGroup(null);
    await onRefresh();
  };

  const rotateKey = async () => {
    await apiFetch(`/api/a2a/peers/${encodeURIComponent(changing)}`, {
      method: "PUT", body: JSON.stringify({ sharedSecret: newKey.trim() }),
    });
    setChanging("");
    setNewKey("");
    await onRefresh();
  };

  const deletePeer = async (id: string) => {
    await apiFetch(`/api/a2a/peers/${encodeURIComponent(id)}`, { method: "DELETE" });
    await onRefresh();
  };

  return (
    <div className="fin-content">
      <div className="fin-container">
        {error && <div role="alert">{error}</div>}
        <div className="fin-card fin-col">
          <div className="fin-card-title">
            <Users size={16} /> {t("My Fin A2A Card (friend-to-friend scheduling)", "내 Fin A2A 명함 (친구 에이전트와 약속 조율)")}
          </div>
          <div className="fin-muted">
            {t(
              "Share this address with friends running Fin so your assistants can negotiate free times and preferences.",
              "친구도 Fin을 쓰고 있다면 아래 주소를 공유해 서로의 Fin끼리 빈 시간과 선호 메뉴를 자동 조율할 수 있습니다.",
            )}
          </div>
          <div className="fin-row">
            <strong>{selfCard.name}</strong>
            <code
              style={{
                flex: 1,
                padding: "9px 12px",
                borderRadius: 10,
                background: "var(--surface-muted)",
                fontSize: 13,
                overflowX: "auto",
              }}
            >
              <span ref={addressRef}>{selfCard.endpointUrl}</span> ({selfCard.protocol})
            </code>
            <button
              type="button"
              className="fin-btn"
              onClick={() => void run(async () => {
                setCopied(false);
                try {
                  await navigator.clipboard.writeText(selfCard.endpointUrl);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                } catch {
                  if (addressRef.current) window.getSelection()?.selectAllChildren(addressRef.current);
                  throw new Error(t("Could not copy automatically. Copy the selected address manually.", "주소를 자동으로 복사할 수 없습니다. 선택된 주소를 직접 복사해 주세요."));
                }
              })}
            >
              <Copy size={13} /> {copied ? t("Copied", "복사됨") : t("Copy", "복사")}
            </button>
          </div>
        </div>

        <form className="fin-card fin-col" onSubmit={(e) => void run(() => addPeer(e))}>
          <div className="fin-card-title">
            <UserPlus size={16} /> {t("Add Friend Fin Peer", "친구 Fin 피어 등록")}
          </div>
          <div className="fin-muted">
            {t(
              "Match the friend's name to their Fin card. Both sides must register the same shared key.",
              "친구 이름은 상대방 Fin 명함과 같게 입력하세요. 두 사람 모두 같은 공유 키를 등록해야 합니다.",
            )}
          </div>
          <div className="fin-row">
            <input
              className="fin-input"
              style={{ flex: 1, minWidth: 140 }}
              placeholder={t("Friend's name (e.g. Alex)", "친구 이름 (예: 민수)")}
              value={peerName}
              onChange={(e) => setPeerName(e.target.value)}
            />
            <input className="fin-input" style={{flex:1,minWidth:140}} aria-label={t("Group", "친구 소속")} maxLength={40}
              placeholder={t("Group (optional, e.g. Choir)", "소속 (선택, 예: 합창단)")} value={group} onChange={e => setGroup(e.target.value)} />
            <input
              className="fin-input"
              style={{ flex: 2, minWidth: 200 }}
              placeholder={t("Friend's Fin URL (e.g. http://100.x.x.x:7900)", "친구 Fin 서버 주소 (예: http://100.x.x.x:7900)")}
              value={peerUrl}
              onChange={(e) => setPeerUrl(e.target.value)}
            />
            <input
              className="fin-input"
              type="password"
              required
              autoComplete="new-password"
              placeholder={t("Shared secret key", "친구와 정한 공유 키")}
              value={sharedSecret}
              onChange={(e) => setSharedSecret(e.target.value)}
            />
            <button type="submit" className="fin-btn primary">
              {t("Add", "등록")}
            </button>
            <button type="button" className="fin-btn" onClick={() => void run(() => addSelfTestPeer())}>
              {t("Add test peer", "테스트 피어 추가")}
            </button>
          </div>
        </form>

        {peers.length > 0 && (
          <div className="fin-card fin-col">
            <div className="fin-card-title">{t(`Registered Friends (${peers.length})`, `등록된 친구 Fin (${peers.length})`)}</div>
            {watcher ? (
              <div className="fin-col">
                <strong>{t("Prepare booking from watcher alert", "감시 알림에서 예약 준비")}</strong>
                <div className="fin-muted">
                  {t(
                    "Rechecks the watched condition and finds a shared time slot. Venue and party size are shared with your friend; any phone call still requires separate approval.",
                    "감시 조건을 다시 확인하고 공통 시간을 찾습니다. 매장명과 인원은 친구에게 공유됩니다. 전화는 따로 승인합니다.",
                  )}
                </div>
                <label>{t("Venue", "매장명")}<input className="fin-input" value={venue} onChange={e => setVenue(e.target.value)} /></label>
                <label>{t("Party size", "인원")}<input className="fin-input" type="number" min="1" value={party} onChange={e => setParty(e.target.value)} /></label>
                <label>{t("Venue phone", "매장 전화번호")}<input className="fin-input" placeholder={t("Can be entered after schedule is confirmed", "약속 확정 후 입력 가능")} type="tel" value={phone} onChange={e => setPhone(e.target.value)} /></label>
                <button type="button" className="fin-btn" onClick={clearBooking}>{t("Cancel booking prep", "예약 준비 취소")}</button>
              </div>
            ) : <input
              className="fin-input"
              placeholder={t("Plan topic (e.g. Dinner this week)", "조율할 약속 주제 (예: 이번 주 저녁 식사)")}
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
            />}
            {peers.map((p) => (
              <div
                key={p.id}
                className="fin-row"
                style={{
                  justifyContent: "space-between",
                  padding: "10px 12px",
                  borderRadius: 12,
                  background: "var(--bg)",
                }}
              >
                <div>
                  <div style={{ fontWeight: 700, fontSize: 14 }}>{p.name}{p.group && <span className="fin-muted"> · {p.group}</span>}</div>
                  <div className="fin-muted" style={{ fontSize: 12 }}>
                    {p.endpointUrl}
                  </div>
                </div>
                <div className="fin-row">
                  <button
                    type="button"
                    className="fin-btn primary"
                    disabled={busyPeer === p.id}
                    onClick={() => void run(() => startNegotiate(p.id))}
                  >
                    <CalendarCheck size={14} />{" "}
                    {busyPeer === p.id ? t("Negotiating...", "조율 중...") : t("Negotiate schedule", "약속 자동 조율")}
                  </button>
                  {editingGroup?.id === p.id ? (
                    <>
                      <input className="fin-input" aria-label={t("Edit group", "소속 수정")} maxLength={40} value={editingGroup.value}
                        onChange={e => setEditingGroup({id:p.id, value:e.target.value})} />
                      <button type="button" className="fin-btn" onClick={() => void run(saveGroup)}>{t("Save group", "소속 저장")}</button>
                      <button type="button" className="fin-btn" onClick={() => setEditingGroup(null)}>{t("Cancel", "취소")}</button>
                    </>
                  ) : (
                    <button type="button" className="fin-btn" onClick={() => setEditingGroup({id:p.id,value:p.group || ""})}>
                      {p.group ? t("Edit group", "소속 수정") : t("Add group", "소속 추가")}
                    </button>
                  )}
                  {changing === p.id ? (
                    <>
                      <input className="fin-input" type="password" placeholder={t("New shared key", "새 공유 키")} autoComplete="new-password"
                        value={newKey} onChange={(e) => setNewKey(e.target.value)} />
                      <button type="button" className="fin-btn" disabled={!newKey.trim()}
                        onClick={() => void run(rotateKey)}>{t("Save key", "교체 저장")}</button>
                      <button type="button" className="fin-btn"
                        onClick={() => { setChanging(""); setNewKey(""); }}>{t("Cancel", "취소")}</button>
                    </>
                  ) : (
                    <button type="button" className="fin-btn"
                      onClick={() => { setChanging(p.id); setNewKey(""); }}>
                      {p.hasSharedSecret ? t("Rotate key", "공유 키 교체") : t("Set key", "공유 키 등록")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="fin-btn danger"
                    title={t("Delete friend and shared key", "친구와 공유 키 삭제")}
                    onClick={() => void run(() => deletePeer(p.id))}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {sessions.map((s) => {
          const appr = s.approvalId ? approvalMap.get(s.approvalId) : undefined;
          const booking = appr?.details.booking as BookingPlan | undefined;
          return (
            <div key={s.id} className="fin-card fin-col">
              <div className="fin-row" style={{ justifyContent: "space-between" }}>
                <div>
                  <div style={{ fontWeight: 700, fontSize: 15 }}>
                    {t(`${s.topic} with ${s.peerName}`, `${s.peerName}님과 ${s.topic}`)}
                  </div>
                  {s.proposedSlot && (
                    <div className="fin-muted" style={{ fontSize: 12 }}>
                      {t("Proposal", "합의안")}: {s.proposedSlot} · {s.proposedVenue}
                    </div>
                  )}
                </div>
                <span
                  className={`fin-pill ${
                    s.status === "confirmed"
                      ? "ok"
                      : s.status === "awaiting_approval"
                        ? "warn"
                        : "danger"
                  }`}
                >
                  <DisplayedResult id={s.id} version={s.status === "confirmed" ? s.turns.at(-1)?.ts : undefined}>
                  {s.status === "awaiting_approval"
                    ? appr?.status === "approved"
                      ? t("Awaiting friend's approval", "상대방 승인 대기")
                      : t("Awaiting your approval", "내 승인 대기")
                    : ({
                        confirmed: t("Confirmed", "약속 확정"),
                        declined: t("Declined", "거절됨"),
                        failed: t("Connection failed", "연결 실패"),
                        negotiating: t("Negotiating", "조율 중"),
                      })[s.status]}
                  </DisplayedResult>
                </span>
              </div>

              <div className="transcript-box">
                {s.turns.map((turn, idx) => (
                  <div key={`${s.id}_${idx}`} className="transcript-line callee" style={{ maxWidth: "100%" }}>
                    <strong>{turn.from}:</strong> {turn.message}
                  </div>
                ))}
              </div>

              {booking && s.status === "confirmed" && (
                <div className="fin-col">
                  <strong>{booking.venue} · {s.proposedSlot} · {t(`${booking.partySize} guests`, `${booking.partySize}명`)}</strong>
                  {booking.phoneNumber ? <span>{booking.phoneNumber}</span> : (
                    <label>{t("Enter venue phone number.", "매장 전화번호를 입력해 주세요.")}
                      <input type="tel" className="fin-input" placeholder={t("Venue phone number", "예약할 매장 전화번호")} value={contacts[s.id] || ""}
                        onChange={e => setContacts({ ...contacts, [s.id]: e.target.value })} />
                    </label>
                  )}
                  <button type="button" className="fin-btn primary" disabled={!booking.phoneNumber && !contacts[s.id]?.trim()}
                    onClick={() => void run(() => prepareCall(s.id))}>{t("Request / view booking call approval", "예약 전화 승인 요청·확인")}</button>
                </div>
              )}

              {appr && !appr.details.peerSessionId && s.status === "awaiting_approval" && (
                <div role="alert">{t("This session uses an older format. Update Fin on both sides and negotiate again.", "이전 버전의 약속입니다. 양쪽 Fin을 업데이트한 후 다시 조율해 주세요.")}</div>
              )}
              {appr && Boolean(appr.details.peerSessionId) && (s.status === "awaiting_approval" || s.status === "declined") && appr.status !== "pending" && (
                <button className="fin-btn" onClick={() => void run(async () => {
                  await apiFetch(`/api/a2a/sessions/${encodeURIComponent(s.id)}/sync`, { method: "POST" });
                  await onRefresh();
                })}>{t("Sync again", "다시 동기화")}</button>
              )}
              {appr && appr.status === "pending" && (
                <div className="fin-row">
                  <button
                    type="button"
                    className="fin-btn ok"
                    disabled={!appr.details.peerSessionId}
                    onClick={() => void run(() => resolve(appr.id, "approved"))}
                  >
                    <CheckCircle2 size={14} /> {t("Approve plan", "약속 확정 승인")}
                  </button>
                  <button
                    type="button"
                    className="fin-btn danger"
                    onClick={() => void run(() => resolve(appr.id, "rejected"))}
                  >
                    <XCircle size={14} /> {t("Decline", "거절")}
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
