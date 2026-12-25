export function webUrl(value: string, allowBare = false): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const raw = value.trim();
  try {
    const url = new URL(allowBare && !raw.includes("://") ? `https://${raw}` : raw);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    if (allowBare && !raw.includes("://") && !/[.:]/.test(url.hostname) && url.hostname !== "localhost") return null;
    return url.href;
  } catch {
    return null;
  }
}

export function watcherError(url: string, kind: string, target: string, intervalSec?: number): string {
  if (!webUrl(url)) return "http:// 또는 https://로 시작하는 감시 주소를 입력해 주세요.";
  if (intervalSec !== undefined && (!Number.isInteger(intervalSec) || intervalSec < 15 || intervalSec > 86_400)) {
    return "감시 간격은 15초 이상 24시간 이하의 정수 초로 입력해 주세요.";
  }
  if (kind === "text_change") return "";
  if (kind === "price_below") {
    const amount = typeof target === "string" ? target.trim().replace(/원$/, "").trim() : "";
    const value = Number(amount.replaceAll(",", ""));
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(amount) ||
        !Number.isFinite(value) || value <= 0)
      return "목표 가격을 0보다 큰 숫자로 입력해 주세요.";
  } else if (!["keyword_present", "keyword_absent"].includes(kind) || typeof target !== "string" || !target.trim()) {
    return "감시할 키워드를 입력해 주세요.";
  }
  return "";
}

export function callError(name: string, phone: string, goal: string): string {
  if ([name, phone, goal].some((value) => typeof value !== "string" || !value.trim()))
    return "상대방 이름, 전화번호, 통화 목적을 모두 입력해 주세요.";
  if (!/^\+?\d(?:[\d -]*\d)$/.test(phone.trim()) || !/^\d{7,15}$/.test(phone.replace(/\D/g, "")))
    return "전화번호를 확인해 주세요. 예) 02-555-0199";
  return "";
}
