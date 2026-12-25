import type { Assignment, FinEvent } from "../shared/types";
import type { FinActionAgent } from "./brain/agent";
import type { FinDatabase } from "./db";
import { jsonResponse, readJsonBody } from "./routes/http";
import { extractVaultSecrets, type Sentinel } from "./security/sentinel";

const conflict = () => jsonResponse({ error: "작업 상태가 바뀌었어요. 새로고침 후 다시 확인하세요." }, 409);

// Fixed intervals from the original due time. Never replay a backlog.
function nextDue(task: Assignment) {
  const step = (task.repeat === "weekly" ? 7 : 1) * 86400000;
  return task.dueAt + Math.max(1, Math.floor((Date.now() - task.dueAt) / step) + 1) * step;
}

export class AssignmentRunner {
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private active = 0;

  constructor(
    private db: FinDatabase,
    private agent: FinActionAgent,
    private sentinel: Sentinel,
    private emit: (event: FinEvent) => void,
  ) {
    // A previous process may have executed a tool before saving its outcome.
    for (const task of db.assignments()) {
      if (task.state === "running") db.updateAssignment(task, "review", "interrupted");
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 5000);
    this.tick();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }

  private change(task: Assignment, state: Assignment["state"], reason?: Assignment["reason"], dueAt?: number) {
    const saved = this.db.updateAssignment(task, state, reason, dueAt);
    if (saved)
      this.emit({
        type: "state_changed",
        assignmentReady:
          (state === "review" && reason !== "approval") || reason === "reply" ? task.threadId : undefined,
      });
    return saved;
  }

  tick() {
    if (this.stopped || this.active >= 2) return;
    const now = Date.now();
    for (const task of this.db.assignments(now)) {
      if (this.active >= 2) break;
      const thread = this.db.getThread(task.threadId);
      if (now - task.dueAt > 15 * 60000) {
        this.change(task, "review", "overdue");
      } else if (!thread || thread.status !== "idle" || this.db.hasPendingApproval(task.threadId)) {
        this.change(task, "review", "approval");
      } else {
        const claimed = this.change(task, "running");
        if (claimed) void this.execute(claimed);
      }
    }
  }

  private async execute(task: Assignment) {
    this.active++;
    try {
      // A scheduled instruction must never be consumed as an answer to an old clarification.
      const reply = await this.agent.handleUserPrompt(task.threadId, task.goal, {
        request: task.goal,
        receivedAt: Date.now(),
      });
      if (this.stopped) return;
      const steps = reply.steps ?? [];
      if (
        this.db.hasPendingApproval(task.threadId) ||
        reply.approvalId ||
        steps.some((s) => s.status === "waiting_approval")
      ) {
        this.change(task, "review", "approval");
      } else if (steps.some((s) => s.tool === "fin_clarify") || reply.bookingProgress?.state === "waiting") {
        this.change(task, "review", "input");
      } else if (
        steps.some((s) => s.status !== "done") ||
        reply.bookingProgress?.state === "blocked" ||
        !reply.content.trim()
      ) {
        this.change(task, "review", "error");
      } else if (task.repeat !== "once") {
        this.change(task, "scheduled", "reply", nextDue(task));
      } else {
        this.change(task, "review", "reply");
      }
    } catch {
      if (!this.stopped) this.change(task, "review", "error");
    } finally {
      this.active--;
    }
  }

  async route(req: Request, path: string) {
    if (req.method !== "POST") return jsonResponse({ error: "Not found" }, 404);
    const body = await readJsonBody(req);
    if (!body || typeof body !== "object") return jsonResponse({ error: "잘못된 요청입니다." }, 400);
    if (path === "/api/assignments") {
      const { requestId, goal, dueAt, repeat } = body;
      if (
        typeof requestId !== "string" ||
        !/^[0-9a-f-]{36}$/.test(requestId) ||
        typeof goal !== "string" ||
        !goal.trim() ||
        goal.length > 2000 ||
        !(repeat === "once" || repeat === "daily" || repeat === "weekly") ||
        !(dueAt === null || (typeof dueAt === "number" && Number.isSafeInteger(dueAt) && dueAt > 0))
      ) {
        return jsonResponse({ error: "목표와 실행 시각을 확인하세요. 예약은 1년 이내로 설정할 수 있어요." }, 400);
      }
      const threadId = "work_" + requestId;
      const clean = this.sentinel.redactSecrets(goal.trim(), extractVaultSecrets(this.db.getVault()));
      const prior = this.db.assignment(threadId);
      if (prior)
        return prior.goal === clean && prior.repeat === repeat && dueAt === prior.firstDueAt
          ? jsonResponse({ task: prior })
          : conflict();
      if (dueAt !== null && (dueAt <= Date.now() || dueAt > Date.now() + 366 * 86400000))
        return jsonResponse({ error: "예약은 앞으로 1년 이내로 설정하세요." }, 400);
      if (this.db.getThread(threadId)) return conflict();
      const now = Date.now();
      const task: Assignment = {
        threadId,
        goal: clean,
        state: "scheduled",
        firstDueAt: dueAt,
        dueAt: dueAt ?? now,
        repeat,
        createdAt: now,
        updatedAt: now,
        runs: 0,
        revision: 1,
      };
      this.db.createAssignment(task);
      this.emit({ type: "state_changed" });
      this.tick();
      return jsonResponse({ task: this.db.assignment(threadId) }, 201);
    }

    const id = path.match(/^\/api\/assignments\/(work_[a-f0-9-]+)$/)?.[1];
    const task = id && this.db.assignment(id);
    if (!task) return jsonResponse({ error: "작업을 찾을 수 없습니다." }, 404);
    if (task.revision !== body.revision || task.state === "done") return conflict();
    let next: Assignment | undefined;
    if (body.action === "pause" && task.state === "scheduled") {
      next = this.change(task, "paused");
    } else if (body.action === "resume" && task.state === "paused" && task.dueAt > Date.now()) {
      next = this.change(task, "scheduled");
    } else if (body.action === "finish" && task.state !== "running" && !this.db.hasPendingApproval(task.threadId)) {
      next = this.change(task, "done");
    } else if (
      body.action === "next" &&
      task.repeat !== "once" &&
      task.state === "review" &&
      !this.db.hasPendingApproval(task.threadId)
    ) {
      next = this.change(task, "scheduled", undefined, nextDue(task));
    } else if (
      body.action === "now" &&
      (task.state === "paused" || task.reason === "overdue") &&
      !this.db.hasPendingApproval(task.threadId)
    ) {
      next = this.change(task, "scheduled", undefined, Date.now());
      this.tick();
    }
    return next ? jsonResponse({ task: this.db.assignment(task.threadId) }) : conflict();
  }
}
