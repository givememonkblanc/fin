// K5 and E5 use real Chromium network transitions and two independent views of one account.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFinServer, type RunningFinServer } from "../src/server/index";
import { testTabs } from "./test-tabs";

process.env.FIN_DISABLE_MANTA = "1";
const challenge = Bun.argv.includes("--challenge");
const probe = Bun.argv.includes("--probe");
assert(!(probe && challenge));
const metric = probe ? "probe" : challenge ? "E5" : "K5";
const lanes = challenge ? 8 : 1;
const count = challenge ? 1000 : probe ? 4 : 80;
const cases = [
  ["reject", "전화", "승인 대기", "발신 거절"],
  ["end", "전화", "통화 중", "통화 종료"],
  ["peer", "친구", "내 승인 대기", "거절됨"],
  ["watch", "감시", "pending", "error"],
] as const;
const seconds = challenge ? [1, 5, 30, 120, 300] : [probe ? 1 : 0];
const root = fs.mkdtempSync(path.join(os.tmpdir(), "fin-recovery-"));
const bundle = path.join(root, "web");
fs.cpSync(path.resolve(import.meta.dir, "../dist/web"), bundle, { recursive: true });
const bundleHash = Bun.SHA256.hash(fs.readFileSync(path.join(bundle, "assets/fin.js")), "hex");
const rows: { id: string; kind: string; seconds: number; offlineMs: number; ms: number[]; saved: boolean; pass: boolean }[] = [];

function stage(fin: RunningFinServer, kind: string, id: string) {
  const { db } = fin;
  if (kind === "peer") {
    const session = { id, peerId: id, peerName: id, topic: id, turns: [], createdAt: Date.now() };
    db.upsertA2ASession({ ...session, status: "awaiting_approval" });
    return {
      change: () => db.upsertA2ASession({ ...session, status: "declined" }),
      saved: () => db.getA2ASession(id)?.status === "declined",
    };
  }
  if (kind === "watch") {
    const w = fin.watchers.createWatcher({ name: id, url: fin.url, kind: "text_change", targetValue: "" });
    return {
      change: () => db.upsertWatcher({ ...w, lastStatus: "error" }),
      saved: () => db.getWatcher(w.id)?.lastStatus === "error",
    };
  }
  const { call, approval } = fin.calls.requestCall({ calleeName: id, phoneNumber: "02-555-0199", goal: "QA" });
  if (kind === "reject") return {
    change: () => fin.agent.resolveApproval(approval.id, "rejected"),
    saved: () => db.getApproval(approval.id)?.status === "rejected" && db.getCall(call.id)?.status === "rejected",
  };
  db.upsertApproval({ ...approval, status: "approved" });
  db.upsertCall({ ...call, status: "in_progress" });
  return {
    change: () => db.upsertCall({ ...call, status: "completed", endedAt: Date.now() }),
    saved: () => db.getCall(call.id)?.status === "completed",
  };
}

async function lane(index: number) {
  const dir = path.join(root, String(index));
  fs.mkdirSync(dir);
  await Bun.sleep(index * 450);
  const ui = await testTabs(dir);
  type Tab = typeof ui.tabs[number];
  const both = <T>(fn: (t: Tab) => Promise<T>) => Promise.all(ui.tabs.map(fn));
  const check = (t: Tab, expr: string) => ui.evaluate<boolean>(t, expr);
  const wait = async (t: Tab, expr: string) => {
    const start = performance.now();
    while (!await check(t, expr)) {
      assert(performance.now() - start < 15000, "Setup failed: " + expr);
      await Bun.sleep(50);
    }
  };
  const offline = (blocked: boolean) => both(t => t.send("Network.emulateNetworkConditions", {
    offline: blocked, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
  }));
  try {
    await both(async t => {
      await t.send("Network.enable");
      await t.send("Network.setBypassServiceWorker", { bypass: true });
      await t.send("Page.addScriptToEvaluateOnNewDocument", { source: `
        const Socket = WebSocket;
        window.WebSocket = class extends Socket {
          constructor(...args) { super(...args); window.socket = this; }
        };
        window.shows = (id, label) => [...document.querySelectorAll('.fin-card')].some(card =>
          card.textContent.includes(id) && [...card.querySelectorAll('.fin-pill')].some(p =>
            p.getClientRects().length && p.textContent === label));
        const real = fetch;
        window.fetch = (url, init) => {
          if (window.failOnce && String(url).startsWith('/api/bootstrap')) {
            window.failOnce = false;
            return Promise.resolve(new Response('{}', {status: 503}));
          }
          return real(url, init);
        };
      ` });
    });
    for (let i = 0; i < count / lanes; i++) {
      const [kind, tabName, from, to] = cases[(i + index) % cases.length];
      const duration = seconds[(i + 2 * Math.floor(index / 4)) % seconds.length];
      const id = kind + "-" + index + "-" + i;
      const dataDir = path.join(dir, "data");
      const fin = createFinServer({ host: "127.0.0.1", port: 0, dataDir, webDistDir: bundle, token: crypto.randomUUID(),
        startHeartbeat: false, startWatchers: false, startTelegram: false });
      try {
        const item = stage(fin, kind, id);
        const shows = (label: string) => "window.shows(" + JSON.stringify(id) + "," + JSON.stringify(label) + ")";
        await both(async t => {
          await t.send("Page.navigate", { url: fin.url + "/?token=" + fin.token + "&trial=" + id });
          await wait(t, "location.search === '?trial=" + id + "' && window.socket?.readyState===1");
          await wait(t, "(() => {const b = [...document.querySelectorAll('.fin-nav-btn')].find(b=>b.textContent.includes('" +
            tabName + "')); if(!b) return false; b.click(); return true})()");
          await wait(t, shows(from));
          await check(t, "window.originalPage=true");
        });
        await offline(true);
        await both(t => wait(t, "!navigator.onLine && window.socket?.readyState===3"));
        const cut = performance.now();
        await item.change();
        assert(item.saved(), "Change not persisted");
        const deadline = cut + duration * 1000;
        if (duration >= 5) {
          // Keep the idle software renderer quiet. Resume animation before the timed recovery.
          await both(t => check(t, `(() => {
            const style = document.createElement('style');
            style.id = 'qa-rest';
            style.textContent = '.fin-mascot-body,.fin-eye {animation:none!important}';
            document.head.append(style);
          })()`));
          await Bun.sleep(Math.max(0, deadline - performance.now() - 300));
          await both(t => check(t, "document.getElementById('qa-rest').remove()"));
        }
        while (performance.now() < deadline) await Bun.sleep(Math.ceil(deadline - performance.now()));
        await both(async t => {
          assert(await check(t, "!navigator.onLine && window.socket.readyState!==1 && " + shows(from)), "Old value missing");
          if (probe) await check(t, "window.failOnce=true");
        });
        const start = performance.now();
        await offline(false);
        const ms = await both(async t => {
          while (performance.now() - start <= 5000) {
            if (await check(t, "window.originalPage && !window.failOnce && " + shows(to))) break;
            await Bun.sleep(50);
          }
          return Math.ceil(performance.now() - start);
        });
        const saved = item.saved();
        const row = { id, kind, seconds: duration, offlineMs: Math.floor(start - cut), ms, saved,
          pass: saved && Math.max(...ms) <= 5000 };
        rows.push(row);
        console.error(JSON.stringify(row));
      } finally {
        await fin.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    }
  } finally { await ui.close(); }
}

try {
  const results = await Promise.allSettled(Array.from({ length: lanes }, (_, i) => lane(i)));
  for (const result of results) if (result.status === "rejected") throw result.reason;
  assert.equal(rows.length, count);
  for (const [kind] of cases) for (const duration of seconds) {
    const subset = rows.filter(r => r.kind === kind && r.seconds === duration);
    assert.equal(subset.length, count / cases.length / seconds.length);
    assert(subset.every(r => r.offlineMs >= duration * 1000));
  }
  const times = rows.map(r => Math.max(...r.ms)).sort((a, b) => a - b);
  const p95 = times[Math.ceil(count * .95) - 1], p99 = times[Math.ceil(count * .99) - 1], max = times[count - 1];
  const passed = rows.filter(r => r.pass).length;
  const pass = passed === count && (!challenge || (p95 <= 1000 && p99 <= 2000));
  console.log(JSON.stringify({ metric, bundleHash, lanes, count, passed, p95, p99, max, pass, rows }));
  if (!pass) process.exitCode = 1;
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
