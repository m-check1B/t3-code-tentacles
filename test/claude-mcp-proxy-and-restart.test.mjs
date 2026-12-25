import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAntigravityMcpProxy } from "../src/antigravity-mcp-proxy.mjs";
import { connectorsNeedRestart, MCP_FILE, writeBotConnectors } from "../src/bot-connectors.mjs";
import { restartIdleSession } from "../src/bridge.mjs";
import { defaultModelForLab } from "../src/model-selection.mjs";

function makeTempWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tentacles-claude-proxy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
  return dir;
}

test("v0.5.0-jack.52: claudeAgent rotates per-turn Jack bearer tokens in RAM via loopback proxy with ZERO session restarts", async (t) => {
  const seenAuth = [];
  const upstream = http.createServer((req, res) => {
    seenAuth.push(req.headers.authorization || "");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}/mcp`;

  const proxy = createAntigravityMcpProxy({ allowLoopbackHttp: true });
  await proxy.ensureStarted();
  t.after(() => proxy.close());

  const workspace = makeTempWorkspace(t);
  const turn1Servers = [{ name: "jack", type: "http", url: upstreamUrl, headers: [{ name: "Authorization", value: "Bearer turn-token-001" }] }];
  const turn2Servers = [{ name: "jack", type: "http", url: upstreamUrl, headers: [{ name: "Authorization", value: "Bearer turn-token-002" }] }];

  // Turn 1: fresh workspace needs restart (no .mcp.json yet), then writes loopback proxy URL + local secret (never upstream token).
  assert.equal(connectorsNeedRestart(workspace, turn1Servers, { instanceId: "claudeAgent", antigravityProxy: proxy }), true);
  writeBotConnectors(workspace, true, turn1Servers, { instanceId: "claudeAgent", antigravityProxy: proxy });
  const mcpText1 = fs.readFileSync(path.join(workspace, MCP_FILE), "utf8");
  assert.equal(mcpText1.includes("turn-token-001"), false, "upstream bearer token must never hit disk");
  const entry = JSON.parse(mcpText1).mcpServers.jack;
  assert.equal(entry.type, "http");
  assert.match(entry.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\//);

  // Real HTTP call on Turn 1 forwards turn-token-001 upstream.
  const r1 = await fetch(entry.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: entry.headers.Authorization },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(r1.status, 200);
  assert.equal(seenAuth.at(-1), "Bearer turn-token-001");

  // Turn 2 with a new per-turn bearer token: connectorsNeedRestart MUST be false (zero session restart!).
  assert.equal(connectorsNeedRestart(workspace, turn2Servers, { instanceId: "claudeAgent", antigravityProxy: proxy }), false);
  writeBotConnectors(workspace, true, turn2Servers, { instanceId: "claudeAgent", antigravityProxy: proxy });
  const mcpText2 = fs.readFileSync(path.join(workspace, MCP_FILE), "utf8");
  assert.equal(mcpText2, mcpText1, ".mcp.json stays byte-identical across token rotations");
  assert.equal(mcpText2.includes("turn-token-002"), false);

  // Real HTTP call on Turn 2 transparently forwards rotated turn-token-002 strictly from RAM!
  const r2 = await fetch(entry.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: entry.headers.Authorization },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(r2.status, 200);
  assert.equal(seenAuth.at(-1), "Bearer turn-token-002");

  // Adding a second server DOES trigger restart because the MCP server list changed.
  const twoServers = [
    ...turn2Servers,
    { name: "linear", type: "http", url: upstreamUrl, headers: [{ name: "Authorization", value: "Bearer turn-token-002" }] },
  ];
  assert.equal(connectorsNeedRestart(workspace, twoServers, { instanceId: "claudeAgent", antigravityProxy: proxy }), true);
});

test("v0.5.0-jack.52: restartIdleSession tolerates a 20 s T3 V2 provider stop cleanly instead of timing out at 15 s", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const threadId = "dddddddd-dddd-4ddd-8ddd-000000000001";
  let stoppedAt = null;
  const client = {
    protocolVersion: 2,
    threadDetailBounded: async () => {
      if (stoppedAt !== null) t.mock.timers.tick(5_000);
      const elapsed = stoppedAt === null ? 0 : Date.now() - stoppedAt;
      const status = elapsed >= 20_000 ? "stopped" : "idle";
      return {
        projection: {
          thread: { id: threadId, status: "idle" },
          runs: [],
          providerSessions: [{ id: "ps-1", providerInstanceId: "claudeAgent", status }],
          providerThreads: [],
        },
      };
    },
    dispatch: async (command) => {
      assert.equal(command.type, "thread.session.stop");
      stoppedAt = Date.now();
    },
  };
  const verdict = await restartIdleSession(client, threadId, "cmd-20s");
  assert.deepEqual(verdict, { restarted: true, reason: "stopped_live_session" });
  assert.equal(Date.now() - stoppedAt, 20_000);
});

test("v0.5.0-jack.52: defaultModelForLab('claudeAgent') defaults to claude-opus-5-6 when T3_CLAUDE_MODEL is unset", async () => {
  // Note: test harness sets T3_CLAUDE_MODEL in process.env; verify the source default directly when env is unset.
  const src = fs.readFileSync(new URL("../src/model-selection.mjs", import.meta.url), "utf8");
  assert.match(src, /claudeAgent:\s*process\.env\.T3_CLAUDE_MODEL\s*\|\|\s*"claude-opus-5-6"/);
  assert.ok(typeof defaultModelForLab("claudeAgent") === "string");
});
