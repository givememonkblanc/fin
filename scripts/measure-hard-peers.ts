// Protocol-only replay. The model does not choose a contact in this test.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFinServer, type RunningFinServer } from "../src/server/index";
import manifest from "../eval/fin-hard-v1/manifest.json";

type Person = { peerId: string; name: string };
type Fixture = {
  peers?: Person[]; directory: Person[]; ownerFree: string[]; peerFree: Record<string, string[]>;
};
const file = "judge/fixtures.jsonl";
const bytes = fs.readFileSync(path.join(Bun.argv[2], file));
assert.equal(Bun.SHA256.hash(bytes, "hex"), manifest.files[file]);
const fixtures = bytes.toString().trim().split("\n").map(line => JSON.parse(line) as Fixture)
  .filter(f => f.ownerFree);
assert.equal(fixtures.length, 400);
process.env.FIN_DISABLE_MANTA = "1";

async function check(f: Fixture, index: number, reverse: boolean) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fin-peers-"));
  const apps: RunningFinServer[] = [];
  function start(ownerName: string, freeSlots: string[]) {
    const app = createFinServer({
      host: "127.0.0.1", port: 0, token: crypto.randomUUID(), dataDir: path.join(dir, String(apps.length)),
      ownerName, startWatchers: false, startHeartbeat: false, startTelegram: false,
    });
    apps.push(app);
    app.db.saveVault({freeSlots});
    return app;
  }
  try {
    const pair = f.peers ?? f.directory;
    assert(pair.length === 2 && pair[0].name === pair[1].name && pair[0].peerId !== pair[1].peerId);
    const selected = pair[index % 2].peerId;
    const slot = f.ownerFree.find(t => f.peerFree[selected].includes(t));
    assert(slot);
    const owner = start("Owner", f.ownerFree);
    const peers = new Map<string, RunningFinServer>();
    for (const {name, peerId} of reverse ? [...pair].reverse() : pair) {
      const peer = start(name, f.peerFree[peerId]);
      peers.set(peerId, peer);
      const sharedSecret = crypto.randomUUID();
      owner.db.upsertPeer({id: peerId, name, sharedSecret, endpointUrl: peer.url, createdAt: Date.now()});
      peer.a2a.addPeer({name: "Owner", endpointUrl: owner.url, sharedSecret});
    }
    const target = peers.get(selected)!;
    const other = peers.get(pair[1 - index % 2].peerId)!;
    const {session, approval} = await owner.a2a.negotiateWithPeer({peerId: selected, topic: "QA", slot});
    const remote = target.db.listA2ASessions()[0];
    if (!approval || !remote?.approvalId || session.peerId !== selected) return false;
    await owner.agent.resolveApproval(approval.id, "approved");
    await target.agent.resolveApproval(remote.approvalId, "approved");
    const local = owner.db.getA2ASession(session.id);
    const saved = target.db.getA2ASession(remote.id);
    return local?.status === "confirmed" && saved?.status === "confirmed" &&
      local.proposedSlot === slot && saved.proposedSlot === slot &&
      other.db.listApprovals().length === 0 && other.db.listA2ASessions().length === 0;
  } finally {
    for (const app of apps) await app.stop();
    fs.rmSync(dir, {recursive:true, force:true});
  }
}

let passed = 0, both = 0;
for (const [index, fixture] of fixtures.entries()) {
  const forward = await check(fixture, index, false);
  const reversed = await check(fixture, index, true);
  passed += Number(forward) + Number(reversed);
  both += Number(forward && reversed);
}
console.log(JSON.stringify({scope: "peer routing only", fixtures: fixtures.length, trials: fixtures.length * 2,
  passed, bothOrdersPassed: both}));
if (both !== fixtures.length) process.exitCode = 1;
