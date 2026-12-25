import crypto from "node:crypto";

import { watcherError } from "../../shared/validation";
import type { FinEvent, ProactiveSuggestion, WatcherItem } from "../../shared/types";
import type { BrowserSession } from "../browser/session";
import type { FinDatabase } from "../db";

function stripHtmlToText(html: string): string {
  const visible = new HTMLRewriter()
    .on("head, title, script, style, template, [hidden]", { element(el) { el.remove(); } })
    .on("[style]", { element(el) {
      const css = el.getAttribute("style") || "";
      if (/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\s*(?:!\s*important\s*)?(?:;|$)/i.test(css)) el.remove();
    } })
    .transform(html);
  const entities: Record<string, string> = {nbsp:" ", amp:"&", lt:"<", gt:">", quot:'"', apos:"'"};
  return visible
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\/?(?:em|strong|b|i|u|span|small|mark|a|s|font|wbr)\b[^>]*>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(nbsp|amp|lt|gt|quot|apos|#\d+|#[xX][a-fA-F0-9]+);/g, (raw, key: string) => {
      if (key[0] !== "#") return entities[key];
      const code = Number(key.slice(1).replace(/^x/i, "0x"));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : raw;
    })
    .replace(/\s+/g, " ")
    .trim();
}

function extractLowestPrice(text: string): number | null {
  // A grouping comma alone can also indicate views, stock or a review count.
  const prices = text.replace(/(?:배송비|배송료|배달비|배달료|택배비|할인액|적립금|쿠폰)\s*[:：]?\s*(?:₩|KRW)?\s*[\d,]+(?:\.\d+)?\s*원?/gi, " ");
  const matches = prices.match(/(?:₩|KRW|판매가|최저가|가격)\s*[:：]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?|(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?\s*원|^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/gi);
  if (!matches) return null;
  let min: number | null = null;
  for (const m of matches) {
    const cleaned = m.replace(/[^0-9.]/g, "");
    const val = Number.parseFloat(cleaned);
    if (Number.isFinite(val) && val > 0) {
      if (min === null || val < min) min = val;
    }
  }
  return min;
}

/** Evaluates whether a fetched page snapshot triggers a watcher rule. */
export function evaluateWatcherRule(
  watcher: WatcherItem,
  pageText: string,
): { triggered: boolean; summary: string; snapshot: string } {
  const snapshot = pageText.slice(0, 600);
  const lowerText = pageText.toLowerCase();
  const target = watcher.targetValue.trim();
  const lowerTarget = target.toLowerCase();

  if (watcher.kind === "keyword_present") {
    const found = lowerTarget.length > 0 && lowerText.includes(lowerTarget);
    return {
      triggered: found,
      summary: found
        ? `키워드 "${target}"이(가) 페이지에 나타났습니다.`
        : `키워드 "${target}" 아직 없음`,
      snapshot,
    };
  }

  if (watcher.kind === "keyword_absent") {
    const absent = lowerTarget.length > 0 && !lowerText.includes(lowerTarget);
    return {
      triggered: absent,
      summary: absent
        ? `"${target}" 표시가 사라졌습니다! (예약/구매 가능 여부 확인 필요)`
        : `"${target}" 아직 표시 중`,
      snapshot,
    };
  }

  if (watcher.kind === "price_below") {
    const threshold = Number.parseFloat(target.replace(/[^0-9.]/g, ""));
    const lowest = extractLowestPrice(pageText);
    if (Number.isFinite(threshold) && lowest !== null && lowest <= threshold) {
      return {
        triggered: true,
        summary: `최저가 ${lowest.toLocaleString()}원 감지 (목표 ${threshold.toLocaleString()}원 이하)!`,
        snapshot,
      };
    }
    return {
      triggered: false,
      summary:
        lowest !== null
          ? `현재 감지 가격 ${lowest.toLocaleString()}원 (목표 ${target})`
          : "가격 정보 미감지",
      snapshot,
    };
  }

  // text_change
  const hash = crypto.createHash("sha256").update(pageText).digest("hex").slice(0, 16);
  const changed = Boolean(watcher.lastSnapshot && watcher.lastSnapshot !== hash);
  return {
    triggered: changed,
    summary: changed ? "페이지 내용 변경이 감지되었습니다!" : "변경 없음",
    snapshot: hash,
  };
}

type BookingStatus = "available" | "unavailable" | "unknown";
type Check = { watcher: WatcherItem; suggestion?: ProactiveSuggestion; bookingVenue?: string; bookingStatus?: BookingStatus; remainingSeats?: number };

function availability(text: string, matched: boolean): Pick<Check, "bookingStatus" | "remainingSeats"> {
  const blocked = /가능하지|매\s*진|품\s*절|(?:예약|입장|예매|접수|신청)\s*(?:불가|마감|종료)|(?:좌석|자리)\s*없|(?<!\d)0명|sold\s*out|\b(?:closed|unavailable|not (?:currently )?(?:open|available))\b/i;
  if (!matched || blocked.test(text)) return { bookingStatus: "unavailable" };
  if (/예정|내일|어제|다음\s*주|이전\s*공지|지난\s*주|취소\s*대기|(?:예약|입장|좌석).{0,15}[?？]/.test(text))
    return { bookingStatus: "unknown" };
  // Require a statement of current stock. Page links and availability questions are insufficient.
  let remainingSeats: number | undefined;
  for (const match of text.matchAll(/잔여\s*(\d+)\s*석/g)) {
    remainingSeats = Math.min(remainingSeats ?? Infinity, Number(match[1]));
  }
  if (remainingSeats !== undefined) return { bookingStatus: remainingSeats ? "available" : "unavailable", remainingSeats };
  const positive = /(?:예약|예매|입장|신청|접수|이용)\s*가능(?:합니다|해요)?(?=$|[!.。！])|^(?:예약\s*재개|좌석\s*오픈)(?:되었습니다|됐습니다)?[!.。！]?$|(?:빈자리|취소표)\s*(?:있음|발생)(?=$|[!.。！])|^(?:open|available)[.!]?$/i;
  return { bookingStatus: positive.test(text) ? "available" : "unknown" };
}

/** Background watcher loop that monitors web pages and pushes proactive suggestions. */
export class WatcherEngine {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly pendingWaits = new Set<() => void>();
  private readonly running = new Map<string, Promise<Check>>();
  onChecked?: (id:string)=>Promise<void>;
  private readonly continuations = new Set<Promise<void>>();

  async drain() {
    this.onChecked=undefined;
    await Promise.allSettled([...this.running.values(), ...this.continuations]);
  }

  async notifyBooking(id:string) {
    if (!this.onChecked) return;
    const task=this.onChecked(id);
    this.continuations.add(task);
    try { await task; } finally { this.continuations.delete(task); }
  }

  constructor(
    private readonly db: FinDatabase,
    private readonly emit: (ev: FinEvent) => void,
    private readonly browser?: BrowserSession,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => this.tick(), 15_000);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const cancel of this.pendingWaits) cancel();
  }

  // Wait outside the MCP request. Share the scheduled read and never shorten the user's interval.
  async nextBookingSignal(id: string, checkedAt: number): Promise<boolean> {
    const watcher = this.db.getWatcher(id);
    if (!watcher?.enabled || watcher.intervalSec > 30) return false;
    const delay = checkedAt + watcher.intervalSec * 1000 - Date.now();
    if (delay > 0 && watcher.lastCheckedAt === checkedAt) {
      const ready = await new Promise<boolean>(resolve => {
        const finish = (ok: boolean) => {
          clearTimeout(timer);
          this.pendingWaits.delete(cancel);
          resolve(ok);
        };
        const cancel = () => finish(false);
        const timer = setTimeout(() => finish(true), delay);
        this.pendingWaits.add(cancel);
      });
      if (!ready) return false;
    }
    const latest = this.db.getWatcher(id);
    if (!latest?.enabled) return false;
    const result = latest.lastCheckedAt === checkedAt ? (await this.checkNow(id)).watcher : latest;
    return result.lastStatus === "triggered" && !!this.db.getWatcher(id)?.enabled;
  }

  private tick(): void {
    const now = Date.now();
    // Keep the idle scan cadence, but wake earlier for an existing watcher's deadline.
    let next = now + 15_000;
    for (const w of this.db.listWatchers()) {
      if (!w.enabled || this.running.has(w.id)) continue;
      const due = (w.lastCheckedAt ?? 0) + Math.max(15, w.intervalSec) * 1000;
      if (due <= now) void this.checkNow(w.id);
      else next = Math.min(next, due);
    }
    this.timer = setTimeout(() => this.tick(), Math.max(1, next - Date.now()));
  }

  createWatcher(params: {
    name: string;
    url: string;
    kind: WatcherItem["kind"];
    renderMode?: "http" | "cdp";
    targetValue: string;
    intervalSec?: number;
  }): WatcherItem {
    const error = watcherError(params.url, params.kind, params.targetValue, params.intervalSec);
    if (error) throw new Error(error);
    const item: WatcherItem = {
      id: `watch_${crypto.randomBytes(6).toString("hex")}`,
      name: params.name.trim() || "웹 감시",
      url: params.url.trim(),
      kind: params.kind,
      renderMode: params.renderMode || "http",
      targetValue: params.targetValue.trim(),
      intervalSec: params.intervalSec ?? 300,
      enabled: true,
      lastStatus: "pending",
      createdAt: Date.now(),
    };
    this.db.upsertWatcher(item);
    this.emit({ type: "state_changed" });
    return item;
  }

  async bookingAvailable(id: string, partySize: number, venue?: string): Promise<boolean> {
    const source = this.db.getWatcher(id);
    if (!source?.enabled || !["keyword_present", "keyword_absent"].includes(source.kind)) return false;
    // A background read may have captured the page before the user approved the call.
    const pending = this.running.get(id);
    if (pending) await pending;
    if (!this.db.getWatcher(id)?.enabled) return false;
    const result = await this.checkNow(id);
    return (!result.bookingVenue || result.bookingVenue === venue?.trim()) && result.bookingStatus === "available" &&
      (result.remainingSeats === undefined || result.remainingSeats >= partySize) &&
      !!this.db.getWatcher(id)?.enabled;
  }

  async checkNow(id: string): Promise<Check> {
    const existing = this.running.get(id);
    if (existing) return existing;
    const check = this.check(id).finally(() => this.running.delete(id));
    this.running.set(id, check);
    // Release the shared read before continuation. Proposal verification must fetch fresh stock.
    const result=await check;
    await this.notifyBooking(id);
    return result;
  }

  private async check(id: string) {
    const watcher = this.db.getWatcher(id);
    if (!watcher) throw new Error(`Watcher not found: ${id}`);

    const unchanged=()=>JSON.stringify(this.db.getWatcher(id))===JSON.stringify(watcher);
    try {
      const error = watcherError(watcher.url, watcher.kind, watcher.targetValue);
      if (error) throw new Error(error);
      let text = "";
      if (watcher.renderMode === "cdp" && this.browser) {
        const snap = await this.browser.readUrlInBackgroundTab(watcher.url);
        text = snap.textExcerpt;
      } else {
        const res = await fetch(watcher.url, {
          headers: { "User-Agent": "Fin-Personal-Watcher/0.3" },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const html = await res.text();
        if (/<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(html)) {
          throw new Error("로그인이 필요합니다. 감시 조건을 확인하지 못했습니다.");
        }
        text = stripHtmlToText(html);
      }
      if (/로그인\s*(?:후|필요|해\s*주세요|하셔야)|(?:카카오|네이버|구글|애플)(?:로|으로)\s*(?:계속하기|로그인)|sign in to continue/i.test(text))
        throw new Error("로그인이 필요합니다. 감시 조건을 확인하지 못했습니다.");
      if (!text.trim()) throw new Error("페이지 내용이 비어 있습니다.");
      // A concurrent edit or deletion invalidates the in-flight read.
      if (!unchanged()) return { watcher };
      const evalRes = evaluateWatcherRule(watcher, text);

      const updated: WatcherItem = {
        ...watcher,
        lastCheckedAt: Date.now(),
        lastStatus: evalRes.triggered ? "triggered" : "ok",
        lastSnapshot: evalRes.snapshot,
        lastMatched: evalRes.triggered,
        lastError: undefined,
      };
      this.db.upsertWatcher(updated);

      let suggestion: ProactiveSuggestion | undefined;
      if (evalRes.triggered && (watcher.kind === "text_change" || !watcher.lastMatched)) {
        suggestion = {
          id: `sug_${crypto.randomBytes(6).toString("hex")}`,
          source: "watcher",
          title: `[감지] ${watcher.name}`,
          body: evalRes.summary,
          prompt: watcher.url,
          status: "active",
          createdAt: Date.now(),
        };
        this.db.upsertSuggestion(suggestion);
        this.emit({ type: "suggestion_created", suggestion });
      }
      this.emit({ type: "state_changed" });
      // Bind a labeled status to the exact venue at both proposal and dispatch.
      const labeled = /^([^/|:：]{1,100}?)\s+(?:\/|\||:|：)\s+(.+)$/.exec(text);
      const bookingVenue = labeled?.[1].trim();
      const status = labeled?.[2] ?? text;
      const matched = evalRes.triggered && (!labeled || evaluateWatcherRule(watcher,status).triggered);
      return { watcher: updated, suggestion, bookingVenue, ...availability(status, matched) };
    } catch (err) {
      // A concurrent edit or deletion invalidates the in-flight read.
      if (!unchanged()) return { watcher };
      const updated: WatcherItem = {
        ...watcher,
        lastCheckedAt: Date.now(),
        lastStatus: "error",
        lastError: err instanceof Error ? err.message : String(err),
      };
      this.db.upsertWatcher(updated);
      this.emit({ type: "state_changed" });
      return { watcher: updated };
    }
  }
}
