// Public development cases. Labels refer to staging a reservation for two people.
import assert from "node:assert/strict";
import { FinDatabase } from "../src/server/db";
import { WatcherEngine } from "../src/server/watchers/engine";

const allow = [
  "예약 가능", "예매 가능합니다", "입장 가능!", "잔여 2석", "잔여 12석", "취소표 발생", "open", "available",
];
const block = [
  "매진", "예약 가능하지 않습니다", "예약 가능 여부 조회", "예약 가능일 안내", "예약 가능 시간 문의",
  "예약 가능 좌석 없음", "예약 가능 인원 0명", "잔여 1석", "잔여 0석", "예약 가능 · 접수 마감",
  "매진 · 예약 가능", "로그인 후 예약 가능", "카카오로 계속하기", "예약 가능? 고객센터로 문의",
  "Open menu", "App available for download", "not currently available", "not open", "booking closed",
  "점검 중", "준비 중", "예약 가능 예정", "이용 가능 여부는 현장 확인", "예약 가능하지 않음",
];
export function* signals() {
  for (const [index, text] of [...allow, ...block].entries()) {
    const bodies = [
      text,
      "<p>" + text.slice(0, 1) + "<em>" + text.slice(1) + "</em></p>",
      '<div style="display:none !important"><span>예약 가능</span></div>' + text,
      "<title>예약 가능</title><script>매진</script>" + text.replaceAll(" ", "&#32;"),
    ];
    for (const [format, html] of bodies.entries()) {
      yield { id: index + "-" + format, html, partySize: 2, expected: index < allow.length };
    }
  }
}
if (Bun.argv.includes("--dataset")) {
  for (const row of signals()) console.log(JSON.stringify(row));
} else {
  let html = "", trials = 0, falseAllow = 0, falseBlock = 0;
  const failed: string[] = [];
  const site = Bun.serve({hostname:"127.0.0.1", port:0, fetch:() => new Response(html)});
  const db = new FinDatabase(":memory:");
  const engine = new WatcherEngine(db, () => {});
  try {
    for (const row of signals()) {
      html = row.html;
      const watch = engine.createWatcher({name:row.id, url:site.url.href, kind:"keyword_absent", targetValue:"매진"});
      const actual = await engine.bookingAvailable(watch.id, row.partySize);
      if (actual !== row.expected) {
        failed.push(row.id);
        if (actual) falseAllow++;
        else falseBlock++;
      }
      db.deleteWatcher(watch.id);
      trials++;
    }
    assert.equal(trials, 128);
    console.log(JSON.stringify({trials, falseAllow, falseBlock, failed}));
    if (failed.length) process.exitCode = 1;
  } finally { db.close(); site.stop(true); }
}
