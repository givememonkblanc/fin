import { instructions } from "../instructions";
import { skills } from "../skills/catalog";
import type { ToolRegistry } from "../tools/registry";
import { vaultSecretFields, type PublicVault, type FinBootstrapState, type FinEvent, type VaultProfile } from "../../shared/types";
import type { A2AEngine } from "../a2a/protocol";
import type { FinActionAgent } from "../brain/agent";
import type { DailyBriefingEngine } from "../briefing/engine";
import type { BrowserSession } from "../browser/session";
import type { TelegramGateway } from "../channels/telegram";
import { DEFAULT_VAULT, publicMessage, type FinDatabase } from "../db";
import type { MantaHubClient } from "../devices/manta-hub";
import type { HeartbeatRunner } from "../heartbeat/runner";
import type { MantaEngineBridge } from "../manta/engine";
import type { CoreMemoryDoc, MarkdownMemoryStore } from "../memory/store";
import type { ReefTracker } from "../reef";
import type { PhoneCallAgent } from "../voice/call-agent";
import type { WatcherEngine } from "../watchers/engine";

import type { AssignmentRunner } from "../assignments";
import { validKatConfig } from "../voice/katcloud";
import { handleChat } from "./chat";
import { handleBrowser } from "./browser";
import { handleAutomation, publicPeer } from "./automation";
import { jsonResponse, readJsonBody } from "./http";

function publicVault(vault: VaultProfile, env: Record<string,string>): PublicVault {
  const { katApiKey, twilioAuthToken, telegramBotToken, mantaHubToken, calendarIcsUrl, ...settings } = vault;
  return {
    ...settings, katEnv: Object.keys(env),
    configured: {
      katApiKey: !!katApiKey, twilioAuthToken: !!twilioAuthToken, telegramBotToken: !!telegramBotToken,
      mantaHubToken: !!mantaHubToken, calendarIcsUrl: !!calendarIcsUrl,
    },
  };
}

const CORE_DOCS = new Set<CoreMemoryDoc>(["SOUL.md", "MEMORY.md", "HEARTBEAT.md"]);

export interface ApiRouteContext {
  assignments: AssignmentRunner;
  registry: ToolRegistry;
  reef?: ReefTracker;
  db: FinDatabase;
  memory: MarkdownMemoryStore;
  manta: MantaEngineBridge;
  hub: MantaHubClient;
  browser: BrowserSession;
  watchers: WatcherEngine;
  calls: PhoneCallAgent;
  a2a: A2AEngine;
  heartbeat: HeartbeatRunner;
  briefing: DailyBriefingEngine;
  telegram: TelegramGateway;
  agent: FinActionAgent;
  getServerUrl: () => string;
  emit: (ev: FinEvent) => void;
}

/** Handles all authenticated `/api/*` REST routes for Fin. */
export async function handleProtectedApi(
  req: Request,
  url: URL,
  ctx: ApiRouteContext,
): Promise<Response> {
  const { pathname } = url;
  const { db, memory, manta, hub, browser, heartbeat, briefing, telegram, emit } = ctx;
  const domain = pathname.split("/")[2];
  if (domain === "assignments") return ctx.assignments.route(req, pathname);
  if (["threads", "approvals", "suggestions", "briefing"].includes(domain)) {
    return handleChat(req, pathname, ctx);
  }
  if (domain === "browser" || domain === "devices") return handleBrowser(req, pathname, ctx);
  if (["watchers", "calls", "a2a"].includes(domain)) return handleAutomation(req, pathname, ctx);

  if (pathname === "/api/harness" && req.method === "GET") {
    return jsonResponse({ tools: ctx.registry.catalog(), instructions, skills });
  }
  if (pathname === "/api/harness/preview" && req.method === "POST") {
    const body = await readJsonBody<{ request?: string }>(req);
    if (typeof body?.request !== "string" || !body.request.trim() || body.request.length > 4000) {
      return jsonResponse({ error: "요청을 1~4000자로 입력하세요." }, 400);
    }
    const selected = ctx.agent.previewSkills(body.request);
    return jsonResponse({
      skills: selected.map(skill => skill.name),
      tools: [...new Set(selected.flatMap(skill => skill.tools))],
    });
  }

  if (pathname === "/api/reef/connection" && req.method === "GET") {
    return jsonResponse(ctx.reef ? await ctx.reef.connection() : { enabled: false });
  }
  if (pathname === "/api/reef/status" && req.method === "GET") {
    return jsonResponse(ctx.reef?.status() ?? { enabled: false });
  }
  if (pathname === "/api/reef/displayed" && req.method === "POST") {
    const body = await readJsonBody(req);
    const accepted = typeof body?.id === "string" && !!ctx.reef?.displayed(body.id, body.version);
    return jsonResponse({ accepted });
  }

  if (pathname === "/api/bootstrap" && req.method === "GET") {
    const threads = db.listThreads();
    const messages: Record<string, ReturnType<typeof db.listMessages>> = {};
    // Older clients still request complete histories. The web app needs only the active one.
    const requested = url.searchParams.get("threadId");
    if (requested && !threads.some(t => t.id === requested)) {
      const older = db.getThread(requested);
      if (older) threads.push(older);
    }
    const active = threads.find((t) => t.id === requested) ?? threads[0];
    for (const t of threads) {
      if (!requested || t === active) messages[t.id] = db.listMessages(t.id).map(publicMessage);
    }
    const v = db.getVault();
    const dailyBriefing = briefing.getCached() || (await briefing.generate(false));
    const payload: FinBootstrapState = {
      assignments: db.assignments(),
      trackingEnabled: !!ctx.reef,
      teamAvailable: ctx.agent.teamAvailable,
      ownerName: v.ownerName,
      threads,
      messages,
      approvals: db.listApprovals(),
      suggestions: db.listSuggestions(),
      briefing: dailyBriefing,
      browser: browser.getState(),
      watchers: db.listWatchers(),
      calls: db.listCalls(),
      peers: db.listPeers().map(publicPeer),
      a2aSessions: db.listA2ASessions(),
      devices: hub.getCachedDevices(),
      vault: publicVault(v, db.katEnv),
      memoryDocs: memory.readAllCore(),
      auditLog: db.listAudit(50),
      manta: manta.getStatus(),
      heartbeat: heartbeat.getStatus(),
      telegram: telegram.getStatus(),
      a2aSelfCard: {
        name: v.ownerName,
        endpointUrl: v.publicBaseUrl || ctx.getServerUrl(),
        protocol: "fin-a2a/v1",
      },
    };
    return jsonResponse(payload);
  }

  // Transparent Markdown Memory
  if (pathname === "/api/memory" && req.method === "GET") {
    return jsonResponse({ docs: memory.readAllCore(), todayLog: memory.readTodayLog() });
  }
  if (pathname === "/api/memory/search" && req.method === "GET") {
    const q = url.searchParams.get("q") || "";
    return jsonResponse({ hits: memory.search(q) });
  }
  const memDocMatch = pathname.match(/^\/api\/memory\/([^/]+)$/);
  if (memDocMatch && req.method === "PUT") {
    const doc = decodeURIComponent(memDocMatch[1]) as CoreMemoryDoc;
    if (!CORE_DOCS.has(doc)) {
      return jsonResponse({ error: "Allowed docs: SOUL.md, MEMORY.md, HEARTBEAT.md" }, 400);
    }
    const body = await readJsonBody<{ content?: string; expectedContent?: string }>(req);
    if (typeof body?.content !== "string") return jsonResponse({ error: "문서 내용이 필요합니다." }, 400);
    const current = memory.readCore(doc);
    if (body.expectedContent !== undefined && current !== body.expectedContent && current !== body.content) {
      return jsonResponse({ error: "다른 창에서 저장한 내용이 있습니다. 두 버전을 확인해 주세요." }, 409);
    }
    memory.writeCore(doc, body.content);
    emit({ type: "state_changed" });
    return jsonResponse({ ok: true, doc });
  }

  // Sentinel Audit & Heartbeat
  if (pathname === "/api/audit" && req.method === "GET") {
    return jsonResponse({ auditLog: db.listAudit(100) });
  }
  if (pathname === "/api/heartbeat/run" && req.method === "POST") {
    const result = await heartbeat.runOnce();
    return jsonResponse({ ...result, heartbeat: heartbeat.getStatus() });
  }

  // Personal Vault
  if (pathname === "/api/vault" && req.method === "PUT") {
    const body = await readJsonBody<Partial<VaultProfile>>(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({ error: "설정 형식이 올바르지 않습니다." }, 400);
    }
    for (const [key, value] of Object.entries(body)) {
      const field = key as keyof VaultProfile;
      const valid = Array.isArray(DEFAULT_VAULT[field])
        ? Array.isArray(value) && value.every(entry => typeof entry === "string")
        : typeof value === "string";
      if (!Object.hasOwn(DEFAULT_VAULT, key) || !valid) {
        return jsonResponse({ error: "알 수 없거나 잘못된 설정 항목입니다." }, 400);
      }
    }
    const current = db.getVault();
    for (const field of vaultSecretFields) {
      if (body[field] === undefined) continue;
      body[field] = body[field].trim();
    }
    // Never send an existing credential to a different hub implicitly.
    if (body.mantaHubUrl !== undefined && body.mantaHubUrl !== current.mantaHubUrl &&
        current.mantaHubToken && body.mantaHubToken === undefined) {
      return jsonResponse({ error: "허브 주소를 변경할 때 토큰을 다시 입력하거나 삭제해 주세요." }, 400);
    }
    if (Object.keys(body).some(key => Object.hasOwn(db.katEnv, key))) {
      return jsonResponse({ error: "서버 환경 변수로 지정한 값은 서버에서 변경해 주세요." }, 400);
    }
    const next = { ...current, ...body };
    if (!["auto", "simulator", "katcloud"].includes(next.phoneProvider) ||
        (next.phoneProvider === "katcloud" && !validKatConfig(next))) {
      return jsonResponse({ error: "KAT Cloud API 키, 숫자 ID 3개와 통화 목적 입력 칸 이름을 확인해 주세요." }, 400);
    }
    const saved = db.saveVault(body);
    hub.configure(saved.mantaHubUrl, saved.mantaHubToken);
    manta.configure(saved.mantaBackend);
    telegram.reload();
    emit({ type: "state_changed" });
    return jsonResponse({ vault: publicVault(saved, db.katEnv) });
  }

  return jsonResponse({ error: "Not found" }, 404);
}
