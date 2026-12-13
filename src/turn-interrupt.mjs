// Exact paired Local turn interruption (KRA-6245, turn-interrupt-v1).
//
// T3 interrupts by provider session, not by orchestration turn id, so this
// module owns the exact-turn fence: the persisted originate/continue receipt
// tuple must resolve, through T3's exact turn-result query, to the turn that is
// active on the thread right now. The caller serializes interrupt with continue
// per thread, so a newer turn B cannot start between the check and dispatch.
import { threadTurnInterrupt } from "./orchestrate.mjs";
import { REMOTE_WORKSPACE_REFUSAL } from "./local-talk-workspace.mjs";
import { T3HttpError } from "./t3-client.mjs";
import { nativeTurnResult, threadDetailToV1 } from "./t3-v2.mjs";

export const TURN_INTERRUPT_CONTRACT = "turn-interrupt-v1";
export const TURN_INTERRUPT_STATUSES = Object.freeze(["cancelled", "already_terminal", "target_mismatch", "unsupported", "unavailable"]);
// Slice 2 "Interrupt & Send": a caller that sends `waitMs` also gets `cancellation`.
// Only confirmed_cancelled and already_idle make a replacement turn safe.
export const MAX_CONFIRM_WAIT_MS = 5_000;

const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const PARAM_KEYS = ["requestId", "threadId", "messageId", "turnCommandId", "reason"];
const OPTIONAL_PARAM_KEYS = ["waitMs", "holdQueue", "forceStopOnTimeout"];
const TUPLE_KEYS = ["threadId", "messageId", "turnCommandId"];
const DEFAULT_BOUNDED_MAX_USER_TURNS = 10;
const DEFAULT_FORCE_STOP_WAIT_MS = 2_000;
const TERMINAL_STATES = new Set(["succeeded", "failed", "cancelled"]);
const ACTIVE_SESSION_STATES = new Set(["starting", "running"]);
// KRA-6578: Stop results replay exactly and a reused id never retargets, for
// the life of the pairer. Only settled entries are ever evicted, and only past
// this bound (a few MB of tiny envelopes); an in-flight Stop is never dropped.
const MAX_REMEMBERED_REQUESTS = 50_000;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function requireInterruptParams(params) {
  if (params === null || typeof params !== "object" || Array.isArray(params)) throw new Error("interrupt params must be an object");
  const keys = Object.keys(params);
  if (PARAM_KEYS.some((key) => !Object.hasOwn(params, key)) || keys.some((key) => !PARAM_KEYS.includes(key) && !OPTIONAL_PARAM_KEYS.includes(key))) {
    throw new Error("interrupt requires exactly requestId, threadId, messageId, turnCommandId and reason (optional waitMs, holdQueue, forceStopOnTimeout)");
  }
  for (const key of PARAM_KEYS.slice(0, 4)) {
    if (typeof params[key] !== "string" || !SAFE_ID.test(params[key])) throw new Error(`${key} must be a safe identifier`);
  }
  if (params.reason !== "user_stop") throw new Error("interrupt reason must be user_stop");
  if (Object.hasOwn(params, "waitMs") && (!Number.isInteger(params.waitMs) || params.waitMs < 0)) throw new Error("interrupt waitMs must be a non-negative integer");
  if (Object.hasOwn(params, "holdQueue") && typeof params.holdQueue !== "boolean") throw new Error("interrupt holdQueue must be a boolean");
  if (Object.hasOwn(params, "forceStopOnTimeout") && typeof params.forceStopOnTimeout !== "boolean") throw new Error("interrupt forceStopOnTimeout must be a boolean");
  const input = Object.fromEntries(PARAM_KEYS.map((key) => [key, params[key]]));
  return {
    ...input,
    ...(Object.hasOwn(params, "waitMs") ? { waitMs: Math.min(params.waitMs, MAX_CONFIRM_WAIT_MS) } : {}),
    ...(Object.hasOwn(params, "holdQueue") ? { holdQueue: params.holdQueue } : {}),
    ...(Object.hasOwn(params, "forceStopOnTimeout") ? { forceStopOnTimeout: params.forceStopOnTimeout } : {}),
  };
}

// Envelopes whose Stop was dispatched, so a replay keeps that fact even when
// the first caller did not ask for `cancellation`.
const REQUESTED = new WeakSet();

export function wasStopRequested(envelope) {
  return envelope !== null && typeof envelope === "object" && REQUESTED.has(envelope);
}

export function interruptEnvelope(input, status, outcome = null, { requested = false } = {}) {
  if (!TURN_INTERRUPT_STATUSES.includes(status)) throw new Error("Unknown interrupt status");
  const cancellation = status === "cancelled" ? "confirmed_cancelled"
    : status === "already_terminal" ? "already_idle"
      : requested ? "interrupt_requested_unconfirmed" : null;
  const envelope = {
    contract: TURN_INTERRUPT_CONTRACT,
    requestId: input.requestId,
    threadId: input.threadId,
    messageId: input.messageId,
    turnCommandId: input.turnCommandId,
    status,
    // Only already_terminal carries the original outcome; completed work is
    // never relabelled as cancelled.
    outcome: status === "already_terminal" ? outcome : null,
    // Opt-in so turn-interrupt-v1 callers keep the exact envelope. already_idle
    // means the target turn is not running; a dispatched Stop T3 has not yet
    // confirmed is interrupt_requested_unconfirmed (never safe to send after).
    ...(input.waitMs !== undefined ? { cancellation } : {}),
  };
  if (requested) REQUESTED.add(envelope);
  return envelope;
}

/** The same answer in the shape this caller asked for (with or without `cancellation`). */
function replayFor(input, envelope) {
  return interruptEnvelope(input, envelope.status, envelope.outcome, { requested: REQUESTED.has(envelope) });
}

function tupleKey(input) {
  return TUPLE_KEYS.map((key) => input[key]).join("\u0000");
}

// KRA-6575: the whole Stop answer must reach Sphere inside its relay wait.
class InterruptBudgetExceeded extends Error {}

/** Run one T3 call only while budget remains, and stop waiting when it ends. */
async function withinBudget(deadlineMs, call) {
  const left = deadlineMs - Date.now();
  if (left <= 0) throw new InterruptBudgetExceeded();
  const pending = Promise.resolve().then(call);
  pending.catch(() => {}); // a call that loses the race must not reject unhandled
  let timer;
  try {
    return await Promise.race([
      pending,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new InterruptBudgetExceeded()), left); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class TurnInterrupter {
  constructor({
    readTurnResult = null,
    readThread = null,
    readThreadBounded = null,
    dispatch,
    forceStopThread = null,
    withThreadLock,
    assertThreadInScope = null,
    isQueuedRun = null,
    boundedMaxUserTurns = DEFAULT_BOUNDED_MAX_USER_TURNS,
    forceStopWaitMs = DEFAULT_FORCE_STOP_WAIT_MS,
    startWaitMs = 4_000,
    terminalWaitMs = 14_000,
    // Whole-request bound, including the per-thread lock wait. It must stay
    // below Sphere's 30 s relay timeout so a real answer is never dropped.
    totalBudgetMs = 22_000,
    intervalMs = 200,
    maxRememberedRequests = MAX_REMEMBERED_REQUESTS,
  }) {
    this.readTurnResult = readTurnResult;
    this.readThread = readThread;
    this.readThreadBounded = readThreadBounded;
    this.dispatch = dispatch;
    this.forceStopThread = forceStopThread;
    this.withThreadLock = withThreadLock;
    this.assertThreadInScope = assertThreadInScope;
    this.isQueuedRun = isQueuedRun;
    this.boundedMaxUserTurns = boundedMaxUserTurns;
    this.forceStopWaitMs = forceStopWaitMs;
    this.startWaitMs = startWaitMs;
    this.terminalWaitMs = terminalWaitMs;
    this.totalBudgetMs = totalBudgetMs;
    this.intervalMs = intervalMs;
    this.maxRememberedRequests = maxRememberedRequests;
    // requestId -> { tuple, promise, result }. Final results replay exactly;
    // unavailable is not final and re-runs (dispatch is commandId-idempotent).
    this.requests = new Map();
  }

  interrupt(params) {
    const input = requireInterruptParams(params);
    const keyTuple = tupleKey(input);
    const remembered = this.requests.get(input.requestId);
    if (remembered) {
      // A reused idempotency key can never retarget another turn, even after unavailable.
      if (remembered.tuple !== keyTuple) return Promise.resolve(interruptEnvelope(input, "target_mismatch"));
      if (remembered.result) return Promise.resolve(replayFor(input, remembered.result));
      if (remembered.promise) return remembered.promise.then((result) => replayFor(input, result));
    }
    const entry = remembered ?? { tuple: keyTuple, promise: null, result: null };
    const deadlineMs = Date.now() + this.totalBudgetMs;
    entry.promise = this.withThreadLock(input.threadId, () => this.interruptExact(input, deadlineMs))
      .catch((error) => {
        if (error?.message === REMOTE_WORKSPACE_REFUSAL) {
          this.requests.delete(input.requestId);
          throw error;
        }
        return interruptEnvelope(input, "unavailable");
      })
      .then((result) => {
        entry.promise = null;
        if (result.status !== "unavailable") entry.result = result;
        return result;
      });
    if (!remembered) {
      this.requests.set(input.requestId, entry);
      this.evictSettled();
    }
    return entry.promise;
  }

  wasStopRequested(envelope) {
    return wasStopRequested(envelope);
  }

  /**
   * Internal lock-free interrupt for callers that already hold `withThreadLock`
   * for `params.threadId` (e.g. cancelling a timed-out warm-up inside `continue`).
   */
  interruptLockFree(params, { totalBudgetMs = 4_000 } = {}) {
    const input = requireInterruptParams(params);
    const deadlineMs = Date.now() + totalBudgetMs;
    return this.interruptExact(input, deadlineMs).catch(() => interruptEnvelope(input, "unavailable"));
  }

  evictSettled() {
    if (this.requests.size <= this.maxRememberedRequests) return;
    for (const [requestId, entry] of this.requests) {
      if (this.requests.size <= this.maxRememberedRequests) return;
      if (!entry.promise) this.requests.delete(requestId);
    }
  }

  async readThreadForInterrupt(threadId, budgetMs = Infinity) {
    if (typeof this.readThreadBounded === "function") {
      const raw = await withinBudget(budgetMs, () => this.readThreadBounded(threadId, { maxUserTurns: this.boundedMaxUserTurns }));
      return raw && typeof raw === "object" && raw.projection ? threadDetailToV1(raw, threadId) : raw;
    }
    return await withinBudget(budgetMs, () => this.readThread(threadId));
  }

  async exactResult(input, budgetMs = Infinity) {
    const tuple = Object.fromEntries(TUPLE_KEYS.map((key) => [key, input[key]]));
    try {
      if (typeof this.readTurnResult === "function") {
        const read = typeof this.readThreadBounded === "function"
          ? () => this.readTurnResult(tuple, { bounded: true, maxUserTurns: this.boundedMaxUserTurns })
          : () => this.readTurnResult(tuple);
        return await withinBudget(budgetMs, read);
      }
      if (typeof this.readThreadBounded === "function") {
        const raw = await withinBudget(budgetMs, () => this.readThreadBounded(input.threadId, { maxUserTurns: this.boundedMaxUserTurns }));
        return nativeTurnResult(raw, tuple);
      }
      throw new Error("TurnInterrupter requires readTurnResult or readThreadBounded");
    } catch (error) {
      // T3 answers 404 when the tuple does not identify one accepted turn.
      if (error instanceof T3HttpError && error.status === 404) return null;
      throw error;
    }
  }

  async pollUntil(input, deadlineMs, done, budgetMs = Infinity) {
    while (true) {
      const result = await this.exactResult(input, budgetMs);
      if (!result || done(result) || Date.now() >= deadlineMs) return result;
      await delay(this.intervalMs);
    }
  }

  async interruptExact(input, deadlineMs = Date.now() + this.totalBudgetMs) {
    const until = (ms) => Math.min(deadlineMs, Date.now() + ms);
    if (Date.now() >= deadlineMs) return interruptEnvelope(input, "unavailable");
    if (this.assertThreadInScope) await withinBudget(deadlineMs, () => this.assertThreadInScope(input.threadId));
    let result = await this.pollUntil(input, until(this.startWaitMs),
      (current) => TERMINAL_STATES.has(current.state) || current.turnId !== null, deadlineMs);
    if (!result) return interruptEnvelope(input, "target_mismatch");
    if (TERMINAL_STATES.has(result.state)) return interruptEnvelope(input, "already_terminal", result.state);
    // Slice 2: a steered message has no turn of its own; its turnId is the run it
    // joined, which belongs to another receipt. Stopping it is that receipt's call.
    if (result.deliveredAs === "steer") return interruptEnvelope(input, "target_mismatch");
    // Accepted but not started within the bound: never guess a provider turn.
    if (result.turnId === null) return interruptEnvelope(input, "unavailable");

    const targetTurnId = result.turnId;
    const detail = await this.readThreadForInterrupt(input.threadId, deadlineMs);
    const thread = detail?.thread ?? null;
    const session = thread?.session ?? null;
    if (!thread || thread.id !== input.threadId) return interruptEnvelope(input, "target_mismatch");
    const ownsActiveTurn = Boolean(session && ACTIVE_SESSION_STATES.has(session.status) && session.activeTurnId === targetTurnId);
    let isQueuedTarget = false;
    if (!ownsActiveTurn) {
      if (result.deliveredAs === "queue") {
        isQueuedTarget = true;
      } else if (Array.isArray(thread.queuedRunIds) && thread.queuedRunIds.includes(targetTurnId)) {
        isQueuedTarget = true;
      } else if (Array.isArray(thread.runs)
        && thread.runs.some((run) => run !== null && typeof run === "object" && run.id === targetTurnId && run.status === "queued")) {
        isQueuedTarget = true;
      } else if (typeof this.isQueuedRun === "function") {
        isQueuedTarget = Boolean(await withinBudget(deadlineMs, () => this.isQueuedRun(input.threadId, targetTurnId, detail)));
      }
    }
    if (!ownsActiveTurn && !isQueuedTarget) {
      // Natural completion may be settling; prefer its exact outcome.
      const settled = await this.pollUntil(input, until(this.terminalWaitMs), (current) => TERMINAL_STATES.has(current.state), deadlineMs);
      if (settled && TERMINAL_STATES.has(settled.state)) return interruptEnvelope(input, "already_terminal", settled.state);
      // Another turn owns the session: a delayed Stop for A never interrupts B.
      if (session?.activeTurnId && session.activeTurnId !== targetTurnId) return interruptEnvelope(input, "target_mismatch");
      return interruptEnvelope(input, "unavailable");
    }

    // Never start the interrupt once the relay budget is spent: Sphere has
    // already answered unavailable and must not see a late cancellation.
    await withinBudget(deadlineMs, () => this.dispatch(threadTurnInterrupt({
      commandId: `jack-stop:${input.requestId}`,
      threadId: input.threadId,
      turnId: targetTurnId,
      ...(input.holdQueue !== undefined ? { holdQueue: input.holdQueue } : {}),
    })));
    // Transport acceptance is not a Stop acknowledgement; wait for the exact
    // turn to reach terminal provider state.
    const unconfirmed = () => interruptEnvelope(input, "unavailable", null, { requested: true });
    try {
      result = await this.pollUntil(input, until(input.waitMs ?? this.terminalWaitMs), (current) => TERMINAL_STATES.has(current.state), deadlineMs);
    } catch {
      // The Stop was sent; whatever failed was only its confirmation.
      return unconfirmed();
    }
    if (result?.state === "cancelled") return interruptEnvelope(input, "cancelled");
    if (result && TERMINAL_STATES.has(result.state)) return interruptEnvelope(input, "already_terminal", result.state);
    // Escape hatch: if normal run.interrupt timed out on a hung active provider
    // turn and T3 v0.1.15's orchestration.forceStopThread is wired, escalate
    // with the exact runId (T3 refuses if superseded) and confirm settlement.
    const shouldForceStop = ownsActiveTurn
      && typeof this.forceStopThread === "function"
      && input.forceStopOnTimeout !== false
      && (input.waitMs !== 0 || input.forceStopOnTimeout === true)
      && Date.now() < deadlineMs;
    if (shouldForceStop) {
      try {
        await withinBudget(deadlineMs, () => this.forceStopThread(input.threadId, { runId: targetTurnId }));
        result = await this.pollUntil(input, until(this.forceStopWaitMs), (current) => TERMINAL_STATES.has(current.state), deadlineMs);
      } catch {
        return unconfirmed();
      }
      if (result?.state === "cancelled") return interruptEnvelope(input, "cancelled");
      if (result && TERMINAL_STATES.has(result.state)) return interruptEnvelope(input, "already_terminal", result.state);
    }
    return unconfirmed();
  }
}

// Per-thread FIFO serialization shared by interrupt and continue.
export function createThreadLock() {
  const tails = new Map();
  return (threadId, task) => {
    const previous = tails.get(threadId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(task);
    const tail = run.catch(() => {});
    tails.set(threadId, tail);
    void tail.then(() => { if (tails.get(threadId) === tail) tails.delete(threadId); });
    return run;
  };
}
