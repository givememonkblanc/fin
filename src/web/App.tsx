import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Activity,
  BellRing,
  Globe,
  Lock,
  Menu,
  MessageCircle,
  Palette,
  PhoneCall,
  Plus,
  Users,
  X,
} from "./components/Icons";

import { TrackingEnabled } from "./components/DisplayedResult";
import type { FinBootstrapState } from "../shared/types";
import { applyFinEvent, mergeFinSnapshot, apiFetch, connectFinSocket, fetchBootstrap, getToken, initTokenFromUrl, saveToken } from "./api";
import { type FinMood, FinMascot } from "./components/FinMascot";
import { CallsView } from "./features/CallsView";
import { WorkView } from "./features/WorkView";
import { ChatView } from "./features/ChatView";
import { FriendsView } from "./features/FriendsView";
import { LiveView } from "./features/LiveView";
import { VaultView } from "./features/VaultView";
import { WatchersView } from "./features/WatchersView";
import {
  applyThemeCssVars,
  FIN_THEMES,
  type FinThemeId,
  loadSavedTheme,
  saveTheme,
} from "./theme";
import { themeLabel, threadTitleLabel, useLang } from "./i18n";

type TabId = "work" | "chat" | "live" | "watchers" | "calls" | "friends" | "vault";

const TABS: Array<{ id: TabId; en: string; ko: string; icon: React.ComponentType<{ size?: number }> }> = [
  { id: "chat", en: "Chat", ko: "채팅", icon: MessageCircle },
  { id: "work", en: "Tasks", ko: "맡긴 일", icon: Activity },
  { id: "live", en: "Live", ko: "라이브", icon: Globe },
  { id: "watchers", en: "Watchers", ko: "감시", icon: BellRing },
  { id: "calls", en: "Calls", ko: "전화", icon: PhoneCall },
  { id: "friends", en: "Friends", ko: "친구", icon: Users },
  { id: "vault", en: "Vault", ko: "볼트", icon: Lock },
];

export function App() {
  const { lang, toggleLang, t } = useLang();
  const [tab, setTab] = useState<TabId>("chat");
  const [brief,setBrief]=useState(false);
  const [bookingWatcherId, setBookingWatcherId] = useState<string>();
  const [vaultOpened, setVaultOpened] = useState(false);
  const openTab = (id: TabId) => {
    if (id === "vault") setVaultOpened(true);
    if(id==="work")setBrief(false);
    setTab(id);
  };
  const [state, setState] = useState<FinBootstrapState | null>(null);
  const [loadError, setLoadError] = useState("");
  const [authError, setAuthError] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [theme, setTheme] = useState<FinThemeId>(() => loadSavedTheme());
  const [showThemePicker, setShowThemePicker] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [selectedThreadId, setSelectedThreadId] = useState<string>("default");
  const selection = useRef("default");
  const requestVersion = useRef(0);
  const pushedDuringRead = useRef<Set<string> | null>(null);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    applyThemeCssVars(theme);
  }, [theme]);

  const chooseTheme = (id: FinThemeId) => {
    setTheme(id);
    saveTheme(id);
    applyThemeCssVars(id);
    setShowThemePicker(false);
  };

  const refresh = useCallback(async function load(retries = 0): Promise<void> {
    const version = ++requestVersion.current;
    const pushed = new Set<string>();
    pushedDuringRead.current = pushed;
    try {
      const data = await fetchBootstrap(selection.current);
      if (version !== requestVersion.current) return;
      const active = data.threads.find((t) => t.id === selection.current) ?? data.threads[0];
      selection.current = active?.id ?? "default";
      setSelectedThreadId(selection.current);
      setLoadError("");
      setState(previous => mergeFinSnapshot(previous, data, pushed));
      if (!data.assignments) setTab(previous => previous === "work" ? "chat" : previous);
      setAuthError(false);
    } catch (err) {
      if (version !== requestVersion.current) return;
      if (err instanceof Error && err.message === "UNAUTHORIZED") {
        setAuthError(true);
        setLoadError(getToken() ? t("Could not connect. Check your access token.", "연결할 수 없습니다. 접속 토큰을 확인해 주세요.") : "");
        setState(null);
      } else if (retries > 0) {
        // Only retry the read after reconnect. A newer selection or request wins.
        await new Promise(resolve => setTimeout(resolve, 250));
        if (version === requestVersion.current) await load(retries - 1);
      } else {
        setLoadError(t("Failed to load data from the server.", "서버에서 데이터를 불러오지 못했습니다."));
      }
    } finally {
      if (pushedDuringRead.current === pushed) pushedDuringRead.current = null;
    }
  }, []);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void refresh();
    }, 300);
  }, [refresh]);

  useLayoutEffect(() => {
    initTokenFromUrl();
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    }
  }, []);

  const authed = state !== null && !authError;
  useEffect(() => {
    if (!authed) return;
    const disconnect = connectFinSocket((ev) => {
      if (ev.type === "approval_created" || ev.type === "approval_resolved") pushedDuringRead.current?.add(ev.approval.id);
      if (ev.type === "call_updated") pushedDuringRead.current?.add(ev.call.id);
      if (ev.type === "a2a_updated") pushedDuringRead.current?.add(ev.session.id);
      if (ev.type === "state_changed") scheduleRefresh();
      else setState((prev) => prev && applyFinEvent(prev, ev));

      if (typeof Notification !== "undefined" && Notification.permission === "granted") {
        if (ev.type === "state_changed" && ev.assignmentReady && document.hidden) {
          const note = new Notification(t("Fin · Task update available", "Fin · 맡긴 일에 새 소식이 있어요"), {
            icon: "/fin-favicon.svg", tag: ev.assignmentReady,
          });
          note.onclick = () => { window.focus(); setTab("work"); note.close(); };
        } else if (ev.type === "approval_created") {
          new Notification(t(`Fin approval requested: ${ev.approval.title}`, `Fin 승인 요청: ${ev.approval.title}`), {
            body: ev.approval.summary,
            icon: "/fin-favicon.svg",
          });
        } else if (ev.type === "suggestion_created") {
          new Notification(`Fin: ${ev.suggestion.title}`, {
            body: ev.suggestion.body,
            icon: "/fin-favicon.svg",
          });
        }
      }
    }, () => void refresh(2));
    return () => {
      requestVersion.current++;
      disconnect();
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    };
  }, [authed, scheduleRefresh, refresh]);

  const langToggle = (
    <button
      type="button"
      className="fin-lang-btn"
      onClick={toggleLang}
      aria-label={lang === "en" ? "한국어로 전환" : "Switch to English"}
      title={lang === "en" ? "한국어로 전환" : "Switch to English"}
    >
      <span className={lang === "en" ? "active" : ""}>EN</span>
      <span className="sep">/</span>
      <span className={lang === "ko" ? "active" : ""}>KO</span>
    </button>
  );

  if (authError) {
    return (
      <div
        style={{
          height: "100%",
          display: "grid",
          placeItems: "center",
          padding: 20,
          background:
            "radial-gradient(110% 240px at 50% -30px, var(--aura-top) 0%, var(--aura-mid) 48%, transparent 100%), #fff",
        }}
      >
        <form
          className="fin-card fin-col"
          style={{ width: "100%", maxWidth: 360, textAlign: "center" }}
          onSubmit={(e) => {
            e.preventDefault();
            if (!tokenInput.trim()) return setLoadError(t("Enter your access token.", "접속 토큰을 입력해 주세요."));
            saveToken(tokenInput);
            void refresh();
          }}
        >
          <div style={{ display: "flex", justifyContent: "flex-end" }}>{langToggle}</div>
          <div style={{ display: "flex", justifyContent: "center" }}>
            <FinMascot mood="happy" theme={theme} size={76} />
          </div>
          <div className="fin-brand-name">Fin</div>
          <div className="fin-muted">
            {t(
              "Enter your access token, or open the `?token=...` link printed by the server.",
              "접속 토큰을 입력하거나 서버가 출력한 `?token=...` 링크로 열어주세요.",
            )}
          </div>
          {loadError && <div role="alert">{loadError}</div>}
          <input
            className="fin-input"
            type="password"
            placeholder="Fin Bearer Token"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
          />
          <button type="submit" className="fin-btn dark" style={{ padding: "11px 16px" }}>
            {t("Connect", "연결하기")}
          </button>
        </form>
      </div>
    );
  }

  if (!state) {
    return (
      <div style={{ height: "100%", display: "grid", placeItems: "center", color: "#64748b" }}>
        {loadError ? (
          <div className="fin-col">
            <div role="alert">{loadError}</div>
            <button className="fin-btn primary" onClick={() => void refresh()}>{t("Retry", "다시 시도")}</button>
          </div>
        ) : <FinMascot mood="working" theme={theme} size={64} />}
      </div>
    );
  }

  const activeThreadObj =
    state.threads.find((t) => t.id === selectedThreadId) || state.threads[0];
  const activeThread = activeThreadObj?.id || "default";
  const messages = state.messages[activeThread] || [];

  const selectThread = async (id: string, stayOnWork = false) => {
    selection.current = id;
    await refresh();
    setDrawerOpen(false);
    if (!stayOnWork) setTab("chat");
  };

  const createNewThread = async () => {
    const res = await apiFetch<{ thread: { id: string } }>("/api/threads", {
      method: "POST",
      body: JSON.stringify({ title: t("New chat", "새 대화") }),
    });
    await selectThread(res.thread.id);
  };
  const pendingApprovals = state.approvals.filter((a) => a.status === "pending").length;
  const triggeredWatchers = state.watchers.filter((w) => w.lastStatus === "triggered").length;
  const activeCall = state.calls.find((c) => c.status === "dialing" || c.status === "in_progress");

  const working = state.assignments?.some(t=>t.state==="running");
  const currentMood: FinMood = state.browser.takeoverMode
    ? "takeover"
    : pendingApprovals > 0
      ? "approval"
      : working || activeThreadObj?.status === "running" || activeCall
        ? "working"
        : "happy";

  const statusText = state.browser.takeoverMode
    ? t("Waiting for takeover", "직접 조작 기다리는 중")
    : pendingApprovals > 0
      ? t(`${pendingApprovals} pending ${pendingApprovals === 1 ? "approval" : "approvals"}`, `승인 요청 ${pendingApprovals}건`)
      : activeCall
        ? t(`On call with ${activeCall.calleeName}...`, `${activeCall.calleeName} 통화 중...`)
        : activeThreadObj?.status === "running" || working
          ? t("Working", "작업 진행 중")
          : t("Ready", "대기 중");

  const badgeFor = (id: TabId): number => {
    if (id === "work") return (state.assignments ?? []).filter(task=>task.state==="review").length;
    if (id === "chat") return pendingApprovals;
    if (id === "watchers") return triggeredWatchers;
    if (id === "calls") {
      return state.calls.filter((c) => c.status === "awaiting_approval" || c.status === "in_progress")
        .length;
    }
    if (id === "friends") {
      return state.approvals.filter((a) => a.category === "a2a_plan" && a.status === "pending").length;
    }
    return 0;
  };

  return (
    <div className={`fin-shell ${tab === "work" ? "work-home" : ""}`}>
      <aside className="fin-sidebar">
        <div className="fin-brand">
          <FinMascot mood={currentMood} theme={theme} size={44} />
          <div>
            <div className="fin-brand-name">Fin</div>
            <div className="fin-brand-sub">{t(`${state.ownerName}'s personal assistant`, `${state.ownerName}의 개인 에이전트`)}</div>
          </div>
        </div>
        {TABS.filter(item=>item.id!=="work" || state.assignments).map((item) => {
          const Icon = item.icon;
          const count = badgeFor(item.id);
          const label = t(item.en, item.ko);
          return (
            <button
              key={item.id}
              type="button"
              className={`fin-nav-btn ${tab === item.id ? "active" : ""}`}
              onClick={() => openTab(item.id)}
            >
              <Icon size={17} />
              <span>{label}</span>
              {count > 0 && <span className="fin-badge">{count}</span>}
            </button>
          );
        })}

        <div className="fin-theme-dots" title={t("Fin character color theme", "핀 캐릭터 컬러 테마")}>
          <Palette size={14} color="#94a3b8" />
          {(Object.keys(FIN_THEMES) as FinThemeId[]).map((id) => (
            <button
              key={id}
              type="button"
              className={`fin-theme-dot ${theme === id ? "active" : ""}`}
              style={{ background: FIN_THEMES[id].accent }}
              onClick={() => chooseTheme(id)}
              aria-label={themeLabel(id, lang)}
              title={themeLabel(id, lang)}
            />
          ))}
        </div>
      </aside>

      <main className="fin-main">
        <TrackingEnabled.Provider value={!!state.trackingEnabled}>
        {/* Pickle + Meta Muse + Naver Bird Centered Floating Character Aura Header */}
        <header className="fin-aura-header">
          <div className="fin-header-left">
            <button
              type="button"
              className="fin-circle-btn"
              onClick={() => setDrawerOpen(true)}
              aria-label={t("Conversations", "대화 목록")}
              title={t("Conversations", "대화 목록")}
            >
              <Menu size={17} />
            </button>
          </div>

          <div
            className="fin-hero-pill"
            onClick={() => setShowThemePicker((v) => !v)}
            title={t("Click to change Fin's theme color", "클릭해서 Fin 캐릭터 색 바꾸기")}
          >
            <FinMascot mood={currentMood} theme={theme} size={46} />
            <div className="fin-name-chip">
              <span>{t("Fin", "핀")}</span>
              <span style={{ color: "#cbd5e1" }}>·</span>
              <span className="fin-status-sub">{statusText}</span>
            </div>
          </div>

          {showThemePicker && (
            <div className="fin-theme-popover">
              {(Object.keys(FIN_THEMES) as FinThemeId[]).map((id) => (
                <button
                  key={id}
                  type="button"
                  className={`fin-theme-dot ${theme === id ? "active" : ""}`}
                  style={{ background: FIN_THEMES[id].accent }}
                  onClick={() => chooseTheme(id)}
                  title={themeLabel(id, lang)}
                />
              ))}
            </div>
          )}

          <div className="fin-header-right">
            {tab === "chat" && state.assignments && <button className="brief-link" onClick={()=>{setBrief(true);setTab("work")}}>{t("Briefing ↗", "브리핑 ↗")}</button>}
            {tab !== "chat" && (
              <span className="fin-pill">{(() => { const cur = TABS.find((item) => item.id === tab); return cur ? t(cur.en, cur.ko) : ""; })()}</span>
            )}
            {langToggle}
          </div>
        </header>

        {loadError && <button className="fin-btn danger" onClick={() => void refresh()}>{loadError} {t("Retry", "다시 시도")}</button>}
        <React.Activity mode={tab === "work" ? "visible" : "hidden"}>
          <WorkView brief={brief} setBrief={setBrief} state={state} theme={theme} mood={currentMood} onThread={selectThread} open={openTab} refresh={refresh} />
        </React.Activity>
        {tab === "chat" && state.assignments?.find(item=>item.threadId===activeThread && item.state!=="done") &&
          <button className="work-back" onClick={()=>openTab("work")}>{t("← Tasks · Sending a new message pauses the scheduled run.", "← 맡긴 일 · 이 대화에 새 요청을 보내면 기존 자동 실행을 멈춥니다.")}</button>}
        <React.Activity mode={tab === "chat" ? "visible" : "hidden"}>
          <ChatView
            state={state} onOpenWatchers={()=>openTab("watchers")}
            teamAvailable={state.teamAvailable}
            threadId={activeThread}
            messages={messages}
            approvals={state.approvals}
            threads={state.threads}
            onSelectThread={selectThread}
            suggestions={state.suggestions}
            briefing={state.briefing && {
              ...state.briefing, pendingApprovals,
              activeWatchers: state.watchers.filter((w) => w.enabled).length,
            }}
            calls={state.calls}
            mood={currentMood}
            theme={theme}
            onRefresh={refresh}
            onJumpLive={() => setTab("live")}
          />
        </React.Activity>
        {tab === "live" && (
          <LiveView
            browser={state.browser}
            devices={state.devices}
            theme={theme}
            onRefresh={refresh}
          />
        )}
        {tab === "watchers" && <WatchersView watchers={state.watchers} onRefresh={refresh}
          onBook={(id) => { setBookingWatcherId(id); setTab("friends"); }} />}
        {tab === "calls" && (
          <CallsView vault={state.vault} threadId={activeThread} calls={state.calls} approvals={state.approvals} onRefresh={refresh} />
        )}
        {tab === "friends" && (
          <FriendsView
            threadId={activeThread}
            selfCard={state.a2aSelfCard}
            peers={state.peers}
            sessions={state.a2aSessions}
            watcher={state.watchers.find(w => w.id === bookingWatcherId)}
            clearBooking={() => setBookingWatcherId(undefined)}
            onShowCalls={() => setTab("calls")}
            approvals={state.approvals}
            onRefresh={refresh}
          />
        )}
        {vaultOpened && <React.Activity mode={tab === "vault" ? "visible" : "hidden"}>
          <VaultView
            vault={state.vault}
            memoryDocs={state.memoryDocs}
            auditLog={state.auditLog}
            manta={state.manta}
            telegram={state.telegram}
            heartbeat={state.heartbeat}
            onRefresh={refresh}
          />
        </React.Activity>}

        {drawerOpen && (
          <div className="fin-drawer-backdrop" onClick={() => setDrawerOpen(false)}>
            <div className="fin-drawer" onClick={(e) => e.stopPropagation()}>
              <div className="fin-row" style={{ justifyContent: "space-between" }}>
                <div className="fin-row">
                  <FinMascot mood={currentMood} theme={theme} size={32} animate={false} />
                  <strong>{t("Conversations", "대화 목록")}</strong>
                </div>
                <button
                  type="button"
                  className="fin-btn"
                  style={{ padding: "5px 8px", border: "none" }}
                  onClick={() => setDrawerOpen(false)}
                >
                  <X size={16} />
                </button>
              </div>
              <button
                type="button"
                className="fin-btn dark"
                style={{ width: "100%" }}
                onClick={() => void createNewThread()}
              >
                <Plus size={15} /> {t("New chat", "새 대화 시작")}
              </button>
              <div className="fin-col" style={{ gap: 4, overflowY: "auto", flex: 1 }}>
                {state.threads.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`fin-thread-item ${item.id === activeThread ? "active" : ""}`}
                    onClick={() => {
                      void selectThread(item.id);
                    }}
                  >
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {threadTitleLabel(item.title, lang)}
                    </span>
                    {item.status !== "idle" && <span className="fin-pill warn">{item.status}</span>}
                  </button>
                ))}
              </div>
              <div className="fin-muted" style={{ fontSize: 11.5 }}>
                {t("Engine", "엔진")}: Manta Core ({state.manta.available ? state.manta.backend : t("not installed", "미설치")})
              </div>
            </div>
          </div>
        )}

        {/* Pickle & Meta Muse Floating Pill Bottom Dock */}
        <div className="fin-dock-wrap">
          <nav className="fin-floating-dock" aria-label="Fin navigation">
            {TABS.filter(item=>item.id!=="work" || state.assignments).map((item) => {
              const Icon = item.icon;
              const count = badgeFor(item.id);
              const label = t(item.en, item.ko);
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`fin-dock-btn ${tab === item.id ? "active" : ""}`}
                  onClick={() => openTab(item.id)}
                  aria-label={label}
                  title={label}
                >
                  <Icon size={19} />
                  {count > 0 && <span className="fin-dock-dot" />}
                </button>
              );
            })}
          </nav>
        </div>
        </TrackingEnabled.Provider>
      </main>
    </div>
  );
}
