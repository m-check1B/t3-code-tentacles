import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAntigravityMcpProxy } from "../src/antigravity-mcp-proxy.mjs";
import { ANTIGRAVITY_FILE, connectorsNeedRestart, writeBotConnectors } from "../src/bot-connectors.mjs";
import { continueThread, restartIdleSession } from "../src/bridge.mjs";
import { ensureLocalTalkWorkspace } from "../src/local-talk-workspace.mjs";
import { waitForRestartableSession } from "../src/orchestrate.mjs";
import { LoopbackRuntimeAdapter, RemoteRpcShim } from "../src/outbound-pairer.mjs";
import { REFUSALS, refusalOf } from "../src/refusal-codes.mjs";
import { providerProcessState, threadDetailToV1, V2_PROTOCOL } from "../src/t3-v2.mjs";
import { projectThreadEvents, threadEvents } from "../src/thread-events.mjs";

const ORIGIN = "https://jack.example";
const SCOPE = {
  businessId: "11111111-1111-4111-8111-111111111111",
  seatId: "22222222-2222-4222-8222-222222222222",
  agentId: "33333333-3333-4333-8333-333333333333",
};
const SEAT_DIGEST = createHash("sha256").update(`${SCOPE.businessId}:${SCOPE.seatId}`).digest("hex");

function makeBotWorkspace(t, prefix) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  fs.chmodSync(home, 0o700);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, ".jack-local-scratch", "seats", SEAT_DIGEST, "agents", SCOPE.agentId);
  return { home, workspace };
}

function makeJack(token) {
  return {
    name: "jack",
    type: "http",
    url: `${ORIGIN}/mcp`,
    headers: [{ name: "Authorization", value: `Bearer ${token}` }],
  };
}

test("BUG 1 (P0): V2 projection with stopped/detached providerSessions and idle providerThreads reports stopped across all providers", async () => {
  const providers = ["antigravity", "codex", "claudeAgent", "cursor", "opencode"];
  const stoppedStatuses = ["stopped", "error", "closed", "exited"];

  for (const instanceId of providers) {
    const threadId = `aaaaaaaa-aaaa-4aaa-8aaa-${String(providers.indexOf(instanceId) + 1).padStart(12, "0")}`;

    for (const sessStatus of stoppedStatuses) {
      const detail = {
        snapshotSequence: 42,
        projection: {
          thread: {
            id: threadId,
            projectId: "proj-1",
            title: "Bot Talk",
            runtimeMode: "full-access",
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "test-model" },
          },
          runs: [{ id: "run-1", ordinal: 1, status: "completed" }],
          providerSessions: [{
            id: "ps-1",
            providerInstanceId: instanceId,
            status: sessStatus,
            updatedAt: "2026-12-14T06:00:00.000Z",
          }],
          providerThreads: [{
            id: "pt-1",
            providerInstanceId: instanceId,
            providerSessionId: "ps-1",
            status: "idle",
            pendingBackgroundTasks: [],
          }],
          messages: [],
          turnItems: [],
          runtimeRequests: [],
        },
      };

      const v1 = threadDetailToV1(detail, threadId).thread;
      assert.equal(v1.session.status, "stopped", `${instanceId}/${sessStatus}: session.status`);
      assert.equal(v1.session.providerSessionStatus, sessStatus, `${instanceId}/${sessStatus}: providerSessionStatus`);
      assert.equal(v1.session.providerProcessRunning, false, `${instanceId}/${sessStatus}: providerProcessRunning`);
      assert.equal(providerProcessState(v1), "stopped", `${instanceId}/${sessStatus}: providerProcessState`);

      // restartIdleSession MUST return already_stopped immediately without dispatching stop or spinning 5s.
      const dispatched = [];
      const client = {
        protocolVersion: V2_PROTOCOL,
        protocol: async () => V2_PROTOCOL,
        threadDetailBounded: async () => detail,
        thread: async () => threadDetailToV1(detail, threadId),
        dispatch: async (cmd) => {
          dispatched.push(cmd);
          return { sequence: 1, protocol: V2_PROTOCOL };
        },
      };
      const startedAt = Date.now();
      const verdict = await restartIdleSession(client, threadId, "cmd-stopped");
      assert.deepEqual(verdict, { restarted: false, reason: "already_stopped" }, `${instanceId}/${sessStatus}`);
      assert.equal(dispatched.length, 0, `${instanceId}/${sessStatus}: must not dispatch thread.session.stop`);
      assert.ok(Date.now() - startedAt < 1000, `${instanceId}/${sessStatus}: must return immediately`);
    }

    // Detached/empty providerSessions with historical providerThreads[].status === "idle" and no active run.
    const detachedDetail = {
      snapshotSequence: 43,
      projection: {
        thread: {
          id: threadId,
          projectId: "proj-1",
          title: "Bot Talk",
          runtimeMode: "full-access",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test-model" },
        },
        runs: [{ id: "run-1", ordinal: 1, status: "completed" }],
        providerSessions: [],
        providerThreads: [{
          id: "pt-1",
          providerInstanceId: instanceId,
          providerSessionId: null,
          status: "idle",
          pendingBackgroundTasks: [],
        }],
        messages: [],
        turnItems: [],
        runtimeRequests: [],
      },
    };
    const detachedV1 = threadDetailToV1(detachedDetail, threadId).thread;
    assert.equal(detachedV1.session.providerProcessRunning, false, `${instanceId}/detached`);
    assert.equal(providerProcessState(detachedV1), "stopped", `${instanceId}/detached`);
  }
});

test("BUG 1 (P0): V2 projection with genuinely live providerSessions still detects live process and waits for providerSession to stop", async () => {
  const threadId = "bbbbbbbb-bbbb-4bbb-8bbb-000000000001";

  for (const liveStatus of ["running", "ready", "starting", "waiting"]) {
    let sessionStatus = liveStatus;
    const dispatched = [];
    const makeDetail = () => ({
      snapshotSequence: 50,
      projection: {
        thread: {
          id: threadId,
          projectId: "proj-1",
          title: "Live Session Talk",
          runtimeMode: "full-access",
          providerInstanceId: "antigravity",
          modelSelection: { instanceId: "antigravity", model: "gemini-4-argon-high" },
        },
        runs: [{ id: "run-1", ordinal: 1, status: "completed" }],
        providerSessions: [
          { id: "ps-old", providerInstanceId: "antigravity", status: "stopped", updatedAt: "2026-12-14T05:00:00.000Z" },
          { id: "ps-live", providerInstanceId: "antigravity", status: sessionStatus, updatedAt: "2026-12-14T06:00:00.000Z" },
        ],
        // Historical providerThreads stays "idle" even after session stops!
        providerThreads: [{
          id: "pt-1",
          providerInstanceId: "antigravity",
          providerSessionId: "ps-live",
          status: "idle",
          pendingBackgroundTasks: [],
        }],
        messages: [],
        turnItems: [],
        runtimeRequests: [],
      },
    });

    const before = threadDetailToV1(makeDetail(), threadId).thread;
    assert.equal(before.session.providerProcessRunning, true, liveStatus);
    assert.equal(before.session.providerSessionStatus, liveStatus, liveStatus);
    assert.equal(providerProcessState(before), "live", liveStatus);

    const client = {
      protocolVersion: V2_PROTOCOL,
      protocol: async () => V2_PROTOCOL,
      threadDetailBounded: async () => makeDetail(),
      thread: async () => threadDetailToV1(makeDetail(), threadId),
      dispatch: async (cmd) => {
        dispatched.push(cmd);
        if (cmd.type === "thread.session.stop") {
          // providerSessions transitions to "stopped", while providerThreads stays "idle" (exact T3 V2 behavior).
          setTimeout(() => { sessionStatus = "stopped"; }, 15);
        }
        return { sequence: 1, protocol: V2_PROTOCOL };
      },
    };

    const verdict = await restartIdleSession(client, threadId, `cmd-live-${liveStatus}`);
    assert.deepEqual(verdict, { restarted: true, reason: "stopped_live_session" }, liveStatus);
    assert.equal(dispatched.length, 1, liveStatus);
    assert.equal(dispatched[0].type, "thread.session.stop", liveStatus);
    assert.equal(sessionStatus, "stopped", liveStatus);
  }

  // Unrelated provider's live session does not falsely mark an antigravity thread live.
  const crossProvider = threadDetailToV1({
    snapshotSequence: 51,
    projection: {
      thread: {
        id: threadId,
        projectId: "proj-1",
        title: "Switched Provider Talk",
        runtimeMode: "full-access",
        providerInstanceId: "antigravity",
        modelSelection: { instanceId: "antigravity", model: "gemini-4-argon-high" },
      },
      runs: [{ id: "run-1", ordinal: 1, status: "completed" }],
      providerSessions: [
        { id: "ps-codex", providerInstanceId: "codex", status: "ready", updatedAt: "2026-12-14T06:00:00.000Z" },
        { id: "ps-ag", providerInstanceId: "antigravity", status: "stopped", updatedAt: "2026-12-14T06:01:00.000Z" },
      ],
      providerThreads: [{ id: "pt-ag", providerInstanceId: "antigravity", providerSessionId: "ps-ag", status: "idle" }],
      messages: [],
      turnItems: [],
      runtimeRequests: [],
    },
  }, threadId).thread;
  assert.equal(crossProvider.session.providerProcessRunning, false);
  assert.equal(providerProcessState(crossProvider), "stopped");

  // Active run with empty providerSessions still reports live and refuses restart.
  const activeRunDetail = {
    snapshotSequence: 52,
    projection: {
      thread: {
        id: threadId,
        projectId: "proj-1",
        title: "Active Run Talk",
        runtimeMode: "full-access",
        providerInstanceId: "antigravity",
        modelSelection: { instanceId: "antigravity", model: "gemini-4-argon-high" },
      },
      runs: [{ id: "run-active", ordinal: 2, status: "running" }],
      providerSessions: [],
      providerThreads: [{ id: "pt-ag", providerInstanceId: "antigravity", providerSessionId: null, status: "active" }],
      messages: [],
      turnItems: [],
      runtimeRequests: [],
    },
  };
  const activeRunV1 = threadDetailToV1(activeRunDetail, threadId).thread;
  assert.equal(activeRunV1.session.providerProcessRunning, true);
  assert.equal(providerProcessState(activeRunV1), "live");
  await assert.rejects(
    restartIdleSession({
      protocolVersion: V2_PROTOCOL,
      protocol: async () => V2_PROTOCOL,
      threadDetailBounded: async () => activeRunDetail,
    }, threadId, "cmd-active"),
    /This Talk is still answering/,
  );
});

test("BUG 1 (P0) E2E: Desktop restart changes Antigravity proxy port -> stopped V2 session skips 5s deadlock and rewrites mcp_config.json", async (t) => {
  const { home, workspace } = makeBotWorkspace(t, "jack46-ag-restart-");
  await ensureLocalTalkWorkspace(workspace, { home });

  // Simulate previous Desktop run's stale ephemeral loopback port in .antigravity/mcp_config.json.
  const staleProxy = createAntigravityMcpProxy();
  t.after(() => staleProxy.close());
  await staleProxy.ensureStarted();
  writeBotConnectors(workspace, true, [makeJack("old-token")], {
    instanceId: "antigravity",
    antigravity: true,
    antigravityProxy: staleProxy,
  });
  const mcpConfigPath = path.join(workspace, ANTIGRAVITY_FILE);
  const oldConfig = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
  const oldUrl = oldConfig.mcpServers.jack.serverUrl;

  // Simulate Desktop restart: fresh proxy bound to a NEW ephemeral loopback port.
  const newProxy = createAntigravityMcpProxy();
  t.after(() => newProxy.close());
  await newProxy.ensureStarted();
  assert.equal(
    connectorsNeedRestart(workspace, [makeJack("new-token")], { instanceId: "antigravity", antigravityProxy: newProxy }),
    true,
    "stale proxy port must trigger connectorsNeedRestart",
  );

  // T3 Code V2 projection after Antigravity cleanly ran session/close:
  // providerSessions is "stopped" while historical providerThreads stays "idle"!
  const threadId = "cccccccc-cccc-4ccc-8ccc-000000000001";
  const detail = {
    snapshotSequence: 99,
    projection: {
      thread: {
        id: threadId,
        projectId: "proj-1",
        title: "TOP G",
        worktreePath: workspace,
        runtimeMode: "full-access",
        providerInstanceId: "antigravity",
        modelSelection: { instanceId: "antigravity", model: "gemini-4-argon-high" },
      },
      runs: [{ id: "run-1", ordinal: 1, status: "completed" }],
      providerSessions: [{
        id: "ps-closed",
        providerInstanceId: "antigravity",
        status: "stopped",
        updatedAt: "2026-12-14T06:00:00.000Z",
      }],
      providerThreads: [{
        id: "pt-topg",
        providerInstanceId: "antigravity",
        providerSessionId: "ps-closed",
        status: "idle",
        pendingBackgroundTasks: [],
      }],
      messages: [],
      turnItems: [],
      runtimeRequests: [],
    },
  };

  const dispatched = [];
  const client = {
    protocolVersion: V2_PROTOCOL,
    protocol: async () => V2_PROTOCOL,
    getSettings: async () => ({}),
    threadDetailBounded: async () => detail,
    thread: async () => threadDetailToV1(detail, threadId),
    dispatch: async (cmd) => {
      dispatched.push(cmd.type);
      return { sequence: dispatched.length, protocol: V2_PROTOCOL };
    },
  };

  const adapter = new LoopbackRuntimeAdapter({
    client,
    workspaceHome: home,
    antigravityProxy: newProxy,
    prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
    continueImpl: continueThread,
  });
  adapter.jackOrigin = ORIGIN;
  t.after(() => adapter.close());

  // Also confirm isAntigravityCold treats stopped providerSessions + idle providerThreads as cold!
  const mappedThread = threadDetailToV1(detail, threadId).thread;
  adapter.markAntigravityWarm(threadId, { workspace });
  assert.equal(adapter.isAntigravityCold(threadId, mappedThread, { workspace }), true);

  // Execute writeConnectors with real restartIdleSession — MUST NOT deadlock or dispatch thread.session.stop!
  const startedAt = Date.now();
  await adapter.writeConnectors(workspace, {
    servers: [makeJack("new-token")],
    scope: SCOPE,
    instanceId: "antigravity",
    restartIdleSession: () => restartIdleSession(client, threadId, "cmd-after-restart"),
  });
  assert.ok(Date.now() - startedAt < 1000, "must complete immediately without 5s timeout");
  assert.deepEqual(dispatched, [], "must not dispatch thread.session.stop for already-stopped providerSession");

  const updatedConfig = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
  assert.notEqual(updatedConfig.mcpServers.jack.serverUrl, oldUrl, "mcp_config.json must be rewritten with the new proxy port");
  assert.equal(updatedConfig.mcpServers.jack.serverUrl, newProxy.entryFor(workspace, "jack").serverUrl);

  // Wait check: waitForRestartableSession with requireProviderStopped also succeeds immediately.
  const restartable = await waitForRestartableSession(client, threadId, { timeoutMs: 200, intervalMs: 10, requireProviderStopped: true });
  assert.equal(providerProcessState(restartable.thread), "stopped");
});

test("BUG 2: refusal-codes maps T3 projection timeouts to explicit non-unknown codes without leaking ids", async () => {
  const tid = "11111111-1111-4111-8111-111111111111";
  const restartTimeout = new Error(`Timed out waiting for T3 projection: restartable session in thread ${tid}`);
  assert.deepEqual(refusalOf(restartTimeout), {
    code: "t3.session_restart_timeout",
    text: REFUSALS["t3.session_restart_timeout"],
  });
  assert.doesNotMatch(JSON.stringify(refusalOf(restartTimeout)), new RegExp(tid));

  const projectionCases = [
    `Timed out waiting for T3 projection: thread ${tid}`,
    "Timed out waiting for T3 projection: project proj-42",
    `Timed out waiting for T3 projection: message msg-99 in thread ${tid}`,
    `Timed out waiting for message msg-99 in thread ${tid}`,
  ];
  for (const text of projectionCases) {
    const refusal = refusalOf(new Error(text));
    assert.deepEqual(refusal, {
      code: "t3.projection_timeout",
      text: REFUSALS["t3.projection_timeout"],
    }, text);
    assert.doesNotMatch(JSON.stringify(refusal), /11111111|proj-42|msg-99/);
  }

  // Unexpected trailing text / secret must still fail closed to unknown.
  assert.equal(refusalOf(new Error(`Timed out waiting for T3 projection: restartable session in thread ${tid} SECRET`)).code, "unknown");
  assert.equal(refusalOf(new Error("Timed out waiting for T3 projection: /Users/secret/path")).code, "unknown");

  // RemoteRpcShim with refusalCodes: "v1" surfaces the structured code cleanly.
  const logged = [];
  const shim = new RemoteRpcShim(
    { continue: async () => { throw restartTimeout; } },
    { onRefusal: (entry) => logged.push(entry) },
  );
  const reply = await shim.handle({
    version: 1,
    type: "rpc.request",
    id: "r-timeout",
    method: "continue",
    params: { threadId: tid, refusalCodes: "v1" },
  });
  assert.deepEqual(reply.error.data, {
    refusal: {
      code: "t3.session_restart_timeout",
      text: REFUSALS["t3.session_restart_timeout"],
    },
  });
  assert.equal(logged[0].code, "t3.session_restart_timeout");
});

test("BUG 3 (P1): thread-events caps oversized historical messages (>100,000 chars) safely without killing journal sync", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jack46-journal-cap-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const threadId = "dddddddd-dddd-4ddd-8ddd-000000000001";
  const exactMax = "a".repeat(100_000);
  const hugeTopG = "x".repeat(112_063);
  // Put an emoji surrogate pair right across the truncation boundary (100_000 - "\n…[truncated]".length = 99_987).
  const surrogateBoundary = `${"y".repeat(99_986)}\u{1F680}${"z".repeat(5_000)}`;

  const thread = {
    id: threadId,
    session: { status: "stopped" },
    messages: [
      { id: "msg-exact", role: "user", text: exactMax, createdAt: "2026-12-14T01:00:00.000Z" },
      { id: "msg-huge-1", role: "user", text: hugeTopG, createdAt: "2026-12-14T01:01:00.000Z" },
      { id: "msg-huge-2", role: "assistant", text: surrogateBoundary, createdAt: "2026-12-14T01:02:00.000Z" },
      { id: "msg-normal", role: "assistant", text: "Synced cleanly!", createdAt: "2026-12-14T01:03:00.000Z" },
    ],
    activities: [],
  };

  const projected = projectThreadEvents(thread);
  const byId = new Map(projected.events.filter((e) => e.kind === "message").map((e) => [e.payload.messageId, e.payload.text]));

  // Exact 100,000-char message stays untouched.
  assert.equal(byId.get("msg-exact"), exactMax);
  assert.equal(byId.get("msg-exact").length, 100_000);

  // 112,063-char message is safely capped <= 100,000 with truncation marker.
  const capped1 = byId.get("msg-huge-1");
  assert.ok(capped1.length <= 100_000, `capped length ${capped1.length} must be <= 100_000`);
  assert.ok(capped1.endsWith("\n…[truncated]"));
  assert.ok(capped1.startsWith("x".repeat(100)));

  // Surrogate pair at cut boundary is NOT split into a lone high surrogate.
  const capped2 = byId.get("msg-huge-2");
  assert.ok(capped2.length <= 100_000);
  assert.ok(capped2.endsWith("\n…[truncated]"));
  assert.equal(capped2.isWellFormed(), true, "truncated UTF-16 string must remain well-formed");

  assert.equal(byId.get("msg-normal"), "Synced cleanly!");

  // End-to-end threadEvents sync works and is idempotent on subsequent polls!
  const client = { thread: async () => ({ thread }) };
  const firstSync = await threadEvents(client, { threadId, afterSequence: 0, limit: 100 }, { directory: dir });
  assert.equal(firstSync.events.filter((e) => e.kind === "message").length, 4);

  const secondSync = await threadEvents(client, { threadId, afterSequence: firstSync.nextSequence, limit: 100 }, { directory: dir });
  assert.equal(secondSync.events.length, 0);
  assert.equal(secondSync.nextSequence, firstSync.nextSequence);

  // Non-string text or missing id still throws "Invalid thread message".
  assert.throws(
    () => projectThreadEvents({
      id: threadId,
      session: { status: "stopped" },
      messages: [{ id: "msg-bad", role: "user", text: null, createdAt: "2026-12-14T01:00:00.000Z" }],
    }),
    /Invalid thread message/,
  );
  assert.throws(
    () => projectThreadEvents({
      id: threadId,
      session: { status: "stopped" },
      messages: [{ id: "", role: "user", text: "ok", createdAt: "2026-12-14T01:00:00.000Z" }],
    }),
    /Invalid thread message/,
  );
});
