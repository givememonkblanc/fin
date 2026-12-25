import fs from "node:fs";

import type { CalendarEventItem } from "../../shared/types";

/**
 * Zero-dependency RFC 5545 iCalendar (.ics) parser for Google Calendar, Apple iCloud,
 * Naver Calendar, or local `.ics` files.
 */
export function parseIcsEvents(icsText: string, nowMs = Date.now(), horizonDays = 7): CalendarEventItem[] {
  // Unfold folded iCalendar lines per RFC 5545 section 3.1
  const unfolded = icsText.replace(/\r?\n[ \t]/g, "");
  const lines = unfolded.split(/\r?\n/);

  const events: CalendarEventItem[] = [];
  let inEvent = false;
  let summary = "";
  let location = "";
  let startMs: number | null = null;
  let endMs: number | null = null;

  const windowEnd = nowMs + horizonDays * 24 * 60 * 60 * 1000;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === "BEGIN:VEVENT") {
      inEvent = true;
      summary = "";
      location = "";
      startMs = null;
      endMs = null;
      continue;
    }
    if (line === "END:VEVENT" && inEvent) {
      inEvent = false;
      if (summary && startMs !== null) {
        const effEnd = endMs ?? startMs + 60 * 60 * 1000;
        if (effEnd >= nowMs && startMs <= windowEnd) {
          events.push({
            summary,
            location: location || undefined,
            startMs,
            endMs: effEnd,
            timeLabel: formatKoreanTimeLabel(startMs),
          });
        }
      }
      continue;
    }
    if (!inEvent) continue;

    const colonIdx = line.indexOf(":");
    if (colonIdx < 0) continue;
    const keyPart = line.slice(0, colonIdx).toUpperCase();
    const key = keyPart.split(";")[0];
    const value = unescapeIcsText(line.slice(colonIdx + 1));

    if (key === "SUMMARY") summary = value;
    else if (key === "LOCATION") location = value;
    else if (key === "DTSTART") startMs = parseIcsDate(value);
    else if (key === "DTEND") endMs = parseIcsDate(value);
  }

  return events.sort((a, b) => a.startMs - b.startMs);
}

const icsCache = new Map<string, Promise<string>>();

/** Share in-flight downloads and cache the raw feed so each caller can choose its own window. */
function remoteCalendar(url: string): Promise<string> {
  const cached = icsCache.get(url);
  if (cached) return cached;
  const download = fetch(url, {
    headers: { "User-Agent": "Fin-Calendar/0.3" },
    signal: AbortSignal.timeout(8000),
  }).then((res) => {
    if (!res.ok) throw new Error(`Calendar HTTP ${res.status}`);
    return res.text();
  });
  icsCache.set(url, download);
  const expire = () => { icsCache.delete(url); };
  void download.then(() => setTimeout(expire, 120_000).unref(), expire);
  return download;
}

export async function fetchCalendarEvents(
  source: string,
  nowMs = Date.now(),
  horizonDays = 7,
): Promise<CalendarEventItem[]> {
  const trimmed = source.trim();
  if (!trimmed) return [];
  try {
    const raw = /^https?:\/\//i.test(trimmed)
      ? await remoteCalendar(trimmed)
      : fs.readFileSync(trimmed, "utf8");
    return parseIcsEvents(raw, nowMs, horizonDays);
  } catch {
    return [];
  }
}

/** Computes real conflict-free lunch & dinner slots over the next 3 days for Friend A2A negotiation. */
export function computeFreeSlotsFromEvents(
  events: CalendarEventItem[],
  nowMs = Date.now(),
): string[] {
  const slots: string[] = [];
  const base = new Date(nowMs);
  base.setMinutes(0, 0, 0);

  const dayLabels = ["오늘", "내일", "모레"];
  const windows: Array<{ label: string; startH: number; endH: number }> = [
    { label: "12:00-14:00", startH: 12, endH: 14 },
    { label: "19:00-21:30", startH: 19, endH: 21 },
  ];

  for (let d = 0; d < 3; d++) {
    for (const w of windows) {
      const start = new Date(base);
      start.setDate(base.getDate() + d);
      start.setHours(w.startH, 0, 0, 0);
      const end = new Date(start);
      end.setHours(w.endH, 30, 0, 0);

      if (start.getTime() < nowMs + 30 * 60 * 1000) continue;

      const overlaps = events.some(
        (ev) => ev.startMs < end.getTime() && ev.endMs > start.getTime(),
      );
      if (!overlaps) {
        slots.push(`${dayLabels[d]} ${w.label}`);
      }
    }
  }
  return slots;
}

function parseIcsDate(raw: string): number | null {
  const v = raw.trim();
  // YYYYMMDDTHHMMSSZ or YYYYMMDDTHHMMSS
  const dt = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/);
  if (dt) {
    const [, y, mo, d, h, mi, s, z] = dt;
    if (z === "Z") {
      return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
    }
    return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)).getTime();
  }
  // All-day YYYYMMDD
  const day = v.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (day) {
    const [, y, mo, d] = day;
    return new Date(Number(y), Number(mo) - 1, Number(d), 9, 0, 0).getTime();
  }
  return null;
}

function unescapeIcsText(s: string): string {
  return s
    .replace(/\\n/gi, " ")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\")
    .trim();
}

function formatKoreanTimeLabel(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}
