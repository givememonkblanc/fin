import type { A2ASession, CalendarEventItem } from "./types";

export function firstConflict(events: CalendarEventItem[], now = Date.now()) {
  const sorted = events.filter((e) => e.startMs < e.endMs && e.endMs > now).sort((a, b) => a.startMs - b.startMs);
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1],
      b = sorted[i];
    if (a.endMs > b.startMs) return { a, b, minutes: Math.ceil((Math.min(a.endMs, b.endMs) - b.startMs) / 60000) };
  }
}

function escapeText(s: string) {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/\r\n?|\n/g, "\\n")
    .replace(/[,;]/g, "\\$&");
}
function fold(line: string) {
  let bytes = 0,
    result = "";
  const encoder = new TextEncoder();
  for (const ch of line) {
    const size = encoder.encode(ch).length;
    if (bytes + size > 75) {
      result += "\r\n ";
      bytes = 1;
    }
    bytes += size;
    result += ch;
  }
  return result;
}
// Only explicit Korean dates can be exported; relative names drift when opened later.
export function calendarFile(session: A2ASession) {
  if (session.status !== "confirmed") return;
  const match = /^(\d{4}-\d{2}-\d{2}) (\d\d:\d\d)(?:-(\d\d:\d\d))? KST$/.exec(session.proposedSlot ?? "");
  if (!match) return;
  const [, date, start, end] = match;
  const times = (end ? [start, end] : [start]).map((time) => Date.parse(date + "T" + time + ":00+09:00"));
  if (
    (end && !(times[1] > times[0])) ||
    times.some((t) => !Number.isFinite(t) || new Date(t + 9 * 3600000).toISOString().slice(0, 10) !== date)
  )
    return;
  const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Fin//Meetings//KO",
    "BEGIN:VEVENT",
    "UID:" + escapeText(session.id) + "@fin.local",
    "DTSTAMP:" + stamp(session.createdAt),
    "DTSTART:" + stamp(times[0]),
    ...(end ? ["DTEND:" + stamp(times[1])] : []),
    "SUMMARY:" + escapeText(session.topic),
    "DESCRIPTION:" + escapeText(session.peerName + " · " + (session.proposedVenue ?? "")),
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ]
    .map(fold)
    .join("\r\n");
}
