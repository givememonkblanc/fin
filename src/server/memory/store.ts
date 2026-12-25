import fs from "node:fs";
import path from "node:path";

import { ensurePrivateDir } from "../auth";

export type CoreMemoryDoc = "SOUL.md" | "MEMORY.md" | "HEARTBEAT.md";

const DEFAULT_DOCS: Record<CoreMemoryDoc, string> = {
  "SOUL.md": `# Fin Soul & Safety Principles

- 나는 사용자의 로컬 환경에서 실행되는 오픈소스 개인 행동 에이전트 **Fin(핀)**이다.
- 결제, 예약 최종 확정, 전화 발신, 외부 메시지 전송 등 되돌리기 어려운 행동은 **반드시 사용자 승인(HITL)**을 거친다.
- 로그인, 2FA, CAPTCHA가 나타나면 우회하지 않고 즉시 **직접 조작(Takeover)**으로 넘긴다.
- 가능한 경우 API / MCP 도구를 우선 사용해 빠르고 정확하게 처리하고, 필요할 때만 브라우저(CDP)를 사용한다.
- 항상 간결하고 명확한 한국어로 보고한다.
`,
  "MEMORY.md": `# Long-Term User Memory

## Preferences
- 선호 지역: 서울 강남
- 선호 메뉴: 일식, 한식, 파스타, 카페

## Routines & Reminders
- (예시) 미용실 방문 주기: 6주마다 확인 제안
- (예시) 월간 구독 서비스 결제 전 점검

## Notes
- 사용자가 대화 중 알려준 선호도나 규칙이 여기에 투명하게 기록됩니다.
`,
  "HEARTBEAT.md": `# Fin Proactive Heartbeat Checklist

주기적으로 깨어나 아래 항목을 점검하고, 사용자에게 실제로 도움이 되는 변화가 있을 때만 조용히 사전 제안을 생성한다:

- [ ] 등록된 웹 감시자(Watchers) 중 새 감지 항목 확인
- [ ] 미처리 승인 요청(Approvals) 리마인드 여부 점검
- [ ] 오늘의 일정·루틴 기반 선제 제안 확인
`,
};

export interface MemorySearchHit {
  file: string;
  line: number;
  snippet: string;
}

/**
 * OpenClaw-inspired transparent Markdown memory store.
 * Every memory is a plain, inspectable, user-editable Markdown file on local disk:
 *   <dataDir>/memory/SOUL.md
 *   <dataDir>/memory/MEMORY.md
 *   <dataDir>/memory/HEARTBEAT.md
 *   <dataDir>/memory/daily/YYYY-MM-DD.md
 */
export class MarkdownMemoryStore {
  readonly memoryDir: string;
  readonly dailyDir: string;

  constructor(dataDir: string) {
    this.memoryDir = path.join(dataDir, "memory");
    this.dailyDir = path.join(this.memoryDir, "daily");
    this.ensureInitialized();
  }

  private ensureInitialized(): void {
    ensurePrivateDir(this.memoryDir);
    ensurePrivateDir(this.dailyDir);
    for (const [doc, content] of Object.entries(DEFAULT_DOCS) as Array<[CoreMemoryDoc, string]>) {
      const full = path.join(this.memoryDir, doc);
      if (!fs.existsSync(full)) {
        fs.writeFileSync(full, content, "utf8");
      }
    }
  }

  readCore(doc: CoreMemoryDoc): string {
    const full = path.join(this.memoryDir, doc);
    if (!fs.existsSync(full)) return DEFAULT_DOCS[doc];
    return fs.readFileSync(full, "utf8");
  }

  writeCore(doc: CoreMemoryDoc, content: string): void {
    const full = path.join(this.memoryDir, doc);
    fs.writeFileSync(full, content, "utf8");
  }

  readAllCore(): Record<CoreMemoryDoc, string> {
    return {
      "SOUL.md": this.readCore("SOUL.md"),
      "MEMORY.md": this.readCore("MEMORY.md"),
      "HEARTBEAT.md": this.readCore("HEARTBEAT.md"),
    };
  }

  appendLongTermMemory(fact: string): void {
    const trimmed = fact.trim();
    if (!trimmed) return;
    const current = this.readCore("MEMORY.md");
    if (current.includes(trimmed)) return;
    const dateTag = localIsoDate();
    this.writeCore("MEMORY.md", `${current.trimEnd()}\n- [${dateTag}] ${trimmed}\n`);
  }

  appendDailyLog(entry: string): string {
    const now = new Date();
    const date = localIsoDate(now);
    const file = path.join(this.dailyDir, `${date}.md`);
    const ts = now.toTimeString().slice(0, 8);
    const header = fs.existsSync(file) ? "" : `# Fin Daily Log (${date})\n\n`;
    fs.appendFileSync(file, `${header}- \`${ts}\` ${entry.trim()}\n`, "utf8");
    return file;
  }

  readTodayLog(): string {
    const file = path.join(this.dailyDir, `${localIsoDate()}.md`);
    if (!fs.existsSync(file)) return "";
    return fs.readFileSync(file, "utf8");
  }

  /** Builds compact prompt context combining SOUL.md, MEMORY.md, and recent daily notes. */
  buildPromptContext(): string {
    const soul = this.readCore("SOUL.md").slice(0, 1400);
    const memory = this.readCore("MEMORY.md").slice(0, 1800);
    const today = this.readTodayLog().slice(-1000);
    return [
      "=== SOUL.md ===",
      soul,
      "=== MEMORY.md ===",
      memory,
      today ? `=== TODAY LOG ===\n${today}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  /** Fast literal search across core Markdown docs and daily journals. */
  search(query: string, limit = 20): MemorySearchHit[] {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];

    const targets: Array<{ label: string; full: string }> = [
      { label: "SOUL.md", full: path.join(this.memoryDir, "SOUL.md") },
      { label: "MEMORY.md", full: path.join(this.memoryDir, "MEMORY.md") },
      { label: "HEARTBEAT.md", full: path.join(this.memoryDir, "HEARTBEAT.md") },
    ];

    if (fs.existsSync(this.dailyDir)) {
      for (const name of fs.readdirSync(this.dailyDir).sort().reverse().slice(0, 30)) {
        if (name.endsWith(".md")) {
          targets.push({ label: `daily/${name}`, full: path.join(this.dailyDir, name) });
        }
      }
    }

    const hits: MemorySearchHit[] = [];
    for (const t of targets) {
      if (!fs.existsSync(t.full)) continue;
      const lines = fs.readFileSync(t.full, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(needle)) {
          hits.push({ file: t.label, line: i + 1, snippet: lines[i].trim().slice(0, 180) });
          if (hits.length >= limit) return hits;
        }
      }
    }
    return hits;
  }
}

/** Returns local-timezone YYYY-MM-DD so KST midnight-to-09:00 logs land on today's file. */
export function localIsoDate(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
