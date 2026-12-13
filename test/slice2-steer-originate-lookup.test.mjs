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
    found: true, idempotencyKey: "jack-talk:exact", workspace: "/w", threadId: "thread-exact", projectId: "project-exact",
    messageId: "msg-exact", turnCommandId: "turn-exact", createdAt: "2026-12-03T10:00:00.000Z", variant: "exact",
  });
  assert.equal(originateLookup({ idempotencyKey: "jack-talk:legacy", stateFile }).createdAt, null);

  // The warm-up thread is the real thread; the real turn's ids derive from the key.
  const ag = originateLookup({ idempotencyKey: "jack-talk:ag", stateFile });
  assert.equal(antigravityWarmupKey("jack-talk:ag"), "jack-talk:ag:warmup");
  assert.deepEqual(ag, {
    found: true, idempotencyKey: "jack-talk:ag", workspace: "/w", threadId: "thread-warm", projectId: "project-warm",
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

test("originate-lookup RPC is opt-in, exact-parameter, read-only and workspace-scoped", async () => {
  const home = fs.realpathSync(tempDir("t3-lookup-scope-"));
  const allowed = path.join(home, "allowed");
  fs.mkdirSync(allowed, { mode: 0o700 });
  const entries = {
    "jack-talk:in": { found: true, idempotencyKey: "jack-talk:in", workspace: allowed, threadId: "t-in", projectId: "p", messageId: "m", turnCommandId: "c", createdAt: null, variant: "exact" },
    "jack-talk:cli": { found: true, idempotencyKey: "jack-talk:cli", workspace: "/Users/someone/private-project", threadId: "t-out", projectId: "p", messageId: "m", turnCommandId: "c", createdAt: null, variant: "exact" },
  };
  const calls = [];
  const runtime = new LoopbackRuntimeAdapter({
    client: {},
    workspaceHome: home,
    allowedWorkspaces: [allowed],
    originateLookupImpl: (input) => { calls.push(input); return entries[input.idempotencyKey] ?? { found: false, idempotencyKey: input.idempotencyKey }; },
  });
  assert.equal(new RemoteRpcShim(runtime).rpcMethods.includes("originate-lookup"), false);
  const shim = new RemoteRpcShim(runtime, { enableOriginateLookup: true });
  assert.ok(shim.rpcMethods.includes("originate-lookup"));
  const rpc = async (params, id = "r") => shim.handle({ version: 1, type: "rpc.request", id, method: "originate-lookup", params });

  const inScope = (await rpc({ idempotencyKey: "jack-talk:in" })).result;
  assert.equal(inScope.threadId, "t-in");
  assert.equal(Object.hasOwn(inScope, "workspace"), false, "the folder path never goes over the relay");
  assert.equal((await rpc({ idempotencyKey: "jack-talk:in", workspace: allowed })).result.found, true);
  // Another folder, or an entry outside this computer's scope, is indistinguishable from a miss.
  assert.deepEqual((await rpc({ idempotencyKey: "jack-talk:in", workspace: path.join(home, "other") })).result, { found: false, idempotencyKey: "jack-talk:in" });
  assert.deepEqual((await rpc({ idempotencyKey: "jack-talk:cli" })).result, { found: false, idempotencyKey: "jack-talk:cli" });
  assert.deepEqual((await rpc({ idempotencyKey: "jack-talk:none" })).result, { found: false, idempotencyKey: "jack-talk:none" });

  assert.equal((await rpc({ idempotencyKey: "k", stateFile: "/etc/passwd" })).type, "rpc.error");
  assert.equal((await rpc({ idempotencyKey: "k", workspace: 5 })).type, "rpc.error");
  assert.ok(calls.every((call) => Object.keys(call).join() === "idempotencyKey"), "only the key reaches the ledger read");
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
  const restart = await last(turnStart({ deliveryIntent: "restart" }));
  assert.deepEqual([restart.deliveryIntent, restart.dispatchMode], ["restart", { type: "start_immediately" }]);
  await assert.rejects(translateCommand(turnStart({ deliveryIntent: "bogus" })), /delivery intent/);
});

test("delivery ack tells a new turn, a queued run, a steer and a pending placement apart", () => {
  const ack = (runs, messages) => nativeDeliveryAck(v2Detail({ runs, messages }), { threadId: THREAD_ID, messageId: "m" });
  assert.deepEqual(ack([{ id: "r1", status: "running", userMessageId: "m" }], []), { accepted: true, deliveredAs: "turn", turnId: "r1", activeRunId: "r1" });
  assert.deepEqual(ack([hostRun(), { id: "r2", ordinal: 2, status: "queued", userMessageId: "m" }], []), { accepted: true, deliveredAs: "queue", turnId: "r2", activeRunId: HOST_RUN });
  assert.deepEqual(ack([hostRun()], [{ id: "m", role: "user", text: "x", runId: HOST_RUN }]), { accepted: true, deliveredAs: "steer", turnId: HOST_RUN, activeRunId: HOST_RUN });
  assert.deepEqual(ack([hostRun()], [{ id: "m", role: "user", text: "x", runId: null }]), { accepted: true, deliveredAs: "pending", turnId: null, activeRunId: HOST_RUN });
  assert.throws(() => nativeDeliveryAck(v2Detail({ threadId: "other" }), { threadId: THREAD_ID, messageId: "m" }), /identity mismatch/);
  // An id turn-result would refuse is never handed out.
  assert.deepEqual(ack([{ id: "run with spaces/%", status: "running", userMessageId: "m" }], []), { accepted: true, deliveredAs: "turn", turnId: null, activeRunId: null });
});

test("turn-result reports a steer's host result only once the steer is proven delivered", () => {
  const tuple = { threadId: THREAD_ID, messageId: "m", turnCommandId: "cmd" };
  const completedAt = "2026-12-03T10:00:00.000Z";
  const ended = Date.parse(completedAt);
  const steeredRow = { id: "m", role: "user", text: "also do y", runId: HOST_RUN };
  const reply = { id: "a1", role: "assistant", text: "done x and y", runId: HOST_RUN, streaming: false };
  const steerItem = (status) => ({ id: "item-m", type: "user_message", messageId: "m", runId: HOST_RUN, status, inputIntent: "steer" });
  const detail = ({ runStatus = "completed", items = [steerItem("completed")], extraRuns = [], messages = [steeredRow, reply] } = {}) => {
    const value = v2Detail({ runs: [{ ...hostRun(runStatus), completedAt }, ...extraRuns], messages });
    value.projection.turnItems = items;
    return value;
  };
  const at = (detailValue, now) => nativeTurnResult(detailValue, tuple, { now });

  const running = at(detail({ runStatus: "running" }), ended);
  assert.deepEqual([running.state, running.turnId, running.deliveredAs], ["pending", HOST_RUN, "steer"]);
  // Inside the settle window T3 may still re-send the steer as its own turn.
  const settling = at(detail(), ended + 1_000);
  assert.deepEqual([settling.state, settling.outputText, settling.assistantMessageId], ["pending", null, null]);
  // The provider never read it: the host's answer is not the steer's.
  assert.equal(at(detail({ items: [steerItem("pending")] }), ended + 60_000).state, "pending");
  // Stop dropped the unread steer.
  assert.equal(at(detail({ items: [steerItem("cancelled")] }), ended + 60_000).state, "cancelled");

  const delivered = at(detail(), ended + 15_000);
  assert.deepEqual([delivered.state, delivered.assistantMessageId, delivered.outputText, delivered.deliveredAs], ["succeeded", "a1", "done x and y", "steer"]);
  assert.equal(Object.hasOwn(delivered, "freshProviderContext"), false);

  // T3's follow-up after a steer the provider never took: the message's own run wins.
  const followUp = { id: "run:follow-up", ordinal: 2, status: "completed", userMessageId: "m", completedAt };
  const ownReply = { id: "a2", role: "assistant", text: "did y", runId: "run:follow-up", streaming: false };
  const joined = at(detail({ extraRuns: [followUp], messages: [{ ...steeredRow, runId: "run:follow-up" }, reply, ownReply] }), ended + 1_000);
  assert.deepEqual([joined.state, joined.turnId, joined.assistantMessageId, Object.hasOwn(joined, "deliveredAs")], ["succeeded", "run:follow-up", "a2", false]);

  // An own-run message keeps the exact historical shape (no deliveredAs).
  const own = nativeTurnResult(v2Detail({ runs: [hostRun("completed")], messages: [{ id: "a1", role: "assistant", text: "x", runId: HOST_RUN }] }), { ...tuple, messageId: "host-msg" });
  assert.equal(Object.hasOwn(own, "deliveredAs"), false);
});

test("pairer turn-result: a steer whose host run ended waits out T3's follow-up race", async () => {
  const ws = fs.realpathSync(tempDir("t3-steer-ws-"));
  const completedAt = "2026-12-03T10:00:00.000Z";
  let clock = Date.parse(completedAt);
  let detail = v2Detail({ runs: [hostRun()], messages: [{ id: "m", role: "user", text: "x", runId: HOST_RUN }] });
  const client = {
    turnResultSource: "native-v2",
    protocol: async () => 2,
    talkCapabilities: async () => ({ talkTurnResult: "v1" }),
    request: async (pathname) => pathname === "/api/orchestration/shell"
      ? { schemaVersion: 2, projects: [{ id: PROJECT_ID, workspaceRoot: ws }], threads: [{ id: THREAD_ID, projectId: PROJECT_ID }] }
      : detail,
    snapshot: async () => ({ projects: [{ id: PROJECT_ID, workspaceRoot: ws }], threads: [{ id: THREAD_ID, projectId: PROJECT_ID }] }),
  };
  const withRoot = (value) => { value.projection.thread.workspaceRoot = ws; return value; };
  detail = withRoot(detail);
  const adapter = new LoopbackRuntimeAdapter({ client, allowedWorkspaces: [ws], now: () => clock });
  const read = () => adapter.turnResult({ threadId: THREAD_ID, messageId: "m", turnCommandId: "cmd" });

  const running = await read();
  assert.deepEqual([running.state, running.turnId, running.deliveredAs], ["pending", HOST_RUN, "steer"]);

  // The host run completes before the provider took the steer.
  detail = withRoot(v2Detail({ runs: [{ ...hostRun("completed"), completedAt }], messages: [
    { id: "m", role: "user", text: "x", runId: HOST_RUN },
    { id: "a1", role: "assistant", text: "host reply that never saw the steer", runId: HOST_RUN, streaming: false },
  ] }));
  clock += 2_000;
  const settling = await read();
  assert.equal(settling.state, "pending", "never the host's reply while a follow-up may still come");
  assert.equal(settling.outputText, null);

  // T3's EffectWorker re-sends the message as its own turn; that turn is the answer.
  detail = withRoot(v2Detail({ runs: [{ ...hostRun("completed"), completedAt }, { id: "run:follow-up", ordinal: 2, status: "completed", userMessageId: "m" }], messages: [
    { id: "m", role: "user", text: "x", runId: "run:follow-up" },
    { id: "a1", role: "assistant", text: "host reply that never saw the steer", runId: HOST_RUN, streaming: false },
    { id: "a2", role: "assistant", text: "the steer's own reply", runId: "run:follow-up", streaming: false },
  ] }));
  clock += 60_000;
  const answered = await read();
  assert.deepEqual([answered.state, answered.turnId, answered.outputText, Object.hasOwn(answered, "deliveredAs")], ["succeeded", "run:follow-up", "the steer's own reply", false]);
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

test("a failed ack read never fails a continue T3 already took", async () => {
  for (const request of [async () => { throw new Error("socket hang up"); }, async () => v2Detail({ runs: [{ id: "r1", status: "running", userMessageId: "m" }, { id: "r2", status: "queued", userMessageId: "m" }] })]) {
    const { client, state } = continueClient();
    client.request = request;
    const result = await continueThread(client, input({ deliveryIntent: "steer" }));
    assert.equal(state.dispatched.length, 1);
    assert.deepEqual(result.delivery, { requested: "steer", accepted: true, deliveredAs: "pending", turnId: null, activeRunId: null });
  }
});

test("steer and queue refuse with fixed codes before anything runs twice", async () => {
  const v1 = continueClient({ protocol: 1 });
  await assert.rejects(continueThread(v1.client, input({ deliveryIntent: "steer" })), (error) => error.code === "steer_unsupported" && refusalOf(error).code === "talk.delivery_intent_unsupported");
  await assert.rejects(continueThread(v1.client, input({ deliveryIntent: "queue" })), (error) => error.code === "queue_unsupported");
  assert.equal(v1.state.dispatched.length, 0);

  const steerRefusal = async (cause) => {
    const fake = continueClient({ rejectWith: new T3RpcRejectedError("orchestration.dispatchCommand", cause) });
    return continueThread(fake.client, input({ deliveryIntent: "steer" })).then(() => assert.fail("steer must be refused"), (error) => [error.code, refusalOf(error).code]);
  };
  // T3's own dispatchSteerIntoRun causes: only a terminal run has finished.
  assert.deepEqual(await steerRefusal(`Target run ${HOST_RUN} is interrupted and cannot be steered.`), ["turn_already_finished", "talk.turn_already_finished"]);
  for (const cause of [
    `Target run ${HOST_RUN} is starting and cannot be steered.`,
    `Target run ${HOST_RUN} is waiting and cannot be steered.`,
    `Target run ${HOST_RUN} is stopping and cannot be steered.`,
    `No running provider turn found for active run ${HOST_RUN}.`,
    "Provider session session-1 is not active.",
  ]) assert.deepEqual(await steerRefusal(cause), ["steer_not_ready", "talk.steer_not_ready"], cause);

  assert.deepEqual(await steerRefusal("Commands must run as a separate turn. Queue it or wait for the active turn to finish."), ["steer_unsupported", "talk.steer_unsupported"]);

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

function interruptAdapter({ cancels = true, startState = "pending", steered = false } = {}) {
  const turn = { threadId: "thread-1", messageId: "message-a", turnCommandId: "command-a", turnId: "turn-a", state: startState, ...(steered ? { deliveredAs: "steer" } : {}) };
  const dispatched = [];
  let session = startState === "pending" ? { status: "running", activeTurnId: "turn-a" } : { status: "ready", activeTurnId: null };
  const client = {
    request: async (url, options) => {
      if (!options || options.method !== "POST") return { talkTurnResult: "v1" };
      return { ...turn, assistantMessageId: turn.state === "succeeded" ? "a" : null, instanceId: "codex", model: "m", effort: "high", outputText: turn.state === "succeeded" ? "x" : null };
    },
    thread: async (threadId) => ({ thread: { id: threadId, worktreePath: "/synthetic/bot-workspace", session } }),
    dispatch: async (command) => {
      dispatched.push(command);
      if (cancels) setTimeout(() => { turn.state = "cancelled"; session = { status: "ready", activeTurnId: null }; }, 10);
      return { accepted: true };
    },
  };
  const adapter = new LoopbackRuntimeAdapter({ client, allowedWorkspaces: ["/synthetic/bot-workspace"], interruptOptions: { startWaitMs: 60, terminalWaitMs: 200, totalBudgetMs: 2_000, intervalMs: 5 } });
  adapter.dispatched = dispatched;
  return adapter;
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

test("a Stop for a steered message never stops the run it joined", async () => {
  // The legacy patched turn-result route does not pass deliveredAs; the native one does.
  const adapter = interruptAdapter({ steered: true });
  adapter.turnResult = async (tuple) => ({ ...tuple, turnId: "turn-a", state: "pending", deliveredAs: "steer" });
  const result = await adapter.interrupt({ ...STOP, waitMs: 1_000 });
  assert.equal(result.status, "target_mismatch");
  assert.equal(result.cancellation, null);
  assert.deepEqual(adapter.dispatched, []);
});

test("an interrupt replay answers in the shape the retry asked for", async () => {
  const adapter = interruptAdapter();
  const first = await adapter.interrupt(STOP);
  assert.equal(Object.hasOwn(first, "cancellation"), false);
  const withWait = await adapter.interrupt({ ...STOP, waitMs: 500 });
  assert.equal(withWait.status, "cancelled");
  assert.equal(withWait.cancellation, "confirmed_cancelled");
  assert.equal(Object.hasOwn(await adapter.interrupt(STOP), "cancellation"), false);
  assert.equal(adapter.dispatched.length, 1, "a replay never sends a second Stop");

  // An in-flight request replays in the caller's shape too.
  const slow = interruptAdapter();
  const [plain, waited] = await Promise.all([slow.interrupt({ ...STOP, requestId: "stop-2" }), slow.interrupt({ ...STOP, requestId: "stop-2", waitMs: 500 })]);
  assert.equal(Object.hasOwn(plain, "cancellation"), false);
  assert.equal(waited.cancellation, "confirmed_cancelled");
});

test("N1: classifySteerRejectionExit classifies raw T3 failure exits even when T3RpcRejectedError redacts body", async () => {
  const { classifySteerRejectionExit, T3RpcRejectedError } = await import("../src/t3-v2.mjs");
  const endedExit = { _tag: "Failure", cause: { _tag: "Fail", error: { message: "Target run run-1 is completed and cannot be steered" } } };
  const notReadyExit = { _tag: "Failure", cause: { _tag: "Fail", error: { message: "Target run run-2 is waiting and cannot be steered" } } };
  const otherExit = { _tag: "Failure", cause: { _tag: "Fail", error: { message: "secret token sk-123456" } } };
  assert.equal(classifySteerRejectionExit(endedExit), "turn_already_finished");
  assert.equal(classifySteerRejectionExit(notReadyExit), "steer_not_ready");
  assert.equal(classifySteerRejectionExit(otherExit), null);

  const errEnded = new T3RpcRejectedError("orchestration.dispatchCommand", "[redacted error body]", { steerReason: classifySteerRejectionExit(endedExit) });
  assert.equal(errEnded.steerReason, "turn_already_finished");
  assert.equal(errEnded.message.includes("completed"), false);

  const errNotReady = new T3RpcRejectedError("orchestration.dispatchCommand", "[redacted error body]", { steerReason: classifySteerRejectionExit(notReadyExit) });
  assert.equal(errNotReady.steerReason, "steer_not_ready");
  assert.equal(errNotReady.message.includes("waiting"), false);
});
