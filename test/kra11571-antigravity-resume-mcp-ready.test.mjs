import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ANTIGRAVITY_WARMUP_PROMPT } from "../src/antigravity.mjs";
import { createAntigravityMcpProxy } from "../src/antigravity-mcp-proxy.mjs";
import { JACK_SERVER_NAME } from "../src/bot-connectors.mjs";
import { continueThread } from "../src/bridge.mjs";
import { ensureLocalTalkWorkspace } from "../src/local-talk-workspace.mjs";
import { LoopbackRuntimeAdapter } from "../src/outbound-pairer.mjs";
import { refusalOf } from "../src/refusal-codes.mjs";
import {
  hasAuthoritativeLiveProviderSession,
  providerProcessState,
  shellThreadToV1,
  threadDetailToV1,
  V2_PROTOCOL,
} from "../src/t3-v2.mjs";

const ORIGIN = "https://jack.example.test";
const SCOPE = Object.freeze({
  businessId: "11111111-1111-4111-8111-111111111111",
  seatId: "22222222-2222-4222-8222-222222222222",
  agentId: "33333333-3333-4333-8333-333333333333",
});
const AG = Object.freeze({
  instanceId: "antigravity",
  model: "gemini-4-neon",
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

function makeV2Detail(threadId, workspace, {
  providerSessionStatus = "stopped",
  providerThreadStatus = "idle",
  runStatus = "completed",
  messages = [
    { id: "m-prev-1", role: "user", text: "Check my routines", runId: "run-prev", createdAt: "2026-12-15T09:00:14.000Z" },
    { id: "m-prev-2", role: "assistant", text: "Checked.", runId: "run-prev", createdAt: "2026-12-15T09:01:36.000Z" },
  ],
} = {}) {
  return {
    snapshotSequence: 20,
    projection: {
      thread: {
        id: threadId,
        projectId: "proj-tutor",
        title: "Tutor",
        worktreePath: workspace,
        runtimeMode: "full-access",
        interactionMode: "default",
        modelSelection: { instanceId: "antigravity", model: AG.model, options: [{ id: "thought_level", value: "high" }] },
        updatedAt: "2026-12-15T09:03:36.000Z",
      },
      runs: [
        {
          id: "run-prev",
          ordinal: 1,
          status: runStatus,
          providerInstanceId: "antigravity",
          requestedAt: "2026-12-15T09:00:14.000Z",
          completedAt: "2026-12-15T09:01:36.000Z",
        },
      ],
      providerSessions: providerSessionStatus === null
        ? []
        : [{ id: "ps-tutor", providerInstanceId: "antigravity", status: providerSessionStatus, updatedAt: "2026-12-15T09:03:36.000Z" }],
      providerThreads: [
        { id: "pt-tutor", providerInstanceId: "antigravity", providerSessionId: "ps-tutor", status: providerThreadStatus, pendingBackgroundTasks: [] },
      ],
      messages,
      turnItems: [],
      runtimeRequests: [],
    },
  };
}

test("KRA-11571: existing Antigravity thread after idle session/close gates real session/prompt until remote MCP tools/list completes (not just initialize), while preserving context", async (t) => {
  const { home, workspace } = makeBotWorkspace(t, "kra11571-resume-");
  const threadId = "903b3aa0-101a-4c4e-a95e-52d141e402db";
  let clock = 1_797_326_000_000;
  const timeline = [];
  const tools = [
    { name: "talk_post" },
    { name: "routines_list" },
    { name: "routine_set_state" },
  ];

  const proxy = createAntigravityMcpProxy({
    now: () => clock,
    fetchImpl: async (_url, init) => {
      const msg = JSON.parse(init.body);
      timeline.push({ event: `upstream:${msg.method}`, at: Date.now() });
      if (msg.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "Content-Type": "application/json", "Mcp-Session-Id": "up-tutor-1" },
        });
      }
      if (msg.method === "notifications/initialized") {
        return new Response(null, { status: 204, headers: { "Mcp-Session-Id": "up-tutor-1" } });
      }
      if (msg.method === "tools/list") {
        // Simulate ~120ms remote RTT to EX63 after initialize/initialized.
        await new Promise((r) => setTimeout(r, 120));
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools } }), {
          status: 200,
          headers: { "Content-Type": "application/json", "Mcp-Session-Id": "up-tutor-1" },
        });
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }), {
        status: 200,
        headers: { "Content-Type": "application/json", "Mcp-Session-Id": "up-tutor-1" },
      });
    },
  });
  t.after(() => proxy.close());
  await proxy.ensureStarted();

  ensureLocalTalkWorkspace(workspace, { home });
  // Simulate an older Turn 1 that completed 15 minutes ago and whose `antigravity acp`
  // process was closed by T3's 2-minute idle `session/close` timeout.
  const detail = makeV2Detail(threadId, workspace, {
    providerSessionStatus: "stopped",
    providerThreadStatus: "idle",
  });
  const shellSummary = shellThreadToV1({
    id: threadId,
    projectId: "proj-tutor",
    title: "Tutor",
    worktreePath: workspace,
    runtimeMode: "full-access",
    interactionMode: "default",
    modelSelection: { instanceId: "antigravity", model: AG.model, options: [{ id: "thought_level", value: "high" }] },
    status: "completed",
    activeRunId: null,
    providerInstanceId: "antigravity",
    updatedAt: "2026-12-15T09:03:36.000Z",
  });

  const dispatched = [];
  let toolsListCompletedAt = null;
  let initializeCompletedAt = null;
  let realPromptDispatchedAt = null;
  let observedToolsListAtRealDispatch = false;
  let observedOnlyInitBeforeToolsList = false;

  const client = {
    protocolVersion: V2_PROTOCOL,
    protocol: async () => V2_PROTOCOL,
    getSettings: async () => ({}),
    cachedShell: async () => ({ projects: [{ id: "proj-tutor", workspaceRoot: workspace }], threads: [shellSummary] }),
    threadShell: async () => shellSummary,
    threadDetailBounded: async () => detail,
    thread: async () => threadDetailToV1(detail, threadId),
    turnResult: async ({ threadId: tid, messageId, turnCommandId }) => ({
      threadId: tid,
      messageId,
      turnCommandId,
      turnId: `run-${turnCommandId}`,
      assistantMessageId: `asst-${turnCommandId}`,
      instanceId: "antigravity",
      model: AG.model,
      effort: "high",
      state: "succeeded",
      outputText: "READY",
    }),
    dispatch: async (cmd) => {
      dispatched.push(cmd);
      if (cmd.type === "thread.turn.start" && cmd.message?.text === ANTIGRAVITY_WARMUP_PROMPT) {
        timeline.push({ event: "dispatch:warmup", at: Date.now() });
        // Simulate T3 spawning fresh `antigravity acp` -> `session/resume` -> `session/prompt`
        // while `antigravity acp`'s async MCP client runs initialize -> notifications/initialized -> tools/list
        // ~200ms later (AFTER warm-up READY has already completed!).
        setTimeout(async () => {
          const entry = proxy.entryFor(workspace, "jack");
          if (!entry) return;
          const initRes = await fetch(entry.serverUrl, {
            method: "POST",
            headers: { Authorization: entry.headers.Authorization, "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
          });
          const sid = initRes.headers.get("mcp-session-id");
          initializeCompletedAt = Date.now();
          // Verify that right after `initialize` completes, `hasObservedDiscovery` is true
          // while `hasObservedToolsList` is STILL false and the real prompt has NOT fired!
          observedOnlyInitBeforeToolsList = proxy.hasObservedDiscovery(workspace, { serverName: "jack" }) === true
            && proxy.hasObservedToolsList(workspace, { serverName: "jack" }) === false
            && realPromptDispatchedAt === null;
          await new Promise((r) => setTimeout(r, 50));
          await fetch(entry.serverUrl, {
            method: "POST",
            headers: { Authorization: entry.headers.Authorization, "Content-Type": "application/json", "Mcp-Session-Id": sid },
            body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
          });
          await new Promise((r) => setTimeout(r, 30));
          const listRes = await fetch(entry.serverUrl, {
            method: "POST",
            headers: { Authorization: entry.headers.Authorization, "Content-Type": "application/json", "Mcp-Session-Id": sid },
            body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
          });
          assert.equal(listRes.status, 200);
          toolsListCompletedAt = Date.now();
          timeline.push({ event: "client:tools/list:done", at: toolsListCompletedAt });
        }, 60);
      } else if (cmd.type === "thread.turn.start") {
        realPromptDispatchedAt = Date.now();
        observedToolsListAtRealDispatch = proxy.hasObservedToolsList(workspace, {
          serverName: "jack",
          minGeneration: proxy.generationFor(workspace),
        });
        timeline.push({ event: "dispatch:real", at: realPromptDispatchedAt });
      }
      return { sequence: dispatched.length, protocol: V2_PROTOCOL };
    },
  };

  const adapter = new LoopbackRuntimeAdapter({
    client,
    workspaceHome: home,
    antigravityProxy: proxy,
    antigravityWarmupTimeoutMs: 4_000,
    antigravityWarmupPollMs: 5,
    antigravityDiscoveryWaitMs: 2_000,
    antigravityToolsSettleMs: 25,
    antigravityIdleTtlMs: 90_000,
    now: () => clock,
    prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
    continueImpl: continueThread,
  });
  adapter.jackOrigin = ORIGIN;

  await adapter.continue({
    threadId,
    message: "List my routines and pause the nightly one",
    messageId: "m-tutor-resume",
    turnCommandId: "cmd-tutor-resume",
    ...AG,
    ...makeConnectors([makeJack("tok-tutor-resume")]),
  });

  // 1. Zero session stops and zero freshProviderContext (conversation history preserved via session/resume).
  assert.deepEqual(dispatched.filter((c) => c.type === "thread.session.stop"), []);
  const starts = dispatched.filter((c) => c.type === "thread.turn.start");
  assert.equal(starts.length, 2, "must warm up stopped session via session/resume before real prompt");
  assert.equal(starts[0].message.text, ANTIGRAVITY_WARMUP_PROMPT);
  assert.equal(starts[0].freshProviderContext, undefined);
  assert.equal(starts[1].message.text, "List my routines and pause the nightly one");
  assert.equal(starts[1].freshProviderContext, undefined);

  // 2. initialize alone MUST NOT unblock the real prompt; real prompt MUST fire strictly AFTER tools/list!
  assert.equal(observedOnlyInitBeforeToolsList, true, "real prompt must stay gated after initialize until tools/list completes");
  assert.equal(observedToolsListAtRealDispatch, true, "Jack MCP tools/list must be ready for active generation before real prompt fires");
  assert.ok(initializeCompletedAt !== null && toolsListCompletedAt !== null && realPromptDispatchedAt !== null);
  assert.ok(
    realPromptDispatchedAt >= toolsListCompletedAt,
    `real prompt (${realPromptDispatchedAt}) must dispatch at or after tools/list completion (${toolsListCompletedAt})`,
  );
});

test("KRA-11571: bounded timeout fallback when remote MCP initialize succeeds but tools/list hangs, HTTP-500s, or returns JSON-RPC error", async (t) => {
  for (const failureMode of ["http_500", "jsonrpc_error", "hang"]) {
    const { home, workspace } = makeBotWorkspace(t, `kra11571-fail-${failureMode}-`);
    const threadId = `aaaaaaaa-aaaa-4aaa-8aaa-${failureMode === "http_500" ? "000000000500" : failureMode === "jsonrpc_error" ? "000000000200" : "000000000999"}`;

    const proxy = createAntigravityMcpProxy({
      timeoutMs: 2_000,
      fetchImpl: async (_url, init) => {
        const msg = JSON.parse(init.body);
        if (msg.method === "initialize") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26" } }), {
            status: 200,
            headers: { "Content-Type": "application/json", "Mcp-Session-Id": "up-broken" },
          });
        }
        if (msg.method === "notifications/initialized") {
          return new Response(null, { status: 204, headers: { "Mcp-Session-Id": "up-broken" } });
        }
        if (msg.method === "tools/list") {
          if (failureMode === "http_500") {
            return new Response("Internal Server Error", { status: 500 });
          }
          if (failureMode === "jsonrpc_error") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "MCP backend unavailable" } }), {
              status: 200,
              headers: { "Content-Type": "application/json", "Mcp-Session-Id": "up-broken" },
            });
          }
          // Hang until aborted by generation revocation / timeout.
          return await new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })), { once: true });
          });
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }), { status: 200 });
      },
    });
    t.after(() => proxy.close());
    await proxy.ensureStarted();

    ensureLocalTalkWorkspace(workspace, { home });
    const detail = makeV2Detail(threadId, workspace, { providerSessionStatus: "stopped", providerThreadStatus: "idle" });
    const dispatched = [];

    const adapter = new LoopbackRuntimeAdapter({
      client: {
        protocolVersion: V2_PROTOCOL,
        protocol: async () => V2_PROTOCOL,
        getSettings: async () => ({}),
        thread: async () => threadDetailToV1(detail, threadId),
        turnResult: async ({ threadId: tid, messageId, turnCommandId }) => ({
          threadId: tid,
          messageId,
          turnCommandId,
          turnId: `run-${turnCommandId}`,
          assistantMessageId: `asst-${turnCommandId}`,
          instanceId: "antigravity",
          model: AG.model,
          effort: "high",
          state: "succeeded",
          outputText: "READY",
        }),
        dispatch: async (cmd) => {
          dispatched.push(cmd);
          if (cmd.type === "thread.turn.start" && cmd.message?.text === ANTIGRAVITY_WARMUP_PROMPT) {
            setTimeout(async () => {
              const entry = proxy.entryFor(workspace, "jack");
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
            }, 10);
          }
          return { sequence: dispatched.length, protocol: V2_PROTOCOL };
        },
      },
      workspaceHome: home,
      antigravityProxy: proxy,
      antigravityWarmupTimeoutMs: 2_000,
      antigravityWarmupPollMs: 5,
      antigravityDiscoveryWaitMs: 120,
      antigravityToolsSettleMs: 0,
      prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
      continueImpl: continueThread,
    });
    adapter.jackOrigin = ORIGIN;

    const startedAt = Date.now();
    await assert.rejects(
      adapter.continue({
        threadId,
        message: "Must never fire blind when tools/list fails",
        messageId: `m-fail-${failureMode}`,
        turnCommandId: `cmd-fail-${failureMode}`,
        ...AG,
        ...makeConnectors([makeJack(`tok-${failureMode}`)]),
      }),
      (err) => {
        assert.equal(err.message, "Antigravity Jack tools were not discovered during warm-up; try again");
        assert.equal(refusalOf(err).code, "try_again");
        return true;
      },
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 1_500, `${failureMode}: bounded timeout must not hang (elapsed=${elapsedMs}ms)`);
    assert.equal(proxy.hasObservedToolsList(workspace, { serverName: "jack" }), false, `${failureMode}: must not mark tools/list observed`);
    assert.equal(proxy.generationFor(workspace), null, `${failureMode}: failed warm-up must revoke proxy generation`);

    const starts = dispatched.filter((c) => c.type === "thread.turn.start");
    assert.deepEqual(
      starts.map((c) => c.message.text),
      [ANTIGRAVITY_WARMUP_PROMPT, ANTIGRAVITY_WARMUP_PROMPT],
      `${failureMode}: bounded to 1 initial + 1 recovery warm-up; real user prompt never dispatched blind`,
    );
  }
});

test("KRA-11571: Streamable-HTTP SSE tools/list response satisfies waitForToolsList while SSE JSON-RPC error does not", async (t) => {
  const { workspace } = makeBotWorkspace(t, "kra11571-sse-");
  let sendErrorSse = true;

  const proxy = createAntigravityMcpProxy({
    fetchImpl: async (_url, init) => {
      const msg = JSON.parse(init.body);
      if (msg.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "Content-Type": "application/json", "Mcp-Session-Id": "up-sse-1" },
        });
      }
      if (msg.method === "tools/list") {
        const payload = sendErrorSse
          ? `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "boom" } })}\n\n`
          : `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "talk_post" }] } })}\n\n`;
        return new Response(payload, {
          status: 200,
          headers: { "Content-Type": "text/event-stream", "Mcp-Session-Id": "up-sse-1" },
        });
      }
      return new Response(null, { status: 204 });
    },
  });
  t.after(() => proxy.close());
  await proxy.ensureStarted();

  const entries = proxy.setWorkspaceServers(workspace, [makeJack("tok-sse")]);
  const gen = proxy.generationFor(workspace);

  const initRes = await fetch(entries.jack.serverUrl, {
    method: "POST",
    headers: { Authorization: entries.jack.headers.Authorization, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
  });
  assert.equal(initRes.status, 200);
  const sid = initRes.headers.get("mcp-session-id");
  assert.equal(proxy.hasObservedDiscovery(workspace, { serverName: "jack", minGeneration: gen }), true);
  assert.equal(proxy.hasObservedToolsList(workspace, { serverName: "jack", minGeneration: gen }), false);

  // 1. SSE JSON-RPC error must NOT satisfy tools/list readiness.
  const errRes = await fetch(entries.jack.serverUrl, {
    method: "POST",
    headers: { Authorization: entries.jack.headers.Authorization, "Content-Type": "application/json", "Mcp-Session-Id": sid },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  });
  assert.equal(errRes.status, 200);
  assert.equal(proxy.hasObservedToolsList(workspace, { serverName: "jack", minGeneration: gen }), false);
  assert.equal(await proxy.waitForToolsList(workspace, { serverName: "jack", minGeneration: gen, timeoutMs: 30 }), false);

  // 2. SSE JSON-RPC result MUST satisfy waitForToolsList immediately on completion.
  sendErrorSse = false;
  const waiter = proxy.waitForToolsList(workspace, { serverName: "jack", minGeneration: gen, timeoutMs: 1_000 });
  const okRes = await fetch(entries.jack.serverUrl, {
    method: "POST",
    headers: { Authorization: entries.jack.headers.Authorization, "Content-Type": "application/json", "Mcp-Session-Id": sid },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
  });
  assert.equal(okRes.status, 200);
  assert.equal(await waiter, true);
  assert.equal(proxy.hasObservedToolsList(workspace, { serverName: "jack", minGeneration: gen }), true);
  assert.ok(proxy.toolsListAgeMs(workspace, { serverName: "jack" }) !== null);
});

test("KRA-11571: hasAuthoritativeLiveProviderSession distinguishes live providerSessions from stopped sessions and legacy providerThreads-only idle rows", () => {
  const threadId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const ws = "/tmp/ws";

  // 1. Live providerSessions -> authoritative live.
  const live = threadDetailToV1(makeV2Detail(threadId, ws, { providerSessionStatus: "running", providerThreadStatus: "idle" }), threadId).thread;
  assert.equal(providerProcessState(live), "live");
  assert.equal(hasAuthoritativeLiveProviderSession(live), true);

  // 2. Stopped providerSessions with historical providerThreads: idle -> stopped, NOT authoritative live.
  const stopped = threadDetailToV1(makeV2Detail(threadId, ws, { providerSessionStatus: "stopped", providerThreadStatus: "idle" }), threadId).thread;
  assert.equal(providerProcessState(stopped), "stopped");
  assert.equal(hasAuthoritativeLiveProviderSession(stopped), false);

  // 3. Legacy V2 without providerSessions (providerThreads: idle only) -> NOT authoritative live.
  const legacyV2 = {
    id: threadId,
    orchestrationProtocol: V2_PROTOCOL,
    modelSelection: { instanceId: "antigravity", model: AG.model },
    session: { status: "stopped", providerInstanceId: "antigravity", providerThreadStatus: "idle", activeTurnId: null },
    providerThreads: [{ providerInstanceId: "antigravity", status: "idle" }],
    messages: [{ id: "m-1", role: "user", text: "Hi" }],
  };
  assert.equal(providerProcessState(legacyV2), "live");
  assert.equal(hasAuthoritativeLiveProviderSession(legacyV2), false);

  // 4. Protocol V1 -> NOT authoritative live.
  const v1 = {
    id: threadId,
    modelSelection: { instanceId: "antigravity", model: AG.model },
    session: { status: "ready", providerInstanceId: "antigravity", activeTurnId: null },
    messages: [{ id: "m-1", role: "user", text: "Hi" }],
  };
  assert.equal(hasAuthoritativeLiveProviderSession(v1), false);
});

test("KRA-11571: stale turnResult poll 15m later does NOT refresh warmedAt and defeat idle TTL", async (t) => {
  const { home, workspace } = makeBotWorkspace(t, "kra11571-stale-poll-");
  const threadId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  let clock = 1_797_326_000_000;

  const adapter = new LoopbackRuntimeAdapter({
    client: {
      getSettings: async () => ({}),
      thread: async () => ({
        thread: {
          id: threadId,
          projectId: "proj-1",
          worktreePath: workspace,
          orchestrationProtocol: V2_PROTOCOL,
          modelSelection: { instanceId: "antigravity", model: AG.model },
          session: { status: "stopped", providerInstanceId: "antigravity", providerThreadStatus: "idle", activeTurnId: null },
          providerThreads: [{ providerInstanceId: "antigravity", status: "idle" }],
          messages: [{ id: "m-1", role: "user", text: "Hello" }],
        },
      }),
      turnResult: async ({ threadId: tid, messageId, turnCommandId }) => ({
        threadId: tid,
        messageId,
        turnCommandId,
        turnId: "run-1",
        assistantMessageId: "asst-1",
        instanceId: "antigravity",
        model: AG.model,
        effort: "high",
        state: "succeeded",
        outputText: "Done",
      }),
    },
    workspaceHome: home,
    antigravityIdleTtlMs: 90_000,
    requireAntigravityMcpDiscovery: false,
    now: () => clock,
  });
  adapter.jackOrigin = ORIGIN;
  t.after(() => adapter.close());

  // Mark thread warm at t=0 with an active turn generation.
  adapter.markAntigravityWarm(threadId, { workspace });
  adapter.recordTurnGeneration(threadId, "m-1", "cmd-1", workspace, 1);

  // First terminal poll at t=60s consumes turnGen and updates warmedAt to t=60s.
  clock += 60_000;
  await adapter.turnResult({ threadId, messageId: "m-1", turnCommandId: "cmd-1" });
  assert.equal(adapter.warmAntigravityMeta.get(threadId)?.warmedAt, 1_797_326_060_000);

  // Stale re-poll 15 minutes later MUST NOT bump warmedAt!
  clock += 15 * 60_000;
  await adapter.turnResult({ threadId, messageId: "m-1", turnCommandId: "cmd-1" });
  assert.equal(adapter.warmAntigravityMeta.get(threadId)?.warmedAt, 1_797_326_060_000);

  // Therefore isAntigravityCold still detects the 15-minute idle timeout!
  const legacyThread = (await adapter.client.thread(threadId)).thread;
  assert.equal(adapter.isAntigravityCold(threadId, legacyThread, { workspace }), true);
});
