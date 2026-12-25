import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ANTIGRAVITY_FILE,
  ANTIGRAVITY_MARKER,
  ANTIGRAVITY_PLUGIN,
  checkBotConnectorPaths,
  CODEX_FILE,
  connectorsNeedRestart,
  MCP_FILE,
  OPENCODE_FILE,
  OPENCODE_MARKER,
  writeBotConnectors,
} from "../src/bot-connectors.mjs";
import { antigravityContinueWarmupIds, ANTIGRAVITY_WARMUP_PROMPT } from "../src/antigravity.mjs";
import { createAntigravityMcpProxy } from "../src/antigravity-mcp-proxy.mjs";
import { continueThread, restartIdleSession } from "../src/bridge.mjs";
import { ensureLocalTalkWorkspace } from "../src/local-talk-workspace.mjs";
import { waitForRestartableSession } from "../src/orchestrate.mjs";
import { LoopbackRuntimeAdapter, REMOTE_RPC_METHODS } from "../src/outbound-pairer.mjs";
import { refusalOf } from "../src/refusal-codes.mjs";
import { providerProcessState, threadDetailToV1, V2_PROTOCOL } from "../src/t3-v2.mjs";

const ORIGIN = "https://jack.example";
const SCOPE = {
  businessId: "11111111-1111-4111-8111-111111111111",
  seatId: "22222222-2222-4222-8222-222222222222",
  agentId: "33333333-3333-4333-8333-333333333333",
};
const SEAT_DIGEST = createHash("sha256").update(`${SCOPE.businessId}:${SCOPE.seatId}`).digest("hex");
const makeConnectors = (servers) => ({
  mcpServers: servers,
  mcpScope: SCOPE,
  mcpExpiresAt: Date.now() + 60_000,
});
const makeJack = (token) => ({
  name: "jack",
  type: "http",
  url: `${ORIGIN}/mcp`,
  headers: [{ name: "Authorization", value: `Bearer ${token}` }],
});
const makeLinear = (token) => ({
  name: "linear",
  type: "http",
  url: `${ORIGIN}/mcp/connectors/linear`,
  headers: [{ name: "Authorization", value: `Bearer ${token}` }],
});
const AG = { instanceId: "antigravity", model: "gemini-4-argon" };
const CLAUDE = { instanceId: "claudeAgent", model: "claude-opus-5-5" };
const CODEX = { instanceId: "codex", model: "gpt-6-astra" };
const OPENCODE = { instanceId: "opencode", model: "opencode-go/glm-5.3-flash" };

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function makeBotWorkspace(t, prefix) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  fs.chmodSync(home, 0o700);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, ".jack-local-scratch", "seats", SEAT_DIGEST, "agents", SCOPE.agentId);
  return { home, workspace };
}

function listenMockUpstream(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : {};
      await handler(req, res, body);
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        port,
        url: `http://127.0.0.1:${port}/mcp`,
        close: () => new Promise((done) => {
          try { server.closeAllConnections?.(); } catch {}
          server.close(() => done());
        }),
      });
    });
  });
}

test("Balik 2 invariant: REMOTE_RPC_METHODS static contract stays unchanged", () => {
  assert.deepEqual(REMOTE_RPC_METHODS, [
    "seats",
    "originate",
    "continue",
    "doctor-status",
    "turn-result",
    "thread-events",
    "thread-artifact",
  ]);
});

test("P0-6: proxy generation isolation rejects stale 404 retries across turn rotations and supports targeted revokeGeneration/clearTurn", async (t) => {
  const seen = [];
  let sidSeq = 0;
  const sessions = new Map();
  let hold404Reinit = false;
  let on404ReinitEntered = null;
  let release404Reinit = null;

  const upstream = await listenMockUpstream(async (req, res, body) => {
    const auth = req.headers.authorization || null;
    const sid = req.headers["mcp-session-id"] || null;
    seen.push({ method: body.method, auth, sid, params: body.params ?? null });

    if (body.method === "initialize") {
      if (hold404Reinit) {
        hold404Reinit = false;
        await new Promise((resolve) => {
          release404Reinit = resolve;
          on404ReinitEntered?.();
        });
      }
      sidSeq += 1;
      const nextSid = `up-sid-${sidSeq}`;
      sessions.set(nextSid, auth);
      res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": nextSid });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }));
      return;
    }
    if (body.method === "notifications/initialized") {
      res.writeHead(202, { ...(sid ? { "Mcp-Session-Id": sid } : {}) });
      res.end();
      return;
    }
    if (!sid || sessions.get(sid) !== auth) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "expired" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": sid });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { auth, sid } }));
  });
  t.after(() => upstream.close());

  const proxy = createAntigravityMcpProxy({ allowLoopbackHttp: true });
  t.after(() => proxy.close());
  await proxy.ensureStarted();

  const ws = "/tmp/balik2-p06-ws";
  const { jack } = proxy.setWorkspaceServers(ws, [
    { name: "jack", url: upstream.url, headers: { Authorization: "Bearer turn-A-token" } },
  ]);
  const genA = proxy.generationFor(ws);
  assert.equal(genA, 1);

  const post = (payload, localSid = null) => fetch(jack.serverUrl, {
    method: "POST",
    headers: {
      Authorization: jack.headers.Authorization,
      "Content-Type": "application/json",
      ...(localSid ? { "Mcp-Session-Id": localSid } : {}),
    },
    body: JSON.stringify(payload),
  });

  // Establish Turn A MCP session.
  const initRes = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(initRes.status, 200);
  const localSid = initRes.headers.get("mcp-session-id");
  assert.ok(localSid);
  assert.equal(proxy.hasObservedDiscovery(ws, { serverName: "jack", minGeneration: genA }), true);

  // Expire upstream session for Turn A so a delayed Turn A tools/call hits 404 and enters re-init.
  sessions.delete("up-sid-1");
  hold404Reinit = true;
  const entered = new Promise((resolve) => { on404ReinitEntered = resolve; });
  const delayedTurnACall = post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "stale_turn_a" } }, localSid);
  await entered;

  // Turn B starts and rotates upstream credentials while Turn A's 404 re-init is mid-flight!
  const { jack: jackB } = proxy.setWorkspaceServers(ws, [
    { name: "jack", url: upstream.url, headers: { Authorization: "Bearer turn-B-token" } },
  ]);
  assert.deepEqual(jackB, jack, "local route stays stable for warm ACP");
  const genB = proxy.generationFor(ws);
  assert.equal(genB, 2);
  release404Reinit();

  const staleRes = await delayedTurnACall;
  assert.equal(staleRes.status, 409, "stale Turn A 404 retry must be rejected with 409 when superseded by Turn B");
  assert.equal(
    seen.some((call) => call.method === "tools/call" && call.params?.name === "stale_turn_a" && call.auth === "Bearer turn-B-token"),
    false,
    "Turn A request MUST NEVER execute with Turn B's upstream credentials",
  );

  // Stale revokeGeneration(ws, genA) MUST NOT touch Turn B (genB)!
  assert.equal(proxy.revokeGeneration(ws, genA), false);
  assert.equal(proxy.generationFor(ws), genB);
  const turnBCall = await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "turn_b_ok" } }, localSid);
  assert.equal(turnBCall.status, 200);
  assert.equal((await turnBCall.json()).result.auth, "Bearer turn-B-token");

  // Revoking Turn B via clearTurn(ws, genB) immediately blocks further calls with 401 while preserving entryFor for next turn.
  assert.equal(proxy.clearTurn(ws, genB), true);
  assert.equal(proxy.generationFor(ws), null);
  assert.deepEqual(proxy.entryFor(ws, "jack"), jack);
  const afterRevoke = await post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "zombie_after_stop" } }, localSid);
  assert.equal(afterRevoke.status, 401);
});

test("P1-22: V2 idle-session mapping distinguishes live idle provider processes from stopped ones across Claude Agent, Codex, and Antigravity", async (t) => {
  for (const instanceId of ["claudeAgent", "codex", "antigravity"]) {
    const threadId = `11111111-1111-4111-8111-${instanceId === "claudeAgent" ? "000000000001" : instanceId === "codex" ? "000000000002" : "000000000003"}`;
    let providerStatus = "idle";
    const dispatched = [];
    const makeProjection = () => ({
      snapshotSequence: 10,
      projection: {
        thread: {
          id: threadId,
          projectId: "proj-1",
          title: "Bot Talk",
          runtimeMode: "full-access",
          modelSelection: { instanceId, model: "test-model" },
        },
        runs: [{ id: "run-1", ordinal: 1, status: "completed" }],
        providerThreads: [{ providerInstanceId: instanceId, status: providerStatus, pendingBackgroundTasks: [] }],
        messages: [],
        turnItems: [],
        runtimeRequests: [],
      },
    });

    const mappedIdle = threadDetailToV1(makeProjection(), threadId).thread;
    assert.equal(mappedIdle.session.status, "stopped", `${instanceId}: V1 lifecycle compat remains stopped`);
    assert.equal(mappedIdle.session.providerThreadStatus, "idle");
    assert.equal(mappedIdle.session.providerProcessRunning, true);
    assert.equal(providerProcessState(mappedIdle), "live", `${instanceId}: live idle V2 provider process detected`);

    const client = {
      protocolVersion: V2_PROTOCOL,
      protocol: async () => V2_PROTOCOL,
      threadDetailBounded: async () => makeProjection(),
      thread: async () => threadDetailToV1(makeProjection(), threadId),
      dispatch: async (cmd) => {
        dispatched.push(cmd);
        if (cmd.type === "thread.session.stop") {
          // Simulate provider process exiting asynchronously on the next poll.
          setTimeout(() => { providerStatus = "closed"; }, 15);
        }
        return { sequence: dispatched.length, protocol: V2_PROTOCOL };
      },
    };

    // 1. Live idle V2 provider process MUST dispatch thread.session.stop and wait until providerThreads exits!
    const verdict1 = await restartIdleSession(client, threadId, "cmd-rot-1");
    assert.deepEqual(verdict1, { restarted: true, reason: "stopped_live_session" }, instanceId);
    assert.equal(dispatched.length, 1, `${instanceId}: thread.session.stop must be dispatched`);
    assert.equal(dispatched[0].type, "thread.session.stop");
    assert.equal(providerStatus, "closed", `${instanceId}: waited for provider process to actually close`);

    // 2. Genuinely stopped V2 provider process returns already_stopped without dispatching another stop.
    providerStatus = "not_loaded";
    const verdict2 = await restartIdleSession(client, threadId, "cmd-rot-2");
    assert.deepEqual(verdict2, { restarted: false, reason: "already_stopped" }, instanceId);
    assert.equal(dispatched.length, 1, `${instanceId}: no redundant stop when provider is not_loaded`);

    // 3. Fail-closed: if V2 providerThreads refuses to leave "idle", waitForRestartableSession times out!
    providerStatus = "idle";
    await assert.rejects(
      waitForRestartableSession(client, threadId, { timeoutMs: 80, intervalMs: 15, requireProviderStopped: true }),
      /Timed out waiting for T3 projection: restartable session/,
      `${instanceId}: must fail closed if live provider refuses to exit`,
    );
  }

  // 4. End-to-end continueThread + LoopbackRuntimeAdapter on V2 Claude Agent verifies stop fires on rotated credentials.
  const { home, workspace } = makeBotWorkspace(t, "balik2-p122-e2e-");
  await ensureLocalTalkWorkspace(workspace, { home });
  const threadId = "22222222-2222-4222-8222-222222222222";
  let claudeProviderStatus = "idle";
  const commands = [];
  const makeDetail = () => ({
    snapshotSequence: 20,
    projection: {
      thread: {
        id: threadId,
        projectId: "proj-1",
        title: "Claude Bot",
        worktreePath: workspace,
        runtimeMode: "full-access",
        modelSelection: { instanceId: "claudeAgent", model: CLAUDE.model },
      },
      runs: [{ id: "run-prev", ordinal: 1, status: "completed" }],
      providerThreads: [{ providerInstanceId: "claudeAgent", status: claudeProviderStatus, pendingBackgroundTasks: [] }],
      messages: [],
      turnItems: [],
      runtimeRequests: [],
    },
  });
  const v2Client = {
    protocolVersion: V2_PROTOCOL,
    protocol: async () => V2_PROTOCOL,
    getSettings: async () => ({}),
    threadDetailBounded: async () => makeDetail(),
    thread: async () => threadDetailToV1(makeDetail(), threadId),
    dispatch: async (cmd) => {
      commands.push(cmd.type);
      if (cmd.type === "thread.session.stop") claudeProviderStatus = "closed";
      return { sequence: commands.length, protocol: V2_PROTOCOL };
    },
  };
  const adapter = new LoopbackRuntimeAdapter({
    client: v2Client,
    workspaceHome: home,
    prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
    continueImpl: continueThread,
  });
  adapter.jackOrigin = ORIGIN;
  t.after(() => adapter.close());

  await adapter.continue({
    threadId,
    message: "Check inbox with rotated token",
    messageId: "m-claude-rot",
    turnCommandId: "c-claude-rot",
    ...CLAUDE,
    ...makeConnectors([makeJack("rotated-claude-tok")]),
  });
  assert.deepEqual(commands, ["thread.session.stop", "thread.turn.start"]);
});

test("P1-21 (KRA-11503) & P1-23: cold-resume requires real Jack MCP discovery handshake, catches 15m idle pulses, recovers once, and fails closed otherwise", async (t) => {
  const { home, workspace } = makeBotWorkspace(t, "balik2-p121-");
  let clock = 1_700_000_000_000;
  let proxyInitCount = 0;

  const mockProxy = createAntigravityMcpProxy({
    now: () => clock,
    fetchImpl: async (_url, init) => {
      const msg = JSON.parse(init.body);
      if (msg.method === "initialize") {
        proxyInitCount += 1;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "Content-Type": "application/json", "Mcp-Session-Id": `up-${proxyInitCount}` },
        });
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping" }] } }), {
        status: 200,
        headers: { "Content-Type": "application/json", "Mcp-Session-Id": `up-${proxyInitCount}` },
      });
    },
  });
  t.after(() => mockProxy.close());

  const triggerLazyDiscovery = (delayMs = 35) => {
    setTimeout(async () => {
      const entry = mockProxy.entryFor(workspace, "jack");
      if (!entry) return;
      try {
        const initRes = await fetch(entry.serverUrl, {
          method: "POST",
          headers: { Authorization: entry.headers.Authorization, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        });
        const sid = initRes.headers.get("mcp-session-id");
        if (!initRes.ok || !sid) return;
        await fetch(entry.serverUrl, {
          method: "POST",
          headers: { Authorization: entry.headers.Authorization, "Content-Type": "application/json", "Mcp-Session-Id": sid },
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        });
        await fetch(entry.serverUrl, {
          method: "POST",
          headers: { Authorization: entry.headers.Authorization, "Content-Type": "application/json", "Mcp-Session-Id": sid },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        });
      } catch {}
    }, delayMs);
  };

  let discoveryBehavior = "delayed_ok"; // "delayed_ok" | "recover_on_second" | "never"
  let warmupAttemptCount = 0;
  const dispatched = [];
  const stops = [];
  const threadId = "33333333-3333-4333-8333-333333333333";

  const adapter = new LoopbackRuntimeAdapter({
    client: {
      getSettings: async () => ({}),
      thread: async (id) => ({
        thread: {
          id,
          projectId: "proj-1",
          worktreePath: workspace,
          orchestrationProtocol: 2,
          modelSelection: { instanceId: "antigravity", model: AG.model },
          session: { status: "stopped", providerInstanceId: "antigravity", providerThreadStatus: "idle", activeTurnId: null },
          providerThreads: [{ providerInstanceId: "antigravity", status: "idle" }],
          messages: [],
        },
      }),
      turnResult: async ({ threadId: tid, messageId, turnCommandId }) => ({
        threadId: tid,
        messageId,
        turnCommandId,
        turnId: `run-${turnCommandId}`,
        assistantMessageId: `asst-${turnCommandId}`,
        instanceId: "antigravity",
        model: AG.model,
        effort: null,
        state: "succeeded",
        outputText: "READY",
      }),
      dispatch: async (cmd) => {
        if (cmd.type === "thread.session.stop") stops.push(cmd.threadId);
        return { sequence: 1 };
      },
    },
    workspaceHome: home,
    antigravityProxy: mockProxy,
    antigravityWarmupTimeoutMs: 2_000,
    antigravityWarmupPollMs: 10,
    antigravityIdleTtlMs: 90_000,
    antigravityDiscoveryWaitMs: 250,
    antigravityToolsSettleMs: 0,
    now: () => clock,
    prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
    originateImpl: async (_client, params) => {
      dispatched.push({ op: "originate", message: params.message, at: Date.now() });
      if (params.message === ANTIGRAVITY_WARMUP_PROMPT) {
        warmupAttemptCount += 1;
        if (discoveryBehavior === "delayed_ok") triggerLazyDiscovery(40);
      }
      return { threadId, projectId: "proj-1", messageId: "m-orig-warm", turnCommandId: "c-orig-warm" };
    },
    continueImpl: async (_client, params, { prepareTalkWorkspace } = {}) => {
      if (prepareTalkWorkspace) {
        await prepareTalkWorkspace(workspace, {
          restartIdleSession: async () => {
            stops.push(params.threadId);
            return { restarted: true, reason: "stopped_live_session" };
          },
        });
      }
      dispatched.push({ op: "continue", message: params.message, at: Date.now(), discoveryAtDispatch: mockProxy.hasObservedToolsList(workspace, { serverName: "jack" }) });
      if (params.message === ANTIGRAVITY_WARMUP_PROMPT) {
        warmupAttemptCount += 1;
        if (discoveryBehavior === "delayed_ok") {
          triggerLazyDiscovery(35);
        } else if (discoveryBehavior === "recover_on_second" && warmupAttemptCount >= 2) {
          triggerLazyDiscovery(25);
        }
      }
      return {
        threadId: params.threadId,
        projectId: "proj-1",
        messageId: params.messageId ?? `m-${dispatched.length}`,
        turnCommandId: params.turnCommandId ?? `c-${dispatched.length}`,
      };
    },
  });
  adapter.jackOrigin = ORIGIN;

  // 1. Cold originate: READY returns immediately, yet real prompt waits until lazy initialize hits proxy!
  await adapter.originate({
    workspace,
    title: "TOP G",
    message: "Pulse 1",
    ...AG,
    ...makeConnectors([makeJack("tok-1")]),
  });
  assert.deepEqual(dispatched.map((d) => d.message), [ANTIGRAVITY_WARMUP_PROMPT, "Pulse 1"]);
  assert.equal(dispatched[1].discoveryAtDispatch, true, "real Turn 1 MUST NOT dispatch before Jack MCP discovery is observed");
  assert.equal(proxyInitCount, 1);

  // 2. Warm follow-up after 30s (<= 90s idle TTL): NO warm-up needed!
  clock += 30_000;
  await adapter.continue({
    threadId,
    message: "Pulse 1b quick follow-up",
    messageId: "m-1b",
    turnCommandId: "c-1b",
    ...AG,
    ...makeConnectors([makeJack("tok-1b")]),
  });
  assert.deepEqual(dispatched.map((d) => d.message), [ANTIGRAVITY_WARMUP_PROMPT, "Pulse 1", "Pulse 1b quick follow-up"]);

  // 3. TOP G 15-minute idle pulse (> 90s TTL, even though T3 V2 still says providerThreads: idle!):
  //    MUST detect cold-resume, run warm-up, AND verify fresh discovery for the NEW proxy generation!
  clock += 15 * 60_000;
  const genBeforePulse2 = mockProxy.generationFor(workspace);
  await adapter.continue({
    threadId,
    message: "Pulse 2 after 15m idle",
    messageId: "m-2",
    turnCommandId: "c-2",
    ...AG,
    ...makeConnectors([makeJack("tok-2")]),
  });
  const genPulse2 = mockProxy.generationFor(workspace);
  assert.ok(genPulse2 > genBeforePulse2);
  assert.equal(mockProxy.hasObservedToolsList(workspace, { serverName: "jack", minGeneration: genPulse2 }), true);
  assert.deepEqual(dispatched.slice(-2).map((d) => d.message), [ANTIGRAVITY_WARMUP_PROMPT, "Pulse 2 after 15m idle"]);

  // 4. P1-23 recovery: Attempt 0 returns READY without Jack discovery -> stops session + 1 recovery warm-up discovers Jack -> dispatches real prompt!
  clock += 15 * 60_000;
  warmupAttemptCount = 0;
  discoveryBehavior = "recover_on_second";
  const stopsBeforeRecovery = stops.length;
  const countBeforeRecovery = dispatched.length;
  await adapter.continue({
    threadId,
    message: "Pulse 3 recovered",
    messageId: "m-3",
    turnCommandId: "c-3",
    ...AG,
    ...makeConnectors([makeJack("tok-3")]),
  });
  assert.equal(stops.length, stopsBeforeRecovery + 1, "recovery attempt stopped session before retry");
  assert.deepEqual(
    dispatched.slice(countBeforeRecovery).map((d) => d.message),
    [ANTIGRAVITY_WARMUP_PROMPT, ANTIGRAVITY_WARMUP_PROMPT, "Pulse 3 recovered"],
  );

  // 5. P1-23 fail-closed: Both attempt 0 AND recovery attempt 1 fail to observe Jack discovery ->
  //    refuses with retryable error, revokes generation, and NEVER launches real prompt blind!
  clock += 15 * 60_000;
  warmupAttemptCount = 0;
  discoveryBehavior = "never";
  const countBeforeFail = dispatched.length;
  await assert.rejects(
    adapter.continue({
      threadId,
      message: "Pulse 4 must never run blind",
      messageId: "m-4",
      turnCommandId: "c-4",
      ...AG,
      ...makeConnectors([makeJack("tok-4")]),
    }),
    (err) => {
      assert.equal(err.message, "Antigravity Jack tools were not discovered during warm-up; try again");
      assert.equal(refusalOf(err).code, "try_again");
      return true;
    },
  );
  assert.deepEqual(
    dispatched.slice(countBeforeFail).map((d) => d.message),
    [ANTIGRAVITY_WARMUP_PROMPT, ANTIGRAVITY_WARMUP_PROMPT],
    "bounded to 1 initial + 1 recovery warm-up; real user prompt NEVER dispatched blind",
  );
  assert.equal(mockProxy.generationFor(workspace), null, "failed warm-up revoked its proxy generation");
});

test("P1-24 & P1-25: delayed Stop for Turn A never aborts Turn B warm-up, deterministic continuation warm-up IDs reconcile without multiplying turns", async (t) => {
  const { home, workspace } = makeBotWorkspace(t, "balik2-p124-p125-");
  const threadId = "44444444-4444-4444-8444-444444444444";

  // Deterministic IDs check (P1-25).
  const id0a = antigravityContinueWarmupIds({ threadId, messageId: "m-B", turnCommandId: "c-B", attempt: 0 });
  const id0b = antigravityContinueWarmupIds({ threadId, messageId: "m-B", turnCommandId: "c-B", attempt: 0 });
  const id1 = antigravityContinueWarmupIds({ threadId, messageId: "m-B", turnCommandId: "c-B", attempt: 1 });
  assert.deepEqual(id0a, id0b);
  assert.notEqual(id0a.messageId, id1.messageId);
  assert.notEqual(id0a.turnCommandId, id1.turnCommandId);

  let releaseWarmupB = null;
  let warmupBDone = false;
  const dispatched = [];
  const threadMessages = [];

  const adapter = new LoopbackRuntimeAdapter({
    client: {
      getSettings: async () => ({}),
      thread: async (id) => ({
        thread: {
          id,
          projectId: "proj-1",
          worktreePath: workspace,
          modelSelection: { instanceId: "antigravity", model: AG.model },
          session: { status: "ready", providerInstanceId: "antigravity", activeTurnId: null },
          messages: threadMessages,
        },
      }),
      turnResult: async ({ threadId: tid, messageId, turnCommandId }) => {
        if (messageId === "m-A") {
          return {
            threadId: tid,
            messageId,
            turnCommandId,
            turnId: "run-A",
            assistantMessageId: "asst-A",
            instanceId: "antigravity",
            model: AG.model,
            effort: null,
            state: "succeeded",
            outputText: "Done A",
          };
        }
        return {
          threadId: tid,
          messageId,
          turnCommandId,
          turnId: `run-${turnCommandId}`,
          assistantMessageId: warmupBDone ? `asst-${turnCommandId}` : null,
          instanceId: "antigravity",
          model: AG.model,
          effort: null,
          state: warmupBDone ? "succeeded" : "pending",
          outputText: warmupBDone ? "READY" : null,
        };
      },
      dispatch: async () => ({ sequence: 1 }),
    },
    workspaceHome: home,
    antigravityWarmupTimeoutMs: 2_000,
    antigravityWarmupPollMs: 10,
    requireAntigravityMcpDiscovery: false,
    interruptOptions: { startWaitMs: 60, terminalWaitMs: 60, intervalMs: 10 },
    prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
    continueImpl: async (_client, params, { prepareTalkWorkspace } = {}) => {
      if (prepareTalkWorkspace) await prepareTalkWorkspace(workspace, { restartIdleSession: async () => {} });
      dispatched.push({ message: params.message, messageId: params.messageId, turnCommandId: params.turnCommandId });
      threadMessages.push({ id: params.messageId, role: "user", text: params.message });
      if (params.message === ANTIGRAVITY_WARMUP_PROMPT && releaseWarmupB === null) {
        // Keep Turn B's warm-up pending while we fire malformed and delayed Turn A Stops.
        setTimeout(() => { releaseWarmupB?.(); }, 10);
      }
      return { threadId: params.threadId, projectId: "proj-1", messageId: params.messageId, turnCommandId: params.turnCommandId };
    },
  });
  adapter.jackOrigin = ORIGIN;
  t.after(() => adapter.close());

  // Start Turn B warm-up.
  const turnBPromise = adapter.continue({
    threadId,
    message: "Real Turn B",
    messageId: "m-B",
    turnCommandId: "c-B",
    ...AG,
    ...makeConnectors([makeJack("tok-B")]),
  });

  // Wait until Turn B's warm-up is actively registered in activeWarmups.
  while (!adapter.activeWarmups.has(threadId)) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const activeEntry = adapter.activeWarmups.get(threadId);
  assert.equal(activeEntry.messageId, "m-B");
  assert.equal(activeEntry.turnCommandId, "c-B");
  assert.equal(activeEntry.warmupMessageId, id0a.messageId);
  assert.equal(activeEntry.warmupTurnCommandId, id0a.turnCommandId);

  // 1. Malformed interrupt MUST throw BEFORE touching Turn B's warm-up!
  assert.throws(() => adapter.interrupt({ threadId }), /interrupt requires/);
  assert.equal(activeEntry.controller.signal.aborted, false);

  // 2. Delayed Stop for Turn A MUST NOT abort Turn B's newer warm-up!
  const delayedStopA = adapter.interrupt({
    requestId: "stop-delayed-A",
    threadId,
    messageId: "m-A",
    turnCommandId: "c-A",
    reason: "user_stop",
  });
  assert.equal(activeEntry.controller.signal.aborted, false, "delayed Stop for Turn A must NOT abort Turn B warm-up");

  // Release Turn B's warm-up -> Turn B finishes cleanly!
  warmupBDone = true;
  const turnBRes = await turnBPromise;
  assert.equal(turnBRes.messageId, "m-B");
  const stopARes = await delayedStopA;
  assert.equal(stopARes.status, "already_terminal");
  assert.equal(dispatched[0].messageId, id0a.messageId, "continuation warm-up used deterministic messageId");
  assert.equal(dispatched[0].turnCommandId, id0a.turnCommandId, "continuation warm-up used deterministic turnCommandId");

  // 3. Matching Stop for Turn C while Turn C is warming up DOES abort Turn C immediately!
  // Reset threadMessages to represent a cold 0-turn thread (existing conversations with
  // prior turns never re-run synthetic READY warm-up without freshProviderContext/plugin restart).
  threadMessages.length = 0;
  adapter.clearAntigravityWarm(threadId);
  warmupBDone = false;
  const turnCPromise = adapter.continue({
    threadId,
    message: "Real Turn C",
    messageId: "m-C",
    turnCommandId: "c-C",
    ...AG,
    ...makeConnectors([makeJack("tok-C")]),
  });
  while (!adapter.activeWarmups.has(threadId)) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const stopCPromise = adapter.interrupt({
    requestId: "stop-exact-C",
    threadId,
    messageId: "m-C",
    turnCommandId: "c-C",
    reason: "user_stop",
  });
  await assert.rejects(turnCPromise, /Antigravity session warm-up cancelled/);
  await stopCPromise;
  assert.equal(dispatched.some((entry) => entry.message === "Real Turn C"), false);
  assert.equal(adapter.antigravityProxy.generationFor(workspace), null, "aborted Turn C revoked its proxy generation");

  // 4. P1-25 reconciliation across pairer restart: if deterministic warm-up message for Turn D
  //    is ALREADY in thread.messages, do NOT dispatch a duplicate synthetic warm-up turn!
  const idD0 = antigravityContinueWarmupIds({ threadId, messageId: "m-D", turnCommandId: "c-D", attempt: 0 });
  threadMessages.push({ id: idD0.messageId, role: "user", text: ANTIGRAVITY_WARMUP_PROMPT });
  adapter.clearAntigravityWarm(threadId);
  warmupBDone = true;
  const beforeD = dispatched.length;
  await adapter.continue({
    threadId,
    message: "Real Turn D",
    messageId: "m-D",
    turnCommandId: "c-D",
    ...AG,
    ...makeConnectors([makeJack("tok-D")]),
  });
  assert.deepEqual(
    dispatched.slice(beforeD).map((entry) => entry.message),
    ["Real Turn D"],
    "existing deterministic warm-up was reconciled without creating a duplicate synthetic turn",
  );
});

test("P1-26: authenticated connector files are written ONLY for the active provider and stale inactive files are cleared safely", async (t) => {
  const { home, workspace } = makeBotWorkspace(t, "balik2-p126-");
  await ensureLocalTalkWorkspace(workspace, { home });
  const proxy = createAntigravityMcpProxy();
  t.after(() => proxy.close());
  await proxy.ensureStarted();

  const secretA = "SECRET_CLAUDE_TOKEN_AAA";
  const secretB = "SECRET_CODEX_TOKEN_BBB";
  const secretC = "SECRET_OPENCODE_TOKEN_CCC";
  const secretAG = "SECRET_ANTIGRAVITY_RAM_ONLY_DDD";

  // 1. Fresh Antigravity write: ONLY .agents/plugins/jack-tools/* created; ZERO raw tokens on disk; no .mcp.json or .codex/config.toml!
  writeBotConnectors(workspace, true, [makeJack(secretAG), makeLinear(secretAG)], {
    instanceId: "antigravity",
    antigravity: true,
    antigravityProxy: proxy,
  });
  assert.equal(fs.existsSync(path.join(workspace, MCP_FILE)), false, "Antigravity must NOT create .mcp.json");
  assert.equal(fs.existsSync(path.join(workspace, CODEX_FILE)), false, "Antigravity must NOT create .codex/config.toml");
  const agConfig = fs.readFileSync(path.join(workspace, ANTIGRAVITY_FILE), "utf8");
  assert.equal(agConfig.includes(secretAG), false, "upstream secret must stay RAM-only");

  // 2. Write Claude, then Codex, then OpenCode -> each writes ONLY its own file and clears the previous provider's file!
  // Claude uses the loopback RAM proxy when started, so secretA never touches disk either.
  writeBotConnectors(workspace, true, [makeJack(secretA)], { instanceId: "claudeAgent", antigravityProxy: proxy });
  assert.equal(fs.readFileSync(path.join(workspace, MCP_FILE), "utf8").includes(secretA), false, "Claude upstream token stays RAM-only via loopback proxy");
  assert.equal(JSON.parse(fs.readFileSync(path.join(workspace, MCP_FILE), "utf8")).mcpServers.jack.url, proxy.entryFor(workspace, "jack").serverUrl);
  assert.equal(fs.existsSync(path.join(workspace, CODEX_FILE)), false);

  writeBotConnectors(workspace, true, [makeJack(secretB)], { instanceId: "codex", antigravityProxy: proxy });
  assert.equal(fs.readFileSync(path.join(workspace, CODEX_FILE), "utf8").includes(secretB), true);
  assert.equal(fs.readFileSync(path.join(workspace, MCP_FILE), "utf8").includes(secretA), false, "stale Claude .mcp.json cleared");
  assert.equal(proxy.entryFor(workspace, "jack"), null, "switching to Codex revoked loopback RAM proxy");
  assert.equal(connectorsNeedRestart(workspace, [], { instanceId: "codex" }), true, "listedServers sees Codex servers for clear restart");

  writeBotConnectors(workspace, true, [makeJack(secretC)], { instanceId: "opencode", opencode: true, antigravityProxy: proxy });
  assert.equal(fs.readFileSync(path.join(workspace, OPENCODE_FILE), "utf8").includes(secretC), true);
  assert.equal(fs.readFileSync(path.join(workspace, CODEX_FILE), "utf8").includes(secretB), false, "stale Codex config cleared");

  // 3. Switch back to Antigravity: clears marker-owned opencode.json, leaves ZERO raw bearer tokens anywhere on disk!
  writeBotConnectors(workspace, true, [makeJack(secretAG)], {
    instanceId: "antigravity",
    antigravity: true,
    antigravityProxy: proxy,
  });
  for (const rel of [MCP_FILE, CODEX_FILE, OPENCODE_FILE, ANTIGRAVITY_FILE, ANTIGRAVITY_PLUGIN]) {
    const text = fs.readFileSync(path.join(workspace, rel), "utf8");
    for (const secret of [secretA, secretB, secretC, secretAG]) {
      assert.equal(text.includes(secret), false, `${rel} must not contain ${secret}`);
    }
  }

  // 4. Ownership check: foreign (unmarked) opencode.json is NEVER cleared by Antigravity or Claude turns!
  const foreignOpencode = '{"mcp":{"mine":{"type":"local","command":["echo"]}}}\n';
  fs.rmSync(path.join(workspace, OPENCODE_MARKER), { force: true });
  fs.writeFileSync(path.join(workspace, OPENCODE_FILE), foreignOpencode);
  writeBotConnectors(workspace, true, [makeJack(secretAG)], {
    instanceId: "antigravity",
    antigravity: true,
    antigravityProxy: proxy,
  });
  assert.equal(fs.readFileSync(path.join(workspace, OPENCODE_FILE), "utf8"), foreignOpencode);
});

test("P1-27: Antigravity two-phase generation marker recovers cleanly from every mid-write crash while strictly refusing foreign plugins", async (t) => {
  const { home, workspace } = makeBotWorkspace(t, "balik2-p127-");
  await ensureLocalTalkWorkspace(workspace, { home });
  const proxy = createAntigravityMcpProxy();
  t.after(() => proxy.close());
  await proxy.ensureStarted();

  const pluginFile = path.join(workspace, ANTIGRAVITY_PLUGIN);
  const configFile = path.join(workspace, ANTIGRAVITY_FILE);
  const markerFile = path.join(workspace, ANTIGRAVITY_MARKER);
  const pluginDir = path.dirname(pluginFile);

  // Establish initial committed v2 state.
  writeBotConnectors(workspace, true, [makeJack("tok-init")], {
    instanceId: "antigravity",
    antigravity: true,
    antigravityProxy: proxy,
  });
  const committedPlugin = fs.readFileSync(pluginFile, "utf8");
  const committedConfig = fs.readFileSync(configFile, "utf8");
  const committedMarker = JSON.parse(fs.readFileSync(markerFile, "utf8"));
  assert.equal(committedMarker.v, 2);
  assert.equal(committedMarker.pending, null);
  assert.equal(committedMarker.committed.plugin, sha256(committedPlugin));
  assert.equal(committedMarker.committed.config, sha256(committedConfig));

  const nextPlugin = committedPlugin;
  const nextConfig = `${JSON.stringify({ mcpServers: { jack: { serverUrl: "http://127.0.0.1:1/mcp/pending1234567890", headers: { Authorization: "Bearer pending" } } } }, null, 2)}\n`;
  const pendingGen = {
    plugin: sha256(nextPlugin),
    config: sha256(nextConfig),
    combined: sha256(nextPlugin + nextConfig),
  };

  // Crash scenario 1: crash after Step 1 (marker has pending, files still at committed, plus orphaned managed .tmp).
  fs.writeFileSync(markerFile, `${JSON.stringify({ v: 2, committed: committedMarker.committed, pending: pendingGen })}\n`);
  const orphanTmp1 = path.join(pluginDir, "mcp_config.json.99999.abcdef012345.tmp");
  fs.writeFileSync(orphanTmp1, "partial");
  assert.doesNotThrow(() => checkBotConnectorPaths(workspace, { antigravity: true }));
  writeBotConnectors(workspace, true, [makeJack("tok-rec-1")], {
    instanceId: "antigravity",
    antigravity: true,
    antigravityProxy: proxy,
  });
  assert.equal(fs.existsSync(orphanTmp1), false, "orphaned managed temp file cleaned up on recovery");
  assert.equal(JSON.parse(fs.readFileSync(markerFile, "utf8")).pending, null);

  // Crash scenario 2: first-write crash after Step 2 (plugin.json written, mcp_config.json absent, committed: null).
  fs.rmSync(configFile, { force: true });
  fs.writeFileSync(markerFile, `${JSON.stringify({ v: 2, committed: null, pending: pendingGen })}\n`);
  assert.doesNotThrow(() => checkBotConnectorPaths(workspace, { antigravity: true }));
  writeBotConnectors(workspace, true, [makeJack("tok-rec-2")], {
    instanceId: "antigravity",
    antigravity: true,
    antigravityProxy: proxy,
  });
  assert.equal(fs.existsSync(configFile), true);

  // Crash scenario 3: crash after Step 3 (both files updated to pending, marker not yet committed).
  fs.writeFileSync(pluginFile, nextPlugin);
  fs.writeFileSync(configFile, nextConfig);
  fs.writeFileSync(markerFile, `${JSON.stringify({ v: 2, committed: committedMarker.committed, pending: pendingGen })}\n`);
  assert.doesNotThrow(() => checkBotConnectorPaths(workspace, { antigravity: true }));
  writeBotConnectors(workspace, true, [makeJack("tok-rec-3")], {
    instanceId: "antigravity",
    antigravity: true,
    antigravityProxy: proxy,
  });
  assert.equal(JSON.parse(fs.readFileSync(markerFile, "utf8")).pending, null);

  // Foreign file refusal STILL strictly holds:
  // (a) User edits mcp_config.json after clean commit -> refuses!
  const currentConfig = fs.readFileSync(configFile, "utf8");
  fs.writeFileSync(configFile, currentConfig.replace("jack", "foreign"));
  assert.throws(() => checkBotConnectorPaths(workspace, { antigravity: true }), /Tentacles did not write/);
  fs.writeFileSync(configFile, currentConfig);

  // (b) Foreign extra file or arbitrary .tmp file even during pending recovery -> refuses!
  fs.writeFileSync(markerFile, `${JSON.stringify({ v: 2, committed: committedMarker.committed, pending: pendingGen })}\n`);
  fs.writeFileSync(path.join(pluginDir, "hooks.json"), "{}\n");
  assert.throws(() => checkBotConnectorPaths(workspace, { antigravity: true }), /Tentacles did not write/);
  fs.rmSync(path.join(pluginDir, "hooks.json"));

  // (c) Symlink disguised as managed .tmp -> refuses!
  const outside = path.join(home, "outside.txt");
  fs.writeFileSync(outside, "keep");
  const symlinkTmp = path.join(pluginDir, "plugin.json.12345.0123456789ab.tmp");
  fs.symlinkSync(outside, symlinkTmp);
  assert.throws(() => checkBotConnectorPaths(workspace, { antigravity: true }), /Tentacles did not write/);
  fs.rmSync(symlinkTmp);
});

test("P0-6 end-to-end: LoopbackRuntimeAdapter revokes proxy generation on confirmed Stop, uncertain Stop, and turn exit — never on target_mismatch", async (t) => {
  const { home, workspace } = makeBotWorkspace(t, "balik2-p06-adapter-");
  const threadId = "55555555-5555-4555-8555-555555555555";
  const mockProxy = createAntigravityMcpProxy({
    fetchImpl: async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), {
      status: 200,
      headers: { "Content-Type": "application/json", "Mcp-Session-Id": "up-1" },
    }),
  });
  t.after(() => mockProxy.close());

  let activeTurnId = "run-A";
  let turnAState = "pending";
  let cancelOnInterrupt = true;

  const adapter = new LoopbackRuntimeAdapter({
    client: {
      getSettings: async () => ({}),
      thread: async (id) => ({
        thread: {
          id,
          projectId: "proj-1",
          worktreePath: workspace,
          modelSelection: { instanceId: "antigravity", model: AG.model },
          session: activeTurnId
            ? { status: "running", providerInstanceId: "antigravity", activeTurnId }
            : { status: "ready", providerInstanceId: "antigravity", activeTurnId: null },
          messages: [],
        },
      }),
      turnResult: async ({ threadId: tid, messageId, turnCommandId }) => ({
        threadId: tid,
        messageId,
        turnCommandId,
        turnId: messageId === "m-B" ? "run-B" : "run-A",
        assistantMessageId: turnAState === "succeeded" ? "asst-done" : null,
        instanceId: "antigravity",
        model: AG.model,
        effort: null,
        state: messageId === "m-B" ? "pending" : turnAState,
        outputText: turnAState === "succeeded" ? "done" : null,
      }),
      dispatch: async (cmd) => {
        if (cmd.type === "thread.turn.interrupt" && cancelOnInterrupt) {
          turnAState = "cancelled";
          activeTurnId = null;
        }
        return { sequence: 1 };
      },
    },
    workspaceHome: home,
    antigravityProxy: mockProxy,
    requireAntigravityMcpDiscovery: false,
    interruptOptions: { startWaitMs: 60, terminalWaitMs: 60, intervalMs: 10 },
    prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
    continueImpl: async (_client, params, { prepareTalkWorkspace } = {}) => {
      if (prepareTalkWorkspace) await prepareTalkWorkspace(workspace, { restartIdleSession: async () => {} });
      return { threadId: params.threadId, projectId: "proj-1", messageId: params.messageId, turnCommandId: params.turnCommandId };
    },
  });
  adapter.jackOrigin = ORIGIN;

  // 1. Confirmed Stop on Turn A revokes Turn A's proxy generation.
  activeTurnId = "run-A";
  turnAState = "pending";
  await adapter.continue({ threadId, message: "Turn A", messageId: "m-A", turnCommandId: "c-A", ...AG, ...makeConnectors([makeJack("tok-A")]) });
  const genA = mockProxy.generationFor(workspace);
  assert.ok(genA >= 1);
  const stopA = await adapter.interrupt({ requestId: "stop-a-1", threadId, messageId: "m-A", turnCommandId: "c-A", reason: "user_stop" });
  assert.equal(stopA.status, "cancelled");
  assert.equal(mockProxy.generationFor(workspace), null, "confirmed Stop revoked Turn A generation");

  // 2. Uncertain Stop (unavailable after Stop dispatch) ALSO revokes Turn A2's proxy generation.
  activeTurnId = "run-A";
  turnAState = "pending";
  cancelOnInterrupt = false;
  await adapter.continue({ threadId, message: "Turn A2", messageId: "m-A2", turnCommandId: "c-A2", ...AG, ...makeConnectors([makeJack("tok-A2")]) });
  const genA2 = mockProxy.generationFor(workspace);
  assert.ok(genA2 > genA);
  const stopA2 = await adapter.interrupt({ requestId: "stop-a-2", threadId, messageId: "m-A2", turnCommandId: "c-A2", reason: "user_stop", waitMs: 30 });
  assert.equal(stopA2.status, "unavailable");
  assert.equal(stopA2.cancellation, "interrupt_requested_unconfirmed");
  assert.equal(mockProxy.generationFor(workspace), null, "uncertain Stop revoked Turn A2 generation");

  // 3. Delayed Stop returning target_mismatch MUST NOT revoke Turn B's active generation!
  activeTurnId = "run-B";
  await adapter.continue({ threadId, message: "Turn B", messageId: "m-B", turnCommandId: "c-B", ...AG, ...makeConnectors([makeJack("tok-B")]) });
  const genB = mockProxy.generationFor(workspace);
  assert.ok(genB > genA2);
  const mismatch = await adapter.interrupt({ requestId: "stop-stale-a", threadId, messageId: "m-A", turnCommandId: "c-A3", reason: "user_stop" });
  assert.equal(mismatch.status, "target_mismatch");
  assert.equal(mockProxy.generationFor(workspace), genB, "target_mismatch MUST NOT revoke Turn B generation");

  // 4. Turn exit (terminal turnResult) revokes the completed turn's generation.
  turnAState = "succeeded";
  activeTurnId = null;
  await adapter.continue({ threadId, message: "Turn Exit", messageId: "m-exit", turnCommandId: "c-exit", ...AG, ...makeConnectors([makeJack("tok-exit")]) });
  assert.ok(mockProxy.generationFor(workspace) > genB);
  const res = await adapter.turnResult({ threadId, messageId: "m-exit", turnCommandId: "c-exit" });
  assert.equal(res.state, "succeeded");
  assert.equal(mockProxy.generationFor(workspace), null, "terminal turnResult revoked turn generation on exit");
});

