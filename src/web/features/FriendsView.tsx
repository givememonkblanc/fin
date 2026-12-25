import React, { useState } from "react";
import { CalendarCheck, CheckCircle2, Copy, Trash2, UserPlus, Users, XCircle } from "../components/Icons";

import type { BookingPlan, PublicPeer, A2ASession, ApprovalRequest, WatcherItem } from "../../shared/types";
import { useAction } from "../useAction";
import { webUrl } from "../../shared/validation";
import { DisplayedResult } from "../components/DisplayedResult";
import { apiFetch } from "../api";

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
  const [topic, setTopic] = useState("이번 주 저녁 식사 약속");
  const addressRef = React.useRef<HTMLSpanElement>(null);
  const [copied, setCopied] = useState(false);
  const [busyPeer, setBusyPeer] = useState<string | null>(null);

  const approvalMap = new Map(approvals.map((a) => [a.id, a]));

  const addPeer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!peerName.trim() || !webUrl(peerUrl) || !sharedSecret.trim())
      throw new Error("친구 이름, http(s) 서버 주소, 공유 키를 확인해 주세요.");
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
          threadId, peerId, topic: topic.trim() || "저녁 약속",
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
            <Users size={16} /> 내 Fin A2A 명함 (친구 에이전트와 약속 조율)
          </div>
          <div className="fin-muted">
            친구도 Fin을 쓰고 있다면 아래 주소를 공유해 서로의 Fin끼리 빈 시간과 선호 메뉴를 자동 조율할 수 있습니다.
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
                  throw new Error("주소를 자동으로 복사할 수 없습니다. 선택된 주소를 직접 복사해 주세요.");
                }
              })}
            >
              <Copy size={13} /> {copied ? "복사됨" : "복사"}
            </button>
          </div>
        </div>

        <form className="fin-card fin-col" onSubmit={(e) => void run(() => addPeer(e))}>
          <div className="fin-card-title">
            <UserPlus size={16} /> 친구 Fin 피어 등록
          </div>
          <div className="fin-muted">친구 이름은 상대방 Fin 명함과 같게 입력하세요. 두 사람 모두 같은 공유 키를 등록해야 합니다.</div>
          <div className="fin-row">
            <input
              className="fin-input"
              style={{ flex: 1, minWidth: 140 }}
              placeholder="친구 이름 (예: 민수)"
              value={peerName}
              onChange={(e) => setPeerName(e.target.value)}
            />
            <input className="fin-input" style={{flex:1,minWidth:140}} aria-label="친구 소속" maxLength={40}
              placeholder="소속 (선택, 예: 합창단)" value={group} onChange={e => setGroup(e.target.value)} />
            <input
              className="fin-input"
              style={{ flex: 2, minWidth: 200 }}
              placeholder="친구 Fin 서버 주소 (예: http://100.x.x.x:7900)"
              value={peerUrl}
              onChange={(e) => setPeerUrl(e.target.value)}
            />
            <input
              className="fin-input"
              type="password"
              required
              autoComplete="new-password"
              placeholder="친구와 정한 공유 키"
              value={sharedSecret}
              onChange={(e) => setSharedSecret(e.target.value)}
            />
            <button type="submit" className="fin-btn primary">
              등록
            </button>
            <button type="button" className="fin-btn" onClick={() => void run(() => addSelfTestPeer())}>
              테스트 피어 추가
            </button>
          </div>
        </form>

        {peers.length > 0 && (
          <div className="fin-card fin-col">
            <div className="fin-card-title">등록된 친구 Fin ({peers.length})</div>
            {watcher ? (
              <div className="fin-col">
                <strong>감시 알림에서 예약 준비</strong>
                <div className="fin-muted">감시 조건을 다시 확인하고 공통 시간을 찾습니다. 매장명과 인원은 친구에게 공유됩니다. 전화는 따로 승인합니다.</div>
                <label>매장명<input className="fin-input" value={venue} onChange={e => setVenue(e.target.value)} /></label>
                <label>인원<input className="fin-input" type="number" min="1" value={party} onChange={e => setParty(e.target.value)} /></label>
                <label>매장 전화번호<input className="fin-input" placeholder="약속 확정 후 입력 가능" type="tel" value={phone} onChange={e => setPhone(e.target.value)} /></label>
                <button type="button" className="fin-btn" onClick={clearBooking}>예약 준비 취소</button>
              </div>
            ) : <input
              className="fin-input"
              placeholder="조율할 약속 주제 (예: 이번 주 저녁 식사)"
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
                    {busyPeer === p.id ? "조율 중..." : "약속 자동 조율"}
                  </button>
                  {editingGroup?.id === p.id ? (
                    <>
                      <input className="fin-input" aria-label="소속 수정" maxLength={40} value={editingGroup.value}
                        onChange={e => setEditingGroup({id:p.id, value:e.target.value})} />
                      <button type="button" className="fin-btn" onClick={() => void run(saveGroup)}>소속 저장</button>
                      <button type="button" className="fin-btn" onClick={() => setEditingGroup(null)}>취소</button>
                    </>
                  ) : (
                    <button type="button" className="fin-btn" onClick={() => setEditingGroup({id:p.id,value:p.group || ""})}>
                      {p.group ? "소속 수정" : "소속 추가"}
                    </button>
                  )}
                  {changing === p.id ? (
                    <>
                      <input className="fin-input" type="password" placeholder="새 공유 키" autoComplete="new-password"
                        value={newKey} onChange={(e) => setNewKey(e.target.value)} />
                      <button type="button" className="fin-btn" disabled={!newKey.trim()}
                        onClick={() => void run(rotateKey)}>교체 저장</button>
                      <button type="button" className="fin-btn"
                        onClick={() => { setChanging(""); setNewKey(""); }}>취소</button>
                    </>
                  ) : (
                    <button type="button" className="fin-btn"
                      onClick={() => { setChanging(p.id); setNewKey(""); }}>
                      {p.hasSharedSecret ? "공유 키 교체" : "공유 키 등록"}
                    </button>
                  )}
                  <button
                    type="button"
                    className="fin-btn danger"
                    title="친구와 공유 키 삭제"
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
                    {s.peerName}님과 {s.topic}
                  </div>
                  {s.proposedSlot && (
                    <div className="fin-muted" style={{ fontSize: 12 }}>
                      합의안: {s.proposedSlot} · {s.proposedVenue}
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
                    ? appr?.status === "approved" ? "상대방 승인 대기" : "내 승인 대기"
                    : ({ confirmed: "약속 확정", declined: "거절됨", failed: "연결 실패", negotiating: "조율 중" })[s.status]}
                  </DisplayedResult>
                </span>
              </div>

              <div className="transcript-box">
                {s.turns.map((t, idx) => (
                  <div key={`${s.id}_${idx}`} className="transcript-line callee" style={{ maxWidth: "100%" }}>
                    <strong>{t.from}:</strong> {t.message}
                  </div>
                ))}
              </div>

              {booking && s.status === "confirmed" && (
                <div className="fin-col">
                  <strong>{booking.venue} · {s.proposedSlot} · {booking.partySize}명</strong>
                  {booking.phoneNumber ? <span>{booking.phoneNumber}</span> : (
                    <label>매장 전화번호를 입력해 주세요.
                      <input type="tel" className="fin-input" placeholder="예약할 매장 전화번호" value={contacts[s.id] || ""}
                        onChange={e => setContacts({ ...contacts, [s.id]: e.target.value })} />
                    </label>
                  )}
                  <button type="button" className="fin-btn primary" disabled={!booking.phoneNumber && !contacts[s.id]?.trim()}
                    onClick={() => void run(() => prepareCall(s.id))}>예약 전화 승인 요청·확인</button>
                </div>
              )}

              {appr && !appr.details.peerSessionId && s.status === "awaiting_approval" && (
                <div role="alert">이전 버전의 약속입니다. 양쪽 Fin을 업데이트한 후 다시 조율해 주세요.</div>
              )}
              {appr && Boolean(appr.details.peerSessionId) && (s.status === "awaiting_approval" || s.status === "declined") && appr.status !== "pending" && (
                <button className="fin-btn" onClick={() => void run(async () => {
                  await apiFetch(`/api/a2a/sessions/${encodeURIComponent(s.id)}/sync`, { method: "POST" });
                  await onRefresh();
                })}>다시 동기화</button>
              )}
              {appr && appr.status === "pending" && (
                <div className="fin-row">
                  <button
                    type="button"
                    className="fin-btn ok"
                    disabled={!appr.details.peerSessionId}
                    onClick={() => void run(() => resolve(appr.id, "approved"))}
                  >
                    <CheckCircle2 size={14} /> 약속 확정 승인
                  </button>
                  <button
                    type="button"
                    className="fin-btn danger"
                    onClick={() => void run(() => resolve(appr.id, "rejected"))}
                  >
                    <XCircle size={14} /> 거절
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
