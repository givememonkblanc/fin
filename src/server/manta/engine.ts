import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ActionTurn } from "../brain/action-turn";
import type { BookingCallHandler } from "../tools/registry";
import { spawn, type ChildProcess } from "node:child_process";

export type MantaBackend = "auto" | "agy" | "codex" | "native";

export interface MantaToolUpdate {
  id: string;
  title: string;
  status: "running" | "done" | "error";
  output?: string;
}

export interface MantaPermissionPrompt {
  title: string;
  kind: string;
  details: Record<string, unknown>;
}

// Only retain the execution outcome and non-negative counters from native ACP.
export function mantaRun(result: unknown) {
  const meta = (result as {_meta?: {manta?: Record<string, unknown>}} | null)?._meta?.manta;
  if (meta === undefined) return;
  const value = meta?.outcome;
  const outcome = value === "turn_finished" || value === "verified" || value === "unknown_effect" ? value : "incomplete";
  const usage = meta?.usage as Record<string, unknown> | undefined;
  const counter = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0;
  return {outcome, modelAttempts:counter(usage?.model_attempts), toolCalls:counter(usage?.tool_calls),
    tokens:counter(usage?.tokens), exhausted:!!usage?.stopped} as const;
}

export class EmptyModelResponse extends Error {
  constructor(readonly run?:ReturnType<typeof mantaRun>) {
    super("Manta returned no text or tool calls after retry");
  }
}

// Only a session/prompt error can enter recovery. Fail closed on cancellation or uncertain execution.
export function promptError(error:{code?:number; message?:string; data?:unknown}) {
  if (error.code === -32000) {
    const data = error.data as {kind?:string; cancelled?:boolean; _meta?:{manta?:{outcome?:string}}} | undefined;
    if (data?.kind === "empty_model_response" && data.cancelled === false && data._meta?.manta?.outcome === "incomplete") {
      const run = mantaRun(data);
      if (run && !run.exhausted && run.modelAttempts >= 2) return new EmptyModelResponse(run);
    }
    // Native ACP builds before the structured error shipped this exact signature.
    if (data === undefined && error.message === "Model returned no text or tool calls after retry")
      return new EmptyModelResponse();
  }
  return new Error(error.message || "Manta ACP prompt failed");
}

export interface MantaPromptCallbacks {
  onRun?: (run: NonNullable<ReturnType<typeof mantaRun>>) => void;
  onStart?: () => void;
  turn?: ActionTurn;
  onBookingCall?: BookingCallHandler;
  onTextDelta?: (delta: string) => void;
  onToolUpdate?: (u: MantaToolUpdate) => void;
  /** Called when Manta requests permission; return true to allow or false to reject. */
  onPermissionRequest?: (req: MantaPermissionPrompt) => Promise<boolean>;
}

export interface MantaEngineStatus {
  available: boolean;
  binaryPath: string | null;
  backend: MantaBackend;
  connected: boolean;
}

/** Finds installed `manta` or `rustcode` Rust binary across Unix & Windows user paths. */
export function resolveMantaBinary(customBin?: string): string | null {
  const override = customBin?.trim() || process.env.FIN_MANTA_BIN?.trim();
  if (override && fs.existsSync(override)) return override;

  const home = os.homedir();
  const isWin = process.platform === "win32";
  const exts = isWin ? [".exe", ".cmd", ""] : [""];
  const names = ["manta", "rustcode"];
  const dirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".cargo", "bin"),
    ...(process.env.PATH || "").split(path.delimiter).filter(Boolean),
  ];

  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const full = path.join(dir, `${name}${ext}`);
        if (fs.existsSync(full)) return full;
      }
    }
  }
  return null;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  resetIdle: () => void;
  pauseIdle: () => void;
}

/**
 * Official bridge connecting Fin to Manta Core (`manta --acp`).
 * - Maintains isolated ACP sessions per Fin chat thread (`sessionByThread`).
 * - Serializes concurrent prompts cleanly so Web & Telegram never clobber callbacks.
 * - Pauses idle timeouts while waiting for human HITL approval so slow approvals never fail.
 */
export class MantaEngineBridge {
  private proc: ChildProcess | null = null;
  private initialized = false;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly sessionByThread = new Map<string, string>();
  private nextId = 1;
  private active: (MantaPromptCallbacks & {
    threadId: string;
    sessionId: string;
    rpc?: PendingRpc;
    holds: number;
  }) | null = null;
  private promptQueue: Promise<void> = Promise.resolve();
  private readonly promptIdleMs: number;
  private backend: MantaBackend = "auto";
  private customBin?: string;
  private customArgs?: string[];
  private cwd: string;
  private finMcpServer?: { url: string; token: string };

  constructor(opts: {
    cwd: string;
    backend?: MantaBackend;
    promptIdleMs?: number;
    customBin?: string;
    customArgs?: string[];
  }) {
    this.cwd = opts.cwd;
    this.promptIdleMs = opts.promptIdleMs ?? 120_000;
    this.backend = opts.backend || "auto";
    this.customBin = opts.customBin;
    this.customArgs = opts.customArgs;
  }

  setFinMcpServer(url: string, token: string): void {
    this.finMcpServer = { url, token };
  }

  configure(backend: MantaBackend): void {
    if (this.backend !== backend) {
      this.backend = backend;
      this.stop();
    }
  }

  getStatus(): MantaEngineStatus {
    const bin = resolveMantaBinary(this.customBin);
    return {
      available: Boolean(bin),
      binaryPath: bin,
      backend: this.backend,
      connected: Boolean(this.proc && this.proc.exitCode === null && this.initialized),
    };
  }

  private ensureProcess(): void {
    if (this.proc && this.proc.exitCode === null) return;
    const bin = resolveMantaBinary(this.customBin);
    if (!bin) {
      throw new Error(
        "Manta binary (`manta` or `rustcode`) not found on PATH. Install Manta CLI first.",
      );
    }

    const args = this.customArgs
      ? [...this.customArgs]
      : this.backend === "auto"
        ? ["--acp"]
        : ["--acp", "--backend", this.backend];

    const proc = spawn(bin, args, {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      env: { ...process.env, MANTA_REMORA_CLIENT: "fin", KATCLOUD_API_KEY: undefined },
    });

    this.proc = proc;
    let buf = "";
    proc.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (this.proc !== proc) return;
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) void this.handleLine(line);
      }
    });

    const onExit = () => {
      if (this.proc === proc) this.stop();
    };
    proc.on("exit", onExit);
    proc.on("error", onExit);
  }

  private writeMsg(msg: unknown): void {
    if (!this.proc?.stdin?.writable) return;
    this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  private request(
    method: string,
    params: unknown,
    idleTimeoutMs = 45_000,
  ): Promise<unknown> {
    this.ensureProcess();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const pauseIdle = () => clearTimeout(timer);
      const resetIdle = () => {
        pauseIdle();
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`Manta ACP idle timeout on ${method}`));
          // Discard the stalled session so late updates cannot reach a later prompt.
          this.stop();
        }, idleTimeoutMs);
      };
      const rpc = { resolve, reject, resetIdle, pauseIdle };
      if (method === "session/prompt" && this.active) this.active.rpc = rpc;
      this.pending.set(id, rpc);
      resetIdle();
      this.writeMsg({ jsonrpc: "2.0", id, method, params });
    });
  }

  actionTurn(threadId?: string) {
    return this.active?.threadId === threadId ? this.active?.turn : undefined;
  }

  // Capture the current turn before executing the tool. A late callback cannot attach to the next prompt.
  bookingHandler(threadId?: string): BookingCallHandler | undefined {
    const turn = this.active;
    if (!turn || turn.threadId !== threadId) return undefined;
    return result => {
      if (this.active === turn) turn.onBookingCall?.(result);
    };
  }

  /** Each approval releases only its own hold, even after an engine restart. */
  holdForApproval(threadId: string): () => void {
    const active = this.active;
    if (!active || active.threadId !== threadId) return () => {};
    active.holds++;
    active.rpc?.pauseIdle();
    return () => {
      if (this.active === active && --active.holds === 0) active.rpc?.resetIdle();
    };
  }

  private async handleLine(line: string): Promise<void> {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof msg.id === "number" && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      p.pauseIdle();
      if (msg.error) {
        const err = msg.error as { message?: string };
        p.reject(p === this.active?.rpc ? promptError(err) : new Error(err.message || JSON.stringify(msg.error)));
      } else {
        p.resolve(msg.result);
      }
      return;
    }

    const active = this.active;
    const sid = (msg.params as { sessionId?: string } | undefined)?.sessionId;
    if (!active || (sid && sid !== active.sessionId)) return;
    if (msg.method === "session/request_permission" && msg.id !== undefined) {
      const params = (msg.params ?? {}) as {
        options?: Array<{ optionId?: string; kind?: string }>;
        toolCall?: { title?: string; kind?: string; rawInput?: unknown };
      };
      const options = params.options || [];
      const title = String(params.toolCall?.title || params.toolCall?.kind || "Manta 작업");
      const kind = String(params.toolCall?.kind || "execute");

      let allow = false;
      // Explicit ACP Ask rules apply to reads as well as writes.
      if (active.onPermissionRequest) {
        const release = this.holdForApproval(active.threadId);
        try {
          allow = await active.onPermissionRequest({
            title,
            kind,
            details: { rawInput: params.toolCall?.rawInput ?? {} },
          });
        } catch {
          allow = false;
        } finally {
          release();
        }
      }

      if (this.active !== active) return;
      const picked = allow
        ? options.find((o) => o.kind === "allow_once")
        : options.find((o) => o.kind === "reject_once");

      this.writeMsg({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          outcome: picked?.optionId
            ? { outcome: "selected", optionId: picked.optionId }
            : { outcome: "cancelled" },
        },
      });
      return;
    }

    if (msg.method === "session/update") {
      if (!active.holds) active.rpc?.resetIdle();
      const params = (msg.params ?? {}) as { update?: Record<string, unknown> };
      const u = params.update;
      if (!u) return;
      const updateType = String(u.sessionUpdate || "");

      if (updateType === "agent_message_chunk") {
        const content = u.content as { type?: string; text?: string } | undefined;
        if (content?.type === "text" && typeof content.text === "string") {
          active.onTextDelta?.(content.text);
        }
      } else if (updateType === "tool_call" || updateType === "tool_call_update") {
        const rawSt = String(u.status || "in_progress");
        active.onToolUpdate?.({
          id: String(u.toolCallId || `mtc_${Date.now()}`),
          title: String(u.title || u.kind || "manta tool"),
          status: rawSt === "completed" ? "done" : rawSt === "failed" ? "error" : "running",
          output: u.rawOutput !== undefined ? String(u.rawOutput) : undefined,
        });
      }
    }
  }

  /** Ensures an isolated ACP session exists for the given Fin chat thread. */
  async ensureSession(threadId: string): Promise<string> {
    if (this.proc && this.proc.exitCode === null) {
      const existing = this.sessionByThread.get(threadId);
      if (existing) return existing;
    }

    if (!this.initialized || !this.proc || this.proc.exitCode !== null) {
      await this.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "fin", version: "0.3.0" },
      });
      this.initialized = true;
    }

    const mcpServers = this.finMcpServer
      ? [
          {
            name: "fin",
            url: this.finMcpServer.url,
            type: "http",
            headers: [
              { name: "Authorization", value: `Bearer ${this.finMcpServer.token}` },
              { name: "X-Fin-Thread", value: encodeURIComponent(threadId) },
            ],
          },
        ]
      : [];

    const res = (await this.request("session/new", {
      cwd: this.cwd,
      mcpServers,
    })) as { sessionId?: string };

    const sid = res?.sessionId;
    if (!sid) throw new Error("Manta returned no ACP sessionId");
    this.sessionByThread.set(threadId, sid);
    return sid;
  }

  /** Sends a prompt for a specific thread, serialized safely across concurrent callers. */
  prompt(threadId: string, text: string, cb: MantaPromptCallbacks = {}): Promise<string> {
    const run = async (): Promise<string> => {
      const sid = await this.ensureSession(threadId);
      cb.onStart?.();
      let fullText = "";
      const titles = new Map<string, string>();
      this.active = {
        threadId, sessionId: sid, holds: 0,
        onTextDelta: (delta) => {
          fullText += delta;
          cb.onTextDelta?.(delta);
        },
        onToolUpdate: update => {
          // Native ACP sends the title once. Text preceding a tool is progress, not the final answer.
          if (!titles.has(update.id)) {
            fullText = "";
            titles.set(update.id, update.title);
          }
          cb.onToolUpdate?.({...update, title: titles.get(update.id)!});
        },
        turn: cb.turn,
        onBookingCall: cb.onBookingCall,
        onPermissionRequest: cb.onPermissionRequest,
      };
      const active = this.active;
      if (cb.turn) cb.turn.onStop = () => {
        if (this.active === active) this.writeMsg({jsonrpc:"2.0", method:"session/cancel", params:{sessionId:sid}});
      };
      try {
        const result = await this.request(
          "session/prompt",
          {
            sessionId: sid,
            prompt: [{ type: "text", text }],
          },
          this.promptIdleMs,
        );
        const run = mantaRun(result);
        if (run) cb.onRun?.(run);
        if (cb.turn?.stopped || run?.exhausted || run?.outcome === "incomplete" || run?.outcome === "unknown_effect") return "";
        // Some older ACP clients omit stopReason. Explicit interruptions invalidate partial text.
        if (result && typeof result === "object" && "stopReason" in result && result.stopReason !== "end_turn") {
          throw new Error("모델 응답이 중단됐습니다.");
        }
        return fullText.trim();
      } catch (error) {
        if (cb.turn?.stopped) return "";
        throw error;
      } finally {
        if (cb.turn) cb.turn.onStop = undefined;
        this.active = null;
      }
    };

    const next = this.promptQueue.then(run);
    this.promptQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  stop(): void {
    this.initialized = false;
    this.sessionByThread.clear();
    try {
      this.proc?.kill();
    } catch {
      // ignore
    }
    this.proc = null;
    this.active = null;
    for (const p of this.pending.values()) {
      p.pauseIdle();
      p.reject(new Error("Manta ACP engine exited"));
    }
    this.pending.clear();
  }
}
