import type { FinBootstrapState, FinEvent } from "../shared/types";

const TOKEN_KEY = "fin_auth_token";

export function initTokenFromUrl(): string {
  const params = new URLSearchParams(window.location.search);
  const fromUrl = params.get("token")?.trim();
  if (fromUrl) {
    localStorage.setItem(TOKEN_KEY, fromUrl);
    params.delete("token");
    const clean = params.toString();
    const nextUrl = `${window.location.pathname}${clean ? `?${clean}` : ""}`;
    window.history.replaceState({}, "", nextUrl);
    return fromUrl;
  }
  return localStorage.getItem(TOKEN_KEY) || "";
}

export function saveToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token.trim());
}

export function getToken(): string {
  return localStorage.getItem(TOKEN_KEY) || "";
}

export async function apiFetch<T = Record<string, unknown>>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const token = getToken();
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(path, { ...init, headers });
  if (res.status === 401) {
    throw new Error("UNAUTHORIZED");
  }
  if (!res.ok) {
    const data = await res.json().catch(() => null) as { error?: string } | null;
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return await res.json() as T;
}

export function fetchBootstrap(threadId: string): Promise<FinBootstrapState> {
  return apiFetch<FinBootstrapState>(`/api/bootstrap?threadId=${encodeURIComponent(threadId)}`);
}

export function connectFinSocket(onEvent: (ev: FinEvent) => void, onConnected: () => void): () => void {
  const token = getToken();
  if (!token) return () => {};

  let closed = false;
  let ws: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const open = () => {
    if (closed || (ws && ws.readyState < WebSocket.CLOSING)) return;
    if (retryTimer) clearTimeout(retryTimer);
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${proto}//${window.location.host}/ws?token=${encodeURIComponent(token)}`);
    ws = socket;
    socket.onopen = () => {
      // Also cover the gap between the initial bootstrap and the first subscription.
      if (!closed && socket === ws) onConnected();
    };
    socket.onmessage = (e) => {
      if (closed || socket !== ws) return;
      try {
        onEvent(JSON.parse(String(e.data)) as FinEvent);
      } catch {
        // ignore
      }
    };
    socket.onclose = () => {
      if (!closed && socket === ws) {
        // Online events normally wake us immediately. Keep a fallback for missed events.
        retryTimer = setTimeout(open, navigator.onLine ? 350 : 10_000);
      }
    };
  };

  const offline = () => {
    ws?.close();
  };
  window.addEventListener("offline", offline);
  window.addEventListener("online", open);
  open();
  return () => {
    closed = true;
    window.removeEventListener("offline", offline);
    window.removeEventListener("online", open);
    if (retryTimer) clearTimeout(retryTimer);
    ws?.close();
  };
}

// A delayed read or an out-of-order socket event can arrive after a final decision.
type Collections = Pick<FinBootstrapState, "approvals" | "calls" | "a2aSessions" | "watchers">;
type Item<K extends keyof Collections> = Collections[K][number];
const stale: { [K in keyof Collections]: (saved: Item<K>, incoming: Item<K>) => boolean } = {
  approvals: (a, b) => (a.status !== "pending" && b.status === "pending") ||
    (a.resolvedAt ?? 0) > (b.resolvedAt ?? 0),
  calls: (a, b) => (!!a.endedAt && !b.endedAt) || (!!a.booking?.reference && !b.booking?.reference) ||
    (a.status === "in_progress" && (b.status === "dialing" || b.status === "awaiting_approval")),
  a2aSessions: (a, b) => (a.status === "confirmed" || a.status === "declined") &&
    (b.status === "negotiating" || b.status === "awaiting_approval"),
  watchers: (a, b) => (a.lastCheckedAt ?? 0) > (b.lastCheckedAt ?? 0),
};

function reconcile<T extends {id: string}>(current: T[], incoming: T[], older: (a: T, b: T) => boolean, pushed?: ReadonlySet<string>) {
  const byId = new Map(current.map(row => [row.id, row]));
  const merged = incoming.map(row => {
    const prior = byId.get(row.id);
    byId.delete(row.id);
    return prior && older(prior, row) ? prior : row;
  });
  if (!pushed?.size) return merged;
  return [...byId.values()].filter(row => pushed.has(row.id)).concat(merged);
}

export function mergeFinSnapshot(current: FinBootstrapState | null, incoming: FinBootstrapState, pushed?: ReadonlySet<string>): FinBootstrapState {
  if (!current) return incoming;
  return {
    ...incoming,
    approvals: reconcile(current.approvals, incoming.approvals, stale.approvals, pushed),
    calls: reconcile(current.calls, incoming.calls, stale.calls, pushed),
    a2aSessions: reconcile(current.a2aSessions, incoming.a2aSessions, stale.a2aSessions, pushed),
    watchers: reconcile(current.watchers, incoming.watchers, stale.watchers),
  };
}

function prepend<T extends { id: string }>(list: T[], item: T, older?: (a: T, b: T) => boolean): T[] {
  const prior = older && list.find(row => row.id === item.id);
  if (prior && older?.(prior, item)) return list;
  return [item, ...list.filter((entry) => entry.id !== item.id)];
}

export function applyFinEvent(
  state: FinBootstrapState,
  ev: Exclude<FinEvent, { type: "state_changed" }>,
): FinBootstrapState {
  switch (ev.type) {
    case "message_updated": {
      const list = [...(state.messages[ev.threadId] || [])];
      const index = list.findIndex((m) => m.id === ev.message.id);
      if (index === -1) list.push(ev.message);
      else list[index] = ev.message;
      return { ...state, messages: { ...state.messages, [ev.threadId]: list.slice(-200) } };
    }
    case "browser_frame":
      return { ...state, browser: ev.state };
    case "approval_created":
    case "approval_resolved":
      return { ...state, approvals: prepend(state.approvals, ev.approval, stale.approvals) };
    case "call_updated":
      return { ...state, calls: prepend(state.calls, ev.call, stale.calls) };
    case "suggestion_created":
      return { ...state, suggestions: prepend(state.suggestions, ev.suggestion) };
    case "a2a_updated":
      return { ...state, a2aSessions: prepend(state.a2aSessions, ev.session, stale.a2aSessions) };
  }
}
