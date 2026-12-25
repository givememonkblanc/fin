import { expect, test } from "bun:test";
import { developmentCases, score } from "../scripts/score-skill-routing";
import { routeSkills, selectSkills } from "../src/server/skills/catalog";

test("the public routing suite covers seven skills, abstentions and combinations", () => {
  const rows = developmentCases();
  const result = score(rows);
  expect(result.total).toBe(100);
  expect(result.negatives).toBe(20);
  expect(result.falseActivations).toBe(0);
  expect(result.multi).toBe(10);
  expect(result.multiExact).toBe(result.multi);
  expect(result.counts.every(row => row.tp >= 10)).toBe(true);
  for (const row of rows) {
    expect(selectSkills(row.request).map(s => s.name).sort(), row.request).toEqual([...row.expected].sort());
  }
});

test("exact match penalizes extra and missing predictions even if one label is correct", () => {
  const rows = [
    {request:"내 PC 이름을 기억해", expected:["device" as const]},
    {request:"전화해", expected:[]},
    {request:"연결된 기기", expected:["device" as const, "memory" as const]},
    {request:"안녕", expected:[]},
  ];
  const result = score(rows);
  expect(result.exact).toBe(1);
  expect(result.multiExact).toBe(0);
  expect(result.falseActivations).toBe(1);
  expect(result.macroF1).toBe(0.5);
  expect(result.counts.find(c => c.name === "device")).toMatchObject({exact:0, tp:2, fp:0, fn:0});
  expect(result.counts.find(c => c.name === "memory")).toMatchObject({exact:0, tp:0, fp:1, fn:1});
});

test("watch continuation requires a linked reservation, independent of other booking paths", () => {
  expect(routeSkills("https://t.invalid 감시하다 취소표 뜨면 수진과 약속 잡고 예약해").bookingWatch).toBe(true);
  for (const text of ["확정된 약속으로 예약 전화해", "취소표 뜨면 알려줘", "감시하고 예약은 하지 마",
    "https://t.invalid/watch/book 에서 ‘예약 전화’가 뜨면 알려줘", "감시해. ‘예약해’라는 문구만 찾아줘"]) {
    expect(routeSkills(text).bookingWatch, text).toBe(false);
  }
});
