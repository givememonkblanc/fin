// The ACP provider can omit tools on its final response-only turn.
export function filterModelRequest(raw: unknown, model: string, allowed: readonly string[], graph=false) {
  if (!raw || typeof raw !== "object" || !("model" in raw) || raw.model !== model) return null;
  if (!("tools" in raw)) return raw;
  if (!Array.isArray(raw.tools)) return null;
  const names = new Set(allowed.map(n => "mcp__fin__fin_" + n));
  if (graph) names.add("run_graph");
  return {...raw, tools: raw.tools.filter(t => t?.type === "function" && names.has(t.function?.name))};
}

// Only retain counts, allowlisted tool names and finish categories. Never log model text or arguments.
export function providerShape(text: string, allowed: readonly string[]) {
  const chunks = text.trimStart().startsWith("{") ? [text] :
    text.split("\n").filter(line=>line.startsWith("data:")).map(line=>line.slice(5).trim());
  const calls = new Map<number,string>();
  const args = new Map<number,string>();
  let tokens: { input: number; output: number } | undefined;
  let finish = "unknown", malformed = 0, textPresent = false, frames = 0;
  for (const frame of chunks) {
    if (!frame || frame==="[DONE]") continue;
    let choice;
    try {
      const data = JSON.parse(frame);
      const usage = data?.usage;
      if (usage && [usage.prompt_tokens, usage.completion_tokens].every(n => Number.isSafeInteger(n) && n >= 0))
        tokens = { input: usage.prompt_tokens, output: usage.completion_tokens };
      choice = data?.choices?.[0];
    } catch { malformed++; continue; }
    if (!choice) continue;
    frames++;
    if (["tool_calls","stop","length","content_filter"].includes(choice.finish_reason)) finish=choice.finish_reason;
    const msg = choice.delta ?? choice.message;
    if (typeof msg?.content==="string" && msg.content.trim()) textPresent=true;
    if (!Array.isArray(msg?.tool_calls)) continue;
    for (const [i,call] of msg.tool_calls.entries()) {
      const index = Number.isInteger(call?.index) ? call.index : i;
      const name = call?.function?.name;
      const part = call?.function?.arguments;
      if (typeof part === "string") args.set(index,(args.get(index) ?? "") + part);
      calls.set(index,(calls.get(index) ?? "") + (typeof name==="string" ? name : ""));
    }
  }
  const argumentCounts = [...calls.keys()].map(index => {
    if (!args.has(index)) return "missing";
    try {
      const value = JSON.parse(args.get(index)!);
      return value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value).length : "invalid";
    } catch { return "invalid"; }
  });
  return {...(tokens ? {tokens} : {}),finish,malformed,frames,textPresent,argumentCounts,tools:[...calls.values()].map(name =>
    name==="run_graph" ? name : allowed.find(item=>name==="mcp__fin__fin_"+item) ?? "other")};
}

// Diagnostic labels only. Content and acceptance remain under the product's control.
export function rejectionReason(output:string) {
  if (/요청한 날짜와 시각|약속 날짜와 시간|공통 시각/.test(output)) return "time";
  if (/요청 인원/.test(output)) return "party";
  if (/문의 시각/.test(output)) return "inquiry_format";
  if (/좌석 조건/.test(output)) return "seating";
  if (/약속이 아닙니다|친구/.test(output)) return "peer";
  if (/전화번호|발신할 번호/.test(output)) return "phone";
  if (/이미 실행/.test(output)) return "duplicate";
  if (/매진/.test(output)) return "stock";
  return "other";
}
