// K3: 6 browser regressions, 3 isolated pairs of Fin servers, no external peers or devices.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFinServer, type RunningFinServer } from "../src/server/index";
import { testTabs } from "./test-tabs";

process.env.FIN_DISABLE_MANTA = "1";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "fin-k3-"));
const ui = await testTabs(root);
const services: RunningFinServer[] = [];
const mocks: Bun.Server<undefined>[] = [];
const checks: (() => void)[] = [];
const results: { trial: number; scenario: string; ms: number }[] = [];
const [left, right] = ui.tabs;
const json = JSON.stringify;
const actions = (tab = left) => {
  const read = (expr: string) => ui.evaluate(tab, expr);
  const until = async (expr: string, timeout = 5000) => {
    const start = performance.now();
    do {
      if (await read(expr)) return;
      await Bun.sleep(50);
    } while (performance.now() - start <= timeout);
    throw new Error("Timed out: " + expr);
  };
  const click = async (name: string) => {
    await until("(() => { const b=window.btn?.(" + json(name) + "); if (!b) return false; b.click(); return true })()");
  };
  const fill = async (selector: string, value: string) => {
    await until("!!document.querySelector(" + json(selector) + ")?.getClientRects().length");
    await read("window.fill(" + json(selector) + "," + json(value) + ")");
  };
  const load = async (fin: RunningFinServer) => {
    await tab.send("Page.navigate", { url: fin.url + "/?token=" + fin.token }, 30000);
    await until("location.origin===" + json(fin.url) + " && !!window.btn?.('볼트')", 25000);
  };
  return { read, until, click, fill, load };
};
const a = actions();
const b = actions(right);
try {
  for (const tab of ui.tabs) {
    await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: `
      window.btn = name => [...document.querySelectorAll("button")].find(b =>
        b.getClientRects().length && !b.disabled && (b.textContent.trim()===name || b.ariaLabel===name || b.querySelector(":scope > span")?.textContent===name));
      window.fill = (selector, value) => {
        const input = document.querySelector(selector);
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      };
      const real = window.fetch;
      window.refreshes = 0;
      window.fetch = async (path, init) => {
        if (window.dropSend && path.endsWith("/send")) return Response.json({error:"QA 503"}, {status:503});
        const res = await real(path, init);
        if (path.startsWith("/api/bootstrap")) {
          window.refreshes++;
          if (window.holdPending && (await res.clone().json()).a2aSessions.some(s => s.status==="awaiting_approval")) {
            window.holdPending = false;
            await new Promise(resolve => { window.releasePending = resolve; });
          }
        }
        return res;
      };
    ` });
  }
  for (let trial = 1; trial <= 3; trial++) {
    const commands: object[] = [];
    let loads = 0;
    const mock = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
      const route = new URL(req.url).pathname;
      if (route === "/outage") { loads++; return new Response("QA outage", { status: 503 }); }
      if (route === "/login") return new Response('<title>Login</title><input type="password"><button>로그인</button>',
        { headers: { "content-type": "text/html;charset=UTF-8" } });
      if (route === "/api/devices") return Response.json([{ capabilities:{node_id:"test", name:"QA", os:"local"}, online:true }]);
      if (route === "/api/devices/test/screen") return Response.json({});
      if (route === "/api/devices/test/command") {
        commands.push(await req.json() as object);
        return Response.json({ ok: false, output: "QA refused" });
      }
      return new Response(null, { status: 404 });
    } });
    mocks.push(mock);
    const start = (ownerName: string) => {
      const fin = createFinServer({
        host: "127.0.0.1", port: 0, dbPath: ":memory:", dataDir: path.join(root, ownerName + trial),
        token: crypto.randomUUID(), ownerName, startHeartbeat: false, startTelegram: false, startWatchers: false,
      });
      services.push(fin);
      return fin;
    };
    const main = start("A");
    const peer = start("B");
    const sharedSecret = crypto.randomUUID();
    main.a2a.addPeer({ name: "B", endpointUrl: peer.url, sharedSecret });
    peer.a2a.addPeer({ name: "A", endpointUrl: main.url, sharedSecret });
    const watcher = main.watchers.createWatcher({
      name: "QA", url: mock.url.origin + "/outage", kind: "keyword_absent", targetValue: "매진",
    });
    const hub = await fetch(main.url + "/api/vault", { method: "PUT", headers: { Authorization: "Bearer " + main.token },
      body: json({ mantaHubUrl: mock.url.origin }) });
    assert(hub.ok);
    await Promise.all([a.load(main), b.load(main)]);
    const check = async (scenario: string, attempt: () => Promise<void>, verify: () => void) => {
      const start = performance.now();
      await attempt();
      verify();
      const ms = Math.ceil(performance.now() - start);
      assert(ms <= 5000, scenario + " exceeded 5s: " + ms);
      checks.push(verify);
      results.push({ trial, scenario, ms });
      console.error(trial, scenario, ms);
    };
    const text = "  한글 QA " + trial + " 🎉  ";
    const compose = ".pill-input-bar input";
    await a.read("window.dropSend=true");
    await a.fill(compose, text);
    await check("send503", async () => {
      await a.click("전송");
      await a.until("document.body.innerText.includes('QA 503') && document.body.innerText.includes('다시 시도')");
      assert.equal(await a.read("document.querySelector('.pill-input-bar input').value"), text);
    }, () => assert(!main.db.listMessages("default").some(m => m.content.includes("한글 QA"))));
    await a.read("window.dropSend=false");
    await a.click("볼트");
    await a.click("투명 메모리 (.md)");
    const draft = text + "\n\n메모";
    await a.fill('textarea[aria-label="MEMORY.md 편집"]', draft);
    await b.click("대화 목록");
    const old = await a.read("window.refreshes");
    await check("otherTab", async () => {
      await b.click("새 대화 시작");
      await a.until("window.refreshes > " + old);
      await a.click("대화 목록");
      await a.until("document.querySelector('.fin-thread-item')?.textContent.includes('새 대화')");
      assert.equal(await a.read("document.querySelector('textarea[aria-label]').value"), draft);
      await a.read("document.querySelector('.fin-drawer-backdrop').click()");
    }, () => assert.equal(main.db.listThreads().length, 2));
    await a.click("감시");
    await check("watch503", async () => {
      for (let k = 1; k <= 2; k++) {
        await a.click("지금 확인");
        await a.until("!!window.btn('지금 확인') && document.body.innerText.includes('HTTP 503')");
        assert.equal(loads, k);
        assert.equal(main.db.getWatcher(watcher.id)?.lastStatus, "error");
      }
    }, () => {
      assert.equal(loads, 2);
      assert(!main.db.listSuggestions().some(s => s.source === "watcher"));
    });
    await b.load(peer);
    await Promise.all([a.click("친구"), b.click("친구")]);
    await a.click("약속 자동 조율");
    await a.read("window.holdPending = true");
    await a.click("약속 확정 승인");
    await a.until("window.releasePending && document.body.innerText.includes('상대방 승인 대기')");
    await check("decline", async () => {
      await b.click("거절");
      await a.until("document.body.innerText.includes('거절됨')");
      await a.read("window.releasePending()");
      await Bun.sleep(150);
      await Promise.all([a, b].map(p => p.until("document.body.innerText.includes('거절됨')")));
    }, () => {
      for (const f of [main, peer]) {
        assert.equal(f.db.listA2ASessions()[0]?.status, "declined");
        assert(!f.db.listSuggestions().some(s => s.source === "a2a"));
      }
    });
    await main.browser.ensureStarted();
    await main.agent.handleUserPrompt("default", mock.url.origin + "/login 열어줘");
    assert.equal(main.db.getThread("default")?.status, "waiting_takeover");
    await a.click("채팅");
    await a.click("내가 직접 조작하기 (Takeover)");
    await a.until("!!window.btn('직접 조작 완료')", 10000);
    await check("takeover", async () => {
      await a.click("직접 조작 완료");
      await a.until("!!window.btn('직접 조작(Takeover)')");
    }, () => {
      assert.equal(main.db.getThread("default")?.status, "idle");
      assert(!main.db.listApprovals().some(v => v.status === "pending"));
      assert(!main.browser.getState().takeoverMode);
    });
    await a.click("QA (local)");
    const input = 'input[placeholder^="화면 클릭"]:enabled';
    await a.fill(input, text);
    await check("deviceRefusal", async () => {
      await a.click("입력+Enter");
      await a.until("document.body.innerText.includes('QA refused')");
      assert.equal(await a.read("document.querySelector(" + json(input) + ").value"), text);
    }, () => assert.deepEqual(commands, [{ action: "type_text", text }]));
  }
  await Bun.sleep(30_000);
  for (const verify of checks) verify();
  assert.equal(results.length, 18);
  console.log(json({ metric: "K3", passed: results.length, observeMs: 30000, results }));
} finally {
  await ui.close();
  for (const service of services) await service.stop();
  for (const mock of mocks) mock.stop(true);
  fs.rmSync(root, { recursive: true, force: true });
}
