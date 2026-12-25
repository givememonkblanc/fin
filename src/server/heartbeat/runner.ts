import crypto from "node:crypto";

import type { FinEvent, HeartbeatStatus, ProactiveSuggestion } from "../../shared/types";
import type { FinDatabase } from "../db";
import type { MarkdownMemoryStore } from "../memory/store";
import type { WatcherEngine } from "../watchers/engine";

/**
 * OpenClaw + Naver Bird inspired Proactive Heartbeat Runner.
 * Periodically wakes up on its own, reads `HEARTBEAT.md` + `MEMORY.md` + Watchers + Pending Approvals,
 * and surfaces a concise Proactive Suggestion only when something genuinely needs user attention.
 */
export class HeartbeatRunner {
  private timer: ReturnType<typeof setInterval> | null = null;
  private status: HeartbeatStatus = {
    enabled: true,
    intervalSec: 600,
  };

  constructor(
    private readonly db: FinDatabase,
    private readonly memory: MarkdownMemoryStore,
    private readonly watchers: WatcherEngine,
    private readonly emit: (ev: FinEvent) => void,
  ) {}

  getStatus(): HeartbeatStatus {
    return { ...this.status };
  }

  start(intervalSec = 600): void {
    this.stop();
    this.status.enabled = true;
    this.status.intervalSec = Math.max(30, intervalSec);
    this.timer = setInterval(() => {
      void this.runOnce();
    }, this.status.intervalSec * 1000);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.status.enabled = false;
  }

  async runOnce(): Promise<{ summary: string; suggestion?: ProactiveSuggestion }> {
    const now = Date.now();
    const checklist = this.memory.readCore("HEARTBEAT.md");
    const pendingApprovals = this.db.listApprovals().filter((a) => a.status === "pending");
    const enabledWatchers = this.db.listWatchers().filter((w) => w.enabled);

    let triggeredWatchers = 0;
    let failedWatchers = 0;
    for (const w of enabledWatchers) {
      const res = await this.watchers.checkNow(w.id);
      if (res.watcher.lastStatus === "error") failedWatchers++;
      if (res.watcher.lastStatus === "triggered") {
        triggeredWatchers += 1;
      }
    }

    const uncheckedTasks = checklist
      .split(/\r?\n/)
      .filter((line) => line.trim().startsWith("- [ ]"))
      .map((line) => line.replace(/^\s*-\s*\[\s*\]\s*/, "").trim());

    const parts: string[] = [];
    if (pendingApprovals.length > 0) {
      parts.push(`대기 중인 승인 ${pendingApprovals.length}건`);
    }
    if (triggeredWatchers > 0) {
      parts.push(`감시 조건 감지 ${triggeredWatchers}건`);
    }
    if (failedWatchers) parts.push(`감시 확인 실패 ${failedWatchers}건`);
    if (parts.length === 0) {
      parts.push(`감시 ${enabledWatchers.length}건 정상 · 체크리스트 ${uncheckedTasks.length}개 확인 완료`);
    }

    const summary = `Heartbeat 점검 완료: ${parts.join(", ")}`;
    this.status = {
      ...this.status,
      lastRunAt: now,
      lastSummary: summary,
    };
    this.memory.appendDailyLog(summary);

    let suggestion: ProactiveSuggestion | undefined;
    if (pendingApprovals.length > 0) {
      const existingActive = this.db
        .listSuggestions()
        .find((s) => s.status === "active" && s.title.includes("미처리 승인"));
      if (!existingActive) {
        suggestion = {
          id: `sug_hb_${crypto.randomBytes(5).toString("hex")}`,
          source: "calendar",
          title: `미처리 승인 ${pendingApprovals.length}건이 기다리고 있어요`,
          body: pendingApprovals.map((a) => a.title).slice(0, 2).join(" · "),
          prompt: "지금 대기 중인 승인 요청 목록을 요약해줘",
          status: "active",
          createdAt: now,
        };
        this.db.upsertSuggestion(suggestion);
        this.emit({ type: "suggestion_created", suggestion });
      }
    }

    this.emit({ type: "state_changed" });
    return { summary, suggestion };
  }
}
