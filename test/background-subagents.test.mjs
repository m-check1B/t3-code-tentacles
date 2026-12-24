import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  MAX_BACKGROUND_SUBAGENTS,
  MAX_BACKGROUND_SUBAGENT_SUMMARY_CHARS,
  nativeTurnResult,
  projectBackgroundSubagents,
  projectShellBackgroundSubagents,
  sanitizeBackgroundSubagentsPayload,
  sanitizeSubagentSummary,
  shellThreadToV1,
  threadDetailToV1,
  V2_PROTOCOL,
} from "../src/t3-v2.mjs";
import { threadEvents } from "../src/thread-events.mjs";
import { T3Client } from "../src/t3-client.mjs";
import { LoopbackRuntimeAdapter } from "../src/outbound-pairer.mjs";

const THREAD_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const MESSAGE_ID = "msg-user-1";
const TURN_CMD_ID = "cmd-turn-1";
const RUN_ID = `run:thread:${THREAD_ID}:ordinal:1`;

function makeV2Detail({
  runStatus = "completed",
  subagents = [],
  turnItems = [],
  providerThreads = [{ id: "pt-1", providerInstanceId: "antigravity", status: "active" }],
  threadExtra = {},
  runs = null,
  includeAssistant = true,
} = {}) {
  const effectiveRuns = runs ?? [
    {
      id: RUN_ID,
      ordinal: 1,
      userMessageId: MESSAGE_ID,
      status: runStatus,
      providerInstanceId: "antigravity",
      modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
      requestedAt: "2026-12-24T10:00:01.000Z",
      startedAt: "2026-12-24T10:00:02.000Z",
      updatedAt: "2026-12-24T10:00:10.000Z",
      ...(runStatus === "completed" ? { completedAt: "2026-12-24T10:00:10.000Z" } : {}),
    },
  ];
  const messages = [
    {
      id: MESSAGE_ID,
      role: "user",
      runId: RUN_ID,
      text: "Check the PR",
      streaming: false,
      createdAt: "2026-12-24T10:00:01.000Z",
      updatedAt: "2026-12-24T10:00:01.000Z",
    },
  ];
  if (includeAssistant) {
    messages.push({
      id: "msg-assistant-1",
      role: "assistant",
      runId: RUN_ID,
      text: "Main turn done; subagents still running.",
      streaming: runStatus === "running",
      createdAt: "2026-12-24T10:00:09.000Z",
      updatedAt: "2026-12-24T10:00:10.000Z",
    });
  }
  return {
    snapshotSequence: 55,
    projection: {
      updatedAt: "2026-12-24T10:00:10.000Z",
      thread: {
        id: THREAD_ID,
        projectId: PROJECT_ID,
        title: "Subagent Telemetry Thread",
        runtimeMode: "full-access",
        interactionMode: "default",
        modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
        createdAt: "2026-12-24T10:00:00.000Z",
        updatedAt: "2026-12-24T10:00:10.000Z",
        ...threadExtra,
      },
      runs: effectiveRuns,
      messages,
      turnItems,
      providerThreads,
      runtimeRequests: [],
      subagents,
    },
  };
}

test("projectBackgroundSubagents: 0 subagents returns explicit zero clear payload", () => {
  assert.deepEqual(projectBackgroundSubagents(null), { activeCount: 0, summary: null });
  assert.deepEqual(projectBackgroundSubagents({ thread: { id: THREAD_ID }, runs: [], subagents: [], turnItems: [] }), {
    activeCount: 0,
    summary: null,
  });
});

test("projectBackgroundSubagents: 1 active subagent prefers title, falls back to progress, never leaks prompt or result", () => {
  const fromTitle = projectBackgroundSubagents({
    runs: [{ id: RUN_ID, ordinal: 1, status: "completed" }],
    subagents: [
      {
        id: "sa-1",
        runId: RUN_ID,
        status: "running",
        title: "KRA-12108 Wave A · Unified Sphere Sign-In",
        progress: "Editing auth.ts",
        prompt: "SECRET_PROMPT_DO_NOT_LEAK",
        result: "SECRET_RESULT_DO_NOT_LEAK",
        updatedAt: "2026-12-24T10:01:00.000Z",
      },
    ],
  });
  assert.deepEqual(fromTitle, {
    activeCount: 1,
    summary: "KRA-12108 Wave A · Unified Sphere Sign-In",
  });

  const fromProgress = projectBackgroundSubagents({
    runs: [{ id: RUN_ID, ordinal: 1, status: "completed" }],
    subagents: [
      {
        id: "sa-2",
        runId: RUN_ID,
        status: "waiting",
        title: null,
        progress: "Waiting for CI shard 4",
        prompt: "SECRET_PROMPT_DO_NOT_LEAK",
      },
    ],
  });
  assert.deepEqual(fromProgress, {
    activeCount: 1,
    summary: "Waiting for CI shard 4",
  });

  const promptOnly = projectBackgroundSubagents({
    runs: [{ id: RUN_ID, ordinal: 1, status: "completed" }],
    subagents: [
      {
        id: "sa-3",
        runId: RUN_ID,
        status: "pending",
        title: null,
        prompt: "SECRET_PROMPT_DO_NOT_LEAK",
        result: "SECRET_RESULT_DO_NOT_LEAK",
      },
    ],
  });
  assert.deepEqual(promptOnly, { activeCount: 1, summary: null });
});

test("projectBackgroundSubagents: N subagents, mixed statuses, recency ordering, and 64 cap", () => {
  const mixed = projectBackgroundSubagents({
    runs: [{ id: RUN_ID, ordinal: 1, status: "completed" }],
    subagents: [
      { id: "s-done", status: "completed", title: "Done task", updatedAt: "2026-12-24T10:05:00.000Z" },
      { id: "s-fail", status: "failed", title: "Failed task", updatedAt: "2026-12-24T10:05:00.000Z" },
      { id: "s-cancel", status: "cancelled", title: "Cancelled task" },
      { id: "s-int", status: "interrupted", title: "Interrupted task" },
      { id: "s-idle", status: "idle", title: "Idle task" },
      { id: "s-1", status: "pending", title: "Older active", updatedAt: "2026-12-24T10:01:00.000Z" },
      { id: "s-2", status: "running", title: "Newest active", updatedAt: "2026-12-24T10:04:00.000Z" },
      { id: "s-3", status: "waiting", title: "Middle active", updatedAt: "2026-12-24T10:02:00.000Z" },
      { id: "s-4", status: "running", title: "Fourth active", updatedAt: "2026-12-24T10:00:30.000Z" },
    ],
  });
  assert.deepEqual(mixed, {
    activeCount: 4,
    summary: "Newest active · Middle active · Older active · +1 more",
  });

  const many = Array.from({ length: 80 }, (_, index) => ({
    id: `sa-${index}`,
    status: "running",
    title: `Worker ${index}`,
  }));
  const capped = projectBackgroundSubagents({ subagents: many });
  assert.equal(capped.activeCount, MAX_BACKGROUND_SUBAGENTS);
  assert.ok(capped.summary && capped.summary.length <= MAX_BACKGROUND_SUBAGENT_SUMMARY_CHARS);
});

test("projectBackgroundSubagents: deduplicates across subagents, turnItems, and pendingBackgroundTasks", () => {
  const detail = makeV2Detail({
    subagents: [
      {
        id: "sa-app-1",
        runId: RUN_ID,
        origin: "app_owned",
        childThreadId: "child-1",
        status: "running",
        title: "Audit API routes",
      },
      {
        id: "sa-native-1",
        runId: RUN_ID,
        origin: "provider_native",
        nativeTaskRef: { nativeId: "call_native_1" },
        childThreadId: "child-2",
        status: "waiting",
        title: null,
      },
      {
        id: "sa-finished",
        runId: RUN_ID,
        origin: "app_owned",
        childThreadId: "child-done",
        status: "completed",
        title: "Already finished",
      },
    ],
    turnItems: [
      {
        id: "ti-1",
        runId: RUN_ID,
        type: "subagent",
        subagentId: "sa-app-1",
        childThreadId: "child-1",
        status: "running",
        title: "Audit API routes",
      },
      {
        id: "ti-2",
        runId: RUN_ID,
        type: "subagent",
        subagentId: "sa-native-1",
        nativeItemRef: { nativeId: "call_native_1" },
        childThreadId: "child-2",
        status: "waiting",
        title: "Review web bundle",
      },
      // Stale turnItem referencing an already completed subagent must NOT be counted.
      {
        id: "ti-stale",
        runId: RUN_ID,
        type: "subagent",
        subagentId: "sa-finished",
        childThreadId: "child-done",
        status: "running",
        title: "Ghost",
      },
      // TurnItem-only subagent (not yet in projection.subagents) IS counted.
      {
        id: "ti-only",
        runId: RUN_ID,
        type: "subagent",
        subagentId: "sa-item-only",
        status: "running",
        progress: "Running tests",
      },
    ],
    providerThreads: [
      {
        id: "pt-1",
        providerInstanceId: "antigravity",
        status: "active",
        pendingBackgroundTasks: [
          { taskId: "sa-app-1", kind: "subagent", childThreadId: "child-1", description: "Audit API routes" },
          { taskId: "call_native_1", kind: "subagent", childThreadId: "child-2", description: "Review web bundle" },
          { taskId: "sa-finished", kind: "subagent", childThreadId: "child-done", description: "Ghost" },
          { taskId: "cmd-monitor-1", kind: "monitor", description: "Not a subagent" },
        ],
      },
    ],
  });

  const result = projectBackgroundSubagents(detail.projection);
  assert.deepEqual(result, {
    activeCount: 3,
    summary: "Audit API routes · Review web bundle · Running tests",
  });
});

test("projectBackgroundSubagents: active subagent on resumed childThreadId is not shadowed by older completed row", () => {
  const result = projectBackgroundSubagents({
    runs: [{ id: RUN_ID, ordinal: 1, status: "completed" }],
    subagents: [
      { id: "sa-old", childThreadId: "child-shared", status: "completed", title: "Old run" },
      { id: "sa-new", childThreadId: "child-shared", status: "running", title: "Resumed run" },
    ],
  });
  assert.deepEqual(result, { activeCount: 1, summary: "Resumed run" });

  // Transient resumed turnItem with a new subagentId is not shadowed by an older completed subagents row on the same childThreadId.
  const transient = projectBackgroundSubagents({
    runs: [{ id: RUN_ID, ordinal: 1, status: "completed" }],
    subagents: [
      { id: "sa-old", childThreadId: "child-shared", status: "completed", title: "Old run" },
    ],
    turnItems: [
      { id: "ti-new", type: "subagent", subagentId: "sa-new", childThreadId: "child-shared", status: "running", title: "Resumed item" },
    ],
  });
  assert.deepEqual(transient, { activeCount: 1, summary: "Resumed item" });

  // Terminal turnItem without a projection.subagents row suppresses stale pendingBackgroundTasks.
  const terminalItemSuppressesTask = projectBackgroundSubagents({
    runs: [{ id: RUN_ID, ordinal: 1, status: "completed" }],
    subagents: [],
    turnItems: [
      { id: "ti-done", type: "subagent", subagentId: "sa-done-item", status: "completed", title: "Finished" },
    ],
    providerThreads: [
      { id: "pt-1", status: "active", pendingBackgroundTasks: [{ taskId: "sa-done-item", kind: "subagent", description: "Stale task" }] },
    ],
  });
  assert.deepEqual(terminalItemSuppressesTask, { activeCount: 0, summary: null });
});

test("projectBackgroundSubagents: deduplicates identical taskId across providerThread and thread pendingBackgroundTasks", () => {
  const deduped = projectBackgroundSubagents({
    thread: {
      id: THREAD_ID,
      pendingBackgroundTasks: [
        { taskId: "task-shared", kind: "subagent", childThreadId: "child-x", description: "Shared task" },
      ],
    },
    runs: [{ id: RUN_ID, ordinal: 1, status: "completed" }],
    providerThreads: [
      {
        id: "pt-live",
        status: "active",
        pendingBackgroundTasks: [
          { taskId: "task-shared", kind: "subagent", childThreadId: "child-x", description: "Shared task" },
        ],
      },
      // Closed provider thread without activeProviderThreadId set must be ignored.
      {
        id: "pt-closed",
        status: "closed",
        pendingBackgroundTasks: [
          { taskId: "task-closed", kind: "subagent", description: "Stale closed task" },
        ],
      },
    ],
  });
  assert.deepEqual(deduped, { activeCount: 1, summary: "Shared task" });
});

test("projectBackgroundSubagents: degrades safely without throwing on malformed upstream projections", () => {
  assert.deepEqual(projectBackgroundSubagents({
    thread: "not-an-object",
    runs: "not-an-array",
    subagents: [null, 42, { status: "running", title: 123, progress: {}, nativeTaskRef: "bad", updatedAt: 99 }],
    turnItems: "not-an-array",
    providerThreads: [null, { status: "active", pendingBackgroundTasks: "bad" }],
  }), { activeCount: 1, summary: null });
});

test("projectBackgroundSubagents: excludes rolled-back runs and respects activeProviderThreadId", () => {
  const rolledBack = projectBackgroundSubagents({
    thread: { id: THREAD_ID, activeProviderThreadId: "pt-active" },
    runs: [{ id: RUN_ID, ordinal: 1, status: "rolled_back" }],
    subagents: [{ id: "sa-rb", runId: RUN_ID, status: "running", title: "Rolled back" }],
    turnItems: [{ id: "ti-rb", runId: RUN_ID, type: "subagent", status: "running", title: "Rolled back" }],
    providerThreads: [
      { id: "pt-active", status: "active", pendingBackgroundTasks: [{ taskId: "t-rb", kind: "subagent", description: "Rolled back" }] },
    ],
  });
  assert.deepEqual(rolledBack, { activeCount: 0, summary: null });

  const scopedProvider = projectBackgroundSubagents({
    thread: { id: THREAD_ID, activeProviderThreadId: "pt-active" },
    runs: [{ id: RUN_ID, ordinal: 1, status: "completed" }],
    providerThreads: [
      { id: "pt-old", status: "closed", pendingBackgroundTasks: [{ taskId: "t-old", kind: "subagent", description: "Old provider" }] },
      { id: "pt-active", status: "active", pendingBackgroundTasks: [{ taskId: "t-live", kind: "subagent", description: "Active provider" }] },
    ],
  });
  assert.deepEqual(scopedProvider, { activeCount: 1, summary: "Active provider" });
});

test("sanitizeSubagentSummary strips ANSI/control/bidi chars, redacts secrets, and truncates surrogate-safely", () => {
  const dirty = "\x1b[31mIn\x1b[1mspect\x1b[0m\t\n\u202eauth with Bearer supersecrettoken123 and Basic dXNlcjpwYXNz and ghp_\x1b[32m1234567890abcdef\x1b[0m and sk-live12 and https://alice:s3cr3t@example.com/repo and api_key=abc123";
  const cleaned = sanitizeSubagentSummary(dirty);
  assert.equal(cleaned, "Inspect auth with [redacted] and [redacted] and [redacted] and [redacted] and https://[redacted]@example.com/repo and [redacted]");
  // Normal prose with colons is preserved.
  assert.equal(sanitizeSubagentSummary("Auth token: refresh flow audit"), "Auth token: refresh flow audit");
  assert.equal(sanitizeSubagentSummary("   \n\t\x00  "), null);

  // Build string ending with emoji surrogate pair right across the 160-char boundary.
  const emoji = "🚀"; // 2 UTF-16 code units
  const longWithEmoji = "a".repeat(MAX_BACKGROUND_SUBAGENT_SUMMARY_CHARS - 2) + emoji + "tail";
  const truncated = sanitizeSubagentSummary(longWithEmoji);
  assert.ok(truncated !== null);
  assert.ok(truncated.length <= MAX_BACKGROUND_SUBAGENT_SUMMARY_CHARS);
  assert.ok(truncated.endsWith("…"));
  // Ensure no lone high surrogate before the ellipsis.
  const beforeEllipsis = truncated.charCodeAt(truncated.length - 2);
  assert.equal(beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff, false);
});

test("sanitizeBackgroundSubagentsPayload clamps counts, clears summary at 0, and rejects malformed inputs", () => {
  assert.deepEqual(sanitizeBackgroundSubagentsPayload({ activeCount: 0, summary: "stale" }), {
    activeCount: 0,
    summary: null,
  });
  assert.deepEqual(sanitizeBackgroundSubagentsPayload({ activeCount: 99, summary: "many" }), {
    activeCount: MAX_BACKGROUND_SUBAGENTS,
    summary: "many",
  });
  assert.equal(sanitizeBackgroundSubagentsPayload(null), null);
  assert.equal(sanitizeBackgroundSubagentsPayload({ activeCount: -1 }), null);
  assert.equal(sanitizeBackgroundSubagentsPayload({ activeCount: 1.5 }), null);
  assert.equal(sanitizeBackgroundSubagentsPayload({ activeCount: "2" }), null);
});

test("thread-events and turn-result emit live backgroundSubagents and clear cleanly on N -> 0 transition", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tentacles-bg-subagents-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const workspace = path.join(tmpDir, "workspace");
  const journalDir = path.join(tmpDir, "journal");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });

  let currentDetail = makeV2Detail({
    runStatus: "running",
    subagents: [
      { id: "sa-1", runId: RUN_ID, status: "running", title: "Wave A audit", updatedAt: "2026-12-24T10:00:08.000Z" },
      { id: "sa-2", runId: RUN_ID, status: "waiting", title: "Wave B tests", updatedAt: "2026-12-24T10:00:07.000Z" },
    ],
  });

  const client = {
    protocol: async () => V2_PROTOCOL,
    turnResultSource: "native-v2",
    talkCapabilities: async () => ({ talkTurnResult: "v1" }),
    snapshot: async () => ({ projects: [{ id: PROJECT_ID, workspaceRoot: workspace }], threads: [] }),
    shell: async () => ({ projects: [{ id: PROJECT_ID, workspaceRoot: workspace }], threads: [] }),
    request: async (pathname) => {
      if (pathname === `/api/orchestration/threads/${THREAD_ID}`) return currentDetail;
      throw new Error(`Unexpected request: ${pathname}`);
    },
    threadDetailBounded: async () => currentDetail,
    thread: async (threadId) => threadDetailToV1(currentDetail, threadId),
  };

  const adapter = new LoopbackRuntimeAdapter({
    client,
    allowedWorkspaces: [workspace],
    threadEventsDirectory: journalDir,
    doctorImpl: async () => ({ labs: [] }),
  });

  // 1. Main turn pending + 2 active subagents.
  const pendingTurn = await adapter.turnResult({
    threadId: THREAD_ID,
    messageId: MESSAGE_ID,
    turnCommandId: TURN_CMD_ID,
    includeProgress: true,
  });
  assert.equal(pendingTurn.state, "pending");
  assert.deepEqual(pendingTurn.backgroundSubagents, {
    activeCount: 2,
    summary: "Wave A audit · Wave B tests",
  });

  const page1 = await adapter.threadEvents({ threadId: THREAD_ID, afterSequence: 0, limit: 100 });
  assert.deepEqual(page1.backgroundSubagents, {
    activeCount: 2,
    summary: "Wave A audit · Wave B tests",
  });

  // 2. Main turn succeeds while 1 subagent is still running (split indicator active).
  currentDetail = makeV2Detail({
    runStatus: "completed",
    subagents: [
      { id: "sa-1", runId: RUN_ID, status: "completed", title: "Wave A audit" },
      { id: "sa-2", runId: RUN_ID, status: "running", title: "Wave B tests" },
    ],
  });
  const succeededTurn = await adapter.turnResult({
    threadId: THREAD_ID,
    messageId: MESSAGE_ID,
    turnCommandId: TURN_CMD_ID,
    includeProgress: true,
  });
  assert.equal(succeededTurn.state, "succeeded");
  assert.deepEqual(succeededTurn.backgroundSubagents, {
    activeCount: 1,
    summary: "Wave B tests",
  });

  const page2 = await adapter.threadEvents({
    threadId: THREAD_ID,
    afterSequence: page1.nextSequence,
    limit: 100,
  });
  assert.deepEqual(page2.backgroundSubagents, {
    activeCount: 1,
    summary: "Wave B tests",
  });

  // 3. Final subagent finishes (N -> 0) with NO new journal events -> explicit clear payload emitted!
  currentDetail = makeV2Detail({
    runStatus: "completed",
    subagents: [
      { id: "sa-1", runId: RUN_ID, status: "completed", title: "Wave A audit" },
      { id: "sa-2", runId: RUN_ID, status: "completed", title: "Wave B tests" },
    ],
  });
  const page3 = await adapter.threadEvents({
    threadId: THREAD_ID,
    afterSequence: page2.nextSequence,
    limit: 100,
  });
  assert.deepEqual(page3.events, []);
  assert.deepEqual(page3.backgroundSubagents, { activeCount: 0, summary: null });

  const clearedTurn = await adapter.turnResult({
    threadId: THREAD_ID,
    messageId: MESSAGE_ID,
    turnCommandId: TURN_CMD_ID,
  });
  assert.equal(clearedTurn.state, "succeeded");
  assert.deepEqual(clearedTurn.backgroundSubagents, { activeCount: 0, summary: null });
});

test("nativeTurnResult emits backgroundSubagents on failed and cancelled terminal states as well", () => {
  for (const [runStatus, expectedState] of [["failed", "failed"], ["cancelled", "cancelled"], ["interrupted", "cancelled"]]) {
    const detail = makeV2Detail({
      runStatus,
      includeAssistant: false,
      subagents: [{ id: "sa-bg", runId: RUN_ID, status: "running", title: "Still finishing" }],
    });
    const res = nativeTurnResult(detail, { threadId: THREAD_ID, messageId: MESSAGE_ID, turnCommandId: TURN_CMD_ID });
    assert.equal(res.state, expectedState);
    assert.deepEqual(res.backgroundSubagents, { activeCount: 1, summary: "Still finishing" });
  }
});

test("projectShellBackgroundSubagents and shellThreadToV1 handle V2 shell telemetry and never false-clear on absent runningSubagentCount", () => {
  assert.equal(projectShellBackgroundSubagents({ id: THREAD_ID, status: "running" }), null);
  // Empty pendingBackgroundTasks WITHOUT runningSubagentCount must NOT assert activeCount: 0.
  assert.equal(projectShellBackgroundSubagents({ id: THREAD_ID, status: "running", pendingBackgroundTasks: [] }), null);
  // Explicit runningSubagentCount: 0 DOES emit explicit zero clear.
  assert.deepEqual(
    projectShellBackgroundSubagents({ id: THREAD_ID, status: "running", runningSubagentCount: 0, pendingBackgroundTasks: [] }),
    { activeCount: 0, summary: null },
  );
  assert.deepEqual(
    projectShellBackgroundSubagents({ id: THREAD_ID, status: "running", runningSubagentCount: 2, pendingBackgroundTasks: [] }),
    { activeCount: 2, summary: null },
  );

  const shellV1 = shellThreadToV1({
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Shell Thread",
    status: "running",
    activeRunId: RUN_ID,
    runningSubagentCount: 1,
    pendingBackgroundTasks: [{ taskId: "sa-1", kind: "subagent", description: "Building bundle" }],
  });
  assert.deepEqual(shellV1.backgroundSubagents, { activeCount: 1, summary: "Building bundle" });
});

test("turn-result shell fast-path avoids false clears and preserves live summary in LoopbackRuntimeAdapter and T3Client", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tentacles-shell-fastpath-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const workspace = path.join(tmpDir, "workspace");
  fs.mkdirSync(workspace, { recursive: true });

  const pendingDetail = makeV2Detail({
    runStatus: "running",
    subagents: [
      { id: "sa-1", runId: RUN_ID, status: "running", title: "Wave A audit" },
      { id: "sa-2", runId: RUN_ID, status: "running", title: "Wave B tests" },
    ],
  });

  let shellPayload = {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Shell Thread",
    status: "running",
    activeRunId: RUN_ID,
    pendingBackgroundTasks: [],
  };
  let detailReads = 0;

  const client = {
    protocol: async () => V2_PROTOCOL,
    turnResultSource: "native-v2",
    talkCapabilities: async () => ({ talkTurnResult: "v1" }),
    snapshot: async () => ({ projects: [{ id: PROJECT_ID, workspaceRoot: workspace }], threads: [] }),
    shell: async () => ({ projects: [{ id: PROJECT_ID, workspaceRoot: workspace }], threads: [] }),
    threadShell: async () => shellThreadToV1(shellPayload),
    request: async (pathname) => {
      if (pathname === `/api/orchestration/threads/${THREAD_ID}`) {
        detailReads += 1;
        return pendingDetail;
      }
      throw new Error(`Unexpected request: ${pathname}`);
    },
    threadDetailBounded: async () => {
      detailReads += 1;
      return pendingDetail;
    },
    thread: async (threadId) => threadDetailToV1(pendingDetail, threadId),
  };

  const adapter = new LoopbackRuntimeAdapter({
    client,
    allowedWorkspaces: [workspace],
    doctorImpl: async () => ({ labs: [] }),
  });

  const tuple = { threadId: THREAD_ID, messageId: MESSAGE_ID, turnCommandId: TURN_CMD_ID };
  // Poll 1: full detail read populates pendingTurnIdentities + lastBackgroundSubagents.
  const first = await adapter.turnResult(tuple);
  assert.equal(detailReads, 1);
  assert.deepEqual(first.backgroundSubagents, { activeCount: 2, summary: "Wave A audit · Wave B tests" });

  // Poll 2: shell fast-path with pendingBackgroundTasks: [] and NO runningSubagentCount omits backgroundSubagents (no false clear!).
  const second = await adapter.turnResult(tuple);
  assert.equal(detailReads, 1);
  assert.equal(Object.hasOwn(second, "backgroundSubagents"), false);

  // Poll 3: shell fast-path with runningSubagentCount: 2 and no task descriptions preserves Poll 1's summary (no flicker!).
  shellPayload = { ...shellPayload, runningSubagentCount: 2 };
  const third = await adapter.turnResult(tuple);
  assert.equal(detailReads, 1);
  assert.deepEqual(third.backgroundSubagents, { activeCount: 2, summary: "Wave A audit · Wave B tests" });

  // Poll 4: shell fast-path with explicit runningSubagentCount: 0 clears cleanly.
  shellPayload = { ...shellPayload, runningSubagentCount: 0 };
  const fourth = await adapter.turnResult(tuple);
  assert.equal(detailReads, 1);
  assert.deepEqual(fourth.backgroundSubagents, { activeCount: 0, summary: null });

  // Direct T3Client.turnResult shell fast-path preserves summary and avoids false clears identically.
  let clientShellCount = undefined;
  const t3Client = new T3Client({
    token: "synthetic-token",
    orchestrationProtocol: V2_PROTOCOL,
    fetchImpl: async (url) => {
      const pathname = new URL(url).pathname;
      if (pathname === "/api/orchestration/shell") {
        return new Response(JSON.stringify({
          schemaVersion: 2,
          snapshotSequence: 56,
          projects: [{ id: PROJECT_ID, workspaceRoot: workspace }],
          threads: [{
            id: THREAD_ID,
            projectId: PROJECT_ID,
            title: "Shell Thread",
            status: "running",
            activeRunId: RUN_ID,
            pendingBackgroundTasks: [],
            ...(clientShellCount !== undefined ? { runningSubagentCount: clientShellCount } : {}),
          }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (pathname === `/api/orchestration/threads/${THREAD_ID}`) {
        return new Response(JSON.stringify(pendingDetail), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected fetch: ${pathname}`);
    },
  });
  t3Client.turnResultSource = "native-v2";

  const c1 = await t3Client.turnResult(tuple);
  assert.deepEqual(c1.backgroundSubagents, { activeCount: 2, summary: "Wave A audit · Wave B tests" });
  const c2 = await t3Client.turnResult(tuple);
  assert.equal(Object.hasOwn(c2, "backgroundSubagents"), false);
  clientShellCount = 2;
  const c3 = await t3Client.turnResult(tuple);
  assert.deepEqual(c3.backgroundSubagents, { activeCount: 2, summary: "Wave A audit · Wave B tests" });
});

test("legacy/patched turn-result omits absent backgroundSubagents and sanitizes valid upstream payloads", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tentacles-legacy-turn-result-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const workspace = path.join(tmpDir, "workspace");
  fs.mkdirSync(workspace, { recursive: true });

  let upstreamResult = {
    threadId: THREAD_ID,
    messageId: MESSAGE_ID,
    turnCommandId: TURN_CMD_ID,
    turnId: RUN_ID,
    assistantMessageId: "msg-a-1",
    instanceId: "claudeAgent",
    model: "claude-opus-5-6",
    effort: "medium",
    state: "succeeded",
    outputText: "Done",
  };
  const client = {
    thread: async () => ({ thread: { id: THREAD_ID, projectId: PROJECT_ID, worktreePath: workspace } }),
    request: async () => upstreamResult,
  };
  const adapter = new LoopbackRuntimeAdapter({
    client,
    allowedWorkspaces: [workspace],
    doctorImpl: async () => ({ labs: [] }),
  });
  const tuple = { threadId: THREAD_ID, messageId: MESSAGE_ID, turnCommandId: TURN_CMD_ID };

  const withoutField = await adapter.turnResult(tuple);
  assert.equal(Object.hasOwn(withoutField, "backgroundSubagents"), false);

  upstreamResult = {
    ...upstreamResult,
    backgroundSubagents: { activeCount: 2, summary: "Legacy\x1b[31m task" },
  };
  const withField = await adapter.turnResult(tuple);
  assert.deepEqual(withField.backgroundSubagents, { activeCount: 2, summary: "Legacy task" });
});

test("threadEvents omits backgroundSubagents on V1 threads lacking the field", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tentacles-v1-thread-events-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.chmodSync(dir, 0o700);
  const v1Client = {
    thread: async () => ({
      thread: {
        id: THREAD_ID,
        session: { status: "ready" },
        messages: [{ id: "m1", role: "user", text: "Hello", createdAt: "2026-12-24T10:00:00.000Z" }],
        activities: [],
      },
    }),
  };
  const page = await threadEvents(v1Client, { threadId: THREAD_ID }, { directory: dir });
  assert.equal(Object.hasOwn(page, "backgroundSubagents"), false);
});
