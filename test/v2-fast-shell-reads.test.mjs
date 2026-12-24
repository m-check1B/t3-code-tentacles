import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { T3Client } from "../src/t3-client.mjs";
import { continueThread } from "../src/bridge.mjs";
import { threadTurnInterrupt, threadTurnStart } from "../src/orchestrate.mjs";
import { ANTIGRAVITY_WARMUP_PROMPT, LoopbackRuntimeAdapter, REMOTE_RPC_METHODS, RemoteRpcShim, THREAD_SHELL_RPC_METHOD } from "../src/outbound-pairer.mjs";
import { ensureLocalTalkWorkspace } from "../src/local-talk-workspace.mjs";
import { T3V2UnsupportedError } from "../src/t3-v2.mjs";

const THREAD_ID = "12345678-1111-4111-8111-111111111111";
const PRIVATE_THREAD_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT_ID = "proj-1";
const PRIVATE_PROJECT_ID = "proj-private";
const ORIGIN = "https://jack.example";
const SCOPE = { businessId: "11111111-1111-4111-8111-111111111111", seatId: "22222222-2222-4222-8222-222222222222", agentId: "33333333-3333-4333-8333-333333333333" };
const SEAT_DIGEST = createHash("sha256").update(`${SCOPE.businessId}:${SCOPE.seatId}`).digest("hex");

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const html = () => new Response("<!doctype html><html></html>", { status: 200, headers: { "content-type": "text/html" } });

function makeShellThread({
  id = THREAD_ID,
  projectId = PROJECT_ID,
  title = "Long Running Thread",
  runtimeMode = "full-access",
  status = "completed",
  activeRunId = null,
  instanceId = "codex",
  model = "gpt-5.6-sol",
  worktreePath = null,
  updatedAt = "2026-12-12T20:00:00.000Z",
} = {}) {
  return {
    id,
    projectId,
    title,
    runtimeMode,
    interactionMode: "default",
    status,
    activeRunId,
    providerInstanceId: instanceId,
    modelSelection: {
      instanceId,
      model,
      options: [{ id: "reasoningEffort", value: "high" }],
    },
    worktreePath,
    updatedAt,
  };
}

test("T3Client.threadShell caches shell reads with single-flight coalescing, respects fresh:true, and invalidates on dispatch", async () => {
  let clock = 10_000;
  let shellFetches = 0;
  let runtimeMode = "approval-required";
  let releaseDelayedShell = null;
  let delayNextShell = false;

  const client = new T3Client({
    orchestrationProtocol: 2,
    token: "synthetic",
    shellCacheTtlMs: 1_500,
    now: () => clock,
    fetchImpl: async (url) => {
      const { pathname } = new URL(url);
      assert.equal(pathname, "/api/orchestration/shell");
      shellFetches += 1;
      const modeAtStart = runtimeMode;
      if (delayNextShell) {
        delayNextShell = false;
        await new Promise((resolve) => { releaseDelayedShell = resolve; });
      }
      return json({
        schemaVersion: 2,
        snapshotSequence: shellFetches,
        projects: [{ id: PROJECT_ID, workspaceRoot: "/synthetic/workspace" }],
        threads: [makeShellThread({ runtimeMode: modeAtStart })],
      });
    },
  });
  client.rpc = async (_method, payload) => {
    if (payload.type === "thread.runtime-mode.set") runtimeMode = payload.runtimeMode;
    return { sequence: 1 };
  };

  // 1. Concurrent calls share a single HTTP request.
  const [a, b, c] = await Promise.all([
    client.threadShell(THREAD_ID),
    client.threadShell(THREAD_ID),
    client.threadShell(THREAD_ID),
  ]);
  assert.equal(shellFetches, 1);
  assert.equal(a.runtimeMode, "approval-required");
  assert.equal(b.id, THREAD_ID);
  assert.equal(c.id, THREAD_ID);

  // 2. Subsequent call within TTL hits cache (0 extra fetches).
  clock += 1_000;
  const cached = await client.threadShell(THREAD_ID);
  assert.equal(shellFetches, 1);
  assert.equal(cached.runtimeMode, "approval-required");

  // 3. fresh:true bypasses cache and updates it.
  runtimeMode = "full-access";
  const fresh = await client.threadShell(THREAD_ID, { fresh: true });
  assert.equal(shellFetches, 2);
  assert.equal(fresh.runtimeMode, "full-access");

  // 4. After TTL expiry, next call refreshes.
  clock += 1_600;
  await client.threadShell(THREAD_ID);
  assert.equal(shellFetches, 3);

  // 5. In-flight pre-dispatch shell read cannot overwrite post-dispatch cache invalidation.
  clock += 2_000;
  runtimeMode = "approval-required";
  delayNextShell = true;
  const stalePromise = client.threadShell(THREAD_ID);
  await new Promise((resolve) => setTimeout(resolve, 10));
  await client.dispatch({ type: "thread.runtime-mode.set", commandId: "cmd-mode", threadId: THREAD_ID, runtimeMode: "full-access" });
  assert.equal(runtimeMode, "full-access");
  releaseDelayedShell();
  const staleResult = await stalePromise;
  assert.equal(staleResult.runtimeMode, "approval-required");

  // Next non-fresh read MUST NOT see the stale pre-dispatch payload.
  const postDispatch = await client.threadShell(THREAD_ID);
  assert.equal(postDispatch.runtimeMode, "full-access");
  assert.equal(shellFetches, 5);
});

test("T3Client.dispatch on V2 makes 0 full thread downloads when shell contains thread, preserves runtimeMode guard and missing-thread fallback", async () => {
  let shellCalls = 0;
  let fullThreadCalls = 0;
  let mode = "approval-required";
  let includeInShell = true;
  let shellStatus = "running";
  let activeRunId = "run:thread:active:1";
  const rpcs = [];

  const client = new T3Client({
    orchestrationProtocol: 2,
    token: "synthetic",
    fetchImpl: async (url) => {
      const { pathname } = new URL(url);
      if (pathname === "/api/orchestration/shell") {
        shellCalls += 1;
        return json({
          schemaVersion: 2,
          snapshotSequence: shellCalls,
          projects: [{ id: PROJECT_ID, workspaceRoot: "/synthetic/workspace" }],
          threads: includeInShell
            ? [makeShellThread({ runtimeMode: mode, status: shellStatus, activeRunId })]
            : [],
        });
      }
      if (pathname === `/api/orchestration/threads/${THREAD_ID}`) {
        fullThreadCalls += 1;
        return json({
          snapshotSequence: 99,
          projection: {
            thread: { id: THREAD_ID, projectId: PROJECT_ID, runtimeMode: mode },
            runs: activeRunId ? [{ id: activeRunId, ordinal: 1, status: shellStatus }] : [],
          },
        });
      }
      return new Response("", { status: 404 });
    },
  });
  client.rpc = async (method, payload, { beforeSend } = {}) => {
    if (beforeSend) await beforeSend();
    rpcs.push([method, payload.type, payload]);
    if (payload.type === "thread.runtime-mode.set") mode = payload.runtimeMode;
    return { sequence: rpcs.length };
  };

  // 1. thread.turn.start verifies runtimeMode via shell with 0 full thread downloads.
  const res = await client.dispatch(threadTurnStart({
    commandId: "cmd-1",
    threadId: THREAD_ID,
    messageId: "msg-1",
    text: "hello",
    runtimeMode: "full-access",
  }));
  assert.equal(res.protocol, 2);
  assert.equal(fullThreadCalls, 0, "beforeSend must not download full thread when shell contains it");
  assert.equal(shellCalls, 1);

  // 2. If runtimeMode flips before message.dispatch, beforeSend refuses before sending message.
  client.rpc = async (method, payload, { beforeSend } = {}) => {
    if (payload.type === "thread.runtime-mode.set") {
      mode = "approval-required"; // Simulate competing mode change.
      return { sequence: 10 };
    }
    if (beforeSend) await beforeSend();
    rpcs.push([method, payload.type, payload]);
    return { sequence: 11 };
  };
  await assert.rejects(
    client.dispatch(threadTurnStart({
      commandId: "cmd-race",
      threadId: THREAD_ID,
      messageId: "msg-race",
      text: "blocked",
      runtimeMode: "full-access",
    })),
    (err) => err instanceof T3V2UnsupportedError && /runtime mode prerequisite/.test(err.message),
  );
  assert.equal(fullThreadCalls, 0, "refusal still uses lightweight shell without full thread download");

  // 3. thread.turn.interrupt without turnId reads activeRunId from shell (0 full thread downloads).
  const interruptRpcs = [];
  client.rpc = async (method, payload) => {
    interruptRpcs.push([method, payload]);
    return { sequence: 20 };
  };
  await client.dispatch(threadTurnInterrupt({ commandId: "cmd-int", threadId: THREAD_ID }));
  assert.equal(fullThreadCalls, 0);
  assert.deepEqual(interruptRpcs, [["orchestration.dispatchCommand", {
    type: "run.interrupt",
    commandId: "cmd-int",
    threadId: THREAD_ID,
    runId: "run:thread:active:1",
  }]]);

  // 4. Fallback to full /threads/:id when thread is absent from shell (e.g. archived/newly created).
  includeInShell = false;
  mode = "full-access";
  client.rpc = async (method, payload, { beforeSend } = {}) => {
    if (beforeSend) await beforeSend();
    if (payload.type === "thread.runtime-mode.set") mode = payload.runtimeMode;
    return { sequence: 30 };
  };
  await client.dispatch(threadTurnStart({
    commandId: "cmd-fallback",
    threadId: THREAD_ID,
    messageId: "msg-fallback",
    text: "fallback",
    runtimeMode: "full-access",
  }));
  assert.equal(fullThreadCalls, 1, "falls back to full thread detail only when missing from shell");
});

test("T3Client.turnResult and LoopbackRuntimeAdapter.turnResult poll lightweight shell while exact run is active, then read full detail on completion or includeProgress", async () => {
  let shellCalls = 0;
  let fullThreadCalls = 0;
  let runStatus = "running";
  let shellActiveRunId = "run:thread:fast:ordinal:729";
  let shellStatus = "running";
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tentacles-fast-turn-")));

  try {
    const client = new T3Client({
      orchestrationProtocol: 2,
      token: "synthetic",
      fetchImpl: async (url) => {
        const { pathname } = new URL(url);
        if (pathname === "/api/orchestration/turn-result") return html();
        if (pathname === "/api/orchestration/shell") {
          shellCalls += 1;
          return json({
            schemaVersion: 2,
            snapshotSequence: shellCalls,
            projects: [{ id: PROJECT_ID, workspaceRoot: ws }],
            threads: [makeShellThread({
              status: shellStatus,
              activeRunId: shellActiveRunId,
              instanceId: "antigravity",
              model: "gemini-4-neon",
            })],
          });
        }
        if (pathname === `/api/orchestration/threads/${THREAD_ID}`) {
          fullThreadCalls += 1;
          return json({
            snapshotSequence: 50,
            projection: {
              updatedAt: "2026-12-12T20:00:05.000Z",
              thread: {
                id: THREAD_ID,
                projectId: PROJECT_ID,
                title: "TOP G",
                runtimeMode: "full-access",
                interactionMode: "default",
                modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
              },
              runs: [{
                id: "run:thread:fast:ordinal:729",
                ordinal: 729,
                userMessageId: "msg-729",
                status: runStatus,
                providerInstanceId: "antigravity",
                modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
              }],
              messages: [
                { id: "msg-729", role: "user", runId: "run:thread:fast:ordinal:729", text: "status?" },
                {
                  id: "asst-729",
                  role: "assistant",
                  runId: "run:thread:fast:ordinal:729",
                  text: runStatus === "completed" ? "All done!" : "Working on it...",
                  streaming: runStatus !== "completed",
                },
              ],
              turnItems: [],
              providerThreads: [{ providerInstanceId: "antigravity", status: "active" }],
              runtimeRequests: [],
            },
          });
        }
        return new Response("", { status: 404 });
      },
    });
    client.rpc = async (tag) => {
      if (tag === "server.getConfig") {
        return {
          environment: { orchestrationProtocolVersion: 2, capabilities: { freshContext: true } },
          providers: [{ instanceId: "antigravity", enabled: true, installed: true }],
        };
      }
      return { sequence: 1 };
    };

    const tuple = { threadId: THREAD_ID, messageId: "msg-729", turnCommandId: "cmd-729" };

    // A. Direct T3Client.turnResult:
    // Poll 1 discovers turnId (1 full thread read).
    const c1 = await client.turnResult(tuple);
    assert.equal(c1.state, "pending");
    assert.equal(c1.turnId, "run:thread:fast:ordinal:729");
    assert.equal(fullThreadCalls, 1);

    // Polls 2 & 3 while exact same run is active use shell ONLY (0 extra full thread reads).
    const c2 = await client.turnResult(tuple);
    const c3 = await client.turnResult(tuple);
    assert.equal(c2.state, "pending");
    assert.equal(c2.turnId, "run:thread:fast:ordinal:729");
    assert.equal(c3.state, "pending");
    assert.equal(fullThreadCalls, 1, "must not re-download full thread while exact turnId is still running");
    assert.equal(shellCalls, 2);

    // B. LoopbackRuntimeAdapter.turnResult:
    const adapter = new LoopbackRuntimeAdapter({ client, allowedWorkspaces: [ws] });
    // Poll 1 discovers turnId (1 full thread read).
    const a1 = await adapter.turnResult(tuple);
    assert.equal(a1.state, "pending");
    assert.equal(a1.turnId, "run:thread:fast:ordinal:729");
    assert.equal(fullThreadCalls, 2);

    // Polls 2 & 3 without includeProgress use lightweight shell ONLY (0 extra full thread reads).
    const a2 = await adapter.turnResult(tuple);
    const a3 = await adapter.turnResult(tuple);
    assert.equal(a2.state, "pending");
    assert.equal(a2.turnId, "run:thread:fast:ordinal:729");
    assert.equal(a3.state, "pending");
    assert.equal(fullThreadCalls, 2, "pairer non-progress polls must use shell while exact turnId is active");

    // Poll with includeProgress:true still fetches full detail so live streaming text is returned.
    const aProg = await adapter.turnResult({ ...tuple, includeProgress: true });
    assert.equal(aProg.state, "pending");
    assert.match(aProg.progress.text, /Working on it/);
    assert.equal(fullThreadCalls, 3);

    // When a DIFFERENT run starts after ours completed, shell activeTurnId changes -> triggers full read & returns succeeded!
    runStatus = "completed";
    shellStatus = "running";
    shellActiveRunId = "run:thread:fast:ordinal:730";
    const done = await adapter.turnResult(tuple);
    assert.equal(done.state, "succeeded");
    assert.equal(done.outputText, "All done!");
    assert.equal(fullThreadCalls, 4);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("LoopbackRuntimeAdapter.continue on native V2 makes 0 full thread downloads across fresh turns, deliveryIntent, replays, and enforces workspace scope", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tentacles-v41-home-")));
  const ws = path.join(home, ".jack-local-scratch", "seats", SEAT_DIGEST, "agents", SCOPE.agentId);
  const privateWs = path.join(home, "private-project");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(privateWs, { recursive: true });

  try {
    let shellCalls = 0;
    let fullThreadCalls = 0;
    let currentStatus = "completed";
    let currentActiveRunId = null;
    const dispatchedPayloads = [];

    const client = new T3Client({
      orchestrationProtocol: 2,
      token: "synthetic",
      fetchImpl: async (url) => {
        const { pathname } = new URL(url);
        if (pathname === "/api/orchestration/turn-result") return html();
        if (pathname === "/api/orchestration/shell") {
          shellCalls += 1;
          return json({
            schemaVersion: 2,
            snapshotSequence: shellCalls,
            projects: [
              { id: PROJECT_ID, workspaceRoot: ws },
              { id: PRIVATE_PROJECT_ID, workspaceRoot: privateWs },
            ],
            threads: [
              makeShellThread({
                id: THREAD_ID,
                projectId: PROJECT_ID,
                status: currentStatus,
                activeRunId: currentActiveRunId,
              }),
              makeShellThread({
                id: PRIVATE_THREAD_ID,
                projectId: PRIVATE_PROJECT_ID,
                status: "completed",
                activeRunId: null,
              }),
            ],
          });
        }
        if (pathname.startsWith("/api/orchestration/threads/")) {
          fullThreadCalls += 1;
          throw new Error(`Unexpected full thread download: ${pathname}`);
        }
        return new Response("", { status: 404 });
      },
    });
    client.rpc = async (method, payload, { beforeSend } = {}) => {
      if (beforeSend) await beforeSend();
      if (method === "server.getConfig") {
        return {
          environment: { orchestrationProtocolVersion: 2, capabilities: { freshContext: true } },
          providers: [{ instanceId: "codex", enabled: true, installed: true }],
        };
      }
      dispatchedPayloads.push(payload);
      if (payload.type === "message.dispatch") {
        currentStatus = "running";
        if (!currentActiveRunId) currentActiveRunId = `run:thread:${THREAD_ID}:ordinal:${dispatchedPayloads.length}`;
      }
      return { sequence: dispatchedPayloads.length };
    };

    const adapter = new LoopbackRuntimeAdapter({
      client,
      workspaceHome: home,
      prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
      continueImpl: continueThread,
    });

    // 1. Out-of-scope private thread refuses upfront with 0 full thread reads and 0 dispatches.
    await assert.rejects(
      adapter.continue({
        threadId: PRIVATE_THREAD_ID,
        message: "secret",
        instanceId: "codex",
        model: "gpt-5.6-sol",
        runtimeMode: "full-access",
      }),
      /outside the Bot workspace root/,
    );
    assert.equal(fullThreadCalls, 0);
    assert.equal(dispatchedPayloads.length, 0);

    // 2. Normal fresh continue with deliveryIntent:"auto" makes 0 full thread downloads and acks turnId from shell!
    const first = await adapter.continue({
      threadId: THREAD_ID,
      message: "Hello TOP G",
      messageId: "msg-v41-1",
      turnCommandId: "cmd-v41-1",
      instanceId: "codex",
      model: "gpt-5.6-sol",
      runtimeMode: "full-access",
      deliveryIntent: "auto",
    });
    assert.equal(fullThreadCalls, 0, "fresh V2 continue must make 0 full thread downloads");
    assert.equal(first.delivery.deliveredAs, "turn");
    assert.equal(first.delivery.turnId, currentActiveRunId);

    // 3. Same-process idempotent replay makes 0 full thread downloads and 0 extra dispatches.
    const countAfterFirst = dispatchedPayloads.length;
    const replay = await adapter.continue({
      threadId: THREAD_ID,
      message: "Hello TOP G",
      messageId: "msg-v41-1",
      turnCommandId: "cmd-v41-1",
      instanceId: "codex",
      model: "gpt-5.6-sol",
      runtimeMode: "full-access",
      deliveryIntent: "auto",
    });
    assert.equal(fullThreadCalls, 0);
    assert.equal(dispatchedPayloads.length, countAfterFirst, "replay must not dispatch again");
    assert.equal(replay.messageId, "msg-v41-1");

    // 4. Changed input with reused messageId is rejected with 0 full thread downloads.
    await assert.rejects(
      adapter.continue({
        threadId: THREAD_ID,
        message: "Tampered input",
        messageId: "msg-v41-1",
        turnCommandId: "cmd-v41-1",
        instanceId: "codex",
        model: "gpt-5.6-sol",
        runtimeMode: "full-access",
      }),
      /different input/,
    );
    assert.equal(fullThreadCalls, 0);

    // 5. Steer & queue while active turn is running make 0 full thread downloads and ack cleanly.
    const steered = await adapter.continue({
      threadId: THREAD_ID,
      message: "Steer note",
      messageId: "msg-v41-steer",
      turnCommandId: "cmd-v41-steer",
      instanceId: "codex",
      model: "gpt-5.6-sol",
      runtimeMode: "full-access",
      deliveryIntent: "steer",
    });
    assert.equal(fullThreadCalls, 0);
    assert.equal(steered.delivery.deliveredAs, "steer");
    assert.equal(steered.delivery.turnId, currentActiveRunId);

    const queued = await adapter.continue({
      threadId: THREAD_ID,
      message: "Queue note",
      messageId: "msg-v41-queue",
      turnCommandId: "cmd-v41-queue",
      instanceId: "codex",
      model: "gpt-5.6-sol",
      runtimeMode: "full-access",
      deliveryIntent: "queue",
    });
    assert.equal(fullThreadCalls, 0);
    assert.equal(queued.delivery.deliveredAs, "queue");
    assert.equal(queued.delivery.turnId, null);
    assert.equal(queued.delivery.activeRunId, currentActiveRunId);

    // 6. threadShell() reports live running status fast (0 full thread downloads) and enforces scope.
    const live = await adapter.threadShell({ threadId: THREAD_ID });
    assert.equal(fullThreadCalls, 0);
    assert.equal(live.status, "generating");
    assert.equal(live.sessionStatus, "running");
    assert.equal(live.sourceStatus, "running");
    assert.equal(live.activeTurnId, currentActiveRunId);
    assert.equal(live.runtimeMode, "full-access");

    await assert.rejects(() => adapter.threadShell({ threadId: PRIVATE_THREAD_ID }), /outside the Bot workspace root/);

    // 7. thread-shell RPC is opt-in (never in default REMOTE_RPC_METHODS so Sphere pair.bind stays compatible).
    assert.equal(REMOTE_RPC_METHODS.includes(THREAD_SHELL_RPC_METHOD), false);
    const defaultShim = new RemoteRpcShim(adapter);
    const rejected = await defaultShim.handle({ version: 1, type: "rpc.request", id: "ts-1", method: THREAD_SHELL_RPC_METHOD, params: { threadId: THREAD_ID } });
    assert.equal(rejected.type, "rpc.error");
    const enabledShim = new RemoteRpcShim(adapter, { enableThreadShell: true });
    const accepted = await enabledShim.handle({ version: 1, type: "rpc.request", id: "ts-2", method: THREAD_SHELL_RPC_METHOD, params: { threadId: THREAD_ID } });
    assert.equal(accepted.type, "rpc.result");
    assert.equal(accepted.result.activeTurnId, currentActiveRunId);
    assert.equal(fullThreadCalls, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Antigravity freshProviderContext warm-up on V2 makes 0 full thread downloads (one bounded read after shell turns idle) and subsequent turns make 0", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tentacles-v41-ag-")));
  const ws = path.join(home, ".jack-local-scratch", "seats", SEAT_DIGEST, "agents", SCOPE.agentId);
  fs.mkdirSync(ws, { recursive: true });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  let fullThreadCalls = 0;
  let shellCalls = 0;
  let warmupBoundedCalls = 0;
  let warmupRun = null;
  let warmupShellPolls = 0;
  let providerStatus = "not_loaded";
  const messages = [];
  const runs = [];
  let adapterRef = null;

  const makeProjectionPayload = () => json({
    snapshotSequence: 100,
    projection: {
      updatedAt: "2026-12-12T20:00:10.000Z",
      thread: {
        id: THREAD_ID,
        projectId: PROJECT_ID,
        title: "TOP G",
        runtimeMode: "full-access",
        interactionMode: "default",
        modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
      },
      runs,
      messages,
      turnItems: [],
      providerThreads: [{ providerInstanceId: "antigravity", status: providerStatus, pendingBackgroundTasks: [] }],
      runtimeRequests: [],
    },
  });

  const client = new T3Client({
    orchestrationProtocol: 2,
    token: "synthetic",
    fetchImpl: async (url) => {
      const { pathname } = new URL(url);
      if (pathname === "/api/orchestration/turn-result") return html();
      if (pathname === "/api/orchestration/shell") {
        shellCalls += 1;
        // Keep warmup running for 2 shell polls, then transition to completed/idle.
        let status = "completed";
        let activeRunId = null;
        if (warmupRun && warmupRun.status === "running") {
          warmupShellPolls += 1;
          if (warmupShellPolls < 3) {
            status = "running";
            activeRunId = warmupRun.id;
          } else {
            warmupRun.status = "completed";
            messages.push({ id: `asst-${warmupRun.id}`, role: "assistant", runId: warmupRun.id, text: "READY", streaming: false });
          }
        }
        return json({
          schemaVersion: 2,
          snapshotSequence: shellCalls,
          projects: [{ id: PROJECT_ID, workspaceRoot: ws }],
          threads: [makeShellThread({
            id: THREAD_ID,
            projectId: PROJECT_ID,
            status,
            activeRunId,
            instanceId: "antigravity",
            model: "gemini-4-neon",
          })],
        });
      }
      if (pathname === `/api/orchestration/threads/${THREAD_ID}/bounded`) {
        if (warmupRun) warmupBoundedCalls += 1;
        return makeProjectionPayload();
      }
      if (pathname === `/api/orchestration/threads/${THREAD_ID}`) {
        fullThreadCalls += 1;
        return makeProjectionPayload();
      }
      return new Response("", { status: 404 });
    },
  });
  client.rpc = async (method, payload, { beforeSend } = {}) => {
    if (beforeSend) await beforeSend();
    if (method === "server.getConfig") {
      return {
        environment: { orchestrationProtocolVersion: 2, capabilities: { freshContext: true } },
        providers: [{ instanceId: "antigravity", enabled: true, installed: true }],
      };
    }
    if (payload.type === "thread.stop") {
      providerStatus = "closed";
      return { sequence: runs.length + 1 };
    }
    if (payload.type === "message.dispatch") {
      providerStatus = "idle";
      const runId = `run:thread:${THREAD_ID}:ordinal:${runs.length + 1}`;
      const run = {
        id: runId,
        ordinal: runs.length + 1,
        userMessageId: payload.messageId,
        status: payload.text === ANTIGRAVITY_WARMUP_PROMPT ? "running" : "completed",
        providerInstanceId: "antigravity",
        modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
        ...(payload.freshProviderContext === true || payload.freshContext === true ? { freshContext: true } : {}),
      };
      runs.push(run);
      messages.push({ id: payload.messageId, role: "user", runId, text: payload.text });
      if (payload.text === ANTIGRAVITY_WARMUP_PROMPT) {
        warmupRun = run;
        warmupShellPolls = 0;
        // Simulate real agy acp lazy MCP discovery handshake (initialize -> notifications/initialized -> tools/list)
        // hitting the loopback proxy during warm-up.
        const jackEntry = adapterRef?.antigravityProxy?.entryFor(ws, "jack");
        if (jackEntry) {
          void (async () => {
            try {
              const initRes = await fetch(jackEntry.serverUrl, {
                method: "POST",
                headers: { Authorization: jackEntry.headers.Authorization, "Content-Type": "application/json" },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
              });
              const sid = initRes.headers.get("mcp-session-id");
              if (!initRes.ok || !sid) return;
              await fetch(jackEntry.serverUrl, {
                method: "POST",
                headers: { Authorization: jackEntry.headers.Authorization, "Content-Type": "application/json", "Mcp-Session-Id": sid },
                body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
              });
              await fetch(jackEntry.serverUrl, {
                method: "POST",
                headers: { Authorization: jackEntry.headers.Authorization, "Content-Type": "application/json", "Mcp-Session-Id": sid },
                body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
              });
            } catch {}
          })();
        }
      } else {
        messages.push({ id: `asst-${runId}`, role: "assistant", runId, text: "Real answer", streaming: false });
      }
    }
    return { sequence: runs.length };
  };

  const { createAntigravityMcpProxy } = await import("../src/antigravity-mcp-proxy.mjs");
  const mockProxy = createAntigravityMcpProxy({
    fetchImpl: async (_url, init) => {
      const msg = JSON.parse(init.body);
      if (msg.method === "notifications/initialized") {
        return new Response(null, { status: 204, headers: { "Mcp-Session-Id": "up-1" } });
      }
      if (msg.method === "tools/list") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "routines_list" }] } }), {
          status: 200,
          headers: { "Content-Type": "application/json", "Mcp-Session-Id": "up-1" },
        });
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26" } }), {
        status: 200,
        headers: { "Content-Type": "application/json", "Mcp-Session-Id": "up-1" },
      });
    },
  });
  const adapter = new LoopbackRuntimeAdapter({
    client,
    workspaceHome: home,
    antigravityProxy: mockProxy,
    antigravityWarmupTimeoutMs: 2_000,
    antigravityWarmupPollMs: 5,
    antigravityToolsSettleMs: 0,
    prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
    continueImpl: continueThread,
  });
  adapterRef = adapter;
  adapter.jackOrigin = ORIGIN;
  t.after(() => adapter.close());

  const connectorPayload = {
    mcpServers: [{
      name: "jack",
      type: "http",
      url: `${ORIGIN}/mcp`,
      headers: [{ name: "Authorization", value: "Bearer synthetic-turn-token" }],
    }],
    mcpScope: SCOPE,
    mcpExpiresAt: Date.now() + 60_000,
  };

  // 1. Fresh Antigravity turn with Jack MCP connectors:
  //    requireThreadInScope (shell), warmup dispatch (shell), warmup polling (shell),
  //    one bounded read once idle for fresh receipt proof (KRA-12101), real dispatch (shell).
  const first = await adapter.continue({
    threadId: THREAD_ID,
    message: "Real fresh turn",
    messageId: "msg-ag-fresh-1",
    turnCommandId: "cmd-ag-fresh-1",
    instanceId: "antigravity",
    model: "gemini-4-neon",
    runtimeMode: "full-access",
    freshProviderContext: true,
    ...connectorPayload,
  });
  assert.equal(first.messageId, "msg-ag-fresh-1");
  assert.equal(fullThreadCalls, 0, "fresh Antigravity warmup must not download the full thread");
  assert.equal(warmupBoundedCalls, 1, "fresh receipt proof takes one bounded read, only after shell turns idle");
  assert.equal(runs.length, 2, "warmup run + real run");
  assert.equal(adapter.warmAntigravityThreads.has(THREAD_ID), true);

  // 2. Subsequent normal Antigravity turn on the now-warmed thread makes 0 full thread reads and 0 warmup turns!
  const second = await adapter.continue({
    threadId: THREAD_ID,
    message: "Follow-up turn",
    messageId: "msg-ag-follow-2",
    turnCommandId: "cmd-ag-follow-2",
    instanceId: "antigravity",
    model: "gemini-4-neon",
    runtimeMode: "full-access",
    ...connectorPayload,
  });
  assert.equal(second.messageId, "msg-ag-follow-2");
  assert.equal(fullThreadCalls, 0, "warm Antigravity follow-up turn must make 0 additional full thread downloads");
  assert.equal(runs.length, 3, "no second warmup turn on already-warmed thread");
});
