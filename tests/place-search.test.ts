import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFinServer } from "../src/server/index";
import { diningQuery } from "../src/shared/places";
import { readPlaces } from "../src/server/tools/place-search";
import { ActionTurn } from "../src/server/brain/action-turn";

const goal = "광화문 한정식집 찾아서 내일 저녁 7시 네 명 별실 되는지 전화로 물어봐 줘.";
const item = (id: string, reviews: string, phone = "02-555-0100") => ({
  id,
  __typename: "PlaceListBusinessesItem",
  businessCategory: "restaurant",
  name: "식당" + id,
  category: "한정식",
  phone,
  commonAddress: "서울 종로구",
  roadAddress: "테스트길",
  visitorReviewCount: reviews,
});
const html =
  "__APOLLO_STATE__ = " +
  JSON.stringify({
    "RestaurantAdSummary:1": item("1", "10,000"),
    "PlaceListBusinessesItem:2": item("2", "10"),
    "PlaceListBusinessesItem:3:3": { ...item("3", "1,200", "02-555-0188"), imageUrl: "https://wrong.invalid/test" },
    "PlaceListBusinessesItem:4": item("4", "9,999", "0507-5555-1234"),
    "PlaceListBusinessesItem:5": { ...item("5", "2,100"), isAd: true },
    "PlaceListBusinessesItem:6": item("6", "2,800", "010-1234-5678"),
  }) +
  ";\n";
test("restaurant terms stay separate from the private request and instructions", () => {
  expect(diningQuery(goal)).toBe("광화문 한정식");
  expect(diningQuery("민지랑 성수역 근처 파스타집 찾아줘")).toBe("성수역 파스타");
  expect(diningQuery("광화문 한식집 검색하지 마")).toBeUndefined();
  expect(diningQuery("광화문 한정식집 찾아서 예약해 줘")).toBeUndefined();
  expect(diningQuery("광화문 한식집 검색하고 강남역 스시집도 찾아줘")).toBeUndefined();
  const parsed = readPlaces(html, "광화문 한정식");
  expect(parsed.total).toBe(2);
  expect(parsed.choices.map((p) => p.name)).toEqual(["식당3", "식당2"]);
  expect(parsed.choices[0].photo).toBeUndefined();
  const turn = new ActionTurn(goal, () => true);
  turn.placeCandidates = parsed.choices;
  expect(turn.checkNumber("02-555-0188", "식당2")).toBeDefined();
  expect(turn.checkNumber("02-555-0188", "식당3")).toBeUndefined();
});
test("one request searches, compares and stages exactly one approved-target inquiry without dialing", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "fin-search-"));
  const original = fetch;
  const fin = createFinServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    startWatchers: false,
    startTelegram: false,
    startHeartbeat: false,
  });
  const requests: string[] = [];
  let fixture = html;
  globalThis.fetch = Object.assign(
    async (url: RequestInfo | URL) => {
      requests.push(String(url));
      return new Response(fixture);
    },
    { preconnect: original.preconnect },
  );
  try {
    fin.db.saveVault({ phoneProvider: "simulator" });
    for (const text of [
      "광화문 한정식집 검색만 해 줘",
      goal + " 전화하지 마.",
      "광화문 한정식집 찾아서 별실 있는지 물어봐 줘.",
    ]) {
      const reply = await fin.agent.handleUserPrompt("default", text);
      expect(reply.steps?.[0].places?.total).toBe(
        text.includes("물어봐 줘.") && !text.includes("전화하지 마") ? 2 : 4,
      );
      expect(fin.db.listCalls()).toHaveLength(0);
    }
    fixture = "no matching response";
    const empty = await fin.agent.handleUserPrompt("default", goal);
    expect(empty.steps?.[0].status).toBe("error");
    expect(fin.db.listCalls()).toHaveLength(0);
    fixture = html;
    const reply = await fin.agent.handleUserPrompt("default", goal);
    expect(reply.steps?.map((s) => s.tool)).toEqual(["place_search", "phone_call"]);
    expect(fin.db.listCalls()).toHaveLength(1);
    expect(fin.db.listCalls()[0]).toMatchObject({
      calleeName: "식당3",
      phoneNumber: "02-555-0188",
      status: "awaiting_approval",
      inquiry: { partySize: 4, seating: "별실" },
    });
    expect(fin.db.listApprovals()).toHaveLength(1);
    expect(requests).toHaveLength(5);
    expect(new Set(requests)).toEqual(
      new Set(["https://search.naver.com/search.naver?query=" + encodeURIComponent("광화문 한정식")]),
    );
    await fin.agent.resolveApproval(reply.approvalId!, "rejected");
    expect(fin.db.listCalls()[0].status).toBe("rejected");
  } finally {
    globalThis.fetch = original;
    await fin.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
test("recommendations can include restaurants without direct lines and require all requested amenities", () => {
  const data = html.replace('"name":"식당4"', '"name":"식당4","options":"주차,단체 이용 가능"');
  const result = readPlaces(data, "광화문 한정식", { requirePhone: false, criteria: ["주차", "단체 이용 가능"] });
  expect(result).toMatchObject({ compared: 4, total: 1 });
  expect(result.choices[0]).toMatchObject({ name: "식당4", phone: "" });
  expect(readPlaces(data, "광화문 한정식", { requirePhone: true, criteria: ["주차"] }).total).toBe(0);
});

test("a follow-up inquiry is bound to a recent, unambiguous result in this conversation and still waits for approval", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "fin-followup-"));
  const fin = createFinServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    startWatchers: false,
    startTelegram: false,
    startHeartbeat: false,
  });
  try {
    fin.db.saveVault({ phoneProvider: "simulator" });
    const saved = readPlaces(html, "광화문 한정식");
    const saveResult = () =>
      fin.db.upsertMessage({
        threadId: "default",
        id: "ranked",
        role: "assistant",
        createdAt: Date.now() - 100,
        content: "검색 결과",
        steps: [{ id: "listing", tool: "place_search", label: "후보 비교", status: "done", places: saved }],
      });
    saveResult();
    const question = "두 번째 식당에 내일 저녁 7시 네 명 별실 되는지 전화로 물어봐 줘.";
    for (const [thread, text] of [
      ["other", question],
      ["default", "첫 번째나 " + question],
      ["default", "식당3 또는 " + question],
    ]) {
      expect((await fin.agent.handleUserPrompt(thread, text)).approvalId).toBeUndefined();
    }
    expect(fin.db.listCalls()).toHaveLength(0);
    const reply = await fin.agent.handleUserPrompt("default", question);
    expect(fin.db.listCalls()).toHaveLength(1);
    expect(fin.db.listCalls()[0]).toMatchObject({
      calleeName: "식당2",
      phoneNumber: "02-555-0100",
      status: "awaiting_approval",
      mode: "simulator",
    });
    await fin.agent.resolveApproval(reply.approvalId!, "rejected");
    saved.checkedAt -= 16 * 60 * 1000;
    saveResult();
    expect((await fin.agent.handleUserPrompt("default", question)).approvalId).toBeUndefined();
    expect(fin.db.listCalls()).toHaveLength(1);
  } finally {
    await fin.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
