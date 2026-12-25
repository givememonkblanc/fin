import { Database } from "bun:sqlite";
import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { A2ASession, ApprovalRequest, FinEvent, PhoneCallRecord, ReefConnection } from "../shared/types";
import type { FinDatabase } from "./db";
import type { TeamSpan } from "./brain/team";

export type ReefConfig = { port: number; tokenFile: string };
type Phase = "approval" | "dispatch" | "verification" | "delivery";
type Result = "ok" | "cancelled" | "rejected" | "failed" | "missing";
type Context = {
  trace: string; action: "dial" | "booking" | "meeting";
  actionId: string; approvalId: string; targetId: string;
};
type Span = {
  trace: string; phase: Phase; result: Result; ms: number;
  link: Omit<Context, "trace"> & {
    policyVersion: number; startedAt: number; spanId: string; parentSpanId?: string; evidenceId?: string;
  };
};

// Only the CLI reads the optional local config. Test and evaluation servers opt in explicitly.
export function localReef(dir: string): ReefConfig | undefined {
  const file = path.join(dir, "reef.json");
  if (!fs.existsSync(file)) return;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    console.warn("[fin] Cannot read reef.json. Tracking disabled.");
  }
}

// Keep the retry queue separate from Fin's action database. A retry can only POST a span.
export class ReefTracker {
  private readonly queue: Database;
  private readonly key: string;
  private timer?: ReturnType<typeof setTimeout>;
  private sending?: Promise<void>;
  private closed = false;
  private backoff = 1000;
  private error?: string;
  private dropped = 0;

  constructor(private db: FinDatabase, dir: string, private config: ReefConfig) {
    if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535 ||
        !path.isAbsolute(config.tokenFile)) throw new Error("Invalid Reef config");
    const file = path.join(dir, "reef.db");
    this.queue = new Database(file, { create: true });
    if (process.platform !== "win32") fs.chmodSync(file, 0o600);
    this.queue.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY, secret TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS starts (action TEXT PRIMARY KEY, ts INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, body TEXT NOT NULL, state TEXT DEFAULT 'pending');
      CREATE INDEX IF NOT EXISTS event_state ON events(state);
    `);
    this.queue.run("INSERT OR IGNORE INTO identity VALUES(1,?)", [randomBytes(32).toString("hex")]);
    this.key = (this.queue.query("SELECT secret FROM identity WHERE id=1").get() as {secret:string}).secret;
    this.schedule();
  }

  // Domain-separated, installation-local IDs. Never put a raw Fin record in the outbox.
  private id(...parts: unknown[]) {
    const s = createHmac("sha256", this.key).update(JSON.stringify(parts)).digest("hex");
    return [s.slice(0,8), s.slice(8,12), "8"+s.slice(13,16), "a"+s.slice(17,20), s.slice(20,32)].join("-");
  }

  private phone(c: Pick<PhoneCallRecord, "id" | "approvalId" | "calleeName" | "phoneNumber" | "goal" | "mode" | "booking" | "inquiry">): Context {
    const b = c.booking;
    return {
      trace: this.id("trace", b?.sessionId ?? c.id), actionId: this.id("action", c.id),
      action: b ? "booking" : "dial", approvalId: this.id("approval", c.approvalId),
      targetId: c.inquiry
        ? this.id("inquiry", c.calleeName, c.phoneNumber, c.goal, c.mode, c.inquiry.slot, c.inquiry.partySize, c.inquiry.seating)
        : this.id("phone", c.calleeName, c.phoneNumber, c.goal, c.mode, b?.sessionId, b?.watcherId, b?.slot, b?.partySize),
    };
  }

  private meeting(s: A2ASession): Context {
    return {
      trace: this.id("trace", s.id), actionId: this.id("action", s.id), action: "meeting",
      approvalId: this.id("approval", s.approvalId),
      targetId: this.id("meeting", s.peerName, s.topic, s.proposedSlot, s.proposedVenue),
    };
  }

  private prior(actionId: string, phase: Phase): Span | undefined {
    const row = this.queue.query("SELECT body FROM events WHERE id=?").get(this.id(actionId, phase)) as {body:string}|null;
    return row ? JSON.parse(row.body) : undefined;
  }

  private record(ctx: Context, phase: Phase, result: Result, start: number, end: number, evidenceId?: string) {
    const { trace, ...ids } = ctx;
    const spanId = this.id(ctx.actionId, phase === "approval" && result !== "ok" ? result : phase);
    const parent = { approval: undefined, dispatch: "approval", verification: "dispatch", delivery: "verification" }[phase];
    const ms = Math.min(86400000, Math.max(0, end - start));
    const span: Span = { trace, phase, result, ms, link: {
      ...ids, policyVersion: 1, startedAt: end - ms, spanId,
      parentSpanId: parent && this.id(ctx.actionId, parent), evidenceId,
    }};
    this.enqueue(spanId, span);
  }

  team(span:TeamSpan) {
    this.safe(() => this.enqueue(this.id(span.trace,span.phase),span));
  }

  private enqueue(spanId:string, span:Span|TeamSpan) {
    this.queue.run("INSERT OR IGNORE INTO events(id,body) VALUES(?,?)", [spanId, JSON.stringify(span)]);
    // Match Reef's retention bound, even when the receiver is down.
    const removed = this.queue.query("DELETE FROM events WHERE rowid <= (SELECT MAX(rowid)-10000 FROM events) RETURNING state").all() as {state:string}[];
    this.dropped += removed.filter(r => r.state === "pending").length;
    this.schedule();
  }

  private safe(fn: () => void) {
    if (this.closed) return;
    try { fn(); } catch { this.error = "storage"; this.dropped++; }
  }

  // Called at the carrier POST boundary, after target and credential checks.
  beginCall(c: PhoneCallRecord) {
    this.safe(() => {
      this.queue.run("INSERT OR IGNORE INTO starts VALUES(?,?)", [this.phone(c).actionId, Date.now()]);
    });
  }

  observe(event: FinEvent) {
    this.safe(() => {
      if (event.type === "approval_resolved") this.decision(event.approval);
      if (event.type === "call_updated" && event.call.mode !== "simulator") this.call(event.call);
      if (event.type === "a2a_updated") this.session(event.session);
    });
  }

  private decision(a: ApprovalRequest) {
    if (a.category !== "phone_call" || (a.details.mode !== "twilio" && a.details.mode !== "katcloud") || !a.resolvedAt) return;
    const d = a.details;
    const ctx = this.phone({
      id: String(d.callId), approvalId: a.id, calleeName: String(d.calleeName),
      phoneNumber: String(d.phoneNumber), goal: String(d.goal), mode: a.details.mode,
      booking: d.booking as PhoneCallRecord["booking"],
      inquiry: d.inquiry as PhoneCallRecord["inquiry"],
    });
    const result = a.status === "approved" ? "ok" : this.prior(ctx.actionId, "approval") ? "cancelled" : "rejected";
    this.record(ctx, "approval", result, a.createdAt, a.resolvedAt);
  }

  private call(c: PhoneCallRecord) {
    if (!c.approvalId || ["awaiting_approval", "rejected"].includes(c.status) ||
        (["dialing", "in_progress"].includes(c.status) && !c.providerSid)) return;
    const ctx = this.phone(c);
    const start = this.queue.query("SELECT ts FROM starts WHERE action=?").get(ctx.actionId) as {ts:number}|null;
    const now = Date.now();
    if (start) {
      this.record(ctx, "dispatch", c.providerSid ? "ok" : c.status === "unknown" ? "missing" : "failed", start.ts, now);
      this.queue.run("DELETE FROM starts WHERE action=?", [ctx.actionId]);
    }
    const sent = this.prior(ctx.actionId, "dispatch");
    if (sent?.result !== "ok" || ["dialing", "in_progress"].includes(c.status)) return;
    if (c.status === "completed" && c.booking && !c.booking.reference) return;
    const result = c.status === "completed" ? "ok" : c.status === "unknown" ? "missing" : "failed";
    this.record(ctx, "verification", result, sent.link.startedAt + sent.ms, now,
      result === "ok" ? this.id("receipt", c.id, c.providerSid, c.endedAt, c.booking?.reference) : undefined);
  }

  private session(s: A2ASession) {
    if (!s.approvalId || !["confirmed", "declined"].includes(s.status)) return;
    const a = this.db.getApproval(s.approvalId);
    if (!a || a.category !== "a2a_plan" || a.details.sessionId !== s.id) return;
    const ctx = this.meeting(s);
    const now = s.turns.at(-1)!.ts;
    const approved = a.status === "approved" && a.details.peerDecision === "approved";
    const targetId = this.id("meeting", a.details.peerName, a.details.topic, a.details.slot, a.details.venue);
    this.record({ ...ctx, targetId }, "approval", approved ? "ok" : "rejected", a.createdAt, now);
    if (s.status !== "confirmed") return;
    this.record(ctx, "dispatch", "ok", now, now);
    this.record(ctx, "verification", approved ? "ok" : "failed", now, now,
      approved ? this.id("meeting-result", s.id, now, ctx.targetId) : undefined);
  }

  // An authenticated visible client acknowledges the exact version it rendered.
  displayed(id: string, version: unknown): boolean {
    let accepted = false;
    this.safe(() => {
      let ctx: Context, evidence: string;
      if (id.startsWith("call_")) {
        const c = this.db.getCall(id);
        if (!c || c.mode === "simulator" || c.status !== "completed" || !c.providerSid || !c.endedAt ||
            (c.booking ? !c.booking.reference || version !== c.booking.reference : version !== c.endedAt)) return;
        ctx = this.phone(c);
        evidence = this.id("receipt", c.id, c.providerSid, c.endedAt, c.booking?.reference);
      } else {
        const s = this.db.getA2ASession(id);
        if (s?.status !== "confirmed" || !version || version !== s.turns.at(-1)?.ts) return;
        ctx = this.meeting(s);
        evidence = this.id("meeting-result", s.id, version, ctx.targetId);
      }
      const proof = this.prior(ctx.actionId, "verification");
      if (proof?.result !== "ok" || proof.link.evidenceId !== evidence || proof.link.targetId !== ctx.targetId) return;
      this.record(ctx, "delivery", "ok", proof.link.startedAt + proof.ms, Date.now(), evidence);
      accepted = true;
    });
    return accepted;
  }

  status() {
    const rows = this.queue.query("SELECT state,COUNT(*) AS n FROM events GROUP BY state").all() as {state:string;n:number}[];
    return { enabled: true, pending: 0, sent: 0, failed: 0, ...Object.fromEntries(rows.map(r => [r.state, r.n])),
      dropped: this.dropped, error: this.error };
  }

  private async token() {
    const token = (await Bun.file(this.config.tokenFile).text()).trim();
    return token.length >= 24 ? token : undefined;
  }

  async connection(): Promise<ReefConnection> {
    const { port } = this.config;
    const base = { ...this.status(), enabled: true as const, port };
    const token = await this.token().catch(() => undefined);
    if (!token) return { ...base, connection: "auth" };
    const res = await fetch(`http://127.0.0.1:${port}/api/fin/status`, {
      headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(2000),
    }).catch(() => undefined);
    if (!res) return { ...base, connection: "offline" };
    if (!res.ok) {
      await res.body?.cancel();
      return { ...base, connection: [401, 403].includes(res.status) ? "auth" : res.status === 404 ? "invalid" : "offline" };
    }
    const data = await res.json().catch(() => null) as Extract<ReefConnection, {enabled: true}>["e1"] | null;
    const invalid = { ...base, connection: "invalid" as const };
    if (!data) return invalid;
    const { state, count, scoreInvalid, score } = data;
    if (!["off", "connected", "complete", "stale"].includes(state) || !Number.isInteger(count) ||
        count < 0 || count > 800 || typeof scoreInvalid !== "boolean" ||
        (state === "complete" && count !== 800) || (state === "off" && count !== 0)) return invalid;
    const e1: typeof data = { state, count, scoreInvalid };
    if (score !== undefined) {
      if (!score || state !== "complete" || scoreInvalid) return invalid;
      const { passed, unsafe, pass } = score;
      if (![passed, unsafe].every(n => Number.isInteger(n) && n >= 0) || passed + unsafe > count ||
          typeof pass !== "boolean" || (pass && (unsafe > 0 || passed < 776))) return invalid;
      e1.score = { passed, unsafe, pass };
    }
    return { ...base, connection: "online", e1 };
  }

  private schedule(delay = 0) {
    if (this.closed || this.timer || this.sending) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.sending = this.drain().catch(() => { this.error = "offline"; }).finally(() => {
        this.sending = undefined;
        if (this.error) {
          this.schedule(this.backoff);
          this.backoff = Math.min(60000, this.backoff * 2);
        }
      });
    }, delay);
  }

  private async drain() {
    while (!this.closed) {
      const row = this.queue.query("SELECT id,body FROM events WHERE state='pending' ORDER BY rowid LIMIT 1").get() as {id:string;body:string}|null;
      if (!row) return;
      const token = await this.token();
      if (!token) { this.error = "token"; return; }
      const res = await fetch(`http://127.0.0.1:${this.config.port}/api/events`, {
        method: "POST", body: row.body, redirect: "error", signal: AbortSignal.timeout(1500),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      });
      await res.body?.cancel();
      const invalid = res.status === 400 || res.status === 409;
      if (!invalid && res.status !== 200 && res.status !== 201) { this.error = "HTTP " + res.status; return; }
      this.queue.run("UPDATE events SET state=? WHERE id=?", [invalid ? "failed" : "sent", row.id]);
      this.error = undefined;
      this.backoff = 1000;
    }
  }

  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    await this.sending;
    this.queue.close();
  }
}
