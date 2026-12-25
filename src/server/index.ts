import fs from "node:fs";
import path from "node:path";

import type { ServerWebSocket } from "bun";

import type { FinEvent } from "../shared/types";
import { A2AEngine, SlotUnavailableError, type IncomingA2APayload } from "./a2a/protocol";
import {
  constantTimeEqual,
  getFinDataDir,
  isAuthorizedRequest,
  loadOrCreateAuthToken,
} from "./auth";
import { AssignmentRunner } from "./assignments";
import { FinActionAgent, type FinAgentDeps } from "./brain/agent";
import { configuredAdvisor } from "./brain/team";
import { DailyBriefingEngine } from "./briefing/engine";
import { BrowserSession } from "./browser/session";
import { prepareBookingCall } from "./a2a/booking";
import { TelegramGateway } from "./channels/telegram";
import { FinDatabase } from "./db";
import { MantaHubClient } from "./devices/manta-hub";
import { HeartbeatRunner } from "./heartbeat/runner";
import { MantaEngineBridge } from "./manta/engine";
import { handleFinMcpRequest, McpApprovals } from "./manta/mcp-endpoint";
import { MarkdownMemoryStore } from "./memory/store";
import { localReef, ReefTracker, type ReefConfig } from "./reef";
import { handleProtectedApi } from "./routes/api";
import { jsonResponse, readJsonBody } from "./routes/http";
import { extractVaultSecrets, Sentinel } from "./security/sentinel";
import { checkSkills } from "./skills/catalog";
import { registerBuiltinTools } from "./tools/builtins";
import { ToolRegistry } from "./tools/registry";
import { PhoneCallAgent } from "./voice/call-agent";
import { TwilioRealtimeBridge, type TwilioWsData } from "./voice/realtime-bridge";
import { WatcherEngine } from "./watchers/engine";

export interface FinServerOptions {
  host?: string;
  port?: number;
  dataDir?: string;
  dbPath?: string;
  reef?: ReefConfig;
  token?: string;
  ownerName?: string;
  webDistDir?: string;
  startWatchers?: boolean;
  startHeartbeat?: boolean;
  startTelegram?: boolean;
  telegramApiBaseUrl?: string;
  realtimeWsUrl?: string;
  a2aSharedSecret?: string;
  mantaCustomBin?: string;
  mantaCustomArgs?: string[];
  plannerOverride?: FinAgentDeps["plannerOverride"];
  advisor?: FinAgentDeps["advisor"];
  recordTeam?: FinAgentDeps["recordTeam"];
}

export interface RunningFinServer {
  url: string;
  token: string;
  port: number;
  db: FinDatabase;
  memory: MarkdownMemoryStore;
  sentinel: Sentinel;
  registry: ToolRegistry;
  manta: MantaEngineBridge;
  heartbeat: HeartbeatRunner;
  briefing: DailyBriefingEngine;
  telegram: TelegramGateway;
  browser: BrowserSession;
  watchers: WatcherEngine;
  calls: PhoneCallAgent;
  voiceBridge: TwilioRealtimeBridge;
  a2a: A2AEngine;
  assignments: AssignmentRunner;
  agent: FinActionAgent;
  stop: () => Promise<void>;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export function createFinServer(opts: FinServerOptions = {}): RunningFinServer {
  const host = opts.host || process.env.FIN_HOST || "127.0.0.1";
  const port = opts.port ?? Number(process.env.FIN_PORT || 7900);
  const dataDir = opts.dataDir || getFinDataDir();
  const dbPath = opts.dbPath || path.join(dataDir, "fin.db");
  const token = opts.token || loadOrCreateAuthToken(dataDir);
  const webDistDir = path.resolve(
    opts.webDistDir || path.resolve(import.meta.dir, "..", "..", "dist", "web"),
  );
  const webRoot = fs.existsSync(webDistDir) ? fs.realpathSync(webDistDir) : webDistDir;
  const webDistPrefix = webRoot.endsWith(path.sep) ? webRoot : webRoot + path.sep;
  const a2aSecret = opts.a2aSharedSecret?.trim() || process.env.FIN_A2A_SECRET?.trim() || "";

  const db = new FinDatabase(dbPath);
  if (opts.ownerName) {
    db.saveVault({ ownerName: opts.ownerName });
  }

  let reef: ReefTracker | undefined;
  if (opts.reef) {
    try { reef = new ReefTracker(db, dataDir, opts.reef); }
    catch { console.warn("[fin] Cannot initialize Reef. Tracking disabled."); }
  }

  const sockets = new Set<ServerWebSocket<unknown>>();
  const emit = (ev: FinEvent) => {
    reef?.observe(ev);
    if (ev.type === "a2a_updated") agent.refreshBooking(ev.session.id);
    if (ev.type === "call_updated" && ev.call.booking) agent.refreshBooking(ev.call.booking.sessionId);
    if (ev.type === "approval_created") telegram.notifyActiveChat(ev.approval);
    if (!sockets.size) return;
    const payload = JSON.stringify(ev);
    for (const ws of sockets) {
      try {
        ws.send(payload);
      } catch {
        sockets.delete(ws);
      }
    }
  };

  const vaultInit = db.getVault();
  const memory = new MarkdownMemoryStore(dataDir);
  const sentinel = new Sentinel();
  const registry = new ToolRegistry();
  const manta = new MantaEngineBridge({
    cwd: dataDir,
    backend: vaultInit.mantaBackend,
    customBin: opts.mantaCustomBin,
    customArgs: opts.mantaCustomArgs,
  });
  const hub = new MantaHubClient(vaultInit.mantaHubUrl, vaultInit.mantaHubToken);
  const browser = new BrowserSession(dataDir, (state) => emit({ type: "browser_frame", state }));
  const watchers = new WatcherEngine(db, emit, browser);
  const voiceBridge = new TwilioRealtimeBridge(db, emit, opts.realtimeWsUrl);
  const calls = new PhoneCallAgent(db, emit, (cid) => voiceBridge.issueToken(cid, "webhook"), c => reef?.beginCall(c));
  const a2a = new A2AEngine(db, emit, id => {
    // A missing number stays on the existing manual entry path in Friends.
    prepareBookingCall({ db, calls }, id);
  });
  const heartbeat = new HeartbeatRunner(db, memory, watchers, emit);
  const briefing = new DailyBriefingEngine(db, memory);

  registerBuiltinTools(registry, { db, memory, browser, hub, watchers, calls, a2a, emit });
  checkSkills(registry);

  const agent = new FinActionAgent({
    db,
    memory,
    sentinel,
    registry,
    manta,
    browser,
    hub,
    watchers,
    calls,
    a2a,
    emit,
    plannerOverride: opts.plannerOverride,
    advisor: opts.advisor,
    recordTeam: opts.recordTeam ?? (span => reef?.team(span)),
  });

  // Clean up any orphaned in-memory Manta/MCP approvals left from a previous server crash/restart
  db.expireStaleLiveApprovals();
  db.markInterruptedSuggestions();
  calls.resumePending();
  watchers.onChecked = id => agent.resumeBookingWatch(id);
  agent.restoreBookings();

  const mcpApprovals = new McpApprovals();
  const telegram = new TelegramGateway({
    db,
    agent,
    heartbeat,
    briefing,
    apiBaseUrl: opts.telegramApiBaseUrl,
  });

  if (db.listThreads().length === 0) {
    agent.ensureThread("default", "핀과 시작하기");
  }
  if (db.listSuggestions().length === 0) {
    db.upsertSuggestion({
      id: "sug_welcome_1",
      source: "system",
      title: "실시간 브라우저로 웹 탐색 시작하기",
      body: "원하는 사이트를 열면 Live 탭에서 실시간으로 보고 직접 조작할 수 있어요.",
      prompt: "https://example.com 열어줘",
      status: "active",
      createdAt: Date.now(),
    });
  }

  const assignments = new AssignmentRunner(db, agent, sentinel, emit);
  if (opts.startHeartbeat !== false) assignments.start();
  if (opts.startWatchers !== false) watchers.start();
  if (opts.startHeartbeat !== false) heartbeat.start();
  if (opts.startTelegram !== false) telegram.start();
  void briefing.generate(false);

  let serverUrl = `http://${host}:${port}`;

  const server = Bun.serve<{ kind: "ui" } | TwilioWsData>({
    hostname: host,
    port,
    websocket: {
      open(ws) {
        if (ws.data?.kind === "twilio_media") {
          voiceBridge.handleOpen(ws, ws.data.callId);
          return;
        }
        sockets.add(ws);
      },
      close(ws) {
        if (ws.data?.kind === "twilio_media") {
          voiceBridge.handleClose(ws, ws.data.callId);
          return;
        }
        sockets.delete(ws);
      },
      message(ws, message) {
        if (ws.data?.kind === "twilio_media") {
          voiceBridge.handleTwilioMessage(ws, ws.data.callId, String(message));
        }
      },
    },
    async fetch(req, srv) {
      const url = new URL(req.url);
      const pathname = url.pathname;

      if (pathname === "/ws") {
        if (!isAuthorizedRequest(req, token)) {
          return new Response("Unauthorized", { status: 401 });
        }
        if (srv.upgrade(req, { data: { kind: "ui" } })) return undefined as unknown as Response;
        return new Response("Upgrade failed", { status: 400 });
      }

      // Twilio Bidirectional Media Stream WebSocket (authenticated via per-call stream token)
      const twilioWsMatch = pathname.match(/^\/ws\/twilio-media\/([^/]+)(?:\/([^/]+))?$/);
      if (twilioWsMatch) {
        const callId = twilioWsMatch[1];
        if (!db.getCall(callId)) return new Response("Unknown call", { status: 404 });
        if (!voiceBridge.verifyToken(callId, "stream", twilioWsMatch[2])) {
          return new Response("Unauthorized", { status: 401 });
        }
        if (srv.upgrade(req, { data: { kind: "twilio_media", callId } })) {
          voiceBridge.revokeToken(callId);
          return undefined as unknown as Response;
        }
        return new Response("Upgrade failed", { status: 400 });
      }

      // Twilio TwiML webhook (authenticated via per-call stream token)
      const twimlMatch = pathname.match(/^\/api\/voice\/twilio\/twiml\/([^/]+)$/);
      if (twimlMatch && (req.method === "POST" || req.method === "GET")) {
        const callId = twimlMatch[1];
        if (!db.getCall(callId)) return new Response("Not found", { status: 404 });
        if (!voiceBridge.verifyToken(callId, "webhook", url.searchParams.get("st"))) {
          return new Response("Unauthorized", { status: 401 });
        }
        const base = db.getVault().publicBaseUrl?.trim() || serverUrl;
        const xml = voiceBridge.buildStreamTwiml(callId, base);
        return new Response(xml, { headers: { "Content-Type": "text/xml; charset=utf-8", "Cache-Control": "no-store" } });
      }

      // Streamable HTTP MCP Endpoint (`POST /mcp`) for Manta Core
      if (pathname === "/mcp" && req.method === "POST") {
        if (!isAuthorizedRequest(req, token)) {
          return jsonResponse({ error: "Unauthorized" }, 401);
        }
        const rawBody = await readJsonBody(req);
        srv.timeout(req, 0);
        const threadHeader = req.headers.get("x-fin-thread");
        let threadId: string | undefined;
        try {
          threadId = threadHeader ? decodeURIComponent(threadHeader) : undefined;
        } catch {
          return jsonResponse({ error: "Invalid thread ID" }, 400);
        }
        const res = await handleFinMcpRequest(rawBody, {
          threadId,
          approvals: mcpApprovals,
          turn: manta.actionTurn(threadId),
          onBookingCall: manta.bookingHandler(threadId),
          db,
          sentinel,
          registry,
          emit,
          getSecrets: () => extractVaultSecrets(db.getVault()),
          waitForApproval: (appr) => agent.waitForApproval(appr),
        });
        return jsonResponse(res.body, res.status);
      }

      // Public A2A discovery & secret-checked peer negotiation
      if (pathname === "/api/a2a/card" && req.method === "GET") {
        const v = db.getVault();
        return jsonResponse({
          name: v.ownerName,
          endpointUrl: v.publicBaseUrl || serverUrl,
          protocol: "fin-a2a/v1",
        });
      }

      if (["/api/a2a/negotiate", "/api/a2a/decision"].includes(pathname) && req.method === "POST") {
        const body = await readJsonBody<IncomingA2APayload & { decision: string; peerSessionId: string }>(req);
        if (typeof body?.fromName !== "string" || !body.fromName.trim()) {
          return jsonResponse({ error: "Invalid A2A peer" }, 400);
        }
        const encoded = req.headers.get("x-fin-a2a-secret-base64");
        const incomingSecret = encoded ? Buffer.from(encoded, "base64").toString() : req.headers.get("x-fin-a2a-secret") || "";
        const named = db.listPeers().filter(p => p.name === body.fromName);
        const matches = named.filter(p => p.sharedSecret && constantTimeEqual(incomingSecret, p.sharedSecret));
        const fallback = named.length <= 1 && !named[0]?.sharedSecret && a2aSecret && constantTimeEqual(incomingSecret, a2aSecret);
        if (matches.length !== 1 && !fallback) {
          return jsonResponse({ error: "Unauthorized A2A peer" }, 401);
        }
        const peerId = (matches[0] ?? named[0])?.id;
        if (pathname === "/api/a2a/decision") {
          if (typeof body.sessionId !== "string" || typeof body.peerSessionId !== "string" ||
              !["pending", "approved", "rejected"].includes(body.decision)) {
            return jsonResponse({ error: "Invalid decision" }, 400);
          }
          const result = a2a.receiveDecision(body.sessionId, body.fromName, body.peerSessionId, body.decision, peerId);
          return result ? jsonResponse(result) : jsonResponse({ error: "Unknown session" }, 404);
        }
        if (
          (body.fixedSlot !== undefined && typeof body.fixedSlot !== "boolean") ||
          typeof body.topic !== "string" || !body.topic.trim() ||
          (body.sessionId !== undefined && typeof body.sessionId !== "string") ||
          !Array.isArray(body.proposedSlots) || !body.proposedSlots.every((s) => typeof s === "string") ||
          !Array.isArray(body.preferredCuisines) || !body.preferredCuisines.every((c) => typeof c === "string") ||
          (body.venue !== undefined && (typeof body.venue !== "string" || !body.venue.trim() || body.venue.length > 100)) ||
          (body.location !== undefined && typeof body.location !== "string")
        ) return jsonResponse({ error: "Invalid A2A payload" }, 400);
        const result = a2a.handleIncomingNegotiation(body, peerId);
        return result ? jsonResponse(result) : jsonResponse({ error: "지정한 시간에 약속을 잡을 수 없습니다." }, 409);
      }

      if (pathname === "/api/health" && req.method === "GET") {
        return jsonResponse({ ok: true, service: "fin", engine: "manta", manta: manta.getStatus() });
      }

      if (pathname.startsWith("/api/")) {
        if (!isAuthorizedRequest(req, token)) {
          return jsonResponse({ error: "Unauthorized" }, 401);
        }
        try {
          if (req.method === "POST" && /^\/api\/threads\/[^/]+\/send$/.test(pathname)) {
            srv.timeout(req, 0);
          }
          return await handleProtectedApi(req, url, {
            assignments,
            registry,
            reef,
            db,
            memory,
            manta,
            hub,
            browser,
            watchers,
            calls,
            a2a,
            heartbeat,
            briefing,
            telegram,
            agent,
            getServerUrl: () => serverUrl,
            emit,
          });
        } catch (err) {
          if (err instanceof SlotUnavailableError) return jsonResponse({ error: err.message }, 409);
          return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
        }
      }

      // Apply the same boundary to requested assets and the SPA fallback, including symlinks.
      for (const file of [pathname.replace(/^\/+/, ""), "index.html"]) {
        const candidate = path.resolve(webRoot, file);
        if (!candidate.startsWith(webDistPrefix) || !fs.existsSync(candidate)) continue;
        const resolved = fs.realpathSync(candidate);
        if (!resolved.startsWith(webDistPrefix) || !fs.statSync(resolved).isFile()) continue;
        const ext = path.extname(resolved).toLowerCase();
        return new Response(Bun.file(resolved), {
          headers: { "Content-Type": MIME_BY_EXT[ext] || "application/octet-stream" },
        });
      }
      return new Response("Fin server running. Run `bun run build` to build the Web PWA.", {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    },
  });

  const actualPort = server.port ?? port;
  const loopbackHost = host === "0.0.0.0" ? "127.0.0.1" : host;
  serverUrl = `http://${host}:${actualPort}`;
  manta.setFinMcpServer(`http://${loopbackHost}:${actualPort}/mcp`, token);

  return {
    url: serverUrl,
    token,
    port: actualPort,
    db,
    memory,
    sentinel,
    registry,
    manta,
    heartbeat,
    briefing,
    telegram,
    browser,
    watchers,
    calls,
    voiceBridge,
    a2a,
    assignments,
    agent,
    stop: async () => {
      assignments.stop();
      agent.stopReviews();
      telegram.stop();
      heartbeat.stop();
      manta.stop();
      calls.stop();
      hub.stop();
      watchers.stop();
      await watchers.drain();
      await browser.stop();
      server.stop(true);
      await reef?.close();
      db.close();
    },
  };
}

if (import.meta.main) {
  const running = createFinServer({ reef: localReef(getFinDataDir()), advisor:configuredAdvisor() });
  console.log(`[fin] Powered by Manta Core (${running.manta.getStatus().binaryPath || "not installed"})`);
  console.log(`[fin] Open-Source Personal Action Agent running at ${running.url}`);
  console.log(`[fin] Mobile/Web URL with auth: ${running.url}/?token=${running.token}`);
}
