import assert from "node:assert/strict";
import test from "node:test";
import { LoopbackRuntimeAdapter, RemoteRpcShim, REMOTE_RPC_METHODS } from "../src/outbound-pairer.mjs";
import { T3HttpError } from "../src/t3-client.mjs";

const FAST = { startWaitMs: 60, terminalWaitMs: 200, totalBudgetMs: 1_000, intervalMs: 5 };

// Synthetic T3: exact turn-result rows keyed by the receipt tuple, one
// session per thread, and thread.turn.interrupt that interrupts by session
// exactly like T3 does (it ignores turnId).
class FakeT3 {
  constructor() {
    this.turns = new Map();
    this.sessions = new Map();
    this.dispatched = [];
    this.onInterrupt = (turn) => { turn.state = "cancelled"; };
  }

  key({ threadId, messageId, turnCommandId }) { return `${threadId}|${messageId}|${turnCommandId}`; }

  start(tuple, { turnId = `turn-${tuple.messageId}`, state = "pending" } = {}) {
    const turn = { ...tuple, turnId, state };
    this.turns.set(this.key(tuple), turn);
    if (state === "pending" && turnId) this.sessions.set(tuple.threadId, { status: "running", activeTurnId: turnId });
    return turn;
  }

  finish(tuple, state) {
    const turn = this.turns.get(this.key(tuple));
    turn.state = state;
    const session = this.sessions.get(tuple.threadId);
    if (session?.activeTurnId === turn.turnId) this.sessions.set(tuple.threadId, { status: "ready", activeTurnId: null });
  }

  client() {
    return {
      request: async (url, options) => {
        assert.equal(url, "/api/orchestration/turn-result");
        if (!options || options.method !== "POST") return { talkTurnResult: "v1" };
        const turn = this.turns.get(this.key(options.body));
        if (!turn) throw new T3HttpError({ method: "POST", pathname: url, status: 404, body: null });
        const succeeded = turn.state === "succeeded";
        return {
          threadId: turn.threadId, messageId: turn.messageId, turnCommandId: turn.turnCommandId,
          turnId: turn.turnId, assistantMessageId: succeeded ? "assistant" : null,
          instanceId: "codex", model: "synthetic", effort: "high",
          state: turn.state, outputText: succeeded ? "partial reply" : null,
        };
      },
      thread: async (threadId) => ({ thread: { id: threadId, worktreePath: "/synthetic/bot-workspace", session: this.sessions.get(threadId) ?? null } }),
      dispatch: async (command) => {
        this.dispatched.push(command);
        if (command.type === "thread.turn.interrupt") {
          const session = this.sessions.get(command.threadId);
          const active = [...this.turns.values()].find((turn) => turn.threadId === command.threadId && turn.turnId === session?.activeTurnId);
          if (active) {
            setTimeout(() => {
              this.onInterrupt(active);
              this.sessions.set(command.threadId, { status: "ready", activeTurnId: null });
            }, 10);
          }
        }
        return { accepted: true };
      },
    };
  }
}

function stopFor(tuple, requestId = `stop-${tuple.messageId}`) {
  return { requestId, ...tuple, reason: "user_stop" };
}

const A = { threadId: "thread-1", messageId: "message-a", turnCommandId: "command-a" };
const B = { threadId: "thread-1", messageId: "message-b", turnCommandId: "command-b" };

function adapterFor(t3, extra = {}) {
  return new LoopbackRuntimeAdapter({ client: t3.client(), allowedWorkspaces: ["/synthetic/bot-workspace"], interruptOptions: FAST, ...extra });
}

test("interrupt is allowlisted and advertised only with exact turn results", async () => {
  assert.equal(REMOTE_RPC_METHODS.includes("interrupt"), false);
  const t3 = new FakeT3();
  const adapter = adapterFor(t3, { doctorImpl: async () => ({ ready: true }) });
  assert.equal((await adapter.doctorStatus()).capabilities.turnInterrupt, "turn-interrupt-v1");
  const old = new LoopbackRuntimeAdapter({
    client: { request: async () => { throw new T3HttpError({ method: "GET", pathname: "/", status: 404, body: null }); } },
    doctorImpl: async () => ({ ready: true }),
  });
  assert.deepEqual((await old.doctorStatus()).capabilities, { talkTurnResult: null, turnInterrupt: null });
});

test("active exact turn is cancelled and acknowledged only at terminal state", async () => {
  const t3 = new FakeT3();
  t3.start(A);
  const result = await adapterFor(t3).interrupt(stopFor(A));
  assert.deepEqual(result, {
    contract: "turn-interrupt-v1", requestId: "stop-message-a", ...A, status: "cancelled", outcome: null,
  });
  const [command] = t3.dispatched;
  assert.equal(command.type, "thread.turn.interrupt");
  assert.equal(command.commandId, "jack-stop:stop-message-a");
  assert.equal(command.turnId, "turn-message-a");
});

test("duplicate and concurrent Stop replay one exact result with one dispatch", async () => {
  const t3 = new FakeT3();
  t3.start(A);
  const adapter = adapterFor(t3);
  const [first, concurrent] = await Promise.all([adapter.interrupt(stopFor(A)), adapter.interrupt(stopFor(A))]);
  const replay = await adapter.interrupt(stopFor(A));
  assert.deepEqual(concurrent, first);
  assert.deepEqual(replay, first);
  assert.equal(t3.dispatched.length, 1);
  // A fresh request for the same finished turn reports its original outcome.
  const later = await adapter.interrupt(stopFor(A, "stop-again"));
  assert.equal(later.status, "already_terminal");
  assert.equal(later.outcome, "cancelled");
  assert.equal(t3.dispatched.length, 1);
});

test("a reused idempotency key cannot retarget another turn", async () => {
  const t3 = new FakeT3();
  t3.start(A);
  const adapter = adapterFor(t3);
  await adapter.interrupt(stopFor(A, "same-key"));
  t3.start(B);
  const result = await adapter.interrupt(stopFor(B, "same-key"));
  assert.equal(result.status, "target_mismatch");
  assert.equal(result.messageId, "message-b");
  assert.equal(t3.dispatched.length, 1);
});

test("delayed Stop for completed A never interrupts newer B on the reused thread", async () => {
  const t3 = new FakeT3();
  t3.start(A);
  t3.finish(A, "succeeded");
  t3.start(B);
  const result = await adapterFor(t3).interrupt(stopFor(A));
  assert.equal(result.status, "already_terminal");
  assert.equal(result.outcome, "succeeded");
  assert.equal(t3.dispatched.length, 0);
  assert.deepEqual(t3.sessions.get("thread-1"), { status: "running", activeTurnId: "turn-message-b" });
});

test("pending A while another turn owns the session is a target mismatch", async () => {
  const t3 = new FakeT3();
  t3.start(A, { turnId: "turn-a" });
  t3.sessions.set("thread-1", { status: "running", activeTurnId: "turn-other" });
  const result = await adapterFor(t3).interrupt(stopFor(A));
  assert.equal(result.status, "target_mismatch");
  assert.equal(t3.dispatched.length, 0);
});

test("natural completion racing Stop preserves the completed outcome", async () => {
  const t3 = new FakeT3();
  t3.onInterrupt = (turn) => { turn.state = "succeeded"; };
  t3.start(A);
  const result = await adapterFor(t3).interrupt(stopFor(A));
  assert.equal(result.status, "already_terminal");
  assert.equal(result.outcome, "succeeded");
});

test("forged or foreign receipt tuples are refused without dispatch", async () => {
  const t3 = new FakeT3();
  t3.start(A);
  const adapter = adapterFor(t3);
  for (const forged of [{ ...A, messageId: "message-x" }, { ...A, turnCommandId: "command-x" }, { ...A, threadId: "thread-x" }]) {
    assert.equal((await adapter.interrupt(stopFor(forged))).status, "target_mismatch");
  }
  assert.equal(t3.dispatched.length, 0);
});

test("accepted but unstarted turn is unavailable and retryable, never guessed", async () => {
  const t3 = new FakeT3();
  t3.start(A, { turnId: null });
  const adapter = adapterFor(t3);
  assert.equal((await adapter.interrupt(stopFor(A))).status, "unavailable");
  assert.equal(t3.dispatched.length, 0);
  t3.start(A);
  assert.equal((await adapter.interrupt(stopFor(A))).status, "cancelled");
});

test("an unreachable T3 is unavailable, not a successful Stop", async () => {
  const adapter = new LoopbackRuntimeAdapter({
    client: {
      request: async () => { throw new Error("connect ECONNREFUSED"); },
      thread: async () => { throw new Error("connect ECONNREFUSED"); },
    },
    interruptOptions: FAST,
  });
  assert.equal((await adapter.interrupt(stopFor(A))).status, "unavailable");
});

test("continue on the same thread waits for an in-flight interrupt", async () => {
  const t3 = new FakeT3();
  t3.start(A);
  let stateAtContinue = null;
  const adapter = adapterFor(t3, {
    continueImpl: async (_client, input) => { stateAtContinue = t3.turns.get(t3.key(A)).state; return input; },
  });
  const stopping = adapter.interrupt(stopFor(A));
  const continuing = adapter.continue({ threadId: "thread-1", message: "next", messageId: "message-b", turnCommandId: "command-b" });
  assert.equal((await stopping).status, "cancelled");
  await continuing;
  assert.equal(stateAtContinue, "cancelled");
});

test("the shim refuses malformed interrupt requests generically", async () => {
  const t3 = new FakeT3();
  t3.start(A);
  const shim = new RemoteRpcShim(adapterFor(t3), { enableInterrupt: true });
  for (const params of [
    { ...stopFor(A), reason: "other" },
    { ...stopFor(A), extra: true },
    { requestId: "r", ...A },
    { ...stopFor(A), threadId: "../x" },
  ]) {
    const response = await shim.handle({ version: 1, type: "rpc.request", id: "rpc-1", method: "interrupt", params });
    assert.equal(response.type, "rpc.error");
  }
  const ok = await shim.handle({ version: 1, type: "rpc.request", id: "rpc-2", method: "interrupt", params: stopFor(A) });
  assert.equal(ok.type, "rpc.result");
  assert.equal(ok.result.status, "cancelled");
  assert.equal(t3.dispatched.length, 1);
});

test("the whole request, including lock wait, stays inside the relay budget", async () => {
  const t3 = new FakeT3();
  t3.start(A);
  t3.onInterrupt = () => {}; // provider never reports a terminal state
  const adapter = adapterFor(t3, { interruptOptions: { ...FAST, totalBudgetMs: 150 } });
  const started = Date.now();
  const result = await adapter.interrupt(stopFor(A));
  assert.equal(result.status, "unavailable");
  assert.ok(Date.now() - started < 400, "bounded by totalBudgetMs, not terminalWaitMs");
});

test("KRA-6575: a slow T3 read past the budget is unavailable and never dispatches", async () => {
  for (const slow of ["turn-result", "thread"]) {
    const t3 = new FakeT3();
    t3.start(A);
    const client = t3.client();
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const slowClient = {
      ...client,
      request: async (url, options) => {
        if (slow === "turn-result" && options) await sleep(300);
        return client.request(url, options);
      },
      thread: async (threadId) => {
        if (slow === "thread") await sleep(300);
        return client.thread(threadId);
      },
    };
    const adapter = new LoopbackRuntimeAdapter({
      client: slowClient,
      allowedWorkspaces: ["/synthetic/bot-workspace"],
      interruptOptions: { ...FAST, totalBudgetMs: 120 },
    });
    const started = Date.now();
    const result = await adapter.interrupt(stopFor(A, `stop-slow-${slow}`));
    assert.equal(result.status, "unavailable", slow);
    assert.ok(Date.now() - started < 250, `${slow}: answered inside the budget`);
    await sleep(400); // the slow read has now returned
    assert.deepEqual(t3.dispatched, [], `${slow}: no late thread.turn.interrupt`);
  }
});

test("KRA-6578: a Stop result outlives 256 later Stops and still refuses a retarget", async () => {
  const t3 = new FakeT3();
  t3.start(A);
  const adapter = adapterFor(t3);
  const first = await adapter.interrupt(stopFor(A, "stop-old"));
  assert.equal(first.status, "cancelled");
  for (let index = 0; index < 300; index += 1) {
    const forged = { threadId: "thread-x", messageId: `m-${index}`, turnCommandId: `c-${index}` };
    assert.equal((await adapter.interrupt(stopFor(forged, `stop-${index}`))).status, "target_mismatch");
  }
  t3.start(B);
  assert.equal((await adapter.interrupt(stopFor(B, "stop-old"))).status, "target_mismatch");
  assert.deepEqual(await adapter.interrupt(stopFor(A, "stop-old")), first);
  assert.equal(t3.dispatched.filter((command) => command.type === "thread.turn.interrupt").length, 1);
});

test("KRA-6578: an in-flight Stop is never evicted by the memory bound", async () => {
  const t3 = new FakeT3();
  t3.start(A);
  t3.onInterrupt = () => {}; // stays in flight until the terminal wait ends
  const adapter = adapterFor(t3, { interruptOptions: { ...FAST, maxRememberedRequests: 1 } });
  const running = adapter.interrupt(stopFor(A, "stop-running"));
  for (let index = 0; index < 5; index += 1) {
    const forged = { threadId: "thread-y", messageId: `m-${index}`, turnCommandId: `c-${index}` };
    await adapter.interrupt(stopFor(forged, `stop-y-${index}`));
  }
  const retarget = await adapter.interrupt(stopFor(B, "stop-running"));
  assert.equal(retarget.status, "target_mismatch");
  await running;
});

test("Wave 2: queued V2 run behind an active turn is cancelled cleanly without touching the active turn", async () => {
  const { threadDetailToV1, nativeTurnResult } = await import("../src/t3-v2.mjs");
  const { TURN_INTERRUPT_STATUSES } = await import("../src/turn-interrupt.mjs");
  assert.deepEqual([...TURN_INTERRUPT_STATUSES], ["cancelled", "already_terminal", "target_mismatch", "unsupported", "unavailable"]);

  const threadId = "99999999-9999-4999-8999-999999999999";
  const runs = [
    { id: "run-active", ordinal: 1, status: "running", userMessageId: "msg-a", providerInstanceId: "antigravity" },
    { id: "run-queued", ordinal: 2, status: "queued", userMessageId: "msg-b", providerInstanceId: "antigravity" },
    { id: "run-held", ordinal: 3, status: "queued", queueHeld: true, userMessageId: "msg-c", providerInstanceId: "antigravity" },
  ];
  const rawDetail = () => ({
    snapshotSequence: 10,
    projection: {
      thread: { id: threadId, projectId: "proj-1", title: "Queued Stop", worktreePath: "/synthetic/bot-workspace" },
      runs,
      messages: [
        { id: "msg-a", role: "user", runId: "run-active", text: "first" },
        { id: "msg-b", role: "user", runId: "run-queued", text: "second" },
        { id: "msg-c", role: "user", runId: "run-held", text: "third" },
      ],
      turnItems: [],
      runtimeRequests: [],
    },
  });

  // Verify threadDetailToV1 keeps the actually running turn as activeTurnId and exposes queuedRunIds.
  const v1 = threadDetailToV1(rawDetail(), threadId).thread;
  assert.equal(v1.session.status, "running");
  assert.equal(v1.session.activeTurnId, "run-active");
  assert.deepEqual(v1.queuedRunIds, ["run-queued", "run-held"]);

  const dispatched = [];
  const client = {
    turnResultSource: "native-v2",
    protocol: async () => 2,
    talkCapabilities: async () => ({ talkTurnResult: "v1" }),
    request: async (pathname) => {
      assert.equal(pathname, `/api/orchestration/threads/${threadId}`);
      return rawDetail();
    },
    thread: async (id) => threadDetailToV1(rawDetail(), id),
    dispatch: async (command) => {
      dispatched.push(command);
      if (command.type === "thread.turn.interrupt") {
        const target = runs.find((r) => r.id === command.turnId);
        if (target) setTimeout(() => { target.status = "cancelled"; }, 10);
      }
      return { accepted: true };
    },
  };
  const adapter = new LoopbackRuntimeAdapter({
    client,
    allowedWorkspaces: ["/synthetic/bot-workspace"],
    interruptOptions: FAST,
  });

  // 1. Stop the queued run (run-queued) while run-active is running -> cancels run-queued ONLY!
  const resQueued = await adapter.interrupt({
    requestId: "stop-queued-b",
    threadId,
    messageId: "msg-b",
    turnCommandId: "cmd-b",
    reason: "user_stop",
    waitMs: 500,
  });
  assert.deepEqual(resQueued, {
    contract: "turn-interrupt-v1",
    requestId: "stop-queued-b",
    threadId,
    messageId: "msg-b",
    turnCommandId: "cmd-b",
    status: "cancelled",
    outcome: null,
    cancellation: "confirmed_cancelled",
  });
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, "thread.turn.interrupt");
  assert.equal(dispatched[0].turnId, "run-queued");
  assert.equal(runs[0].status, "running", "active turn A was NOT interrupted");
  assert.equal(runs[1].status, "cancelled", "queued turn B WAS cancelled");

  // 2. Stop a held queued run (run-held) even after the active turn finishes (session idle, activeTurnId === null)!
  runs[0].status = "completed";
  const resHeld = await adapter.interrupt({
    requestId: "stop-held-c",
    threadId,
    messageId: "msg-c",
    turnCommandId: "cmd-c",
    reason: "user_stop",
  });
  assert.deepEqual(resHeld, {
    contract: "turn-interrupt-v1",
    requestId: "stop-held-c",
    threadId,
    messageId: "msg-c",
    turnCommandId: "cmd-c",
    status: "cancelled",
    outcome: null,
  });
  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[1].turnId, "run-held");
  assert.equal(runs[2].status, "cancelled");

  // 3. Wire turn-result projection stays strictly closed (never leaks deliveredAs: "queue").
  const tr = nativeTurnResult(rawDetail(), { threadId, messageId: "msg-b", turnCommandId: "cmd-b" });
  assert.equal(Object.hasOwn(tr, "deliveredAs"), false);
});

test("Wave 2: isQueuedRun fallback cancels queued run when client.thread omits queuedRunIds, while non-queued still returns target_mismatch", async () => {
  const threadId = "88888888-8888-4888-8888-888888888888";
  const runs = [
    { id: "run-other-pending", ordinal: 0, status: "preparing", userMessageId: "msg-other-pending" },
    { id: "run-active", ordinal: 1, status: "running", userMessageId: "msg-a" },
    { id: "run-queued", ordinal: 2, status: "queued", userMessageId: "msg-b" },
  ];
  const rawDetail = () => ({
    snapshotSequence: 2,
    projection: {
      thread: { id: threadId, projectId: "proj-1", worktreePath: "/synthetic/bot-workspace" },
      runs,
      messages: [
        { id: "msg-other-pending", role: "user", runId: "run-other-pending", text: "other" },
        { id: "msg-a", role: "user", runId: "run-active", text: "a" },
        { id: "msg-b", role: "user", runId: "run-queued", text: "b" },
      ],
      turnItems: [],
      runtimeRequests: [],
    },
  });
  const dispatched = [];
  const adapter = new LoopbackRuntimeAdapter({
    client: {
      turnResultSource: "native-v2",
      protocol: async () => 2,
      talkCapabilities: async () => ({ talkTurnResult: "v1" }),
      request: async () => rawDetail(),
      // Simulates a thread mock without queuedRunIds: isQueuedRunOnThread falls back to raw V2 detail.
      thread: async (id) => ({ thread: { id, worktreePath: "/synthetic/bot-workspace", session: { status: "running", activeTurnId: "run-active" } } }),
      dispatch: async (cmd) => {
        dispatched.push(cmd);
        const target = runs.find((r) => r.id === cmd.turnId);
        if (target) setTimeout(() => { target.status = "cancelled"; }, 10);
        return { accepted: true };
      },
    },
    allowedWorkspaces: ["/synthetic/bot-workspace"],
    interruptOptions: FAST,
  });

  const cancelled = await adapter.interrupt({
    requestId: "stop-fallback-q",
    threadId,
    messageId: "msg-b",
    turnCommandId: "cmd-b",
    reason: "user_stop",
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].turnId, "run-queued");

  // Non-queued pending turn while run-active owns session STILL returns target_mismatch with zero dispatches.
  const mismatch = await adapter.interrupt({
    requestId: "stop-other-pending",
    threadId,
    messageId: "msg-other-pending",
    turnCommandId: "cmd-other-pending",
    reason: "user_stop",
  });
  assert.equal(mismatch.status, "target_mismatch");
  assert.equal(dispatched.length, 1);
});
