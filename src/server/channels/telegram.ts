import type { ApprovalRequest } from "../../shared/types";
import type { FinActionAgent } from "../brain/agent";
import type { DailyBriefingEngine } from "../briefing/engine";
import type { FinDatabase } from "../db";
import type { HeartbeatRunner } from "../heartbeat/runner";

export interface TelegramGatewayDeps {
  db: FinDatabase;
  agent: FinActionAgent;
  heartbeat: HeartbeatRunner;
  briefing: DailyBriefingEngine;
  apiBaseUrl?: string;
}

interface TgUpdate {
  update_id: number;
  message?: {
    chat: { id: number };
    text?: string;
  };
  callback_query?: {
    id: string;
    data?: string;
    message?: { chat: { id: number } };
  };
}

/**
 * Zero-dependency OpenClaw-style Telegram Bot Gateway (pure `fetch` long-polling).
 * Lets you command Fin from Telegram and approve/reject HITL actions via Inline Keyboard buttons.
 */
export class TelegramGateway {
  private running = false;
  private readonly activeChats = new Map<string, Promise<void>>();
  private offset = 0;
  private botUsername?: string;
  private abort: AbortController | null = null;
  private readonly apiBaseUrl: string;

  constructor(private readonly deps: TelegramGatewayDeps) {
    this.apiBaseUrl = (deps.apiBaseUrl || "https://api.telegram.org").replace(/\/+$/, "");
  }

  getStatus(): { enabled: boolean; running: boolean; botUsername?: string } {
    const token = this.deps.db.getVault().telegramBotToken.trim();
    return {
      enabled: token.length > 0,
      running: this.running,
      botUsername: this.botUsername,
    };
  }

  start(): void {
    const token = this.deps.db.getVault().telegramBotToken.trim();
    if (!token || this.running) return;
    this.running = true;
    this.abort = new AbortController();
    void this.verifyAndLoop();
  }

  stop(): void {
    this.running = false;
    this.abort?.abort();
    this.abort = null;
  }

  reload(): void {
    this.stop();
    this.start();
  }

  private async callApi<T = Record<string, unknown>>(
    method: string,
    payload: Record<string, unknown> = {},
  ): Promise<T | null> {
    const token = this.deps.db.getVault().telegramBotToken.trim();
    if (!token) return null;
    try {
      const res = await fetch(`${this.apiBaseUrl}/bot${token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: this.abort?.signal,
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { ok?: boolean; result?: T };
      return data.ok ? (data.result ?? null) : null;
    } catch {
      return null;
    }
  }

  private async verifyAndLoop(): Promise<void> {
    const me = await this.callApi<{ username?: string }>("getMe");
    if (me?.username) {
      this.botUsername = me.username;
    }
    while (this.running) {
      await this.pollOnce(20);
      await Bun.sleep(400);
    }
  }

  /** Executes one poll cycle (also directly callable in deterministic tests). */
  async pollOnce(timeoutSec = 0): Promise<number> {
    const updates = await this.callApi<TgUpdate[]>("getUpdates", {
      offset: this.offset,
      timeout: timeoutSec,
      allowed_updates: ["message", "callback_query"],
    });
    if (!Array.isArray(updates) || updates.length === 0) return 0;

    for (const u of updates) {
      this.offset = Math.max(this.offset, u.update_id + 1);
      // Keep polling for the approval button while Manta waits for the user.
      if (u.message?.text) {
        void this.handleUpdate(u).catch((err) => console.error("Telegram prompt failed", err));
      } else {
        await this.handleUpdate(u);
      }
    }
    return updates.length;
  }

  async handleUpdate(u: TgUpdate): Promise<void> {
    const allowed = this.deps.db.getVault().telegramAllowedChatId.trim();

    if (u.callback_query) {
      const chatId = u.callback_query.message?.chat.id;
      if (!chatId) return;
      if (allowed && String(chatId) !== allowed) return;

      const data = u.callback_query.data || "";
      const [verb, apprId] = data.split(":");
      if ((verb === "approve" || verb === "reject") && apprId) {
        const decision = verb === "approve" ? "approved" : "rejected";
        const resolved = await this.deps.agent.resolveApproval(apprId, decision);
        if (resolved.status !== decision) {
          await this.callApi("answerCallbackQuery", {
            callback_query_id: u.callback_query.id,
            text: resolved.resolutionNote || "이미 처리된 요청입니다.",
          });
          return;
        }
        await this.callApi("answerCallbackQuery", {
          callback_query_id: u.callback_query.id,
          text: decision === "approved" ? "승인 완료!" : "거절됨",
        });
        await this.sendMessage(
          chatId,
          decision === "approved"
            ? `✅ 승인 완료: ${resolved.title}`
            : `❌ 거부 완료: ${resolved.title}`,
        );
      }
      return;
    }

    if (u.message?.text) {
      const chatId = u.message.chat.id;
      if (allowed && String(chatId) !== allowed) {
        await this.sendMessage(
          chatId,
          `권한이 없는 채팅입니다. Vault에 이 Chat ID(${chatId})를 등록해 주세요.`,
        );
        return;
      }

      const text = u.message.text.trim();
      if (text === "/status") {
        const pending = this.deps.db.listApprovals().filter((a) => a.status === "pending").length;
        const watchers = this.deps.db.listWatchers().length;
        await this.sendMessage(
          chatId,
          `Fin 상태: 대기 승인 ${pending}건 · 감시자 ${watchers}개`,
        );
        return;
      }

      if (text === "/heartbeat") {
        const hb = await this.deps.heartbeat.runOnce();
        await this.sendMessage(chatId, `💓 ${hb.summary}`);
        return;
      }

      if (text === "/briefing") {
        const b = await this.deps.briefing.generate();
        await this.sendMessage(
          chatId,
          `📅 ${b.dateLabel} 데일리 브리핑\n위치: ${b.location}\n${b.weatherSummary ? `날씨: ${b.weatherSummary}\n` : ""}대기 승인: ${b.pendingApprovals}건 · 감시: ${b.activeWatchers}개`,
        );
        return;
      }

      const threadId = `tg_${chatId}`;
      const run = async () => {
        const reply = await this.deps.agent.handleUserPrompt(threadId, text);
        if (!reply.approvalId || this.deps.db.getApproval(reply.approvalId)?.status !== "pending") {
          await this.sendMessage(chatId, reply.content);
        }
      };
      const previous = this.activeChats.get(threadId) ?? Promise.resolve();
      const turn = previous.then(run, run);
      this.activeChats.set(threadId, turn);
      try {
        await turn;
      } finally {
        if (this.activeChats.get(threadId) === turn) this.activeChats.delete(threadId);
      }
    }
  }

  notifyActiveChat(approval: ApprovalRequest): void {
    if (this.activeChats.has(approval.threadId)) {
      void this.sendApprovalCard(approval.threadId.slice(3), approval);
    }
  }

  async sendMessage(chatId: number | string, text: string): Promise<void> {
    await this.callApi("sendMessage", {
      chat_id: chatId,
      text: text.slice(0, 3900),
    });
  }

  async sendApprovalCard(chatId: number | string, appr: ApprovalRequest): Promise<void> {
    await this.callApi("sendMessage", {
      chat_id: chatId,
      text: `🛡️ [승인 필요] ${appr.title}\n\n${appr.summary}`,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "❌ 거부", callback_data: `reject:${appr.id}` },
            { text: "✅ 허용", callback_data: `approve:${appr.id}` },
          ],
        ],
      },
    });
  }
}
