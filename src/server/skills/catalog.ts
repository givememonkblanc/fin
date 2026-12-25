import fs from "node:fs";
import path from "node:path";
import type { ToolRegistry } from "../tools/registry";

const names = ["booking", "schedule", "phone", "watch", "browser", "device", "memory"] as const;
export type SkillName = typeof names[number];

function load(name: SkillName) {
  const file = fs.readFileSync(path.join(import.meta.dir, name, "SKILL.md"), "utf8");
  const match = /^---\r?\n([\s\S]+?)\r?\n---\r?\n([\s\S]+)$/.exec(file);
  if (!match) throw new Error("Missing SKILL.md header for " + name);
  const meta = Bun.YAML.parse(match[1]) as { name: string; description: string; tools: string[]; triggers: string[] };
  if (meta?.name !== name || typeof meta.description !== "string" || !meta.description.trim() ||
      !Array.isArray(meta.tools) || !meta.tools.length || new Set(meta.tools).size !== meta.tools.length ||
      !meta.tools.every(tool => typeof tool === "string") || !match[2].trim() ||
      !Array.isArray(meta.triggers) || !meta.triggers.length ||
      !meta.triggers.every(pattern => typeof pattern === "string" && pattern.trim())) {
    throw new Error("Invalid SKILL.md for " + name);
  }
  return { name, title: meta.description, tools: meta.tools, triggers: meta.triggers, procedure: match[2].trim() };
}

export const skills = names.map(load);

// Only a server-confirmed watch can advance a linked booking to this stage.
const booking = skills.find(skill => skill.name === "booking")!;
const remaining = booking.procedure.split(/^## 감지 후\r?\n/m);
if (remaining.length !== 2 || !remaining[1].trim()) throw new Error("Invalid booking continuation");
export const afterWatch = {
  ...booking, procedure: remaining[1].trim(), tools: booking.tools.filter(name => name !== "watcher_add"),
};

export function checkSkills(registry: ToolRegistry) {
  for (const skill of skills) {
    for (const name of skill.tools) {
      if (!registry.get(name)) throw new Error(`Unknown tool ${name} in skill ${skill.name}`);
    }
  }
}

// Only bundled, trusted skill definitions supply patterns. Never compile a request.
const routes = skills.map(skill => {
  const patterns = skill.triggers.map(pattern => new RegExp(pattern, "iu"));
  if (patterns.some(pattern => pattern.test(""))) throw new Error("Empty trigger for " + skill.name);
  return { name: skill.name, patterns };
});

// Preserve clause boundaries while masking data. A URL path or a watched phrase is not an instruction.
function intent(request: string) {
  const plain = request.normalize("NFKC").replace(/\s+/g, " ").replaceAll("\0", "")
    .replace(/“[^”]*”|‘[^’]*’|"[^"]*"|'[^']*'|`[^`]*`/g, " ")
    .replace(/https?:\/\/\S+/gi, "\0");
  if (/아무것도\s*하지|번역해|다듬어|무슨\s*뜻|설명해|(?:란|는|이)\s*(?:무엇|뭐야)|\b(?:translate|explain)\b/i.test(plain)) {
    return { text: "", url: false };
  }

  // Keep the requested part of "전화하지 말고 약속만 잡아" and "전화해. 예약하지 마".
  const parts = plain.split(/([.!?](?=\s|$)|[,;]|하고\s+|말고|대신)/);
  const active = parts.filter((part, i) => i % 2 === 0 && !["말고", "대신"].includes(parts[i+1]) &&
    !/(?:지\s*(?:마|말|않)|금지|(?:전화|발신|예약|기억|통화|감시)(?:은|는|을|를)?\s*(?:안\s*해|빼고|취소|없이)|\b(?:do not|don['’]t|never)\b)/i.test(part)).join(" ");
  return { text: active.replaceAll("\0", " "), url: active.includes("\0") };
}

export function routeSkills(request: string) {
  const { text, url } = intent(request);
  const matched = new Set<SkillName>();
  for (const { name, patterns } of routes) {
    if (patterns.some(pattern => pattern.test(text))) matched.add(name);
  }
  if (url) {
    matched.add("browser");
    if (/(?:면|질 때|는 즉시|때마다).{0,20}(?:알려|통지|알람)/.test(text)) matched.add("watch");
    if (matched.has("booking") && /(?:사라지|풀리|나타나|열리|보이|뜨)면[^.!?]*예약/.test(text)) matched.add("watch");
  }
  if (matched.has("watch")) {
    matched.delete("browser");
    // Watching an availability window does not by itself request a meeting.
    if (!/약속|조율|미팅|만나|만날|만남|제안|(?:시간|일정)(?:을)?\s*(?:맞|잡|정)|\b(?:meeting|schedule)\b/i.test(text)) {
      matched.delete("schedule");
    }
  }

  // A call may be a meeting topic or watched content. Look for a separate outbound request.
  if ((matched.has("schedule") || matched.has("watch")) && !/(?:전화|통화|발신).{0,24}(?:해|걸|확인|문의|물어|부탁|연결)|\bcall\b/i.test(text)) {
    matched.delete("phone");
  }

  // A reservation label on a page or in a meeting topic is not a request to make a booking.
  const linked = matched.has("schedule") || matched.has("watch") || /양쪽|양측|두 사람|승인한|확정된/.test(text);
  if (!linked || /문의만|가능한지|여부만/.test(text)) matched.delete("booking");
  const bookingWatch = matched.has("booking") && matched.has("watch");
  if (matched.has("booking")) {
    for (const name of ["watch", "schedule", "phone", "browser"] as const) matched.delete(name);
  }
  return { selected: skills.filter(skill => matched.has(skill.name)), bookingWatch };
}

export function selectSkills(request: string) {
  return routeSkills(request).selected;
}
