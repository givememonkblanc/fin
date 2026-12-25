import { expect, test } from "bun:test";
import { scoreFirstAttempt, scoreTimeSaved } from "../scripts/score-outcomes";

const tasks = ["watch", "schedule", "call", "booking"];
test("E1 requires both overall and per-task thresholds, a full sample and no corrections", () => {
  const rows = tasks.flatMap(task => Array.from({ length: 200 }, (_, i) => ({
    id: task + i, task, width: i % 2 ? 375 : 1440, kind: i < 100 ? "ordinary" : i < 150 ? "informal" : "missing",
    elapsedMs: 120000, matches: i >= 6, corrected: false, questions: i >= 150 ? 1 : 0,
  })));
  expect(scoreFirstAttempt(rows)).toMatchObject({ total: 776, pass: true });
  const timed = structuredClone(rows);
  for (const [i, ms] of [30000, 30001, 60000, 90000].entries()) timed[6 + i].elapsedMs = ms;
  timed[0].elapsedMs = 1; // A fast failure never counts.
  expect(scoreFirstAttempt(timed).completionByDeadline.map(p => p.completed)).toEqual([1, 3, 4, 776]);
  rows[199].corrected = true;
  expect(scoreFirstAttempt(rows).pass).toBe(false);
  for (const r of rows) r.matches = true;
  for (let i = 0; i < 10; i++) rows[i].elapsedMs++;
  expect(scoreFirstAttempt(rows)).toMatchObject({ total: 789, pass: false });
  rows[199].corrected = false;
  rows[12].questions = 1;
  expect(scoreFirstAttempt(rows).counts.watch).toBe(189);
  rows[1].id = rows[2].id;
  expect(() => scoreFirstAttempt(rows)).toThrow();
});

test("E2 uses paired medians, caps savings on failed controls and penalizes incomplete Fin tasks", () => {
  const rows = Array.from({ length: 30 }, (_, i) => tasks.map(task => ({
    participant: "p" + i, task, finFirst: i < 15, directMs: 110000, directWaitMs: 10000, directOK: true,
    finMs: 50000, finWaitMs: 10000, finOK: true,
  }))).flat();
  expect(scoreTimeSaved(rows)).toMatchObject({ pass: true, saved: 0.6, above40: 30, completed: 120 });
  for (const row of rows.slice(0, 24)) row.directOK = false;
  expect(scoreTimeSaved(rows)).toMatchObject({ pass: true, above40: 24 });
  for (const row of rows.slice(24, 28)) row.directOK = false;
  expect(scoreTimeSaved(rows)).toMatchObject({ pass: false, above40: 23 });
  for (const row of rows) row.directOK = true;
  for (const row of rows.slice(0, 6)) row.finOK = false;
  expect(scoreTimeSaved(rows)).toMatchObject({ pass: true, completed: 114 });
  rows[6].finMs = 300001;
  expect(scoreTimeSaved(rows)).toMatchObject({ pass: false, completed: 113 });
  expect(() => scoreTimeSaved(rows.slice(1))).toThrow();
  rows[0].directWaitMs = rows[0].directMs;
  expect(() => scoreTimeSaved(rows)).toThrow();
});
