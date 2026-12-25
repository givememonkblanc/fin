import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CdpClient, findChromiumBinary } from "../src/server/browser/cdp";
import { createFinServer } from "../src/server/index";

const challenge = Bun.argv.includes("--challenge");
const runs = challenge ? 200 : 30;
const bin = findChromiumBinary();
if (!bin) throw new Error("Set FIN_CHROME_PATH to a Chromium executable.");
const web = path.resolve(import.meta.dir, "../dist/web");
if (!fs.existsSync(path.join(web, "index.html"))) throw new Error("Run bun run build first.");
process.env.FIN_DISABLE_MANTA = "1";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fin-startup-"));
const dbPath = path.join(dir, "bench.db");
const fin = createFinServer({
  host: "127.0.0.1", port: 0, dataDir: dir, dbPath,
  token: crypto.randomUUID(), webDistDir: web,
  startWatchers: false, startHeartbeat: false, startTelegram: false,
});
const profile = path.join(dir, "profile");
const chrome = Bun.spawn([
  bin, ...(bin.includes("headless-shell") ? [] : ["--headless=new"]),
  "--password-store=basic", "--use-mock-keychain", "--no-default-browser-check",
  "--window-size=1280,800", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run",
  "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank",
], { stderr: "inherit", stdout: "ignore" });

try {
  const db = new Database(dbPath);
  try {
    const thread = db.prepare("INSERT OR REPLACE INTO threads (id,title,status,created_at,updated_at) VALUES (?,?,'idle',?,?)");
    const message = db.prepare("INSERT INTO messages (id,thread_id,role,content,created_at) VALUES (?,?,?,?,?)");
    db.transaction(() => {
      for (let i = 0; i < 50; i++) {
        const id = i ? "thread-" + i : "default";
        thread.run(id, "대화 " + i, i, i);
        for (let j = 0; j < 200; j++) {
          message.run(id + "-" + j, id, j % 2 ? "assistant" : "user", "가나다라마바사아자차".repeat(10), j);
        }
      }
    })();
  } finally {
    db.close();
  }
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 100 && !fs.existsSync(portFile) && chrome.exitCode === null; i++) await Bun.sleep(100);
  if (!fs.existsSync(portFile)) throw new Error("Chromium did not start. Check the browser sandbox.");
  const port = fs.readFileSync(portFile, "utf8").split("\n")[0];
  const targets = await fetch("http://127.0.0.1:" + port + "/json/list").then(r => r.json()) as
    Array<{ type: string; webSocketDebuggerUrl: string }>;
  const cdp = await CdpClient.connect(targets.find(t => t.type === "page")!.webSocketDebuggerUrl);
  try {
    const { product } = await cdp.send("Browser.getVersion");
    await cdp.send("Runtime.runIfWaitingForDebugger");
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Network.setBypassServiceWorker", { bypass: true });
    // Time the first acknowledged edit in the page clock, without CDP polling latency.
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `
      if (window === top) requestAnimationFrame(function probe() {
        const input = document.querySelector('.pill-input-bar input:enabled');
        if (!input?.getClientRects().length) return requestAnimationFrame(probe);
        input.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '핀');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        requestAnimationFrame(function ready() {
          if (input.value === '핀' && document.querySelector('.pill-send-btn:enabled')) {
            window.readyMs = performance.now();
          } else requestAnimationFrame(ready);
        });
      });
    ` });
    console.log(JSON.stringify({ product, bun: Bun.version, cpu: os.cpus()[0].model }));
    for (const [width, height] of [[1440, 900], [375, 812]]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      const samples: number[] = [];
      for (let i = 0; i <= runs; i++) {
        const sample = "?sample=" + width + "-" + i;
        await cdp.send("Page.navigate", { url: fin.url + "/" + sample + "&token=" + fin.token });
        const deadline = performance.now() + 10000;
        let ms = 0;
        while (!ms && performance.now() < deadline) {
          await Bun.sleep(40);
          const { result } = await cdp.send("Runtime.evaluate", {
            expression: "location.search === '" + sample + "' && window.readyMs",
          });
          ms = Number((result as { value?: number }).value);
        }
        if (!ms || ms > 10000) throw new Error("Input did not become ready within 10s " + sample);
        if (i > 0) samples.push(Math.round(ms * 10) / 10);
      }
      const sorted = [...samples].sort((a, b) => a - b);
      const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1];
      const p95 = percentile(0.95);
      const p99 = percentile(0.99);
      console.log(JSON.stringify({
        width, height, p50: percentile(0.5), p95, ...(challenge ? { p99 } : {}),
        max: sorted[sorted.length - 1], samples,
      }));
      if (challenge ? p95 > 200 || p99 > 300 : p95 > 500) process.exitCode = 1;
    }
  } finally {
    cdp.close();
  }
} finally {
  chrome.kill();
  await chrome.exited;
  await fin.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}
