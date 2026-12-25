import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { Database } from "bun:sqlite";

import type {
  Assignment,
  A2APeer,
  A2ASession,
  ApprovalRequest,
  AuditLogItem,
  ChatMessage,
  ChatThread,
  PhoneCallRecord,
  ProactiveSuggestion,
  VaultProfile,
  WatcherItem,
} from "../shared/types";
import { actionApprovalMs } from "../shared/types";
import { ensurePrivateDir } from "./auth";

export const DEFAULT_VAULT: VaultProfile = {
  ownerName: "Dohyeon",
  location: "Seoul, Gangnam",
  preferredCuisines: ["일식", "한식", "파스타", "카페"],
  freeSlots: [
    "오늘 19:00-21:30",
    "내일 12:00-14:00",
    "내일 19:00-22:00",
    "이번 주 토요일 13:00-18:00",
  ],
  notes: "결제·예약·전화 발신 전에는 반드시 나에게 먼저 승인 요청할 것.",
  mantaBackend: "auto",
  mantaHubUrl: "http://127.0.0.1:7700",
  mantaHubToken: "",
  telegramBotToken: "",
  telegramAllowedChatId: "",
  calendarIcsUrl: "",
  phoneProvider: "auto",
  katApiKey: "", katGroupId: "", katAgentId: "", katChannelId: "", katGoalField: "goal",
  twilioAccountSid: "",
  twilioAuthToken: "",
  twilioFromNumber: "",
  publicBaseUrl: "",
};

// Resume evidence stays on the server, including the peer credential fingerprint.
export function publicMessage(msg:ChatMessage):ChatMessage {
  if (!msg.bookingProgress?.resume) return msg;
  const {resume, ...bookingProgress}=msg.bookingProgress;
  return {...msg, bookingProgress};
}

/** Persistent local SQLite store for Fin (0600 permissions on POSIX). */
export class FinDatabase {
  private readonly db: Database;
  readonly katEnv = Object.fromEntries(Object.entries({
    katApiKey: process.env.KATCLOUD_API_KEY, katGroupId: process.env.KATCLOUD_GROUP_ID,
    katAgentId: process.env.KATCLOUD_AGENT_ID, katChannelId: process.env.KATCLOUD_CALLER_CHANNEL_ID,
    katGoalField: process.env.KATCLOUD_GOAL_FIELD,
  }).filter(([,value]) => value?.trim()).map(([key,value]) => [key,value!.trim()]));

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      ensurePrivateDir(path.dirname(dbPath));
    }
    this.db = new Database(dbPath, { create: true });
    if (dbPath !== ":memory:" && process.platform !== "win32" && fs.existsSync(dbPath)) {
      try {
        fs.chmodSync(dbPath, 0o600);
      } catch {
        // ignore
      }
    }
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.migrate();
    // Invalidate old approvals on an environment change without persisting env credentials.
    const fingerprint = createHash("sha256").update(JSON.stringify(this.katEnv)).digest("hex");
    const prior = this.db.query("SELECT value FROM kv WHERE key = 'kat_env'").get() as {value:string}|null;
    if (prior?.value !== fingerprint) this.db.transaction(() => {
      if (prior || Object.keys(this.katEnv).length) this.db.query("INSERT OR REPLACE INTO kv VALUES ('sender_revision', ?)").run(crypto.randomUUID());
      this.db.query("INSERT OR REPLACE INTO kv VALUES ('kat_env', ?)").run(fingerprint);
    })();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assignments (
        thread_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS assignments_due ON assignments(state, due_at);
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        steps_json TEXT,
        approval_id TEXT,
        screenshot TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at);
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        details_json TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER,
        resolution_note TEXT
      );
      CREATE TABLE IF NOT EXISTS device_dispatch (
        approval_id TEXT PRIMARY KEY,
        args_json TEXT NOT NULL,
        state TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS suggestions (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS watchers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        kind TEXT NOT NULL,
        render_mode TEXT NOT NULL DEFAULT 'http',
        target_value TEXT NOT NULL,
        interval_sec INTEGER NOT NULL,
        enabled INTEGER NOT NULL,
        last_checked_at INTEGER,
        last_status TEXT NOT NULL,
        last_snapshot TEXT,
        last_error TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS calls (
        id TEXT PRIMARY KEY,
        callee_name TEXT NOT NULL,
        phone_number TEXT NOT NULL,
        goal TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        transcript_json TEXT NOT NULL,
        summary TEXT,
        approval_id TEXT,
        created_at INTEGER NOT NULL,
        ended_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS a2a_peers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        endpoint_url TEXT NOT NULL,
        shared_secret TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS a2a_sessions (
        id TEXT PRIMARY KEY,
        peer_id TEXT NOT NULL,
        peer_name TEXT NOT NULL,
        topic TEXT NOT NULL,
        status TEXT NOT NULL,
        proposed_slot TEXT,
        proposed_venue TEXT,
        turns_json TEXT NOT NULL,
        approval_id TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit_log (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        risk TEXT NOT NULL,
        tainted INTEGER NOT NULL,
        decision TEXT NOT NULL,
        reason TEXT NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts DESC);
    `);
    try {
      this.db.exec("ALTER TABLE watchers ADD COLUMN render_mode TEXT NOT NULL DEFAULT 'http';");
    } catch {
      // column already exists
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('a2a_peers') WHERE name='peer_group'").get()) {
      this.db.exec("ALTER TABLE a2a_peers ADD COLUMN peer_group TEXT");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('calls') WHERE name='provider_sid'").get()) {
      this.db.exec("ALTER TABLE calls ADD COLUMN provider_sid TEXT");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('calls') WHERE name='booking_json'").get()) {
      this.db.exec("ALTER TABLE calls ADD COLUMN booking_json TEXT");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('calls') WHERE name='inquiry_json'").get()) {
      this.db.exec("ALTER TABLE calls ADD COLUMN inquiry_json TEXT");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('messages') WHERE name='booking_json'").get()) {
      this.db.exec("ALTER TABLE messages ADD COLUMN booking_json TEXT");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS message_watch ON messages(json_extract(booking_json, '$.watcherId'))");
    this.db.exec("CREATE INDEX IF NOT EXISTS message_booking ON messages(json_extract(booking_json, '$.sessionId'))");
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS booking_session ON calls(json_extract(booking_json, '$.sessionId'))");
    if (!this.db.query("SELECT 1 FROM pragma_table_info('watchers') WHERE name='last_matched'").get()) {
      this.db.exec("ALTER TABLE watchers ADD COLUMN last_matched INTEGER");
    }
  }

  close(): void {
    this.db.close();
  }

  // --- Vault ---
  getVault(): VaultProfile {
    return { ...this.storedVault(), ...this.katEnv };
  }

  private storedVault(): VaultProfile {
    const row = this.db.query("SELECT value FROM kv WHERE key = 'vault'").get() as
      | { value: string }
      | null;
    if (!row) return { ...DEFAULT_VAULT };
    try {
      return { ...DEFAULT_VAULT, ...JSON.parse(row.value) };
    } catch {
      return { ...DEFAULT_VAULT };
    }
  }

  saveVault(partial: Partial<VaultProfile>): VaultProfile {
    const current = this.storedVault();
    const merged = { ...current, ...partial };
    this.db.transaction(() => {
      if (merged.mantaHubUrl !== current.mantaHubUrl || merged.mantaHubToken !== current.mantaHubToken) {
        // A node ID is meaningful only within the hub account that issued it.
        this.db.run("UPDATE device_dispatch SET state = 'invalid' WHERE state = 'pending'");
      }
      // A change and subsequent reversal must not revive a previously issued call card.
      if (merged.phoneProvider !== current.phoneProvider || merged.katApiKey !== current.katApiKey ||
          merged.katAgentId !== current.katAgentId || merged.katChannelId !== current.katChannelId ||
          merged.katGroupId !== current.katGroupId || merged.katGoalField !== current.katGoalField ||
          merged.twilioAccountSid !== current.twilioAccountSid || merged.twilioAuthToken !== current.twilioAuthToken ||
          merged.twilioFromNumber !== current.twilioFromNumber || merged.publicBaseUrl !== current.publicBaseUrl ||
          merged.ownerName !== current.ownerName) {
        this.db.query("INSERT OR REPLACE INTO kv VALUES ('sender_revision', ?)").run(crypto.randomUUID());
      }
      this.db.query("INSERT OR REPLACE INTO kv VALUES ('vault', ?)").run(JSON.stringify(merged));
    })();
    return { ...merged, ...this.katEnv };
  }

  senderRevision(): string {
    const row = this.db.query("SELECT value FROM kv WHERE key = 'sender_revision'").get() as {value:string} | null;
    return row?.value ?? "initial";
  }

  createAssignment(task: Assignment) {
    this.db.transaction(() => {
      this.db.run("INSERT INTO assignments VALUES(?,?,?,?,?)",
        [task.threadId, task.state, task.dueAt, task.revision, JSON.stringify(task)]);
      this.upsertThread({ id: task.threadId, title: task.goal.slice(0,48), status: "idle",
        createdAt: task.createdAt, updatedAt: task.updatedAt });
    })();
  }

  assignments(dueBy?: number): Assignment[] {
    const result = dueBy === undefined
      ? this.db.query("SELECT payload FROM assignments WHERE state!='done' OR thread_id IN (SELECT thread_id FROM assignments WHERE state='done' ORDER BY rowid DESC LIMIT 50) ORDER BY rowid DESC").all()
      : this.db.query("SELECT payload FROM assignments WHERE state='scheduled' AND due_at<=? ORDER BY due_at, rowid LIMIT 10").all(dueBy);
    return (result as {payload:string}[]).map(row => JSON.parse(row.payload));
  }

  assignment(id: string): Assignment | undefined {
    const row = this.db.query("SELECT payload FROM assignments WHERE thread_id=?").get(id) as {payload:string}|null;
    return row ? JSON.parse(row.payload) : undefined;
  }

  updateAssignment(task: Assignment, state: Assignment["state"], reason?: Assignment["reason"], dueAt=task.dueAt) {
    const next: Assignment = {...task, state, reason, dueAt, revision: task.revision+1, updatedAt: Date.now(),
      runs: task.runs + (state === "running" ? 1 : 0)};
    const result = this.db.run("UPDATE assignments SET state=?,due_at=?,revision=?,payload=? WHERE thread_id=? AND revision=?",
      [state,dueAt,next.revision,JSON.stringify(next),task.threadId,task.revision]);
    return result.changes ? next : undefined;
  }

  hasPendingApproval(threadId: string) {
    return !!this.db.query("SELECT 1 FROM approvals WHERE thread_id=? AND status='pending' LIMIT 1").get(threadId);
  }

  // --- Threads & Messages ---
  listThreads(): ChatThread[] {
    const rows = this.db
      .query("SELECT * FROM threads ORDER BY updated_at DESC LIMIT 50")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      status: r.status as ChatThread["status"],
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));
  }

  upsertThread(thread: ChatThread): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO threads (id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(thread.id, thread.title, thread.status, thread.createdAt, thread.updatedAt);
  }

  getThread(id: string): ChatThread | null {
    const r = this.db.query("SELECT * FROM threads WHERE id = ?").get(id) as Record<
      string,
      unknown
    > | null;
    if (!r) return null;
    return {
      id: String(r.id),
      title: String(r.title),
      status: r.status as ChatThread["status"],
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  isLatestUserMessage(threadId: string, id: string): boolean {
    const row = this.db.query("SELECT id FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(threadId) as { id: string } | null;
    return row?.id === id;
  }

  listMessages(threadId: string, limit = 200): ChatMessage[] {
    const rows = this.db
      .query("SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(threadId,limit) as Array<Record<string, unknown>>;
    return rows.reverse().map(r => this.readMessage(r));
  }

  bookingSource(thread:string,id:string) {
    return this.db.query("SELECT content,created_at AS started FROM messages WHERE thread_id=? AND id=? AND role='user'")
      .get(thread,id) as {content:string; started:number} | null;
  }

  waitingBooking(watcherId:string) {
    const row = this.db.query(`SELECT * FROM messages WHERE json_extract(booking_json,'$.watcherId')=?
      AND json_extract(booking_json,'$.state')='waiting'
      AND json_extract(booking_json,'$.waitingFor') IN ('signal','retry')
      AND json_extract(booking_json,'$.sessionId') IS NULL`).get(watcherId) as Record<string,unknown> | null;
    return row && this.readMessage(row);
  }

  // Acquire the exact saved checkpoint before any asynchronous work, including a fresh stock read.
  claimBooking(msg:ChatMessage) {
    if (!msg.bookingProgress || msg.bookingProgress.state!=="waiting") return false;
    return this.db.query(`UPDATE messages SET booking_json=json_set(booking_json,'$.state','running')
      WHERE id=? AND booking_json=?`).run(msg.id,JSON.stringify(msg.bookingProgress)).changes===1;
  }

  openBookings() {
    return (this.db.query(`SELECT * FROM messages WHERE booking_json IS NOT NULL
      AND json_extract(booking_json,'$.state') IN ('waiting','running')`).all() as Record<string,unknown>[]).map(row=>this.readMessage(row));
  }

  bookingMessage(sessionId:string) {
    const row = this.db.query("SELECT * FROM messages WHERE json_extract(booking_json, '$.sessionId') = ?")
      .get(sessionId) as Record<string,unknown> | null;
    return row && this.readMessage(row);
  }

  private readMessage(r:Record<string,unknown>): ChatMessage {
    return {
      bookingProgress: r.booking_json ? JSON.parse(String(r.booking_json)) : undefined,
      id: String(r.id),
      threadId: String(r.thread_id),
      role: r.role as ChatMessage["role"],
      content: String(r.content),
      steps: r.steps_json ? JSON.parse(String(r.steps_json)) : undefined,
      approvalId: r.approval_id ? String(r.approval_id) : undefined,
      screenshotDataUrl: r.screenshot ? String(r.screenshot) : undefined,
      createdAt: Number(r.created_at),
    };
  }

  upsertMessage(msg: ChatMessage): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO messages (id, thread_id, role, content, steps_json, approval_id, screenshot, created_at, booking_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        msg.id,
        msg.threadId,
        msg.role,
        msg.content,
        msg.steps ? JSON.stringify(msg.steps) : null,
        msg.approvalId ?? null,
        msg.screenshotDataUrl ?? null,
        msg.createdAt,
        msg.bookingProgress ? JSON.stringify(msg.bookingProgress) : null,
      );
  }

  // --- Approvals ---
  expireStaleLiveApprovals(): void {
    this.db.run(`UPDATE approvals SET resolution_note = '재시작으로 기기 실행 결과 미확인 · 자동 재실행하지 않습니다.'
      WHERE status = 'approved' AND id IN (
        SELECT approval_id FROM device_dispatch WHERE state IN ('pending', 'sending')
      )`);
    this.db.run(`UPDATE device_dispatch SET state = 'unknown'
      WHERE state IN ('pending','sending') AND approval_id IN (SELECT id FROM approvals WHERE status = 'approved')`);
    this.db.query(`
      UPDATE approvals SET status = 'rejected', resolved_at = ?, resolution_note = '서버 재시작으로 만료됨'
      WHERE status = 'pending' AND (
        json_extract(details_json, '$.mantaPermission') = 1 OR
        json_extract(details_json, '$.fromMantaMcp') = 1
      )
    `).run(Date.now());
    this.db.exec(`
      UPDATE threads SET status = 'idle'
      WHERE status = 'waiting_approval' AND NOT EXISTS (
        SELECT 1 FROM approvals WHERE thread_id = threads.id AND status = 'pending'
      )
    `);
  }

  listApprovals(): ApprovalRequest[] {
    const rows = this.db
      .query("SELECT * FROM approvals WHERE status='pending' OR id IN (SELECT id FROM approvals ORDER BY created_at DESC LIMIT 100) ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(rowToApproval);
  }

  getApproval(id: string): ApprovalRequest | null {
    const r = this.db.query("SELECT * FROM approvals WHERE id = ?").get(id) as Record<
      string,
      unknown
    > | null;
    return r ? rowToApproval(r) : null;
  }

  cancelUndispatched(id: string): boolean {
    // Competes with the same SQLite write that claims the external action.
    return this.db.query(`UPDATE approvals SET status = 'rejected', resolved_at = ?, resolution_note = '실행 전 취소'
      WHERE id = ? AND status = 'approved' AND (
        (category = 'phone_call' AND EXISTS (
          SELECT 1 FROM calls WHERE approval_id = approvals.id AND status = 'awaiting_approval'
        )) OR (category = 'device_action' AND EXISTS (
          SELECT 1 FROM device_dispatch WHERE approval_id = approvals.id AND state = 'pending'
        ))
      )`).run(Date.now(), id).changes === 1;
  }

  resolvePendingApproval(a: ApprovalRequest): boolean {
    return this.db.query(`
      UPDATE approvals SET status = ?, resolved_at = ?, resolution_note = ?
      WHERE id = ? AND status = 'pending'
    `).run(a.status, a.resolvedAt ?? null, a.resolutionNote ?? null, a.id).changes === 1;
  }

  // Both agent and MCP must consume the exact command that the user saw, at most once.
  deviceReady(approvalId: string, args: unknown): boolean {
    return !!this.db.query(`SELECT 1 FROM device_dispatch
      WHERE approval_id = ? AND args_json = ? AND state = 'pending'`)
      .get(approvalId, JSON.stringify(args) ?? "");
  }

  claimDevice(approvalId: string, threadId: string, args: unknown): boolean {
    return this.db.query(`UPDATE device_dispatch SET state = 'sending'
      WHERE approval_id = ? AND args_json = ? AND state = 'pending'
        AND EXISTS (SELECT 1 FROM approvals WHERE id = device_dispatch.approval_id
          AND thread_id = ? AND category = 'device_action' AND status = 'approved' AND created_at > ?
          AND COALESCE(json_extract(details_json,'$.stagedArgs'),json_extract(details_json,'$.args')) = device_dispatch.args_json)`)
      .run(approvalId, JSON.stringify(args), threadId, Date.now() - actionApprovalMs).changes === 1;
  }

  finishDevice(approvalId: string, state: "completed" | "failed" | "unknown"): void {
    const note = state === "completed" ? "기기 명령 완료" : state === "failed" ? "기기 명령 실패"
      : "기기 실행 결과 미확인 · 재실행 전에 기기를 확인해 주세요.";
    this.db.transaction(() => {
      const changed = this.db.query("UPDATE device_dispatch SET state = ? WHERE approval_id = ? AND state = 'sending'")
        .run(state, approvalId);
      if (changed.changes) this.db.query("UPDATE approvals SET resolution_note = ? WHERE id = ?").run(note, approvalId);
    })();
  }

  upsertApproval(a: ApprovalRequest): void {
    if (a.category === "device_action" && a.status === "pending") {
      const args = a.details.stagedTool === "device_action" ? a.details.stagedArgs
        : a.details.tool === "device_action" ? a.details.args : undefined;
      if (args) this.db.query("INSERT OR IGNORE INTO device_dispatch VALUES (?, ?, 'pending')")
        .run(a.id, JSON.stringify(args));
    }
    this.db
      .query(
        "INSERT OR REPLACE INTO approvals (id, thread_id, category, title, summary, details_json, status, created_at, resolved_at, resolution_note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        a.id,
        a.threadId,
        a.category,
        a.title,
        a.summary,
        JSON.stringify(a.details),
        a.status,
        a.createdAt,
        a.resolvedAt ?? null,
        a.resolutionNote ?? null,
      );
  }

  // --- Proactive Suggestions ---
  listSuggestions(): ProactiveSuggestion[] {
    const rows = this.db
      .query("SELECT * FROM suggestions ORDER BY created_at DESC LIMIT 50")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      source: r.source as ProactiveSuggestion["source"],
      title: String(r.title),
      body: String(r.body),
      prompt: String(r.prompt),
      status: r.status as ProactiveSuggestion["status"],
      createdAt: Number(r.created_at),
    }));
  }

  markInterruptedSuggestions(): void {
    this.db.run("UPDATE suggestions SET status = 'unknown' WHERE status = 'processing'");
  }

  changeSuggestionStatus(id: string, from: ProactiveSuggestion["status"], to: ProactiveSuggestion["status"]): boolean {
    return this.db.query("UPDATE suggestions SET status = ? WHERE id = ? AND status = ?")
      .run(to, id, from).changes === 1;
  }

  upsertSuggestion(s: ProactiveSuggestion): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO suggestions (id, source, title, body, prompt, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(s.id, s.source, s.title, s.body, s.prompt, s.status, s.createdAt);
  }

  // --- Watchers ---
  listWatchers(): WatcherItem[] {
    const rows = this.db
      .query("SELECT * FROM watchers ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(rowToWatcher);
  }

  getWatcher(id: string): WatcherItem | null {
    const r = this.db.query("SELECT * FROM watchers WHERE id = ?").get(id) as Record<
      string,
      unknown
    > | null;
    return r ? rowToWatcher(r) : null;
  }

  upsertWatcher(w: WatcherItem): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO watchers (id, name, url, kind, render_mode, target_value, interval_sec, enabled, last_checked_at, last_status, last_snapshot, last_error, last_matched, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        w.id,
        w.name,
        w.url,
        w.kind,
        w.renderMode || "http",
        w.targetValue,
        w.intervalSec,
        w.enabled ? 1 : 0,
        w.lastCheckedAt ?? null,
        w.lastStatus,
        w.lastSnapshot ?? null,
        w.lastError ?? null,
        w.lastMatched === undefined ? null : Number(w.lastMatched),
        w.createdAt,
      );
  }

  deleteWatcher(id: string): void {
    this.db.query("DELETE FROM watchers WHERE id = ?").run(id);
  }

  // --- Phone Calls ---
  listCalls(): PhoneCallRecord[] {
    const rows = this.db
      .query("SELECT * FROM calls ORDER BY created_at DESC LIMIT 50")
      .all() as Array<Record<string, unknown>>;
    return rows.map(rowToCall);
  }

  getCall(id: string): PhoneCallRecord | null {
    const r = this.db.query("SELECT * FROM calls WHERE id = ?").get(id) as Record<
      string,
      unknown
    > | null;
    return r ? rowToCall(r) : null;
  }

  getBookingCall(sessionId: string): PhoneCallRecord | null {
    const row = this.db.query("SELECT * FROM calls WHERE json_extract(booking_json, '$.sessionId') = ?")
      .get(sessionId) as Record<string, unknown> | null;
    return row && rowToCall(row);
  }

  claimCall(id: string, approvalId: string): boolean {
    return this.db.query(`
      UPDATE calls SET status = 'dialing'
      WHERE id = ? AND status = 'awaiting_approval' AND approval_id = ?
      AND EXISTS (SELECT 1 FROM approvals WHERE id = calls.approval_id AND status = 'approved'
        AND category = 'phone_call' AND created_at > ?
        AND json_extract(details_json,'$.callId') = calls.id
        AND json_extract(details_json,'$.calleeName') = calls.callee_name
        AND json_extract(details_json,'$.phoneNumber') = calls.phone_number
        AND json_extract(details_json,'$.goal') = calls.goal
        AND json_extract(details_json,'$.inquiry') IS calls.inquiry_json
        AND json_extract(details_json,'$.booking') IS calls.booking_json
        AND json_extract(details_json,'$.mode') = calls.mode
        AND (calls.mode = 'simulator' OR json_extract(details_json,'$.senderRevision') =
          COALESCE((SELECT value FROM kv WHERE key = 'sender_revision'), 'initial')))
    `).run(id, approvalId, Date.now() - actionApprovalMs).changes === 1;
  }

  unfinishedCalls(): PhoneCallRecord[] {
    return (this.db.query(`
      SELECT * FROM calls WHERE mode IN ('twilio','katcloud') AND (status IN ('dialing','in_progress') OR (
        status = 'awaiting_approval' AND approval_id IN (SELECT id FROM approvals WHERE status = 'approved')
      ))
    `).all() as Array<Record<string, unknown>>).map(rowToCall);
  }

  stageCall(call: PhoneCallRecord, approval: ApprovalRequest): void {
    this.db.transaction(() => {
      this.upsertCall(call);
      this.upsertApproval(approval);
    })();
  }

  upsertCall(c: PhoneCallRecord): void {
    this.db
      .query(
        `INSERT INTO calls (id, callee_name, phone_number, goal, mode, status, transcript_json, summary,
          approval_id, created_at, ended_at, provider_sid, booking_json, inquiry_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET callee_name=excluded.callee_name, phone_number=excluded.phone_number,
          goal=excluded.goal, mode=excluded.mode, status=excluded.status, transcript_json=excluded.transcript_json,
          summary=excluded.summary, approval_id=excluded.approval_id, ended_at=excluded.ended_at,
          provider_sid=excluded.provider_sid, booking_json=excluded.booking_json, inquiry_json=excluded.inquiry_json`,
      )
      .run(
        c.id,
        c.calleeName,
        c.phoneNumber,
        c.goal,
        c.mode,
        c.status,
        JSON.stringify(c.transcript),
        c.summary ?? null,
        c.approvalId ?? null,
        c.createdAt,
        c.endedAt ?? null,
        c.providerSid ?? null,
        c.booking ? JSON.stringify(c.booking) : null,
        c.inquiry ? JSON.stringify(c.inquiry) : null,
      );
  }

  // --- A2A Peers & Sessions ---
  listPeers(): A2APeer[] {
    const rows = this.db
      .query("SELECT * FROM a2a_peers ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      group: r.peer_group ? String(r.peer_group) : undefined,
      endpointUrl: String(r.endpoint_url),
      sharedSecret: r.shared_secret ? String(r.shared_secret) : undefined,
      createdAt: Number(r.created_at),
    }));
  }

  upsertPeer(p: A2APeer): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO a2a_peers (id, name, endpoint_url, shared_secret, created_at, peer_group) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(p.id, p.name, p.endpointUrl, p.sharedSecret ?? null, p.createdAt, p.group ?? null);
  }

  deletePeer(id: string): void {
    this.db.query("DELETE FROM a2a_peers WHERE id = ?").run(id);
  }

  listA2ASessions(): A2ASession[] {
    const rows = this.db
      .query("SELECT * FROM a2a_sessions ORDER BY created_at DESC LIMIT 50")
      .all() as Array<Record<string, unknown>>;
    return rows.map(rowToA2ASession);
  }

  getA2ASession(id: string): A2ASession | null {
    const r = this.db.query("SELECT * FROM a2a_sessions WHERE id = ?").get(id) as Record<
      string,
      unknown
    > | null;
    return r ? rowToA2ASession(r) : null;
  }

  upsertA2ASession(s: A2ASession): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO a2a_sessions (id, peer_id, peer_name, topic, status, proposed_slot, proposed_venue, turns_json, approval_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        s.id,
        s.peerId,
        s.peerName,
        s.topic,
        s.status,
        s.proposedSlot ?? null,
        s.proposedVenue ?? null,
        JSON.stringify(s.turns),
        s.approvalId ?? null,
        s.createdAt,
      );
  }

  // --- Sentinel Audit Log ---
  insertAudit(entry: AuditLogItem): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO audit_log (id, thread_id, tool, risk, tainted, decision, reason, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        entry.id,
        entry.threadId,
        entry.tool,
        entry.risk,
        entry.tainted ? 1 : 0,
        entry.decision,
        entry.reason,
        entry.ts,
      );
  }

  listAudit(limit = 60): AuditLogItem[] {
    const rows = this.db
      .query("SELECT * FROM audit_log ORDER BY ts DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      threadId: String(r.thread_id),
      tool: String(r.tool),
      risk: r.risk as AuditLogItem["risk"],
      tainted: Boolean(r.tainted),
      decision: r.decision as AuditLogItem["decision"],
      reason: String(r.reason),
      ts: Number(r.ts),
    }));
  }
}

function rowToApproval(r: Record<string, unknown>): ApprovalRequest {
  return {
    id: String(r.id),
    threadId: String(r.thread_id),
    category: r.category as ApprovalRequest["category"],
    title: String(r.title),
    summary: String(r.summary),
    details: JSON.parse(String(r.details_json || "{}")),
    status: r.status as ApprovalRequest["status"],
    createdAt: Number(r.created_at),
    resolvedAt: r.resolved_at ? Number(r.resolved_at) : undefined,
    resolutionNote: r.resolution_note ? String(r.resolution_note) : undefined,
  };
}

function rowToWatcher(r: Record<string, unknown>): WatcherItem {
  return {
    id: String(r.id),
    name: String(r.name),
    url: String(r.url),
    kind: r.kind as WatcherItem["kind"],
    renderMode: (r.render_mode as WatcherItem["renderMode"]) || "http",
    targetValue: String(r.target_value),
    intervalSec: Number(r.interval_sec),
    enabled: Boolean(r.enabled),
    lastCheckedAt: r.last_checked_at ? Number(r.last_checked_at) : undefined,
    lastStatus: r.last_status as WatcherItem["lastStatus"],
    lastMatched: r.last_matched == null ? r.last_status === "triggered" : Boolean(r.last_matched),
    lastSnapshot: r.last_snapshot ? String(r.last_snapshot) : undefined,
    lastError: r.last_error ? String(r.last_error) : undefined,
    createdAt: Number(r.created_at),
  };
}

function rowToCall(r: Record<string, unknown>): PhoneCallRecord {
  return {
    id: String(r.id),
    calleeName: String(r.callee_name),
    phoneNumber: String(r.phone_number),
    goal: String(r.goal),
    mode: r.mode as PhoneCallRecord["mode"],
    status: r.status as PhoneCallRecord["status"],
    transcript: JSON.parse(String(r.transcript_json || "[]")),
    summary: r.summary ? String(r.summary) : undefined,
    approvalId: r.approval_id ? String(r.approval_id) : undefined,
    createdAt: Number(r.created_at),
    providerSid: r.provider_sid ? String(r.provider_sid) : undefined,
    inquiry: r.inquiry_json ? JSON.parse(String(r.inquiry_json)) : undefined,
    booking: r.booking_json ? JSON.parse(String(r.booking_json)) : undefined,
    endedAt: r.ended_at ? Number(r.ended_at) : undefined,
  };
}

function rowToA2ASession(r: Record<string, unknown>): A2ASession {
  return {
    id: String(r.id),
    peerId: String(r.peer_id),
    peerName: String(r.peer_name),
    topic: String(r.topic),
    status: r.status as A2ASession["status"],
    proposedSlot: r.proposed_slot ? String(r.proposed_slot) : undefined,
    proposedVenue: r.proposed_venue ? String(r.proposed_venue) : undefined,
    turns: JSON.parse(String(r.turns_json || "[]")),
    approvalId: r.approval_id ? String(r.approval_id) : undefined,
    createdAt: Number(r.created_at),
  };
}
