// Slice 2: read-only originate lookup, capability-proved deliveryIntent with
// steer ack metadata, and the confirmed-cancel interrupt for "Interrupt & Send".
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { antigravityRealTurnIds, antigravityWarmupKey } from "../src/antigravity.mjs";
import { continueThread, originateLookup, readBridgeState, writeBridgeState } from "../src/bridge.mjs";
import { LoopbackRuntimeAdapter, RemoteRpcShim } from "../src/outbound-pairer.mjs";
import { refusalOf } from "../src/refusal-codes.mjs";
import { MAX_CONFIRM_WAIT_MS, requireInterruptParams } from "../src/turn-interrupt.mjs";
import { nativeDeliveryAck, nativeTurnResult, T3RpcRejectedError, translateCommand } from "../src/t3-v2.mjs";

const THREAD_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const HOST_RUN = "run:thread:host:ordinal:1";

function tempDir(prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(directory, 0o700);
  return directory;
}

function v2Detail({ runs = [], messages = [], threadId = THREAD_ID } = {}) {
  return { snapshotSequence: 1, projection: { thread: { id: threadId, projectId: PROJECT_ID, title: "t", runtimeMode: "full-access", interactionMode: "default" }, runs, messages, turnItems: [] } };
}

const hostRun = (status = "running") => ({ id: HOST_RUN, ordinal: 1, status, userMessageId: "host-msg", modelSelection: { instanceId: "codex", model: "gpt-6" }, freshContext: true });

// ── originate-lookup ───────────────────────────────────────────────────────

function ledgerWith(stateFile, originations) {
  const state = readBridgeState(stateFile); // empty state when the file is missing
  state.originations = originations;
  writeBridgeState(state, stateFile);
}

const intent = (suffix, extra = {}) => ({
  workspace: "/w", title: "t", messageDigest: "d", projectId: `project-${suffix}`, projectCommandId: `pc-${suffix}`,
  threadId: `thread-${suffix}`, threadCommandId: `tc-${suffix}`, turnCommandId: `turn-${suffix}`, messageId: `msg-${suffix}`, ...extra,
});

test("originate-lookup finds exact keys, Antigravity warm-up keys, and reports misses without writing", () => {
  const directory = tempDir("t3-originate-lookup-");
  const stateFile = path.join(directory, "state.json");
  assert.deepEqual(originateLookup({ idempotencyKey: "jack-talk:none", stateFile }), { found: false, idempotencyKey: "jack-talk:none" });
  assert.equal(fs.existsSync(stateFile), false, "a miss on a missing ledger never creates it");

  const longKey = `jack-talk:${"x".repeat(245)}`; // 255 chars: over 249, so the warm-up key is hashed
  ledgerWith(stateFile, {
    "jack-talk:exact": intent("exact", { createdAt: "2026-12-03T10:00:00.000Z" }),
    "jack-talk:legacy": intent("legacy"),
    [antigravityWarmupKey("jack-talk:ag")]: intent("warm"),
    [antigravityWarmupKey(longKey)]: intent("long"),
  });
  const before = fs.readFileSync(stateFile, "utf8");
  const mtime = fs.statSync(stateFile).mtimeMs;

  assert.deepEqual(originateLookup({ idempotencyKey: "jack-talk:exact", stateFile }), {
    found: true, idempotencyKey: "jack-talk:exact", threadId: "thread-exact", projectId: "project-exact",
    messageId: "msg-exact", turnCommandId: "turn-exact", createdAt: "2026-12-03T10:00:00.000Z", variant: "exact",
  });
  assert.equal(originateLookup({ idempotencyKey: "jack-talk:legacy", stateFile }).createdAt, null);

  // The warm-up thread is the real thread; the real turn's ids derive from the key.
  const ag = originateLookup({ idempotencyKey: "jack-talk:ag", stateFile });
  assert.equal(antigravityWarmupKey("jack-talk:ag"), "jack-talk:ag:warmup");
  assert.deepEqual(ag, {
    found: true, idempotencyKey: "jack-talk:ag", threadId: "thread-warm", projectId: "project-warm",
    ...antigravityRealTurnIds("jack-talk:ag"), createdAt: null, variant: "antigravity-warmup",
    warmupMessageId: "msg-warm", warmupTurnCommandId: "turn-warm",
  });
  assert.match(antigravityWarmupKey(longKey), /^warmup:[0-9a-f]{64}$/);
  assert.equal(originateLookup({ idempotencyKey: longKey, stateFile }).threadId, "thread-long");
  // Looking up the warm-up key itself is an exact hit.
  assert.equal(originateLookup({ idempotencyKey: "jack-talk:ag:warmup", stateFile }).variant, "exact");

  assert.throws(() => originateLookup({ idempotencyKey: "bad key", stateFile }), /1-256 safe characters/);
  assert.throws(() => originateLookup({ stateFile }), /1-256 safe characters/);
  assert.equal(fs.readFileSync(stateFile, "utf8"), before);
  assert.equal(fs.statSync(stateFile).mtimeMs, mtime);
  assert.equal(fs.existsSync(`${stateFile}.lock`), false, "lookup never takes the ledger lock");
});

test("ledger validation accepts createdAt and refuses a non-string one", () => {
  const stateFile = path.join(tempDir("t3-originate-created-"), "state.json");
  ledgerWith(stateFile, { k: intent("k", { createdAt: "2026-12-03T10:00:00.000Z" }) });
  const state = readBridgeState(stateFile);
  state.originations.k.createdAt = 5;
  assert.throws(() => writeBridgeState(state, stateFile), /originations\.k\.createdAt/);
});

test("originate-lookup RPC is opt-in, exact-parameter and read-only", async () => {
  const calls = [];
  const runtime = new LoopbackRuntimeAdapter({ client: {}, originateLookupImpl: (input) => { calls.push(input); return { found: false, idempotencyKey: input.idempotencyKey }; } });
  assert.equal(new RemoteRpcShim(runtime).rpcMethods.includes("originate-lookup"), false);
  const shim = new RemoteRpcShim(runtime, { enableOriginateLookup: true });
  assert.ok(shim.rpcMethods.includes("originate-lookup"));
  const ok = await shim.handle({ version: 1, type: "rpc.request", id: "r1", method: "originate-lookup", params: { idempotencyKey: "jack-talk:1" } });
  assert.deepEqual(ok.result, { found: false, idempotencyKey: "jack-talk:1" });
  const extra = await shim.handle({ version: 1, type: "rpc.request", id: "r2", method: "originate-lookup", params: { idempotencyKey: "k", stateFile: "/etc/passwd" } });
  assert.equal(extra.type, "rpc.error");
  assert.deepEqual(calls, [{ idempotencyKey: "jack-talk:1" }]);
});

// ── deliveryIntent translation and ack ─────────────────────────────────────

const turnStart = (extra = {}) => ({ type: "thread.turn.start", commandId: "c", threadId: "t", runtimeMode: "full-access", message: { messageId: "m", role: "user", text: "hi", attachments: [] }, ...extra });

test("deliveryIntent maps to T3's own steer and queue dispatch shapes", async () => {
  const last = async (command) => (await translateCommand(command)).at(-1).payload;
  assert.deepEqual([(await last(turnStart())).deliveryIntent, (await last(turnStart())).dispatchMode], ["auto", { type: "start_immediately" }]);
  const steer = await last(turnStart({ deliveryIntent: "steer" }));
  assert.deepEqual([steer.deliveryIntent, steer.dispatchMode], ["steer", { type: "start_immediately" }]);
  const queue = await last(turnStart({ deliveryIntent: "queue" }));
  assert.equal(Object.hasOwn(queue, "deliveryIntent"), false);
  assert.deepEqual(queue.dispatchMode, { type: "queue_after_active" });
  await assert.rejects(translateCommand(turnStart({ deliveryIntent: "restart" })), /delivery intent/);
});

test("delivery ack tells a new turn, a queued run, a steer and a pending placement apart", () => {
  const ack = (runs, messages) => nativeDeliveryAck(v2Detail({ runs, messages }), { threadId: THREAD_ID, messageId: "m" });
  assert.deepEqual(ack([{ id: "r1", status: "running", userMessageId: "m" }], []), { accepted: true, deliveredAs: "turn", turnId: "r1", activeRunId: "r1" });
  assert.deepEqual(ack([hostRun(), { id: "r2", ordinal: 2, status: "queued", userMessageId: "m" }], []), { accepted: true, deliveredAs: "queue", turnId: "r2", activeRunId: HOST_RUN });
  assert.deepEqual(ack([hostRun()], [{ id: "m", role: "user", text: "x", runId: HOST_RUN }]), { accepted: true, deliveredAs: "steer", turnId: HOST_RUN, activeRunId: HOST_RUN });
  assert.deepEqual(ack([hostRun()], [{ id: "m", role: "user", text: "x", runId: null }]), { accepted: true, deliveredAs: "pending", turnId: null, activeRunId: HOST_RUN });
  assert.throws(() => nativeDeliveryAck(v2Detail({ threadId: "other" }), { threadId: THREAD_ID, messageId: "m" }), /identity mismatch/);
});

test("turn-result joins a steered message to its host run, never with fresh-context proof", () => {
  const tuple = { threadId: THREAD_ID, messageId: "m", turnCommandId: "cmd" };
  const steeredRow = { id: "m", role: "user", text: "also do y", runId: HOST_RUN };
  const running = nativeTurnResult(v2Detail({ runs: [hostRun()], messages: [steeredRow] }), tuple);
  assert.equal(running.state, "pending");
  assert.equal(running.turnId, HOST_RUN);
  assert.equal(running.deliveredAs, "steer");
  const done = nativeTurnResult(v2Detail({
    runs: [hostRun("completed")],
    messages: [steeredRow, { id: "a1", role: "assistant", text: "done x and y", runId: HOST_RUN, streaming: false }],
  }), tuple);
  assert.equal(done.state, "succeeded");
  assert.equal(done.assistantMessageId, "a1");
  assert.equal(done.outputText, "done x and y");
  assert.equal(Object.hasOwn(done, "freshProviderContext"), false);
  // An own-run message keeps the exact historical shape (no deliveredAs).
  const own = nativeTurnResult(v2Detail({ runs: [hostRun("completed")], messages: [{ id: "a1", role: "assistant", text: "x", runId: HOST_RUN }] }), { ...tuple, messageId: "host-msg" });
  assert.equal(Object.hasOwn(own, "deliveredAs"), false);
});

test("pairer turn-result passes deliveredAs through for a steered message", async () => {
  const ws = fs.realpathSync(tempDir("t3-steer-ws-"));
  const detail = v2Detail({ runs: [hostRun()], messages: [{ id: "m", role: "user", text: "x", runId: HOST_RUN }] });
  detail.projection.thread.workspaceRoot = ws;
  const client = {
    turnResultSource: "native-v2",
    protocol: async () => 2,
    talkCapabilities: async () => ({ talkTurnResult: "v1" }),
    request: async (pathname) => pathname === "/api/orchestration/shell"
      ? { schemaVersion: 2, projects: [{ id: PROJECT_ID, workspaceRoot: ws }], threads: [{ id: THREAD_ID, projectId: PROJECT_ID }] }
      : detail,
    snapshot: async () => ({ projects: [{ id: PROJECT_ID, workspaceRoot: ws }], threads: [{ id: THREAD_ID, projectId: PROJECT_ID }] }),
  };
  const adapter = new LoopbackRuntimeAdapter({ client, allowedWorkspaces: [ws] });
  const result = await adapter.turnResult({ threadId: THREAD_ID, messageId: "m", turnCommandId: "cmd" });
  assert.equal(result.deliveredAs, "steer");
  assert.equal(result.turnId, HOST_RUN);
});

// ── continueThread with deliveryIntent ─────────────────────────────────────

function continueClient({ protocol = 2, rejectWith, runs = [hostRun()] } = {}) {
  const messages = [];
  const state = { dispatched: [], protocolCalls: 0 };
  const client = {
    protocol: async () => { state.protocolCalls += 1; return protocol; },
    thread: async () => ({ thread: { id: THREAD_ID, projectId: PROJECT_ID, modelSelection: { instanceId: "codex", model: "gpt-6", options: [{ id: "reasoningEffort", value: "high" }] }, messages } }),
    dispatch: async (command) => {
      state.dispatched.push(command);
      if (rejectWith) throw rejectWith;
      messages.push({ id: command.message.messageId, role: "user", text: command.message.text, runId: command.deliveryIntent === "steer" ? HOST_RUN : null });
    },
    request: async () => v2Detail({ runs, messages: messages.map((message) => ({ ...message })) }),
  };
  return { client, state };
}

const input = (extra = {}) => ({ threadId: THREAD_ID, message: "also do y", messageId: "m", turnCommandId: "cmd", runtimeMode: "full-access", ...extra });

test("continue without deliveryIntent keeps the exact historical result and never probes the protocol", async () => {
  const { client, state } = continueClient();
  assert.deepEqual(await continueThread(client, input()), { threadId: THREAD_ID, projectId: PROJECT_ID, messageId: "m", turnCommandId: "cmd" });
  assert.equal(state.protocolCalls, 0);
  assert.equal(Object.hasOwn(state.dispatched[0], "deliveryIntent"), false);
});

test("continue with steer dispatches the intent and acks where T3 placed it", async () => {
  const { client, state } = continueClient();
  const result = await continueThread(client, input({ deliveryIntent: "steer" }));
  assert.equal(state.dispatched[0].deliveryIntent, "steer");
  assert.deepEqual(result.delivery, { requested: "steer", accepted: true, deliveredAs: "steer", turnId: HOST_RUN, activeRunId: HOST_RUN });
  // An explicit auto sends no new field but still gets the ack.
  const auto = continueClient();
  const autoResult = await continueThread(auto.client, input({ deliveryIntent: "auto" }));
  assert.equal(Object.hasOwn(auto.state.dispatched[0], "deliveryIntent"), false);
  assert.equal(autoResult.delivery.requested, "auto");
});

test("steer and queue refuse with fixed codes before anything runs twice", async () => {
  const v1 = continueClient({ protocol: 1 });
  await assert.rejects(continueThread(v1.client, input({ deliveryIntent: "steer" })), (error) => error.code === "steer_unsupported" && refusalOf(error).code === "talk.delivery_intent_unsupported");
  await assert.rejects(continueThread(v1.client, input({ deliveryIntent: "queue" })), (error) => error.code === "queue_unsupported");
  assert.equal(v1.state.dispatched.length, 0);

  const raced = continueClient({ rejectWith: new T3RpcRejectedError("orchestration.dispatchCommand", `Target run ${HOST_RUN} is completed and cannot be steered.`) });
  await assert.rejects(continueThread(raced.client, input({ deliveryIntent: "steer" })), (error) => error.code === "turn_already_finished" && refusalOf(error).code === "talk.turn_already_finished");

  const refused = continueClient({ rejectWith: new T3RpcRejectedError("orchestration.dispatchCommand", "Commands must run as a separate turn. Queue it or wait for the active turn to finish.") });
  await assert.rejects(continueThread(refused.client, input({ deliveryIntent: "steer" })), (error) => error.code === "steer_unsupported" && refusalOf(error).code === "talk.steer_unsupported");

  // An ambiguous transport failure is not a definitive refusal: it is never relabelled.
  const ambiguous = continueClient({ rejectWith: new Error("socket hang up") });
  await assert.rejects(continueThread(ambiguous.client, input({ deliveryIntent: "steer" })), /socket hang up/);

  const bad = continueClient();
  await assert.rejects(continueThread(bad.client, input({ deliveryIntent: "restart" })), /auto, steer or queue/);
  assert.equal(bad.state.dispatched.length, 0);
});

// ── confirmed-cancel interrupt ─────────────────────────────────────────────

const STOP = { requestId: "stop-1", threadId: "thread-1", messageId: "message-a", turnCommandId: "command-a", reason: "user_stop" };

test("interrupt waitMs is optional, validated and capped", () => {
  assert.equal(Object.hasOwn(requireInterruptParams(STOP), "waitMs"), false);
  assert.equal(requireInterruptParams({ ...STOP, waitMs: 60_000 }).waitMs, MAX_CONFIRM_WAIT_MS);
  assert.throws(() => requireInterruptParams({ ...STOP, waitMs: -1 }), /non-negative integer/);
  assert.throws(() => requireInterruptParams({ ...STOP, waitMs: "5" }), /non-negative integer/);
  assert.throws(() => requireInterruptParams({ ...STOP, other: 1 }), /exactly/);
});

function interruptAdapter({ cancels = true, startState = "pending" } = {}) {
  const turn = { threadId: "thread-1", messageId: "message-a", turnCommandId: "command-a", turnId: "turn-a", state: startState };
  let session = startState === "pending" ? { status: "running", activeTurnId: "turn-a" } : { status: "ready", activeTurnId: null };
  const client = {
    request: async (url, options) => {
      if (!options || options.method !== "POST") return { talkTurnResult: "v1" };
      return { ...turn, assistantMessageId: turn.state === "succeeded" ? "a" : null, instanceId: "codex", model: "m", effort: "high", outputText: turn.state === "succeeded" ? "x" : null };
    },
    thread: async (threadId) => ({ thread: { id: threadId, worktreePath: "/synthetic/bot-workspace", session } }),
    dispatch: async () => {
      if (cancels) setTimeout(() => { turn.state = "cancelled"; session = { status: "ready", activeTurnId: null }; }, 10);
      return { accepted: true };
    },
  };
  return new LoopbackRuntimeAdapter({ client, allowedWorkspaces: ["/synthetic/bot-workspace"], interruptOptions: { startWaitMs: 60, terminalWaitMs: 200, totalBudgetMs: 2_000, intervalMs: 5 } });
}

test("interrupt with waitMs reports whether a replacement turn is safe", async () => {
  const confirmed = await interruptAdapter().interrupt({ ...STOP, waitMs: 1_000 });
  assert.equal(confirmed.status, "cancelled");
  assert.equal(confirmed.cancellation, "confirmed_cancelled");

  const idle = await interruptAdapter({ startState: "succeeded" }).interrupt({ ...STOP, waitMs: 1_000 });
  assert.equal(idle.status, "already_terminal");
  assert.equal(idle.cancellation, "already_idle");

  const started = Date.now();
  const unconfirmed = await interruptAdapter({ cancels: false }).interrupt({ ...STOP, waitMs: 30 });
  assert.equal(unconfirmed.status, "unavailable");
  assert.equal(unconfirmed.cancellation, "interrupt_requested_unconfirmed");
  assert.ok(Date.now() - started < 1_000, "the confirmation wait is bounded by waitMs");

  // A turn-interrupt-v1 caller without waitMs gets the exact historical envelope.
  const legacy = await interruptAdapter().interrupt(STOP);
  assert.deepEqual(Object.keys(legacy).sort(), ["contract", "messageId", "outcome", "requestId", "status", "threadId", "turnCommandId"]);
});
