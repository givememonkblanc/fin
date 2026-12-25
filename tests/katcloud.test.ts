import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFinServer } from "../src/server/index";
import { extractVaultSecrets } from "../src/server/security/sentinel";

const phone = { calleeName: "테스트", phoneNumber: "02-555-0199", goal: "영업시간 문의" };
const config = {
  phoneProvider: "katcloud",
  katApiKey: crypto.randomUUID(),
  katGroupId: "123",
  katChannelId: "302",
  katAgentId: "29",
  katGoalField: "purpose",
} as const;
const setup = () => {
  const dataDir = mkdtempSync(join(tmpdir(), "fin-kat-"));
  const fin = createFinServer({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    startWatchers: false,
    startHeartbeat: false,
    startTelegram: false,
  });
  const original = globalThis.fetch;
  const request = (path: string, body?: object, method = body ? "PUT" : "GET") =>
    original(fin.url + "/api/" + path, {
      method,
      headers: { Authorization: "Bearer " + fin.token },
      body: body ? JSON.stringify(body) : undefined,
    });
  const close = async () => {
    globalThis.fetch = original;
    await fin.stop();
    rmSync(dataDir, { recursive: true, force: true });
  };
  return { fin, request, close, dataDir };
};

test("KAT settings require explicit activation and stay out of bootstrap, approval and messages", async () => {
  const { fin, request, close } = setup();
  try {
    expect((await request("vault", { phoneProvider: "katcloud" })).status).toBe(400);
    expect((await request("vault", { ...config, katGroupId: "../" })).status).toBe(400);
    const saved = await request("vault", config);
    expect(saved.ok).toBe(true);
    expect(await saved.text()).not.toContain(config.katApiKey);
    expect(extractVaultSecrets(fin.db.getVault()).KATCLOUD_API_KEY).toBe(config.katApiKey);
    const { call, approval } = fin.calls.requestCall(phone);
    expect(call.mode).toBe("katcloud");
    expect(approval.summary).toContain("실제 전화 · KAT Cloud");
    expect(await (await request("bootstrap")).text()).not.toContain(config.katApiKey);
    let sent = false;
    globalThis.fetch = Object.assign(
      async () => {
        sent = true;
        throw Error();
      },
      { preconnect: globalThis.fetch.preconnect },
    );
    fin.db.saveVault({ katChannelId: "301" });
    fin.db.saveVault(config);
    expect((await fin.agent.resolveApproval(approval.id, "approved")).status).toBe("rejected");
    expect(sent).toBe(false);
    expect((await request("vault", { phoneProvider: "simulator", katApiKey: "" })).ok).toBe(true);
    expect(fin.db.getVault().katApiKey).toBe("");
  } finally {
    await close();
  }
});

test("KAT outbound sends the approved goal once and waits for carrier termination", async () => {
  const { fin, request, close } = setup();
  const id = crypto.randomUUID();
  const seen: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      seen.push({ url, init });
      return Response.json(
        {
          code: "0",
          result: {
            requestId: id,
            destination: "025550199",
            agentId: 29,
            callerChannelId: 302,
            status: url.endsWith("termination") ? "CANCELED" : "RINGING",
          },
        },
        { status: 202 },
      );
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  try {
    fin.db.saveVault(config);
    const { call, approval } = fin.calls.requestCall(phone);
    expect(seen).toHaveLength(0);
    await fin.agent.resolveApproval(approval.id, "approved");
    await fin.agent.resolveApproval(approval.id, "approved");
    await Bun.sleep(20);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe("https://api.katcloud.kr/group/123/ai-outbound/calls");
    const headers = new Headers(seen[0].init.headers);
    expect(headers.get("Idempotency-Key")).toBe(call.id);
    expect(headers.get("x-api-key")).toBe(config.katApiKey);
    expect(JSON.parse(String(seen[0].init.body))).toEqual({
      agentId: 29,
      callerChannelId: 302,
      destination: phone.phoneNumber,
      inputs: { purpose: phone.goal },
    });
    expect(fin.db.getCall(call.id)?.providerSid).toBe(id);
    expect((await request("calls/" + call.id + "/hangup", {}, "POST")).ok).toBe(true);
    expect(seen[1].url).toBe(seen[0].url + "/" + id + "/termination");
    expect(fin.db.getCall(call.id)?.status).toBe("canceled");
  } finally {
    await close();
  }
});

test("hanging up stops the simulator before any later line or success summary", async () => {
  const { fin, close } = setup();
  try {
    const { call, approval } = fin.calls.requestCall(phone);
    await fin.agent.resolveApproval(approval.id, "approved");
    await fin.calls.hangup(call.id);
    await Bun.sleep(100);
    expect(fin.db.getCall(call.id)?.status).toBe("canceled");
    expect(fin.db.getCall(call.id)?.summary).not.toContain("완료");
  } finally {
    await close();
  }
});

test("KAT environment keys are masked, locked and never copied to stored Vault settings", async () => {
  const previous = process.env.KATCLOUD_API_KEY;
  const secret = crypto.randomUUID();
  process.env.KATCLOUD_API_KEY = secret;
  const { fin, request, close, dataDir } = setup();
  try {
    const response = await request("vault", { ownerName: "테스트" });
    const data = (await response.json()) as { vault: { katEnv: string[]; configured: { katApiKey: boolean } } };
    expect(data.vault.katEnv).toContain("katApiKey");
    expect(data.vault.configured.katApiKey).toBe(true);
    expect(JSON.stringify(data)).not.toContain(secret);
    expect((await request("vault", { katApiKey: "another" })).status).toBe(400);
    expect(fin.db.getVault().katApiKey).toBe(secret);
    const { Database } = await import("bun:sqlite");
    const db = new Database(join(dataDir, "fin.db"), { readonly: true });
    try {
      expect(JSON.stringify(db.query("SELECT value FROM kv WHERE key='vault'").get())).not.toContain(secret);
    } finally {
      db.close();
    }
  } finally {
    if (previous === undefined) delete process.env.KATCLOUD_API_KEY;
    else process.env.KATCLOUD_API_KEY = previous;
    await close();
  }
});
