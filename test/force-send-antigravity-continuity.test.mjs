import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { ANTIGRAVITY_WARMUP_PROMPT } from "../src/antigravity.mjs";
import { createAntigravityMcpProxy } from "../src/antigravity-mcp-proxy.mjs";
import { ANTIGRAVITY_FILE, connectorsNeedRestart, JACK_SERVER_NAME } from "../src/bot-connectors.mjs";
import { continueThread, restartIdleSession } from "../src/bridge.mjs";
import { ensureLocalTalkWorkspace } from "../src/local-talk-workspace.mjs";
import { applyIntent } from "../src/orchestrate.mjs";
import { LoopbackRuntimeAdapter } from "../src/outbound-pairer.mjs";
import { shellThreadToV1, threadDetailToV1, V2_PROTOCOL } from "../src/t3-v2.mjs";

const ORIGIN = "https://jack.example.test";
const SCOPE = Object.freeze({
  businessId: "11111111-1111-4111-8111-111111111111",
  seatId: "22222222-2222-4222-8222-222222222222",
  agentId: "33333333-3333-4333-8333-333333333333",
});
const AG = Object.freeze({
  instanceId: "antigravity",
  model: "claude-opus-4-6-thinking",
  runtimeMode: "full-access",
});

function makeBotWorkspace(t, prefix) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  fs.chmodSync(home, 0o700);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const seatDigest = createHash("sha256").update(`${SCOPE.businessId}:${SCOPE.seatId}`).digest("hex");
  const workspace = path.join(home, ".jack-local-scratch", "seats", seatDigest, "agents", SCOPE.agentId);
  return { home, workspace };
}

function makeJack(token) {
  return {
    name: JACK_SERVER_NAME,
    type: "http",
    url: `${ORIGIN}/mcp`,
    headers: [{ name: "Authorization", value: `Bearer ${token}` }],
  };
}

function makeConnectors(servers) {
  return {
    mcpServers: servers,
    mcpScope: SCOPE,
    mcpExpiresAt: Date.now() + 60_000,
  };
}

function makeV2Detail(threadId, {
  runStatus = "interrupted",
  providerSessionStatus = "running",
  providerThreadStatus = "idle",
  messages = [
    { id: "m-1", role: "user", text: "First turn", runId: "run-1", createdAt: "2026-12-14T10:00:00.000Z" },
    { id: "m-2", role: "assistant", text: "Partial reply", runId: "run-1", createdAt: "2026-12-14T10:00:05.000Z" },
  ],
  activeRunId = null,
} = {}) {
  return {
    snapshotSequence: 10,
    projection: {
      thread: {
        id: threadId,
        projectId: "proj-1",
        title: "Antigravity Continuity",
        worktreePath: null,
        runtimeMode: "full-access",
        interactionMode: "default",
        modelSelection: { instanceId: "antigravity", model: AG.model, options: [{ id: "thought_level", value: "high" }] },
        updatedAt: "2026-12-14T10:01:00.000Z",
      },
      runs: [
        {
          id: "run-1",
          ordinal: 1,
          status: runStatus,
          providerInstanceId: "antigravity",
          requestedAt: "2026-12-14T10:00:00.000Z",
          completedAt: activeRunId ? null : "2026-12-14T10:00:10.000Z",
        },
      ],
      providerSessions: providerSessionStatus === null
        ? []
        : [{ id: "ps-1", providerInstanceId: "antigravity", status: providerSessionStatus, updatedAt: "2026-12-14T10:00:10.000Z" }],
      providerThreads: [
        { id: "pt-1", providerInstanceId: "antigravity", providerSessionId: "ps-1", status: providerThreadStatus, pendingBackgroundTasks: [] },
      ],
      messages,
      turnItems: [],
      runtimeRequests: [],
    },
  };
}

test("Force-Send / Stop continuity: user_stop + continue on existing Antigravity thread dispatches directly with 0 session stops, 0 New session, and 0 READY warm-up (even with empty warmAntigravityThreads and >90s elapsed)", async (t) => {
  const { home, workspace } = makeBotWorkspace(t, "force-send-ag-");
  const threadId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  let clock = 1_700_000_000_000;

  const proxy = createAntigravityMcpProxy({
    fetchImpl: async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
      status: 200,
      headers: { "Content-Type": "application/json", "Mcp-Session-Id": "up-1" },
    }),
  });
  t.after(() => proxy.close());
  await proxy.ensureStarted();

  // Pre-seed plugin config in the workspace as if Turn 1 already ran on this proxy.
  ensureLocalTalkWorkspace(workspace, { home });
  const dispatchedCommands = [];
  let currentRunStatus = "running";
  let currentActiveRunId = "run-1";

  const makeShellSummary = () => shellThreadToV1({
    id: threadId,
    projectId: "proj-1",
    title: "Antigravity Continuity",
    worktreePath: workspace,
    runtimeMode: "full-access",
    interactionMode: "default",
    modelSelection: { instanceId: "antigravity", model: AG.model, options: [{ id: "thought_level", value: "high" }] },
    status: currentRunStatus,
    activeRunId: currentActiveRunId,
    providerInstanceId: "antigravity",
    updatedAt: "2026-12-14T10:01:00.000Z",
  });

  const makeDetail = () => {
    const detail = makeV2Detail(threadId, {
      runStatus: currentRunStatus,
      activeRunId: currentActiveRunId,
      providerSessionStatus: "running",
      providerThreadStatus: "idle",
    });
    detail.projection.thread.worktreePath = workspace;
    return detail;
  };

  const client = {
    protocolVersion: V2_PROTOCOL,
    protocol: async () => V2_PROTOCOL,
    talkCapabilities: async () => ({ talkTurnResult: "v1" }),
    turnResultSource: "native-v2",
    getSettings: async () => ({}),
    cachedShell: async () => ({ projects: [{ id: "proj-1", workspaceRoot: workspace }], threads: [makeShellSummary()] }),
    threadShell: async () => makeShellSummary(),
    threadDetailBounded: async () => makeDetail(),
    thread: async () => threadDetailToV1(makeDetail(), threadId),
    turnResult: async ({ threadId: tid, messageId, turnCommandId }) => ({
      threadId: tid,
      messageId,
      turnCommandId,
      turnId: "run-1",
      assistantMessageId: null,
      instanceId: "antigravity",
      model: AG.model,
      effort: "high",
      state: currentRunStatus === "running" ? "pending" : "cancelled",
      outputText: null,
    }),
    dispatch: async (cmd) => {
      dispatchedCommands.push(cmd);
      if (cmd.type === "thread.turn.interrupt") {
        currentRunStatus = "interrupted";
        currentActiveRunId = null;
      }
      return { sequence: dispatchedCommands.length, protocol: V2_PROTOCOL };
    },
  };

  const adapter = new LoopbackRuntimeAdapter({
    client,
    workspaceHome: home,
    antigravityProxy: proxy,
    antigravityIdleTtlMs: 90_000,
    now: () => clock,
    prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
    continueImpl: continueThread,
  });
  adapter.jackOrigin = ORIGIN;

  // Write initial Turn 1 connector files so mcp_config.json points at this proxy.
  await adapter.writeConnectors(workspace, {
    servers: [makeJack("tok-turn-1")],
    scope: SCOPE,
    instanceId: "antigravity",
  });
  const gen1 = proxy.generationFor(workspace);
  adapter.recordTurnGeneration(threadId, "m-1", "cmd-1", workspace, gen1);

  // Simulate a 3-minute running turn (> 90s idle TTL) AND an empty warmAntigravityThreads set
  // (as if pairer/Desktop restarted or warm state was cold).
  clock += 180_000;
  assert.equal(adapter.warmAntigravityThreads.size, 0);

  // Step 1: User hits Force-Send -> interrupt Turn 1 (user_stop).
  const interruptRes = await adapter.interrupt({
    requestId: "stop-req-1",
    threadId,
    messageId: "m-1",
    turnCommandId: "cmd-1",
    reason: "user_stop",
    waitMs: 1_000,
  });
  assert.equal(interruptRes.status, "cancelled");
  assert.equal(proxy.generationFor(workspace), null, "interrupted turn generation revoked");

  // Refreshing token on the same workspace after interrupt must NOT require restartIdleSession!
  assert.equal(
    connectorsNeedRestart(workspace, [makeJack("tok-turn-2-rotated")], {
      instanceId: "antigravity",
      antigravityProxy: proxy,
    }),
    false,
    "MCP bearer token refresh on existing workspace must not require session restart",
  );

  // Step 2: Immediately continue with the Force-Send message (no freshProviderContext).
  const res = await adapter.continue({
    threadId,
    message: "Forget that, do B instead",
    messageId: "m-force-send",
    turnCommandId: "cmd-force-send",
    ...AG,
    ...makeConnectors([makeJack("tok-turn-2-rotated")]),
  });

  assert.equal(res.threadId, threadId);
  assert.equal(res.messageId, "m-force-send");

  // Verify ZERO thread.session.stop, ZERO freshProviderContext, ZERO ANTIGRAVITY_WARMUP_PROMPT!
  const sessionStops = dispatchedCommands.filter((c) => c.type === "thread.session.stop");
  assert.deepEqual(sessionStops, [], "Force-Send continue must NEVER dispatch thread.session.stop");

  const turnStarts = dispatchedCommands.filter((c) => c.type === "thread.turn.start");
  assert.equal(turnStarts.length, 1, "exactly ONE turn start dispatched (no synthetic READY warm-up)");
  assert.equal(turnStarts[0].message.text, "Forget that, do B instead");
  assert.equal(turnStarts[0].freshProviderContext, undefined, "no freshProviderContext / New session");
  assert.notEqual(turnStarts[0].message.text, ANTIGRAVITY_WARMUP_PROMPT);
});

test("Desktop / pairer restart on existing Antigravity conversation (new proxy port, already_stopped providerSession): updates mcp_config.json and continues directly with 0 READY warm-up", async (t) => {
  const { home, workspace } = makeBotWorkspace(t, "desktop-restart-ag-");
  const threadId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  // Old proxy wrote mcp_config.json before restart.
  const oldProxy = createAntigravityMcpProxy();
  t.after(() => oldProxy.close());
  await oldProxy.ensureStarted();
  const oldAdapter = new LoopbackRuntimeAdapter({
    client: { getSettings: async () => ({}) },
    workspaceHome: home,
    antigravityProxy: oldProxy,
    prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
  });
  oldAdapter.jackOrigin = ORIGIN;
  await oldAdapter.writeConnectors(workspace, {
    servers: [makeJack("tok-old")],
    scope: SCOPE,
    instanceId: "antigravity",
  });
  const oldUrl = JSON.parse(fs.readFileSync(path.join(workspace, ANTIGRAVITY_FILE), "utf8")).mcpServers.jack.serverUrl;

  // Desktop restarts -> new proxy on a different loopback port, empty warmAntigravityThreads.
  const newProxy = createAntigravityMcpProxy();
  t.after(() => newProxy.close());
  await newProxy.ensureStarted();

  const detail = makeV2Detail(threadId, {
    runStatus: "interrupted",
    providerSessionStatus: "stopped",
    providerThreadStatus: "idle",
  });
  detail.projection.thread.worktreePath = workspace;

  const shellSummary = shellThreadToV1({
    id: threadId,
    projectId: "proj-1",
    title: "Antigravity Continuity",
    worktreePath: workspace,
    runtimeMode: "full-access",
    interactionMode: "default",
    modelSelection: { instanceId: "antigravity", model: AG.model, options: [{ id: "thought_level", value: "high" }] },
    status: "interrupted",
    activeRunId: null,
    providerInstanceId: "antigravity",
    updatedAt: "2026-12-14T10:01:00.000Z",
  });

  const dispatchedCommands = [];
  const client = {
    protocolVersion: V2_PROTOCOL,
    protocol: async () => V2_PROTOCOL,
    getSettings: async () => ({}),
    cachedShell: async () => ({ projects: [{ id: "proj-1", workspaceRoot: workspace }], threads: [shellSummary] }),
    threadShell: async () => shellSummary,
    threadDetailBounded: async () => detail,
    thread: async () => threadDetailToV1(detail, threadId),
    dispatch: async (cmd) => {
      dispatchedCommands.push(cmd);
      return { sequence: dispatchedCommands.length, protocol: V2_PROTOCOL };
    },
  };

  const newAdapter = new LoopbackRuntimeAdapter({
    client,
    workspaceHome: home,
    antigravityProxy: newProxy,
    prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
    continueImpl: continueThread,
  });
  newAdapter.jackOrigin = ORIGIN;

  await newAdapter.continue({
    threadId,
    message: "Continue after Desktop restart",
    messageId: "m-after-restart",
    turnCommandId: "cmd-after-restart",
    ...AG,
    ...makeConnectors([makeJack("tok-new")]),
  });

  const updatedUrl = JSON.parse(fs.readFileSync(path.join(workspace, ANTIGRAVITY_FILE), "utf8")).mcpServers.jack.serverUrl;
  assert.notEqual(updatedUrl, oldUrl, "mcp_config.json updated to new loopback proxy port");
  assert.deepEqual(
    dispatchedCommands.filter((c) => c.type === "thread.session.stop"),
    [],
    "already-stopped session must not dispatch thread.session.stop",
  );
  const turnStarts = dispatchedCommands.filter((c) => c.type === "thread.turn.start");
  assert.equal(turnStarts.length, 1, "existing conversation must NOT inject synthetic READY warm-up after restart");
  assert.equal(turnStarts[0].message.text, "Continue after Desktop restart");
});

test("orchestrate.mjs + t3-v2.mjs: interrupted/cancelled V2 run maps to session.status 'stopped' (never 'error') so thread.continue dispatches 0 thread.session.stop", async () => {
  const threadId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  for (const runStatus of ["interrupted", "cancelled"]) {
    const detail = makeV2Detail(threadId, { runStatus });
    const mapped = threadDetailToV1(detail, threadId);
    assert.equal(mapped.thread.session.status, "stopped", `${runStatus} must map to stopped, not error`);
    assert.equal(mapped.thread.session.sourceStatus, runStatus);

    const dispatched = [];
    const client = {
      protocol: async () => V2_PROTOCOL,
      getSettings: async () => ({}),
      rpc: async () => ({}),
      thread: async () => mapped,
      dispatch: async (cmd) => {
        dispatched.push(cmd.type);
        return { accepted: true, sequence: dispatched.length };
      },
    };

    await applyIntent(client, {
      action: "thread.continue",
      threadId,
      text: "Follow-up after stop",
      runtimeMode: "full-access",
    }, { wait: false });

    assert.deepEqual(dispatched, ["thread.turn.start"], `thread.continue after ${runStatus} must not dispatch thread.session.stop`);
  }
});

test("restartIdleSession is never called when refreshing MCP bearer token on an existing Antigravity workspace", async (t) => {
  const { home, workspace } = makeBotWorkspace(t, "token-refresh-no-restart-");
  const threadId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const proxy = createAntigravityMcpProxy();
  t.after(() => proxy.close());
  await proxy.ensureStarted();

  let restartCalls = 0;
  const adapter = new LoopbackRuntimeAdapter({
    client: { getSettings: async () => ({}) },
    workspaceHome: home,
    antigravityProxy: proxy,
    prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
  });
  adapter.jackOrigin = ORIGIN;

  await adapter.writeConnectors(workspace, {
    servers: [makeJack("tok-1")],
    scope: SCOPE,
    instanceId: "antigravity",
    restartIdleSession: async () => {
      restartCalls += 1;
      return { restarted: true, reason: "stopped_live_session" };
    },
  });
  // First write creates mcp_config.json (didn't exist before), so 1 initial check.
  const callsAfterFirst = restartCalls;

  // Token refresh #1, #2, #3 -> 0 restarts!
  for (const tok of ["tok-2", "tok-3", "tok-4"]) {
    await adapter.writeConnectors(workspace, {
      servers: [makeJack(tok)],
      scope: SCOPE,
      instanceId: "antigravity",
      restartIdleSession: async () => {
        restartCalls += 1;
        return restartIdleSession({}, threadId, tok);
      },
    });
  }
  assert.equal(restartCalls, callsAfterFirst, "rotating upstream Jack bearer token must never trigger restartIdleSession");
});
