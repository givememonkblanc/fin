import { validateInput, type InputIssue } from "../tools/contract";
import { inputs } from "../tools/inputs";
import { invalidArguments } from "../tools/registry";
import crypto from "node:crypto";
import { deviceSummary } from "../devices/manta-hub";

import type { ApprovalCategory, ApprovalRequest, FinEvent } from "../../shared/types";
import type { FinDatabase } from "../db";
import type { Sentinel } from "../security/sentinel";
import type { BookingCallHandler, ToolRegistry, ToolExecutionContext } from "../tools/registry";

export interface FinMcpDeps {
  threadId?: string;
  onBookingCall?: BookingCallHandler;
  approvals: McpApprovals;
  turn?: ToolExecutionContext["turn"];
  db: FinDatabase;
  sentinel: Sentinel;
  registry: ToolRegistry;
  emit: (ev: FinEvent) => void;
  getSecrets: () => Record<string, string>;
  /** Registers a pending approval waiter that resolves when the user clicks Approve/Reject/Takeover. */
  waitForApproval: (approval: ApprovalRequest) => Promise<"approved" | "rejected" | "takeover">;
}

interface JsonRpcReq {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

/**
 * Built-in zero-dependency Streamable HTTP MCP Server (`POST /mcp`).
 * Exposes Fin's Chromium CDP Browser, Watchers, AI Phone Calls, A2A, Memory, and HITL Approval Gate
 * directly to Manta Core (`manta --acp`) so Manta can autonomously drive multi-step browser & life workflows.
 */
export async function handleFinMcpRequest(
  rawBody: unknown,
  deps: FinMcpDeps,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = (rawBody && typeof rawBody === "object" ? rawBody : {}) as JsonRpcReq;
  const id = req.id ?? null;
  const method = req.method || "";
  const params = req.params || {};

  if (method === "initialize") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          serverInfo: { name: "fin", version: "0.3.0" },
          capabilities: { tools: {} },
        },
      },
    };
  }

  if (method === "notifications/initialized") {
    return { status: 200, body: { jsonrpc: "2.0", id, result: {} } };
  }

  if (method === "tools/list") {
    const tools = deps.registry.catalog().map((t) => ({
      name: `fin_${t.name}`,
      description: t.risk === "control" ? t.description : `${t.description} [Sentinel risk=${t.risk}]`,
      inputSchema: t.inputSchema,
    }));

    return {
      status: 200,
      body: { jsonrpc: "2.0", id, result: { tools } },
    };
  }

  if (method === "tools/call") {
    if (deps.turn?.discussion || deps.turn?.reporting) return mcpTextResult(id,"이전 결과에 대한 질문입니다. 도구를 실행하지 말고 대화 기록에서 답하세요.",true,{code:"blocked"});
    const rawName = typeof params.name === "string" ? params.name : "";
    const raw = params.arguments === undefined ? {} : params.arguments;
    // The transport owns thread identity. Ignore the deprecated model-side hint.
    const args: Record<string,unknown> = raw && typeof raw === "object" && !Array.isArray(raw) ? {...raw} : {};
    delete args._threadId;
    const input = raw && typeof raw === "object" && !Array.isArray(raw) ? args : raw;
    const threadId = deps.threadId ?? "default";
    const invalid = (issue?: InputIssue, fields?:string[]) => {
      const output = issue ? invalidArguments(issue).output : "등록된 도구의 이름을 확인해 주세요.";
      const correctable = deps.turn?.invalidCall(output) ?? true;
      return mcpTextResult(id, output, true, {
        code:issue ? "invalid_arguments" : "unknown_tool", issue, fields, next:correctable ? "correct_input" : "stop",
      });
    };
    const requested = rawName.replace(/^fin_/,"");
    if (deps.turn && !["lookup","clarify"].includes(requested)) {
      deps.turn.noteAction(requested);
      if (deps.turn.recoveryTool && requested !== deps.turn.recoveryTool && requested !== "wait_for_approval") {
        return mcpTextResult(id,"이어가는 단계에 허용되지 않은 도구입니다.",true,{code:"blocked"});
      }
    }
    if (deps.turn?.bookingFlow && !["lookup","clarify"].includes(requested)) {
      if (!["watcher_add","a2a_schedule","booking_call","wait_for_approval"].includes(rawName.replace(/^fin_/,""))) {
        return mcpTextResult(id,"현재 예약 단계에서 사용할 수 없는 도구입니다.",true,{code:"blocked"});
      }
    }
    if (rawName === "fin_wait_for_approval") {
      const issue = validateInput(inputs.wait_for_approval, input);
      return issue ? invalid(issue) : deps.approvals.poll(id,threadId,String(args.approvalId));
    }
    if (deps.turn && (deps.turn.stopped || !deps.turn.current())) {
      return mcpTextResult(id, "진행이 중단된 요청입니다. 새 작업을 시작하지 마세요.", true, {code:"stopped"});
    }

    // Explicit HITL approval pause tool for Manta Core mid-workflow
    if (rawName === "fin_request_approval") {
      const issue = validateInput(inputs.request_approval,input);
      if (issue) return invalid(issue);
      const appr: ApprovalRequest = {
        id: `appr_${crypto.randomBytes(6).toString("hex")}`,
        threadId,
        category: (args.category as ApprovalCategory) || "booking",
        title: String(args.title || "Manta 작업 승인 필요"),
        summary: String(args.summary || "계속 진행할까요?"),
        details: { ...args, fromMantaMcp: true },
        status: "pending",
        createdAt: Date.now(),
      };
      deps.db.upsertApproval(appr);
      deps.emit({ type: "approval_created", approval: appr });
      return deps.approvals.start(id, appr, async () => {
        const decision = await deps.waitForApproval(appr);
        return mcpTextResult(id, decision, decision !== "approved", {decision});
      });
    }

    const toolName = rawName.startsWith("fin_") ? rawName.slice(4) : rawName;
    const toolDef = deps.registry.get(toolName);
    if (!toolDef) return invalid();
    const {issue,verdict,audit} = deps.registry.inspect(toolDef,input,threadId,deps.sentinel,deps.db,"mcp");
    if (issue) return invalid(issue,Object.keys(toolDef.inputSchema.properties));
    if (verdict.action === "deny") {
      return mcpTextResult(id, `BLOCKED by Fin Sentinel: ${verdict.reason}`, true);
    }

    const execute = async (approvalId?: string) => {
      if (deps.threadId !== undefined && !deps.turn && ["watcher_add","a2a_schedule","phone_call","booking_call"].includes(toolName)) {
        return mcpTextResult(id, "진행 중인 대화 요청이 없습니다. 실행하지 않았습니다.", true);
      }
      try {
        const res = await deps.registry.execute(toolDef,args,{threadId,turn:deps.turn,approvalId,onBookingCall:deps.onBookingCall});
        const clean = deps.sentinel.redactSecrets(res.output, deps.getSecrets());
        if (res.humanGateDetected) {
          return mcpTextResult(id, clean, true, {code:"human_takeover",next:"ask_user"});
        }
        const waiting = res.approvalId && deps.db.getApproval(res.approvalId)?.status === "pending";
        const next = waiting ? "await_user_approval" : res.stopLoop || deps.turn?.stopped ? "stop"
          : res.ok ? "continue" : res.next ?? "check_evidence";
        let output:unknown = clean;
        if (res.ok && (toolName === "lookup" || toolName === "clarify")) {
          try { output = JSON.parse(clean); } catch { /* Plain-text tool response. */ }
        }
        return mcpTextResult(id,output,!res.ok,{
          status:waiting ? "pending" : res.ok ? "ok" : "rejected", next, field:res.field,
          approvalId:res.approvalId, ...res.receipt,
        });
      } catch {
        return mcpTextResult(id,"실행 결과를 확인할 수 없습니다. 자동으로 다시 실행하지 마세요.",true,{code:"execution_unknown"});
      }
    };
    if (verdict.action === "require_approval") {
      const appr: ApprovalRequest = {
        id: `appr_${crypto.randomBytes(6).toString("hex")}`,
        threadId,
        category: verdict.approvalCategory || "external_send",
        title: `Sentinel 승인: ${toolDef.name}`,
        summary: toolDef.name === "device_action" ? deviceSummary(args) : verdict.reason,
        details: { fromMantaMcp: true, tool: toolDef.name, args, tainted: audit.tainted },
        status: "pending",
        createdAt: Date.now(),
      };
      deps.db.upsertApproval(appr);
      deps.emit({ type: "approval_created", approval: appr });
      return deps.approvals.start(id, appr, async () => {
        const decision = await deps.waitForApproval(appr);
        if (decision !== "approved") {
          return mcpTextResult(id, `User ${decision} tool '${toolDef.name}'. Stop or adapt.`, true);
        }
        return execute(appr.id);
      });
    }

    return execute();
  }

  return {
    status: 200,
    body: {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unsupported MCP method: ${method}` },
    },
  };
}

// Manta reads content[].text. Give native MCP clients the same result without a second parse.
function mcpTextResult(id: number | string | null, output: unknown, isError = false, details:Record<string,unknown> = {}) {
  const structuredContent = {ok:!isError, status:isError ? "error" : "ok", next:"stop",output,...details};
  return {status:200, body:{jsonrpc:"2.0",id,result:{
    isError,structuredContent,content:[{type:"text",text:JSON.stringify(structuredContent)}],
  }}};
}

type ToolResult = ReturnType<typeof mcpTextResult>;

// Manta's HTTP MCP client times out at 30s. Poll the same operation without repeating a side effect.
export class McpApprovals {
  private readonly operations = new Map<string, { threadId: string; result: Promise<ToolResult> }>();

  constructor(private readonly pollMs = 15_000) {}

  start(id: ToolResult["body"]["id"], approval: ApprovalRequest, run: () => Promise<ToolResult>) {
    const result = run().catch(() => mcpTextResult(id, "Fin tool execution failed", true));
    this.operations.set(approval.id, { threadId: approval.threadId, result });
    void result.then(() => {
      if (this.operations.has(approval.id)) {
        setTimeout(() => this.operations.delete(approval.id), 5 * 60_000).unref();
      }
    });
    return this.poll(id, approval.threadId, approval.id);
  }

  async poll(id: ToolResult["body"]["id"], threadId: string, approvalId: string) {
    const op = this.operations.get(approvalId);
    if (op?.threadId !== threadId) return mcpTextResult(id, "Unknown or expired approval", true);
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this.pollMs);
    });
    const result = await Promise.race([op.result, timeout]);
    clearTimeout(timer!);
    if (!result) {
      return mcpTextResult(id,"Use fin_wait_for_approval with this approvalId. Do not repeat the action.",false,
        {status:"pending",approvalId,next:"fin_wait_for_approval"});
    }
    this.operations.delete(approvalId);
    return { ...result, body: { ...result.body, id } };
  }
}
