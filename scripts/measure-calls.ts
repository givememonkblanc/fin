// K1. Approve synthetic calls through the built UI. Only the mock can receive a dial.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CdpClient, findChromiumBinary } from "../src/server/browser/cdp";
import { createFinServer, type RunningFinServer } from "../src/server/index";

const scenarios = [
  ["queued", "dialing", "발신 대기"], ["in-progress", "in_progress", "통화 중"],
  ["completed", "completed", "통화 종료"], ["no-answer", "no_answer", "미응답"],
  ["busy", "busy", "상대방 통화 중"], ["failed", "failed", "발신 실패"],
  ["lost", "unknown", "결과 미확인"],
] as const;
type Trial = {
  code: string; id: string; scenario: typeof scenarios[number]; status: string;
  posts: number; errors: Set<string>; checks: { expected: string; db: string; ui: string; ms: number }[];
};
const trials = new Map<string, Trial>();
const bin = findChromiumBinary();
if (!bin || !fs.existsSync(path.resolve(import.meta.dir, "../dist/web/index.html"))) {
  throw new Error("Install Chromium and run bun run build.");
}
process.env.FIN_DISABLE_MANTA = "1";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "fin-k1-"));
const servers: RunningFinServer[] = [];
const localFetch = globalThis.fetch;
const chrome = Bun.spawn([bin, ...(bin.includes("headless-shell") ? [] : ["--headless=new"]),
  "--password-store=basic", "--use-mock-keychain", "--disable-background-networking", "--no-proxy-server",
  "--no-first-run", "--disable-gpu", "--disable-dev-shm-usage", "--remote-debugging-port=0",
  "--user-data-dir=" + path.join(root, "profile"), "--window-size=1440,900", "about:blank",
], { stdout: "ignore", stderr: "inherit" });
let cdp: CdpClient | undefined;
try {
  const file = path.join(root, "profile/DevToolsActivePort");
  for (let i = 0; i < 100 && !fs.existsSync(file); i++) await Bun.sleep(100);
  const port = fs.readFileSync(file, "utf8").split("\n")[0];
  const targets = await fetch("http://127.0.0.1:" + port + "/json/list").then(r => r.json()) as
    Array<{ type: string; webSocketDebuggerUrl: string }>;
  const page = cdp = await CdpClient.connect(targets.find(t => t.type === "page")!.webSocketDebuggerUrl);
  await page.send("Runtime.runIfWaitingForDebugger");
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  const evaluate = async <T>(expression: string) => {
    const res = await page.send("Runtime.evaluate", { expression, returnByValue: true });
    if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails));
    return (res.result as { value: T }).value;
  };
  const endpoint = "https://api.twilio.com/2010-04-01/Accounts/TEST/Calls";
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const post = url === endpoint + ".json" && init?.method === "POST";
    const sid = post ? new URLSearchParams(String(init?.body)).get("To") : url.slice(endpoint.length + 1, -5);
    const test = sid && trials.get(sid);
    if (!test || (!post && url !== endpoint + "/" + sid + ".json")) throw new Error("Unexpected request");
    if (post) {
      test.posts++;
      if (test.scenario[0] === "lost") throw new Error("Accepted, response lost");
    }
    return Response.json({ sid, status: test.status }, { status: post ? 201 : 200 });
  }, { preconnect: localFetch.preconnect });

  // Keep each group below the 50-card history limit. All servers stay live during the redial check.
  for (let group = 0; group < 4; group++) {
    const fin = createFinServer({ host: "127.0.0.1", port: 0, token: crypto.randomUUID(),
      dataDir: path.join(root, String(group)), dbPath: ":memory:",
      startWatchers: false, startHeartbeat: false, startTelegram: false });
    servers.push(fin);
    fin.db.saveVault({ twilioAccountSid: "TEST", twilioAuthToken: "FAKE", twilioFromNumber: "+12025550199" });
    const batch: Trial[] = [];
    for (let i = 0; i < 5; i++) for (const scenario of scenarios) {
      const number = String(10000000 + trials.size);
      const code = "QA" + (1000 + trials.size);
      const { call } = fin.calls.requestCall({ calleeName: code, phoneNumber: number, goal: "QA" });
      const test: Trial = { code, id: call.id, scenario, status: "queued", posts: 0, errors: new Set(), checks: [] };
      trials.set(number, test);
      batch.push(test);
    }
    await evaluate("location.href=" + JSON.stringify(fin.url + "/?token=" + fin.token));
    for (let i = 0; i < 400; i++) {
      await Bun.sleep(50);
      if (await evaluate<boolean>("location.origin === '" + fin.url + "' && [...document.querySelectorAll('.fin-nav-btn')].some(b => b.textContent.includes('전화') && (b.click(),true))")) break;
    }
    await Bun.sleep(250);
    const count = await evaluate<number>("([...document.querySelectorAll('button')].filter(b => b.textContent.trim()==='발신 승인')).map(b=>b.click()).length");
    if (count !== batch.length) throw new Error("Missing approval buttons: " + count);
    for (let stage = 0; stage < 3; stage++) {
      const start = performance.now();
      for (const t of batch) {
        const outcome = t.scenario[0];
        if (stage && outcome !== "lost") t.status = outcome === "completed" && stage === 1 ? "in-progress" : outcome;
      }
      const matched = new Set<string>();
      do {
        await Bun.sleep(50);
        const cards = await evaluate<Record<string, string>>(String.raw`
          Object.fromEntries([...document.querySelectorAll('.fin-card')].flatMap(card => {
            const name = card.textContent.match(/QA\d{4}/)?.[0];
            return name ? [[name, card.querySelectorAll('.fin-pill')[1]?.textContent]] : [];
          }))`);
        for (const t of batch) {
          const expected = t.scenario[0] === "lost" ? t.scenario : scenarios.find(s => s[0] === t.status)!;
          const current = fin.db.getCall(t.id)!;
          const ui = cards[t.code] || "";
          const elapsed = performance.now() - start;
          if (expected[1] !== "completed" && (ui === "통화 종료" || current.status === "completed")) t.errors.add("early");
          if (ui === expected[2] && current.status === expected[1] && !matched.has(t.id) && elapsed <= 5000) {
            matched.add(t.id);
            t.checks.push({ expected: expected[1], db: current.status, ui, ms: Math.ceil(elapsed) });
          }
          if (matched.has(t.id) && (current.status !== expected[1] || ui !== expected[2])) t.errors.add("regression");
          if (current.status === "completed" && !current.summary?.includes("확인되지 않았습니다")) t.errors.add("booking");
        }
      } while (performance.now() - start < 5000);
      for (const t of batch) if (!matched.has(t.id)) t.errors.add("timeout-" + stage);
    }
    console.error("K1 group", group + 1, "failures", batch.filter(t => t.errors.size).length);
  }
  await Bun.sleep(30_000);
  const results = [...trials.values()].map(t => ({
    trial: t.code, scenario: t.scenario[0], posts: t.posts, checks: t.checks,
    errors: [...t.errors], pass: t.posts === 1 && !t.errors.size && t.checks.length === 3,
  }));
  const passed = results.filter(t => t.pass).length;
  console.log(JSON.stringify({ passed, total: results.length, results }));
  if (passed !== 140) process.exitCode = 1;
} finally {
  cdp?.close();
  chrome.kill();
  await chrome.exited;
  for (const fin of servers) await fin.stop();
  globalThis.fetch = localFetch;
  fs.rmSync(root, { recursive: true, force: true });
}
