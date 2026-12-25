import type { ChatMessage, WatcherItem } from "../../shared/types";

// Resolve only the last watch this thread actually registered. Never choose a global "latest" watch.
export function watchFollowup(text: string, history: () => ChatMessage[]) {
  const question = text.trim().replace(/[?.!]+$/, "").replace(/\s+/g, "");
  if (!/^(?:(?:그|이|방금|아까|방금등록한|아까등록한)?(?:웹)?(?:감시|알림)(?:은|는|이|가)?)(?:지금|현재|아직)?(?:어때|어떻게됐어|상태(?:는|알려줘|보여줘)?|작동중이야|돌아가고있어|조건충족됐어|등록됐어|몇초마다(?:야|확인해)?|확인했어)(?:요)?$/.test(question)) return;
  for (const msg of history().slice().reverse()) {
    if (msg.role !== "assistant") continue;
    const watch = msg.steps?.find(s => s.tool === "fin_watch" && s.status === "done");
    if (watch) return watch.id;
    if (msg.bookingProgress || msg.steps?.some(s => s.tool === "watcher_add" || s.tool === "fin_watch")) break;
  }
  return null;
}

export function watchReport(watch: WatcherItem) {
  const rule = watch.kind === "text_change" ? "페이지 내용 변경"
    : watch.kind === "price_below" ? watch.targetValue + "원 이하"
    : "‘" + watch.targetValue + "’ 문구 " + (watch.kind === "keyword_present" ? "등장" : "사라짐");
  const status = {
    triggered: "마지막 확인에서 조건이 충족됐어요.",
    ok: "마지막 확인에서 조건은 충족되지 않았어요.",
    error: "마지막 확인에 실패해 조건 충족 여부를 알 수 없어요.",
    pending: "첫 확인을 기다리고 있어요.",
  }[watch.lastStatus];
  const checked = watch.lastCheckedAt ? new Date(watch.lastCheckedAt).toLocaleString("ko-KR", {
    timeZone:"Asia/Seoul", month:"numeric", day:"numeric", hour:"2-digit", minute:"2-digit", hour12:false,
  }) + " KST · " : "";
  return `${watch.enabled ? "감시 중" : "감시 중지"} · ${watch.intervalSec}초 간격 · ${rule}\n${checked}${status}`;
}
