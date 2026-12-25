import type { DailyBriefingCard } from "../../shared/types";
import type { FinDatabase } from "../db";
import type { MarkdownMemoryStore } from "../memory/store";
import { fetchCalendarEvents } from "../proactive/calendar";

const WEEKDAYS_KO = ["일", "월", "화", "수", "목", "금", "토"];

/**
 * Naver Bird-inspired Daily Briefing synthesizer.
 * Aggregates date, pending HITL approvals, active/triggered watchers,
 * user routines from MEMORY.md, and optional zero-key live weather into a single clean card.
 */
export class DailyBriefingEngine {
  private cached: DailyBriefingCard | null = null;

  constructor(
    private readonly db: FinDatabase,
    private readonly memory: MarkdownMemoryStore,
  ) {}

  getCached(): DailyBriefingCard | null {
    if (!this.cached) return null;
    const watchers = this.db.listWatchers();
    return {
      ...this.cached,
      pendingApprovals: this.db.listApprovals().filter((a) => a.status === "pending").length,
      activeWatchers: watchers.filter((w) => w.enabled).length,
      triggeredWatchers: watchers.filter((w) => w.lastStatus === "triggered").length,
    };
  }

  async generate(fetchWeather = false): Promise<DailyBriefingCard> {
    const now = new Date();
    const dateLabel = `${now.getMonth() + 1}월 ${now.getDate()}일(${WEEKDAYS_KO[now.getDay()]})`;
    const vault = this.db.getVault();
    const pendingApprovals = this.db.listApprovals().filter((a) => a.status === "pending").length;
    const watchers = this.db.listWatchers();
    const activeWatchers = watchers.filter((w) => w.enabled).length;
    const triggeredWatchers = watchers.filter((w) => w.lastStatus === "triggered").length;

    const routines = extractRoutinesFromMemory(this.memory.readCore("MEMORY.md"));
    const upcomingEvents = vault.calendarIcsUrl?.trim()
      ? (await fetchCalendarEvents(vault.calendarIcsUrl)).slice(0, 5)
      : [];

    let weatherSummary = this.cached?.weatherSummary;
    if (fetchWeather && process.env.FIN_DISABLE_MANTA !== "1") {
      weatherSummary = (await tryFetchLightWeather(vault.location)) || weatherSummary;
    }

    const card: DailyBriefingCard = {
      dateLabel,
      location: vault.location || "Seoul",
      weatherSummary,
      pendingApprovals,
      activeWatchers,
      triggeredWatchers,
      upcomingEvents,
      routines,
      generatedAt: Date.now(),
    };
    this.cached = card;
    return card;
  }
}

export function extractRoutinesFromMemory(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/);
  const routines: string[] = [];
  let inRoutineSection = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^##\s+/.test(line)) {
      inRoutineSection = /routine|reminder|루틴|일정/i.test(line);
      continue;
    }
    if (inRoutineSection && line.startsWith("- ")) {
      const cleaned = line.slice(2).replace(/^\(예시\)\s*/, "").trim();
      if (cleaned) routines.push(cleaned);
    }
  }
  return routines.slice(0, 4);
}

async function tryFetchLightWeather(location: string): Promise<string | undefined> {
  try {
    const city = encodeURIComponent(location.split(",")[0]?.trim() || "Seoul");
    const res = await fetch(`https://wttr.in/${city}?format=%C+%t`, {
      headers: { "User-Agent": "Fin-Briefing/0.2" },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return undefined;
    const text = (await res.text()).trim();
    if (!text || text.length > 60 || text.includes("<")) return undefined;
    return text;
  } catch {
    return undefined;
  }
}
