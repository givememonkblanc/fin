import fs from "node:fs";
import path from "node:path";
import { CdpClient, findChromiumBinary } from "../src/server/browser/cdp";

export async function testTabs(dir: string) {
  const bin = findChromiumBinary();
  if (!bin || !fs.existsSync(path.resolve(import.meta.dir, "../dist/web/index.html"))) {
    throw new Error("Install Chromium and run bun run build.");
  }
  const profile = path.join(dir, "profile");
  const chrome = Bun.spawn([bin, ...(bin.includes("headless-shell") ? [] : ["--headless=new"]),
    "--password-store=basic", "--use-mock-keychain", "--disable-background-networking", "--no-proxy-server",
    "--disable-gpu", "--no-first-run", "--remote-debugging-port=0", "--user-data-dir=" + profile,
    "--window-size=1440,900", "about:blank"], { stdout: "ignore", stderr: "ignore" });
  const tabs: CdpClient[] = [];
  async function close() {
    for (const tab of tabs) tab.close();
    chrome.kill();
    await chrome.exited;
  }
  const evaluate = async <T>(tab: CdpClient, expression: string): Promise<T> => {
    const res = await tab.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, 60_000);
    if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails));
    return (res.result as { value: T }).value;
  };
  try {
    const file = path.join(profile, "DevToolsActivePort");
    // Chromium creates the file before populating it. Wait for a complete port line.
    let cdp = "";
    const startupDeadline = performance.now() + 60000;
    while (performance.now() < startupDeadline && chrome.exitCode === null) {
      const port = fs.existsSync(file) && fs.readFileSync(file, "utf8").match(/^(\d+)\r?\n/);
      if (port && Number(port[1]) > 0) {
        cdp = "http://127.0.0.1:" + port[1];
        break;
      }
      await Bun.sleep(100);
    }
    if (!cdp) throw new Error("Chromium did not publish its debug port");
    const created = await fetch(cdp + "/json/new?about:blank", { method: "PUT" });
    if (!created.ok) throw new Error("Chromium refused to open a second tab");
    await created.text();
    let pages: Array<{ type: string; webSocketDebuggerUrl: string }> = [];
    for (let i = 0; i < 50; i++) {
      pages = await fetch(cdp + "/json/list").then(r => r.json()) as typeof pages;
      if (pages.filter(p => p.type === "page").length >= 2) break;
      await Bun.sleep(100);
    }
    for (const page of pages.filter(p => p.type === "page").slice(0, 2)) {
      const tab = await CdpClient.connect(page.webSocketDebuggerUrl);
      tabs.push(tab);
      await tab.send("Runtime.runIfWaitingForDebugger");
      await tab.send("Page.enable");
    }
    if (tabs.length !== 2) throw new Error("Two Chromium tabs required");
    return { tabs, close, evaluate };
  } catch (error) {
    await close();
    throw error;
  }
}
