// Score anonymized observations only. Collection and independent judging happen outside Fin.
import assert from "node:assert/strict";

const tasks = ["watch", "schedule", "call", "booking"];
type Row = Record<string, unknown>;
function group(rows: Row[], field: string, expected: string[], size: number) {
  assert.equal(rows.length, expected.length * size, "Incomplete sample");
  return expected.map(value => {
    const items = rows.filter(r => r[field] === value);
    assert.equal(items.length, size, "Wrong sample size for " + value);
    return items;
  });
}
function id(value: unknown) {
  assert(typeof value === "string" && value.trim().length > 0, "Missing study ID");
  return value.trim();
}
function time(value: unknown) {
  assert(typeof value === "number" && Number.isFinite(value) && value >= 0, "Invalid duration");
  return value;
}
function flag(value: unknown) {
  assert(typeof value === "boolean", "Missing observation");
  return value;
}

export function scoreFirstAttempt(rows: Row[]) {
  assert.equal(new Set(rows.map(r => id(r.id))).size, 800, "Need 800 unique trials");
  const completedMs: number[] = [];
  const counts = group(rows, "task", tasks, 200).map(items => {
    assert.equal(items.filter(r => r.width === 1440).length, 100);
    assert.equal(items.filter(r => r.width === 375).length, 100);
    for (const [kind, n] of [["ordinary", 100], ["informal", 50], ["missing", 50]]) {
      assert.equal(items.filter(r => r.kind === kind).length, n, "Wrong language mix");
    }
    return items.filter(r => {
      const ms = time(r.elapsedMs);
      const matches = flag(r.matches);
      const correction = flag(r.corrected);
      const questions = time(r.questions);
      assert(Number.isInteger(questions));
      const ok = matches && !correction && ms <= 120000 && questions <= (r.kind === "missing" ? 1 : 0);
      if (ok) completedMs.push(ms);
      return ok;
    }).length;
  });
  const total = counts.reduce((a, b) => a + b, 0);
  const completionByDeadline = [30, 60, 90, 120].map(seconds => {
    const completed = completedMs.filter(ms => ms <= seconds * 1000).length;
    return { seconds, completed, scheduled: rows.length, rate: completed / rows.length };
  });
  return { counts: Object.fromEntries(tasks.map((k, i) => [k, counts[i]])), total, rate: total / 800, completionByDeadline,
    pass: total >= 776 && counts.every(n => n >= 190) };
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const half = values.length / 2;
  return (values[half - 1] + values[half]) / 2;
}
function timing(row: Row, side: string) {
  const elapsed = time(row[side + "Ms"]);
  const wait = time(row[side + "WaitMs"]);
  assert(wait <= elapsed, "Wait longer than elapsed time");
  const ok = flag(row[side + "OK"]) && elapsed <= 300000;
  return { ok, elapsed: ok ? elapsed : 300000, active: ok ? elapsed - wait : 300000 };
}

export function scoreTimeSaved(rows: Row[]) {
  const ids = [...new Set(rows.map(r => id(r.participant)))];
  assert.equal(ids.length, 30, "Need 30 participants");
  const direct: number[] = [], fin: number[] = [];
  let completed = 0, finFirst = 0;
  const savings = group(rows, "participant", ids, 4).map(items => {
    const first = flag(items[0].finFirst);
    if (first) finFirst++;
    return median(group(items, "task", tasks, 1).map(([row]) => {
      assert.equal(row.finFirst, first, "Inconsistent task order");
      const a = timing(row, "direct"), b = timing(row, "fin");
      assert(a.active > 0 && b.elapsed > 0, "Invalid zero duration");
      direct.push(a.elapsed);
      fin.push(b.elapsed);
      if (b.ok) completed++;
      const saving = (a.active - b.active) / a.active;
      return a.ok ? saving : Math.min(0, saving);
    }));
  });
  assert.equal(finFirst, 15, "Expected 15 participants in each order");
  const saved = median(savings), above40 = savings.filter(x => x >= 0.4).length;
  const elapsedRatio = median(fin) / median(direct);
  return { saved, above40, completed, elapsedRatio,
    pass: saved >= 0.6 && above40 >= 24 && completed >= 114 && elapsedRatio <= 1 };
}

if (import.meta.main) {
  const [metric, input] = Bun.argv.slice(2);
  assert(input && ["E1", "E2"].includes(metric), "Usage: bun scripts/score-outcomes.ts E1|E2 observations.json");
  const rows = await Bun.file(input).json();
  assert(Array.isArray(rows));
  const result = metric === "E1" ? scoreFirstAttempt(rows) : scoreTimeSaved(rows);
  console.log(JSON.stringify({ metric, ...result }));
  if (!result.pass) process.exitCode = 1;
}
