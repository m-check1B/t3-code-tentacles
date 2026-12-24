import { createHash } from "node:crypto";
import { validateNestedRecords } from "./t3-v2-validation.mjs";

// T3 Orchestrator V2 (T3 >= v0.1.0, orchestrationProtocolVersion 2) adapter (KRA-6436).
// Tentacles keeps building its V1 command shapes; this module translates them
// into V2 commands and maps V2 projections back into the V1 thread shape the
// rest of Tentacles reads. Every translation is closed: a field or command this
// adapter does not know is refused before anything is dispatched.

export const V2_PROTOCOL = 2;
export const V2_PROTOCOL_HEADER = "x-t3-orchestration-protocol";

// A definitive T3 RPC failure reply: the command was refused, never applied.
export class T3RpcRejectedError extends Error {
  constructor(tag, detail, { unknownTag = false, steerReason = null } = {}) {
    super(`T3 RPC ${tag} failed: ${detail}`);
    this.name = "T3RpcRejectedError";
    this.tag = tag;
    // KRA-10175/10176: the server does not know this RPC at all, so it never
    // decoded or applied the request. Only this exact defect sets the flag.
    this.unknownTag = unknownTag === true;
    // Slice 2: closed classification of T3 steer refusals derived before redacting
    // the raw RPC body, so callers get deterministic codes without reflecting text.
    this.steerReason = steerReason === "turn_already_finished" || steerReason === "steer_not_ready" ? steerReason : null;
  }
}

const STEER_EXIT_RUN_ENDED = /Target run \S+ is (?:completed|failed|interrupted|cancelled|rolled_back) and cannot be steered/;
const STEER_EXIT_RUN_NOT_READY = /Target run \S+ is \S+ and cannot be steered|is stopping and cannot be steered|No running provider turn found|no active provider session for steering|Provider session \S+ is not active/;

/** Closed steer-refusal classifier for raw T3 RPC failure exits (never returns raw body). */
export function classifySteerRejectionExit(exit) {
  if (exit?._tag !== "Failure") return null;
  let text = "";
  try { text = JSON.stringify(exit.cause ?? exit).slice(0, 4096); } catch { return null; }
  if (STEER_EXIT_RUN_ENDED.test(text)) return "turn_already_finished";
  if (STEER_EXIT_RUN_NOT_READY.test(text)) return "steer_not_ready";
  return null;
}

/** True when an RPC failure exit is upstream's "Unknown request tag: <tag>" defect. */
export function isUnknownTagExit(exit, tag) {
  if (exit?._tag !== "Failure") return false;
  const causes = Array.isArray(exit.cause) ? exit.cause : [exit.cause];
  const expected = `Unknown request tag: ${tag}`;
  return causes.length > 0 && causes.every((cause) => cause?._tag === "Die" && cause.defect === expected);
}

export const isUnknownTagError = (error, tag) => error instanceof T3RpcRejectedError && error.unknownTag === true && error.tag === tag;

// Patched T3 v2 (jack/upstream-0.1.0) carries runtime mode atomically on its
// own message RPC. Upstream T3 >= 0.1.8 removed that tag; it takes
// message.dispatch through orchestration.dispatchCommand.
// shortcut: legacy TPLUS path, remove with the patched branches in t3-client.mjs after the stock-T3 rollout.
export const PATCHED_MESSAGE_METHOD = "orchestration.dispatchMessageWithMode";
export const UPSTREAM_MESSAGE_METHOD = "orchestration.dispatchCommand";

/**
 * Patched message step -> upstream message.dispatch step. Upstream has no
 * atomic runtimeMode on the message (the preceding thread.runtime-mode.set step
 * and the client's pre-send projection check stay), and names the fresh flag
 * `freshContext`. A fresh turn is refused unless the server advertises
 * `environment.capabilities.freshContext`: older servers ignore the field.
 */
export function upstreamMessageStep(step, { freshContext = false } = {}) {
  if (step?.method !== PATCHED_MESSAGE_METHOD || step.payload?.type !== "message.dispatch")
    throw new T3V2UnsupportedError("T3 V2 adapter can convert only its message step");
  const { runtimeMode, freshProviderContext, ...rest } = step.payload;
  void runtimeMode;
  if (freshProviderContext === true && freshContext !== true)
    throw new T3V2UnsupportedError("This T3 server does not advertise freshContext; refusing a fresh-context turn");
  return { method: UPSTREAM_MESSAGE_METHOD, payload: { ...rest, ...(freshProviderContext === true ? { freshContext: true } : {}) } };
}

export class T3V2UnsupportedError extends Error {
  constructor(message) {
    super(message);
    this.name = "T3V2UnsupportedError";
    this.code = "t3_v2_unsupported";
  }
}

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function requireKnownFields(command, allowed, label = command.type) {
  for (const key of Object.keys(command)) {
    if (!allowed.has(key)) throw new T3V2UnsupportedError(`T3 V2 adapter refuses unknown ${label} field: ${key}`);
  }
}

// V1 field sets Tentacles emits per command type; `createdAt` is V1-only and dropped.
const SIMPLE = ["type", "commandId", "threadId", "createdAt"];
const FIELDS = {
  "project.create": ["type", "commandId", "projectId", "title", "workspaceRoot", "defaultModelSelection", "createWorkspaceRootIfMissing", "createdAt"],
  "project.meta.update": ["type", "commandId", "projectId", "title", "workspaceRoot", "defaultModelSelection", "scripts"],
  "project.delete": ["type", "commandId", "projectId", "force"],
  "thread.create": ["type", "commandId", "threadId", "projectId", "title", "modelSelection", "runtimeMode", "interactionMode", "branch", "worktreePath", "createdBy", "createdAt"],
  "thread.turn.start": ["type", "commandId", "threadId", "message", "modelSelection", "titleSeed", "freshProviderContext", "runtimeMode", "interactionMode", "deliveryIntent", "explicitQueue", "createdBy", "senderThreadId", "createdAt"],
  "thread.turn.interrupt": [...SIMPLE, "turnId", "holdQueue"],
  "thread.approval.respond": [...SIMPLE, "requestId", "decision"],
  "thread.user-input.respond": [...SIMPLE, "requestId", "answers"],
  "thread.session.stop": SIMPLE,
  "thread.meta.update": ["type", "commandId", "threadId", "title", "modelSelection"],
  "thread.runtime-mode.set": [...SIMPLE, "runtimeMode"],
  "thread.interaction-mode.set": [...SIMPLE, "interactionMode"],
  "thread.archive": SIMPLE,
  "thread.unarchive": SIMPLE,
  "thread.delete": SIMPLE,
  "thread.pin": SIMPLE,
  "thread.unpin": SIMPLE,
  "thread.settle": SIMPLE,
  "thread.unsettle": [...SIMPLE, "reason"],
  "thread.snooze": [...SIMPLE, "snoozedUntil"],
  "thread.unsnooze": [...SIMPLE, "reason"],
};
const ALLOWED = Object.fromEntries(Object.entries(FIELDS).map(([type, keys]) => [type, new Set(keys)]));
const MESSAGE_FIELDS = new Set(["messageId", "role", "text", "attachments"]);
// T3 records Tentacles-originated work from a non-UI client; createdBy defaults to "user"
// unless caller attributes the turn to "agent" or "system" (and optionally names senderThreadId).
const CREATION = { createdBy: "user", creationSource: "mcp" };
const CREATION_ACTORS = new Set(["user", "agent", "system"]);
const ACTIVE_RUN = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const DELIVERY_INTENTS = new Set(["auto", "steer", "restart", "queue"]);

const dispatchStep = (payload) => ({ method: "orchestration.dispatchCommand", payload });
const projectStep = (payload) => ({ method: "projects.mutate", payload });
const pick = (source, keys) => Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]));

/**
 * Translate one V1 command into ordered V2 steps ({ method, payload }).
 * `readProjection(threadId)` is used only when V2 needs an id V1 did not carry
 * (the active run for an interrupt). Returns [] for a proven no-op.
 */
export async function translateCommand(command, { readProjection } = {}) {
  if (!isRecord(command) || typeof command.type !== "string") throw new T3V2UnsupportedError("T3 V2 adapter requires a typed command");
  const allowed = Object.hasOwn(ALLOWED, command.type) ? ALLOWED[command.type] : undefined;
  if (!allowed) throw new T3V2UnsupportedError(`T3 V2 adapter does not support ${command.type}`);
  requireKnownFields(command, allowed);
  validateNestedRecords(command, (message) => { throw new T3V2UnsupportedError(message); });
  const { commandId, threadId } = command;
  switch (command.type) {
    case "project.create":
      return [projectStep({ ...pick(command, ["type", "commandId", "projectId", "title", "workspaceRoot", "createWorkspaceRootIfMissing"]), defaultModelSelection: command.defaultModelSelection ?? null })];
    case "project.meta.update":
      return [projectStep({ type: "project.update", ...pick(command, ["commandId", "projectId", "title", "workspaceRoot", "defaultModelSelection", "scripts"]) })];
    case "project.delete":
      return [projectStep(pick(command, ["type", "commandId", "projectId", "force"]))];
    case "thread.create": {
      if (command.createdBy !== undefined) requireEnum(command.createdBy, CREATION_ACTORS, "createdBy actor");
      return [dispatchStep({ ...pick(command, ["type", "commandId", "threadId", "projectId", "title", "modelSelection", "runtimeMode"]), ...CREATION, ...(command.createdBy !== undefined ? { createdBy: command.createdBy } : {}), interactionMode: command.interactionMode ?? "default", branch: command.branch ?? null, worktreePath: command.worktreePath ?? null })];
    }
    case "thread.turn.start": {
      if (Object.hasOwn(command, "freshProviderContext") && command.freshProviderContext !== true)
        throw new T3V2UnsupportedError("freshProviderContext must be true when dispatched");
      if (Object.hasOwn(command, "explicitQueue") && typeof command.explicitQueue !== "boolean")
        throw new T3V2UnsupportedError("explicitQueue must be a boolean");
      if (command.createdBy !== undefined) requireEnum(command.createdBy, CREATION_ACTORS, "createdBy actor");
      if (command.senderThreadId !== undefined && (typeof command.senderThreadId !== "string" || command.senderThreadId.trim() === ""))
        throw new T3V2UnsupportedError("senderThreadId must be a non-empty string");
      if (!isEnum(command.runtimeMode, RUNTIME_MODES))
        throw new T3V2UnsupportedError("T3 V2 turn requires a supported runtime mode prerequisite");
      const intent = command.deliveryIntent ?? "auto";
      if (!isEnum(intent, DELIVERY_INTENTS)) throw new T3V2UnsupportedError("T3 V2 adapter does not know delivery intent");
      const message = command.message;
      if (!isRecord(message)) throw new T3V2UnsupportedError("T3 V2 adapter requires a turn message");
      requireKnownFields(message, MESSAGE_FIELDS, "turn message");
      if (message.role !== "user") throw new T3V2UnsupportedError("T3 V2 adapter dispatches only user messages");
      const steps = [];
      // Preserve prerequisite IDs for retries. The message's own atomic mode
      // field is authoritative; this historical receipt is never mode proof.
      if (command.runtimeMode !== undefined) {
        steps.push(dispatchStep({ type: "thread.runtime-mode.set", commandId: `${commandId}:runtime-mode`, threadId, runtimeMode: command.runtimeMode }));
      }
      if (command.interactionMode !== undefined && command.interactionMode !== "default") {
        steps.push(dispatchStep({ type: "thread.interaction-mode.set", commandId: `${commandId}:interaction-mode`, threadId, interactionMode: command.interactionMode }));
      }
      const deliveryFields = intent === "queue"
        ? { dispatchMode: { type: "queue_after_active" }, ...(command.explicitQueue === true ? { explicitQueue: true } : {}) }
        : (command.explicitQueue === true && command.deliveryIntent === undefined
          ? { dispatchMode: { type: "queue_after_active" }, explicitQueue: true }
          : { deliveryIntent: intent, dispatchMode: { type: "start_immediately" }, ...(command.explicitQueue === true ? { explicitQueue: true } : {}) });
      steps.push(dispatchStep({
        type: "message.dispatch",
        runtimeMode: command.runtimeMode,
        commandId,
        ...CREATION,
        ...(command.createdBy !== undefined ? { createdBy: command.createdBy } : {}),
        ...(command.senderThreadId !== undefined ? { senderThreadId: command.senderThreadId } : {}),
        threadId,
        messageId: message.messageId,
        text: message.text ?? "",
        attachments: message.attachments ?? [],
        ...pick(command, ["modelSelection", "titleSeed", "freshProviderContext"]),
        // The server resolves steer/restart/queue against its own serialized thread state.
        // T3 has no "queue" deliveryIntent: like its own composer, queue omits the intent
        // and asks to run after the active turn (T3 starts it at once when idle).
        ...deliveryFields,
      }));
      steps.at(-1).method = PATCHED_MESSAGE_METHOD;
      return steps;
    }
    case "thread.session.stop": {
      if (typeof readProjection !== "function") throw new T3V2UnsupportedError("T3 V2 stop needs a projection read");
      const projection = await readProjection(threadId);
      validatedRuns(projection);
      validateBackgroundWork(projection);
      // Native V2 Stop covers terminal-run background work, queue holds,
      // delegated wakes and PR monitors; run.interrupt alone cannot do that.
      return [dispatchStep({ type: "thread.stop", commandId, threadId })];
    }
    case "thread.turn.interrupt": {
      if (Object.hasOwn(command, "holdQueue") && typeof command.holdQueue !== "boolean")
        throw new T3V2UnsupportedError("holdQueue must be a boolean");
      let runId = command.turnId;
      if (runId === undefined) {
        if (typeof readProjection !== "function") throw new T3V2UnsupportedError("T3 V2 interrupt needs a projection read");
        runId = validatedRuns(await readProjection(threadId)).filter((run) => ACTIVE_RUN.has(run.status) && run.status !== "queued").at(-1)?.id;
        if (runId === undefined) return [];
      }
      return [dispatchStep({
        type: "run.interrupt",
        commandId,
        threadId,
        runId,
        ...(command.holdQueue !== undefined ? { holdQueue: command.holdQueue } : {}),
      })];
    }
    case "thread.approval.respond":
      return [dispatchStep({ type: "runtime-request.respond", commandId, threadId, requestId: command.requestId, decision: command.decision })];
    case "thread.user-input.respond":
      return [dispatchStep({ type: "runtime-request.respond", commandId, threadId, requestId: command.requestId, answers: command.answers ?? {} })];
    case "thread.meta.update": {
      const steps = [];
      if (command.title !== undefined) steps.push(dispatchStep({ type: "thread.metadata.update", commandId, threadId, title: command.title }));
      if (command.modelSelection !== undefined) {
        steps.push(dispatchStep({ type: "thread.model-selection.set", commandId: steps.length ? `${commandId}:model-selection` : commandId, threadId, modelSelection: command.modelSelection }));
      }
      if (!steps.length) throw new T3V2UnsupportedError("T3 V2 adapter refuses an empty thread.meta.update");
      return steps;
    }
    default:
      // Same name and fields in V2, minus V1's createdAt.
      return [dispatchStep(pick(command, [...allowed].filter((key) => key !== "createdAt")))];
  }
}

// ── Reads ──────────────────────────────────────────────────────────────────

// Preserve the last run outcome. Lifecycle termination is separately proved
// from active runs, queue holds and pending background work.
const SESSION_STATUS = {
  idle: "stopped",
  preparing: "starting",
  queued: "starting",
  starting: "starting",
  running: "running",
  waiting: "running",
  completed: "stopped",
  interrupted: "stopped",
  cancelled: "stopped",
  rolled_back: "stopped",
  failed: "error",
};
const RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting", "completed", "interrupted", "failed", "cancelled", "rolled_back"]);
const SHELL_STATUSES = new Set(["idle", ...RUN_STATUSES]);

function validatedRuns(projection) {
  if (!isRecord(projection) || (projection.runs !== undefined && !Array.isArray(projection.runs)))
    throw new T3V2UnsupportedError("T3 V2 runs projection is not supported");
  const runs = [...(projection.runs ?? [])];
  for (const run of runs) {
    if (!isRecord(run) || !isEnum(run.status, RUN_STATUSES))
      throw new T3V2UnsupportedError("T3 V2 adapter does not know run status");
  }
  return runs.sort((left, right) => (left.ordinal ?? 0) - (right.ordinal ?? 0));
}

// Contract enum boundary (T3 v0.1.15 orchestrationV2/providerPolicy/
// threadPullRequest). Known work types are strictly validated; unknown future
// turn-item types are tolerated (warn once + ignore, matching T3's
// ForwardCompatibleUnion philosophy) so newer T3 cards never break reads.
export const TURN_ITEM_TYPES = new Set([
  "notification", "user_message", "assistant_message", "reasoning", "proposed_plan",
  "todo_list", "user_input_request", "file_change", "command_execution", "file_search",
  "web_search", "approval_request", "checkpoint", "run_interrupt_request",
  "run_interrupt_result", "system_notice", "error", "compaction", "handoff", "fork",
  "thread_created", "subagent", "dynamic_tool", "secret_request",
  "link_request", "handoff_request", "feedback_request",
]);
const WARNED_UNKNOWN_TURN_ITEM_TYPES = new Set();
const MAX_WARNED_UNKNOWN_TURN_ITEM_TYPES = 64;

function warnUnknownTurnItemType(type) {
  const safe = String(type).replace(/[^\w.:-]/g, "?").slice(0, 64);
  if (WARNED_UNKNOWN_TURN_ITEM_TYPES.has(safe)) return;
  if (WARNED_UNKNOWN_TURN_ITEM_TYPES.size < MAX_WARNED_UNKNOWN_TURN_ITEM_TYPES) {
    WARNED_UNKNOWN_TURN_ITEM_TYPES.add(safe);
  }
  process.stderr.write(`tentacles: ignoring unknown T3 V2 turn-item type "${safe}" (forward-compatible)\n`);
}
const REQUEST_KINDS = new Set(["command", "file-read", "file-change", "mcp-elicitation", "permission", "dynamic_tool_call", "user_input", "auth_refresh"]);
const PR_SOURCES = new Set(["manual", "created", "agent", "stack", "stack-dismissed"]);
const REQUEST_STATUSES = new Set(["pending", "resolved", "expired", "cancelled"]);
const RUNTIME_MODES = new Set(["approval-required", "auto-accept-edits", "auto", "full-access"]);
const INTERACTION_MODES = new Set(["default", "plan"]);
const MESSAGE_ROLES = new Set(["user", "assistant", "system"]);

function isEnum(value, known) {
  return typeof value === "string" && known.has(value);
}

function requireEnum(value, known, label) {
  if (!isEnum(value, known)) throw new T3V2UnsupportedError(`T3 V2 adapter does not know ${label}`);
}

function validateThreadEnums(thread) {
  // Missing optional summary metadata is preserved as null, never stop proof.
  if (thread.runtimeMode != null) requireEnum(thread.runtimeMode, RUNTIME_MODES, "runtime mode");
  if (thread.interactionMode != null) requireEnum(thread.interactionMode, INTERACTION_MODES, "interaction mode");
  if (thread.pullRequests !== undefined && !Array.isArray(thread.pullRequests))
    throw new T3V2UnsupportedError("T3 V2 pull-request projection is not supported");
  for (const pr of thread.pullRequests ?? []) requireEnum(pr?.source, PR_SOURCES, "pull-request source");
}

function validateBackgroundWork(projection) {
  if (projection.thread) validateThreadEnums(projection.thread);
  const knownWorkStatuses = new Set(["idle", "pending", "running", "waiting", "completed", "failed", "cancelled", "interrupted"]);
  const workTypes = new Set(["command_execution", "dynamic_tool", "subagent"]);
  for (const key of ["turnItems", "subagents", "providerThreads", "runtimeRequests", "providerSessions"]) {
    if (projection[key] !== undefined && !Array.isArray(projection[key]))
      throw new T3V2UnsupportedError("T3 V2 background-work projection is not supported");
  }
  // Validate before any short circuit or persistent/rollback exemption can
  // turn an unknown state into evidence that the thread has stopped.
  // Unknown future turn-item types warn and are ignored gracefully rather than
  // crashing projection reads when T3 introduces new card/item discriminants.
  for (const item of projection.turnItems ?? []) {
    if (!isRecord(item) || typeof item.type !== "string" || item.type === "") {
      throw new T3V2UnsupportedError("T3 V2 adapter does not know turn-item type");
    }
    if (!TURN_ITEM_TYPES.has(item.type)) {
      warnUnknownTurnItemType(item.type);
      continue;
    }
    if (workTypes.has(item.type) && !isEnum(item.status, knownWorkStatuses))
      throw new T3V2UnsupportedError("T3 V2 adapter does not know background-work status");
  }
  for (const agent of projection.subagents ?? []) {
    if (!isRecord(agent) || !isEnum(agent.status, knownWorkStatuses))
      throw new T3V2UnsupportedError("T3 V2 adapter does not know subagent status");
  }
  const providerStatuses = new Set(["not_loaded", "idle", "active", "archived", "closed", "error"]);
  for (const provider of projection.providerThreads ?? []) {
    if (!isRecord(provider) || !isEnum(provider.status, providerStatuses))
      throw new T3V2UnsupportedError("T3 V2 adapter does not know provider-thread status");
    if (!isRecord(provider) || (provider.pendingBackgroundTasks !== undefined && !Array.isArray(provider.pendingBackgroundTasks)))
      throw new T3V2UnsupportedError("T3 V2 background-task projection is not supported");
  }
  for (const request of projection.runtimeRequests ?? []) {
    requireEnum(request?.kind, REQUEST_KINDS, "runtime-request kind");
    if (!isRecord(request) || !isEnum(request.status, REQUEST_STATUSES))
      throw new T3V2UnsupportedError("T3 V2 adapter does not know runtime-request status");
  }
  if (projection.thread?.pendingBackgroundTasks !== undefined && !Array.isArray(projection.thread.pendingBackgroundTasks))
    throw new T3V2UnsupportedError("T3 V2 background-task projection is not supported");
}

function hasPendingWork(projection, runs) {
  const workActive = (status) => ["pending", "running", "waiting"].includes(status);
  const rolledBack = new Set(runs.filter((run) => run.status === "rolled_back").map((run) => run.id));
  return runs.some((run) => ACTIVE_RUN.has(run.status) && !(run.status === "queued" && run.queueHeld === true))
    || (projection.turnItems ?? []).some((item) =>
      ["command_execution", "dynamic_tool", "subagent"].includes(item.type) && workActive(item.status)
      && !(item.type === "dynamic_tool" && item.input?.persistent === true) && !rolledBack.has(item.runId))
    || (projection.providerThreads ?? []).some((provider) => (provider.pendingBackgroundTasks ?? []).length > 0)
    || (projection.thread?.pendingBackgroundTasks ?? []).length > 0
    || (projection.subagents ?? []).some((agent) => workActive(agent.status))
    || (projection.runtimeRequests ?? []).some((request) => request.status === "pending")
    || (projection.thread?.pullRequests ?? []).some((pr) => pr.watch !== undefined && pr.source !== "stack-dismissed");
}

function sessionStatus(status) {
  requireEnum(status, SHELL_STATUSES, "thread status");
  return SESSION_STATUS[status];
}

export const LIVE_PROVIDER_THREAD_STATUSES = Object.freeze(["active", "idle"]);
export const STOPPED_PROVIDER_THREAD_STATUSES = Object.freeze(["not_loaded", "closed", "archived", "error"]);
export const LIVE_PROVIDER_SESSION_STATUSES = Object.freeze(["starting", "ready", "running", "waiting", "active", "idle"]);
export const STOPPED_PROVIDER_SESSION_STATUSES = Object.freeze(["stopped", "closed", "error", "exited", "not_loaded", "archived"]);
const LIVE_PROVIDER_THREAD_STATUS_SET = new Set(LIVE_PROVIDER_THREAD_STATUSES);
const STOPPED_PROVIDER_THREAD_STATUS_SET = new Set(STOPPED_PROVIDER_THREAD_STATUSES);
const LIVE_PROVIDER_SESSION_STATUS_SET = new Set(LIVE_PROVIDER_SESSION_STATUSES);
const STOPPED_PROVIDER_SESSION_STATUS_SET = new Set(STOPPED_PROVIDER_SESSION_STATUSES);

function normalizeProviderSessionStatus(raw) {
  if (typeof raw !== "string") return null;
  if (LIVE_PROVIDER_THREAD_STATUS_SET.has(raw) || STOPPED_PROVIDER_THREAD_STATUS_SET.has(raw)) return raw;
  if (raw === "running" || raw === "ready" || raw === "starting" || raw === "waiting") return "active";
  if (raw === "stopped" || raw === "exited") return "closed";
  return null;
}

function isProviderSessionLive(session) {
  if (!isRecord(session)) return false;
  const status = session.status;
  if (typeof status !== "string" || status === "") return false;
  if (STOPPED_PROVIDER_SESSION_STATUS_SET.has(status)) return false;
  // Matches T3 Code's own isLiveProviderSession (status !== "stopped" && status !== "error"),
  // failing closed on known live statuses ("starting", "ready", "running", "waiting", "active", "idle")
  // as well as any unrecognized future live status.
  return true;
}

function selectProviderSessions(providerSessions, providerThreads, instanceId) {
  if (!Array.isArray(providerSessions)) return [];
  const validSessions = providerSessions.filter(isRecord);
  if (validSessions.length === 0) return [];
  const sessionsById = new Map();
  for (const entry of validSessions) {
    if (typeof entry.id === "string" && entry.id !== "") {
      sessionsById.set(entry.id, entry);
    }
  }
  const seenIds = new Set();
  const matched = [];
  const add = (entry) => {
    if (!entry) return;
    if (typeof entry.id === "string" && entry.id !== "") {
      if (seenIds.has(entry.id)) return;
      seenIds.add(entry.id);
    }
    matched.push(entry);
  };
  if (Array.isArray(providerThreads)) {
    const matchingThreads = instanceId
      ? providerThreads.filter((entry) => isRecord(entry) && (!entry.providerInstanceId || entry.providerInstanceId === instanceId))
      : providerThreads.filter(isRecord);
    for (const pt of matchingThreads) {
      if (typeof pt.providerSessionId === "string" && pt.providerSessionId !== "") {
        add(sessionsById.get(pt.providerSessionId));
      }
    }
  }
  const byInstance = instanceId
    ? validSessions.filter((entry) => {
      const id = providerThreadInstanceId(entry);
      return !id || id === instanceId;
    })
    : validSessions;
  for (const entry of byInstance) add(entry);
  return matched;
}

function pickLatestProviderSession(sessions) {
  if (!Array.isArray(sessions) || sessions.length === 0) return null;
  let best = sessions[0];
  let bestTs = typeof best.updatedAt === "string" ? Date.parse(best.updatedAt) : Number.NaN;
  for (let i = 1; i < sessions.length; i += 1) {
    const candidate = sessions[i];
    const ts = typeof candidate.updatedAt === "string" ? Date.parse(candidate.updatedAt) : Number.NaN;
    if (Number.isFinite(ts) && (!Number.isFinite(bestTs) || ts >= bestTs)) {
      best = candidate;
      bestTs = ts;
    } else if (!Number.isFinite(ts) && !Number.isFinite(bestTs)) {
      best = candidate;
    }
  }
  return best;
}

export function isV2Thread(thread) {
  return Boolean(
    isRecord(thread)
    && (thread.orchestrationProtocol === V2_PROTOCOL
      || Array.isArray(thread.providerSessions)
      || Array.isArray(thread.providerThreads)
      || typeof thread.session?.providerSessionStatus === "string"
      || typeof thread.session?.providerThreadStatus === "string"
      || typeof thread.session?.providerProcessRunning === "boolean"),
  );
}

/**
 * Distinguishes a genuinely stopped/exited provider process from a completed/idle
 * V2 run whose provider process is still alive in RAM (P1-22).
 * In T3 Code V2 (protocol 2), `providerSessions` tracks the live provider runtime
 * process while `providerThreads` retains historical logical threads at `"idle"`
 * even after `session/close` marks the provider session `"stopped"` or detaches it.
 * Returns "live" | "stopped" | "unknown".
 */
export function providerProcessState(thread) {
  if (!isRecord(thread)) return "unknown";
  const session = isRecord(thread.session) ? thread.session : null;
  if (isV2Thread(thread)) {
    const hasActiveRun = Boolean(session && (session.activeTurnId != null || session.status === "running" || session.status === "starting"));
    const instanceId = session?.providerInstanceId ?? thread.modelSelection?.instanceId ?? null;
    if (Array.isArray(thread.providerSessions)) {
      if (hasActiveRun) return "live";
      const candidates = selectProviderSessions(thread.providerSessions, thread.providerThreads, instanceId);
      if (candidates.some(isProviderSessionLive)) {
        return "live";
      }
      return "stopped";
    }
    if (typeof session?.providerSessionStatus === "string") {
      if (hasActiveRun) return "live";
      if (STOPPED_PROVIDER_SESSION_STATUS_SET.has(session.providerSessionStatus)) return "stopped";
      if (LIVE_PROVIDER_SESSION_STATUS_SET.has(session.providerSessionStatus)) return "live";
    }
    if (Array.isArray(thread.providerThreads)) {
      const matching = instanceId
        ? thread.providerThreads.filter((entry) => isRecord(entry) && (!entry.providerInstanceId || entry.providerInstanceId === instanceId))
        : thread.providerThreads.filter(isRecord);
      if (matching.some((entry) => LIVE_PROVIDER_THREAD_STATUS_SET.has(entry.status))) {
        return "live";
      }
      return "stopped";
    }
    if (typeof session?.providerThreadStatus === "string") {
      if (LIVE_PROVIDER_THREAD_STATUS_SET.has(session.providerThreadStatus)) return "live";
      if (STOPPED_PROVIDER_THREAD_STATUS_SET.has(session.providerThreadStatus)) return "stopped";
    }
    if (typeof session?.providerProcessRunning === "boolean") {
      return session.providerProcessRunning ? "live" : "stopped";
    }
    if (hasActiveRun) {
      return "live";
    }
    // A V2 shell-only summary omits providerSessions/providerThreads; completed/idle
    // run status NEVER proves the underlying provider process has exited.
    return "unknown";
  }
  const status = session?.status ?? null;
  if (status === null || status === "stopped" || status === "error") return "stopped";
  if (status === "ready" || status === "idle" || status === "running" || status === "starting") return "live";
  return "unknown";
}

/**
 * Returns true only when T3 V2 positively reports a live OS provider session
 * (`providerSessions` / `providerSessionStatus`), not merely a historical
 * `providerThreads` `"idle"` row that survives `session/close` (KRA-11571).
 */
export function hasAuthoritativeLiveProviderSession(thread) {
  if (!isRecord(thread) || !isV2Thread(thread)) return false;
  const session = isRecord(thread.session) ? thread.session : null;
  const hasActiveRun = Boolean(session && (session.activeTurnId != null || session.status === "running" || session.status === "starting"));
  const instanceId = session?.providerInstanceId ?? thread.modelSelection?.instanceId ?? null;
  if (Array.isArray(thread.providerSessions)) {
    if (hasActiveRun) return true;
    const candidates = selectProviderSessions(thread.providerSessions, thread.providerThreads, instanceId);
    return candidates.some(isProviderSessionLive);
  }
  if (typeof session?.providerSessionStatus === "string") {
    if (hasActiveRun) return true;
    return LIVE_PROVIDER_SESSION_STATUS_SET.has(session.providerSessionStatus);
  }
  return false;
}

function v1Thread(thread, { status, activeRunId, lastError, pendingKinds, updatedAt, providerThreadStatus = undefined }) {
  const rawProviderSessionStatus = typeof thread.providerSession?.status === "string" && thread.providerSession.status !== ""
    ? thread.providerSession.status
    : null;
  const normalizedProviderStatus = normalizeProviderSessionStatus(
    providerThreadStatus ?? rawProviderSessionStatus ?? thread.providerThreadStatus ?? null,
  );
  const providerProcessRunning = normalizedProviderStatus === null
    ? null
    : LIVE_PROVIDER_THREAD_STATUS_SET.has(normalizedProviderStatus);
  return {
    orchestrationProtocol: V2_PROTOCOL,
    lifecycleWorkPending: ACTIVE_RUN.has(status) || (thread.pendingBackgroundTasks ?? []).length > 0,
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    modelSelection: thread.modelSelection ?? null,
    runtimeMode: thread.runtimeMode ?? null,
    interactionMode: thread.interactionMode ?? null,
    // KRA-9781: the continue guard targets worktreePath when set, as on protocol 1.
    branch: typeof thread.branch === "string" && thread.branch !== "" ? thread.branch : null,
    worktreePath: typeof thread.worktreePath === "string" && thread.worktreePath !== "" ? thread.worktreePath : null,
    archivedAt: thread.archivedAt ?? null,
    settledAt: thread.settledAt ?? null,
    snoozedUntil: thread.snoozedUntil ?? null,
    deletedAt: thread.deletedAt ?? null,
    updatedAt: updatedAt ?? thread.updatedAt ?? null,
    session: {
      status: sessionStatus(status),
      // Retain the validated native status for observation counters: V1 maps
      // both V2 idle and interrupted to stopped for lifecycle compatibility.
      sourceStatus: status,
      ...(normalizedProviderStatus !== null ? { providerThreadStatus: normalizedProviderStatus } : {}),
      ...(providerProcessRunning !== null ? { providerProcessRunning } : {}),
      activeTurnId: activeRunId ?? null,
      providerName: thread.providerInstanceId ?? thread.modelSelection?.instanceId ?? null,
      providerInstanceId: thread.providerInstanceId ?? thread.modelSelection?.instanceId ?? null,
      runtimeMode: thread.runtimeMode ?? null,
      lastError: lastError ?? null,
      updatedAt: updatedAt ?? thread.updatedAt ?? null,
    },
    hasPendingApprovals: pendingKinds.some((kind) => kind !== "user_input"),
    hasPendingUserInput: pendingKinds.includes("user_input"),
  };
}

/** V2 shell thread -> V1 thread summary. */
export function shellThreadToV1(thread) {
  if (!isRecord(thread) || typeof thread.id !== "string") throw new T3V2UnsupportedError("T3 V2 shell thread has no id");
  validateThreadEnums(thread);
  if (thread.pendingRuntimeRequest != null) requireEnum(thread.pendingRuntimeRequest.kind, REQUEST_KINDS, "runtime-request kind");
  const backgroundSubagents = projectShellBackgroundSubagents(thread);
  return {
    ...v1Thread(thread, {
      status: thread.status,
      activeRunId: thread.activeRunId,
      lastError: thread.lastError,
      pendingKinds: thread.pendingRuntimeRequest ? [thread.pendingRuntimeRequest.kind] : [],
    }),
    ...(backgroundSubagents ? { backgroundSubagents } : {}),
  };
}

/** V2 shell snapshot -> V1 read model ({ projects, threads, snapshotSequence }). */
export function shellToV1(shell) {
  if (!isRecord(shell) || shell.schemaVersion !== 2) throw new T3V2UnsupportedError(`T3 V2 shell schemaVersion ${shell?.schemaVersion} is not supported`);
  return {
    snapshotSequence: shell.snapshotSequence ?? null,
    updatedAt: null,
    projects: Array.isArray(shell.projects) ? shell.projects : [],
    threads: (shell.threads ?? []).map(shellThreadToV1),
  };
}

/** V2 archived shell -> V1 archived shell; V2 omits archivedAt on some rows, so mark them. */
export function archivedShellToV1(shell) {
  if (!isRecord(shell) || shell.schemaVersion !== 2) throw new T3V2UnsupportedError(`T3 V2 archived shell schemaVersion ${shell?.schemaVersion} is not supported`);
  const threads = (Array.isArray(shell?.threads) ? shell.threads : []).map((thread) => {
    const mapped = shellThreadToV1(thread);
    return { ...mapped, archivedAt: mapped.archivedAt ?? mapped.updatedAt ?? "archived" };
  });
  return { ...shell, threads };
}

// KRA-10862 (C4): official T3 v2 keeps tool calls as turn items, not v1 activities,
// so a Bot's Jack tool call never reached Talk. A finished MCP tool or web search
// becomes one `tool.completed` activity whose summary names the tool only;
// the tool's input and output never leave this machine.
const TOOL_LABEL = /^[\p{L}\p{N} ._-]{1,80}$/u;
const toolLabel = (value) => typeof value === "string" && TOOL_LABEL.test(value.trim()) ? value.trim() : null;

export function toolActivities(projection) {
  const activities = [];
  for (const item of projection.turnItems ?? []) {
    if (!isRecord(item) || !["completed", "failed"].includes(item.status) || typeof item.id !== "string" || item.id.length > 150) continue;
    const at = [item.completedAt, item.updatedAt].find((value) => typeof value === "string" && Number.isFinite(Date.parse(value)));
    if (!at) continue;
    let summary = null;
    if (item.type === "dynamic_tool") {
      const qualified = typeof item.toolName === "string" ? /^mcp__(.+?)__(.+)$/i.exec(item.toolName) : null;
      const sourceKey = isRecord(item.toolSource) && typeof item.toolSource.key === "string" ? item.toolSource.key : "";
      if (!qualified && !sourceKey.startsWith("mcp:")) continue; // built-in lab tools stay out of Talk
      const server = toolLabel(isRecord(item.toolSource) ? item.toolSource.name : null) ?? toolLabel(qualified?.[1]) ?? toolLabel(sourceKey.slice(4));
      // Never the item title: T3 can fill it from the model's own tool input.
      let tool = toolLabel(qualified?.[2] ?? item.toolName);
      // Codex names an MCP tool "<server>.<tool>"; the server is shown once.
      const keyServer = sourceKey.startsWith("mcp:") ? sourceKey.slice(4) : "";
      if (tool && keyServer && tool.toLowerCase().startsWith(`${keyServer.toLowerCase()}.`)) tool = toolLabel(tool.slice(keyServer.length + 1));
      if (!tool) continue;
      summary = `${item.status === "failed" ? "Tool failed" : "Used tool"}: ${tool}${server ? ` (${server})` : ""}`;
    } else if (item.type === "web_search") {
      // Claude's WebFetch is a web_search item too: its result is a page snippet, or its
      // pattern is the URL. Both are read here only to choose the words.
      const results = Array.isArray(item.results) ? item.results : [];
      const pattern = Array.isArray(item.patterns) && typeof item.patterns[0] === "string" ? item.patterns[0].trim() : "";
      const fetched = (results.length > 0 && results.every((result) => isRecord(result) && result.snippet !== undefined && result.title === undefined))
        || /^https?:\/\//i.test(pattern);
      summary = fetched ? (item.status === "failed" ? "Reading a web page failed" : "Read a web page")
        : (item.status === "failed" ? "Web search failed" : "Searched the web");
    } else continue;
    activities.push({ id: `item:${item.id}`, kind: "tool.completed", summary,
      createdAt: at, turnId: item.runId ?? null });
  }
  return activities;
}

const isNonNegFinite = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const isPosFinite = (value) => typeof value === "number" && Number.isFinite(value) && value > 0;
const isUsageTimestamp = (value) => typeof value === "string" && value.length > 0 && value.length <= 64 && Number.isFinite(Date.parse(value));

/**
 * Sanitize T3 V2 `providerTurn.tokenUsage` (`OrchestrationV2ProviderTurnTokenUsage`)
 * or `providerThread.contextUsage` (`ThreadTokenUsageSnapshot`) to a closed,
 * typed additive record (never copying arbitrary upstream text/blobs).
 */
export function sanitizeTokenUsage(raw) {
  if (!isRecord(raw) || !isNonNegFinite(raw.usedTokens)) return null;
  const out = { usedTokens: raw.usedTokens };
  if (raw.maxTokens === null || isNonNegFinite(raw.maxTokens)) out.maxTokens = raw.maxTokens;
  for (const key of [
    "inputTokens",
    "cachedInputTokens",
    "outputTokens",
    "reasoningOutputTokens",
    "totalProcessedTokens",
    "lastUsedTokens",
    "lastInputTokens",
    "lastCachedInputTokens",
    "lastOutputTokens",
    "lastReasoningOutputTokens",
    "toolUses",
    "durationMs",
  ]) {
    if (isNonNegFinite(raw[key])) out[key] = raw[key];
  }
  for (const key of ["autoCompactThreshold", "promptCacheTtlMs"]) {
    if (isPosFinite(raw[key])) out[key] = raw[key];
  }
  if (isUsageTimestamp(raw.promptCacheExpiresAt)) out.promptCacheExpiresAt = raw.promptCacheExpiresAt;
  if (isUsageTimestamp(raw.updatedAt)) out.updatedAt = raw.updatedAt;
  if (typeof raw.compactsAutomatically === "boolean") out.compactsAutomatically = raw.compactsAutomatically;
  if (isRecord(raw.cost)
    && typeof raw.cost.amount === "number" && Number.isFinite(raw.cost.amount)
    && typeof raw.cost.currency === "string" && raw.cost.currency.length > 0 && raw.cost.currency.length <= 32) {
    out.cost = { amount: raw.cost.amount, currency: raw.cost.currency };
  }
  return out;
}

function providerThreadInstanceId(provider) {
  if (typeof provider?.providerInstanceId === "string" && provider.providerInstanceId !== "") return provider.providerInstanceId;
  if (typeof provider?.providerName === "string" && provider.providerName !== "") return provider.providerName;
  if (typeof provider?.provider === "string" && provider.provider !== "") return provider.provider;
  return null;
}

function selectProviderContextUsage(projection, { providerThreadId = null, instanceId = null } = {}) {
  const providers = (Array.isArray(projection?.providerThreads) ? projection.providerThreads : [])
    .filter((provider) => isRecord(provider) && sanitizeTokenUsage(provider.contextUsage) !== null);
  if (providers.length === 0) return null;
  if (typeof providerThreadId === "string" && providerThreadId !== "") {
    const exact = providers.findLast((provider) => provider.id === providerThreadId);
    if (exact) return sanitizeTokenUsage(exact.contextUsage);
  }
  const byInstance = instanceId
    ? providers.filter((provider) => {
      const id = providerThreadInstanceId(provider);
      return !id || id === instanceId;
    })
    : providers;
  const candidates = byInstance.length > 0 ? byInstance : providers;
  const live = candidates.findLast((provider) => provider.status === "active" || provider.status === "idle");
  return sanitizeTokenUsage((live ?? candidates.at(-1)).contextUsage);
}

function latestTokenUsageFromTurns(turns) {
  let best = null;
  let bestOrdinal = -Infinity;
  for (const turn of turns) {
    const usage = sanitizeTokenUsage(turn?.tokenUsage);
    if (!usage) continue;
    const ordinal = typeof turn.ordinal === "number" && Number.isFinite(turn.ordinal) ? turn.ordinal : 0;
    if (best === null || ordinal >= bestOrdinal) {
      best = usage;
      bestOrdinal = ordinal;
    }
  }
  return best;
}

function selectLatestTokenUsage(projection, { run = null, runs = [] } = {}) {
  const turns = (Array.isArray(projection?.providerTurns) ? projection.providerTurns : [])
    .filter((turn) => isRecord(turn) && turn.promptDropped !== true);
  if (turns.length === 0) return null;
  if (run === null) return latestTokenUsageFromTurns(turns);

  const attempts = (Array.isArray(projection?.attempts) ? projection.attempts : [])
    .filter((attempt) => isRecord(attempt) && attempt.runId === run.id);
  const attemptIds = new Set(attempts.map((attempt) => attempt.id).filter((id) => typeof id === "string" && id !== ""));
  if (typeof run.activeAttemptId === "string" && run.activeAttemptId !== "") attemptIds.add(run.activeAttemptId);
  const providerTurnIds = new Set(attempts.map((attempt) => attempt.providerTurnId).filter((id) => typeof id === "string" && id !== ""));

  const matched = turns.filter((turn) => (
    (typeof turn.runAttemptId === "string" && attemptIds.has(turn.runAttemptId))
    || (typeof turn.id === "string" && providerTurnIds.has(turn.id))
    || (typeof turn.runId === "string" && turn.runId === run.id)
  ));
  if (matched.length > 0) return latestTokenUsageFromTurns(matched);

  // Fallback for simplified projections that omit `attempts` / `runAttemptId`:
  // attribute only to the latest run on the same provider thread (or thread).
  const isLatestOverall = runs.length > 0 && runs.at(-1)?.id === run.id;
  if (typeof run.providerThreadId === "string" && run.providerThreadId !== "") {
    const latestForProviderThread = runs.filter((candidate) => candidate.providerThreadId === run.providerThreadId).at(-1);
    if (latestForProviderThread?.id === run.id) {
      const sameProviderThread = turns.filter((turn) => turn.providerThreadId === run.providerThreadId && turn.runAttemptId == null);
      if (sameProviderThread.length > 0) return latestTokenUsageFromTurns(sameProviderThread);
    }
  }
  if (isLatestOverall && turns.every((turn) => turn.runAttemptId == null && turn.runId == null)) {
    return latestTokenUsageFromTurns(turns);
  }
  return null;
}

function projectedProviderThreads(projection) {
  return (projection.providerThreads ?? []).map((provider) => {
    const instanceId = providerThreadInstanceId(provider);
    const contextUsage = sanitizeTokenUsage(provider.contextUsage);
    return {
      ...(typeof provider.id === "string" && provider.id !== "" ? { id: provider.id } : {}),
      status: provider.status,
      ...(instanceId !== null ? { providerInstanceId: instanceId } : {}),
      ...(typeof provider.providerSessionId === "string" && provider.providerSessionId !== ""
        ? { providerSessionId: provider.providerSessionId }
        : {}),
      ...(contextUsage ? { contextUsage } : {}),
    };
  });
}

function projectedProviderSessions(projection) {
  if (!Array.isArray(projection?.providerSessions)) return null;
  return projection.providerSessions
    .filter(isRecord)
    .map((session) => {
      const instanceId = providerThreadInstanceId(session);
      return {
        ...(typeof session.id === "string" && session.id !== "" ? { id: session.id } : {}),
        ...(typeof session.status === "string" && session.status !== "" ? { status: session.status } : {}),
        ...(instanceId !== null ? { providerInstanceId: instanceId } : {}),
        ...(typeof session.updatedAt === "string" && session.updatedAt !== "" ? { updatedAt: session.updatedAt } : {}),
      };
    });
}

function liveProviderThreadStatus(providerThreads, instanceId) {
  if (!Array.isArray(providerThreads) || providerThreads.length === 0) return null;
  const matching = instanceId
    ? providerThreads.filter((entry) => !entry.providerInstanceId || entry.providerInstanceId === instanceId)
    : providerThreads;
  if (matching.length === 0) return null;
  const live = matching.findLast((entry) => entry.status === "active" || entry.status === "idle");
  return (live ?? matching.at(-1)).status;
}

function deriveV2ProviderProcess(projection, { providerThreads, providerSessions, instanceId, hasActiveRun }) {
  const threadStatus = liveProviderThreadStatus(providerThreads, instanceId);
  if (Array.isArray(providerSessions)) {
    const candidates = selectProviderSessions(providerSessions, providerThreads, instanceId);
    const liveSessions = candidates.filter(isProviderSessionLive);
    if (liveSessions.length > 0) {
      const latestLive = pickLatestProviderSession(liveSessions);
      return {
        providerSessionStatus: latestLive?.status ?? "running",
        providerThreadStatus: LIVE_PROVIDER_THREAD_STATUS_SET.has(threadStatus)
          ? threadStatus
          : (normalizeProviderSessionStatus(latestLive?.status) ?? "active"),
        providerProcessRunning: true,
      };
    }
    const latestCandidate = pickLatestProviderSession(candidates);
    if (hasActiveRun) {
      return {
        providerSessionStatus: latestCandidate?.status ?? null,
        providerThreadStatus: "active",
        providerProcessRunning: true,
      };
    }
    return {
      providerSessionStatus: latestCandidate?.status ?? "stopped",
      providerThreadStatus: normalizeProviderSessionStatus(latestCandidate?.status) ?? "not_loaded",
      providerProcessRunning: false,
    };
  }
  const singleSessionStatus = typeof projection?.providerSession?.status === "string" && projection.providerSession.status !== ""
    ? projection.providerSession.status
    : (typeof projection?.thread?.providerSession?.status === "string" && projection.thread.providerSession.status !== ""
      ? projection.thread.providerSession.status
      : null);
  if (singleSessionStatus !== null) {
    if (STOPPED_PROVIDER_SESSION_STATUS_SET.has(singleSessionStatus) && !hasActiveRun) {
      return {
        providerSessionStatus: singleSessionStatus,
        providerThreadStatus: normalizeProviderSessionStatus(singleSessionStatus) ?? "closed",
        providerProcessRunning: false,
      };
    }
    return {
      providerSessionStatus: singleSessionStatus,
      providerThreadStatus: LIVE_PROVIDER_THREAD_STATUS_SET.has(threadStatus)
        ? threadStatus
        : (normalizeProviderSessionStatus(singleSessionStatus) ?? "active"),
      providerProcessRunning: true,
    };
  }
  return {
    providerSessionStatus: null,
    providerThreadStatus: threadStatus,
    providerProcessRunning: threadStatus !== null ? LIVE_PROVIDER_THREAD_STATUS_SET.has(threadStatus) : false,
  };
}

/** V2 thread detail ({ snapshotSequence, projection }) -> V1 detail ({ thread }). */
export function threadDetailToV1(detail, threadId) {
  const projection = detail?.projection;
  const thread = projection?.thread;
  if (!isRecord(thread) || thread.id !== threadId) throw new T3V2UnsupportedError(`T3 V2 thread ${threadId} projection identity mismatch`);
  const runs = validatedRuns(projection);
  validateBackgroundWork(projection);
  const latest = runs.at(-1);
  const runningActive = runs.filter((run) => ACTIVE_RUN.has(run.status) && run.status !== "queued").at(-1);
  const queuedActive = runs.filter((run) => run.status === "queued" && run.queueHeld !== true).at(-1);
  const active = runningActive ?? queuedActive;
  const queuedRunIds = runs
    .filter((run) => run.status === "queued" && typeof run.id === "string" && run.id !== "")
    .map((run) => run.id);
  const failure = latest?.status === "failed"
    ? (projection.turnItems ?? []).filter((item) => item.runId === latest.id && item.type === "error").at(-1)
    : undefined;
  const pendingKinds = (projection.runtimeRequests ?? []).filter((request) => request.status === "pending").map((request) => request.kind);
  const providerThreads = projectedProviderThreads(projection);
  const providerSessions = projectedProviderSessions(projection);
  const summary = v1Thread(thread, {
    status: active?.status ?? latest?.status ?? "idle",
    activeRunId: active?.id,
    lastError: latest?.status === "failed" ? (failure?.failure?.message || "provider-error") : null,
    pendingKinds,
    updatedAt: projection.updatedAt,
  });
  const hasActiveRun = Boolean(active);
  const { providerSessionStatus, providerThreadStatus, providerProcessRunning } = deriveV2ProviderProcess(projection, {
    providerThreads,
    providerSessions,
    instanceId: summary.session.providerInstanceId,
    hasActiveRun,
  });
  const contextUsage = selectProviderContextUsage(projection, {
    providerThreadId: active?.providerThreadId ?? latest?.providerThreadId ?? null,
    instanceId: summary.session.providerInstanceId,
  });
  const tokenUsage = selectLatestTokenUsage(projection);
  const backgroundSubagents = projectBackgroundSubagents(projection, { runs });
  for (const message of projection.messages ?? []) requireEnum(message?.role, MESSAGE_ROLES, "message role");
  const messages = (projection.messages ?? [])
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message) => ({
      id: message.id,
      role: message.role,
      text: message.text,
      streaming: message.streaming,
      turnId: message.runId ?? null,
      createdAt: message.createdAt,
      updatedAt: message.updatedAt,
    }));
  return {
    snapshotSequence: detail.snapshotSequence ?? null,
    thread: {
      ...summary,
      session: {
        ...summary.session,
        ...(providerSessionStatus !== null ? { providerSessionStatus } : {}),
        providerThreadStatus,
        providerProcessRunning,
      },
      ...(providerSessions !== null ? { providerSessions } : {}),
      providerThreads,
      ...(contextUsage ? { contextUsage } : {}),
      ...(tokenUsage ? { tokenUsage } : {}),
      backgroundSubagents,
      queuedRunIds,
      orchestrationProtocol: V2_PROTOCOL,
      lifecycleWorkPending: hasPendingWork(projection, runs),
      messages,
      activities: toolActivities(projection),
      latestTurn: latest ? { turnId: latest.id, state: latest.status, requestedAt: latest.requestedAt, completedAt: latest.completedAt ?? null } : null,
    },
  };
}

// ── Native turn result (upstream T3 v2, no patched turn-result route) ──────

const RUN_RESULT_STATE = { completed: "succeeded", failed: "failed", cancelled: "cancelled", interrupted: "cancelled", rolled_back: "cancelled" };
const EFFORT_OPTION_IDS = new Set(["reasoningEffort", "effort", "thought_level"]);
const SAFE_RESULT_ID = /^[A-Za-z0-9._:-]{1,128}$/;

// Upstream provider message ids can carry percent-escapes and exceed 128
// characters (Antigravity, 7 Nov 2026). The turn-result contract allows only
// safe ids, so an unsafe one is replaced by a stable digest of itself: the same
// T3 message always yields the same id, which keeps journal linking exact.
export function safeResultId(id) {
  if (typeof id !== "string" || id === "") return null;
  return SAFE_RESULT_ID.test(id) ? id : `t3v2-sha256:${createHash("sha256").update(id).digest("hex")}`;
}

/**
 * The run a user message belongs to. Its own run names it (run.userMessageId);
 * a message T3 steered into an active run has no run of its own and carries
 * that host run's id instead (dispatchSteerIntoRun sets message.runId).
 */
function runForMessage(runs, messages, messageId) {
  const own = runs.filter((run) => run.userMessageId === messageId);
  if (own.length > 1) throw new T3V2UnsupportedError("T3 V2 message is joined to more than one run");
  if (own.length === 1) return { run: own[0], steered: false };
  const row = messages.find((message) => message?.id === messageId);
  const host = row?.role === "user" && typeof row.runId === "string" ? runs.find((run) => run.id === row.runId) : undefined;
  return host && host.userMessageId !== messageId ? { run: host, steered: true } : { run: undefined, steered: false };
}

/**
 * Slice 2: how T3 placed a continue message. "turn" is a run of its own,
 * "queue" a run waiting behind active work, "steer" joined the active run
 * (track `activeRunId`, not a new run), "pending" accepted but not yet placed
 * (T3 may steer it once the run is ready, or queue it after a declined steer).
 */
export function nativeDeliveryAck(detail, { threadId, messageId }) {
  const projection = detail?.projection;
  if (!isRecord(projection?.thread) || projection.thread.id !== threadId) throw new T3V2UnsupportedError(`T3 V2 thread ${threadId} projection identity mismatch`);
  const runs = validatedRuns(projection);
  const { run, steered } = runForMessage(runs, Array.isArray(projection.messages) ? projection.messages : [], messageId);
  const active = runs.filter((candidate) => ACTIVE_RUN.has(candidate.status) && candidate.status !== "queued").at(-1);
  // Same id rule turn-result enforces: an id a caller cannot query is no id.
  const safeId = (id) => typeof id === "string" && SAFE_RESULT_ID.test(id) ? id : null;
  const activeRunId = safeId(active?.id);
  if (!run) return { accepted: true, deliveredAs: "pending", turnId: null, activeRunId };
  const turnId = safeId(run.id);
  if (steered) return { accepted: true, deliveredAs: "steer", turnId, activeRunId: turnId };
  return { accepted: true, deliveredAs: run.status === "queued" ? "queue" : "turn", turnId, activeRunId };
}

// How long a settled host run must stay without a follow-up run of the steered
// message before its result counts as the steer's. T3 re-sends a steer the
// provider never took (turn already completed, or steer declined) as the same
// messageId in a run of its own, right after the host run settles.
export const STEER_SETTLE_MS = 15_000;

/**
 * Whether a message steered into `run` is proven part of its answer:
 * "cancelled" (Stop dropped the unread steer), "unproven" (the provider has not
 * read it, or a follow-up run may still appear), or "delivered".
 */
function steerDelivery(projection, run, messageId, now) {
  const item = (Array.isArray(projection.turnItems) ? projection.turnItems : [])
    .filter((entry) => isRecord(entry) && entry.type === "user_message" && entry.messageId === messageId && entry.runId === run.id).at(-1);
  if (item?.status === "cancelled") return "cancelled";
  if (item !== undefined && item.status !== "completed") return "unproven";
  const ended = Date.parse(run.completedAt ?? run.updatedAt ?? "");
  return Number.isFinite(ended) && now - ended >= STEER_SETTLE_MS ? "delivered" : "unproven";
}

/**
 * KRA-10175: derive the talkTurnResult/v1 record from a V2 thread detail.
 * The join is exact: the client-generated messageId names the run
 * (run.userMessageId) and the output is that run's last settled assistant
 * message. There is no fallback to the latest run or thread state. Upstream
 * does not keep the command id on the run, so turnCommandId is echoed from the
 * caller's persisted receipt, never inferred.
 */
export function nativeTurnResult(detail, { threadId, messageId, turnCommandId }, { now = Date.now() } = {}) {
  const projection = detail?.projection;
  if (!isRecord(projection?.thread) || projection.thread.id !== threadId) throw new T3V2UnsupportedError(`T3 V2 thread ${threadId} projection identity mismatch`);
  const runs = validatedRuns(projection);
  const messages = Array.isArray(projection.messages) ? projection.messages : [];
  const backgroundSubagents = projectBackgroundSubagents(projection, { runs });
  const { run, steered } = runForMessage(runs, messages, messageId);
  // A steered message's answer is its host run's: same turnId and assistant message.
  const base = { threadId, messageId, turnCommandId, ...(steered ? { deliveredAs: "steer" } : {}) };
  const empty = { turnId: null, assistantMessageId: null, instanceId: null, model: null, effort: null, outputText: null };
  if (!run) return { ...base, ...empty, state: "pending", backgroundSubagents };
  const userRow = messages.find((message) => message?.id === messageId);
  if (userRow && (userRow.role !== "user" || (userRow.runId != null && userRow.runId !== run.id)))
    throw new T3V2UnsupportedError("T3 V2 message and run disagree");
  const selection = isRecord(run.modelSelection) ? run.modelSelection : {};
  const effortOption = Array.isArray(selection.options) ? selection.options.find((option) => EFFORT_OPTION_IDS.has(option?.id)) : undefined;
  const effort = typeof effortOption?.value === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(effortOption.value) ? effortOption.value : null;
  const identity = {
    // Run ids ("run:thread:<uuid>:ordinal:<n>") stay verbatim: interrupt matches them against the session.
    turnId: typeof run.id === "string" ? run.id : null,
    instanceId: typeof run.providerInstanceId === "string" ? run.providerInstanceId : (typeof selection.instanceId === "string" ? selection.instanceId : null),
    model: typeof selection.model === "string" ? selection.model : null,
    effort,
  };
  // The host run's fresh context is never proof for a message steered into it.
  const fresh = run.freshContext === true && !steered ? { freshProviderContext: true, nativeContextGeneration: turnCommandId } : {};
  const tokenUsage = selectLatestTokenUsage(projection, { run, runs });
  const contextUsage = selectProviderContextUsage(projection, {
    providerThreadId: run.providerThreadId ?? null,
    instanceId: identity.instanceId,
  });
  const usageFields = {
    ...(tokenUsage ? { tokenUsage } : {}),
    ...(contextUsage ? { contextUsage } : {}),
  };
  let state = RUN_RESULT_STATE[run.status] ?? "pending";
  // A host run's outcome is the steer's only once the steer is proven delivered.
  if (steered && state !== "pending") {
    const delivery = steerDelivery(projection, run, messageId, now);
    if (delivery !== "delivered") return { ...base, ...identity, assistantMessageId: null, outputText: null, state: delivery === "cancelled" ? "cancelled" : "pending", ...usageFields, backgroundSubagents };
  }
  const assistant = messages.filter((message) => message?.role === "assistant" && message.runId === run.id && message.streaming !== true && typeof message.text === "string").at(-1);
  if (state === "succeeded" && !assistant) {
    return { ...base, ...identity, assistantMessageId: null, outputText: null, state: "failed", error: "assistant output missing", ...fresh, ...usageFields, backgroundSubagents };
  }
  if (state === "succeeded") return { ...base, ...identity, assistantMessageId: safeResultId(assistant.id), outputText: assistant.text, state, ...fresh, ...usageFields, backgroundSubagents };
  const failure = state === "failed"
    ? (Array.isArray(projection.turnItems) ? projection.turnItems : []).filter((item) => item?.runId === run.id && item.type === "error").at(-1)
    : undefined;
  return {
    ...base, ...identity, assistantMessageId: null, outputText: null, state,
    ...(typeof failure?.failure?.message === "string" ? { error: failure.failure.message } : {}),
    ...(state === "pending" ? {} : fresh),
    ...usageFields,
    backgroundSubagents,
  };
}

/**
 * KRA-11298: derive durable proof that an Antigravity turn's fresh native
 * provider context was established by Tentacles' immediately preceding
 * synthetic warm-up run on the same T3 V2 thread. Fails closed unless the
 * immediately preceding run is a completed Antigravity run with
 * `freshContext === true` whose user message is the exact warm-up prompt,
 * and the target message was NOT steered into another run.
 */
export function nativeWarmupFreshProof(detail, { threadId, messageId, warmupPrompt }) {
  if (typeof warmupPrompt !== "string" || !warmupPrompt) return null;
  const projection = detail?.projection;
  if (!isRecord(projection?.thread) || projection.thread.id !== threadId) return null;
  const runs = validatedRuns(projection);
  const messages = Array.isArray(projection.messages) ? projection.messages : [];
  const { run, steered } = runForMessage(runs, messages, messageId);
  if (!run || steered) return null;
  const runInstance = typeof run.providerInstanceId === "string"
    ? run.providerInstanceId
    : (typeof run.modelSelection?.instanceId === "string" ? run.modelSelection.instanceId : null);
  if (runInstance !== "antigravity") return null;
  const idx = runs.findIndex((candidate) => candidate.id === run.id);
  if (idx <= 0) return null;
  const prev = runs[idx - 1];
  if (!isRecord(prev) || prev.freshContext !== true || prev.status !== "completed") return null;
  if (typeof prev.id !== "string" || !prev.id || !SAFE_RESULT_ID.test(prev.id)) return null;
  const prevInstance = typeof prev.providerInstanceId === "string"
    ? prev.providerInstanceId
    : (typeof prev.modelSelection?.instanceId === "string" ? prev.modelSelection.instanceId : null);
  if (prevInstance !== "antigravity") return null;
  const prevUser = messages.find((message) => message?.id === prev.userMessageId);
  if (!prevUser || prevUser.role !== "user" || prevUser.text !== warmupPrompt) return null;
  return Object.freeze({ warmupTurnId: prev.id, instanceId: "antigravity" });
}

// ── Live turn progress (talkTurnProgress/v1, ephemeral display-only lane) ──

const MAX_PROGRESS_TEXT_BYTES = 16 * 1024;
const MAX_PROGRESS_RECENT_STEPS = 30;
const PROGRESS_ACTIVE_STATUSES = new Set(["in_progress", "running", "pending", "starting", "queued", "streaming"]);

function tailUtf8(text, maxBytes) {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  // Skip UTF-8 continuation bytes (10xxxxxx) so slicing never splits a multibyte char.
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return { text: buf.subarray(start).toString("utf8"), truncated: true };
}

function progressItemDescriptor(item) {
  const active = PROGRESS_ACTIVE_STATUSES.has(item.status);
  const failed = item.status === "failed";
  const status = failed ? "failed" : active ? "running" : "completed";
  if (item.type === "command_execution") {
    return { kind: "command", status, label: failed ? "Command failed" : active ? "Running a command" : "Ran a command" };
  }
  if (item.type === "file_change") {
    return { kind: "file", status, label: failed ? "File edit failed" : active ? "Editing files" : "Edited files" };
  }
  if (item.type === "file_search") {
    return { kind: "file", status, label: failed ? "File search failed" : active ? "Searching files" : "Searched files" };
  }
  if (item.type === "web_search") {
    const results = Array.isArray(item.results) ? item.results : [];
    const pattern = Array.isArray(item.patterns) && typeof item.patterns[0] === "string" ? item.patterns[0].trim() : "";
    const fetched = (results.length > 0 && results.every((result) => isRecord(result) && result.snippet !== undefined && result.title === undefined))
      || /^https?:\/\//i.test(pattern);
    const label = fetched
      ? (failed ? "Reading a web page failed" : active ? "Reading a web page" : "Read a web page")
      : (failed ? "Web search failed" : active ? "Searching the web" : "Searched the web");
    return { kind: "web", status, label };
  }
  if (item.type === "dynamic_tool") {
    const qualified = typeof item.toolName === "string" ? /^mcp__(.+?)__(.+)$/i.exec(item.toolName) : null;
    const sourceKey = isRecord(item.toolSource) && typeof item.toolSource.key === "string" ? item.toolSource.key : "";
    if (qualified || sourceKey.startsWith("mcp:")) {
      const server = toolLabel(isRecord(item.toolSource) ? item.toolSource.name : null) ?? toolLabel(qualified?.[1]) ?? toolLabel(sourceKey.slice(4));
      let tool = toolLabel(qualified?.[2] ?? item.toolName);
      const keyServer = sourceKey.startsWith("mcp:") ? sourceKey.slice(4) : "";
      if (tool && keyServer && tool.toLowerCase().startsWith(`${keyServer.toLowerCase()}.`)) tool = toolLabel(tool.slice(keyServer.length + 1));
      if (tool) {
        const suffix = server ? ` (${server})` : "";
        return { kind: "tool", status, label: `${failed ? "Tool failed" : active ? "Using" : "Used"}: ${tool}${suffix}` };
      }
    }
    // Built-in lab tools: generic verb only; never item.title, input or output.
    return { kind: "tool", status, label: failed ? "Tool failed" : active ? "Using a tool" : "Used a tool" };
  }
  if (item.type === "subagent") {
    return { kind: "other", status, label: failed ? "Subagent failed" : active ? "Running a subagent" : "Subagent finished" };
  }
  if (item.type === "todo_list") {
    return { kind: "other", status, label: active ? "Updating plan" : "Updated plan" };
  }
  return null;
}

/**
 * Derive an ephemeral, display-only live progress snapshot (`talkTurnProgress/v1`)
 * from the already-fetched V2 thread detail. Zero extra T3 reads; never leaks user
 * policy envelopes or built-in tool inputs/outputs.
 */
export function nativeTurnProgress(detail, { threadId, messageId }) {
  const projection = detail?.projection;
  if (!isRecord(projection?.thread) || projection.thread.id !== threadId) return null;
  const runs = validatedRuns(projection);
  const messages = Array.isArray(projection.messages) ? projection.messages : [];
  let run;
  try { ({ run } = runForMessage(runs, messages, messageId)); } catch { return null; }
  if (!run) return null;
  const turnId = typeof run.id === "string" && SAFE_RESULT_ID.test(run.id) ? run.id : null;
  const assistantChunks = messages
    .filter((message) => message?.role === "assistant" && message.runId === run.id && typeof message.text === "string" && message.text.trim().length > 0)
    .map((message) => message.text);
  const joinedText = assistantChunks.join("\n\n");
  const bounded = tailUtf8(joinedText, MAX_PROGRESS_TEXT_BYTES);

  const byKind = { command: 0, file: 0, web: 0, tool: 0, other: 0 };
  let total = 0;
  let failed = 0;
  const recentSteps = [];
  let activeCurrent = null;
  let activeThought = null;
  let latestStep = null;

  for (const item of Array.isArray(projection.turnItems) ? projection.turnItems : []) {
    if (!isRecord(item) || item.runId !== run.id) continue;
    const at = [item.completedAt, item.updatedAt, item.startedAt, item.createdAt].find(
      (value) => typeof value === "string" && Number.isFinite(Date.parse(value)),
    ) ?? null;
    if (item.type === "reasoning" && PROGRESS_ACTIVE_STATUSES.has(item.status)) {
      activeThought = { label: "Thinking", since: at };
      continue;
    }
    if (item.type === "compaction" && PROGRESS_ACTIVE_STATUSES.has(item.status)) {
      activeThought = { label: "Compacting context", since: at };
      continue;
    }
    const desc = progressItemDescriptor(item);
    if (!desc) continue;
    total += 1;
    if (desc.status === "failed") failed += 1;
    byKind[desc.kind] = (byKind[desc.kind] ?? 0) + 1;
    const step = {
      id: typeof item.id === "string" ? safeResultId(item.id) ?? `step-${total}` : `step-${total}`,
      label: desc.label,
      kind: desc.kind,
      status: desc.status,
      ...(at ? { at } : {}),
    };
    recentSteps.push(step);
    latestStep = { label: desc.label, since: at };
    if (desc.status === "running") {
      activeCurrent = { label: desc.label, since: item.startedAt ?? at };
    }
  }

  const current = activeCurrent ?? activeThought ?? latestStep ?? (bounded.text ? { label: "Writing reply", since: null } : null);
  const updatedAt = [projection.updatedAt, run.updatedAt, run.startedAt, run.requestedAt].find(
    (value) => typeof value === "string" && Number.isFinite(Date.parse(value)),
  ) ?? new Date().toISOString();

  return {
    v: 1,
    turnId,
    text: bounded.text,
    textTruncated: bounded.truncated,
    steps: { total, failed, byKind },
    current,
    recentSteps: recentSteps.slice(-MAX_PROGRESS_RECENT_STEPS),
    updatedAt,
  };
}

// ── Background subagent telemetry (additive split-indicator contract) ──────

export const MAX_BACKGROUND_SUBAGENTS = 64;
export const MAX_BACKGROUND_SUBAGENT_SUMMARY_CHARS = 160;
const ACTIVE_SUBAGENT_STATUSES = new Set(["pending", "running", "waiting"]);
const SUBAGENT_ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const SUBAGENT_ANSI_CSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const SUBAGENT_CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/g;
const SUBAGENT_SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
  /\bgh[pousr]_[A-Za-z0-9_]{6,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{6,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{6,}/g,
  /\bglpat-[A-Za-z0-9_-]{6,}/g,
  /\bsk-[A-Za-z0-9_-]{6,}/g,
  /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_.-]+/g,
  /\b(?:password|passwd|pwd|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|session[_-]?key|secret[_-]?key)\s*=\s*[^\s,;'"`]+/gi,
];
const SUBAGENT_URL_USERINFO = /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi;

function truncateCodeUnits(text, maxChars) {
  if (text.length <= maxChars) return text;
  let end = maxChars - 1;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return `${text.slice(0, end).trimEnd()}…`;
}

/** Return a bounded single-line display summary (<= 160 chars), or null when empty. */
export function sanitizeSubagentSummary(raw) {
  if (typeof raw !== "string") return null;
  let cleaned = raw
    .replace(SUBAGENT_ANSI_OSC, "")
    .replace(SUBAGENT_ANSI_CSI, "")
    .replace(SUBAGENT_CONTROL_CHARS, " ")
    .replace(SUBAGENT_URL_USERINFO, "$1[redacted]@");
  for (const pattern of SUBAGENT_SECRET_PATTERNS) {
    cleaned = cleaned.replace(pattern, "[redacted]");
  }
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return truncateCodeUnits(cleaned, MAX_BACKGROUND_SUBAGENT_SUMMARY_CHARS);
}

function formatSubagentSummary(labels) {
  const unique = [];
  const seen = new Set();
  for (const label of labels) {
    const clean = sanitizeSubagentSummary(label);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    unique.push(clean);
  }
  if (unique.length === 0) return null;
  const maxListed = 3;
  const joined = unique.length <= maxListed
    ? unique.join(" · ")
    : `${unique.slice(0, maxListed).join(" · ")} · +${unique.length - maxListed} more`;
  return truncateCodeUnits(joined, MAX_BACKGROUND_SUBAGENT_SUMMARY_CHARS);
}

/** Defensive wire sanitizer for `{ activeCount, summary }` payloads. */
export function sanitizeBackgroundSubagentsPayload(raw) {
  if (!isRecord(raw)) return null;
  const count = raw.activeCount;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return null;
  const activeCount = Math.min(count, MAX_BACKGROUND_SUBAGENTS);
  if (activeCount === 0) return { activeCount: 0, summary: null };
  return { activeCount, summary: sanitizeSubagentSummary(raw.summary) };
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseTimestampMs(value) {
  if (typeof value !== "string" || value.length === 0) return -Infinity;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : -Infinity;
}

/**
 * Derive bounded background subagent activity (`{ activeCount, summary }`) from a
 * T3 V2 thread projection (`projection.subagents`, `projection.turnItems`, and
 * `pendingBackgroundTasks`). Always returns `{ activeCount: 0, summary: null }`
 * when no active subagents exist so Agent Jack clears stale counts immediately.
 * Never reads subagent `prompt` or `result` fields.
 */
export function projectBackgroundSubagents(projection, { runs } = {}) {
  if (!isRecord(projection)) return { activeCount: 0, summary: null };
  const runList = Array.isArray(runs)
    ? runs
    : (Array.isArray(projection.runs) ? projection.runs.filter(isRecord) : []);
  const rolledBack = new Set(
    runList.filter((run) => isRecord(run) && run.status === "rolled_back" && typeof run.id === "string").map((run) => run.id),
  );
  const sortedRuns = [...runList].sort((left, right) => (left?.ordinal ?? 0) - (right?.ordinal ?? 0));
  const latestRun = sortedRuns.at(-1);

  const entries = [];
  const activeAliases = new Map();
  const terminalPrimaryAliases = new Set();
  const terminalChildAliases = new Set();

  const registerEntry = (aliases, label, updatedAtMs) => {
    let existingIdx = null;
    for (const alias of aliases) {
      if (activeAliases.has(alias)) {
        existingIdx = activeAliases.get(alias);
        break;
      }
    }
    if (existingIdx !== null) {
      const entry = entries[existingIdx];
      for (const alias of aliases) activeAliases.set(alias, existingIdx);
      if (entry.label === null && label !== null) entry.label = label;
      if (updatedAtMs > entry.updatedAtMs) entry.updatedAtMs = updatedAtMs;
      return;
    }
    const idx = entries.length;
    entries.push({ label, updatedAtMs, order: idx });
    for (const alias of aliases) activeAliases.set(alias, idx);
  };

  const isSuppressedAsTerminal = (primaryAliases, childAliases) => {
    if (primaryAliases.some((alias) => terminalPrimaryAliases.has(alias))) return true;
    if (primaryAliases.length === 0 && childAliases.some((alias) => terminalChildAliases.has(alias))) return true;
    return false;
  };

  // 1. Authoritative V2 `projection.subagents`.
  const subagents = Array.isArray(projection.subagents) ? projection.subagents : [];
  const deferredTerminalPrimary = [];
  const deferredTerminalChild = [];
  for (const agent of subagents) {
    if (!isRecord(agent)) continue;
    const primaryAliases = [];
    const childAliases = [];
    const id = nonEmptyString(agent.id);
    if (id) primaryAliases.push(`subagent:${id}`);
    const nativeId = isRecord(agent.nativeTaskRef) ? nonEmptyString(agent.nativeTaskRef.nativeId) : null;
    if (nativeId) primaryAliases.push(`native:${nativeId}`);
    const childThreadId = nonEmptyString(agent.childThreadId);
    if (childThreadId) childAliases.push(`child:${childThreadId}`);

    if ((typeof agent.runId === "string" && rolledBack.has(agent.runId))
      || !ACTIVE_SUBAGENT_STATUSES.has(agent.status)) {
      deferredTerminalPrimary.push(...primaryAliases);
      deferredTerminalChild.push(...childAliases);
      continue;
    }
    const label = sanitizeSubagentSummary(agent.title) ?? sanitizeSubagentSummary(agent.progress);
    const updatedAtMs = Math.max(parseTimestampMs(agent.updatedAt), parseTimestampMs(agent.startedAt));
    registerEntry([...primaryAliases, ...childAliases], label, updatedAtMs);
  }
  for (const alias of deferredTerminalPrimary) {
    if (!activeAliases.has(alias)) terminalPrimaryAliases.add(alias);
  }
  for (const alias of deferredTerminalChild) {
    if (!activeAliases.has(alias)) terminalChildAliases.add(alias);
  }

  // 2. Active `projection.turnItems` (`type === "subagent"`), deduplicated against `projection.subagents`.
  const turnItems = Array.isArray(projection.turnItems) ? projection.turnItems : [];
  const deferredTurnItemTerminalPrimary = [];
  const deferredTurnItemTerminalChild = [];
  for (const item of turnItems) {
    if (!isRecord(item) || item.type !== "subagent") continue;
    const primaryAliases = [];
    const childAliases = [];
    const subagentId = nonEmptyString(item.subagentId);
    if (subagentId) primaryAliases.push(`subagent:${subagentId}`);
    const nativeId = isRecord(item.nativeItemRef) ? nonEmptyString(item.nativeItemRef.nativeId) : null;
    if (nativeId) primaryAliases.push(`native:${nativeId}`);
    const childThreadId = nonEmptyString(item.childThreadId);
    if (childThreadId) childAliases.push(`child:${childThreadId}`);
    if (primaryAliases.length === 0 && childAliases.length === 0) {
      const itemId = nonEmptyString(item.id);
      if (itemId) primaryAliases.push(`item:${itemId}`);
    }

    if ((typeof item.runId === "string" && rolledBack.has(item.runId))
      || !ACTIVE_SUBAGENT_STATUSES.has(item.status)) {
      deferredTurnItemTerminalPrimary.push(...primaryAliases);
      deferredTurnItemTerminalChild.push(...childAliases);
      continue;
    }
    if (isSuppressedAsTerminal(primaryAliases, childAliases)) continue;
    const label = sanitizeSubagentSummary(item.title) ?? sanitizeSubagentSummary(item.progress);
    const updatedAtMs = Math.max(parseTimestampMs(item.updatedAt), parseTimestampMs(item.startedAt));
    registerEntry([...primaryAliases, ...childAliases], label, updatedAtMs);
  }
  for (const alias of deferredTurnItemTerminalPrimary) {
    if (!activeAliases.has(alias)) terminalPrimaryAliases.add(alias);
  }
  for (const alias of deferredTurnItemTerminalChild) {
    if (!activeAliases.has(alias)) terminalChildAliases.add(alias);
  }

  // 3. Pending subagent background tasks on active providerThreads / thread (skipped if latest run rolled back).
  if (latestRun?.status !== "rolled_back") {
    const activeProviderThreadId = nonEmptyString(projection.thread?.activeProviderThreadId);
    const allProviderThreads = Array.isArray(projection.providerThreads) ? projection.providerThreads.filter(isRecord) : [];
    const providerThreads = activeProviderThreadId
      ? allProviderThreads.filter((provider) => provider.id === activeProviderThreadId)
      : allProviderThreads.filter((provider) => provider.status === undefined || LIVE_PROVIDER_THREAD_STATUS_SET.has(provider.status));
    const taskLists = [
      ...providerThreads.map((provider) => provider.pendingBackgroundTasks),
      projection.thread?.pendingBackgroundTasks,
    ];
    for (const tasks of taskLists) {
      if (!Array.isArray(tasks)) continue;
      for (const task of tasks) {
        if (!isRecord(task) || task.kind !== "subagent") continue;
        const primaryAliases = [];
        const childAliases = [];
        const taskId = nonEmptyString(task.taskId);
        if (taskId) {
          primaryAliases.push(`subagent:${taskId}`);
          primaryAliases.push(`native:${taskId}`);
        }
        const childThreadId = nonEmptyString(task.childThreadId);
        if (childThreadId) childAliases.push(`child:${childThreadId}`);
        if (isSuppressedAsTerminal(primaryAliases, childAliases)) continue;
        const label = sanitizeSubagentSummary(task.description);
        registerEntry([...primaryAliases, ...childAliases], label, -Infinity);
      }
    }
  }

  if (entries.length === 0) {
    return { activeCount: 0, summary: null };
  }
  const activeCount = Math.min(entries.length, MAX_BACKGROUND_SUBAGENTS);
  const ordered = [...entries].sort((left, right) => {
    if (right.updatedAtMs !== left.updatedAtMs) return right.updatedAtMs - left.updatedAtMs;
    return left.order - right.order;
  });
  const summary = formatSubagentSummary(ordered.map((entry) => entry.label).filter(Boolean));
  return { activeCount, summary };
}

/**
 * Derive optional background subagent telemetry from a T3 V2 shell thread summary
 * (`runningSubagentCount` / `pendingBackgroundTasks`). Returns `null` when the shell
 * payload does not provide an authoritative count and has no active subagent tasks
 * (preventing false `0` clears when `runningSubagentCount` is omitted during active runs).
 */
export function projectShellBackgroundSubagents(shellThread) {
  if (!isRecord(shellThread)) return null;
  const hasCount = typeof shellThread.runningSubagentCount === "number"
    && Number.isInteger(shellThread.runningSubagentCount)
    && shellThread.runningSubagentCount >= 0;
  const subagentTasks = Array.isArray(shellThread.pendingBackgroundTasks)
    ? shellThread.pendingBackgroundTasks.filter((task) => isRecord(task) && task.kind === "subagent")
    : [];
  if (!hasCount && subagentTasks.length === 0) return null;
  const activeCount = Math.min(
    MAX_BACKGROUND_SUBAGENTS,
    Math.max(hasCount ? shellThread.runningSubagentCount : 0, subagentTasks.length),
  );
  if (activeCount <= 0) return { activeCount: 0, summary: null };
  const summary = formatSubagentSummary(subagentTasks.map((task) => task.description).filter(Boolean));
  return { activeCount, summary };
}
