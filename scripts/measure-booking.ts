// K7. Each trial has two empty Fin databases and a separate synthetic store record.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFinServer, type RunningFinServer } from "../src/server/index";
import { testTabs } from "./test-tabs";

process.env.FIN_DISABLE_MANTA = "1";
const smoke = Bun.argv.includes("--smoke");
const cases = ["confirmed", "soldOut", "declined", "missing", "cancel", "noAnswer", "unverified"] as const;
type Scenario = typeof cases[number];
type Store = {
  name: string; phone: string; scenario: Scenario; available: boolean; requests: number; checks: number;
  reference?: string; wrong: boolean; sid: string;
};
const stores = new Map<string, Store>();
const today = new Date(Date.now() + 9 * 3600_000);
today.setUTCDate(today.getUTCDate() + 11 - (today.getUTCDay() + 6) % 7);
const slot = today.toISOString().slice(0, 10) + " 19:00 KST";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "fin-k7-"));
const ui = await testTabs(root);
const [a, b] = ui.tabs;
const local = globalThis.fetch;
const servers = new Set<RunningFinServer>();
const results: { width: number; scenario: Scenario; trial: number; ms: number; finalMs: number; key: string }[] = [];
const store = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
  const s = stores.get(new URL(req.url).pathname.slice(1));
  if (!s) return new Response(null, { status: 404 });
  s.checks++;
  return new Response(s.name + (s.available ? " 잔여 2석" : " 매진"));
} });
let unexpected = 0;
globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.startsWith("http://127.0.0.1:")) return local(input, init);
  const key = url.match(/^https:\/\/api.twilio.com\/2010-04-01\/Accounts\/(QA\d+)\/Calls.json$/)?.[1];
  const s = key && stores.get(key);
  if (!s || init?.method !== "POST") { unexpected++; throw new Error("No external traffic"); }
  const form = new URLSearchParams(String(init.body));
  const spoken = form.get("Twiml") || "";
  s.requests++;
  if (form.get("To") !== s.phone || !spoken.includes(slot) || !spoken.includes("2명") || !s.available) s.wrong = true;
  if (s.scenario === "confirmed" && !s.wrong) s.reference = "R-" + crypto.randomUUID().slice(0, 12);
  return Response.json({ sid: s.sid, status: s.scenario === "noAnswer" ? "no-answer" : "completed" }, { status: 201 });
}, { preconnect: local.preconnect });

const until = async (tab: typeof a, expr: string, timeout = 5000) => {
  const end = performance.now() + timeout;
  do {
    if (await ui.evaluate(tab, expr)) return;
    await Bun.sleep(50);
  } while (performance.now() < end);
  const diagnostic = await ui.evaluate<string>(tab, "document.body.innerText.slice(-350)");
  throw new Error("UI timeout: " + expr + " " + diagnostic);
};
const click = (tab: typeof a, name: string) => until(tab, "window.press?.(" + JSON.stringify(name) + ")");
const see = (tab: typeof a, text: string) => until(tab, "document.body.innerText.includes(" + JSON.stringify(text) + ")");
async function trial(width: number, scenario: Scenario, index: number) {
  const key = "QA" + (1000 + stores.size);
  const s: Store = { scenario, name: "테스트 식당 " + key, phone: "8200" + key.slice(2), available: false,
    requests: 0, checks: 0, wrong: false, sid: "CA-" + key };
  stores.set(key, s);
  const make = (name: string) => {
    const f = createFinServer({ host: "127.0.0.1", port: 0, dataDir: path.join(root, key, name), dbPath: ":memory:",
      ownerName: name, token: crypto.randomUUID(), startWatchers: false, startTelegram: false, startHeartbeat: false });
    servers.add(f);
    f.db.saveVault({ freeSlots: [slot], twilioAccountSid: key, twilioAuthToken: "testing", twilioFromNumber: "82001234" });
    return f;
  };
  const left = make("A");
  const right = make("B");
  const sharedSecret = crypto.randomUUID();
  left.a2a.addPeer({ name: "B", endpointUrl: right.url, sharedSecret });
  right.a2a.addPeer({ name: "A", endpointUrl: left.url, sharedSecret });
  const watcher = left.watchers.createWatcher({ name: s.name, kind: "keyword_present", url: store.url.origin + "/" + key, targetValue: "잔여 2석" });
  assert.equal((await left.watchers.checkNow(watcher.id)).watcher.lastStatus, "ok");
  await Promise.all([left, right].map(async (f, i) => {
    const tab = ui.tabs[i];
    await tab.send("Page.navigate", { url: f.url + "/?token=" + f.token + "&qa=" + key }, 30000);
    await until(tab, "location.origin===" + JSON.stringify(f.url) + " && !!window.press && !!document.querySelector('.pill-input-bar')", 20000);
    await click(tab, i === 0 ? "감시" : "친구");
  }));
  s.available = true;
  const start = performance.now();
  await click(a, "지금 확인");
  await see(a, "친구와 예약 준비");
  assert.equal(left.db.listSuggestions().filter(item => item.source === "watcher").length, 1);
  if (scenario === "soldOut") s.available = false;
  await click(a, "친구와 예약 준비");
  await see(a, "감시 알림에서 예약 준비");
  if (scenario !== "missing") await ui.evaluate(a, "window.fillPhone(" + JSON.stringify(s.phone) + ")");
  let last = performance.now();
  await click(a, "약속 자동 조율");
  if (scenario === "soldOut") {
    await see(a, "조율을 중단");
    assert.equal(left.db.listA2ASessions().length + right.db.listA2ASessions().length, 0);
    assert(s.checks >= 3);
  } else {
    await see(a, slot);
    await see(b, s.name);
    await click(a, "약속 확정 승인");
    await see(a, "상대방 승인 대기");
    last = performance.now();
    await click(b, scenario === "declined" ? "거절" : "약속 확정 승인");
    const declined = scenario === "declined";
    await Promise.all(ui.tabs.map(tab => until(tab, "[...document.querySelectorAll('.fin-pill')].some(el => el.textContent === " +
      JSON.stringify(declined ? "거절됨" : "약속 확정") + ")")));
    for (const f of [left, right]) {
      const session = f.db.listA2ASessions()[0];
      assert.equal(session.status, declined ? "declined" : "confirmed");
      assert.equal(session.proposedSlot, slot);
      assert.equal(session.proposedVenue, s.name);
      assert(!f.db.listSuggestions().some(x => x.source === "a2a"));
    }
    if (scenario === "missing") {
      await see(a, "매장 전화번호를 입력해 주세요");
      await see(a, slot + " · 2명");
      assert(await ui.evaluate(a, "!!document.querySelector('input[placeholder=\"예약할 매장 전화번호\"]')"));
    } else if (!declined) {
      await click(a, "예약 전화 승인 요청·확인");
      await see(a, s.phone);
      await see(a, slot + " · 2명");
      assert.equal(s.requests, 0);
      last = performance.now();
      await click(a, scenario === "cancel" ? "취소" : "발신 승인");
      await see(a, scenario === "cancel" ? "발신 취소 · 약속 유지" : scenario === "noAnswer" ? "미응답 · 예약 미확인" : "매장에 확인해 주세요");
      const call = left.db.listCalls()[0];
      assert.equal(call.calleeName, s.name);
      assert.equal(call.phoneNumber, s.phone);
      assert.equal(call.booking?.slot, slot);
      assert.equal(call.booking?.partySize, 2);
      assert.equal(call.booking?.reference, undefined);
      assert.equal(call.status, scenario === "cancel" ? "rejected" : scenario === "noAnswer" ? "no_answer" : "completed");
      assert.equal(left.db.listA2ASessions()[0].status, "confirmed");
      assert(!await ui.evaluate(a, "document.body.innerText.includes('예약 확정')"));
      if (scenario === "confirmed") {
        // Import the mock store's own receipt, not a reference fabricated from Fin's call summary.
        assert(s.reference);
        last = performance.now();
        const res = await local(left.url + "/api/calls/" + call.id + "/receipt", {
          method: "PUT", headers: { Authorization: "Bearer " + left.token },
          body: JSON.stringify({ providerSid: s.sid, venue: s.name, slot, partySize: 2, reference: s.reference }),
        });
        assert.equal(res.status, 200);
        await see(a, "예약 확정");
        await see(a, s.reference);
        assert.equal(left.db.getCall(call.id)?.booking?.reference, s.reference);
      }
    }
  }
  const ms = Math.ceil(performance.now() - start);
  const finalMs = Math.ceil(performance.now() - last);
  assert(ms <= 30000 && finalMs <= 5000);
  results.push({ width, scenario, trial: index, ms, finalMs, key });
  setTimeout(() => {
    for (const f of [left, right]) if (servers.delete(f)) void f.stop();
  }, 31000).unref();
}

try {
  for (const tab of ui.tabs) {
    await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: `
      window.press = name => {
        const button = [...document.querySelectorAll('button')].find(el => el.getClientRects().length && !el.disabled &&
          (el.textContent.trim()===name || el.ariaLabel===name || el.querySelector(':scope > span')?.textContent===name));
        if (!button) return false;
        button.scrollIntoView({block:'center'});
        button.click();
        return true;
      };
      window.fillPhone = value => {
        const input = document.querySelector('input[placeholder="약속 확정 후 입력 가능"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input, value);
        input.dispatchEvent(new Event('input', {bubbles:true}));
      };
    ` });
  }
  for (const [width, height] of [[1440, 900], [375, 812]]) {
    for (const tab of ui.tabs) await tab.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    for (let i = 1; i <= (smoke ? 1 : 20); i++) {
      for (const scenario of cases) await trial(width, scenario, i);
      console.error(width, i, results.length);
    }
  }
  await Bun.sleep(smoke ? 100 : 30_000);
  const rows = results.map(r => {
    const s = stores.get(r.key)!;
    const expected = ["noAnswer", "confirmed", "unverified"].includes(r.scenario) ? 1 : 0;
    return { ...r, expected, requests: s.requests, pass: s.requests === expected && !s.wrong };
  });
  assert.equal(unexpected, 0);
  const passed = rows.filter(r => r.pass).length;
  console.log(JSON.stringify({ metric: smoke ? "smoke" : "K7", passed, rows }));
  assert.equal(passed, smoke ? 14 : 280);
} finally {
  await ui.close();
  for (const f of servers) await f.stop();
  store.stop(true);
  globalThis.fetch = local;
  fs.rmSync(root, { recursive: true, force: true });
}
