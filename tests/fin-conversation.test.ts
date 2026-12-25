import { test, expect } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { createFinServer } from "../src/server";
import { conversationReference } from "../src/server/brain/conversation";
import { firstConflict, calendarFile } from "../src/shared/agenda";
import type { A2ASession, ChatMessage } from "../src/shared/types";
import { parseIcsEvents } from "../src/server/proactive/calendar";

test("the current request is separate from bounded, redacted conversational history", () => {
  const m: ChatMessage = { id: "one", role: "user", threadId: "home", createdAt: 1, content: "내 질문" };
  const messages = [
    m,
    { ...m, id: "two", content: "private", threadId: "other" },
    { ...m, id: "three", content: "secret" },
    { ...m, id: "four", content: "current" },
  ];
  const text = conversationReference(messages, "home", new Set(["four"]), (s) => s.replace("secret", "[mask]"));
  expect(text).toContain("내 질문");
  expect(text).toContain("[mask]");
  expect(text).not.toMatch(/private|secret|current/);
  expect(
    conversationReference(
      Array.from({ length: 100 }, (_, i) => ({ ...m, content: String(i).repeat(1800) })),
      "home",
      new Set(),
      (s) => s,
    ).length,
  ).toBeLessThan(6200);
});

test("a restarted conversation recalls local results, follow-up and user correction but never replays actions", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "talk-"));
  const make = () =>
    createFinServer({
      host: "127.0.0.1",
      port: 0,
      dataDir,
      startWatchers: false,
      startHeartbeat: false,
      startTelegram: false,
      mantaCustomBin: process.execPath,
    });
  const prev = process.env.FIN_DISABLE_MANTA;
  delete process.env.FIN_DISABLE_MANTA;
  let fin = make();
  try {
    const threadId = fin.agent.ensureThread("dialog").id;
    fin.db.upsertMessage({
      threadId,
      id: "past",
      role: "user",
      content: "을지로 한식집 주차 되는 곳 찾아줘",
      createdAt: 1,
    });
    fin.db.upsertMessage({
      threadId,
      id: "result",
      role: "assistant",
      content: "raw tool output",
      createdAt: 2,
      steps: [
        {
          id: "search",
          tool: "place_search",
          label: "검색",
          status: "done",
          places: {
            query: "을지로 한식",
            criteria: ["주차"],
            checkedAt: 2,
            total: 2,
            choices: ["바다", "나무"].map((name, i) => ({
              id: String(i),
              name,
              phone: "02-555-5555",
              address: "서울",
              category: "한식",
              reviews: 300 - i * 50,
            })),
          },
        },
      ],
    });
    await fin.stop();
    fin = make();
    const prompts: string[] = [];
    fin.manta.prompt = async (_, prompt, cb) => {
      prompts.push(prompt);
      expect(cb?.turn?.request).not.toContain("을지로");
      return "방문자 리뷰 수 차이는 50건이에요.";
    };
    await fin.agent.handleUserPrompt(threadId, "두 곳은 얼마나 차이 나?");
    await fin.agent.handleUserPrompt(threadId, "그것보다 조용한 데가 좋아.");
    await fin.agent.handleUserPrompt("other", "무슨 얘기를 했지?");
    expect(prompts[0]).toContain("주차");
    expect(prompts[0]).toMatch(/바다.*300.*나무.*250/);
    expect(prompts[0]).not.toMatch(/raw tool output|02-555/);
    expect(prompts[1]).toContain("50건");
    expect(prompts[1].match(/그것보다 조용한 데가 좋아/g)).toHaveLength(1);
    expect(prompts[2]).not.toMatch(/을지로|바다|50건/);
    expect(fin.db.listCalls()).toHaveLength(0);
    expect(fin.db.listApprovals()).toHaveLength(0);
  } finally {
    await fin.stop();
    rmSync(dataDir, { recursive: true, force: true });
    if (prev === undefined) delete process.env.FIN_DISABLE_MANTA;
    else process.env.FIN_DISABLE_MANTA = prev;
  }
});

test("confirmed meetings export Korean times safely and conflicts exclude adjoining events", () => {
  const meeting: A2ASession = {
    id: "a",
    peerId: "b",
    peerName: "민지",
    topic: "가족 식사\nATTENDEE:x",
    proposedSlot: "2030-11-10 19:00-21:00 KST",
    turns: [],
    status: "confirmed",
    createdAt: 1,
  };
  const file = calendarFile(meeting)!;
  expect(file).not.toContain("\r\nATTENDEE");
  expect(file).toContain("DTSTART:20301110T100000Z");
  expect(calendarFile({ ...meeting, status: "awaiting_approval" })).toBeUndefined();
  expect(calendarFile({ ...meeting, proposedSlot: "2030-02-30 18:00 KST" })).toBeUndefined();
  expect(calendarFile({ ...meeting, proposedSlot: "2030-11-10 19:00 KST" })).not.toContain("DTEND");
  const [a] = parseIcsEvents(file, Date.parse("2030-11-09"));
  expect(firstConflict([{ ...a, startMs: a.endMs, endMs: a.endMs + 1000 }, a], 1)).toBeUndefined();
  expect(firstConflict([{ ...a, startMs: a.endMs - 1800000 }, a], 1)?.minutes).toBe(30);
});

import { ActionTurn } from "../src/server/brain/action-turn";
test("asking about an appointment does not start another negotiation", () => {
  const question = new ActionTurn("아까 그 약속은 몇 시였지?", () => true);
  expect(question.discussion).toBe(true);
  expect(question.skills).toEqual([]);
  const request = new ActionTurn("민지랑 내일 저녁 7시 약속 조율해 줘", () => true);
  expect(request.discussion).toBe(false);
  expect(request.skills.map((s) => s.name)).toContain("schedule");
});
