import { inputs } from "./inputs";
import type { ApprovalCategory } from "../../shared/types";
import type { ActionTurn } from "../brain/action-turn";
import { validateInput, type InputIssue, type InputSchema } from "./contract";
import type { FinDatabase } from "../db";
import type { Sentinel, ToolRiskLevel } from "../security/sentinel";

export type BookingCallHandler = (result:
  | { callId: string }
  | { error: string }
  | { watchId: string; checkedAt: number }
  | { meetingId: string }
  | { actionStarted: true }
) => void;

export interface ToolExecutionContext {
  threadId: string;
  turn?: ActionTurn;
  onBookingCall?: BookingCallHandler;
  approvalId?: string;
}

export interface ToolExecutionResult {
  places?: import("../../shared/places").PlaceSearch;
  ok: boolean;
  output: string;
  screenshotDataUrl?: string;
  page?: {url: string; loading?: boolean; text:string};
  humanGateDetected?: string;
  approvalId?: string;
  stopLoop?: boolean;
  issue?: InputIssue;
  field?: string;
  next?: "ask_user" | "correct_input";
  receipt?: { watcherId?:string; sessionId?:string; callId?:string };
}

export function invalidArguments(issue: InputIssue): ToolExecutionResult {
  const output = issue.field === "intervalSec" ? "감시 간격은 15초 이상 24시간 이하의 정수 초로 입력해 주세요."
    : issue.field === "slot" ? "약속 날짜와 시간을 확인해 주세요. YYYY-MM-DD HH:mm KST 형식이 필요합니다."
    : `도구 입력을 확인해 주세요. ${issue.field} · ${issue.expected}`;
  return {ok:false, issue, output};
}

export interface FinToolDefinition {
  name: string;
  description: string;
  risk: ToolRiskLevel;
  approvalCategory?: ApprovalCategory;
  inputSchema: InputSchema;
  checkInput?: (args:Record<string,unknown>) => InputIssue | undefined;
  execute: (
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ) => Promise<ToolExecutionResult>;
}

function inputIssue(tool: FinToolDefinition, raw: unknown) {
  return validateInput(tool.inputSchema, raw) ?? tool.checkInput?.(raw as Record<string,unknown>);
}

/**
 * Open-source extensible Tool Registry.
 * Every registered tool is automatically exposed via Fin's `/mcp` server to Manta Core
 * and governed by Sentinel's risk & taint policy.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, FinToolDefinition>();

  register(tool: FinToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  // Validate before Sentinel creates an approval or taints a thread. Record no argument values.
  inspect(tool: FinToolDefinition, raw: unknown, threadId: string, sentinel: Sentinel, db: FinDatabase, source: "local" | "mcp") {
    const issue = inputIssue(tool,raw);
    const keys = issue && raw && typeof raw === "object" ? Object.keys(raw) : [];
    const known = keys.filter(k => Object.hasOwn(tool.inputSchema.properties,k)).sort();
    const verdict = issue
      ? {action:"deny" as const, reason:`invalid_arguments · ${issue.field} · fields=${known.join(",")} · extra=${keys.length-known.length}`}
      : sentinel.evaluate({threadId, tool:tool.name, risk:tool.risk, approvalCategory:tool.approvalCategory});
    const audit = sentinel.createAuditEntry({
      threadId, tool:source === "mcp" ? "mcp:" + tool.name : tool.name, risk:tool.risk, decision:verdict,
    });
    db.insertAudit(audit);
    return {issue, verdict, audit};
  }

  async execute(tool: FinToolDefinition, args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolExecutionResult> {
    // Recheck the saved arguments on approval resume, too.
    const issue = inputIssue(tool,args);
    const run = () => issue ? Promise.resolve(invalidArguments(issue)) : tool.execute(args, ctx);
    if (!ctx.turn) return run();
    const turn = ctx.turn;
    if (turn.reporting || turn.discussion) return {ok:false, output:"기록만 사용하는 답변에서는 도구를 실행할 수 없습니다."};
    if (!["lookup","clarify"].includes(tool.name)) {
      turn.noteAction(tool.name);
      if (turn.recoveryTool && (tool.name !== turn.recoveryTool ||
          (tool.name==="a2a_schedule" && (args.candidate!=="current" || args.watcherId || args.venue || args.phoneNumber || args.partySize)) ||
          (tool.name==="phone_call" && (!args.seating || args.goal))))
        return turn.refuse("이전 조회에 연결된 작업만 진행할 수 있습니다.");
    }
    const result = await turn.run(tool.name, args, async () => {
      // Synchronous and interactive question providers must obey the same evidence checks.
      if (!issue && tool.name==="clarify" && !turn.canClarify(String(args.field)))
        return {ok:false,output:"이미 확인했거나 요청에 맞지 않는 항목입니다. 조회 결과와 원문을 사용하세요.",next:"correct_input"};
      return turn.bookingFlow?.before(tool.name,args,turn) ?? run();
    });
    const processed = this.summarize(tool, args, turn, result);
    turn.bookingFlow?.observe(turn);
    return processed;
  }

  private summarize(tool: FinToolDefinition, args:Record<string,unknown>, turn:ActionTurn, result:ToolExecutionResult) {
    if (tool.name === "phone_call" && turn.phoneId && result.ok && !result.approvalId) {
      // A synchronous provider may return speech directly. Never parse the assistant's prose.
      try {
        const data = JSON.parse(result.output);
        if (data?.status==="completed" && typeof data.reply==="string" && data.reply.trim())
          turn.inquiryReply={callId:turn.phoneId,speech:data.reply};
      } catch { /* Plain status messages are not callee speech. */ }
    }
    if (tool.name === "lookup") {
      const summary = turn.observeDirectory(result.ok ? result.output : "");
      if (summary) return {...result, output:summary};
      if (result.ok) {
        const missing = turn.bookingWatch ? turn.missingBookingField() : turn.missingActionField();
        if (missing) return {...result,output:JSON.stringify({missing,nextTool:"clarify",clarifyArgs:{field:missing}})};
        // Calendar contents stay inside the validator even if no single candidate exists yet.
        try {
          const data = JSON.parse(result.output);
          if (data && typeof data === "object" && ("ownerFree" in data || "peerFree" in data)) {
            const {ownerFree,peerFree,...directory}=data;
            return {...result, output:JSON.stringify(directory)};
          }
        } catch { /* Plain text tool output. */ }
      }
    }
    if (tool.name === "clarify" && result.ok) {
      turn.observeClarification(args.field, result.output);
      const summary = turn.lookupSummary();
      if (summary) {
        try { return {...result, output:JSON.stringify({answer:JSON.parse(result.output), ...JSON.parse(summary)})}; }
        catch { /* Only structured answers can change the turn. */ }
      }
    }
    if (!result.ok && result.stopLoop) turn.refuse(result.output);
    return result;
  }

  get(name: string): FinToolDefinition | undefined {
    return this.tools.get(name);
  }

  // MCP also exposes two approval controls handled by the endpoint itself.
  catalog() {
    return [
      ...this.list().map(({name, description, risk, inputSchema}) => ({name, description, risk, inputSchema})),
      { name: "wait_for_approval", risk: "control", inputSchema: inputs.wait_for_approval,
        description: "Wait for the original pending Fin operation. Repeat with the same approvalId while pending." },
      { name: "request_approval", risk: "control", inputSchema: inputs.request_approval,
        description: "Pause and ask the user for explicit Out-of-Band HITL approval (payment, final booking, or human takeover) before continuing." },
    ];
  }

  list(): FinToolDefinition[] {
    return [...this.tools.values()];
  }
}
