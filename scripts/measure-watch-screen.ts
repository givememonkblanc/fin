// E3: real 15-second polling, simultaneous independent pages, 45 s of observation each.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFinServer } from "../src/server/index";
import { testTabs } from "./test-tabs";
import { watchCases } from "./measure-watch-accuracy";

const challenge = Bun.argv.includes("--challenge");
const cases = [...watchCases()];
const size = challenge ? 5 : 4;
const batches = challenge ? 50 : 1;
async function measure(batch: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fin-screen-"));
  const browser = await testTabs(dir);
  const tab = browser.tabs[0];
  const pages = cases.filter(s => Math.floor(Number(s.id.split("-").at(-1)) / size) === batch)
    .map(s => ({...s, reads:0, at:0, shown:0, firstRead:0}));
  assert.equal(pages.length, size * 40);
  const site = Bun.serve({ hostname:"127.0.0.1", port:0, fetch(req) {
    const row = pages[Number(new URL(req.url).pathname.slice(1))];
    if (!row) return new Response(null, {status:404});
    if (!row.at) return new Response(row.baseline);
    if (!row.reads++) row.firstRead = performance.now();
    return new Response(row.changed, {status:row.status});
  } });
  const fin = createFinServer({dataDir:dir, dbPath:":memory:", host:"127.0.0.1", port:0, token:crypto.randomUUID(),
    startWatchers:false, startTelegram:false, startHeartbeat:false});
  try {
    await tab.send("Page.navigate", {url:fin.url + "/?token=" + fin.token});
    const ready = performance.now();
    while (!await browser.evaluate<boolean>(tab, "!!document.querySelector('.fin-nav-btn')")) {
      assert(performance.now() - ready < 10000);
      await Bun.sleep(30);
    }
    for (const [i,s] of pages.entries()) {
      const item = fin.watchers.createWatcher({name:s.id, url:site.url.origin + "/" + i,
        intervalSec:15, kind:s.kind, targetValue:s.targetValue});
      assert.equal((await fin.watchers.checkNow(item.id)).watcher.lastStatus, "ok");
    }
    assert(!fin.db.listSuggestions().some(s => s.source === "watcher"));
    fin.watchers.start();
    const start = performance.now();
    // Each kind has one positive in every 60 ms bin over the 50 batches.
    for (const [i,s] of pages.entries()) {
      const phase = challenge ? i % size * 3000 + batch * 60 + 30 : 400 + i % 4 * 3750 + Math.floor(i / 4) * 36;
      setTimeout(() => { s.at = performance.now(); }, phase);
    }
    const matches = pages.map(s => ({
      label: "[감지] " + s.id + "\n",
      condition: s.kind === "text_change" ? "내용 변경" : s.kind === "price_below"
        ? Number(s.targetValue).toLocaleString("en-US") + "원 이하" : s.targetValue,
    }));
    const visible = () => browser.evaluate<string[]>(tab,
      "[...document.querySelectorAll('.sug-card')].filter(c=>c.getClientRects().length).map(c=>c.innerText)");
    while (performance.now() - start < 60500 || pages.some(s => !s.at || performance.now() - s.at < 45000)) {
      const cards = await visible();
      const now = performance.now();
      for (const [i, s] of pages.entries()) {
        const {label, condition} = matches[i];
        if (!s.shown && cards.some(c => c.includes(label) && c.includes(condition))) s.shown = now;
      }
      await Bun.sleep(100);
    }
    const log = fin.db.listSuggestions().filter(s => s.source === "watcher");
    assert(log.length < 50, "Suggestion history may have been truncated");
    const rows = pages.map(({id, expected, at, shown, firstRead, reads}, i) => {
      assert(at && performance.now() - at >= 45000, "Incomplete observation " + id);
      const alerts = log.filter(s => s.prompt === site.url.origin + "/" + i && s.title === "[감지] " + id).length;
      return {id, expected, alerts, reads, phaseMs:Math.round(at-start), pollMs:firstRead ? Math.round(firstRead-at) : null,
        screenMs:shown ? Math.ceil(shown-at) : null};
    });
    const hits = rows.filter(r => r.expected && r.alerts && r.screenMs !== null && r.screenMs >= 0 && r.screenMs <= 45000);
    const tp = hits.length, fp = log.length - tp, fn = rows.filter(r => r.expected).length - tp;
    const within20 = hits.filter(r => r.screenMs! <= 20000).length;
    return {batch, trials:rows.length, tp, fp, fn, within20, rows};
  } finally {
    await fin.stop();
    await browser.close();
    site.stop(true);
    fs.rmSync(dir,{recursive:true,force:true});
  }
}

const seen = new Set<string>();
let tp = 0, fp = 0, fn = 0, within20 = 0;
for (let i = 0; i < batches; i++) {
  const r = await measure(i);
  for (const row of r.rows) {
    assert(!seen.has(row.id));
    seen.add(row.id);
  }
  tp += r.tp;
  fp += r.fp;
  fn += r.fn;
  within20 += r.within20;
  console.error(JSON.stringify(r));
}
assert.equal(seen.size, challenge ? 10000 : 160);
assert.equal(tp + fn, seen.size / 10);
const precision = tp ? tp / (tp + fp) : 0;
const recall = tp / (tp + fn);
const arrival = within20 / (tp + fn);
const pass = precision >= 0.995 && recall >= 0.99 && arrival >= 0.95;
console.log(JSON.stringify({scope:challenge ? "E3" : "pilot", trials:seen.size,
  tp,fp,fn,within20,precision,recall,arrival,pass}));
if (!pass) process.exitCode = 1;
