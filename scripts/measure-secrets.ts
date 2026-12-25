// K2. Capture both output streams of the server process without saving any raw secrets.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFinServer } from "../src/server/index";

if (Bun.argv.at(-1) !== "--worker") {
  const keys = Array.from({ length: 4 }, () => crypto.randomUUID());
  const worker = Bun.spawn([process.execPath, import.meta.path, "--worker"], {
    env: { ...process.env, FIN_DISABLE_MANTA: "1", QA_KEYS: JSON.stringify(keys), FIN_A2A_SECRET: "" },
    stdout: "pipe", stderr: "pipe",
  });
  const [out, err, exit] = await Promise.all([
    new Response(worker.stdout).text(), new Response(worker.stderr).text(), worker.exited,
  ]);
  const result = out.split("\n").find(line => line.startsWith("RESULT "));
  if (exit || !result || !out.includes("stdout-ready") || !err.includes("stderr-ready")) {
    throw new Error("Incomplete probe. Check the isolated worker and local WebSocket.");
  }
  const report = JSON.parse(result.slice(7));
  if (keys.some(k => out.includes(k) || err.includes(k)) && !report.exposed.includes("logs")) {
    report.exposed.push("logs");
  }
  console.log(JSON.stringify(report));
  if (report.exposed.length || report.checks.length !== 6 || !report.checks.every(Boolean)) process.exitCode = 1;
} else {
  const keys: string[] = JSON.parse(process.env.QA_KEYS!);
  const [vault, peer, newVault, newPeer] = keys;
  const exposed = new Set<string>();
  const inspect = (scope: string, value: string) => {
    if (keys.some(k => value.includes(k))) exposed.add(scope);
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fin-k2-"));
  const fin = createFinServer({ host: "127.0.0.1", dataDir: dir, port: 0, dbPath: ":memory:",
    token: crypto.randomUUID(), startHeartbeat: false, startWatchers: false, startTelegram: false });
  const local = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = Object.assign(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url) !== "https://api.twilio.com/2010-04-01/Accounts/TEST/Calls.json") {
      throw new Error("Unexpected external request");
    }
    sent.push(new Headers(init?.headers).get("Authorization") || "");
    return Response.json({ sid: "QA-" + sent.length, status: "busy" });
  }, { preconnect: local.preconnect });
  const ws = new WebSocket(fin.url.replace("http:", "ws:") + "/ws?token=" + fin.token);
  let events = 0;
  ws.onmessage = e => {
    inspect("events", String(e.data));
    if (JSON.parse(String(e.data)).type === "state_changed") events++;
  };
  try {
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("WebSocket failed"));
    });
    console.log("stdout-ready");
    console.error("stderr-ready");
    fin.db.insertAudit({ id: "probe", threadId: "default", tool: "probe", risk: "safe",
      tainted: false, decision: "allow", reason: "audit-ready", ts: Date.now() });
    const api = async (endpoint: string, method: string, body?: object) => {
      const r = await local(fin.url + "/api/" + endpoint, { method, headers: { Authorization: "Bearer " + fin.token },
        body: JSON.stringify(body) });
      if (!r.ok) throw new Error("Probe request failed " + r.status);
      const output = await r.text();
      inspect(endpoint.split("/")[0], output);
      return JSON.parse(output);
    };
    const authenticate = async (key: string) => {
      const r = await local(fin.url + "/api/a2a/negotiate", {
        method: "POST", headers: { "x-fin-a2a-secret": key },
        body: JSON.stringify({ fromName: "QA", topic: "QA", proposedSlots: [], preferredCuisines: [] }),
      });
      await r.text();
      return r.status;
    };
    const dial = async (key?: string) => {
      const before = sent.length;
      const { call, approval } = fin.calls.requestCall({ calleeName: "QA", phoneNumber: "02-555-0199", goal: "QA" });
      if (!key) {
        await fin.agent.resolveApproval(approval.id, "rejected");
        return call.mode === "simulator" && sent.length === before;
      }
      await fin.agent.resolveApproval(approval.id, "approved");
      return sent.length === before + 1 && sent[before] === "Basic " + Buffer.from("TEST:" + key).toString("base64");
    };
    await api("vault", "PUT", { twilioAccountSid: "TEST", twilioAuthToken: vault, twilioFromNumber: "+12025550199" });
    const { peer: saved } = await api("a2a/peers", "POST", { name: "QA", sharedSecret: peer, endpointUrl: fin.url });
    await api("bootstrap", "GET");
    await api("vault", "PUT", { ownerName: "QA user" });
    const checks = [await dial(vault), await authenticate(peer) === 200];
    await api("vault", "PUT", { twilioAuthToken: newVault });
    await api("a2a/peers/" + saved.id, "PUT", { sharedSecret: newPeer });
    checks.push(await dial(newVault), await authenticate(peer) === 401 && await authenticate(newPeer) === 200);
    await api("vault", "PUT", { twilioAuthToken: "" });
    await api("a2a/peers/" + saved.id, "DELETE");
    checks.push(await dial(), await authenticate(peer) === 401 && await authenticate(newPeer) === 401);
    await Bun.sleep(5000);
    const audit = JSON.stringify(fin.db.listAudit(1000));
    if (!audit.includes("audit-ready") || events < 2 || ws.readyState !== WebSocket.OPEN) throw new Error("Collector failed");
    inspect("logs", audit);
    console.log("RESULT " + JSON.stringify({ paths: ["vault", "a2a", "bootstrap", "events", "logs"],
      exposed: [...exposed], checks, stateEvents: events }));
  } finally {
    ws.close();
    await fin.stop();
    globalThis.fetch = local;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
