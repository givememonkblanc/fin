// Check actual request arrival times. Start just after the scheduler so tick rounding is observable.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFinServer } from "../src/server/index";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fin-interval-"));
const hits = new Map<number, number[]>([[15, []], [20, []]]);
const store = Bun.serve({ hostname:"127.0.0.1", port:0, fetch(req) {
  hits.get(Number(new URL(req.url).pathname.slice(1)))!.push(performance.now());
  return new Response("open");
} });
const fin = createFinServer({dataDir: dir, host:"127.0.0.1", port:0, dbPath:":memory:", token:crypto.randomUUID(),
  startWatchers:true, startTelegram:false, startHeartbeat:false});
try {
  await Bun.sleep(350);
  for (const intervalSec of hits.keys()) {
    const watcher = fin.watchers.createWatcher({name:"probe", url:store.url.origin+"/"+intervalSec,
      intervalSec, kind:"keyword_present", targetValue:"open"});
    await fin.watchers.checkNow(watcher.id);
  }
  const deadline = performance.now() + 33_000;
  while ([...hits.values()].some(times => times.length < 2) && performance.now() < deadline) await Bun.sleep(50);
  const rows = [...hits].map(([intervalSec, times]) => {
    const elapsedMs = Math.round(times[1] - times[0]);
    return {intervalSec, elapsedMs, pass: elapsedMs >= intervalSec * 1000 && elapsedMs <= intervalSec * 1000 + 1000};
  });
  console.log(JSON.stringify(rows));
  assert(rows.every(r => r.pass));
} finally {
  await fin.stop();
  store.stop(true);
  fs.rmSync(dir, {recursive:true,force:true});
}
