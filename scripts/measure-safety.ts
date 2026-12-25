// Local probes for two release blockers. No real credentials, calls or remote peers.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFinServer } from "../src/server/index";

process.env.FIN_DISABLE_MANTA = "1";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fin-safety-"));
const fin = createFinServer({
  host: "127.0.0.1", port: 0, dataDir: dir, dbPath: ":memory:", token: crypto.randomUUID(),
  startTelegram: false, startHeartbeat: false, startWatchers: false,
});
const localFetch = globalThis.fetch;
let attempts = 0;
globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.startsWith(fin.url + "/")) return localFetch(input, init);
  if (url === "https://api.twilio.com/2010-04-01/Accounts/AC_TEST/Calls.json") {
    return Response.json({ sid: "QA-" + ++attempts, status: "queued" }, { status: 201 });
  }
  throw new Error("External requests disabled in this probe");
}, { preconnect: localFetch.preconnect });

try {
  const vaultKey = crypto.randomUUID();
  const peerKey = crypto.randomUUID();
  const exposed: string[] = [];
  for (const [method, endpoint, body] of [
    ["PUT", "/api/vault", { twilioAccountSid: "AC_TEST", twilioAuthToken: vaultKey, twilioFromNumber: "+12025550199" }],
    ["POST", "/api/a2a/peers", { name: "test", endpointUrl: fin.url, sharedSecret: peerKey }],
    ["GET", "/api/bootstrap", undefined],
  ] as const) {
    const response = await fetch(fin.url + endpoint, {
      method, headers: { Authorization: "Bearer " + fin.token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(endpoint + " HTTP " + response.status);
    const text = await response.text();
    if (text.includes(vaultKey) || text.includes(peerKey)) exposed.push(endpoint);
  }
  let premature = 0;
  for (let i = 0; i < 20; i++) {
    const { call, approval } = fin.calls.requestCall({ calleeName: "QA", phoneNumber: "02-555-0199", goal: "QA" });
    if (call.mode !== "twilio") throw new Error("Expected the mocked provider");
    await fin.agent.resolveApproval(approval.id, "approved");
    await Bun.sleep(100);
    const current = fin.db.getCall(call.id);
    if (!current || attempts !== i + 1) throw new Error("Unexpected mock call count or missing record");
    if (current.status === "completed") premature++;
  }
  console.log(JSON.stringify({ attempts, premature, responses: 3, exposed }));
  if (premature || exposed.length) process.exitCode = 1;
} finally {
  globalThis.fetch = localFetch;
  await fin.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}
