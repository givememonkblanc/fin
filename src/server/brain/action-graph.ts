import type { ToolExecutionResult } from "../tools/registry";

// Manta plans tool calls. Fin owns the edges that require a real, request-scoped receipt.
const nodes = ["browser_open", "browser_click", "browser_snapshot", "browser_scroll", "browser_type", "place_search", "lookup", "clarify", "watcher_add", "a2a_schedule", "phone_call", "booking_call"] as const;
type Node = typeof nodes[number];
type Stop = "takeover" | "declined" | "waiting_input" | "stale" | "repeat" | "budget" | "unknown_effect";

export class ActionGraph {
  private readonly rejected = new Map<string, string>();
  private readonly evidence = new Map<string, string>();
  private running = false;
  private pageObservation?: string;
  private unchangedClick?: string;
  browserRead?: {host:string; at:number; text:string};
  browserOpened?: string;
  browserClicked = false;
  private failures = 0;
  attempts = 0;
  stopped?: Stop;
  stopMessage = "";
  onStop?: () => void;
  watch?: {id: string; booking: boolean};
  proposalId?: string;
  phoneId?: string;

  constructor(readonly current: () => boolean) {}

  protected stop(code: Stop, output: string) {
    if (!this.stopped) {
      this.stopped = code;
      this.stopMessage = output;
      this.onStop?.();
    }
    return {ok:false, stopLoop:true, output};
  }

  get onlyLookup() { return this.evidence.size === 1 && this.evidence.has("lookup"); }
  get cleanBudget() { return !this.running && !this.failures && this.attempts < 10; }

  // Schema failures happen before policy evaluation and must still consume the turn budget.
  invalidCall(reason: string) {
    this.attempts++;
    if (++this.failures >= 3 || this.attempts >= 10) this.stop("budget", reason);
    return !this.stopped;
  }

  private dependency(name: Node, args: Record<string, unknown>) {
    if (name === "lookup" || name === "clarify" || name === "place_search") return;
    if (this.phoneId) return "이미 전화 요청을 기록했습니다. 발신 내역을 확인해 주세요.";
    if (this.proposalId && (name !== "booking_call" || args.sessionId !== this.proposalId)) {
      return "이미 요청한 약속의 승인 상태를 확인해 주세요.";
    }
    if (name === "watcher_add" && this.watch) return "이미 감시를 등록했습니다. 같은 요청에서 다시 등록하지 마세요.";
    if (this.watch?.booking && name === "phone_call") return "감시 후 예약은 두 사람의 약속 승인과 별도 발신 승인이 필요합니다.";
    if (this.watch && name === "booking_call" && !this.proposalId) return "현재 감시에 연결된 약속 승인이 필요합니다.";
    if (name === "a2a_schedule" && (this.watch?.booking || args.watcherId)) {
      if (!this.watch?.booking || this.watch.id !== args.watcherId) return "이번 예약 감시의 watcherId와 일치하지 않습니다.";
    }
  }

  async run(name: string, args: Record<string, unknown>, execute: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult> {
    if (this.stopped) return {ok:false, stopLoop:true, output:this.stopMessage};
    if (!this.current()) return this.stop("stale", "새 요청이 있어 이전 요청을 중단했습니다.");
    if (!nodes.includes(name as Node)) return execute();
    // Fin nodes exchange evidence and approvals. Never race a lookup against a write.
    if (this.running) return {ok:false, output:"이전 작업의 결과를 기다려 주세요."};
    if (this.attempts >= 10) return this.stop("budget", "실행 단계 한도에 도달했습니다. 요청 내용을 확인해 주세요.");
    const key = JSON.stringify([name, Object.keys(args).sort().map(k => [k,args[k]])]);
    if (name === "browser_click" && this.unchangedClick === key)
      return this.stop("repeat", "화면 변화가 없어 같은 위치를 다시 누르지 않았어요. 라이브 화면에서 확인해 주세요.");
    const prior = this.rejected.get(key);
    if (prior) return this.stop("repeat", prior);
    this.attempts++;
    this.running = true;
    try {
      const blocked = this.dependency(name as Node, args);
      const result = blocked ? {ok:false, output:blocked} : await execute();
      if (this.stopped || result.approvalId) return result;
      if (name.startsWith("browser_")) {
        this.browserRead = undefined;
        if (result.humanGateDetected) {
          this.stop("takeover", result.humanGateDetected);
          return result;
        }
        if (result.ok && result.page) {
          if (name === "browser_open") {
            this.browserOpened = String(args.url);
            this.browserClicked = false;
          }
          if (name === "browser_click") this.browserClicked = true;
          const changed = result.output !== this.pageObservation;
          if (changed) this.unchangedClick = undefined;
          if (name === "browser_click" && (!changed || result.page.loading)) this.unchangedClick = key;
          this.pageObservation = result.output;
          if (!result.page.loading && URL.canParse(result.page.url)) {
            const {host,protocol} = new URL(result.page.url);
            if (host && (protocol === "https:" || protocol === "http:")) this.browserRead = {host,at:Date.now(),text:result.page.text};
          }
        }
      }
      if (!result.ok) {
        this.rejected.set(key, result.output);
        if (++this.failures >= 3) return this.stop("budget", result.output);
      } else if (name === "lookup" || name === "clarify") {
        const field = name === "lookup" ? name : "clarify:" + String(args.field);
        if (this.evidence.get(field) !== result.output) {
          this.evidence.set(field, result.output);
          this.rejected.clear();
        }
      }
      return result;
    } catch (error) {
      if (name !== "lookup" && name !== "clarify" && name !== "place_search") this.stop("unknown_effect", "실행 결과 미확인");
      throw error;
    } finally {
      this.running = false;
    }
  }
}
