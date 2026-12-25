import crypto from "node:crypto";

import type { ApprovalCategory, VaultProfile } from "../../shared/types";

export type ToolRiskLevel = "safe" | "taint_source" | "write" | "sensitive";

export interface AuditEntry {
  id: string;
  threadId: string;
  tool: string;
  risk: ToolRiskLevel;
  tainted: boolean;
  decision: "allow" | "require_approval" | "deny";
  reason: string;
  ts: number;
}

export interface SentinelDecision {
  action: "allow" | "require_approval" | "deny";
  reason: string;
  approvalCategory?: ApprovalCategory;
}

/** Single source of truth for Vault secrets scrubbed from LLM prompts, logs, and messages. */
export function extractVaultSecrets(vault: VaultProfile): Record<string, string> {
  return {
    MANTA_HUB_TOKEN: vault.mantaHubToken,
    KATCLOUD_API_KEY: vault.katApiKey,
    TWILIO_AUTH_TOKEN: vault.twilioAuthToken,
    TELEGRAM_BOT_TOKEN: vault.telegramBotToken,
    CALENDAR_ICS_URL: vault.calendarIcsUrl || "",
  };
}

/**
 * Meta Muse-inspired Sentinel Policy Broker.
 * - Untrusted external reads (`taint_source`) mark the turn `tainted`.
 * - Clean safe tools auto-pass; `write` while tainted and `sensitive` tools require HITL approval.
 * - Scrubs raw Vault secrets before they enter LLM context or persisted chat history.
 */
export class Sentinel {
  private readonly taintedThreads = new Map<string, string[]>();

  isTainted(threadId: string): boolean {
    return (this.taintedThreads.get(threadId)?.length || 0) > 0;
  }

  getTaintSources(threadId: string): string[] {
    return [...(this.taintedThreads.get(threadId) || [])];
  }

  markTainted(threadId: string, source: string): void {
    const list = this.taintedThreads.get(threadId) || [];
    if (!list.includes(source)) {
      list.push(source);
      this.taintedThreads.set(threadId, list);
    }
  }

  clearTaint(threadId: string): void {
    this.taintedThreads.delete(threadId);
  }

  evaluate(params: {
    threadId: string;
    tool: string;
    risk: ToolRiskLevel;
    approvalCategory?: ApprovalCategory;
  }): SentinelDecision {
    const tainted = this.isTainted(params.threadId);

    if (params.risk === "sensitive") {
      return {
        action: "require_approval",
        reason: `민감 작업(${params.tool})은 항상 사용자 승인이 필요합니다.`,
        approvalCategory: params.approvalCategory || "external_send",
      };
    }

    if (params.risk === "write" && tainted) {
      const sources = this.getTaintSources(params.threadId).join(", ");
      return {
        action: "require_approval",
        reason: `외부 비신뢰 콘텐츠(${sources})를 읽은 상태(tainted)에서의 쓰기/전송 작업(${params.tool})은 프롬프트 인젝션 방지를 위해 사용자 승인이 필요합니다.`,
        approvalCategory: params.approvalCategory || "external_send",
      };
    }

    if (params.risk === "taint_source") {
      this.markTainted(params.threadId, params.tool);
      return {
        action: "allow",
        reason: `외부 읽기 허용 (세션 taint 마킹: ${params.tool})`,
      };
    }

    return {
      action: "allow",
      reason: "안전 도구 자동 허용",
    };
  }

  redactSecrets(text: string, secrets: Record<string, string>): string {
    let clean = text;
    for (const [name, raw] of Object.entries(secrets)) {
      const val = raw?.trim();
      if (val && val.length >= 6) {
        clean = clean.replaceAll(val, `[REDACTED:${name}]`);
      }
    }
    return clean;
  }

  createAuditEntry(params: {
    threadId: string;
    tool: string;
    risk: ToolRiskLevel;
    decision: SentinelDecision;
  }): AuditEntry {
    return {
      id: `aud_${crypto.randomBytes(6).toString("hex")}`,
      threadId: params.threadId,
      tool: params.tool,
      risk: params.risk,
      tainted: this.isTainted(params.threadId),
      decision: params.decision.action,
      reason: params.decision.reason,
      ts: Date.now(),
    };
  }
}
