// E3 development replay. Four actual HTTP reads per case, no simulated latency scores.
import assert from "node:assert/strict";
import { FinDatabase } from "../src/server/db";
import { WatcherEngine } from "../src/server/watchers/engine";
import type { WatcherItem, ProactiveSuggestion } from "../src/shared/types";

const kinds = ["keyword_present", "keyword_absent", "price_below", "text_change"] as const;
const variants = ["change", "stable", "503", "empty", "login", "count", "metadata", "script", "hidden", "entity"] as const;
export function* watchCases() {
  for (const kind of kinds) for (const variant of variants) for (let i = 0; i < 250; i++) {
    const id = [kind, variant, i].join("-");
    const text = kind === "text_change";
    const price = 14000 + i * 31;
    const won = (n: number) => n.toLocaleString("en-US") + "원";
    const targetValue = {keyword_present: "입장 가능", keyword_absent: "접수 마감", price_below: String(price), text_change: ""}[kind];
    const old = {keyword_present:"준비 중", keyword_absent:"접수 마감", price_below:won(price + 1), text_change:"제1관"}[kind];
    const next = {keyword_present:"입장 가능", keyword_absent:"예약 가능", price_below:won(price - (i % 2)), text_change:"제2관"}[kind];
    const label = "공연 " + (i + 1) + "회차";
    const count = "조회수 " + (1000 + i).toLocaleString("en-US") + "회";
    const body = label + " · " + old + (text ? " " + count : "");
    const changed = {
      change: label + " · " + next + (text ? " " + count : ""),
      stable: body,
      "503": "서비스 점검 중",
      empty: "<body>  </body>",
      login: '<form><input type="password">로그인 후 이용</form>',
      count: text ? "<article>" + body + "</article>" : body + " " + count,
      metadata: "<head><title>" + next + "</title></head><body>" + body + "</body>",
      script: body + "<script>window.preview = '" + next + "'</script>",
      hidden: body + "<section hidden><span>" + next + "</span></section>",
      entity: body.replaceAll(" ", i % 2 ? "&nbsp;" : "&#32;"),
    }[variant];
    yield {id, kind, variant, targetValue, baseline: body, changed, status: variant === "503" ? 503 : 200,
      expected: variant === "change" ? 1 : 0};
  }
}

async function measure() {
  const cases = [...watchCases()];
  let sample = cases[0];
  let reads = 0;
  const site = Bun.serve({hostname:"127.0.0.1", port:0, fetch(req) {
    assert.equal(new URL(req.url).pathname, "/" + sample.id);
    return ++reads === 1 ? new Response(sample.baseline) : new Response(sample.changed, {status:sample.status});
  }});
  const db = new FinDatabase(":memory:");
  const alerts: ProactiveSuggestion[] = [];
  const engine = new WatcherEngine(db, e => { if (e.type === "suggestion_created") alerts.push(e.suggestion); });
  let tp = 0, fp = 0, fn = 0, trials = 0;
  const failures: Record<string, number> = {};
  try {
    for (sample of cases) {
      const {id, kind, variant, targetValue, expected} = sample;
      reads = alerts.length = 0;
      const url = site.url.origin + "/" + id;
      const watch = engine.createWatcher({name:id, url, kind, targetValue, intervalSec:15});
      const statuses: WatcherItem["lastStatus"][] = [];
      for (let step = 0; step < 4; step++) {
        statuses.push((await engine.checkNow(watch.id)).watcher.lastStatus);
        if (!step) assert.equal(alerts.length, 0, "Baseline alert " + id);
      }
      assert.equal(reads, 4, id);
      const hit = expected && alerts.some(a => a.prompt === url && a.title.includes(id)) ? 1 : 0;
      const extra = alerts.length - hit;
      tp += hit;
      fp += extra;
      fn += expected - hit;
      if (extra || expected !== hit) {
        const key = kind + "/" + variant;
        failures[key] = (failures[key] || 0) + 1;
      }
      if (Bun.argv.includes("--rows")) console.log(JSON.stringify({id, statuses, expected, hit, extra}));
      db.deleteWatcher(watch.id);
      trials++;
    }
    assert.equal(trials, 10000);
    assert.equal(tp + fn, 1000);
    console.error(JSON.stringify({scope:"HTTP checks only, no timer or UI",trials,tp,fp,fn,precision:tp/(tp+fp),recall:tp/1000,failures}));
    if (fp || fn) process.exitCode = 1;
  } finally { db.close(); site.stop(true); }
}

if (import.meta.main) {
  if (Bun.argv.includes("--dataset")) {
    for (const row of watchCases()) console.log(JSON.stringify(row));
  } else await measure();
}
