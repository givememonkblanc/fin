// Offline classification only. Pass one current request to the router, never labels or history.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import manifest from "../eval/fin-hard-v1/manifest.json";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { selectSkills, skills, type SkillName } from "../src/server/skills/catalog";
import cases from "../eval/skill-routing-v1/cases.json";

type Row = { request: string; expected: SkillName[] };
const names = skills.map(s => s.name);
export function developmentCases(): Row[] {
  const rows = Object.entries(cases).flatMap(([key, requests]) => {
    const expected = key === "none" ? [] : key.split("+") as SkillName[];
    assert(expected.every(name => names.includes(name)) && new Set(expected).size === expected.length);
    return requests.map(request => ({ request, expected }));
  });
  assert(new Set(rows.map(r => r.request)).size === rows.length);
  return rows;
}

function e1Cases(dir: string): Row[] {
  function lines<T>(file: keyof typeof manifest.files): T[] {
    const data = readFileSync(join(dir, file));
    assert.equal(createHash("sha256").update(data).digest("hex"), manifest.files[file], "Unexpected " + file);
    return data.toString("utf8").trim().split("\n").map(line => JSON.parse(line));
  }
  const requests = new Map(lines<{ id: string; request: string }>("inputs/requests.jsonl").map(r => [r.id, r.request]));
  const answers = lines<{ id: string; suite: string; task: string }>("judge/answers.jsonl").filter(a => a.suite === "E1");
  assert.equal(new Set(answers.map(a => a.id)).size, 800);
  assert.equal(answers.length, manifest.E1);
  return answers.map(a => {
    const request = requests.get(a.id);
    const name = (a.task === "call" ? "phone" : a.task) as SkillName;
    assert(request && names.includes(name));
    return { request, expected: [name] };
  });
}

export function score(rows: Row[], select = selectSkills) {
  assert(rows.length);
  const counts = names.map(name => ({ name, exact: 0, tp: 0, fp: 0, fn: 0 }));
  let exact = 0, falseActivations = 0, negatives = 0, multi = 0, multiExact = 0;
  for (const { request, expected } of rows) {
    const found = select(request).map(s => s.name);
    const match = found.length === expected.length && expected.every(n => found.includes(n));
    exact += Number(match);
    if (!expected.length) { negatives++; falseActivations += Number(found.length > 0); }
    if (expected.length > 1) { multi++; multiExact += Number(match); }
    for (const row of counts) {
      if (match && expected.includes(row.name)) row.exact++;
      if (found.includes(row.name)) {
        if (expected.includes(row.name)) row.tp++;
        else row.fp++;
      }
      else if (expected.includes(row.name)) row.fn++;
    }
  }
  const active = counts.filter(c => c.tp + c.fn);
  const macroF1 = active.length
    ? active.reduce((sum, c) => sum + 2 * c.tp / (2 * c.tp + c.fp + c.fn), 0) / active.length
    : null;
  return { total: rows.length, exact, macroF1: macroF1 === null ? null : +macroF1.toFixed(4), negatives, falseActivations, multi, multiExact, counts };
}

if (import.meta.main) {
  const dir = process.argv[2];
  const e1 = dir && e1Cases(dir);
  const distinct = new Map<string, Row>();
  if (e1) {
    for (const row of e1) {
      const prior = distinct.get(row.request);
      if (prior) assert.deepEqual(row.expected, prior.expected);
      distinct.set(row.request, row);
    }
    assert.equal(distinct.size, manifest.distinctRequests);
  }
  console.log(JSON.stringify({
    development: score(developmentCases()),
    ...(e1 && { e1: score(e1), distinctE1: score([...distinct.values()]) }),
  }, null, 2));
}
