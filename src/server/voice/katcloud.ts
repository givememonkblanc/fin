import type { PhoneCallRecord, VaultProfile } from "../../shared/types";

export function validKatConfig(v: VaultProfile): boolean {
  return (
    /^[\x21-\x7e]+$/.test(v.katApiKey) &&
    [v.katGroupId, v.katAgentId, v.katChannelId].every(
      (s) => /^[1-9]\d*$/.test(s) && Number.isSafeInteger(Number(s)),
    ) &&
    /^[a-zA-Z_][a-zA-Z0-9_]{0,99}$/.test(v.katGoalField)
  );
}

const states = new Map<string, PhoneCallRecord["status"]>([
  ["ACCEPTED", "dialing"],
  ["QUEUED", "dialing"],
  ["DIALING", "dialing"],
  ["RINGING", "dialing"],
  ["CONNECTED", "in_progress"],
  ["IN_PROGRESS", "in_progress"],
  ["COMPLETED", "completed"],
  ["NO_ANSWER", "no_answer"],
  ["BUSY", "busy"],
  ["REJECTED", "rejected"],
  ["CANCELED", "canceled"],
  ["FAILED", "failed"],
]);

export class KatDeclined extends Error {}

// https://katcloud.kr/docs/api — AI 발신. Only the approved goal is shared with the outbound agent.
export async function katRequest(
  v: VaultProfile,
  call: PhoneCallRecord,
  action: "dial" | "poll" | "end",
  signal: AbortSignal,
) {
  const sid = call.providerSid;
  if (!validKatConfig(v) || (action === "dial" ? !!sid : !sid)) throw new Error("KAT Cloud 설정을 확인해 주세요.");
  const path = sid ? "/" + encodeURIComponent(sid) + (action === "end" ? "/termination" : "") : "";
  const headers: Record<string, string> = { "x-api-key": v.katApiKey };
  let body: string | undefined;
  if (action === "dial") {
    headers["Content-Type"] = "application/json";
    headers["Idempotency-Key"] = call.id;
    body = JSON.stringify({
      agentId: Number(v.katAgentId),
      callerChannelId: Number(v.katChannelId),
      destination: call.phoneNumber,
      inputs: { [v.katGoalField]: call.goal },
    });
  }
  const res = await fetch(`https://api.katcloud.kr/group/${v.katGroupId}/ai-outbound/calls${path}`, {
    method: action === "poll" ? "GET" : "POST",
    headers,
    body,
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  });
  if ([400, 401, 403, 404, 422, 429].includes(res.status)) throw new KatDeclined();
  if (!res.ok) throw new Error("KAT Cloud 응답 오류");
  const { code, result } = (await res.json()) as {
    code: string | number;
    result?: { requestId: string; status: string; destination: string; agentId: number; callerChannelId: number };
  };
  const normalize = (s: string) => s.replace(/[ ()-]/g, "").replace(/^\+82/, "0");
  if (
    String(code) !== "0" ||
    !result ||
    typeof result.requestId !== "string" ||
    !/^[a-f\d-]{36}$/i.test(result.requestId) ||
    (sid && result.requestId !== sid) ||
    result.agentId !== Number(v.katAgentId) ||
    result.callerChannelId !== Number(v.katChannelId) ||
    normalize(result.destination) !== normalize(call.phoneNumber)
  ) {
    throw new Error("KAT Cloud 발신 정보 불일치");
  }
  return { sid: result.requestId, status: states.get(result.status) ?? "unknown" };
}
