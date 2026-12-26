import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "bun:test";

import { findChromiumBinary } from "../src/server/browser/cdp";
import { BrowserSession } from "../src/server/browser/session";
import { createFinServer } from "../src/server/index";

async function buildTestWeb(dir: string) {
  const web = path.join(dir, "web");
  const build = await Bun.build({
    entrypoints: [path.resolve(import.meta.dir, "../src/web/main.tsx")],
    outdir: web, target: "browser", naming: "fin.[ext]",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  expect(build.success).toBe(true);
  fs.writeFileSync(path.join(web, "index.html"), `<!doctype html><meta charset="utf-8">
    <link rel="stylesheet" href="/fin.css"><div id="root"></div>
    <script>
      const originalFetch = fetch;
      let bootstraps = 0, displays = 0;
      window.fetch = (url, opts) => {
        if (String(url).startsWith("/api/bootstrap")) {
          document.title = String(++bootstraps);
          // Simulate a card created after the login snapshot but before the socket subscribes.
          if (bootstraps === 2 && location.search.includes("gap")) {
            return originalFetch(url,opts).then(async res => Response.json({...await res.json(),approvals:[],calls:[]}));
          }
        }
        if (url === "/api/reef/displayed") {
          document.title = "display-" + (++displays) + "-" + JSON.parse(opts.body).version;
          if (displays === 1) return Promise.reject(new TypeError("connection lost"));
          return Promise.resolve(Response.json({accepted:true}));
        }
        return originalFetch(url, opts);
      };
    </script>
    <script type="module" src="/fin.js"></script>`);
  return web;
}

test.skipIf(!findChromiumBinary())("manual login opens a live socket and streaming does not refetch bootstrap", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fin-web-"));
  const web = await buildTestWeb(dir);
  const planner = Promise.withResolvers<void>();
  const fin = createFinServer({
    dataDir: dir, dbPath: ":memory:", webDistDir: web, port: 0, token: "manual-test-token",
    startHeartbeat: false, startWatchers: false, startTelegram: false,
    plannerOverride: async () => {
      await planner.promise;
      return { thought: "", tool: "finish", args: {}, reply: "done" };
    },
  });
  const browser = new BrowserSession(dir, () => {});
  try {
    fin.calls.requestCall({calleeName:"초기 연결",phoneNumber:"02-555-0100",goal:"누락 승인 복구"});
    let login = await browser.navigate(fin.url + "/?gap");
    for (let i = 0; i < 50 && !login.elements.some(e => e.text === "Connect"); ++i) {
      await Bun.sleep(50);
      login = await browser.snapshotPage();
    }
    const token = login.elements.find((e) => e.tag === "input")!;
    const submit = login.elements.find((e) => e.text === "Connect")!;
    await browser.click(token.x, token.y);
    await browser.typeText(fin.token);
    const home = await browser.click(submit.x, submit.y);
    let recovered = home;
    for (let i=0; i<20 && !recovered.textExcerpt.includes("누락 승인 복구"); ++i) {
      await Bun.sleep(50);
      recovered = await browser.snapshotPage();
    }
    expect(recovered.textExcerpt).toContain("누락 승인 복구");
    expect(recovered.title).toBe("3");
    const workTab = recovered.elements.find(e => e.text.startsWith("Tasks"))!;
    const work = await browser.click(workTab.x, workTab.y);
    expect(work.textExcerpt).toContain("What should Fin handle?");
    // Toggle EN -> KO and back to EN
    const langBtn = work.elements.find(e => e.text.includes("EN") && e.text.includes("KO"))!;
    const workKo = await browser.click(langBtn.x, langBtn.y);
    expect(workKo.textExcerpt).toContain("무엇을 맡겨 볼까요?");
    const langBtnKo = workKo.elements.find(e => e.text.includes("EN") && e.text.includes("KO"))!;
    const workEn = await browser.click(langBtnKo.x, langBtnKo.y);
    expect(workEn.textExcerpt).toContain("What should Fin handle?");
    const chatTab = workEn.elements.find(e=>e.text.startsWith("Chat"))!;
    const chat = await browser.click(chatTab.x,chatTab.y);
    expect(chat.textExcerpt).toContain("누락 승인 복구");
    expect(chat.elements.some((e) => e.tag === "input" && e.text === "Message Fin")).toBe(true);
    const reply = fin.agent.handleUserPrompt("default", "live message");
    for (let i = 0; i < 25; ++i) fin.browser.setTakeover(i % 2 === 0);
    fin.calls.requestCall({ calleeName: "WS test", phoneNumber: "02-555-0199", goal: "socket connected" });
    await Bun.sleep(600);
    const updated = await browser.snapshotPage();
    planner.resolve();
    await reply;
    expect(updated.textExcerpt).toContain("live message");
    expect(updated.textExcerpt).toContain("socket connected");
    expect(updated.title).toBe("3");
  } finally {
    await browser.stop();
    await fin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 25_000);

test.skipIf(!findChromiumBinary())("chat replaces stale booking text and retries a lost display acknowledgement", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fin-web-receipt-"));
  const fin = createFinServer({dataDir:dir, dbPath:":memory:", webDistDir:await buildTestWeb(dir),
    reef:{port:1,tokenFile:path.join(dir,"unused")},
    port:0, token:crypto.randomUUID(), startHeartbeat:false, startWatchers:false, startTelegram:false});
  const browser = new BrowserSession(dir, () => {});
  try {
    fin.db.saveVault({twilioAccountSid:"QA",twilioAuthToken:"QA-local",twilioFromNumber:"0000000000"});
    const booking = {sessionId:"session",watcherId:"watcher",slot:"2027-05-04 18:00 KST",partySize:2};
    const {call,approval} = fin.calls.requestCall({calleeName:"테스트 매장",phoneNumber:"00000001234",goal:"QA",booking});
    fin.db.upsertApproval({...approval,status:"approved",resolvedAt:Date.now()});
    fin.db.upsertCall({...call,status:"completed",providerSid:"CA_QA",endedAt:Date.now()});
    fin.db.upsertMessage({id:"msg_test",threadId:"default",role:"assistant",approvalId:approval.id,
      content:"예약 확정 · 잘못된 확인번호",createdAt:Date.now(),
      steps:[{id:call.id,tool:"booking_call",label:"예약 전화 요청",status:"done"}]});
    const home = await browser.navigate(fin.url + "/?token=" + fin.token);
    expect(home.textExcerpt).toContain("Completed · Unconfirmed");
    expect(home.textExcerpt).not.toContain("잘못된 확인번호");
    const chatTab = home.elements.find(e=>e.text.startsWith("Chat"))!;
    const first = await browser.click(chatTab.x,chatTab.y);
    expect(first.textExcerpt).toContain("Completed · Unconfirmed");
    expect(first.textExcerpt).not.toContain("잘못된 확인번호");
    expect(fin.calls.recordReceipt(call.id,{providerSid:"CA_QA",slot:booking.slot,partySize:2,
      venue:call.calleeName,reference:"QA-4321"})).not.toBeNull();
    let updated = "";
    for (let i = 0; i < 12 && !updated.includes("QA-4321"); i++) {
      await Bun.sleep(100);
      updated = (await browser.snapshotPage()).textExcerpt;
    }
    expect(updated).toContain("Booking confirmed · Ref QA-4321");
    expect(updated).not.toContain("Unconfirmed");
    let title = "";
    for (let i = 0; i < 30 && title !== "display-2-QA-4321"; i++) {
      await Bun.sleep(100);
      title = (await browser.snapshotPage()).title;
    }
    expect(title).toBe("display-2-QA-4321");
  } finally {
    await browser.stop();
    await fin.stop();
    fs.rmSync(dir, {recursive:true, force:true});
  }
}, 25_000);
