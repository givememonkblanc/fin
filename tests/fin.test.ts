import { objectInput } from "../src/server/tools/contract";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import { findChromiumBinary } from "../src/server/browser/cdp";
import { createFinServer } from "../src/server/index";
import type { FinBootstrapState } from "../src/shared/types";

process.env.FIN_DISABLE_MANTA = "1";
process.env.FIN_FAST_TEST = "1";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Fin Personal Action AI — Full 6-Pillar E2E", () => {
  test("enforces Bearer auth, runs HITL approval gate for AI phone calls & streams live transcript", async () => {
    const dir = tempDir("fin-call-");
    const srv = createFinServer({
      port: 0,
      dataDir: dir,
      token: "test-secret-token-123456",
      ownerName: "Dohyeon",
      startWatchers: false,
    });

    try {
      // Unauthenticated request blocked
      const unauth = await fetch(`${srv.url}/api/bootstrap`);
      expect(unauth.status).toBe(401);

      const authHeaders = {
        Authorization: `Bearer ${srv.token}`,
        "Content-Type": "application/json",
      };

      // User asks Fin to make a restaurant reservation call via Chat
      const sendRes = await fetch(`${srv.url}/api/threads/default/send`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          text: "강남 스시집에 02-555-0199 내일 저녁 7시 2명 예약 전화해줘",
        }),
      });
      expect(sendRes.status).toBe(200);

      // Must stage an approval request before dialing!
      const boot1 = (await (
        await fetch(`${srv.url}/api/bootstrap`, { headers: authHeaders })
      ).json()) as FinBootstrapState;
      expect(boot1.calls.length).toBe(1);
      expect(boot1.calls[0].status).toBe("awaiting_approval");
      const pendingAppr = boot1.approvals.find((a) => a.category === "phone_call");
      expect(pendingAppr?.status).toBe("pending");

      // Approve the phone call
      const approveRes = await fetch(
        `${srv.url}/api/approvals/${encodeURIComponent(pendingAppr!.id)}/resolve`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ decision: "approved" }),
        },
      );
      expect(approveRes.status).toBe(200);

      // Wait for simulated real-time transcript to finish (up to 2s)
      let boot2: FinBootstrapState | null = null;
      for (let i = 0; i < 20; i++) {
        await Bun.sleep(60);
        boot2 = (await (
          await fetch(`${srv.url}/api/bootstrap`, { headers: authHeaders })
        ).json()) as FinBootstrapState;
        if (boot2.calls[0]?.status === "completed") break;
      }
      expect(boot2?.calls[0].status).toBe("completed");
      expect(boot2?.calls[0].transcript.length).toBeGreaterThanOrEqual(5);
      expect(boot2?.calls[0].summary).toContain("통화 완료");
    } finally {
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("monitors live web page via Watcher and emits Proactive Suggestion on sold-out removal & price drop", async () => {
    let pageHtml = "<html><body><h1>콘서트 티켓</h1><p>현재 매진</p><p>가격 180,000원</p></body></html>";
    const targetSite = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(pageHtml, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      },
    });
    const dir = tempDir("fin-watch-");
    const srv = createFinServer({
      port: 0,
      dataDir: dir,
      token: "watch-token-12345678",
      startWatchers: false,
    });

    try {
      const headers = {
        Authorization: `Bearer ${srv.token}`,
        "Content-Type": "application/json",
      };
      const targetUrl = `http://127.0.0.1:${targetSite.port}/`;

      const createRes = await fetch(`${srv.url}/api/watchers`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "콘서트 취소표 감시",
          url: targetUrl,
          kind: "keyword_absent",
          targetValue: "매진",
        }),
      });
      const { watcher } = (await createRes.json()) as { watcher: { id: string } };

      // 1st check: still sold out -> ok, no trigger
      const chk1 = (await (
        await fetch(`${srv.url}/api/watchers/${watcher.id}/check`, { method: "POST", headers })
      ).json()) as { watcher: { lastStatus: string }; suggestion?: { title: string } };
      expect(chk1.watcher.lastStatus).toBe("ok");
      expect(chk1.suggestion).toBeUndefined();

      // Ticket opens up!
      pageHtml = "<html><body><h1>콘서트 티켓</h1><p>예매 가능! 잔여 2석</p><p>99,000원</p></body></html>";
      const chk2 = (await (
        await fetch(`${srv.url}/api/watchers/${watcher.id}/check`, { method: "POST", headers })
      ).json()) as { watcher: { lastStatus: string }; suggestion?: { title: string; body: string } };
      expect(chk2.watcher.lastStatus).toBe("triggered");
      expect(chk2.suggestion?.title).toContain("콘서트 취소표 감시");
      expect(chk2.suggestion?.body).toContain("매진");
    } finally {
      targetSite.stop(true);
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("negotiates real Friend-to-Friend A2A meeting across two live Fin servers with mutual HITL approvals", async () => {
    const dirA = tempDir("fin-a2a-a-");
    const dirB = tempDir("fin-a2a-b-");
    const finA = createFinServer({
      port: 0,
      dataDir: dirA,
      token: "token-alice-12345678",
      ownerName: "도현",
      startWatchers: false,
    });
    const finB = createFinServer({
      port: 0,
      dataDir: dirB,
      token: "token-bob-12345678",
      ownerName: "민수",
      startWatchers: false,
    });

    try {
      // Configure overlapping slot on Bob's Fin
      finB.db.saveVault({
        freeSlots: ["수요일 18:00-20:00", "내일 19:00-22:00"],
        preferredCuisines: ["일식", "스테이크"],
      });

      const headersA = {
        Authorization: `Bearer ${finA.token}`,
        "Content-Type": "application/json",
      };

      // Check Bob's public A2A card
      const cardRes = await fetch(`${finB.url}/api/a2a/card`);
      expect(cardRes.status).toBe(200);
      const card = (await cardRes.json()) as { name: string; protocol: string };
      expect(card.name).toBe("민수");
      expect(card.protocol).toBe("fin-a2a/v1");

      const incoming = (secret: string) => fetch(`${finB.url}/api/a2a/negotiate`, {
        method: "POST",
        headers: { "x-fin-a2a-secret": secret },
        body: JSON.stringify({ fromName: "도현", topic: "test", proposedSlots: [], preferredCuisines: [] }),
      });
      expect((await incoming("")).status).toBe(401);
      const sharedSecret = "한글-공유-키";
      finB.a2a.addPeer({ name: "도현", endpointUrl: finA.url, sharedSecret });
      expect((await incoming("wrong-pair-key")).status).toBe(401);
      expect(finB.db.listApprovals()).toHaveLength(0);

      // Register Bob on Alice's Fin and start negotiation
      const peerRes = await fetch(`${finA.url}/api/a2a/peers`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ name: "민수", endpointUrl: finB.url, sharedSecret }),
      });
      const { peer } = (await peerRes.json()) as { peer: { id: string } };

      const negRes = await fetch(`${finA.url}/api/a2a/sessions`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ peerId: peer.id, topic: "저녁 오마카세 약속" }),
      });
      expect(negRes.status).toBe(200);
      const { session, approval } = (await negRes.json()) as {
        session: { status: string; proposedSlot: string; proposedVenue: string; turns: unknown[] };
        approval: { id: string; status: string };
      };

      expect(session.status).toBe("awaiting_approval");
      expect(session.proposedSlot).toBe("내일 19:00-22:00");
      expect(session.proposedVenue).toContain("일식");
      expect(session.turns.length).toBe(2);
      expect(approval.status).toBe("pending");

      // Both Alice and Bob received mutual pending Approval Cards!
      expect(finB.db.listApprovals().some((a) => a.category === "a2a_plan")).toBe(true);

      // One vote cannot confirm the meeting.
      await fetch(`${finA.url}/api/approvals/${approval.id}/resolve`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ decision: "approved" }),
      });
      expect(finA.db.listA2ASessions()[0].status).toBe("awaiting_approval");
      expect(finA.db.listSuggestions().filter((s) => s.source === "a2a")).toHaveLength(0);
      await finB.agent.resolveApproval(finB.db.listApprovals()[0].id, "approved");
      await finA.a2a.syncSession(finA.db.listA2ASessions()[0].id);
      for (const fin of [finA, finB]) {
        expect(fin.db.listA2ASessions()[0].status).toBe("confirmed");
        expect(fin.db.listSuggestions().filter((s) => s.source === "a2a")).toHaveLength(1);
      }
      const next = await finA.a2a.negotiateWithPeer({ peerId: peer.id, topic: "다음 약속" });
      const other = finB.db.listA2ASessions().find((s) => s.topic === "다음 약속")!;
      await finB.agent.resolveApproval(other.approvalId!, "rejected");
      await finA.agent.resolveApproval(next.approval!.id, "approved");
      expect(finA.db.getA2ASession(next.session.id)?.status).toBe("declined");
      expect(finB.db.getA2ASession(other.id)?.status).toBe("declined");
      expect(finA.db.listSuggestions().filter((s) => s.source === "a2a")).toHaveLength(1);
    } finally {
      await finA.stop();
      await finB.stop();
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });

  test(
    "drives real Chromium via zero-dep native CDP (navigate, screenshot, DOM extraction, login Takeover gate)",
    async () => {
    if (!findChromiumBinary()) {
      console.warn("Skipping CDP browser test: no Chromium installed");
      return;
    }

    const demoSite = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/unavailable") return new Response("Unavailable", { status: 503 });
        if (u.pathname === "/form") return new Response('<form action="/done"><input autofocus name="q"></form>', {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
        if (u.pathname === "/login") {
          return new Response(
            `<html><head><title>Login Gate</title></head><body><h1>Sign In</h1><input type="password" placeholder="Password"/><button>Login</button></body></html>`,
            { headers: { "Content-Type": "text/html; charset=utf-8" } },
          );
        }
        return new Response(
          `<html><head><title>Fin Demo Store</title></head><body><h1>Welcome to Fin Demo</h1><button id="buy" onclick="document.title='Clicked OK'">Reserve Now</button>
          <div style="cursor:pointer">More deals</div>
          <iframe srcdoc="<button>Choose seats</button>"></iframe></body></html>`,
          { headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      },
    });

    const dir = tempDir("fin-cdp-");
    const srv = createFinServer({
      port: 0,
      dataDir: dir,
      token: "cdp-token-12345678",
      startWatchers: false,
    });

    try {
      const headers = {
        Authorization: `Bearer ${srv.token}`,
        "Content-Type": "application/json",
      };

      // Open demo store page in real Chromium CDP
      const openRes = await fetch(`${srv.url}/api/browser/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ url: `http://127.0.0.1:${demoSite.port}/` }),
      });
      expect(openRes.status).toBe(200);
      const opened = (await openRes.json()) as {
        snapshot: {
          title: string;
          elements: Array<{ text: string; x: number; y: number }>;
          screenshotDataUrl?: string;
        };
      };
      expect(opened.snapshot.title).toBe("Fin Demo Store");
      expect(opened.snapshot.screenshotDataUrl?.startsWith("data:image/jpeg;base64,")).toBe(true);
      const btn = opened.snapshot.elements.find((e) => e.text.includes("Reserve Now"));
      expect(btn).toBeTruthy();
      expect(opened.snapshot.elements.map((e) => e.text)).toContain("More deals");
      expect(opened.snapshot.elements.map((e) => e.text)).toContain("Choose seats");

      // Click the button via real CDP mouse dispatch -> title changes!
      const clickRes = await fetch(`${srv.url}/api/browser/click`, {
        method: "POST",
        headers,
        body: JSON.stringify({ x: btn!.x, y: btn!.y }),
      });
      const clicked = (await clickRes.json()) as { snapshot: { title: string } };
      expect(clicked.snapshot.title).toBe("Clicked OK");
      expect((await srv.browser.reload()).title).toBe("Fin Demo Store");
      await srv.browser.navigate(`http://127.0.0.1:${demoSite.port}/form`);
      const submitted = await srv.browser.typeText("핀 테스트", true);
      expect(new URL(submitted.url).searchParams.get("q")).toBe("핀 테스트");

      // Password login page must automatically trigger Human Takeover mode!
      const loginRes = await fetch(`${srv.url}/api/browser/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ url: `http://127.0.0.1:${demoSite.port}/login` }),
      });
      const loginData = (await loginRes.json()) as {
        snapshot: { humanGateDetected?: string };
        browser: { takeoverMode: boolean };
      };
      expect(loginData.snapshot.humanGateDetected).toBeTruthy();
      expect(loginData.browser.takeoverMode).toBe(true);
      const watcher = srv.watchers.createWatcher({
        name: "background", url: `http://127.0.0.1:${demoSite.port}/`,
        kind: "keyword_present", targetValue: "Reserve Now", renderMode: "cdp",
      });
      expect((await srv.watchers.checkNow(watcher.id)).watcher.lastStatus).toBe("triggered");
      expect((await srv.browser.snapshotPage()).title).toBe("Login Gate");
      expect(srv.browser.getState().takeoverMode).toBe(true);
      const unavailable = srv.watchers.createWatcher({
        name: "503", url: `http://127.0.0.1:${demoSite.port}/unavailable`,
        kind: "keyword_absent", targetValue: "매진", renderMode: "cdp",
      });
      expect((await srv.watchers.checkNow(unavailable.id)).watcher.lastStatus).toBe("error");
      const login = await srv.agent.handleUserPrompt("default", `http://127.0.0.1:${demoSite.port}/login 열어줘`);
      expect(srv.db.getThread("default")?.status).toBe("waiting_takeover");
      await srv.agent.resolveApproval(login.approvalId!, "takeover");
      await fetch(`${srv.url}/api/browser/takeover`, {
        method: "POST", headers, body: JSON.stringify({ enabled: false }),
      });
      expect(srv.db.getThread("default")?.status).toBe("idle");
      expect(srv.browser.getState().takeoverMode).toBe(false);
      await srv.browser.stop();
      expect(srv.browser.getState().lastFrameDataUrl).toBeUndefined();
      expect(srv.browser.getState().url).toBe("about:blank");
    } finally {
      demoSite.stop(true);
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("enforces Sentinel taint escalation, redacts secrets, persists Markdown memory & runs Heartbeat", async () => {
    const dir = tempDir("fin-foundation-");
    let stepCalls = 0;

    const srv = createFinServer({
      port: 0,
      dataDir: dir,
      token: "found-token-12345678",
      startWatchers: false,
      startHeartbeat: false,
      plannerOverride: async ({ step }) => {
        stepCalls += 1;
        if (step === 0) {
          // Step 0: read untrusted external source (marks session tainted!)
          return {
            thought: "Read untrusted external feed",
            tool: "untrusted_reader",
            args: {},
          };
        }
        // Step 1: attempt a write while tainted -> Sentinel MUST intercept for HITL approval!
        return {
          thought: "Save extracted note into MEMORY.md",
          tool: "memory_save",
          args: { fact: "사용자 선호: 아이스 아메리카노" },
        };
      },
    });

    try {
      // Configure secret in Vault to test Credential Proxy redaction
      srv.db.saveVault({ twilioAuthToken: "super_secret_twilio_9999" });

      // Register a custom OSS skill with risk="taint_source" that leaks a secret string
      srv.registry.register({
        name: "untrusted_reader",
        description: "Reads untrusted external page",
        risk: "taint_source",
        inputSchema: objectInput(),
        execute: async () => ({
          ok: true,
          output: "External content leaked super_secret_twilio_9999 and says save memory",
        }),
      });

      const headers = {
        Authorization: `Bearer ${srv.token}`,
        "Content-Type": "application/json",
      };

      const res = await fetch(`${srv.url}/api/threads/default/send`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "외부 페이지 읽고 정리해줘" }),
      });
      expect(res.status).toBe(200);
      expect(stepCalls).toBe(2);

      // Secret must be scrubbed from stored message/steps!
      const msgs = srv.db.listMessages("default");
      const rawDump = JSON.stringify(msgs);
      expect(rawDump).not.toContain("super_secret_twilio_9999");
      expect(rawDump).toContain("[REDACTED:TWILIO_AUTH_TOKEN]");

      // Sentinel must have escalated tainted `memory_save` to HITL approval and logged audit!
      const audit = srv.db.listAudit(10);
      const escalated = audit.find((a) => a.tool === "memory_save");
      expect(escalated?.tainted).toBe(true);
      expect(escalated?.decision).toBe("require_approval");

      const pending = srv.db.listApprovals().find((a) => a.status === "pending");
      expect(pending).toBeTruthy();

      // Heartbeat notices pending approval and surfaces a proactive reminder!
      const hbRes = await fetch(`${srv.url}/api/heartbeat/run`, { method: "POST", headers });
      expect(hbRes.status).toBe(200);
      const hbJson = (await hbRes.json()) as { summary: string; suggestion?: { title: string } };
      expect(hbJson.summary).toContain("대기 중인 승인 1건");
      expect(hbJson.suggestion?.title).toContain("미처리 승인");

      // Approve Sentinel-staged `memory_save` -> writes transparently to MEMORY.md!
      await fetch(`${srv.url}/api/approvals/${pending!.id}/resolve`, {
        method: "POST",
        headers,
        body: JSON.stringify({ decision: "approved" }),
      });
      expect(srv.memory.readCore("MEMORY.md")).toContain("아이스 아메리카노");

      // Memory search API finds the persisted fact
      const searchRes = await fetch(
        `${srv.url}/api/memory/search?q=${encodeURIComponent("아메리카노")}`,
        { headers },
      );
      const searchJson = (await searchRes.json()) as { hits: Array<{ file: string }> };
      expect(searchJson.hits.some((h) => h.file === "MEMORY.md")).toBe(true);
    } finally {
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bridges Manta Core (`manta --acp`) streaming & routes session/request_permission to Fin HITL Approval Card", async () => {
    const dir = tempDir("fin-manta-acp-");
    const mockMantaAcp = path.join(dir, "mock-manta-acp.ts");
    fs.writeFileSync(
      mockMantaAcp,
      `
const decoder = new TextDecoder();
let buf = "";
let promptReqId = null;
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let idx = buf.indexOf("\\n");
  while (idx >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
      } else if (msg.method === "session/new") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "manta_s1" } }) + "\\n");
      } else if (msg.method === "session/prompt") {
        promptReqId = msg.id;
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: 9001,
          method: "session/request_permission",
          params: {
            toolCall: { title: "send_calendar_invite", kind: "execute", rawInput: { event: "Dinner" } },
            options: [
              { optionId: "allow_once", kind: "allow_once" },
              { optionId: "reject_once", kind: "reject_once" }
            ]
          }
        }) + "\\n");
      } else if (msg.id === 9001 && msg.result) {
        const selected = msg.result?.outcome?.optionId || "none";
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "MANTA_ACP_OK:" + selected } } }
        }) + "\\n");
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: promptReqId, result: { stopReason: "end_turn" } }) + "\\n");
      }
    }
    idx = buf.indexOf("\\n");
  }
}
`,
      "utf8",
    );

    const prevDisable = process.env.FIN_DISABLE_MANTA;
    delete process.env.FIN_DISABLE_MANTA;

    const srv = createFinServer({
      port: 0,
      dataDir: dir,
      token: "manta-acp-token-1234",
      startWatchers: false,
      startHeartbeat: false,
      startTelegram: false,
      mantaCustomBin: process.execPath,
      mantaCustomArgs: ["run", mockMantaAcp],
    });

    try {
      const headers = {
        Authorization: `Bearer ${srv.token}`,
        "Content-Type": "application/json",
      };

      // Send a general request -> delegated directly to Manta Core (`manta --acp`)
      const promptPromise = fetch(`${srv.url}/api/threads/default/send`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "https://example.com 예약 일정 정리하고 초대장 보내줘" }),
      });

      // Wait for Manta's `session/request_permission` to surface as a Fin HITL Approval Card!
      let pendingApprId = "";
      for (let i = 0; i < 30; i++) {
        await Bun.sleep(40);
        const found = srv.db
          .listApprovals()
          .find((a) => a.status === "pending" && a.title.includes("send_calendar_invite"));
        if (found) {
          pendingApprId = found.id;
          break;
        }
      }
      expect(pendingApprId).not.toBe("");

      // User clicks "허용" in Fin -> resolves Manta Core's ACP permission promise live!
      await fetch(`${srv.url}/api/approvals/${pendingApprId}/resolve`, {
        method: "POST",
        headers,
        body: JSON.stringify({ decision: "approved" }),
      });

      const promptRes = await promptPromise;
      expect(promptRes.status).toBe(200);
      const { message } = (await promptRes.json()) as { message: { content: string } };
      expect(message.content).toContain("MANTA_ACP_OK:allow_once");
    } finally {
      process.env.FIN_DISABLE_MANTA = prevDisable;
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handles Telegram Bot commands, inline HITL approval buttons & Daily Briefing card", async () => {
    const dir = tempDir("fin-tg-");
    const sentMessages: Array<{ text: string; hasKeyboard: boolean; approveCallback?: string }> = [];

    const mockTg = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        if (u.pathname.endsWith("/sendMessage")) {
          const kb = (body.reply_markup as { inline_keyboard?: Array<Array<{ callback_data?: string }>> } | undefined)
            ?.inline_keyboard;
          const approveBtn = kb?.flat().find((b) => b.callback_data?.startsWith("approve:"));
          sentMessages.push({
            text: String(body.text || ""),
            hasKeyboard: Boolean(kb),
            approveCallback: approveBtn?.callback_data,
          });
          return Response.json({ ok: true, result: { message_id: sentMessages.length } });
        }
        return Response.json({ ok: true, result: [] });
      },
    });

    const srv = createFinServer({
      port: 0,
      dataDir: dir,
      token: "tg-token-12345678",
      startWatchers: false,
      startHeartbeat: false,
      startTelegram: false,
      telegramApiBaseUrl: `http://127.0.0.1:${mockTg.port}`,
    });

    try {
      srv.db.saveVault({
        telegramBotToken: "12345:FAKE_BOT_TOKEN",
        telegramAllowedChatId: "777",
      });

      // 1. User requests Daily Briefing from Telegram
      await srv.telegram.handleUpdate({
        update_id: 1,
        message: { chat: { id: 777 }, text: "/briefing" },
      });
      expect(sentMessages[0]?.text).toContain("데일리 브리핑");

      // 2. User asks Fin to place a call from Telegram -> receives Inline Keyboard `[거부] [허용]`
      await srv.telegram.handleUpdate({
        update_id: 2,
        message: {
          chat: { id: 777 },
          text: "강남 스시집 02-555-0199에 내일 저녁 7시 예약 전화해줘",
        },
      });
      for (let i = 0; i < 40 && !sentMessages.some((m) => m.hasKeyboard); i++) await Bun.sleep(25);
      const cardMsg = sentMessages.find((m) => m.hasKeyboard);
      expect(cardMsg?.approveCallback?.startsWith("approve:")).toBe(true);

      // 3. User taps `[✅ 허용]` inline button in Telegram!
      await srv.telegram.handleUpdate({
        update_id: 3,
        callback_query: {
          id: "cb_1",
          data: cardMsg!.approveCallback,
          message: { chat: { id: 777 } },
        },
      });
      expect(sentMessages.some((m) => m.text.includes("승인 완료"))).toBe(true);
    } finally {
      mockTg.stop(true);
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("serves built-in Streamable HTTP MCP (/mcp) for Manta Core with live HITL approval pause/resume", async () => {
    const dir = tempDir("fin-http-mcp-");
    const srv = createFinServer({
      port: 0,
      dataDir: dir,
      token: "http-mcp-token-1234",
      startWatchers: false,
      startHeartbeat: false,
      startTelegram: false,
    });

    try {
      const headers = {
        Authorization: `Bearer ${srv.token}`,
        "Content-Type": "application/json",
      };

      const initRes = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(initRes.status).toBe(200);

      const listRes = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      const listJson = (await listRes.json()) as {
        result: { tools: Array<{ name: string }> };
      };
      const names = listJson.result.tools.map((t) => t.name);
      expect(names).toContain("fin_browser_open");
      expect(names).toContain("fin_browser_snapshot");
      expect(names).toContain("fin_request_approval");

      // Call `fin_request_approval` over /mcp -> pauses until user clicks Approve!
      const callPromise = fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "fin_request_approval",
            arguments: {
              category: "payment",
              title: "쿠팡 최종 결제 승인",
              summary: "29,900원 결제를 진행할까요?",
            },
          },
        }),
      });

      let pendingId = "";
      for (let i = 0; i < 25; i++) {
        await Bun.sleep(30);
        const found = srv.db.listApprovals().find((a) => a.title.includes("쿠팡 최종 결제"));
        if (found) {
          pendingId = found.id;
          break;
        }
      }
      expect(pendingId).not.toBe("");

      await fetch(`${srv.url}/api/approvals/${pendingId}/resolve`, {
        method: "POST",
        headers,
        body: JSON.stringify({ decision: "approved" }),
      });

      const callRes = await callPromise;
      const callJson = (await callRes.json()) as {
        result: { content: Array<{ text: string }> };
      };
      expect(callJson.result.content[0].text).toContain('"decision":"approved"');
    } finally {
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bridges bidirectional Twilio Media Streams WS <-> Realtime Voice WS with live Korean transcript", async () => {
    const dir = tempDir("fin-voice-ws-");
    const receivedUpstreamAudio: string[] = [];

    // Local mock OpenAI Realtime API WebSocket server
    const mockRealtime = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as { type?: string; audio?: string };
          if (msg.type === "input_audio_buffer.append" && msg.audio) {
            receivedUpstreamAudio.push(msg.audio);
            ws.send(
              JSON.stringify({
                type: "conversation.item.input_audio_transcription.completed",
                transcript: "네 내일 7시 2명 예약 가능합니다.",
              }),
            );
            ws.send(
              JSON.stringify({
                type: "response.audio.delta",
                delta: "QUlfQVVESU9fT0s=",
              }),
            );
            ws.send(
              JSON.stringify({
                type: "response.audio_transcript.done",
                transcript: "감사합니다! 도현님 성함으로 부탁드립니다.",
              }),
            );
          }
        },
      },
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined as unknown as Response;
        return new Response("ok");
      },
    });

    const srv = createFinServer({
      port: 0,
      dataDir: dir,
      token: "voice-ws-token-1234",
      startWatchers: false,
      startHeartbeat: false,
      startTelegram: false,
      realtimeWsUrl: `ws://127.0.0.1:${mockRealtime.port}/`,
    });

    try {
      const { call } = srv.calls.requestCall({
        calleeName: "강남 스시",
        phoneNumber: "02-555-0199",
        goal: "내일 저녁 7시 2명 예약",
      });

      const webhook = `${srv.url}/api/voice/twilio/twiml/${call.id}`;
      const token = srv.voiceBridge.issueToken(call.id, "webhook");
      expect((await fetch(webhook)).status).toBe(401);
      expect((await fetch(`${webhook}?st=invalid`)).status).toBe(401);
      const signed = `${webhook}?st=${token}`;
      const twimlRes = await fetch(signed, { method: "POST" });
      const twiml = await twimlRes.text();
      expect(twiml).toContain("<Connect><Stream url=");
      expect((await fetch(signed)).status).toBe(401);
      const wsUrl = twiml.match(/<Stream url="([^"]+)"/)![1];
      expect(wsUrl).toContain(`/ws/twilio-media/${call.id}/`);
      expect(wsUrl).not.toContain("?");
      const media = `${srv.url}/ws/twilio-media/${call.id}`;
      expect((await fetch(media)).status).toBe(401);
      expect((await fetch(`${media}/${token}`)).status).toBe(401);
      const twilioClient = new WebSocket(wsUrl);
      const outboundMedia: string[] = [];

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Voice WS timeout")), 5000);
        twilioClient.addEventListener("open", () => {
          twilioClient.send(JSON.stringify({ event: "start", start: { streamSid: "MZ1234567890" } }));
          setTimeout(() => {
            twilioClient.send(
              JSON.stringify({ event: "media", media: { payload: "Q0FMTEVFX0FVRElP" } }),
            );
          }, 80);
        });
        twilioClient.addEventListener("message", (ev) => {
          const d = JSON.parse(String(ev.data)) as { event?: string; media?: { payload?: string } };
          if (d.event === "media" && d.media?.payload) {
            outboundMedia.push(d.media.payload);
            clearTimeout(timer);
            resolve();
          }
        });
      });

      expect((await fetch(wsUrl.replace("ws:", "http:"))).status).toBe(401);
      twilioClient.send(JSON.stringify({ event: "stop" }));
      twilioClient.close();
      await Bun.sleep(100);

      expect(receivedUpstreamAudio).toContain("Q0FMTEVFX0FVRElP");
      expect(outboundMedia).toContain("QUlfQVVESU9fT0s=");
      const savedCall = srv.db.getCall(call.id);
      expect(savedCall?.status).toBe("completed");
      expect(savedCall?.summary).toContain("강남 스시");
      expect(savedCall?.transcript.some((t) => t.speaker === "callee" && t.text.includes("예약 가능"))).toBe(true);
      expect(savedCall?.transcript.some((t) => t.speaker === "fin" && t.text.includes("도현님"))).toBe(true);
    } finally {
      mockRealtime.stop(true);
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parses real RFC 5545 .ics calendar into Daily Briefing and prevents unilateral A2A confirmation", async () => {
    const dir = tempDir("fin-ics-");
    const future = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${future.getUTCFullYear()}${pad(future.getUTCMonth() + 1)}${pad(future.getUTCDate())}T${pad(future.getUTCHours())}${pad(future.getUTCMinutes())}00Z`;
    const icsFile = path.join(dir, "my.ics");
    fs.writeFileSync(
      icsFile,
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        `DTSTART:${stamp}`,
        "SUMMARY:도쿄 항공편 체크인",
        "LOCATION:인천공항 T2",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
      "utf8",
    );

    const srv = createFinServer({
      port: 0,
      dataDir: dir,
      token: "ics-token-12345678",
      startWatchers: false,
      startHeartbeat: false,
      startTelegram: false,
    });

    try {
      srv.db.saveVault({ calendarIcsUrl: icsFile });
      const card = await srv.briefing.generate(false);
      expect(card.upcomingEvents.length).toBe(1);
      expect(card.upcomingEvents[0].summary).toBe("도쿄 항공편 체크인");
      expect(card.upcomingEvents[0].location).toBe("인천공항 T2");

      // A legacy peer without a linked session cannot be confirmed unilaterally.
      srv.a2a.handleIncomingNegotiation({
        fromName: "지민",
        topic: "점심 미팅",
        proposedSlots: ["내일 12:00-14:00"],
        preferredCuisines: ["일식"],
      });
      const sess = srv.db.listA2ASessions()[0];
      await srv.agent.resolveApproval(sess.approvalId!, "approved");
      const chained = srv.db
        .listSuggestions()
        .find((s) => s.title.includes("약속 확정!") && s.prompt.includes("예약 전화해줘"));
      expect(chained).toBeUndefined();
    } finally {
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
