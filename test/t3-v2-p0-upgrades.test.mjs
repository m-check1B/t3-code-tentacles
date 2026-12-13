import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { T3Client, T3HttpError } from "../src/t3-client.mjs";
import {
  nativeTurnResult,
  sanitizeTokenUsage,
  threadDetailToV1,
  translateCommand,
  TURN_ITEM_TYPES,
  T3V2UnsupportedError,
  upstreamMessageStep,
} from "../src/t3-v2.mjs";
import { threadCreate, threadTurnInterrupt, threadTurnStart } from "../src/orchestrate.mjs";
import { createThreadLock, requireInterruptParams, TurnInterrupter } from "../src/turn-interrupt.mjs";
import { LoopbackRuntimeAdapter } from "../src/outbound-pairer.mjs";

const THREAD_ID = "12345678-1111-4111-8111-111111111111";
const SENDER_THREAD_ID = "22222222-2222-4222-8222-222222222222";
const MISSING_THREAD_ID = "99999999-9999-4999-8999-999999999999";
const PROJECT_ID = "proj-p0";

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});
const html = () => new Response("<!doctype html><html></html>", {
  status: 200,
  headers: { "content-type": "text/html" },
});

const baseThread = (extra = {}) => ({
  id: THREAD_ID,
  projectId: PROJECT_ID,
  title: "P0 Upgrade Thread",
  runtimeMode: "full-access",
  interactionMode: "default",
  providerInstanceId: "claudeAgent",
  modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-6", options: [] },
  ...extra,
});

// ── 1. TURN_ITEM_TYPES v0.1.15 landmine + forward-compatible unknown types ──

test("P0-1: TURN_ITEM_TYPES includes v0.1.15 link_request, handoff_request, and feedback_request without error or warning", async () => {
  for (const type of ["link_request", "handoff_request", "feedback_request"]) {
    assert.equal(TURN_ITEM_TYPES.has(type), true, `${type} must be in TURN_ITEM_TYPES`);
  }
  const projection = {
    thread: baseThread(),
    runs: [{ id: "run-1", ordinal: 1, status: "completed" }],
    turnItems: [
      { id: "ti-1", runId: "run-1", type: "link_request", reason: "Link dev box" },
      { id: "ti-2", runId: "run-1", type: "handoff_request", label: "Mac Studio" },
      { id: "ti-3", runId: "run-1", type: "feedback_request", feedbackStatus: "pending" },
    ],
    providerThreads: [{ id: "pt-1", providerInstanceId: "claudeAgent", status: "idle", pendingBackgroundTasks: [] }],
    runtimeRequests: [],
    messages: [],
  };

  const warnings = [];
  const origWrite = process.stderr.write;
  process.stderr.write = (chunk) => { warnings.push(String(chunk)); return true; };
  try {
    const mapped = threadDetailToV1({ snapshotSequence: 10, projection }, THREAD_ID);
    assert.equal(mapped.thread.id, THREAD_ID);
    assert.equal(mapped.thread.lifecycleWorkPending, false);
    const stopSteps = await translateCommand(
      { type: "thread.session.stop", commandId: "stop-v0115", threadId: THREAD_ID },
      { readProjection: async () => projection },
    );
    assert.equal(stopSteps.length, 1);
    assert.equal(stopSteps[0].payload.type, "thread.stop");
  } finally {
    process.stderr.write = origWrite;
  }
  assert.equal(warnings.length, 0, "known v0.1.15 turn-item types must not warn");
});

test("P0-1: unknown future turnItem.type warns once and degrades gracefully while malformed items and unknown work statuses still fail closed", async () => {
  const unknownType = "future_v0_1_99_canvas_card";
  const projection = {
    thread: baseThread(),
    runs: [{ id: "run-1", ordinal: 1, status: "completed" }],
    turnItems: [
      { id: "ti-future-1", runId: "run-1", type: unknownType, status: "running" },
      { id: "ti-future-2", runId: "run-1", type: unknownType, status: "completed" },
    ],
    providerThreads: [],
    runtimeRequests: [],
    messages: [],
  };

  const warnings = [];
  const origWrite = process.stderr.write;
  process.stderr.write = (chunk) => { warnings.push(String(chunk)); return true; };
  try {
    const first = threadDetailToV1({ snapshotSequence: 11, projection }, THREAD_ID);
    const second = threadDetailToV1({ snapshotSequence: 12, projection }, THREAD_ID);
    assert.equal(first.thread.id, THREAD_ID);
    assert.equal(second.thread.lifecycleWorkPending, false);
    const stopSteps = await translateCommand(
      { type: "thread.session.stop", commandId: "stop-future", threadId: THREAD_ID },
      { readProjection: async () => projection },
    );
    assert.equal(stopSteps[0].payload.type, "thread.stop");
  } finally {
    process.stderr.write = origWrite;
  }
  assert.equal(warnings.length, 1, "unknown turn-item type warning should be deduplicated");
  assert.match(warnings[0], new RegExp(unknownType));

  // Structurally malformed turn items still throw T3V2UnsupportedError.
  for (const badItem of [null, "raw", { type: "" }, { type: 123 }, {}]) {
    assert.throws(
      () => threadDetailToV1({ projection: { ...projection, turnItems: [badItem] } }, THREAD_ID),
      T3V2UnsupportedError,
    );
  }
  // Known background-work types with unknown status still fail closed.
  assert.throws(
    () => threadDetailToV1({
      projection: { ...projection, turnItems: [{ id: "w1", runId: "run-1", type: "command_execution", status: "mystery_state" }] },
    }, THREAD_ID),
    T3V2UnsupportedError,
  );
});

// ── 2. Forward real exact contextUsage & tokenUsage ────────────────────────

test("P0-2: threadDetailToV1 and nativeTurnResult forward providerThread.contextUsage and providerTurn.tokenUsage accurately", () => {
  const contextUsage = {
    usedTokens: 84_200,
    maxTokens: 200_000,
    inputTokens: 70_000,
    cachedInputTokens: 52_000,
    outputTokens: 14_200,
    reasoningOutputTokens: 3_100,
    totalProcessedTokens: 150_000,
    autoCompactThreshold: 165_000,
    compactsAutomatically: true,
    cost: { amount: 0.42, currency: "USD" },
    untrustedLeak: "must-be-stripped",
  };
  const run1TokenUsage = {
    usedTokens: 32_500,
    maxTokens: 200_000,
    inputTokens: 28_000,
    cachedInputTokens: 12_000,
    outputTokens: 4_500,
    reasoningOutputTokens: 900,
    autoCompactThreshold: 165_000,
    promptCacheTtlMs: 300_000,
    promptCacheExpiresAt: "2026-12-13T10:15:00.000Z",
    updatedAt: "2026-12-13T10:10:00.000Z",
    secretField: "must-be-stripped",
  };
  const run2TokenUsage = {
    usedTokens: 84_200,
    maxTokens: 200_000,
    inputTokens: 70_000,
    cachedInputTokens: 52_000,
    outputTokens: 14_200,
    reasoningOutputTokens: 3_100,
    autoCompactThreshold: 165_000,
    promptCacheTtlMs: 3_600_000,
    promptCacheExpiresAt: "2026-12-13T11:20:00.000Z",
    updatedAt: "2026-12-13T10:20:00.000Z",
  };

  const detail = {
    snapshotSequence: 42,
    projection: {
      updatedAt: "2026-12-13T10:20:01.000Z",
      thread: baseThread(),
      runs: [
        {
          id: "run-1",
          ordinal: 1,
          status: "completed",
          userMessageId: "msg-1",
          providerInstanceId: "claudeAgent",
          providerThreadId: "pt-claude",
          activeAttemptId: "att-1",
          modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-6", options: [] },
        },
        {
          id: "run-2",
          ordinal: 2,
          status: "completed",
          userMessageId: "msg-2",
          providerInstanceId: "claudeAgent",
          providerThreadId: "pt-claude",
          activeAttemptId: "att-2",
          modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-6", options: [] },
        },
      ],
      attempts: [
        { id: "att-1", runId: "run-1", providerThreadId: "pt-claude", providerTurnId: "pturn-1" },
        { id: "att-2", runId: "run-2", providerThreadId: "pt-claude", providerTurnId: "pturn-2" },
      ],
      providerThreads: [
        { id: "pt-claude", providerInstanceId: "claudeAgent", status: "idle", pendingBackgroundTasks: [], contextUsage },
      ],
      providerTurns: [
        { id: "pturn-1", providerThreadId: "pt-claude", runAttemptId: "att-1", ordinal: 1, status: "completed", tokenUsage: run1TokenUsage },
        { id: "pturn-2", providerThreadId: "pt-claude", runAttemptId: "att-2", ordinal: 2, status: "completed", tokenUsage: run2TokenUsage },
        // Dropped prompt turn with higher ordinal must be ignored.
        { id: "pturn-dropped", providerThreadId: "pt-claude", runAttemptId: "att-2", ordinal: 3, status: "cancelled", promptDropped: true, tokenUsage: { usedTokens: 999_999 } },
      ],
      messages: [
        { id: "msg-1", role: "user", runId: "run-1", text: "first" },
        { id: "asst-1", role: "assistant", runId: "run-1", text: "reply 1", streaming: false },
        { id: "msg-2", role: "user", runId: "run-2", text: "second" },
        { id: "asst-2", role: "assistant", runId: "run-2", text: "reply 2", streaming: false },
      ],
      turnItems: [],
      runtimeRequests: [],
    },
  };

  // threadDetailToV1 exposes thread.contextUsage, providerThreads[].contextUsage, and latest thread.tokenUsage.
  const v1 = threadDetailToV1(detail, THREAD_ID).thread;
  assert.equal(v1.contextUsage.usedTokens, 84_200);
  assert.equal(v1.contextUsage.maxTokens, 200_000);
  assert.equal(v1.contextUsage.cachedInputTokens, 52_000);
  assert.equal(v1.contextUsage.reasoningOutputTokens, 3_100);
  assert.equal(v1.contextUsage.autoCompactThreshold, 165_000);
  assert.deepEqual(v1.contextUsage.cost, { amount: 0.42, currency: "USD" });
  assert.equal(Object.hasOwn(v1.contextUsage, "untrustedLeak"), false);
  assert.deepEqual(v1.providerThreads[0].contextUsage, v1.contextUsage);

  assert.equal(v1.tokenUsage.usedTokens, 84_200);
  assert.equal(v1.tokenUsage.promptCacheTtlMs, 3_600_000);
  assert.equal(v1.tokenUsage.promptCacheExpiresAt, "2026-12-13T11:20:00.000Z");

  // nativeTurnResult resolves per-run tokenUsage (run-1 gets pturn-1, run-2 gets pturn-2).
  const res1 = nativeTurnResult(detail, { threadId: THREAD_ID, messageId: "msg-1", turnCommandId: "cmd-1" });
  assert.equal(res1.state, "succeeded");
  assert.equal(res1.tokenUsage.usedTokens, 32_500);
  assert.equal(res1.tokenUsage.cachedInputTokens, 12_000);
  assert.equal(res1.tokenUsage.promptCacheTtlMs, 300_000);
  assert.equal(res1.tokenUsage.promptCacheExpiresAt, "2026-12-13T10:15:00.000Z");
  assert.equal(Object.hasOwn(res1.tokenUsage, "secretField"), false);
  assert.equal(res1.contextUsage.usedTokens, 84_200);

  const res2 = nativeTurnResult(detail, { threadId: THREAD_ID, messageId: "msg-2", turnCommandId: "cmd-2" });
  assert.equal(res2.state, "succeeded");
  assert.equal(res2.tokenUsage.usedTokens, 84_200);
  assert.equal(res2.tokenUsage.outputTokens, 14_200);
  assert.equal(res2.tokenUsage.reasoningOutputTokens, 3_100);
  assert.equal(res2.tokenUsage.autoCompactThreshold, 165_000);
  assert.equal(res2.tokenUsage.promptCacheExpiresAt, "2026-12-13T11:20:00.000Z");

  // Projections without usage keep exact backward-compatible keys (no contextUsage/tokenUsage).
  const noUsageDetail = {
    snapshotSequence: 1,
    projection: {
      thread: baseThread(),
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [
        { id: "msg-1", role: "user", runId: "run-1", text: "hi" },
        { id: "asst-1", role: "assistant", runId: "run-1", text: "ok", streaming: false },
      ],
      providerThreads: [{ id: "pt-1", providerInstanceId: "claudeAgent", status: "idle" }],
      turnItems: [],
      runtimeRequests: [],
    },
  };
  const v1NoUsage = threadDetailToV1(noUsageDetail, THREAD_ID).thread;
  assert.equal(Object.hasOwn(v1NoUsage, "contextUsage"), false);
  assert.equal(Object.hasOwn(v1NoUsage, "tokenUsage"), false);
  assert.equal(Object.hasOwn(v1NoUsage.providerThreads[0], "contextUsage"), false);
  const resNoUsage = nativeTurnResult(noUsageDetail, { threadId: THREAD_ID, messageId: "msg-1", turnCommandId: "cmd-1" });
  assert.equal(Object.hasOwn(resNoUsage, "contextUsage"), false);
  assert.equal(Object.hasOwn(resNoUsage, "tokenUsage"), false);

  // sanitizeTokenUsage rejects non-finite or negative values cleanly.
  assert.equal(sanitizeTokenUsage(null), null);
  assert.equal(sanitizeTokenUsage({ usedTokens: -1 }), null);
  assert.equal(sanitizeTokenUsage({ usedTokens: NaN }), null);
  assert.deepEqual(sanitizeTokenUsage({ usedTokens: 100, maxTokens: null, promptCacheExpiresAt: "not-a-date" }), {
    usedTokens: 100,
    maxTokens: null,
  });
});

// ── 3. Native bot attribution, explicitQueue, deliveryIntent: restart, holdQueue, forceStopThread ──

test("P0-3: native bot attribution (createdBy + senderThreadId), explicitQueue, and deliveryIntent: restart pass through patched & upstream message.dispatch", async () => {
  // Default remains createdBy: "user", no senderThreadId, no explicitQueue.
  const defaultSteps = await translateCommand(threadTurnStart({
    commandId: "cmd-default",
    threadId: THREAD_ID,
    messageId: "msg-default",
    text: "human prompt",
    runtimeMode: "full-access",
  }));
  const defaultPayload = defaultSteps.at(-1).payload;
  assert.equal(defaultPayload.createdBy, "user");
  assert.equal(defaultPayload.creationSource, "mcp");
  assert.equal(Object.hasOwn(defaultPayload, "senderThreadId"), false);
  assert.equal(Object.hasOwn(defaultPayload, "explicitQueue"), false);

  // Agent attribution + senderThreadId + deliveryIntent: "restart".
  const agentSteps = await translateCommand(threadTurnStart({
    commandId: "cmd-agent",
    threadId: THREAD_ID,
    messageId: "msg-agent",
    text: "handoff from coordinator",
    runtimeMode: "full-access",
    createdBy: "agent",
    senderThreadId: SENDER_THREAD_ID,
    deliveryIntent: "restart",
  }));
  const agentStep = agentSteps.at(-1);
  assert.equal(agentStep.payload.createdBy, "agent");
  assert.equal(agentStep.payload.creationSource, "mcp");
  assert.equal(agentStep.payload.senderThreadId, SENDER_THREAD_ID);
  assert.equal(agentStep.payload.deliveryIntent, "restart");
  assert.deepEqual(agentStep.payload.dispatchMode, { type: "start_immediately" });

  // upstreamMessageStep preserves all P0 fields cleanly.
  const upstream = upstreamMessageStep(agentStep);
  assert.equal(upstream.method, "orchestration.dispatchCommand");
  assert.equal(upstream.payload.createdBy, "agent");
  assert.equal(upstream.payload.senderThreadId, SENDER_THREAD_ID);
  assert.equal(upstream.payload.deliveryIntent, "restart");

  // System attribution on thread.create and explicitQueue on thread.turn.start.
  const [createStep] = await translateCommand(threadCreate({
    commandId: "cmd-create-sys",
    threadId: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Routine thread",
    modelSelection: { instanceId: "codex", model: "gpt-5.6-sol", options: [] },
    runtimeMode: "full-access",
    createdBy: "system",
  }));
  assert.equal(createStep.payload.createdBy, "system");
  assert.equal(createStep.payload.creationSource, "mcp");

  // explicitQueue: true without deliveryIntent -> queue_after_active + explicitQueue: true.
  const queuedOnlySteps = await translateCommand(threadTurnStart({
    commandId: "cmd-eq",
    threadId: THREAD_ID,
    messageId: "msg-eq",
    text: "run after active",
    runtimeMode: "full-access",
    explicitQueue: true,
    createdBy: "system",
  }));
  const queuedPayload = upstreamMessageStep(queuedOnlySteps.at(-1)).payload;
  assert.equal(queuedPayload.explicitQueue, true);
  assert.deepEqual(queuedPayload.dispatchMode, { type: "queue_after_active" });
  assert.equal(Object.hasOwn(queuedPayload, "deliveryIntent"), false);
  assert.equal(queuedPayload.createdBy, "system");

  // explicitQueue: true with deliveryIntent: "queue" -> queue_after_active + explicitQueue: true.
  const explicitQueueWithIntent = (await translateCommand(threadTurnStart({
    commandId: "cmd-eq-q",
    threadId: THREAD_ID,
    messageId: "msg-eq-q",
    text: "explicit queue",
    runtimeMode: "full-access",
    deliveryIntent: "queue",
    explicitQueue: true,
  }))).at(-1).payload;
  assert.equal(explicitQueueWithIntent.explicitQueue, true);
  assert.deepEqual(explicitQueueWithIntent.dispatchMode, { type: "queue_after_active" });

  // Validation fails closed on invalid createdBy / senderThreadId / explicitQueue / deliveryIntent.
  await assert.rejects(
    translateCommand(threadTurnStart({ threadId: THREAD_ID, text: "x", runtimeMode: "full-access", createdBy: "admin" })),
    T3V2UnsupportedError,
  );
  await assert.rejects(
    translateCommand(threadTurnStart({ threadId: THREAD_ID, text: "x", runtimeMode: "full-access", senderThreadId: "   " })),
    T3V2UnsupportedError,
  );
  await assert.rejects(
    translateCommand(threadTurnStart({ threadId: THREAD_ID, text: "x", runtimeMode: "full-access", explicitQueue: "true" })),
    T3V2UnsupportedError,
  );
  await assert.rejects(
    translateCommand(threadTurnStart({ threadId: THREAD_ID, text: "x", runtimeMode: "full-access", deliveryIntent: "drop" })),
    T3V2UnsupportedError,
  );
});

test("P0-3: holdQueue translates on run.interrupt and T3Client.forceStopThread invokes orchestration.forceStopThread RPC", async () => {
  const [withHold] = await translateCommand(threadTurnInterrupt({
    commandId: "cmd-hold",
    threadId: THREAD_ID,
    turnId: "run-active",
    holdQueue: true,
  }));
  assert.deepEqual(withHold.payload, {
    type: "run.interrupt",
    commandId: "cmd-hold",
    threadId: THREAD_ID,
    runId: "run-active",
    holdQueue: true,
  });

  // Omitting holdQueue keeps the exact historical payload.
  const [withoutHold] = await translateCommand(threadTurnInterrupt({
    commandId: "cmd-plain",
    threadId: THREAD_ID,
    turnId: "run-active",
  }));
  assert.equal(Object.hasOwn(withoutHold.payload, "holdQueue"), false);

  await assert.rejects(
    translateCommand(threadTurnInterrupt({ commandId: "cmd-bad", threadId: THREAD_ID, turnId: "run-active", holdQueue: "yes" })),
    T3V2UnsupportedError,
  );

  // T3Client.forceStopThread calls orchestration.forceStopThread on V2 and invalidates shell cache.
  const rpcs = [];
  const clientV2 = new T3Client({
    orchestrationProtocol: 2,
    token: "synthetic",
    fetchImpl: async () => json({ schemaVersion: 2, snapshotSequence: 1, projects: [], threads: [] }),
  });
  clientV2.rpc = async (tag, payload) => {
    rpcs.push([tag, payload]);
    return { outcome: "killed", sharedWithThreadIds: [] };
  };
  await clientV2.cachedShell();
  assert.ok(clientV2.shellCache !== null);
  const res = await clientV2.forceStopThread(THREAD_ID, { runId: "run-stuck" });
  assert.deepEqual(res, { outcome: "killed", sharedWithThreadIds: [] });
  assert.deepEqual(rpcs, [["orchestration.forceStopThread", { threadId: THREAD_ID, runId: "run-stuck" }]]);
  assert.equal(clientV2.shellCache, null, "forceStopThread must invalidate shell cache");

  // Refuses on protocol 1.
  const clientV1 = new T3Client({
    orchestrationProtocol: 1,
    token: "synthetic",
    fetchImpl: async () => json({}),
  });
  await assert.rejects(clientV1.forceStopThread(THREAD_ID), T3V2UnsupportedError);
});

test("P0-3: TurnInterrupter forwards holdQueue and escalates to forceStopThread escape hatch when run.interrupt times out", async () => {
  // requireInterruptParams validates optional holdQueue & forceStopOnTimeout.
  const baseStop = { requestId: "req-1", threadId: THREAD_ID, messageId: "msg-1", turnCommandId: "cmd-1", reason: "user_stop" };
  assert.equal(requireInterruptParams({ ...baseStop, holdQueue: true }).holdQueue, true);
  assert.equal(requireInterruptParams({ ...baseStop, forceStopOnTimeout: false }).forceStopOnTimeout, false);
  assert.throws(() => requireInterruptParams({ ...baseStop, holdQueue: "yes" }), /holdQueue must be a boolean/);
  assert.throws(() => requireInterruptParams({ ...baseStop, forceStopOnTimeout: 1 }), /forceStopOnTimeout must be a boolean/);

  // 1. Hung provider ignores normal run.interrupt -> forceStopThread rescues and confirms cancelled.
  let state = "pending";
  const dispatched = [];
  const forceStopped = [];
  const interrupter = new TurnInterrupter({
    readTurnResult: async () => ({
      threadId: THREAD_ID,
      messageId: "msg-1",
      turnCommandId: "cmd-1",
      turnId: "run-hung",
      assistantMessageId: null,
      instanceId: "claudeAgent",
      model: "claude-sonnet-4-6",
      effort: null,
      state,
      outputText: null,
    }),
    readThread: async () => ({
      thread: { id: THREAD_ID, session: { status: "running", activeTurnId: "run-hung" } },
    }),
    dispatch: async (cmd) => {
      dispatched.push(cmd);
      // Hung provider ignores run.interrupt!
      return { sequence: 1 };
    },
    forceStopThread: async (threadId, options) => {
      forceStopped.push({ threadId, ...options });
      setTimeout(() => { state = "cancelled"; }, 10);
      return { outcome: "killed", sharedWithThreadIds: [] };
    },
    withThreadLock: createThreadLock(),
    startWaitMs: 50,
    terminalWaitMs: 30,
    forceStopWaitMs: 150,
    totalBudgetMs: 1_000,
    intervalMs: 5,
  });

  const rescued = await interrupter.interrupt({ ...baseStop, holdQueue: true, waitMs: 30 });
  assert.equal(rescued.status, "cancelled");
  assert.equal(rescued.cancellation, "confirmed_cancelled");
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].holdQueue, true);
  assert.deepEqual(forceStopped, [{ threadId: THREAD_ID, runId: "run-hung" }]);

  // 2. Opting out via forceStopOnTimeout: false skips forceStopThread and returns unconfirmed.
  state = "pending";
  const skippedForceStops = [];
  const optOut = new TurnInterrupter({
    readTurnResult: async () => ({
      threadId: THREAD_ID, messageId: "msg-2", turnCommandId: "cmd-2", turnId: "run-hung-2",
      assistantMessageId: null, instanceId: "claudeAgent", model: "m", effort: null, state, outputText: null,
    }),
    readThread: async () => ({ thread: { id: THREAD_ID, session: { status: "running", activeTurnId: "run-hung-2" } } }),
    dispatch: async () => ({ sequence: 1 }),
    forceStopThread: async (threadId, opts) => { skippedForceStops.push({ threadId, ...opts }); },
    withThreadLock: createThreadLock(),
    startWaitMs: 50,
    terminalWaitMs: 30,
    forceStopWaitMs: 100,
    totalBudgetMs: 500,
    intervalMs: 5,
  });
  const unconfirmed = await optOut.interrupt({
    requestId: "req-opt-out",
    threadId: THREAD_ID,
    messageId: "msg-2",
    turnCommandId: "cmd-2",
    reason: "user_stop",
    waitMs: 30,
    forceStopOnTimeout: false,
  });
  assert.equal(unconfirmed.status, "unavailable");
  assert.equal(unconfirmed.cancellation, "interrupt_requested_unconfirmed");
  assert.equal(skippedForceStops.length, 0);

  // 3. If forceStopThread itself fails (e.g. older T3 unknown tag), degrades cleanly to unavailable without throwing.
  const failingEscape = new TurnInterrupter({
    readTurnResult: async () => ({
      threadId: THREAD_ID, messageId: "msg-3", turnCommandId: "cmd-3", turnId: "run-hung-3",
      assistantMessageId: null, instanceId: "claudeAgent", model: "m", effort: null, state: "pending", outputText: null,
    }),
    readThread: async () => ({ thread: { id: THREAD_ID, session: { status: "running", activeTurnId: "run-hung-3" } } }),
    dispatch: async () => ({ sequence: 1 }),
    forceStopThread: async () => { throw new Error("Unknown request tag: orchestration.forceStopThread"); },
    withThreadLock: createThreadLock(),
    startWaitMs: 50,
    terminalWaitMs: 25,
    forceStopWaitMs: 100,
    totalBudgetMs: 500,
    intervalMs: 5,
  });
  const degraded = await failingEscape.interrupt({
    requestId: "req-fail-escape",
    threadId: THREAD_ID,
    messageId: "msg-3",
    turnCommandId: "cmd-3",
    reason: "user_stop",
    waitMs: 25,
  });
  assert.equal(degraded.status, "unavailable");
  assert.equal(degraded.cancellation, "interrupt_requested_unconfirmed");
});

// ── 4. Bounded thread reads + 404 fallback + interrupt polling uses /bounded ─

test("P0-4: T3Client.threadDetailBounded hits /bounded with maxUserTurns, falls back transparently on 404, and never poisons on missing threads", async () => {
  // A. Modern T3 v0.1.15 supporting /bounded:
  const modernUrls = [];
  const modern = new T3Client({
    orchestrationProtocol: 2,
    token: "synthetic",
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      modernUrls.push(`${parsed.pathname}${parsed.search}`);
      if (parsed.pathname === `/api/orchestration/threads/${THREAD_ID}/bounded`) {
        return json({
          snapshotSequence: 5,
          projection: { thread: baseThread(), runs: [], messages: [], turnItems: [] },
          historyCursor: "cursor-1",
          hasMoreHistory: true,
        });
      }
      return new Response("", { status: 404 });
    },
  });
  const boundedRes = await modern.threadDetailBounded(THREAD_ID, { maxUserTurns: 5 });
  assert.equal(boundedRes.hasMoreHistory, true);
  assert.deepEqual(modernUrls, [`/api/orchestration/threads/${THREAD_ID}/bounded?maxUserTurns=5`]);

  // Genuine missing thread (404 on BOTH /bounded and /threads/:id) must NOT poison boundedThreadUnsupported.
  await assert.rejects(
    modern.threadDetailBounded(MISSING_THREAD_ID, { maxUserTurns: 5 }),
    (err) => err instanceof T3HttpError && err.status === 404,
  );
  assert.equal(modern.boundedThreadUnsupported, false, "missing-thread 404 must not disable /bounded for existing threads");

  // Validation rejects bad maxUserTurns.
  await assert.rejects(modern.threadDetailBounded(THREAD_ID, { maxUserTurns: 0 }), /positive integer/);

  // B. Older T3 returning 404 on /bounded falls back to /threads/:id and caches unsupported flag.
  const olderUrls = [];
  const older = new T3Client({
    orchestrationProtocol: 2,
    token: "synthetic",
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      olderUrls.push(`${parsed.pathname}${parsed.search}`);
      if (parsed.pathname.endsWith("/bounded")) return new Response("Not Found", { status: 404 });
      if (parsed.pathname === `/api/orchestration/threads/${THREAD_ID}`) {
        return json({ snapshotSequence: 9, projection: { thread: baseThread(), runs: [], messages: [], turnItems: [] } });
      }
      return new Response("", { status: 404 });
    },
  });
  const fallback1 = await older.threadDetailBounded(THREAD_ID, { maxUserTurns: 10 });
  assert.equal(fallback1.snapshotSequence, 9);
  assert.equal(older.boundedThreadUnsupported, true);
  // Second call skips /bounded directly.
  const fallback2 = await older.threadDetailBounded(THREAD_ID, { maxUserTurns: 10 });
  assert.equal(fallback2.snapshotSequence, 9);
  assert.deepEqual(olderUrls, [
    `/api/orchestration/threads/${THREAD_ID}/bounded?maxUserTurns=10`,
    `/api/orchestration/threads/${THREAD_ID}`,
    `/api/orchestration/threads/${THREAD_ID}`,
  ]);

  // C. Older T3 SPA HTML fallback on /bounded also falls back cleanly to /threads/:id.
  const spaOlder = new T3Client({
    orchestrationProtocol: 2,
    token: "synthetic",
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/bounded")) return html();
      return json({ snapshotSequence: 12, projection: { thread: baseThread(), runs: [], messages: [], turnItems: [] } });
    },
  });
  const spaRes = await spaOlder.threadDetailBounded(THREAD_ID);
  assert.equal(spaRes.snapshotSequence, 12);
  assert.equal(spaOlder.boundedThreadUnsupported, true);

  // D. Non-404/405 error (e.g. 500) propagates without falling back.
  const broken = new T3Client({
    orchestrationProtocol: 2,
    token: "synthetic",
    fetchImpl: async () => new Response("boom", { status: 500 }),
  });
  await assert.rejects(broken.threadDetailBounded(THREAD_ID), (err) => err instanceof T3HttpError && err.status === 500);
});

test("P0-4: interrupt polling on native V2 uses /bounded (0 unbounded thread snapshot downloads) and forwards tokenUsage via pairer", async (t) => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tentacles-p0-bounded-int-")));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  let runStatus = "running";
  let unboundedCalls = 0;
  let boundedCalls = 0;
  const rpcs = [];

  const projection = () => ({
    updatedAt: "2026-12-13T10:30:00.000Z",
    thread: baseThread({ worktreePath: ws }),
    runs: [{
      id: "run-live-1",
      ordinal: 1,
      status: runStatus,
      userMessageId: "msg-live-1",
      providerInstanceId: "claudeAgent",
      providerThreadId: "pt-live",
      activeAttemptId: "att-live-1",
      modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-6", options: [] },
    }],
    attempts: [{ id: "att-live-1", runId: "run-live-1", providerThreadId: "pt-live", providerTurnId: "pturn-live-1" }],
    providerThreads: [{
      id: "pt-live",
      providerInstanceId: "claudeAgent",
      status: runStatus === "running" ? "active" : "idle",
      pendingBackgroundTasks: [],
      contextUsage: { usedTokens: 45_000, maxTokens: 200_000, autoCompactThreshold: 165_000 },
    }],
    providerTurns: [{
      id: "pturn-live-1",
      providerThreadId: "pt-live",
      runAttemptId: "att-live-1",
      ordinal: 1,
      status: runStatus === "running" ? "running" : "cancelled",
      tokenUsage: {
        usedTokens: 45_000,
        maxTokens: 200_000,
        inputTokens: 40_000,
        cachedInputTokens: 25_000,
        outputTokens: 5_000,
        promptCacheTtlMs: 300_000,
        promptCacheExpiresAt: "2026-12-13T10:35:00.000Z",
      },
    }],
    messages: [{ id: "msg-live-1", role: "user", runId: "run-live-1", text: "stop me" }],
    turnItems: [{ id: "ti-link", runId: "run-live-1", type: "link_request", reason: "check" }],
    runtimeRequests: [],
  });

  const client = new T3Client({
    orchestrationProtocol: 2,
    token: "synthetic",
    fetchImpl: async (url) => {
      const { pathname } = new URL(url);
      if (pathname === "/api/orchestration/turn-result") return html();
      if (pathname === "/api/orchestration/shell") {
        return json({
          schemaVersion: 2,
          snapshotSequence: 1,
          projects: [{ id: PROJECT_ID, workspaceRoot: ws }],
          threads: [{
            ...baseThread({ worktreePath: ws }),
            status: runStatus,
            activeRunId: runStatus === "running" ? "run-live-1" : null,
          }],
        });
      }
      if (pathname === `/api/orchestration/threads/${THREAD_ID}/bounded`) {
        boundedCalls += 1;
        return json({ snapshotSequence: boundedCalls, projection: projection(), historyCursor: null, hasMoreHistory: false });
      }
      if (pathname === `/api/orchestration/threads/${THREAD_ID}`) {
        unboundedCalls += 1;
        return json({ snapshotSequence: 99, projection: projection() });
      }
      return new Response("", { status: 404 });
    },
  });
  client.rpc = async (method, payload) => {
    rpcs.push([method, payload]);
    if (method === "server.getConfig") {
      return {
        environment: { orchestrationProtocolVersion: 2, capabilities: { freshContext: true } },
        providers: [{ instanceId: "claudeAgent", enabled: true, installed: true }],
      };
    }
    if (payload?.type === "run.interrupt") {
      setTimeout(() => { runStatus = "cancelled"; }, 15);
      return { sequence: 2 };
    }
    return { sequence: 1 };
  };

  const adapter = new LoopbackRuntimeAdapter({
    client,
    allowedWorkspaces: [ws],
    interruptOptions: { startWaitMs: 100, terminalWaitMs: 300, totalBudgetMs: 2_000, intervalMs: 5 },
  });

  const stopRes = await adapter.interrupt({
    requestId: "stop-bounded-1",
    threadId: THREAD_ID,
    messageId: "msg-live-1",
    turnCommandId: "cmd-live-1",
    reason: "user_stop",
    holdQueue: true,
    waitMs: 500,
  });

  assert.equal(stopRes.status, "cancelled");
  assert.equal(stopRes.cancellation, "confirmed_cancelled");
  assert.ok(boundedCalls >= 2, `expected bounded reads during interrupt polling, got ${boundedCalls}`);
  assert.equal(unboundedCalls, 0, "interrupt polling must make 0 unbounded full-thread downloads when /bounded is supported");

  const interruptRpc = rpcs.find(([, payload]) => payload?.type === "run.interrupt");
  assert.ok(interruptRpc, "expected run.interrupt RPC");
  assert.equal(interruptRpc[1].holdQueue, true);

  // Also verify LoopbackRuntimeAdapter.turnResult forwards sanitized tokenUsage & contextUsage!
  const turnRes = await adapter.turnResult({ threadId: THREAD_ID, messageId: "msg-live-1", turnCommandId: "cmd-live-1" });
  assert.equal(turnRes.state, "cancelled");
  assert.equal(turnRes.tokenUsage.usedTokens, 45_000);
  assert.equal(turnRes.tokenUsage.cachedInputTokens, 25_000);
  assert.equal(turnRes.contextUsage.maxTokens, 200_000);
  assert.equal(turnRes.contextUsage.autoCompactThreshold, 165_000);
});

test("P0-4: standalone TurnInterrupter with readThreadBounded polls bounded snapshots and never force-stops a queued run behind another active turn", async () => {
  const seenMaxUserTurns = [];
  let queuedStatus = "queued";
  const forceStops = [];

  const boundedProjection = () => ({
    snapshotSequence: 3,
    projection: {
      thread: baseThread(),
      runs: [
        { id: "run-other-active", ordinal: 1, status: "running", userMessageId: "msg-other" },
        { id: "run-queued-target", ordinal: 2, status: queuedStatus, userMessageId: "msg-queued" },
      ],
      messages: [
        { id: "msg-other", role: "user", runId: "run-other-active", text: "active" },
        { id: "msg-queued", role: "user", runId: "run-queued-target", text: "queued" },
      ],
      turnItems: [],
      runtimeRequests: [],
    },
  });

  const interrupter = new TurnInterrupter({
    readThreadBounded: async (threadId, { maxUserTurns }) => {
      assert.equal(threadId, THREAD_ID);
      seenMaxUserTurns.push(maxUserTurns);
      return boundedProjection();
    },
    dispatch: async () => ({ sequence: 1 }), // simulate queued cancel not settling within waitMs
    forceStopThread: async (threadId, opts) => { forceStops.push({ threadId, ...opts }); },
    withThreadLock: createThreadLock(),
    boundedMaxUserTurns: 7,
    startWaitMs: 50,
    terminalWaitMs: 25,
    totalBudgetMs: 400,
    intervalMs: 5,
  });

  const res = await interrupter.interrupt({
    requestId: "stop-queued-no-forcestop",
    threadId: THREAD_ID,
    messageId: "msg-queued",
    turnCommandId: "cmd-queued",
    reason: "user_stop",
    waitMs: 25,
  });
  assert.equal(res.status, "unavailable");
  assert.equal(res.cancellation, "interrupt_requested_unconfirmed");
  assert.equal(forceStops.length, 0, "must never forceStopThread for a queued run while another turn owns the session");
  assert.ok(seenMaxUserTurns.length >= 2 && seenMaxUserTurns.every((n) => n === 7));
});

