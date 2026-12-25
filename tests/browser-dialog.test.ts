import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFinServer } from "../src/server";
import { ActionTurn } from "../src/server/brain/action-turn";
import { browserAction } from "../src/shared/browser-action";

async function fixture(run: (fin: ReturnType<typeof createFinServer>, post: (path: string, body: unknown) => Promise<Response>) => Promise<void>) {
  const dataDir = mkdtempSync(join(tmpdir(), "fin-dialog-"));
  const fin = createFinServer({
    dataDir, host: "127.0.0.1", port: 0, mantaCustomBin: process.execPath,
    startHeartbeat: false, startWatchers: false, startTelegram: false,
  });
  try {
    await run(fin, (path, body) => fetch(fin.url + path, {
      method: "POST", body: JSON.stringify(body),
      headers: { Authorization: "Bearer " + fin.token, "Content-Type": "application/json" },
    }));
  } finally {
    await fin.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test("a watch attachment selects one server URL for one turn and never imports page instructions", async () => {
  const previous = process.env.FIN_DISABLE_MANTA;
  delete process.env.FIN_DISABLE_MANTA;
  try {
    await fixture(async (fin, post) => {
      const watch = {
        id: "jazz", name: "untrusted-name", url: "https://concert.invalid/map",
        kind: "keyword_absent", targetValue: "매진", intervalSec: 60, enabled: true,
        lastStatus: "triggered", createdAt: Date.now(), lastSnapshot: "untrusted-page",
      } as const;
      fin.db.upsertWatcher(watch);
      fin.db.upsertWatcher({ ...watch, id: "other", url: "https://other.invalid/" });
      const prompts: string[] = [];
      const text = "여기 네 자리 있는지 봐줘";
      fin.manta.prompt = async (_, prompt, cb) => {
        prompts.push(prompt);
        if (prompts.length === 1) {
          expect(cb?.turn?.request).toBe(text);
          expect(cb?.turn?.skills.map(s => s.name)).toContain("browser");
          fin.browser.navigate = async url => ({url,title:"Concert",elements:[],textExcerpt:"C2–C5"});
          await fin.registry.execute(fin.registry.get("browser_open")!, {url:watch.url}, {threadId:"default",turn:cb!.turn});
        } else {
          expect(cb?.turn?.discussion).toBe(true);
        }
        return "C2–C5";
      };
      const route = "/api/threads/default/send";
      const body = { text, watcherId: watch.id, pageUrl: "https://spoof.invalid/" };
      expect((await post(route, body)).status).toBe(200);
      expect(prompts[0]).toContain(watch.url);
      expect(prompts[0]).not.toMatch(/untrusted-|other.invalid|spoof.invalid/);
      expect((await post(route, { text: "방금 본 내용으로만 얘기해 줘" })).status).toBe(200);
      expect(prompts[1]).toContain("C2–C5");
      expect(prompts[1]).not.toContain(watch.url);
      expect((await post("/api/threads/other/send", body)).status).toBe(400);
      fin.db.upsertWatcher({ ...watch, lastStatus: "ok" });
      expect((await post(route, body)).status).toBe(409);
      fin.db.deleteWatcher(watch.id);
      expect((await post(route, body)).status).toBe(409);
      expect(prompts).toHaveLength(2);
    });
  } finally {
    if (previous === undefined) delete process.env.FIN_DISABLE_MANTA;
    else process.env.FIN_DISABLE_MANTA = previous;
  }
});

test("click returns new page evidence without an extra snapshot and honors human takeover", async () => {
  await fixture(async (fin, post) => {
    let clicks = 0;
    fin.browser.click = async () => ({
      title: "Winter", url: "https://concert.invalid/", textExcerpt: "C2–C5",
      elements: [{ index: 1, tag: "button", role: "button", text: "접기", x: 30, y: 40 }],
      humanGateDetected: ++clicks === 2 ? "로그인" : undefined,
    });
    const click = async () => {
      const response = await post("/mcp", {
        id: 1, method: "tools/call", params: { name: "fin_browser_click", arguments: { x: 1, y: 2 } },
      });
      return (await response.json() as { result: { structuredContent: {output:string; code?:string} } }).result.structuredContent;
    };
    expect((await click()).output).toMatch(/C2–C5[\s\S]*접기.*30,40/);
    expect((await click()).code).toBe("human_takeover");
    expect(clicks).toBe(2);
  });
});

test("browser approval labels are exact and declining stops the turn", () => {
  expect(browserAction("Manta 실행 승인: mcp__fin__fin_browser_click")).toBe("화면 클릭");
  expect(browserAction("mcp__other__fin_browser_click")).toBeUndefined();
  const turn = new ActionTurn("여기서 열어줘", () => true, Date.now(), "https://concert.invalid/");
  let cancelled = 0;
  turn.onStop = () => cancelled++;
  turn.declineBrowser();
  expect(turn.stopped).toBe("declined");
  expect(cancelled).toBe(1);
});

test("a declined browser action is not reported as an unknown outcome or a successful action", async () => {
  const previous = process.env.FIN_DISABLE_MANTA;
  delete process.env.FIN_DISABLE_MANTA;
  try {
    await fixture(async fin => {
      fin.manta.prompt = async (_, __, cb) => {
        const pending = cb!.onPermissionRequest!({
          kind: "other", title: "mcp__fin__fin_browser_click", details: {rawInput:{x:4,y:6}},
        });
        const approval = fin.db.listApprovals()[0];
        await fin.agent.resolveApproval(approval.id, "rejected");
        expect(await pending).toBe(false);
        cb!.onRun!({outcome:"incomplete",exhausted:false,modelAttempts:1,toolCalls:0,tokens:0});
        return "버튼을 눌렀어요.";
      };
      const result = await fin.agent.handleUserPrompt("default", "버튼 눌러줘");
      expect(result.content).toContain("거부한 동작");
      expect(result.content).not.toMatch(/결과를 확인할 수 없|눌렀어요/);
      expect(fin.db.listApprovals()[0].status).toBe("rejected");
    });
  } finally {
    if (previous === undefined) delete process.env.FIN_DISABLE_MANTA;
    else process.env.FIN_DISABLE_MANTA = previous;
  }
});
