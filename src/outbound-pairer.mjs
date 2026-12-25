import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ensureLocalTalkWorkspace,
  isAllowedRemoteWorkspace,
  REMOTE_WORKSPACE_REFUSAL,
} from "./local-talk-workspace.mjs";
import { BOT_CONNECTOR_REFUSALS } from "./bot-connector-refusals.mjs";
import { admitBotConnectors, BOT_CONNECTOR_CAPABILITIES, BOT_CONNECTOR_PARAM_KEYS, botConnectorProviders, checkBotConnectorPaths, checkCodexAncestorLayers, codexHomeAllowed, checkCodexLaunchArgs, checkCodexServerNames, codexOuterFiles, commitCodexTrust, readT3ServiceEnv, connectorsNeedRestart, GROK_TRUST_MARKER, grokHomeFor, JACK_SERVER_NAME, planGrokTrust, planGrokUntrust, pinnedJackOrigin, planCodexTrust, requireBotWorkspace, writeBotConnectors, writePrivate } from "./bot-connectors.mjs";
import { privateModeOk } from "./platform.mjs";
import { threadEvents, threadArtifact, readThreadJournal } from "./thread-events.mjs";
import { getSubstrateCaps, listSubstrateCaps } from "./harness-surface.mjs";
import { buildTrajectoryFromEvents } from "./harness-trajectory.mjs";
import { materialiseHarness } from "./harness-materialise.mjs";
import { executeHarnessProbe } from "./harness-probe-exec.mjs";
import { refusalOf } from "./refusal-codes.mjs";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { continueThread, doctor, labVersion, liveModelSelection, originate, originateLookup, probeTalkCapabilities } from "./bridge.mjs";
import { requireFreshFlags, requireFreshProviderContext } from "./fresh-provider-context.mjs";
import { observe, REPORT_MODEL_LABEL, threadReportFailure, threadReportStatus, threadSessionStop } from "./orchestrate.mjs";
import { classifyFailure, failure } from "./failure-codes.mjs";
import { PluginInventoryCache } from "./plugin-inventory.mjs";
import { antigravityWarmupSelection, requireContinueSelection, resolveModelSelection } from "./model-selection.mjs";
import { readBoundedWebSocketData, readOrchestrationSnapshot, requireFullThreadId, T3AuthError } from "./t3-client.mjs";
import { hasAuthoritativeLiveProviderSession, isV2Thread, nativeTurnProgress, nativeTurnResult, nativeWarmupFreshProof, projectBackgroundSubagents, providerProcessState, sanitizeBackgroundSubagentsPayload, sanitizeTokenUsage, threadDetailToV1, V2_PROTOCOL } from "./t3-v2.mjs";
import {
  acquirePairStateLock,
  DEFAULT_PAIR_STATE_FILE,
  writePairPresence,
} from "./pair-state.mjs";
import { boundDoctorInventories, withoutDoctorInventories } from "./inventory-budget.mjs";
import { ANTIGRAVITY_WARMUP_PROMPT, antigravityContinueWarmupIds, antigravityModelAlias, antigravityRealTurnIds, antigravityWarmupKey } from "./antigravity.mjs";
import { defaultAdoptedThreadsFile, isAdoptedThread } from "./adopted-threads.mjs";
import { createAntigravityMcpProxy } from "./antigravity-mcp-proxy.mjs";
import { createThreadLock, requireInterruptParams, TurnInterrupter } from "./turn-interrupt.mjs";
import { boundForPublish, MAX_PUBLISH_BYTES } from "./capabilities.mjs";

export { ANTIGRAVITY_WARMUP_PROMPT };
export const PAIR_PROTOCOL_VERSION = 1;
export const SPHERE_PRODUCT_ID = "agentjack-desktop";
export const SPHERE_ABILITY = "desktop.use";
// Sphere rejects a pair.bind whose rpc advert names a method it does not know
// (jack_pairing.py _valid_rpc_capabilities), so a new method needs a Sphere
// release first. Additive data rides an existing answer (KRA-7369).
export const REMOTE_RPC_METHODS = Object.freeze(["seats", "originate", "continue", "doctor-status", "turn-result", "thread-events", "thread-artifact"]);
export const HARNESS_RPC_METHODS = Object.freeze(["harness-surface", "harness-trajectory", "harness-materialise", "harness-probe"]);
// Opt-in like interrupt: advertised only once Sphere knows the method.
export const ORIGINATE_LOOKUP_RPC_METHOD = "originate-lookup";
export const THREAD_SHELL_RPC_METHOD = "thread-shell";

const offerSecrets = new WeakMap();
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_FRESH_WARMUP_RECEIPTS = 256;
const MAX_FRESH_WARMUP_RECEIPTS_BYTES = 256 * 1024;
const MAX_SCOPED_THREAD_WORKSPACES = 2048;
const MAX_UNRESOLVED_WARMUPS = 256;
const MAX_DISPATCHED_CONTINUES = 512;
const MAX_PENDING_TURN_IDENTITIES = 256;
const MAX_TURN_GENERATIONS = 512;
const DEFAULT_ANTIGRAVITY_IDLE_TTL_MS = 90_000;
const DEFAULT_ANTIGRAVITY_DISCOVERY_WAIT_MS = 4_000;
const DEFAULT_ANTIGRAVITY_TOOLS_SETTLE_MS = 50;
// With the default 24 s warm-up timeout this ends a warm-up wait at 28.5 s, below Sphere's 30 s relay timeout.
const MAX_WARMUP_LATE_GRACE_MS = 4_500;
const WARMUP_SELECTION_RESTORE_MS = 750;
// KRA-12101: a warm-up is always among the newest user turns, so its reads never need full history.
const WARMUP_MAX_USER_TURNS = 4;
const REPLAY_CHECK_MAX_USER_TURNS = 10;
const FRESH_TURN_BUSY_REFUSAL = "Thread already has an active turn; wait for it to finish or stop it before starting a fresh turn";
const UNRESOLVED_WARMUP_REFUSAL = "Previous Antigravity session warm-up is still active; wait for it to finish or stop it before starting another turn";
const ANTIGRAVITY_WARMUP_FAILED_REFUSAL = "Antigravity session warm-up failed; try again";
const ANTIGRAVITY_DISCOVERY_MISSING_REFUSAL = "Antigravity Jack tools were not discovered during warm-up; try again";

function digestMessage(text) {
  return createHash("sha256").update(typeof text === "string" ? text : "").digest("hex");
}

function dispatchedContinueKey(threadId, messageId) {
  if (typeof threadId !== "string" || !threadId || typeof messageId !== "string" || !messageId) return null;
  return `${threadId}\0${messageId}`;
}

function givenSelection({ model, options, budget }) {
  return {
    ...(model !== undefined ? { model } : {}),
    ...(options !== undefined ? { options } : {}),
    ...(budget !== undefined ? { budget } : {}),
  };
}

function threadHasActiveTurn(thread) {
  const session = thread?.session;
  if (!isRecord(session)) return false;
  return session.activeTurnId != null || ["starting", "running"].includes(session.status);
}

function threadBusyError(message) {
  const error = new Error(message);
  error.failure = failure("session_busy");
  return error;
}

export function defaultFreshWarmupReceiptsFile(home = os.homedir()) {
  return path.join(home, ".tentacles", "fresh-antigravity-warmup-receipts.json");
}

function validWarmupReceiptEntry(key, proof) {
  if (typeof key !== "string" || key.length === 0 || key.length > 512) return null;
  const parts = key.split("\0");
  if (parts.length !== 3 || parts.some((part) => !part)) return null;
  if (!isRecord(proof) || proof.instanceId !== "antigravity") return null;
  if (typeof proof.warmupTurnId !== "string" || !proof.warmupTurnId || !SAFE_ID.test(proof.warmupTurnId)) {
    return null;
  }
  const warmupTurnCommandId = typeof proof.warmupTurnCommandId === "string"
    && proof.warmupTurnCommandId.length > 0 && proof.warmupTurnCommandId.length <= 128
    ? proof.warmupTurnCommandId
    : null;
  return Object.freeze({
    ...(warmupTurnCommandId ? { warmupTurnCommandId } : {}),
    warmupTurnId: proof.warmupTurnId,
    instanceId: "antigravity",
  });
}

function readFreshWarmupReceiptsFile(file) {
  const receipts = new Map();
  if (typeof file !== "string" || !file) return receipts;
  let descriptor;
  try {
    const linkStat = fs.lstatSync(file);
    if (linkStat.isSymbolicLink() || !linkStat.isFile()) return receipts;
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size < 2 || stat.size > MAX_FRESH_WARMUP_RECEIPTS_BYTES) return receipts;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return receipts;
    if (!privateModeOk(stat.mode)) return receipts;
    const parsed = JSON.parse(fs.readFileSync(descriptor, "utf8"));
    if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.entries)) return receipts;
    for (const pair of parsed.entries) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const valid = validWarmupReceiptEntry(pair[0], pair[1]);
      if (!valid) continue;
      if (receipts.has(pair[0])) receipts.delete(pair[0]);
      receipts.set(pair[0], valid);
      while (receipts.size > MAX_FRESH_WARMUP_RECEIPTS) {
        const oldestKey = receipts.keys().next().value;
        if (oldestKey === undefined) break;
        receipts.delete(oldestKey);
      }
    }
  } catch {
    return new Map();
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* ignore */ }
    }
  }
  return receipts;
}

function persistFreshWarmupReceipt(file, key, proof) {
  if (typeof file !== "string" || !file) return;
  const valid = validWarmupReceiptEntry(key, proof);
  if (!valid) return;
  const dir = path.dirname(file);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dirStat = fs.lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
    if (typeof process.getuid === "function" && dirStat.uid !== process.getuid()) return;
    const merged = readFreshWarmupReceiptsFile(file);
    if (merged.has(key)) merged.delete(key);
    merged.set(key, valid);
    while (merged.size > MAX_FRESH_WARMUP_RECEIPTS) {
      const oldestKey = merged.keys().next().value;
      if (oldestKey === undefined) break;
      merged.delete(oldestKey);
    }
    const payload = JSON.stringify({ version: 1, entries: [...merged.entries()] });
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    let fd;
    try {
      fd = fs.openSync(
        tmp,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0),
        0o600,
      );
      fs.writeFileSync(fd, payload, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tmp, file);
    } catch {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  } catch {
    // Best-effort durable backing; RAM map and T3 V2 projection fallback remain intact.
  }
}

function freshWarmupReceiptKey(threadId, messageId, turnCommandId) {
  if (typeof threadId !== "string" || !threadId
    || typeof messageId !== "string" || !messageId
    || typeof turnCommandId !== "string" || !turnCommandId) {
    return null;
  }
  return `${threadId}\0${messageId}\0${turnCommandId}`;
}
const ORIGINATE_PARAM_KEYS = new Set([
  "workspace", "title", "message", "instanceId", "model", "options", "budget", "runtimeMode", "idempotencyKey", "freshProviderContext", "fixedTitle", ...BOT_CONNECTOR_PARAM_KEYS,
]);
const CONTINUE_PARAM_KEYS = new Set([
  "threadId", "message", "instanceId", "model", "options", "budget", "runtimeMode", "turnCommandId", "messageId", "freshProviderContext", "deliveryIntent", ...BOT_CONNECTOR_PARAM_KEYS,
]);

// `<decided_at>\n<Grok home>\n` (older markers: the first line only); anything else is no marker.
function readGrokMarker(file) {
  try {
    const found = fs.lstatSync(file).isFile() && /^(\d{1,15})\n?(?:(\/[^\n]+)\n)?$/.exec(fs.readFileSync(file, "utf8"));
    return found ? { decidedAt: found[1], home: found[2] ? path.resolve(found[2]) : undefined } : null;
  } catch { return null; }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireRecord(value, label) {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  return value;
}

function requireSafeId(value, label) {
  if (typeof value !== "string" || !SAFE_ID.test(value)) throw new Error(`${label} must be a safe identifier`);
  return value;
}

function requireMachineId(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) {
    throw new Error("--machine-id must be a 1-256 character Sphere machine_id");
  }
  return value;
}

function requireRelayEndpoint(value) {
  const endpoint = new URL(value);
  if (endpoint.protocol !== "wss:") throw new Error("Pair relay endpoint must use wss");
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("Pair relay endpoint must not contain credentials, query, or fragment");
  }
  return endpoint.toString();
}

function readOwnerOnlyFile(file, maxBytes) {
  const linkStat = fs.lstatSync(file);
  if (linkStat.isSymbolicLink()) throw new Error("Pair offer must not be a symlink");
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) throw new Error("Pair offer must be a regular file");
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      throw new Error("Pair offer must be owned by the current user");
    }
    if (!privateModeOk(stat.mode)) throw new Error("Pair offer must have mode 0600");
    if (stat.size < 1 || stat.size > maxBytes) throw new Error(`Pair offer must be between 1 and ${maxBytes} bytes`);
    return {
      text: fs.readFileSync(descriptor, "utf8"),
      identity: { dev: stat.dev, ino: stat.ino },
    };
  } finally {
    fs.closeSync(descriptor);
  }
}

export function readPairOffer(file, { now = Date.now() } = {}) {
  const { text, identity } = readOwnerOnlyFile(file, 64 * 1024);
  let parsed;
  try { parsed = JSON.parse(text); }
  catch { throw new Error("Pair offer is not valid JSON"); }
  requireRecord(parsed, "Pair offer");
  if (parsed.version !== PAIR_PROTOCOL_VERSION) throw new Error("Unsupported pair offer version");
  const endpoint = requireRelayEndpoint(parsed.endpoint);
  if (typeof parsed.pairToken !== "string" || !/^[^\s\u0000-\u001f\u007f]{16,16384}$/.test(parsed.pairToken)) {
    throw new Error("Pair offer contains an invalid pair token");
  }
  const expiresAtMs = Date.parse(parsed.expiresAt);
  if (typeof parsed.expiresAt !== "string" || !Number.isFinite(expiresAtMs)
    || new Date(expiresAtMs).toISOString() !== parsed.expiresAt) {
    throw new Error("Pair offer expiresAt must be a canonical ISO timestamp");
  }
  // KRA-10862 (B3 P1-1 on #99): the owner's Agent Jack names its own origin when it
  // writes the offer. Absent (an older Agent Jack) means no Jack tools, never "any host".
  if (parsed.jackOrigin !== undefined && pinnedJackOrigin(parsed.jackOrigin) === null) {
    throw new Error("Pair offer jackOrigin must be a canonical https origin");
  }
  const offer = Object.freeze({
    version: PAIR_PROTOCOL_VERSION,
    endpoint,
    jackOrigin: pinnedJackOrigin(parsed.jackOrigin),
    expiresAt: new Date(expiresAtMs).toISOString(),
    expired: expiresAtMs <= now,
    sourceFile: file,
    sourceIdentity: identity,
  });
  offerSecrets.set(offer, parsed.pairToken);
  return offer;
}

function consumePairOffer(offer) {
  const current = fs.lstatSync(offer.sourceFile);
  if (current.isSymbolicLink() || !current.isFile()
    || current.dev !== offer.sourceIdentity.dev || current.ino !== offer.sourceIdentity.ino) {
    throw new Error("Pair offer changed before one-shot consumption");
  }
  fs.unlinkSync(offer.sourceFile);
}

function fullAccessParams(params, label, allowedKeys) {
  const input = requireRecord(params ?? {}, `${label} params`);
  const unknown = Object.keys(input).find((key) => !allowedKeys.has(key));
  if (unknown) throw new Error(`${label} does not accept remote parameter ${unknown}`);
  if (input.runtimeMode !== undefined && input.runtimeMode !== "full-access") {
    throw new Error(`${label} requires runtimeMode full-access`);
  }
  return { ...input, runtimeMode: "full-access" };
}

const EFFORT_PIN = /^[A-Za-z][A-Za-z0-9-]{0,31}$/;

function canonicalIso(value) {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString() === value ? value : null;
}

function pairedThreadLastActivity(thread) {
  const stamps = [];
  for (const value of [thread.lastActivity, thread.updatedAt]) {
    const stamp = canonicalIso(value);
    if (stamp) stamps.push(stamp);
  }
  if (Array.isArray(thread.activities)) {
    for (const activity of thread.activities) {
      if (!isRecord(activity)) continue;
      const created = canonicalIso(activity.createdAt);
      if (created) stamps.push(created);
    }
  }
  stamps.sort();
  return stamps.at(-1) ?? null;
}

const OMIT_REPORT = Symbol("omit-report");
const EFFORT_KEYS = ["budget", "effort", "reasoningEffort", "thought_level"];

function effortRawRefused(raw) {
  if (typeof raw !== "string") return true;
  if (raw.toLowerCase().includes("xhigh")) return true;
  return !EFFORT_PIN.test(raw);
}

function pairedThreadEffort(thread) {
  const selection = isRecord(thread.modelSelection) ? thread.modelSelection : {};
  const options = Array.isArray(selection.options) ? selection.options : [];
  const raws = [];
  for (const option of options) {
    if (!isRecord(option)) continue;
    if (!EFFORT_KEYS.includes(option.id)) continue;
    if (option.value !== undefined && option.value !== null) raws.push(option.value);
  }
  for (const key of EFFORT_KEYS) {
    if (selection[key] !== undefined && selection[key] !== null) raws.push(selection[key]);
  }
  if (raws.some(effortRawRefused)) return OMIT_REPORT;
  return raws.find((raw) => typeof raw === "string" && EFFORT_PIN.test(raw)) ?? null;
}

function pairedThreadModel(thread) {
  const selection = isRecord(thread.modelSelection) ? thread.modelSelection : {};
  return typeof selection.model === "string" && REPORT_MODEL_LABEL.test(selection.model) ? selection.model : null;
}

function pairedThreadSummary(status, model, effort) {
  const modelLabel = model ?? "model unset";
  const effortLabel = effort ? `effort ${effort}` : "effort unset";
  return `${status}. ${modelLabel}, ${effortLabel}.`;
}

function pairedThreadReport(thread) {
  const status = threadReportStatus(thread);
  if (status == null) return null;
  const effort = pairedThreadEffort(thread);
  if (effort === OMIT_REPORT) return null;
  return {
    status,
    lastActivity: pairedThreadLastActivity(thread),
    summary: pairedThreadSummary(status, pairedThreadModel(thread), effort),
    effort,
    ...(threadReportFailure(thread) ?? {}),
  };
}

function remoteSeatsProjection(observed) {
  requireRecord(observed, "Observed Tentacles state");
  const activeTurns = Array.isArray(observed.activeTurns)
    ? observed.activeTurns
      .filter(isRecord)
      .map((turn) => ({
        ...(typeof turn.threadId === "string" ? { threadId: turn.threadId } : {}),
        ...(typeof turn.providerInstanceId === "string" ? { providerInstanceId: turn.providerInstanceId } : {}),
      }))
    : [];
  const threads = Array.isArray(observed.threads)
    ? observed.threads
      .filter(isRecord)
      .map((thread) => {
        const report = pairedThreadReport(thread);
        return {
          ...(typeof thread.id === "string" ? { id: thread.id } : {}),
          ...(typeof thread.projectId === "string" ? { projectId: thread.projectId } : {}),
          ...(report ? { report } : {}),
        };
      })
    : [];
  return { activeTurns, threads };
}

/**
 * Shared KRA-10940 helper: resolves a thread's workspace folder (worktreePath
 * when set, else the owning project's workspaceRoot). Returns null when
 * unresolvable so callers fail closed.
 */
export async function resolveThreadWorkspace(client, thread, projectsById = null) {
  if (!isRecord(thread)) return null;
  if (typeof thread.worktreePath === "string" && thread.worktreePath !== "") {
    return thread.worktreePath;
  }
  if (typeof thread.projectId !== "string" || thread.projectId === "") return null;
  if (projectsById instanceof Map) {
    const root = projectsById.get(thread.projectId);
    return typeof root === "string" && root !== "" ? root : null;
  }
  if (!client || (typeof client.snapshot !== "function" && typeof client.shell !== "function")) return null;
  const snapshot = await readOrchestrationSnapshot(client);
  const project = (Array.isArray(snapshot?.projects) ? snapshot.projects : [])
    .find((entry) => isRecord(entry) && entry.id === thread.projectId);
  return typeof project?.workspaceRoot === "string" && project.workspaceRoot !== "" ? project.workspaceRoot : null;
}

function projectRootsMap(projects) {
  const map = new Map();
  if (!Array.isArray(projects)) return map;
  for (const project of projects) {
    if (isRecord(project) && typeof project.id === "string" && typeof project.workspaceRoot === "string" && project.workspaceRoot !== "") {
      map.set(project.id, project.workspaceRoot);
    }
  }
  return map;
}

export class LoopbackRuntimeAdapter {
  constructor({
    client,
    pairStateFile = DEFAULT_PAIR_STATE_FILE,
    observeImpl = observe,
    originateImpl = originate,
    originateLookupImpl = originateLookup,
    prepareTalkWorkspaceImpl = ensureLocalTalkWorkspace,
    allowedWorkspaces = [],
    allowedHarnessRoots = [],
    probeRootDir = null,
    runProbeTurnImpl = null,
    probeAllowedEnvKeys = [],
    probeBaseEnv,
    adoptedThreadsFile,
    warmupReceiptsFile,
    workspaceHome,
    workspacePlatform,
    t3Home,
    refreshDirectory,
    continueImpl = continueThread,
    doctorImpl = doctor,
    pluginInventory = new PluginInventoryCache(),
    threadEventsImpl = threadEvents,
    threadEventsDirectory,
    interruptOptions = {},
    capabilityCache = null,
    frameBytes = DEFAULT_MAX_FRAME_BYTES,
    codexFiles = codexOuterFiles(),
    antigravityProxy = createAntigravityMcpProxy(),
    antigravityWarmupTimeoutMs = 24_000,
    antigravityWarmupPollMs = 500,
    antigravityIdleTtlMs = DEFAULT_ANTIGRAVITY_IDLE_TTL_MS,
    antigravityDiscoveryWaitMs = DEFAULT_ANTIGRAVITY_DISCOVERY_WAIT_MS,
    antigravityToolsSettleMs = DEFAULT_ANTIGRAVITY_TOOLS_SETTLE_MS,
    requireAntigravityMcpDiscovery = true,
    projectRootsTtlMs = 300_000,
    now = Date.now,
  }) {
    if (!client) throw new Error("Loopback runtime requires a T3 client");
    this.client = client;
    this.pairStateFile = pairStateFile;
    this.observeImpl = observeImpl;
    this.originateImpl = originateImpl;
    this.originateLookupImpl = originateLookupImpl;
    this.prepareTalkWorkspaceImpl = prepareTalkWorkspaceImpl;
    // Owner-configured local allowlist (empty by default; never read from RPC params).
    this.allowedWorkspaces = Object.freeze(Array.isArray(allowedWorkspaces) ? [...allowedWorkspaces] : []);
    this.allowedHarnessRoots = Object.freeze(Array.isArray(allowedHarnessRoots) ? [...allowedHarnessRoots] : []);
    // Owner-configured opt-in isolated probe execution settings (disabled by default; never read from RPC params).
    this.probeRootDir = typeof probeRootDir === "string" && probeRootDir.length > 0 ? probeRootDir : null;
    this.runProbeTurnImpl = typeof runProbeTurnImpl === "function" ? runProbeTurnImpl : null;
    this.probeAllowedEnvKeys = Object.freeze(
      Array.isArray(probeAllowedEnvKeys)
        ? probeAllowedEnvKeys.map((key) => {
          if (typeof key !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) {
            throw new Error(`Invalid probeAllowedEnvKeys entry: ${String(key)}`);
          }
          return key;
        })
        : [],
    );
    this.probeBaseEnv = probeBaseEnv;
    // Local owner-only per-thread adoption grant file (never writable by remote RPC).
    this.adoptedThreadsFile = adoptedThreadsFile ?? defaultAdoptedThreadsFile(workspaceHome);
    // Durable owner-only backing file for verified Antigravity fresh-context warm-up receipts
    // so mid-turn pairer restarts never discard a completed long-running turn (KRA-11298).
    this.warmupReceiptsFile = warmupReceiptsFile === undefined
      ? defaultFreshWarmupReceiptsFile(workspaceHome)
      : warmupReceiptsFile;
    this.workspaceHome = workspaceHome;
    this.workspacePlatform = workspacePlatform;
    this.t3Home = t3Home;
    this.refreshDirectory = refreshDirectory;
    // Set by the pairer from the owner's pair offer; null admits no Jack-hosted entry.
    this.jackOrigin = null;
    // Set by the pairer: a local-only heal outcome line, never relayed.
    this.onLabHeal = null;
    this.continueImpl = continueImpl;
    this.doctorImpl = doctorImpl;
    this.pluginInventory = pluginInventory;
    this.threadEventsImpl = threadEventsImpl;
    this.threadEventsDirectory = threadEventsDirectory;
    this.capabilityCache = capabilityCache;
    this.frameBytes = frameBytes;
    this.codexFiles = codexFiles;
    this.antigravityProxy = antigravityProxy;
    this.antigravityWarmupTimeoutMs = antigravityWarmupTimeoutMs;
    this.antigravityWarmupPollMs = antigravityWarmupPollMs;
    this.antigravityIdleTtlMs = antigravityIdleTtlMs;
    this.antigravityDiscoveryWaitMs = antigravityDiscoveryWaitMs;
    this.antigravityToolsSettleMs = antigravityToolsSettleMs;
    this.requireAntigravityMcpDiscovery = requireAntigravityMcpDiscovery !== false;
    this.projectRootsTtlMs = projectRootsTtlMs;
    this.now = now;
    // Short-TTL projectId -> workspaceRoot cache + single-flight shell refresh so
    // turn-result / thread-events polling never repeats multi-second /shell reads.
    // Workspace allowlist policy is still checked fresh on every RPC.
    this.projectRootsCache = new Map();
    this.projectRootsRefresh = null;
    // Bounded LRU map of threadId -> workspace for confirmed in-scope threads so
    // repeated scope-only checks (thread-artifact, harness-trajectory, interrupt,
    // custom threadEventsImpl) avoid re-downloading large full-thread JSON payloads.
    // Every cache hit still re-verifies isWorkspaceAllowed / isThreadAdopted fresh.
    this.scopedThreadWorkspaces = new Map();
    this.inFlightTurnResults = new Map();
    // Tracks threadIds whose live antigravity acp session has already completed Turn 1
    // with `.agents/plugins/jack-tools` configured, so warm-up runs once per cold session.
    this.warmAntigravityThreads = new Set();
    this.warmAntigravityMeta = new Map();
    // Active warm-up records per threadId with target turn identity so user Stop
    // only cancels the matching turn's warm-up (P1-24).
    this.activeWarmups = new Map();
    // Bounded LRU map of `${threadId}\0${messageId}\0${turnCommandId}` -> { workspace, generation }
    // so Stop and turn exit revoke the exact Antigravity proxy generation (P0-6).
    this.turnGenerations = new Map();
    // Bounded FIFO map of threadId -> { threadId, messageId, turnCommandId } for timed-out
    // warm-ups whose interrupt did not confirm terminal; resolved under withThreadLock before
    // the next continue() on that thread.
    this.unresolvedWarmups = new Map();
    // Bounded FIFO map of verified T3 fresh-context receipts from synthetic Antigravity
    // warm-up turns, keyed by `${threadId}\0${messageId}\0${turnCommandId}` of the real turn.
    this.freshAntigravityWarmupReceipts = new Map();
    // Bounded LRU map of recently dispatched continues (`${threadId}\0${messageId}`) so
    // same-process retries preserve idempotency without downloading full thread history.
    this.dispatchedContinues = new Map();
    // Bounded LRU map of pending native-V2 turn identities (`${threadId}\0${messageId}\0${turnCommandId}`)
    // so non-progress polls check lightweight shell while the exact run is still active.
    this.pendingTurnIdentities = new Map();
    this.withThreadLock = createThreadLock();
    this.interrupter = new TurnInterrupter({
      readTurnResult: (tuple, options) => this.turnResult(tuple, options),
      readThread: (threadId) => this.client.thread(threadId),
      readThreadBounded: typeof this.client?.threadDetailBounded === "function"
        ? (threadId, options) => this.client.threadDetailBounded(threadId, options)
        : null,
      dispatch: (command) => this.client.dispatch(command),
      forceStopThread: typeof this.client?.forceStopThread === "function"
        ? (threadId, options) => this.client.forceStopThread(threadId, options)
        : null,
      withThreadLock: this.withThreadLock,
      assertThreadInScope: (threadId) => this.requireCachedThreadInScope(threadId),
      isQueuedRun: (threadId, turnId, detail) => this.isQueuedRunOnThread(threadId, turnId, detail),
      ...interruptOptions,
    });
  }

  async close() {
    await this.antigravityProxy?.close?.();
  }

  isWorkspaceAllowed(workspace) {
    return isAllowedRemoteWorkspace(workspace, {
      ...(this.workspaceHome !== undefined ? { home: this.workspaceHome } : {}),
      ...(this.workspacePlatform !== undefined ? { platform: this.workspacePlatform } : {}),
      allowedWorkspaces: this.allowedWorkspaces,
    });
  }

  isThreadAdopted(threadId, workspace) {
    return isAdoptedThread(threadId, workspace, { file: this.adoptedThreadsFile });
  }

  rememberProjectRoots(projects) {
    if (!Array.isArray(projects) || this.projectRootsTtlMs <= 0) return;
    const expiresAt = this.now() + this.projectRootsTtlMs;
    for (const project of projects) {
      if (isRecord(project) && typeof project.id === "string" && typeof project.workspaceRoot === "string" && project.workspaceRoot !== "") {
        this.projectRootsCache.set(project.id, { root: project.workspaceRoot, expiresAt });
      }
    }
  }

  async resolveProjectRoot(projectId) {
    if (typeof projectId !== "string" || projectId === "") return null;
    const cached = this.projectRootsCache.get(projectId);
    if (cached && cached.expiresAt > this.now()) return cached.root;
    if (!this.client || (typeof this.client.cachedShell !== "function" && typeof this.client.snapshot !== "function" && typeof this.client.shell !== "function")) return null;
    if (!this.projectRootsRefresh) {
      this.projectRootsRefresh = Promise.resolve()
        .then(() => (typeof this.client.cachedShell === "function" && this.client.protocolVersion === V2_PROTOCOL
          ? this.client.cachedShell()
          : readOrchestrationSnapshot(this.client)))
        .then((snapshot) => {
          this.rememberProjectRoots(snapshot?.projects);
          return snapshot;
        })
        .finally(() => { this.projectRootsRefresh = null; });
    }
    const snapshot = await this.projectRootsRefresh;
    const refreshed = this.projectRootsCache.get(projectId);
    if (refreshed) return refreshed.root;
    const project = (Array.isArray(snapshot?.projects) ? snapshot.projects : [])
      .find((entry) => isRecord(entry) && entry.id === projectId);
    return typeof project?.workspaceRoot === "string" && project.workspaceRoot !== "" ? project.workspaceRoot : null;
  }

  rememberScopedThreadWorkspace(threadId, workspace) {
    if (typeof threadId !== "string" || !SAFE_ID.test(threadId)) return;
    if (typeof workspace !== "string" || workspace === "") return;
    if (this.scopedThreadWorkspaces.has(threadId)) {
      this.scopedThreadWorkspaces.delete(threadId);
    }
    this.scopedThreadWorkspaces.set(threadId, workspace);
    while (this.scopedThreadWorkspaces.size > MAX_SCOPED_THREAD_WORKSPACES) {
      const oldestKey = this.scopedThreadWorkspaces.keys().next().value;
      if (oldestKey === undefined) break;
      this.scopedThreadWorkspaces.delete(oldestKey);
    }
  }

  getCachedScopedThreadWorkspace(threadId) {
    if (typeof threadId !== "string" || !SAFE_ID.test(threadId)) return null;
    const workspace = this.scopedThreadWorkspaces.get(threadId);
    if (workspace === undefined) return null;
    if (this.isWorkspaceAllowed(workspace) || this.isThreadAdopted(threadId, workspace)) {
      this.scopedThreadWorkspaces.delete(threadId);
      this.scopedThreadWorkspaces.set(threadId, workspace);
      return workspace;
    }
    this.scopedThreadWorkspaces.delete(threadId);
    return null;
  }

  async requireCachedThreadInScope(threadId) {
    if (typeof threadId !== "string" || !SAFE_ID.test(threadId)) {
      throw new Error(REMOTE_WORKSPACE_REFUSAL);
    }
    const cached = this.getCachedScopedThreadWorkspace(threadId);
    if (cached !== null) return cached;
    const { workspace } = await this.readScopedThread(threadId);
    return workspace;
  }

  async readScopedThread(threadId, { wantNativeV2Detail = false, preferShell = !wantNativeV2Detail, fresh = false, bounded = false, maxUserTurns } = {}) {
    if (typeof threadId !== "string" || !SAFE_ID.test(threadId)) {
      throw new Error(REMOTE_WORKSPACE_REFUSAL);
    }
    let rawDetail = null;
    let response = null;
    let fromShell = false;
    if (preferShell
      && !wantNativeV2Detail
      && typeof this.client.threadShell === "function"
      && typeof this.client.protocol === "function") {
      let isV2 = false;
      try { isV2 = await this.client.protocol() === V2_PROTOCOL; } catch { isV2 = false; }
      if (isV2) {
        let shellThread = null;
        try {
          shellThread = await this.client.threadShell(threadId, { fresh });
        } catch (error) {
          if (error instanceof T3AuthError) throw error;
          shellThread = null;
        }
        if (shellThread) {
          if (Array.isArray(this.client.shellCache?.snapshot?.projects)) {
            this.rememberProjectRoots(this.client.shellCache.snapshot.projects);
          }
          response = { thread: shellThread };
          fromShell = true;
        }
      }
    }
    if (response === null
      && wantNativeV2Detail
      && typeof this.client.request === "function"
      && typeof this.client.protocol === "function"
      && typeof this.client.talkCapabilities === "function") {
      if (this.client.turnResultSource === undefined) {
        try { await this.client.talkCapabilities(); } catch { /* fall back to standard path */ }
      }
      if (this.client.turnResultSource === "native-v2" && await this.client.protocol() === V2_PROTOCOL) {
        requireFullThreadId(threadId);
        rawDetail = bounded && typeof this.client.threadDetailBounded === "function"
          ? await this.client.threadDetailBounded(threadId, { maxUserTurns })
          : await this.client.request(`/api/orchestration/threads/${encodeURIComponent(threadId)}`);
        response = threadDetailToV1(rawDetail, threadId);
      }
    }
    if (response === null) {
      if (typeof this.client.thread !== "function") {
        throw new Error(REMOTE_WORKSPACE_REFUSAL);
      }
      response = await this.client.thread(threadId);
    }
    const thread = response?.thread ?? response;
    if (!isRecord(thread) || thread.id !== threadId) {
      throw new Error(REMOTE_WORKSPACE_REFUSAL);
    }
    const workspace = (typeof thread.worktreePath === "string" && thread.worktreePath !== "")
      ? thread.worktreePath
      : await this.resolveProjectRoot(thread.projectId);
    if (!this.isWorkspaceAllowed(workspace) && !this.isThreadAdopted(threadId, workspace)) {
      throw new Error(REMOTE_WORKSPACE_REFUSAL);
    }
    this.rememberScopedThreadWorkspace(threadId, workspace);
    return { workspace, thread, rawDetail, threadResponse: fromShell ? null : response, fromShell };
  }

  async requireThreadInScope(threadId, { fresh = false } = {}) {
    const { workspace, thread, fromShell } = await this.readScopedThread(threadId, { preferShell: true, fresh });
    return { workspace, thread, fromShell };
  }

  recordDispatchedContinue(threadId, messageId, message, turnCommandId) {
    const key = dispatchedContinueKey(threadId, messageId);
    if (!key) return;
    if (this.dispatchedContinues.has(key)) this.dispatchedContinues.delete(key);
    this.dispatchedContinues.set(key, Object.freeze({
      messageDigest: digestMessage(message),
      turnCommandId: typeof turnCommandId === "string" ? turnCommandId : null,
    }));
    while (this.dispatchedContinues.size > MAX_DISPATCHED_CONTINUES) {
      const oldestKey = this.dispatchedContinues.keys().next().value;
      if (oldestKey === undefined) break;
      this.dispatchedContinues.delete(oldestKey);
    }
  }

  readDispatchedContinue(threadId, messageId) {
    const key = dispatchedContinueKey(threadId, messageId);
    if (!key) return null;
    const entry = this.dispatchedContinues.get(key) ?? null;
    if (entry) {
      this.dispatchedContinues.delete(key);
      this.dispatchedContinues.set(key, entry);
    }
    return entry;
  }

  rememberPendingTurnIdentity(key, identity) {
    if (!key) return;
    if (this.pendingTurnIdentities.has(key)) this.pendingTurnIdentities.delete(key);
    this.pendingTurnIdentities.set(key, identity);
    while (this.pendingTurnIdentities.size > MAX_PENDING_TURN_IDENTITIES) {
      const oldestKey = this.pendingTurnIdentities.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingTurnIdentities.delete(oldestKey);
    }
  }

  async seats() {
    const observed = await this.observeImpl(this.client);
    requireRecord(observed, "Observed Tentacles state");
    const rawThreads = Array.isArray(observed.threads) ? observed.threads.filter(isRecord) : [];
    if (Array.isArray(observed.projects)) this.rememberProjectRoots(observed.projects);
    const needsProjects = rawThreads.some((thread) => !(typeof thread.worktreePath === "string" && thread.worktreePath !== ""));
    let projectsById = Array.isArray(observed.projects) ? projectRootsMap(observed.projects) : null;
    if (needsProjects && projectsById === null && (typeof this.client.snapshot === "function" || typeof this.client.shell === "function")) {
      const snapshot = await readOrchestrationSnapshot(this.client);
      this.rememberProjectRoots(snapshot?.projects);
      projectsById = projectRootsMap(snapshot?.projects);
    }
    const allowedThreads = [];
    const allowedThreadIds = new Set();
    for (const thread of rawThreads) {
      const workspace = await resolveThreadWorkspace(this.client, thread, projectsById ?? new Map());
      if (!this.isWorkspaceAllowed(workspace) && !this.isThreadAdopted(thread.id, workspace)) continue;
      allowedThreads.push(thread);
      if (typeof thread.id === "string") {
        allowedThreadIds.add(thread.id);
        this.rememberScopedThreadWorkspace(thread.id, workspace);
      }
    }
    const allowedActiveTurns = Array.isArray(observed.activeTurns)
      ? observed.activeTurns.filter((turn) => isRecord(turn) && typeof turn.threadId === "string" && allowedThreadIds.has(turn.threadId))
      : [];
    return remoteSeatsProjection({ ...observed, threads: allowedThreads, activeTurns: allowedActiveTurns });
  }

  // KRA-12101: bounded native-V2 detail; an unbounded read of a long thread is hundreds of MB.
  // Clients without threadDetailBounded (older T3) keep the full read.
  readNativeThreadDetail(threadId, { maxUserTurns = WARMUP_MAX_USER_TURNS, signal } = {}) {
    requireFullThreadId(threadId);
    return typeof this.client.threadDetailBounded === "function"
      ? this.client.threadDetailBounded(threadId, { maxUserTurns, signal })
      : this.client.request(`/api/orchestration/threads/${encodeURIComponent(threadId)}`, { signal });
  }

  async isQueuedRunOnThread(threadId, turnId, detail = null) {
    if (typeof threadId !== "string" || !threadId || typeof turnId !== "string" || !turnId) return false;
    if (Array.isArray(detail?.thread?.queuedRunIds)) {
      return detail.thread.queuedRunIds.includes(turnId);
    }
    if (typeof this.client.request === "function"
      && typeof this.client.protocol === "function"
      && typeof this.client.talkCapabilities === "function") {
      if (this.client.turnResultSource === undefined) {
        try { await this.client.talkCapabilities(); } catch { /* ignore */ }
      }
      if (this.client.turnResultSource === "native-v2" && await this.client.protocol() === V2_PROTOCOL) {
        const raw = await this.readNativeThreadDetail(threadId);
        const runs = Array.isArray(raw?.projection?.runs) ? raw.projection.runs : [];
        return runs.some((run) => isRecord(run) && run.id === turnId && run.status === "queued");
      }
    }
    return false;
  }

  recordUnresolvedWarmup(tuple) {
    if (!isRecord(tuple)
      || typeof tuple.threadId !== "string" || !tuple.threadId
      || typeof tuple.messageId !== "string" || !tuple.messageId
      || typeof tuple.turnCommandId !== "string" || !tuple.turnCommandId) {
      return;
    }
    if (this.unresolvedWarmups.has(tuple.threadId)) {
      this.unresolvedWarmups.delete(tuple.threadId);
    }
    this.unresolvedWarmups.set(tuple.threadId, Object.freeze({
      threadId: tuple.threadId,
      messageId: tuple.messageId,
      turnCommandId: tuple.turnCommandId,
    }));
    while (this.unresolvedWarmups.size > MAX_UNRESOLVED_WARMUPS) {
      const oldestKey = this.unresolvedWarmups.keys().next().value;
      if (oldestKey === undefined) break;
      this.unresolvedWarmups.delete(oldestKey);
    }
  }

  async resolveUnresolvedWarmup(threadId) {
    const pending = this.unresolvedWarmups.get(threadId);
    if (!pending) return true;
    const budgetMs = Math.min(4_000, this.interrupter.totalBudgetMs);
    let res = null;
    try {
      res = await this.interrupter.interruptLockFree({
        requestId: `antigravity-warmup-cleanup:${randomUUID()}`,
        threadId: pending.threadId,
        messageId: pending.messageId,
        turnCommandId: pending.turnCommandId,
        reason: "user_stop",
      }, { totalBudgetMs: budgetMs });
    } catch {
      res = null;
    }
    if (res?.status === "cancelled" || res?.status === "already_terminal") {
      if (this.unresolvedWarmups.get(threadId) === pending) {
        this.unresolvedWarmups.delete(threadId);
      }
      return true;
    }
    return false;
  }

  markAntigravityWarm(threadId, { workspace = null, generation = null } = {}) {
    if (typeof threadId !== "string" || !threadId) return;
    this.warmAntigravityThreads.add(threadId);
    this.warmAntigravityMeta.set(threadId, {
      warmedAt: this.now(),
      workspace: typeof workspace === "string" && workspace ? workspace : null,
      generation: typeof generation === "number" ? generation : null,
    });
  }

  clearAntigravityWarm(threadId) {
    if (typeof threadId !== "string" || !threadId) return;
    this.warmAntigravityThreads.delete(threadId);
    this.warmAntigravityMeta.delete(threadId);
  }

  recordTurnGeneration(threadId, messageId, turnCommandId, workspace, generation) {
    const key = freshWarmupReceiptKey(threadId, messageId, turnCommandId);
    if (!key || typeof workspace !== "string" || !workspace || typeof generation !== "number") return;
    if (this.turnGenerations.has(key)) this.turnGenerations.delete(key);
    this.turnGenerations.set(key, Object.freeze({ workspace, generation }));
    while (this.turnGenerations.size > MAX_TURN_GENERATIONS) {
      const oldestKey = this.turnGenerations.keys().next().value;
      if (oldestKey === undefined) break;
      this.turnGenerations.delete(oldestKey);
    }
  }

  requiredDiscoveryServer(servers) {
    if (!Array.isArray(servers) || servers.length === 0) return null;
    if (servers.some((server) => server?.name === JACK_SERVER_NAME)) return JACK_SERVER_NAME;
    return typeof servers[0]?.name === "string" && servers[0].name ? servers[0].name : null;
  }

  isAntigravityCold(threadId, thread = null, { restarted = false, workspace = null, requiredServerName = null } = {}) {
    if (restarted || typeof threadId !== "string" || !threadId) {
      this.clearAntigravityWarm(threadId);
      return true;
    }
    // Fail closed: require positive confirmation that a live Antigravity session exists.
    if (!isRecord(thread) || !isRecord(thread.session)) {
      this.clearAntigravityWarm(threadId);
      return true;
    }
    const session = thread.session;
    const providerId = session.providerInstanceId ?? thread.modelSelection?.instanceId ?? null;
    if (providerId !== "antigravity") {
      this.clearAntigravityWarm(threadId);
      return true;
    }
    const procState = providerProcessState(thread);
    // KRA-11571: When the underlying `antigravity acp` process has exited
    // (e.g. T3's 2-minute idle `session/close` or Desktop/T3 restart), T3 WILL
    // spawn a fresh process and fire `session/resume` -> `session/prompt` ~19ms
    // later while remote MCP `initialize -> tools/list` takes ~400ms. Even on
    // existing conversations with prior turns, treat a stopped process as cold
    // so warm-up runs `session/resume` (preserving context) and gates the real
    // prompt until remote `tools/list` completes.
    if (procState === "stopped") {
      this.clearAntigravityWarm(threadId);
      return true;
    }
    // Existing Antigravity conversation whose OS provider process is authoritatively
    // LIVE in T3 V2 (`providerSessions` active/running/ready/idle, not errored or
    // plugin-restarted): NEVER inject a synthetic READY warm-up turn on continuation
    // or after user Stop / Force-Send — no `session/resume` will happen and its
    // MCP tool table is already loaded in RAM.
    const hasPriorTurns = Array.isArray(thread.messages) && thread.messages.length > 0;
    if (hasPriorTurns && session.status !== "error" && hasAuthoritativeLiveProviderSession(thread)) {
      const ws = workspace ?? this.warmAntigravityMeta.get(threadId)?.workspace
        ?? (typeof thread.worktreePath === "string" ? thread.worktreePath : null);
      this.markAntigravityWarm(threadId, { workspace: ws });
      return false;
    }
    // P1-21 (KRA-11503): `agy acp` idles out in the background (~2-3 min).
    // Once idle past antigravityIdleTtlMs (default 90s), treat as cold so we
    // re-warm and prove fresh MCP discovery before dispatching the real prompt.
    const meta = this.warmAntigravityMeta.get(threadId) ?? null;
    if (meta && Number.isFinite(this.antigravityIdleTtlMs) && this.antigravityIdleTtlMs >= 0
      && (this.now() - meta.warmedAt) > this.antigravityIdleTtlMs) {
      this.clearAntigravityWarm(threadId);
      return true;
    }
    // P1-21 + KRA-11571: When Jack MCP tools are required, require observed inbound
    // `tools/list` completion on the current loopback proxy instance.
    if (requiredServerName && this.requireAntigravityMcpDiscovery
      && typeof this.antigravityProxy?.hasObservedDiscovery === "function") {
      const ws = workspace ?? meta?.workspace ?? (typeof thread.worktreePath === "string" ? thread.worktreePath : null);
      if (!ws || !this.antigravityProxy.hasObservedDiscovery(ws, { serverName: requiredServerName, requireToolsList: true })) {
        this.clearAntigravityWarm(threadId);
        return true;
      }
    }
    if (isV2Thread(thread)) {
      if (procState === "live") {
        if (this.warmAntigravityThreads.has(threadId)) {
          return false;
        }
        // Only trust a live V2 providerThread without prior in-process warm state when
        // discovery was either proven on this proxy (checked above) or not required.
        this.markAntigravityWarm(threadId, { workspace: workspace ?? thread.worktreePath ?? null });
        return false;
      }
      // Shell-only V2 summaries omit providerThreads; trust in-process warm state
      // only while within idle TTL, discovery verified above, and not errored.
      if (this.warmAntigravityThreads.has(threadId) && session.status !== "error") {
        return false;
      }
      this.clearAntigravityWarm(threadId);
      return true;
    }
    // T3 V1 has no live providerThreads signal: require prior in-process warm-up plus live session state.
    if (!this.warmAntigravityThreads.has(threadId)) return true;
    if (["ready", "idle", "running"].includes(session.status)) return false;
    this.clearAntigravityWarm(threadId);
    return true;
  }

  recordFreshAntigravityWarmupReceipt(threadId, messageId, turnCommandId, proof) {
    if (!isRecord(proof) || proof.instanceId !== "antigravity") return;
    const key = freshWarmupReceiptKey(threadId, messageId, turnCommandId);
    if (!key) return;
    if (this.freshAntigravityWarmupReceipts.has(key)) {
      this.freshAntigravityWarmupReceipts.delete(key);
    }
    this.freshAntigravityWarmupReceipts.set(key, proof);
    while (this.freshAntigravityWarmupReceipts.size > MAX_FRESH_WARMUP_RECEIPTS) {
      const oldestKey = this.freshAntigravityWarmupReceipts.keys().next().value;
      if (oldestKey === undefined) break;
      this.freshAntigravityWarmupReceipts.delete(oldestKey);
    }
    if (this.warmupReceiptsFile) {
      persistFreshWarmupReceipt(this.warmupReceiptsFile, key, proof);
    }
  }

  readFreshAntigravityWarmupReceipt(key) {
    if (!key) return null;
    const inMemory = this.freshAntigravityWarmupReceipts.get(key);
    if (inMemory) return inMemory;
    if (!this.warmupReceiptsFile) return null;
    const fromDisk = readFreshWarmupReceiptsFile(this.warmupReceiptsFile).get(key) ?? null;
    if (fromDisk) {
      if (this.freshAntigravityWarmupReceipts.has(key)) {
        this.freshAntigravityWarmupReceipts.delete(key);
      }
      this.freshAntigravityWarmupReceipts.set(key, fromDisk);
      while (this.freshAntigravityWarmupReceipts.size > MAX_FRESH_WARMUP_RECEIPTS) {
        const oldestKey = this.freshAntigravityWarmupReceipts.keys().next().value;
        if (oldestKey === undefined) break;
        this.freshAntigravityWarmupReceipts.delete(oldestKey);
      }
    }
    return fromDisk;
  }

  async waitForAntigravityWarmup(turn, {
    signal,
    requireFreshReceipt = false,
    workspace = null,
    requiredServerName = null,
    minDiscoveryGeneration = null,
  } = {}) {
    if (!isRecord(turn) || typeof turn.threadId !== "string" || !turn.threadId) {
      if (requireFreshReceipt) throw new Error("Antigravity warm-up did not establish fresh provider context");
      return { warmed: false, discoveryObserved: false, freshProof: null };
    }
    const hasTuple = typeof turn.messageId === "string" && turn.messageId !== ""
      && typeof turn.turnCommandId === "string" && turn.turnCommandId !== "";
    const canTurnResult = hasTuple && (typeof this.client.turnResult === "function" || typeof this.client.request === "function");
    const canReadThread = typeof this.client.thread === "function";
    if (requireFreshReceipt && !canTurnResult) {
      throw new Error("Antigravity warm-up did not establish fresh provider context");
    }
    const deadline = Date.now() + this.antigravityWarmupTimeoutMs;
    // KRA-12101: one shared, absolute end for everything after the deadline (final check,
    // interrupt, late rescue): room for a full MCP discovery wait, but never stacked per step.
    const lateGraceMs = Math.min(MAX_WARMUP_LATE_GRACE_MS, Math.max(
      1_500,
      (Number.isFinite(this.antigravityDiscoveryWaitMs) ? this.antigravityDiscoveryWaitMs : DEFAULT_ANTIGRAVITY_DISCOVERY_WAIT_MS) + 500,
    ));
    const lateDeadline = deadline + lateGraceMs;
    // Every T3 read of this wait ends at lateDeadline or on abort, even when the client ignores
    // the signal; the client's own HTTP timeout alone is 15 s.
    const cappedRead = async (read) => {
      const remaining = lateDeadline - Date.now();
      if (signal?.aborted || remaining <= 0) throw new Error("Antigravity warm-up read stopped");
      const controller = new AbortController();
      const stop = () => controller.abort();
      const timer = setTimeout(stop, remaining);
      signal?.addEventListener("abort", stop, { once: true });
      try {
        const stopped = new Promise((_resolve, reject) => {
          controller.signal.addEventListener("abort", () => reject(new Error("Antigravity warm-up read stopped")), { once: true });
        });
        return await Promise.race([read(controller.signal), stopped]);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
      }
    };
    const sleep = async (ms) => {
      if (signal?.aborted || !Number.isFinite(ms) || ms <= 0) return;
      try { await delay(ms, undefined, { signal }); } catch {}
    };
    const verifyDiscovery = async (discoveryDeadline = deadline) => {
      if (!requiredServerName
        || !this.requireAntigravityMcpDiscovery
        || !workspace
        || typeof this.antigravityProxy?.waitForDiscovery !== "function") {
        return true;
      }
      const remaining = Math.max(0, discoveryDeadline - Date.now());
      const waitMs = Math.min(this.antigravityDiscoveryWaitMs, remaining);
      const observed = await this.antigravityProxy.waitForDiscovery(workspace, {
        serverName: requiredServerName,
        minGeneration: minDiscoveryGeneration,
        requireToolsList: true,
        timeoutMs: waitMs,
        signal,
      });
      if (!observed || signal?.aborted) return false;
      // KRA-11571: Give `antigravity acp` a brief bounded settle window after
      // `tools/list` flushes over loopback so its MCP client finishes parsing
      // and registering all tools before the real `session/prompt` fires.
      if (Number.isFinite(this.antigravityToolsSettleMs) && this.antigravityToolsSettleMs > 0
        && typeof this.antigravityProxy?.toolsListAgeMs === "function") {
        const ageMs = this.antigravityProxy.toolsListAgeMs(workspace, { serverName: requiredServerName });
        const settleNeeded = ageMs === null ? 0 : Math.max(0, this.antigravityToolsSettleMs - ageMs);
        const settleWaitMs = Math.min(settleNeeded, Math.max(0, discoveryDeadline - Date.now()));
        if (settleWaitMs > 0) {
          await sleep(settleWaitMs);
          if (signal?.aborted) return false;
        }
      }
      return true;
    };
    if (!canTurnResult && !canReadThread) {
      const discoveryObserved = await verifyDiscovery(deadline);
      if (signal?.aborted) throw new Error("Antigravity session warm-up cancelled");
      return { warmed: discoveryObserved, discoveryObserved, freshProof: null };
    }
    let isNativeV2 = false;
    if (canTurnResult
      && typeof this.client.request === "function"
      && typeof this.client.protocol === "function"
      && typeof this.client.talkCapabilities === "function") {
      if (this.client.turnResultSource === undefined) {
        try { await cappedRead((readSignal) => this.client.talkCapabilities({ signal: readSignal })); } catch { /* fall back to standard path */ }
      }
      try {
        isNativeV2 = this.client.turnResultSource === "native-v2"
          && await cappedRead((readSignal) => this.client.protocol({ signal: readSignal })) === V2_PROTOCOL;
      } catch {
        isNativeV2 = false;
      }
    }
    const sessionIsIdle = (thread) => {
      const session = thread?.session;
      if (!isRecord(session)) return true;
      return session.activeTurnId == null && !["running", "starting"].includes(session.status);
    };
    // Lightweight native-V2 shell probe (~KB) to avoid repeatedly downloading large
    // full-thread JSON payloads while the warm-up turn is still running or draining.
    const probeShellIdle = async () => {
      if (!isNativeV2 || (typeof this.client.threadShell !== "function" && typeof this.client.shell !== "function")) return null;
      try {
        let match;
        if (typeof this.client.threadShell === "function") {
          match = await cappedRead((readSignal) => this.client.threadShell(turn.threadId, { fresh: true, signal: readSignal }));
        } else {
          const snapshot = await cappedRead((readSignal) => this.client.shell({ signal: readSignal }));
          match = (Array.isArray(snapshot?.threads) ? snapshot.threads : [])
            .find((entry) => isRecord(entry) && entry.id === turn.threadId);
        }
        return match ? sessionIsIdle(match) : null;
      } catch {
        return null;
      }
    };
    const readResult = async () => {
      const tuple = { threadId: turn.threadId, messageId: turn.messageId, turnCommandId: turn.turnCommandId };
      if (isNativeV2) {
        const rawDetail = await cappedRead((readSignal) => this.readNativeThreadDetail(turn.threadId, { signal: readSignal }));
        return {
          result: nativeTurnResult(rawDetail, tuple, { now: this.now() }),
          thread: threadDetailToV1(rawDetail, turn.threadId).thread,
        };
      }
      const result = await cappedRead((readSignal) => (typeof this.client.turnResult === "function"
        ? this.client.turnResult(tuple, { signal: readSignal })
        : this.client.request("/api/orchestration/turn-result", { method: "POST", body: tuple, signal: readSignal })));
      return { result, thread: null };
    };
    const interruptWarmup = async () => {
      if (!hasTuple || typeof this.client.dispatch !== "function") return null;
      try {
        // Lock-free interrupt: callers inside `continue()` already hold `withThreadLock`.
        return await this.interrupter.interruptLockFree({
          requestId: `antigravity-warmup:${randomUUID()}`,
          threadId: turn.threadId,
          messageId: turn.messageId,
          turnCommandId: turn.turnCommandId,
          reason: "user_stop",
        }, { totalBudgetMs: Math.min(3_000, Math.max(500, lateDeadline - Date.now())) });
      } catch {
        return null; /* best effort, never leak secrets */
      }
    };
    const waitUntilIdle = async (idleDeadline = deadline) => {
      if (!canReadThread && !(isNativeV2 && (typeof this.client.shell === "function" || typeof this.client.request === "function"))) {
        return true;
      }
      while (!signal?.aborted && Date.now() < idleDeadline) {
        const shellIdle = await probeShellIdle();
        if (shellIdle === true) return true;
        if (shellIdle === null) {
          try {
            // Native V2 first: client.thread() is an unbounded full-history read there.
            if (isNativeV2) {
              const rawDetail = await cappedRead((readSignal) => this.readNativeThreadDetail(turn.threadId, { signal: readSignal }));
              if (sessionIsIdle(threadDetailToV1(rawDetail, turn.threadId).thread)) return true;
            } else if (canReadThread) {
              const response = await cappedRead(() => this.client.thread(turn.threadId));
              const thread = response?.thread ?? response;
              if (sessionIsIdle(thread)) return true;
            } else {
              return true;
            }
          } catch {
            // Transient read error: retry until deadline.
          }
        }
        await sleep(Math.min(this.antigravityWarmupPollMs, Math.max(0, idleDeadline - Date.now())));
      }
      return false;
    };
    const evaluateResult = async (result, idleDeadline = deadline, prefetchedThread = null) => {
      const idle = prefetchedThread && sessionIsIdle(prefetchedThread)
        ? true
        : await waitUntilIdle(idleDeadline);
      if (signal?.aborted) return null;
      if (!idle) return null; // Still busy at deadline: interrupt & fail rather than dispatching onto busy session.
      if (requireFreshReceipt) {
        const verifiedFresh = result.state === "succeeded"
          && result.threadId === turn.threadId
          && result.messageId === turn.messageId
          && result.turnCommandId === turn.turnCommandId
          && typeof result.turnId === "string" && result.turnId.length > 0 && SAFE_ID.test(result.turnId)
          && result.freshProviderContext === true
          && result.nativeContextGeneration === turn.turnCommandId
          && result.instanceId === "antigravity";
        if (!verifiedFresh) {
          throw new Error("Antigravity warm-up did not establish fresh provider context");
        }
        const discoveryObserved = await verifyDiscovery(idleDeadline);
        if (signal?.aborted) return null;
        return {
          warmed: discoveryObserved,
          discoveryObserved,
          freshProof: Object.freeze({
            warmupTurnCommandId: turn.turnCommandId,
            warmupTurnId: result.turnId,
            instanceId: "antigravity",
          }),
        };
      }
      if (result.state !== "succeeded") {
        return { warmed: false, discoveryObserved: null, freshProof: null };
      }
      const discoveryObserved = await verifyDiscovery(idleDeadline);
      if (signal?.aborted) return null;
      return { warmed: discoveryObserved, discoveryObserved, freshProof: null };
    };

    while (!signal?.aborted && Date.now() < deadline) {
      if (canTurnResult) {
        const shellIdle = await probeShellIdle();
        if (shellIdle !== false) {
          let observation = null;
          try { observation = await readResult(); } catch { observation = null; }
          const result = observation?.result ?? null;
          if (isRecord(result) && typeof result.state === "string" && result.state !== "pending") {
            if (Date.now() >= deadline) break; // the read crossed the deadline: the final check has the late grace
            const settled = await evaluateResult(result, deadline, observation?.thread ?? null);
            if (settled === null) break;
            return settled;
          }
        }
      } else if (canReadThread) {
        let response = null;
        try { response = await cappedRead(() => this.client.thread(turn.threadId)); } catch { response = null; }
        if (response !== null) {
          const thread = response?.thread ?? response;
          if (!Array.isArray(thread?.messages)) {
            if (sessionIsIdle(thread)) {
              const discoveryObserved = await verifyDiscovery(deadline);
              if (signal?.aborted) break;
              return { warmed: discoveryObserved, discoveryObserved, freshProof: null };
            }
          } else {
            const index = hasTuple ? thread.messages.findIndex((entry) => entry?.id === turn.messageId) : -1;
            const reply = index >= 0 ? thread.messages.slice(index + 1).find((entry) => entry?.role === "assistant") : undefined;
            if (reply && sessionIsIdle(thread)) {
              const discoveryObserved = await verifyDiscovery(deadline);
              if (signal?.aborted) break;
              return { warmed: discoveryObserved, discoveryObserved, freshProof: null };
            }
            if (thread?.session?.status === "error" && sessionIsIdle(thread)) {
              return { warmed: false, discoveryObserved: null, freshProof: null };
            }
          }
        }
      }
      await sleep(Math.min(this.antigravityWarmupPollMs, Math.max(0, deadline - Date.now())));
    }

    // Reads and evaluates once more against the shared lateDeadline. evaluateResult still enforces
    // the fresh receipt and the tools/list gate. Nothing settles after lateDeadline or an abort:
    // the relay may already have answered the caller, so the real turn must not start.
    const settleLate = async (acceptedStates) => {
      if (!canTurnResult || signal?.aborted || Date.now() >= lateDeadline) return null;
      let observation = null;
      try { observation = await readResult(); } catch { return null; }
      if (!isRecord(observation?.result) || !acceptedStates.includes(observation.result.state)) return null;
      const settled = await evaluateResult(observation.result, lateDeadline, observation.thread);
      return signal?.aborted || Date.now() >= lateDeadline ? null : settled;
    };
    // A warm-up that ended between the last poll and the deadline is reused (or reported as
    // failed) instead of interrupted.
    const final = await settleLate(["succeeded", "failed", "cancelled"]);
    if (final) return final;

    const interruptRes = await interruptWarmup();
    const warmupSettled = interruptRes?.status === "cancelled" || interruptRes?.status === "already_terminal";
    if (!warmupSettled && hasTuple) {
      this.recordUnresolvedWarmup({
        threadId: turn.threadId,
        messageId: turn.messageId,
        turnCommandId: turn.turnCommandId,
      });
    }
    if (signal?.aborted) throw new Error("Antigravity session warm-up cancelled");
    // If a cold antigravity acp warm-up completed right at the deadline so interrupt
    // observed already_terminal/succeeded, verify and reuse it instead of dropping the
    // real user turn and leaving an orphaned session reset.
    if (interruptRes?.status === "already_terminal" && interruptRes?.outcome === "succeeded") {
      const late = await settleLate(["succeeded"]);
      if (late) return late;
      if (signal?.aborted) throw new Error("Antigravity session warm-up cancelled");
    }
    throw new Error("Antigravity session warm-up timed out");
  }

  async stopAntigravitySessionForRecovery(threadId, commandSeed, restartIdleSession = null) {
    if (typeof restartIdleSession === "function") {
      try {
        await restartIdleSession();
        return true;
      } catch { /* fall through to direct session stop */ }
    }
    if (typeof this.client?.dispatch === "function") {
      try {
        await this.client.dispatch(threadSessionStop({
          threadId,
          commandId: `antigravity-recovery:${commandSeed}`,
        }));
        return true;
      } catch { /* best-effort recovery stop */ }
    }
    return false;
  }

  // KRA-12101: low-effort model, options and budget for a warm-up turn, which only has to answer
  // READY. Null when the warm-up must run on the caller's own selection: an omitted model, or a
  // lab/model without the knob.
  async lowEffortWarmupSelection({ instanceId, model, options, budget }) {
    const low = antigravityWarmupSelection({ instanceId, model, options, budget });
    if (low) return { model, ...low };
    if (instanceId !== "antigravity" || typeof model !== "string" || !antigravityModelAlias(model.trim())) return null;
    // An effort-suffixed alias stays as given while T3 still lists it (its level is its id).
    // Once T3 lists only the base id, the real turn is sent as base id + thought_level, so the
    // warm-up uses that same base id at low.
    const alias = resolveModelSelection({ instanceId, model, options, budget });
    const mapped = await liveModelSelection(this.client, alias, { alsoOffers: ["low"] });
    return mapped.model === alias.model ? null : { model: mapped.model, ...antigravityWarmupSelection(mapped) };
  }

  // KRA-12101: T3 V2 keeps the selection of every dispatched message on the thread. When a
  // low-effort warm-up is not followed by its real turn, put the thread's own selection back so a
  // later omitted-selection continue does not run at low. Best effort and tightly bounded: it
  // never masks the warm-up error.
  async restoreSelectionAfterWarmup({ threadId, previous = null, caller }) {
    if (typeof this.client?.dispatch !== "function") return;
    const known = isRecord(previous)
      && typeof previous.instanceId === "string" && previous.instanceId !== ""
      && typeof previous.model === "string" && previous.model !== "";
    const restore = async () => this.client.dispatch({
      type: "thread.meta.update",
      commandId: `antigravity-warmup-restore:${randomUUID()}`,
      threadId,
      modelSelection: known
        ? { instanceId: previous.instanceId, model: previous.model, ...(Array.isArray(previous.options) ? { options: previous.options } : {}) }
        : await liveModelSelection(this.client, resolveModelSelection(caller)),
    });
    let timer;
    try {
      await Promise.race([restore(), new Promise((resolve) => { timer = setTimeout(resolve, WARMUP_SELECTION_RESTORE_MS); })]);
    } catch { /* the warm-up error is the one to report */ } finally {
      clearTimeout(timer);
    }
  }

  async originateWarmAntigravity(admitted, { servers } = {}) {
    // Set while the thread carries the warm-up's low selection and no real turn has replaced it.
    const lowered = { threadId: null };
    try {
      return await this.warmThenOriginate(admitted, { servers, lowered });
    } catch (error) {
      if (lowered.threadId) {
        const { instanceId, model, options, budget } = admitted;
        await this.restoreSelectionAfterWarmup({ threadId: lowered.threadId, caller: { instanceId, model, options, budget } });
      }
      throw error;
    }
  }

  async warmThenOriginate(admitted, { servers, lowered }) {
    const needsFresh = admitted.freshProviderContext === true;
    const requiredServerName = this.requiredDiscoveryServer(servers);
    let activeGeneration = this.antigravityProxy?.generationFor?.(admitted.workspace) ?? null;
    const warmupKey = typeof admitted.idempotencyKey === "string" ? antigravityWarmupKey(admitted.idempotencyKey) : undefined;
    const deterministicIds = typeof admitted.idempotencyKey === "string" ? antigravityRealTurnIds(admitted.idempotencyKey) : {};
    // The params keep the caller's selection: they set the project default, the thread's own
    // selection and the idempotency digest. Only the warm-up turn itself runs at low effort.
    const low = await this.lowEffortWarmupSelection(admitted);
    const warmup = await this.originateImpl(this.client, {
      ...admitted,
      message: ANTIGRAVITY_WARMUP_PROMPT,
      ...(warmupKey !== undefined ? { idempotencyKey: warmupKey } : {}),
    }, low ? { turnModelSelection: resolveModelSelection({ instanceId: admitted.instanceId, ...low }) } : {});
    if (!isRecord(warmup) || typeof warmup.threadId !== "string" || !warmup.threadId) {
      if (needsFresh) throw new Error("Antigravity warm-up did not establish fresh provider context");
      return warmup;
    }
    if (low) lowered.threadId = warmup.threadId;
    this.rememberScopedThreadWorkspace(warmup.threadId, admitted.workspace);
    const controller = new AbortController();
    const warmupEntry = {
      controller,
      threadId: warmup.threadId,
      messageId: deterministicIds.messageId ?? null,
      turnCommandId: deterministicIds.turnCommandId ?? null,
      warmupMessageId: typeof warmup.messageId === "string" ? warmup.messageId : null,
      warmupTurnCommandId: typeof warmup.turnCommandId === "string" ? warmup.turnCommandId : null,
      workspace: admitted.workspace,
      generation: activeGeneration,
      abortedByStop: false,
    };
    this.activeWarmups.set(warmup.threadId, warmupEntry);
    let warmed = false;
    let discoveryObserved = false;
    let freshProof = null;
    try {
      ({ warmed, discoveryObserved, freshProof } = await this.waitForAntigravityWarmup(warmup, {
        signal: controller.signal,
        requireFreshReceipt: needsFresh,
        workspace: admitted.workspace,
        requiredServerName,
        minDiscoveryGeneration: activeGeneration,
      }));
      // P1-23: If warm-up failed OR Jack MCP discovery was not observed, perform at most
      // ONE bounded recovery attempt (stop session + retry warm-up), then fail closed.
      if (!warmed && !controller.signal.aborted && !warmupEntry.abortedByStop) {
        const recoveryIds = typeof admitted.idempotencyKey === "string"
          ? antigravityContinueWarmupIds({
            threadId: warmup.threadId,
            messageId: deterministicIds.messageId ?? "",
            turnCommandId: deterministicIds.turnCommandId ?? "",
            attempt: 1,
          })
          : { turnCommandId: randomUUID(), messageId: randomUUID() };
        await this.stopAntigravitySessionForRecovery(warmup.threadId, recoveryIds.turnCommandId);
        if (servers?.length > 0 && typeof this.antigravityProxy?.setWorkspaceServers === "function" && this.antigravityProxy.port) {
          this.antigravityProxy.setWorkspaceServers(admitted.workspace, servers);
          activeGeneration = this.antigravityProxy.generationFor(admitted.workspace);
          warmupEntry.generation = activeGeneration;
        }
        warmupEntry.warmupMessageId = recoveryIds.messageId;
        warmupEntry.warmupTurnCommandId = recoveryIds.turnCommandId;
        const recoveryTurn = await this.continueImpl(this.client, {
          threadId: warmup.threadId,
          message: ANTIGRAVITY_WARMUP_PROMPT,
          instanceId: admitted.instanceId,
          ...(low ?? givenSelection(admitted)),
          runtimeMode: admitted.runtimeMode,
          ...(needsFresh ? { freshProviderContext: true } : {}),
          ...recoveryIds,
        }, {
          prepareTalkWorkspace: async () => false,
          prefetchedWorkspace: admitted.workspace,
        });
        const recoveryOutcome = await this.waitForAntigravityWarmup(
          { threadId: warmup.threadId, ...(isRecord(recoveryTurn) ? recoveryTurn : {}) },
          {
            signal: controller.signal,
            requireFreshReceipt: needsFresh,
            workspace: admitted.workspace,
            requiredServerName,
            minDiscoveryGeneration: activeGeneration,
          },
        );
        warmed = recoveryOutcome.warmed;
        discoveryObserved = recoveryOutcome.discoveryObserved;
        if (recoveryOutcome.freshProof) freshProof = recoveryOutcome.freshProof;
      }
    } finally {
      if (this.activeWarmups.get(warmup.threadId) === warmupEntry) {
        this.activeWarmups.delete(warmup.threadId);
      }
    }
    if (warmupEntry.abortedByStop || controller.signal.aborted) {
      throw new Error("Antigravity session warm-up cancelled");
    }
    if (!warmed) {
      this.clearAntigravityWarm(warmup.threadId);
      if (activeGeneration !== null) {
        this.antigravityProxy?.revokeGeneration?.(admitted.workspace, activeGeneration);
      }
      throw new Error(discoveryObserved === false ? ANTIGRAVITY_DISCOVERY_MISSING_REFUSAL : ANTIGRAVITY_WARMUP_FAILED_REFUSAL);
    }
    this.markAntigravityWarm(warmup.threadId, { workspace: admitted.workspace, generation: activeGeneration });
    if (needsFresh && freshProof && deterministicIds.messageId && deterministicIds.turnCommandId) {
      this.recordFreshAntigravityWarmupReceipt(
        warmup.threadId,
        deterministicIds.messageId,
        deterministicIds.turnCommandId,
        freshProof,
      );
    }
    // Omit freshProviderContext on the real turn: the warm-up turn already established
    // the fresh provider context, and passing it again would discard the warmed session.
    const realParams = {
      threadId: warmup.threadId,
      message: admitted.message,
      instanceId: admitted.instanceId,
      ...(admitted.model !== undefined ? { model: admitted.model } : {}),
      ...(admitted.options !== undefined ? { options: admitted.options } : {}),
      ...(admitted.budget !== undefined ? { budget: admitted.budget } : {}),
      runtimeMode: admitted.runtimeMode,
      ...deterministicIds,
    };
    const realResult = await this.continueImpl(this.client, realParams, {
      prepareTalkWorkspace: async () => false,
      prefetchedWorkspace: admitted.workspace,
    });
    lowered.threadId = null;
    if (isRecord(realResult) && activeGeneration !== null) {
      this.recordTurnGeneration(
        warmup.threadId,
        realResult.messageId ?? deterministicIds.messageId,
        realResult.turnCommandId ?? deterministicIds.turnCommandId,
        admitted.workspace,
        activeGeneration,
      );
    }
    if (needsFresh && freshProof && isRecord(realResult)) {
      this.recordFreshAntigravityWarmupReceipt(
        warmup.threadId,
        realResult.messageId,
        realResult.turnCommandId,
        freshProof,
      );
    }
    return {
      ...realResult,
      ...(warmup.projectCreated !== undefined ? { projectCreated: warmup.projectCreated } : {}),
      ...(admitted.idempotencyKey !== undefined ? { idempotencyKey: admitted.idempotencyKey } : {}),
    };
  }

  originate(params) {
    const { params: admitted, servers, scope } = admitBotConnectors(fullAccessParams(params, "originate", ORIGINATE_PARAM_KEYS), { jackOrigin: this.jackOrigin });
    requireFreshFlags(admitted);
    const dispatch = async () => {
      // A new thread starts a new lab session, so no restart is needed here.
      await this.writeConnectors(admitted.workspace, { servers, scope, instanceId: admitted.instanceId });
      const result = admitted.instanceId === "antigravity" && servers?.length > 0
        ? await this.originateWarmAntigravity(admitted, { servers })
        : await this.originateImpl(this.client, admitted);
      if (isRecord(result) && typeof result.threadId === "string") {
        this.rememberScopedThreadWorkspace(result.threadId, admitted.workspace);
      }
      return result;
    };
    return admitted.freshProviderContext === true || admitted.fixedTitle === true
      ? requireFreshProviderContext(this.client, admitted).then(dispatch) : dispatch();
  }

  // Order matters (B3 P2-1/P2-2 and P3-D on #99, P3-2 on #101): every check that
  // can refuse (folder scope, workspace custody, the Codex home, the workspace's
  // .claude/.codex directories and file targets), then stop an idle live session,
  // then write, then (the caller) start the turn. A refusal or a failed stop
  // leaves the old files, so the next turn still knows to restart. What can
  // still fail after the stop: an I/O error while writing (ENOSPC, EACCES, EIO),
  // the Codex home changing between plan and commit, or a path swapped between
  // this check and the write. Then the turn is refused with the session stopped
  // and the files partly rewritten; the next turn still restarts and rewrites all.
  async writeConnectors(workspace, { servers, scope, instanceId, restartIdleSession }) {
    if (servers !== undefined && !requireBotWorkspace(workspace, scope)) {
      // A Talk started before the upgrade lives in jack-talk/<tenant>/<agent> (B3 P3-3 on #106).
      if (servers.length) throw new Error(workspace.split(/[\\/]/).includes("jack-talk") ? BOT_CONNECTOR_REFUSALS.oldTalk : BOT_CONNECTOR_REFUSALS.notOwnWorkspace);
      servers = undefined; // an empty list for another folder clears nothing there
    }
    // Idempotent and leaves .mcp.json alone, so it cannot change the restart decision.
    if (typeof workspace !== "string" || workspace === "") throw new Error(REMOTE_WORKSPACE_REFUSAL);
    const prepared = await this.prepareTalkWorkspaceImpl(workspace);
    if (servers?.length && prepared !== true) throw new Error(BOT_CONNECTOR_REFUSALS.notBotWorkspace);
    // KRA-10939: a remote full-access turn must stay inside a prepared Bot workspace
    // or an owner-configured local allowlist; never arbitrary folders.
    if (prepared !== true && !this.isWorkspaceAllowed(workspace)) {
      throw new Error(REMOTE_WORKSPACE_REFUSAL);
    }
    const marker = path.join(workspace, GROK_TRUST_MARKER);
    const grokHome = instanceId === "grok" && servers?.length ? await grokHomeFor(this.client) : undefined;
    // B3 P3-2 on #115: a table left in another Grok home (GROK_HOME moved) is removed
    // first; if that throws, the turn refuses before the stop and the marker stays.
    const left = grokHome && prepared === true ? readGrokMarker(marker) : null;
    if (left?.home && left.home !== grokHome) {
      commitCodexTrust(planGrokUntrust(left.home, workspace, left.decidedAt));
      fs.rmSync(marker, { force: true });
    }
    // The lab's own folder-trust table (Codex or Grok), planned before the stop.
    const codexTrust = !servers?.length ? undefined
      : instanceId === "codex" ? await (async () => {
        let settings;
        try { settings = await this.client.getSettings(); } catch { /* unreadable: the home allow-list refuses (row 17) */ }
        const serviceEnv = readT3ServiceEnv(this.codexFiles.serviceEnv);
        checkCodexLaunchArgs(settings, serviceEnv.T3CODE_CODEX_LAUNCH_ARGS);
        // KRA-10891: the name check and the trust table use exactly the one allowed home.
        const codexHome = codexHomeAllowed(settings, serviceEnv);
        checkCodexServerNames(codexHome, servers.map(server => server.name), this.codexFiles.system);
        checkCodexAncestorLayers(workspace, servers.map(server => server.name));
        return planCodexTrust(codexHome, workspace);
      })()
        : grokHome ? planGrokTrust(grokHome, workspace) : undefined;
    const opencode = instanceId === "opencode" && botConnectorProviders().includes("opencode");
    const cursor = instanceId === "cursor" && botConnectorProviders().includes("cursor");
    const antigravity = instanceId === "antigravity" && botConnectorProviders().includes("antigravity");
    if (servers !== undefined && prepared === true) checkBotConnectorPaths(workspace, { opencode, cursor, antigravity });
    const claudeNeedsMcpProxy = instanceId === "claudeAgent" && Array.isArray(servers) && servers.some((server) => Array.isArray(server?.headers) && server.headers.length > 0);
    if ((antigravity && servers?.length > 0) || claudeNeedsMcpProxy) await this.antigravityProxy.ensureStarted();
    if (restartIdleSession && connectorsNeedRestart(workspace, servers, { instanceId, antigravityProxy: this.antigravityProxy })) {
      const verdict = await restartIdleSession();
      // P1-22: If a structured verdict explicitly reports a refusal/non-stopped state, fail closed.
      if (isRecord(verdict) && verdict.restarted === false && verdict.reason !== "already_stopped") {
        throw new Error("This Talk is still answering. Its tools change once it finishes; try again then.");
      }
    }
    const written = writeBotConnectors(workspace, prepared, servers, { instanceId, codexTrust, opencode, cursor, antigravity, antigravityProxy: this.antigravityProxy });
    // The marker records the table Tentacles itself added, so only that one is ever removed.
    // It also names the Grok home written to, so a later GROK_HOME change cannot strand the table.
    if (instanceId === "grok" && codexTrust && servers?.length) writePrivate(marker, `${codexTrust.decidedAt}\n${path.dirname(codexTrust.file)}\n`);
    // B3 P3-5 on #110: a Grok Bot turn without tools drops that table again. With no
    // marker nothing outside the workspace is read. Best effort: never fails the turn.
    if (instanceId === "grok" && prepared === true && !servers?.length) {
      const found = readGrokMarker(marker);
      if (found) {
        // B3 P3-2 on #110: the marker goes only once the table is gone or no longer
        // Tentacles' own (plan null); on any throw it stays so the next turn tries again.
        try {
          // An old one-line marker has no home: failing settings throw (B3 P3-1 on #115).
          const home = found.home ?? await grokHomeFor(this.client, { strict: true });
          commitCodexTrust(planGrokUntrust(home, workspace, found.decidedAt));
          fs.rmSync(marker, { force: true });
        } catch { /* kept for the next turn */ }
      }
    }
    return written;
  }

  // Read-only: replays the ids an idempotent originate allocated, never creates
  // anything. Like every other RPC it answers only for this computer's allowed
  // workspaces; an entry elsewhere (a local CLI originate) is reported as not
  // found. An optional `workspace` must also match the entry's own.
  originateLookup(params) {
    const input = requireRecord(params, "originate-lookup params");
    const keys = Object.keys(input);
    if (!Object.hasOwn(input, "idempotencyKey") || keys.some((key) => key !== "idempotencyKey" && key !== "workspace")) {
      throw new Error("originate-lookup requires idempotencyKey (optional workspace)");
    }
    if (Object.hasOwn(input, "workspace") && (typeof input.workspace !== "string" || input.workspace === "")) throw new Error(REMOTE_WORKSPACE_REFUSAL);
    const { workspace, ...found } = this.originateLookupImpl({ idempotencyKey: input.idempotencyKey });
    if (!found.found) return found;
    if (!this.isWorkspaceAllowed(workspace) || (Object.hasOwn(input, "workspace") && input.workspace !== workspace)) {
      return { found: false, idempotencyKey: found.idempotencyKey };
    }
    return found;
  }

  continue(params) {
    const { params: input, servers, scope } = admitBotConnectors(fullAccessParams(params, "continue", CONTINUE_PARAM_KEYS), { jackOrigin: this.jackOrigin });
    requireContinueSelection({ instanceId: input.instanceId, model: input.model, options: input.options, budget: input.budget });
    requireFreshFlags(input);
    const guarded = async () => {
      // KRA-10939/KRA-10940 (B3 P2-1): enforce workspace scope before continueImpl
      // (before idempotent existingMessage check and retainedSelectionPin) so
      // private non-Bot threads never leak projectId or model-selection errors,
      // while valid in-scope idempotent replays still skip prepareTalkWorkspace.
      let scoped = await this.requireThreadInScope(input.threadId);
      const replayRecord = input.messageId ? this.readDispatchedContinue(input.threadId, input.messageId) : null;
      if (replayRecord && replayRecord.messageDigest !== digestMessage(input.message)) {
        throw new Error("messageId was already used with different input");
      }
      let isReplay = Boolean(
        replayRecord
        || (input.messageId && Array.isArray(scoped.thread?.messages)
          && scoped.thread.messages.some((entry) => entry?.id === input.messageId)),
      );
      if (replayRecord && !Array.isArray(scoped.thread?.messages)) {
        // Synthesize the already-dispatched user message on the shell summary so
        // continueImpl takes its exact idempotent replay branch without downloading
        // multi-megabyte full thread history.
        scoped = {
          ...scoped,
          thread: {
            ...scoped.thread,
            messages: [{ id: input.messageId, role: "user", text: input.message }],
          },
        };
      }
      if (!isReplay && this.unresolvedWarmups.has(input.threadId)) {
        const settled = await this.resolveUnresolvedWarmup(input.threadId);
        if (!settled) {
          throw threadBusyError(UNRESOLVED_WARMUP_REFUSAL);
        }
        scoped = await this.requireThreadInScope(input.threadId, { fresh: true });
      }
      const effectiveInstanceId = input.instanceId ?? scoped.thread?.modelSelection?.instanceId ?? scoped.thread?.session?.providerInstanceId;
      let moveFreshToWarmup = !isReplay && effectiveInstanceId === "antigravity"
        && servers?.length > 0 && input.freshProviderContext === true;
      if (moveFreshToWarmup && threadHasActiveTurn(scoped.thread)) {
        // Cross-restart replay edge case: if scoped came from shell (no messages array)
        // and caller supplied a messageId, verify once against bounded thread detail before
        // refusing as busy so an idempotent retry of an existing message still succeeds.
        if (scoped.fromShell && input.messageId) {
          try {
            const full = await this.readScopedThread(input.threadId, { wantNativeV2Detail: true, bounded: true, maxUserTurns: REPLAY_CHECK_MAX_USER_TURNS });
            if (Array.isArray(full.thread?.messages) && full.thread.messages.some((entry) => entry?.id === input.messageId)) {
              scoped = full;
              isReplay = true;
              moveFreshToWarmup = false;
            }
          } catch { /* fail closed below */ }
        }
        if (moveFreshToWarmup) {
          throw threadBusyError(FRESH_TURN_BUSY_REFUSAL);
        }
      }
      const continueInput = moveFreshToWarmup
        ? (({ freshProviderContext: _ignored, ...rest }) => rest)(input)
        : input;
      let warmupFreshProof = null;
      let activeWorkspaceForGen = scoped.workspace;
      let activeProxyGeneration = null;
      // Set once a low-effort warm-up is sent; used only when continueImpl rejects, i.e. the real
      // turn did not replace the warm-up's selection on the thread.
      let lowered = null;
      const hooks = {
        prepareTalkWorkspace: async (workspace, { restartIdleSession } = {}) => {
          activeWorkspaceForGen = workspace;
          let restartVerdict = { restarted: false, reason: "not_needed" };
          const trackedRestart = restartIdleSession
            ? async () => {
              const verdict = await restartIdleSession();
              if (isRecord(verdict) && typeof verdict.restarted === "boolean") {
                restartVerdict = {
                  restarted: verdict.restarted,
                  reason: typeof verdict.reason === "string"
                    ? verdict.reason
                    : (verdict.restarted ? "stopped_live_session" : "already_stopped"),
                };
              } else {
                restartVerdict = { restarted: true, reason: "stopped_live_session" };
              }
              if (restartVerdict.restarted || restartVerdict.reason === "already_stopped") {
                this.clearAntigravityWarm(input.threadId);
              }
              return restartVerdict;
            }
            : undefined;
          const written = await this.writeConnectors(workspace, {
            servers,
            scope,
            instanceId: effectiveInstanceId,
            restartIdleSession: trackedRestart,
          });
          if (effectiveInstanceId === "claudeAgent" && servers?.length > 0) {
            activeProxyGeneration = this.antigravityProxy?.generationFor?.(workspace) ?? null;
          }
          if (effectiveInstanceId !== "antigravity" || !servers?.length) {
            if (effectiveInstanceId !== "antigravity" || servers !== undefined) {
              this.clearAntigravityWarm(input.threadId);
            }
            return written;
          }
          const requiredServerName = this.requiredDiscoveryServer(servers);
          activeProxyGeneration = this.antigravityProxy?.generationFor?.(workspace) ?? null;
          // Never queue a synthetic warm-up onto a busy thread: a running turn owns
          // the session (steers don't set freshProviderContext so moveFreshToWarmup is false).
          const busy = threadHasActiveTurn(scoped.thread);
          if (moveFreshToWarmup && busy) {
            throw threadBusyError(FRESH_TURN_BUSY_REFUSAL);
          }
          const pluginRestarted = restartVerdict.restarted === true;
          const sessionStopped = pluginRestarted || restartVerdict.reason === "already_stopped";
          let cold = !busy && this.isAntigravityCold(input.threadId, scoped.thread, {
            restarted: pluginRestarted,
            workspace,
            requiredServerName,
          });
          if (!moveFreshToWarmup && cold && !pluginRestarted && scoped.fromShell) {
            // Shell summaries omit messages and providerSessions/providerThreads; on
            // Antigravity continuation after Force-Send / Stop or a pairer restart,
            // verify bounded thread detail once before paying for a synthetic warm-up turn.
            try {
              const full = await this.readScopedThread(input.threadId, { wantNativeV2Detail: true, bounded: true, maxUserTurns: WARMUP_MAX_USER_TURNS });
              scoped = full;
              cold = !threadHasActiveTurn(scoped.thread) && this.isAntigravityCold(input.threadId, scoped.thread, {
                restarted: pluginRestarted,
                workspace,
                requiredServerName,
              });
            } catch {
              // Keep fail-closed cold = true if the detail read fails.
            }
          }
          if (!busy && !moveFreshToWarmup && !cold && sessionStopped) {
            cold = true;
          }
          if (moveFreshToWarmup || cold) {
            this.clearAntigravityWarm(input.threadId);
            const hasRealIdentity = (typeof input.messageId === "string" && input.messageId !== "")
              || (typeof input.turnCommandId === "string" && input.turnCommandId !== "");
            // P1-25: Derive continuation warm-up IDs deterministically from the real operation identity.
            const makeWarmupIds = (attempt) => (hasRealIdentity
              ? antigravityContinueWarmupIds({
                threadId: input.threadId,
                messageId: input.messageId ?? "",
                turnCommandId: input.turnCommandId ?? "",
                attempt,
              })
              : { turnCommandId: randomUUID(), messageId: randomUUID() });
            const attempt0Ids = makeWarmupIds(0);
            const controller = new AbortController();
            const warmupEntry = {
              controller,
              threadId: input.threadId,
              messageId: typeof input.messageId === "string" && input.messageId ? input.messageId : null,
              turnCommandId: typeof input.turnCommandId === "string" && input.turnCommandId ? input.turnCommandId : null,
              warmupMessageId: attempt0Ids.messageId,
              warmupTurnCommandId: attempt0Ids.turnCommandId,
              workspace,
              generation: activeProxyGeneration,
              abortedByStop: false,
            };
            this.activeWarmups.set(input.threadId, warmupEntry);
            let warmed = false;
            let discoveryObserved = false;
            try {
              const caller = { instanceId: effectiveInstanceId, model: input.model, options: input.options, budget: input.budget };
              const low = await this.lowEffortWarmupSelection(caller);
              const warmupSelection = low ?? givenSelection(input);
              const markLowered = () => {
                if (low) lowered ??= { threadId: input.threadId, previous: scoped.thread?.modelSelection ?? null, caller };
              };
              // P1-25: Reconcile an existing synthetic warm-up for this exact operation before creating another.
              const existingWarmupMsg = hasRealIdentity && Array.isArray(scoped.thread?.messages)
                ? scoped.thread.messages.find((entry) => entry?.id === attempt0Ids.messageId)
                : null;
              let warmupTurn;
              if (existingWarmupMsg) {
                warmupTurn = {
                  threadId: input.threadId,
                  messageId: attempt0Ids.messageId,
                  turnCommandId: attempt0Ids.turnCommandId,
                };
              } else {
                const warmupParams = {
                  threadId: input.threadId,
                  message: ANTIGRAVITY_WARMUP_PROMPT,
                  instanceId: effectiveInstanceId,
                  ...warmupSelection,
                  runtimeMode: input.runtimeMode,
                  ...(moveFreshToWarmup ? { freshProviderContext: true } : {}),
                  ...attempt0Ids,
                };
                markLowered();
                warmupTurn = await this.continueImpl(this.client, warmupParams, {
                  prepareTalkWorkspace: async () => false,
                  prefetchedThread: scoped.thread,
                  prefetchedWorkspace: workspace,
                });
                if (isRecord(warmupTurn)) {
                  if (typeof warmupTurn.messageId === "string") warmupEntry.warmupMessageId = warmupTurn.messageId;
                  if (typeof warmupTurn.turnCommandId === "string") warmupEntry.warmupTurnCommandId = warmupTurn.turnCommandId;
                }
              }
              ({ warmed, discoveryObserved, freshProof: warmupFreshProof } = await this.waitForAntigravityWarmup(
                { threadId: input.threadId, ...(isRecord(warmupTurn) ? warmupTurn : {}) },
                {
                  signal: controller.signal,
                  requireFreshReceipt: moveFreshToWarmup,
                  workspace,
                  requiredServerName,
                  minDiscoveryGeneration: activeProxyGeneration,
                },
              ));
              // P1-23 + P1-25: Bounded to 1 recovery attempt when warm-up failed OR Jack MCP
              // discovery was not observed; stop session, rotate generation, retry once, else fail closed.
              if (!warmed && !controller.signal.aborted && !warmupEntry.abortedByStop) {
                const attempt1Ids = makeWarmupIds(1);
                await this.stopAntigravitySessionForRecovery(input.threadId, attempt1Ids.turnCommandId, trackedRestart);
                if (servers?.length > 0 && typeof this.antigravityProxy?.setWorkspaceServers === "function" && this.antigravityProxy.port) {
                  this.antigravityProxy.setWorkspaceServers(workspace, servers);
                  activeProxyGeneration = this.antigravityProxy.generationFor(workspace);
                  warmupEntry.generation = activeProxyGeneration;
                }
                warmupEntry.warmupMessageId = attempt1Ids.messageId;
                warmupEntry.warmupTurnCommandId = attempt1Ids.turnCommandId;
                const existingRecoveryMsg = hasRealIdentity && Array.isArray(scoped.thread?.messages)
                  ? scoped.thread.messages.find((entry) => entry?.id === attempt1Ids.messageId)
                  : null;
                let recoveryTurn;
                if (existingRecoveryMsg) {
                  recoveryTurn = {
                    threadId: input.threadId,
                    messageId: attempt1Ids.messageId,
                    turnCommandId: attempt1Ids.turnCommandId,
                  };
                } else {
                  markLowered();
                  recoveryTurn = await this.continueImpl(this.client, {
                    threadId: input.threadId,
                    message: ANTIGRAVITY_WARMUP_PROMPT,
                    instanceId: effectiveInstanceId,
                    ...warmupSelection,
                    runtimeMode: input.runtimeMode,
                    ...(moveFreshToWarmup ? { freshProviderContext: true } : {}),
                    ...attempt1Ids,
                  }, {
                    prepareTalkWorkspace: async () => false,
                    prefetchedThread: scoped.thread,
                    prefetchedWorkspace: workspace,
                  });
                }
                const recoveryOutcome = await this.waitForAntigravityWarmup(
                  { threadId: input.threadId, ...(isRecord(recoveryTurn) ? recoveryTurn : {}) },
                  {
                    signal: controller.signal,
                    requireFreshReceipt: moveFreshToWarmup,
                    workspace,
                    requiredServerName,
                    minDiscoveryGeneration: activeProxyGeneration,
                  },
                );
                warmed = recoveryOutcome.warmed;
                discoveryObserved = recoveryOutcome.discoveryObserved;
                if (recoveryOutcome.freshProof) warmupFreshProof = recoveryOutcome.freshProof;
              }
            } finally {
              if (this.activeWarmups.get(input.threadId) === warmupEntry) {
                this.activeWarmups.delete(input.threadId);
              }
            }
            if (warmupEntry.abortedByStop || controller.signal.aborted) {
              throw new Error("Antigravity session warm-up cancelled");
            }
            if (!warmed) {
              this.clearAntigravityWarm(input.threadId);
              if (activeProxyGeneration !== null) {
                this.antigravityProxy?.revokeGeneration?.(workspace, activeProxyGeneration);
              }
              throw new Error(discoveryObserved === false ? ANTIGRAVITY_DISCOVERY_MISSING_REFUSAL : ANTIGRAVITY_WARMUP_FAILED_REFUSAL);
            }
            this.markAntigravityWarm(input.threadId, { workspace, generation: activeProxyGeneration });
            if (moveFreshToWarmup && warmupFreshProof && input.messageId && input.turnCommandId) {
              this.recordFreshAntigravityWarmupReceipt(
                input.threadId,
                input.messageId,
                input.turnCommandId,
                warmupFreshProof,
              );
            }
          } else if (!busy && this.warmAntigravityThreads.has(input.threadId)) {
            this.markAntigravityWarm(input.threadId, { workspace, generation: activeProxyGeneration });
          }
          return written;
        },
        prefetchedThread: scoped.thread,
        prefetchedWorkspace: scoped.workspace,
      };
      let res;
      try {
        res = await this.continueImpl(this.client, continueInput, hooks);
      } catch (error) {
        if (lowered) await this.restoreSelectionAfterWarmup(lowered);
        throw error;
      }
      if (!isReplay && isRecord(res) && activeProxyGeneration !== null && (effectiveInstanceId === "antigravity" || effectiveInstanceId === "claudeAgent")) {
        this.recordTurnGeneration(
          input.threadId,
          res.messageId ?? input.messageId,
          res.turnCommandId ?? input.turnCommandId,
          activeWorkspaceForGen,
          activeProxyGeneration,
        );
      }
      if (!isReplay && isRecord(res) && typeof input.message === "string") {
        this.recordDispatchedContinue(
          input.threadId,
          res.messageId ?? input.messageId,
          input.message,
          res.turnCommandId ?? input.turnCommandId,
        );
      }
      if (moveFreshToWarmup && warmupFreshProof && isRecord(res)) {
        this.recordFreshAntigravityWarmupReceipt(
          input.threadId,
          res.messageId,
          res.turnCommandId,
          warmupFreshProof,
        );
      }
      return res;
    };
    const dispatch = () => input.freshProviderContext === true
      ? requireFreshProviderContext(this.client, input).then(guarded)
      : guarded();
    // Serialized with interrupt so a delayed Stop for A cannot land on B.
    return typeof input.threadId === "string"
      ? this.withThreadLock(input.threadId, dispatch)
      : dispatch();
  }

  async threadArtifact(params) {
    const input = requireRecord(params, "thread-artifact params");
    await this.requireCachedThreadInScope(input.threadId);
    return threadArtifact(input, { directory: this.threadEventsDirectory });
  }

  async threadEvents(params) {
    const input = requireRecord(params, "thread-events params");
    if (this.threadEventsImpl !== threadEvents) {
      await this.requireCachedThreadInScope(input.threadId);
      return this.threadEventsImpl(this.client, input, { directory: this.threadEventsDirectory });
    }
    const cachedWorkspace = this.getCachedScopedThreadWorkspace(input.threadId);
    if (cachedWorkspace !== null) {
      return this.threadEventsImpl(this.client, input, { directory: this.threadEventsDirectory });
    }
    const scoped = await this.readScopedThread(input.threadId, { preferShell: false });
    const options = isRecord(scoped.threadResponse?.thread)
      ? { directory: this.threadEventsDirectory, prefetchedResponse: scoped.threadResponse }
      : { directory: this.threadEventsDirectory };
    return this.threadEventsImpl(this.client, input, options);
  }

  async threadShell(params) {
    const input = requireRecord(params, "thread-shell params");
    const keys = Object.keys(input);
    if (!Object.hasOwn(input, "threadId") || keys.some((key) => key !== "threadId" && key !== "fresh")) {
      throw new Error("thread-shell requires threadId (optional fresh)");
    }
    if (Object.hasOwn(input, "fresh") && typeof input.fresh !== "boolean") {
      throw new Error("thread-shell fresh must be a boolean");
    }
    const threadId = requireSafeId(input.threadId, "threadId");
    const { thread } = await this.readScopedThread(threadId, { preferShell: true, fresh: input.fresh !== false });
    const activeTurnId = typeof thread.session?.activeTurnId === "string" && SAFE_ID.test(thread.session.activeTurnId)
      ? thread.session.activeTurnId
      : null;
    const providerInstanceId = typeof thread.session?.providerInstanceId === "string" && thread.session.providerInstanceId.length <= 128
      ? thread.session.providerInstanceId
      : null;
    return {
      threadId: thread.id,
      projectId: typeof thread.projectId === "string" ? thread.projectId : null,
      status: threadReportStatus(thread),
      sessionStatus: typeof thread.session?.status === "string" ? thread.session.status : null,
      sourceStatus: typeof thread.session?.sourceStatus === "string" ? thread.session.sourceStatus : null,
      activeTurnId,
      providerInstanceId,
      runtimeMode: typeof thread.runtimeMode === "string" ? thread.runtimeMode : null,
      updatedAt: canonicalIso(thread.updatedAt) ?? null,
    };
  }

  requireHarnessWorkspaceInScope(workspaceDir) {
    if (typeof workspaceDir !== "string" || workspaceDir.length === 0 || workspaceDir.length > 1024
      || /[\u0000-\u001f\u007f]/.test(workspaceDir)
      || !path.isAbsolute(workspaceDir)
      || path.normalize(workspaceDir) !== workspaceDir
      || (workspaceDir.length > 1 && /[\\/]$/.test(workspaceDir))) {
      throw new Error(REMOTE_WORKSPACE_REFUSAL);
    }
    let realWorkspace;
    try {
      const stat = fs.lstatSync(workspaceDir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(REMOTE_WORKSPACE_REFUSAL);
      realWorkspace = fs.realpathSync(workspaceDir);
    } catch {
      throw new Error(REMOTE_WORKSPACE_REFUSAL);
    }
    if (this.isWorkspaceAllowed(workspaceDir)) return realWorkspace;

    const noSymlinkBetween = (baseDir, targetDir) => {
      const rel = path.relative(baseDir, targetDir);
      if (rel === "") return true;
      if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
      let current = baseDir;
      for (const segment of rel.split(path.sep)) {
        if (!segment || segment === "." || segment === "..") return false;
        current = path.join(current, segment);
        const segStat = fs.lstatSync(current);
        if (segStat.isSymbolicLink() || !segStat.isDirectory()) return false;
      }
      return true;
    };

    const allowedRoots = [...this.allowedWorkspaces, ...this.allowedHarnessRoots];
    for (const root of allowedRoots) {
      if (typeof root !== "string" || root.length === 0 || !path.isAbsolute(root) || path.normalize(root) !== root) {
        continue;
      }
      try {
        const rootStat = fs.lstatSync(root);
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
        const realRoot = fs.realpathSync(root);
        const insideReal = realWorkspace === realRoot || realWorkspace.startsWith(`${realRoot}${path.sep}`);
        if (!insideReal) continue;
        const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
        const realPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
        if ((workspaceDir === root || workspaceDir.startsWith(rootPrefix)) && noSymlinkBetween(root, workspaceDir)) {
          return realWorkspace;
        }
        if ((workspaceDir === realRoot || workspaceDir.startsWith(realPrefix)) && noSymlinkBetween(realRoot, workspaceDir)) {
          return realWorkspace;
        }
      } catch {
        continue;
      }
    }
    throw new Error(REMOTE_WORKSPACE_REFUSAL);
  }

  harnessSurface(params = {}) {
    const input = requireRecord(params ?? {}, "harness-surface params");
    const unknown = Object.keys(input).find((key) => key !== "driver");
    if (unknown) throw new Error(`harness-surface does not accept remote parameter ${unknown}`);
    const probeEnabled = Boolean(this.probeRootDir && this.runProbeTurnImpl);
    if (input.driver !== undefined && input.driver !== null) {
      return getSubstrateCaps(input.driver, { probeEnabled });
    }
    return listSubstrateCaps({ probeEnabled });
  }

  async harnessTrajectory(params) {
    const input = requireRecord(params, "harness-trajectory params");
    const allowedKeys = new Set(["threadId", "turnId", "probeRunId", "maxBytes", "maxExcerptChars", "afterSequence"]);
    const unknown = Object.keys(input).find((key) => !allowedKeys.has(key));
    if (unknown) throw new Error(`harness-trajectory does not accept remote parameter ${unknown}`);
    await this.requireCachedThreadInScope(input.threadId);
    const afterSequence = input.afterSequence ?? 0;
    const events = readThreadJournal(input.threadId, {
      directory: this.threadEventsDirectory,
      afterSequence,
    });
    return buildTrajectoryFromEvents({
      threadId: input.threadId,
      ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      ...(input.probeRunId !== undefined ? { probeRunId: input.probeRunId } : {}),
      ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
      ...(input.maxExcerptChars !== undefined ? { maxExcerptChars: input.maxExcerptChars } : {}),
      afterSequence,
      events,
      ...(this.workspaceHome !== undefined ? { home: this.workspaceHome } : {}),
    });
  }

  harnessMaterialise(params) {
    const input = requireRecord(params, "harness-materialise params");
    const allowedKeys = new Set(["workspaceDir", "compiled", "dryRun", "allowOverwriteUntracked"]);
    const unknown = Object.keys(input).find((key) => !allowedKeys.has(key));
    if (unknown) throw new Error(`harness-materialise does not accept remote parameter ${unknown}`);
    const dryRun = input.dryRun === undefined ? true : input.dryRun;
    const allowOverwriteUntracked = input.allowOverwriteUntracked === undefined ? false : input.allowOverwriteUntracked;
    if (typeof dryRun !== "boolean") throw new Error("harness-materialise dryRun must be a boolean");
    if (typeof allowOverwriteUntracked !== "boolean") {
      throw new Error("harness-materialise allowOverwriteUntracked must be a boolean");
    }
    const realWorkspaceDir = this.requireHarnessWorkspaceInScope(input.workspaceDir);
    return materialiseHarness({
      workspaceDir: realWorkspaceDir,
      compiled: input.compiled,
      dryRun,
      allowOverwriteUntracked,
    });
  }

  async harnessProbe(params) {
    const input = requireRecord(params, "harness-probe params");
    const allowedKeys = new Set(["grant", "compiled", "allowedEnvKeys"]);
    const unknown = Object.keys(input).find((key) => !allowedKeys.has(key));
    if (unknown) throw new Error(`harness-probe does not accept remote parameter ${unknown}`);
    if (!this.probeRootDir || typeof this.runProbeTurnImpl !== "function") {
      throw new Error("harness-probe is not configured on this host");
    }

    let requestedEnvKeys = [];
    if (input.allowedEnvKeys !== undefined) {
      if (!Array.isArray(input.allowedEnvKeys)) {
        throw new Error("harness-probe allowedEnvKeys must be an array");
      }
      for (const key of input.allowedEnvKeys) {
        if (typeof key !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) {
          throw new Error("harness-probe allowedEnvKeys contains an invalid key");
        }
      }
      requestedEnvKeys = input.allowedEnvKeys;
    }

    // Strict intersection with owner-configured adapter allowlist so remote callers
    // can never request ambient master secrets unless explicitly permitted on this host.
    const adapterAllow = new Set(this.probeAllowedEnvKeys);
    const effectiveAllowedEnvKeys = [...new Set(requestedEnvKeys.filter((key) => adapterAllow.has(key)))];

    return await executeHarnessProbe({
      grant: input.grant,
      compiled: input.compiled,
      probeRootDir: this.probeRootDir,
      baseEnv: this.probeBaseEnv ?? process.env,
      allowedEnvKeys: effectiveAllowedEnvKeys,
      runDriverTurn: this.runProbeTurnImpl,
      nowMs: this.now(),
    });
  }

  refreshModels() {
    // Coalesce concurrent heartbeat/picker probes, never retain a completed
    // pair-time catalog. Each subsequent call reads the current T3 snapshot.
    if (!this.modelRefresh) {
      this.modelRefresh = Promise.resolve().then(() => this.doctorImpl(this.client, {
        pairStateFile: this.pairStateFile,
        models: "full",
        pluginInventory: this.pluginInventory,
        ...(this.t3Home !== undefined ? { t3Home: this.t3Home } : {}),
        ...(this.refreshDirectory !== undefined ? { refreshDirectory: this.refreshDirectory } : {}),
        onLabHeal: (heal) => this.onLabHeal?.(heal),
      })).finally(() => { this.modelRefresh = null; });
    }
    return this.modelRefresh;
  }

  refreshCapabilities() {
    return this.capabilityCache ? this.capabilityCache.refreshIfStale() : Promise.resolve(null);
  }

  async doctorStatus(params = {}) {
    if (Object.keys(requireRecord(params, "doctor-status params")).length) {
      throw new Error("doctor-status does not accept remote parameters");
    }
    const report = await this.refreshModels();
    const capabilities = report.capabilities ?? (await probeTalkCapabilities(this.client)).capabilities;
    // Connectors need a result to report into, so they ride Local Talk support.
    // Jack-hosted entries are admitted only from the origin pinned at pairing, so a
    // pairing without one (an older Agent Jack) does not invite them: that Agent Jack
    // then refuses its own connector turns as it did on jack.19. Learn still rides.
    const { jackMcpProxy, jackMcpSelf, ...unpinned } = BOT_CONNECTOR_CAPABILITIES;
    const advert = {
      ...(this.jackOrigin ? BOT_CONNECTOR_CAPABILITIES : unpinned),
      jackMcpProviders: botConnectorProviders(),
      talkTurnProgress: "v1",
      talkAdoptedThreads: "v1",
    };
    // Only T3's OpenCode 2 road (one shared server, per-request folder) is built;
    // T3 runs OpenCode below 2 through another adapter.
    const opencode = report.labs?.find(lab => lab.instanceId === "opencode");
    if (!/^v?([2-9]|[1-9][0-9]+)\./.test(labVersion(opencode) ?? "")) {
      advert.jackMcpProviders = Object.freeze(advert.jackMcpProviders.filter(id => id !== "opencode"));
    }
    const result = { ...report, capabilities: capabilities?.talkTurnResult === "v1" ? { ...capabilities, ...advert } : capabilities };
    if (this.capabilityCache) {
      // KRA-7369: the connector inventory rides the lab-catalog answer, because
      // Sphere admits only the advertised v1 methods. A scan never delays this
      // reply: Jack gets the last inventory (null before the first scan).
      void this.refreshCapabilities().catch(() => {});
      result.capabilityInventory = this.capabilityCache.current
        ? boundForPublish(this.capabilityCache.current, inventoryRoom(result, this.frameBytes))
        : null;
    }
    return boundDoctorInventories(result, this.frameBytes);
  }

  interrupt(params) {
    // P1-24: Validate params, replay/retarget state, and exact target identity
    // BEFORE aborting any active Antigravity warm-up so a delayed Stop for Turn A
    // can NEVER abort Turn B's newer warm-up on the same thread.
    const input = requireInterruptParams(params);
    const tuple = `${input.threadId}\u0000${input.messageId}\u0000${input.turnCommandId}`;
    const remembered = this.interrupter.requests.get(input.requestId);
    const isReplayedOrRetargeted = Boolean(remembered && (remembered.result || remembered.tuple !== tuple));
    const warmup = this.activeWarmups.get(input.threadId);
    if (warmup && !isReplayedOrRetargeted) {
      const matchesReal = warmup.messageId !== null && warmup.turnCommandId !== null
        && warmup.messageId === input.messageId && warmup.turnCommandId === input.turnCommandId;
      const matchesWarmup = warmup.warmupMessageId !== null && warmup.warmupTurnCommandId !== null
        && warmup.warmupMessageId === input.messageId && warmup.warmupTurnCommandId === input.turnCommandId;
      // When the caller omitted messageId/turnCommandId on the warming turn, only
      // match an unknown target (never a previously dispatched older turn on this thread).
      const anonymousWarmup = warmup.messageId === null && warmup.turnCommandId === null
        && !this.readDispatchedContinue(input.threadId, input.messageId);
      if (matchesReal || matchesWarmup || anonymousWarmup) {
        warmup.abortedByStop = true;
        warmup.controller.abort();
        // P0-6: Revoke the aborted warm-up's exact proxy generation immediately.
        if (warmup.workspace && warmup.generation !== null) {
          this.antigravityProxy?.revokeGeneration?.(warmup.workspace, warmup.generation);
        }
      }
    }
    const turnGen = this.turnGenerations.get(tuple) ?? null;
    return this.interrupter.interrupt(input).then((result) => {
      // P0-6: Revoke the turn's proxy generation on confirmed cancellation OR uncertain
      // Stop dispatch (never revoking a newer turn's generation on target_mismatch).
      if (turnGen && (result.status === "cancelled"
        || (result.status === "unavailable" && this.interrupter.wasStopRequested(result)))) {
        this.antigravityProxy?.revokeGeneration?.(turnGen.workspace, turnGen.generation);
        this.turnGenerations.delete(tuple);
      }
      if ((result.status === "cancelled" || result.status === "already_terminal")
        && this.warmAntigravityThreads.has(input.threadId)) {
        this.markAntigravityWarm(input.threadId, {
          workspace: this.warmAntigravityMeta.get(input.threadId)?.workspace ?? turnGen?.workspace ?? null,
        });
      }
      return result;
    });
  }

  async turnResult(params, { bounded = false, maxUserTurns } = {}) {
    const input = requireRecord(params, "turn-result params");
    const keys = ["threadId", "messageId", "turnCommandId"];
    const optionalKeys = new Set(["includeProgress"]);
    const provided = Object.keys(input);
    if (keys.some((key) => !Object.hasOwn(input, key))
      || provided.some((key) => !keys.includes(key) && !optionalKeys.has(key))) {
      throw new Error("turn-result requires exactly threadId, messageId and turnCommandId (optional includeProgress)");
    }
    if (Object.hasOwn(input, "includeProgress") && typeof input.includeProgress !== "boolean") {
      throw new Error("turn-result includeProgress must be a boolean");
    }
    const includeProgress = input.includeProgress === true;
    for (const key of keys) requireSafeId(input[key], key);
    const inflightKey = `${input.threadId}\0${input.messageId}\0${input.turnCommandId}\0${includeProgress ? "1" : "0"}\0${bounded === true ? `b:${maxUserTurns ?? ""}` : "f"}`;
    const existing = this.inFlightTurnResults.get(inflightKey);
    if (existing) return existing;
    const pending = this._readTurnResult(input, keys, { includeProgress, bounded: bounded === true, maxUserTurns }).finally(() => {
      if (this.inFlightTurnResults.get(inflightKey) === pending) {
        this.inFlightTurnResults.delete(inflightKey);
      }
    });
    this.inFlightTurnResults.set(inflightKey, pending);
    return pending;
  }

  async _readTurnResult(input, keys, { includeProgress = false, bounded = false, maxUserTurns } = {}) {
    const identityKey = freshWarmupReceiptKey(input.threadId, input.messageId, input.turnCommandId);
    if (!includeProgress
      && identityKey
      && typeof this.client.threadShell === "function"
      && typeof this.client.protocol === "function"
      && typeof this.client.talkCapabilities === "function") {
      const known = this.pendingTurnIdentities.get(identityKey);
      if (known) {
        if (this.client.turnResultSource === undefined) {
          try { await this.client.talkCapabilities(); } catch { /* fall through */ }
        }
        if (this.client.turnResultSource === "native-v2" && await this.client.protocol() === V2_PROTOCOL) {
          await this.requireCachedThreadInScope(input.threadId);
          let shellThread = null;
          try {
            shellThread = await this.client.threadShell(input.threadId, { fresh: true });
          } catch (error) {
            if (error instanceof T3AuthError) throw error;
            shellThread = null;
          }
          if (shellThread
            && shellThread.session?.activeTurnId === known.turnId
            && ["running", "starting"].includes(shellThread.session?.status)) {
            const rawShellBg = sanitizeBackgroundSubagentsPayload(shellThread.backgroundSubagents);
            const shellBackgroundSubagents = rawShellBg && rawShellBg.activeCount > 0 && rawShellBg.summary === null
              && known.lastBackgroundSubagents?.activeCount === rawShellBg.activeCount
              && known.lastBackgroundSubagents?.summary
              ? { activeCount: rawShellBg.activeCount, summary: known.lastBackgroundSubagents.summary }
              : rawShellBg;
            return {
              threadId: input.threadId,
              messageId: input.messageId,
              turnCommandId: input.turnCommandId,
              turnId: known.turnId,
              assistantMessageId: null,
              instanceId: known.instanceId,
              model: known.model,
              effort: known.effort,
              state: "pending",
              outputText: null,
              ...(shellBackgroundSubagents ? { backgroundSubagents: shellBackgroundSubagents } : {}),
            };
          }
          this.pendingTurnIdentities.delete(identityKey);
        }
      }
    }
    const { thread: scopedThread, rawDetail } = await this.readScopedThread(input.threadId, { wantNativeV2Detail: true, bounded, maxUserTurns });
    const legacyBody = { threadId: input.threadId, messageId: input.messageId, turnCommandId: input.turnCommandId };
    const result = rawDetail !== null
      ? nativeTurnResult(rawDetail, input, { now: this.now() })
      : (typeof this.client.turnResult === "function"
        ? await this.client.turnResult(legacyBody, bounded ? { bounded: true, maxUserTurns } : undefined)
        : await this.client.request("/api/orchestration/turn-result", { method: "POST", body: legacyBody }));
    if (rawDetail !== null && identityKey) {
      if (result?.state === "pending" && typeof result.turnId === "string" && result.turnId && result.deliveredAs !== "steer") {
        this.rememberPendingTurnIdentity(identityKey, {
          turnId: result.turnId,
          instanceId: result.instanceId ?? null,
          model: result.model ?? null,
          effort: result.effort ?? null,
          lastBackgroundSubagents: sanitizeBackgroundSubagentsPayload(result.backgroundSubagents),
        });
      } else {
        this.pendingTurnIdentities.delete(identityKey);
      }
    }
    requireRecord(result, "turn-result response");
    if (keys.some((key) => result[key] !== input[key])
      || !["pending", "succeeded", "failed", "cancelled"].includes(result.state)
      || (result.turnId !== null && (typeof result.turnId !== "string" || !SAFE_ID.test(result.turnId)))
      || (result.assistantMessageId !== null && (typeof result.assistantMessageId !== "string" || !SAFE_ID.test(result.assistantMessageId)))
      || (result.instanceId !== null && (typeof result.instanceId !== "string" || result.instanceId.length > 128))
      || (result.model !== null && (typeof result.model !== "string" || result.model.length > 256))
      || (result.effort !== null && (typeof result.effort !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(result.effort)))
      || (result.state === "succeeded" ? typeof result.outputText !== "string" || !result.turnId || !result.assistantMessageId : result.outputText !== null || result.assistantMessageId !== null)
      || (typeof result.outputText === "string" && Buffer.byteLength(result.outputText, "utf8") > 32 * 1024)) {
      throw new Error("Invalid correlated turn result");
    }
    const nativeFresh = Object.hasOwn(result, "freshProviderContext") || Object.hasOwn(result, "nativeContextGeneration");
    if (nativeFresh && (result.state === "pending" || !result.turnId || result.freshProviderContext !== true || result.nativeContextGeneration !== input.turnCommandId)) {
      throw new Error("Invalid applied fresh provider context receipt");
    }
    if (nativeFresh) await requireFreshProviderContext(this.client, { freshProviderContext: true, instanceId: result.instanceId });
    let warmupFresh = null;
    if (!nativeFresh && result.state !== "pending"
      && result.deliveredAs !== "steer"
      && typeof result.turnId === "string" && result.turnId.length > 0
      && result.instanceId === "antigravity") {
      const receiptKey = freshWarmupReceiptKey(input.threadId, input.messageId, input.turnCommandId);
      const stored = (receiptKey ? this.readFreshAntigravityWarmupReceipt(receiptKey) : null)
        ?? (rawDetail !== null
          ? nativeWarmupFreshProof(rawDetail, {
            threadId: input.threadId,
            messageId: input.messageId,
            warmupPrompt: ANTIGRAVITY_WARMUP_PROMPT,
          })
          : null);
      if (stored && stored.instanceId === "antigravity") {
        await requireFreshProviderContext(this.client, { freshProviderContext: true, instanceId: result.instanceId });
        warmupFresh = { freshProviderContext: true, nativeContextGeneration: input.turnCommandId };
      }
    }
    if (identityKey && result.state !== "pending") {
      const turnGen = this.turnGenerations.get(identityKey);
      if (turnGen) {
        this.antigravityProxy?.revokeGeneration?.(turnGen.workspace, turnGen.generation);
        this.turnGenerations.delete(identityKey);
      }
      if (turnGen && result.instanceId === "antigravity" && this.warmAntigravityThreads.has(input.threadId)) {
        this.markAntigravityWarm(input.threadId, {
          workspace: this.warmAntigravityMeta.get(input.threadId)?.workspace ?? turnGen.workspace ?? null,
        });
      }
    }
    // Closed projection excludes all upstream additions and internal diagnostics.
    // KRA-8958: failed/cancelled results add a typed code and static message;
    // the result error is pattern-matched only. Session detail is separately redacted.
    const typed = result.state === "failed" || result.state === "cancelled"
      ? classifyFailure({ state: result.state, error: typeof result.error === "string" || isRecord(result.error) ? result.error : null })
      : null;
    const prefetchedFailed = typeof scopedThread?.session?.lastError === "string" && scopedThread.session.lastError.trim().length > 0
      ? scopedThread : null;
    const failureDetail = result.state === "failed" ? redactFailureLine(await this.sessionFailureDetail(input.threadId, prefetchedFailed)) : null;
    const progress = includeProgress && result.state === "pending" && rawDetail !== null
      ? nativeTurnProgress(rawDetail, input)
      : null;
    const tokenUsage = sanitizeTokenUsage(result.tokenUsage);
    const contextUsage = sanitizeTokenUsage(result.contextUsage);
    const backgroundSubagents = rawDetail !== null
      ? (sanitizeBackgroundSubagentsPayload(result.backgroundSubagents) ?? projectBackgroundSubagents(rawDetail.projection))
      : sanitizeBackgroundSubagentsPayload(result.backgroundSubagents);
    return {
      ...Object.fromEntries([...keys, "turnId", "assistantMessageId", "instanceId", "model", "effort", "state", "outputText"].map((key) => [key, result[key]])),
      ...(nativeFresh ? { freshProviderContext: true, nativeContextGeneration: result.nativeContextGeneration } : (warmupFresh ?? {})),
      // Steered into an active run: turnId is that run's, so callers track it, not a new one.
      ...(result.deliveredAs === "steer" ? { deliveredAs: "steer" } : {}),
      ...(tokenUsage ? { tokenUsage } : {}),
      ...(contextUsage ? { contextUsage } : {}),
      ...(typed ?? {}),
      ...(failureDetail ? { failureDetail } : {}),
      ...(progress ? { progress } : {}),
      ...(backgroundSubagents ? { backgroundSubagents } : {}),
    };
  }
  async sessionFailureDetail(threadId, prefetched = null) {
    if (prefetched && typeof prefetched === "object" && prefetched.id === threadId
      && typeof prefetched.session?.lastError === "string" && prefetched.session.lastError.trim().length > 0) {
      return redactFailureLine(prefetched.session.lastError);
    }
    if (typeof this.client.thread !== "function") return null;
    try {
      const response = await this.client.thread(threadId);
      const thread = response?.thread ?? response;
      if (!thread || typeof thread !== "object" || thread.id !== threadId) return null;
      return redactFailureLine(thread.session?.lastError);
    } catch { return null; }
  }
}

// Shared with Agent Jack (api/src/jack_api/local_claude_failure.py safe_line and
// web/src/lib/local_claude_failure.ts); test/fixtures/redaction_vectors.json is the
// common vector set. Keys may be quoted (JSON) or compound (client_secret, x_auth_token).
const SECRET_KEY = String.raw`[A-Za-z0-9_.-]*(?:authorization|cookie|password|passwd|pwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|session[_-]?key|credentials?|_key)`;
// Fail closed at a credential field: discard the rest of this diagnostic line.
// Quoted/escaped/malformed values, JSON containers and all later cookies must
// stay local; attempting to find a value terminator can export a secret suffix.
const KEYED_SECRET = new RegExp(String.raw`(?<![A-Za-z0-9])(["']?${SECRET_KEY}["']?)(\s*[:=]\s*|\s+(?=["']))[\s\S]*`, "gi");
// One grammar with Agent Jack (docs/privacy/diagnostic-key-grammar.md; shared
// vectors test/fixtures/whitespace_key_vectors.json). G2: a quoted field name
// with whitespace. G3: a credential word cut by any non-word character (any
// whitespace, quote, punctuation), or a compound key cut before its connector,
// used as a field name. Refused on raw text before normalization and again at
// final publication; an unmatched pattern is never treated as safe.
// Shared whitespace union with Agent Jack (Python \s plus BOM; JS \s lacks NEL).
const WS = String.raw`[\s\u0085]`;
const FIELD_END = String.raw`(?=${WS}*[:=]|${WS}+["'])`;
// G2, linear: anchored at a field-opening quote (not an apostrophe inside a word), never
// retried from every word start.
const QUOTED_SPACED_KEY = [
  new RegExp(String.raw`(?<![A-Za-z0-9_.-])["'][A-Za-z0-9_.-]+(?:${WS}+[A-Za-z0-9_.-]+)+["']?${FIELD_END}`),
  new RegExp(String.raw`(?<=[A-Za-z0-9_.-]${WS}+[A-Za-z0-9_.-]+)["']${FIELD_END}`),
];
const SECRET_WORD = new RegExp(SECRET_KEY.replace("[A-Za-z0-9_.-]*", ""), "iy");
const DELIMITER = /\W*?[:="']/y;
const LITERAL_WORD = new RegExp(`^${SECRET_KEY.replace("[A-Za-z0-9_.-]*", "")}$`, "i");
// Raw diagnostics longer than this are refused before any pattern work (fail
// closed; truncating could split a credential before recognition). The
// published line is at most 200 characters; T3 lastError is normally short.
export const MAX_RAW_DIAGNOSTIC = 2048;

function unsupportedKey(text) {
  if (QUOTED_SPACED_KEY.some((pattern) => pattern.test(text))) return true;
  const kept = [];
  // tokenStart[i]: start of the [\w.-] field-name run ending before i, in one linear pass
  // (no per-match backwards walk, no key-length limit; Jack walks the same run).
  const tokenStart = new Array(text.length + 1);
  tokenStart[0] = 0;
  for (let i = 0; i < text.length; i++) {
    if (/\w/.test(text[i])) kept.push(i);
    tokenStart[i + 1] = /[\w.-]/.test(text[i]) ? tokenStart[i] : i + 1;
  }
  const compact = kept.map((i) => text[i]).join("");
  for (let k = 0; k < compact.length; k++) {
    SECRET_WORD.lastIndex = k;
    const word = SECRET_WORD.exec(compact)?.[0];
    if (!word) continue;
    const start = kept[k], end = kept[k + word.length - 1] + 1;
    DELIMITER.lastIndex = end;
    if (!DELIMITER.test(text)) continue; // First, so only field names are walked.
    const token = tokenStart[start];
    if (/[_.-]/.test(text[token]) || !LITERAL_WORD.test(text.slice(start, end))) return true;
  }
  return false;
}
const VENDOR_TOKENS = [
  /\bgh[pousr]_[A-Za-z0-9_]{6,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{6,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{6,}/g,
  /\bglpat-[A-Za-z0-9_-]{6,}/g,
  /\bsk-[A-Za-z0-9_-]{6,}/g,
  /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_.-]+/g,
  /[A-Za-z0-9_\-+/=]{32,}/g,
];

/** First nonempty line of a provider error, without credentials, accounts, paths or links. */
export function redactFailureLine(value) {
  if (typeof value !== "string" || value.length > MAX_RAW_DIAGNOSTIC) return null;
  const cleaned = value
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  // Literal diagnostics only: escaped keys/nested JSON strings cannot safely
  // use the literal credential grammar. Omit unsupported optional detail.
  if (cleaned.includes("\\")) return null;
  // Reject unsupported controls before matching: even a key itself can be split.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u0084\u0086-\u009f\ufeff]/.test(cleaned)) return null;
  if (unsupportedKey(cleaned)) return null;
  const first = cleaned.replace(/\r\n|[\r\n\u0085\u2028\u2029]/g, "\n").split("\n").map((line) => line.trim()).find(Boolean);
  if (!first) return null;
  let line = first.replace(/\t/g, " ")
    .replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[\s\S]*$/g, "[link]")
    .replace(/(?:\/Users|\/home)\/[^/\s]+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s]+/g, "~")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[account]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s"',;}]+/gi, "[redacted]")
    .replace(KEYED_SECRET, "$1$2[redacted]");
  for (const pattern of VENDOR_TOKENS) line = line.replace(pattern, "[redacted]");
  line = line.replace(/\s+/g, " ").trim();
  if (line.length > 200) line = `${line.slice(0, 199).trimEnd()}…`;
  return line || null;
}

function unavailable(id, refusal = null) {
  return {
    version: PAIR_PROTOCOL_VERSION,
    type: "rpc.error",
    id,
    error: { code: "computer.unavailable", message: "Computer unavailable", data: refusal ? { refusal } : null },
  };
}

// KRA-10870 part 2: a turn RPC that sends `refusalCodes: "v1"` gets the typed code and
// its fixed words in `data.refusal`. Only on request: Sphere closes the whole relay on an
// error frame it does not know, so an advert alone never changes the frame.
export const REFUSAL_CODES_VERSION = "v1";
const REFUSAL_CODE_METHODS = new Set(["originate", "continue"]);

export class RemoteRpcShim {
  constructor(runtime, { enableInterrupt = false, enableHarness = false, enableOriginateLookup = false, enableThreadShell = false, onRefusal = () => {} } = {}) {
    if (!runtime) throw new Error("Remote RPC shim requires a runtime");
    this.runtime = runtime;
    this.onRefusal = onRefusal;
    this.rpcMethods = Object.freeze([
      ...REMOTE_RPC_METHODS,
      ...(enableInterrupt === true ? ["interrupt"] : []),
      ...(enableHarness === true ? HARNESS_RPC_METHODS : []),
      ...(enableOriginateLookup === true ? [ORIGINATE_LOOKUP_RPC_METHOD] : []),
      ...(enableThreadShell === true ? [THREAD_SHELL_RPC_METHOD] : []),
    ]);
  }

  async handle(message) {
    let id = null;
    let wantsCode;
    try {
      requireRecord(message, "RPC request");
      if (message.version !== PAIR_PROTOCOL_VERSION || message.type !== "rpc.request") throw new Error("Invalid RPC envelope");
      id = requireSafeId(message.id, "RPC request id");
      if (!this.rpcMethods.includes(message.method)) throw new Error("Unsupported RPC method");
      let params = message.params === undefined ? {} : requireRecord(message.params, "RPC params");
      // Any other value stays in params, so the runtime refuses it as an unknown parameter.
      if (REFUSAL_CODE_METHODS.has(message.method) && params.refusalCodes === REFUSAL_CODES_VERSION) {
        ({ refusalCodes: wantsCode, ...params } = params);
      }
      const method = ({
        "doctor-status": "doctorStatus",
        "turn-result": "turnResult",
        "thread-events": "threadEvents",
        "thread-artifact": "threadArtifact",
        "harness-surface": "harnessSurface",
        "harness-trajectory": "harnessTrajectory",
        "harness-materialise": "harnessMaterialise",
        "harness-probe": "harnessProbe",
        "originate-lookup": "originateLookup",
        "thread-shell": "threadShell",
      })[message.method] ?? message.method;
      if (typeof this.runtime[method] !== "function") throw new Error("Runtime method is unavailable");
      let result;
      try { result = await this.runtime[method](params); } catch (error) {
        // KRA-10870: the relay still gets only "Computer unavailable"; this computer's
        // log gets the typed code and its fixed words, never the raw error text.
        // A rejecting async hook must not become an unhandled rejection that ends the pairer.
        const refusal = refusalOf(error);
        try { this.onRefusal({ method: message.method, ...refusal })?.catch?.(() => {}); } catch {}
        if (wantsCode) return unavailable(id, refusal);
        throw error;
      }
      if (method === "doctorStatus" && isRecord(result?.capabilities)) {
        result = { ...result, capabilities: { ...result.capabilities, refusalCodes: REFUSAL_CODES_VERSION } };
      }
      return { version: PAIR_PROTOCOL_VERSION, type: "rpc.result", id, result: result ?? null };
    } catch {
      return unavailable(id);
    }
  }
}

export const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;
const LAB_HEAL_OUTCOMES = new Set(["healed", "pending", "sign_in_required", "failed", "cooldown"]);
// The rpc.result envelope around a reply: version, type and a 128-byte id.
const RESULT_ENVELOPE_MARGIN = 1024;

/**
 * KRA-7369 (B3 #51): the inventory gets only the room the lab catalog leaves in
 * the frame, capped at MAX_PUBLISH_BYTES. The catalog is never trimmed for it.
 */
export function inventoryRoom(reply, frameBytes = DEFAULT_MAX_FRAME_BYTES) {
  const base = Buffer.byteLength(JSON.stringify({ ...reply, capabilityInventory: null }), "utf8");
  // "null" is replaced by the document, so its 4 bytes are free room.
  return Math.max(0, Math.min(MAX_PUBLISH_BYTES, frameBytes - RESULT_ENVELOPE_MARGIN - base + 4));
}

/** An oversized reply that carries an inventory is resent without it, never as unavailable. */
export function withoutInventory(message) {
  if (message?.type !== "rpc.result" || !isRecord(message.result)) return null;
  const result = withoutDoctorInventories(message.result);
  return result ? { ...message, result } : null;
}

function encodeBounded(message, maxBytes) {
  const encoded = JSON.stringify(message);
  if (Buffer.byteLength(encoded, "utf8") > maxBytes) throw new Error("Pair relay response exceeds the frame bound");
  return encoded;
}

export function reconnectDelayMs(attempt, {
  baseMs = 500,
  capMs = 30_000,
  random = Math.random,
} = {}) {
  if (!Number.isInteger(attempt) || attempt < 0) throw new Error("Reconnect attempt must be a non-negative integer");
  if (!Number.isInteger(baseMs) || baseMs < 1 || baseMs > 60_000) throw new Error("Reconnect base must be between 1ms and 60000ms");
  if (!Number.isInteger(capMs) || capMs < baseMs || capMs > 60_000) throw new Error("Reconnect cap must be between the base and 60000ms");
  const sample = random();
  if (!Number.isFinite(sample) || sample < 0 || sample >= 1) throw new Error("Reconnect jitter source must return a value in [0, 1)");
  const ceiling = Math.min(capMs, baseMs * (2 ** Math.min(attempt, 30)));
  const floor = Math.ceil(ceiling / 2);
  return Math.min(capMs, floor + Math.floor(sample * (ceiling - floor + 1)));
}

function waitForReconnect(delayMs, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let timer;
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve(false);
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve(true);
    }, delayMs);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

// KRA-6929: older Sphere relays answer a stale or competing registration of the
// same pair with a bare pair.unpaired, the same frame as a denial. Retry it with
// backoff (about 30 s at the defaults) before treating it as the denial it may be.
export const AMBIGUOUS_DENIAL_LIMIT = 6;

export class OutboundPairer {
  constructor({
    runtime,
    enableInterrupt = false,
    enableHarness = false,
    enableOriginateLookup = false,
    enableThreadShell = false,
    WebSocketImpl = globalThis.WebSocket,
    pairStateFile = DEFAULT_PAIR_STATE_FILE,
    handshakeTimeoutMs = 15_000,
    maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
    leaseMs = 30_000,
    heartbeatTimeoutMs = leaseMs,
    reconnectBaseMs = 500,
    reconnectCapMs = 30_000,
    random = Math.random,
    now = Date.now,
    onEvent = () => {},
  }) {
    if (typeof WebSocketImpl !== "function") throw new Error("This Node.js runtime does not provide WebSocket support");
    if (!Number.isInteger(handshakeTimeoutMs) || handshakeTimeoutMs < 1_000 || handshakeTimeoutMs > 60_000) {
      throw new Error("Pair handshake timeout must be between 1000ms and 60000ms");
    }
    if (!Number.isInteger(maxFrameBytes) || maxFrameBytes < 1024 || maxFrameBytes > 4 * 1024 * 1024) {
      throw new Error("Pair frame bound must be between 1024 and 4194304 bytes");
    }
    if (!Number.isInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 300_000) {
      throw new Error("Pair lease must be between 1000ms and 300000ms");
    }
    if (!Number.isInteger(heartbeatTimeoutMs) || heartbeatTimeoutMs < 1_000 || heartbeatTimeoutMs > 300_000) {
      throw new Error("Pair heartbeat timeout must be between 1000ms and 300000ms");
    }
    reconnectDelayMs(0, { baseMs: reconnectBaseMs, capMs: reconnectCapMs, random: () => 0 });
    if (typeof random !== "function") throw new Error("Reconnect jitter source must be a function");
    this.shim = new RemoteRpcShim(runtime, { enableInterrupt, enableHarness, enableOriginateLookup, enableThreadShell, onRefusal: (refusal) => this.emit({ event: "rpc.refused", ...refusal }) });
    this.runtime = runtime;
    this.WebSocketImpl = WebSocketImpl;
    this.pairStateFile = pairStateFile;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.maxFrameBytes = maxFrameBytes;
    // The runtime sizes the inventory to this pairer's real frame bound.
    if (Number.isInteger(runtime?.frameBytes)) runtime.frameBytes = Math.min(runtime.frameBytes, maxFrameBytes);
    try { if (runtime && typeof runtime === "object") runtime.onLabHeal = (heal) => this.emitLabHeal(heal); } catch { /* A sealed test runtime keeps no heal line. */ }
    this.leaseMs = leaseMs;
    this.heartbeatTimeoutMs = heartbeatTimeoutMs;
    this.reconnectBaseMs = reconnectBaseMs;
    this.reconnectCapMs = reconnectCapMs;
    this.random = random;
    this.now = now;
    this.onEvent = onEvent;
  }

  emit(event) {
    try { this.onEvent(event); return true; } catch { return false; }
  }

  // KRA-11829: closed values only, no error text; stderr to Desktop, never Sphere.
  emitLabHeal({ lab, outcome } = {}) {
    if (lab !== "antigravity" || !LAB_HEAL_OUTCOMES.has(outcome)) return false;
    return this.emit({ event: "lab.heal", lab, outcome });
  }

  async run({ pairFile, machineId, signal } = {}) {
    const offer = readPairOffer(pairFile, { now: this.now() });
    machineId = requireMachineId(machineId);
    // The offer is one-shot and this process is the pairing: the pin lives exactly as long.
    if (this.runtime) this.runtime.jackOrigin = offer.jackOrigin;
    const releasePairState = acquirePairStateLock(this.pairStateFile);
    if (!releasePairState) throw new Error("Another outbound pairer already owns this pair state");
    let pairStateReleased = false;
    const releasePairStateOnce = () => {
      if (pairStateReleased) return;
      pairStateReleased = true;
      releasePairState();
    };
    if (offer.expired) {
      try {
        writePairPresence("expired", {
          file: this.pairStateFile,
          now: this.now(),
          staleReason: "authorization_expired",
        });
        this.emit({ event: "pair.expired", status: "expired" });
      } finally {
        offerSecrets.delete(offer);
        releasePairStateOnce();
      }
      throw new Error("Pair offer has expired");
    }
    const seenRpcIds = new Set();
    const rpcIdWindow = [];
    const inFlightRpcIds = new Set();
    let offerConsumed = false;
    let everBound = false;
    let reconnectAttempt = 0;
    let ambiguousDenials = 0;
    const consumeOfferOnce = () => {
      if (offerConsumed) return;
      consumePairOffer(offer);
      offerConsumed = true;
    };
    try {
      writePairPresence("unpaired", {
        file: this.pairStateFile,
        now: this.now(),
        staleReason: "relay_connecting",
      });
      while (true) {
        if (signal?.aborted) {
          writePairPresence("unpaired", {
            file: this.pairStateFile,
            now: this.now(),
            staleReason: "stopped",
          });
          this.emit({ event: "pair.unpaired", status: "unpaired", staleReason: "stopped" });
          return { status: "unpaired" };
        }
        if (!everBound && Date.parse(offer.expiresAt) <= this.now()) {
          writePairPresence("expired", {
            file: this.pairStateFile,
            now: this.now(),
            staleReason: "authorization_expired",
          });
          this.emit({ event: "pair.expired", status: "expired", staleReason: "authorization_expired" });
          throw new Error("Pair authorization expired");
        }
        this.emit({
          event: everBound ? "pair.reannouncing" : "pair.connecting",
          status: "unpaired",
          attempt: reconnectAttempt + 1,
        });
        const outcome = await this.connectOnce({
          offer,
          machineId,
          signal,
          seenRpcIds,
          rpcIdWindow,
          inFlightRpcIds,
          consumeOfferOnce,
          reconnected: everBound,
        });
        if (outcome.kind === "stopped") {
          writePairPresence("unpaired", {
            file: this.pairStateFile,
            now: this.now(),
            staleReason: "stopped",
          });
          this.emit({ event: "pair.unpaired", status: "unpaired", staleReason: "stopped" });
          return { status: "unpaired" };
        }
        if (outcome.kind === "fatal") throw outcome.error;
        if (outcome.kind === "authorization") {
          writePairPresence(outcome.status, {
            file: this.pairStateFile,
            now: this.now(),
            staleReason: outcome.staleReason,
          });
          this.emit({
            event: `pair.${outcome.status}`,
            status: outcome.status,
            staleReason: outcome.staleReason,
          });
          throw new Error(outcome.message);
        }
        if (outcome.bound) {
          everBound = true;
          reconnectAttempt = 0;
          ambiguousDenials = 0;
        }
        if (outcome.ambiguousDenial && !outcome.bound && ++ambiguousDenials >= AMBIGUOUS_DENIAL_LIMIT) {
          writePairPresence("unpaired", {
            file: this.pairStateFile,
            now: this.now(),
            staleReason: "authorization_denied",
          });
          this.emit({ event: "pair.unpaired", status: "unpaired", staleReason: "authorization_denied" });
          throw new Error("Pair authorization was denied");
        }
        writePairPresence("unpaired", {
          file: this.pairStateFile,
          now: this.now(),
          staleReason: outcome.staleReason,
        });
        this.emit({ event: "pair.stale", status: "unpaired", staleReason: outcome.staleReason });
        const delayMs = reconnectDelayMs(reconnectAttempt, {
          baseMs: this.reconnectBaseMs,
          capMs: this.reconnectCapMs,
          random: this.random,
        });
        reconnectAttempt += 1;
        this.emit({
          event: "pair.reconnecting",
          status: "unpaired",
          staleReason: outcome.staleReason,
          attempt: reconnectAttempt,
          delayMs,
        });
        if (!await waitForReconnect(delayMs, signal)) continue;
      }
    } finally {
      offerSecrets.delete(offer);
      releasePairStateOnce();
    }
  }

  async connectOnce({
    offer,
    machineId,
    signal,
    seenRpcIds,
    rpcIdWindow,
    inFlightRpcIds,
    consumeOfferOnce,
    reconnected,
  }) {
    let socket;
    try {
      socket = new this.WebSocketImpl(offer.endpoint);
    } catch {
      return { kind: "transient", bound: false, staleReason: "relay_connection_error" };
    }
    const bindRequestId = randomUUID();
    let bound = false;
    let settled = false;
    let handshakeTimer;
    let heartbeatTimer;
    let offerExpiryTimer;
    let messageQueue = Promise.resolve();

    return await new Promise((resolve) => {
      const cleanup = () => {
        clearTimeout(handshakeTimer);
        clearTimeout(heartbeatTimer);
        clearTimeout(offerExpiryTimer);
        signal?.removeEventListener("abort", abort);
      };
      const closeSocket = () => { try { socket.close(); } catch {} };
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        cleanup();
        closeSocket();
        resolve({ ...outcome, bound });
      };
      const transient = (staleReason) => finish({ kind: "transient", staleReason });
      const protocolFailure = () => transient("relay_protocol_error");
      const authorizationFailure = (status, staleReason, message) => finish({
        kind: "authorization",
        status,
        staleReason,
        message,
      });
      const send = (message) => socket.send(encodeBounded(message, this.maxFrameBytes));
      const refreshPresence = () => {
        writePairPresence("paired", {
          file: this.pairStateFile,
          now: this.now(),
          leaseMs: this.leaseMs,
        });
        clearTimeout(heartbeatTimer);
        heartbeatTimer = setTimeout(
          () => transient("relay_heartbeat_timeout"),
          this.heartbeatTimeoutMs,
        );
      };
      const abort = () => finish({ kind: "stopped" });
      handshakeTimer = setTimeout(
        () => transient("relay_handshake_timeout"),
        this.handshakeTimeoutMs,
      );
      const offerRemainingMs = Date.parse(offer.expiresAt) - this.now();
      if (!reconnected && offerRemainingMs <= MAX_TIMER_MS) {
        offerExpiryTimer = setTimeout(
          () => authorizationFailure("expired", "authorization_expired", "Pair authorization expired"),
          Math.max(0, offerRemainingMs),
        );
      }
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }

      socket.addEventListener("open", () => {
        if (settled) return;
        const pairToken = offerSecrets.get(offer);
        if (!pairToken) {
          finish({ kind: "fatal", error: new Error("Pair credential is unavailable") });
          return;
        }
        try {
          send({
            version: PAIR_PROTOCOL_VERSION,
            type: "pair.bind",
            requestId: bindRequestId,
            pairToken,
            host: {
              machineId,
              productId: SPHERE_PRODUCT_ID,
              ability: SPHERE_ABILITY,
              runtime: "tentacles",
              rpc: [...this.shim.rpcMethods],
            },
          });
        } catch {
          transient("relay_connection_error");
        }
      });

      socket.addEventListener("message", (event) => {
        messageQueue = messageQueue.then(async () => {
          if (settled) return;
          const raw = await readBoundedWebSocketData(event.data, this.maxFrameBytes, "Pair relay frame");
          if (settled) return;
          let message;
          try { message = JSON.parse(raw); } catch { throw new Error("Invalid pair relay JSON"); }
          requireRecord(message, "Pair relay message");
          if (message.version !== PAIR_PROTOCOL_VERSION) throw new Error("Unsupported pair relay version");

          if (message.type === "pair.bound") {
            if (bound || message.requestId !== bindRequestId) throw new Error("Invalid pair bind acknowledgement");
            if (!reconnected && Date.parse(offer.expiresAt) <= this.now()) {
              authorizationFailure("expired", "authorization_expired", "Pair authorization expired");
              return;
            }
            try {
              consumeOfferOnce();
              bound = true;
              clearTimeout(handshakeTimer);
              clearTimeout(offerExpiryTimer);
              refreshPresence();
            } catch {
              finish({ kind: "fatal", error: new Error("Pair presence activation failed") });
              return;
            }
            this.emit({ event: "pair.paired", status: "paired", reconnected });
            return;
          }
          if (message.type === "pair.expired") {
            authorizationFailure("expired", "authorization_expired", "Pair authorization expired");
            return;
          }
          if (message.type === "pair.revoked") {
            authorizationFailure("unpaired", "authorization_revoked", "Pair authorization was revoked");
            return;
          }
          if (message.type === "pair.unpaired" && message.reasonCode === "authorization_denied") {
            authorizationFailure("unpaired", "authorization_denied", "Pair authorization was denied");
            return;
          }
          if (message.type === "pair.unpaired" || message.type === "pair.conflict") {
            // KRA-6929: a registration conflict, or an older relay's ambiguous
            // refusal. No bind means no RPC authority; reconnect and re-authenticate.
            finish({ kind: "transient", staleReason: "relay_connection_closed", ambiguousDenial: message.type === "pair.unpaired" });
            return;
          }
          if (!bound) throw new Error("Relay message arrived before a valid pair bind");
          refreshPresence();
          if (message.type === "ping") {
            send({ version: PAIR_PROTOCOL_VERSION, type: "pong" });
            // Keep heartbeat transport compatible. Slow/unavailable local labs
            // cannot delay pong or expose diagnostics to the relay.
            if (typeof this.shim.runtime.refreshModels === "function") {
              void Promise.resolve().then(() => this.shim.runtime.refreshModels()).catch(() => {});
            }
            if (typeof this.shim.runtime.refreshCapabilities === "function") {
              void Promise.resolve().then(() => this.shim.runtime.refreshCapabilities()).catch(() => {});
            }
            return;
          }
          if (message.type !== "rpc.request") throw new Error("Unsupported pair relay message");
          const id = requireSafeId(message.id, "RPC request id");
          if (seenRpcIds.has(id) || inFlightRpcIds.has(id)) throw new Error("RPC replay window failed closed");
          if (inFlightRpcIds.size >= 16) { send(unavailable(id)); return; }
          seenRpcIds.add(id);
          rpcIdWindow.push(id);
          if (rpcIdWindow.length > 1_000) seenRpcIds.delete(rpcIdWindow.shift());
          inFlightRpcIds.add(id);
          void this.shim.handle(message).then((result) => {
            if (settled) return;
            try {
              send(result);
            } catch {
              const slim = withoutInventory(result);
              try {
                send(slim ?? unavailable(id));
              } catch {
                send(unavailable(id));
              }
            }
          }).catch(() => protocolFailure()).finally(() => inFlightRpcIds.delete(id));
        }).catch(() => protocolFailure());
      });
      socket.addEventListener("error", () => {
        if (!settled) transient("relay_connection_error");
      });
      socket.addEventListener("close", () => {
        if (!settled) transient("relay_connection_closed");
      });
    });
  }
}
