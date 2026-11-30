import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { nativeTurnProgress } from "../src/t3-v2.mjs";
import { LoopbackRuntimeAdapter } from "../src/outbound-pairer.mjs";

const THREAD_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const MESSAGE_ID = "msg-user-1";
const TURN_CMD_ID = "cmd-turn-1";
const RUN_ID = `run:thread:${THREAD_ID}:ordinal:1`;

function sampleV2Detail({ runStatus = "running", extraText = "", items = [] } = {}) {
  return {
    snapshotSequence: 42,
    projection: {
      updatedAt: "2026-11-30T08:00:10.000Z",
      thread: {
        id: THREAD_ID,
        projectId: PROJECT_ID,
        title: "Test Thread",
        workspaceRoot: "/tmp/workspace-ok",
        runtimeMode: "full-access",
        interactionMode: "default",
        modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
        createdAt: "2026-11-30T08:00:00.000Z",
        updatedAt: "2026-11-30T08:00:10.000Z",
      },
      runs: [
        {
          id: RUN_ID,
          userMessageId: MESSAGE_ID,
          status: runStatus,
          providerInstanceId: "antigravity",
          modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
          requestedAt: "2026-11-30T08:00:01.000Z",
          startedAt: "2026-11-30T08:00:02.000Z",
          updatedAt: "2026-11-30T08:00:10.000Z",
        },
      ],
      messages: [
        {
          id: MESSAGE_ID,
          role: "user",
          runId: RUN_ID,
          text: "SECRET POLICY ENVELOPE: never leak this",
          streaming: false,
          createdAt: "2026-11-30T08:00:01.000Z",
          updatedAt: "2026-11-30T08:00:01.000Z",
        },
        {
          id: "msg-a-1",
          role: "assistant",
          runId: RUN_ID,
          text: "Inspecting the codebase now.",
          streaming: false,
          createdAt: "2026-11-30T08:00:04.000Z",
          updatedAt: "2026-11-30T08:00:04.000Z",
        },
        {
          id: "msg-a-2",
          role: "assistant",
          runId: RUN_ID,
          text: extraText || "Drafting the patch...",
          streaming: true,
          createdAt: "2026-11-30T08:00:08.000Z",
          updatedAt: "2026-11-30T08:00:10.000Z",
        },
      ],
      turnItems: items,
      providerThreads: [{ providerInstanceId: "antigravity", status: "active" }],
      runtimeRequests: [],
      subagents: [],
    },
  };
}

test("nativeTurnProgress aggregates settled + streaming assistant text and safe tool labels without leaking secrets", () => {
  const detail = sampleV2Detail({
    items: [
      {
        id: "item-cmd-1",
        runId: RUN_ID,
        type: "command_execution",
        status: "completed",
        title: "cat /etc/secret.env",
        input: { cmd: "cat /etc/secret.env" },
        output: "TOKEN=supersecret",
        startedAt: "2026-11-30T08:00:03.000Z",
        completedAt: "2026-11-30T08:00:04.000Z",
      },
      {
        id: "item-mcp-1",
        runId: RUN_ID,
        type: "dynamic_tool",
        status: "completed",
        toolName: "mcp__jack__canvas_project",
        toolSource: { key: "mcp:jack", name: "Jack" },
        title: "secret input title",
        completedAt: "2026-11-30T08:00:06.000Z",
      },
      {
        id: "item-builtin-1",
        runId: RUN_ID,
        type: "dynamic_tool",
        status: "running",
        toolName: "read_file",
        title: "/Users/matej/.ssh/id_rsa",
        startedAt: "2026-11-30T08:00:09.000Z",
      },
    ],
  });

  const progress = nativeTurnProgress(detail, { threadId: THREAD_ID, messageId: MESSAGE_ID });
  assert.ok(progress);
  assert.equal(progress.v, 1);
  assert.equal(progress.turnId, RUN_ID);
  assert.equal(progress.text, "Inspecting the codebase now.\n\nDrafting the patch...");
  assert.equal(progress.textTruncated, false);
  assert.doesNotMatch(JSON.stringify(progress), /SECRET POLICY|supersecret|secret\.env|id_rsa|secret input/);
  assert.deepEqual(progress.steps, {
    total: 3,
    failed: 0,
    byKind: { command: 1, file: 0, web: 0, tool: 2, other: 0 },
  });
  assert.equal(progress.current?.label, "Using a tool");
  assert.deepEqual(
    progress.recentSteps.map((s) => s.label),
    ["Ran a command", "Used: canvas_project (Jack)", "Using a tool"],
  );
});

test("nativeTurnProgress truncates tail cleanly at 16 KiB UTF-8 boundary", () => {
  const big = "🚀".repeat(5000); // 20,000 UTF-8 bytes
  const progress = nativeTurnProgress(sampleV2Detail({ extraText: big }), { threadId: THREAD_ID, messageId: MESSAGE_ID });
  assert.equal(progress.textTruncated, true);
  assert.ok(Buffer.byteLength(progress.text, "utf8") <= 16 * 1024);
  assert.ok(!progress.text.includes("\ufffd"), "must not split multibyte emoji");
});

test("OutboundPairer advertises talkTurnProgress/v1 and only includes progress when negotiated and pending", async () => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tentacles-prog-")));
  try {
    let currentDetail = sampleV2Detail({ runStatus: "running" });
    currentDetail.projection.thread.workspaceRoot = ws;
    const client = {
      turnResultSource: "native-v2",
      protocol: async () => 2,
      talkCapabilities: async () => ({ talkTurnResult: "v1" }),
      request: async (pathname) => {
        if (pathname === "/api/orchestration/shell") {
          return {
            schemaVersion: 2,
            projects: [{ id: PROJECT_ID, workspaceRoot: ws }],
            threads: [{ id: THREAD_ID, projectId: PROJECT_ID }],
          };
        }
        return currentDetail;
      },
      snapshot: async () => ({
        projects: [{ id: PROJECT_ID, workspaceRoot: ws }],
        threads: [{ id: THREAD_ID, projectId: PROJECT_ID }],
      }),
    };
    const pairer = new LoopbackRuntimeAdapter({
      client,
      allowedWorkspaces: [ws],
      doctorImpl: async () => ({
        capabilities: { talkTurnResult: "v1" },
        labs: [],
      }),
    });

    const status = await pairer.doctorStatus({});
    assert.equal(status.capabilities.talkTurnProgress, "v1");

    // Legacy call without includeProgress omits progress key completely.
    const legacy = await pairer.turnResult({ threadId: THREAD_ID, messageId: MESSAGE_ID, turnCommandId: TURN_CMD_ID });
    assert.equal(legacy.state, "pending");
    assert.equal(Object.hasOwn(legacy, "progress"), false);

    // Negotiated call with includeProgress: true includes progress while pending.
    const withProg = await pairer.turnResult({
      threadId: THREAD_ID,
      messageId: MESSAGE_ID,
      turnCommandId: TURN_CMD_ID,
      includeProgress: true,
    });
    assert.equal(withProg.state, "pending");
    assert.equal(withProg.progress.v, 1);
    assert.match(withProg.progress.text, /Drafting the patch/);

    // Non-boolean includeProgress and extra keys are rejected.
    await assert.rejects(
      () => pairer.turnResult({ threadId: THREAD_ID, messageId: MESSAGE_ID, turnCommandId: TURN_CMD_ID, includeProgress: "yes" }),
      /boolean/,
    );
    await assert.rejects(
      () => pairer.turnResult({ threadId: THREAD_ID, messageId: MESSAGE_ID, turnCommandId: TURN_CMD_ID, extra: 1 }),
      /requires exactly/,
    );

    // Completed turn omits progress even when includeProgress: true.
    currentDetail = sampleV2Detail({ runStatus: "completed" });
    currentDetail.projection.thread.workspaceRoot = ws;
    const done = await pairer.turnResult({
      threadId: THREAD_ID,
      messageId: MESSAGE_ID,
      turnCommandId: TURN_CMD_ID,
      includeProgress: true,
    });
    assert.equal(done.state, "succeeded");
    assert.equal(Object.hasOwn(done, "progress"), false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
