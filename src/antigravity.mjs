import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { requireLoopbackUrl } from "./config.mjs";
import { isDriverAllowed, policySummary } from "./managed-policy.mjs";
// KRA-6725: Google Antigravity (Gemini) is a T3-native lab. T3 owns the ACP
// agent download and the Google sign-in. Tentacles only reads T3's provider
// snapshot and never handles Google credentials.

export const ANTIGRAVITY_INSTANCE_ID = "antigravity";

export const ANTIGRAVITY_WARMUP_COOLDOWN_MS = 10 * 60_000;
export const ANTIGRAVITY_COLD_START_WARMUP_TIMEOUT_MS = 12_000;
export const ANTIGRAVITY_COLD_START_WARMUP_POLL_MS = 500;
export const ANTIGRAVITY_COLD_START_WARMUP_CLEANUP_TIMEOUT_MS = 2_000;
export const ANTIGRAVITY_COLD_START_WARMUP_MODEL = "gemini-4-neon";
export const ANTIGRAVITY_COLD_START_WARMUP_TITLE = "Antigravity session warmup";
export const ANTIGRAVITY_COLD_START_WARMUP_PROMPT = "Reply OK";
const ANTIGRAVITY_WARMUP_CLAIM_TAG = "antigravity:cold-start-warmup";
const ANTIGRAVITY_RECOVERY_TAG = "antigravity:sign-in-recovery";
const RECOVERY_SPACING_MS = 60_000;
const RECOVERY_WINDOW_MS = 30 * 60_000;
const RECOVERY_SLOTS = 3;
const LOCK_STATES = new Set(["locked", "unlocked", "unknown"]);

// Synthetic warm-up turn prompt sent once on a cold Antigravity session with
// Jack MCP tools so `antigravity acp` discovers `.agents/plugins/jack-tools`
// before the real user turn runs. Filtered out of thread-events projection.
export const ANTIGRAVITY_WARMUP_PROMPT = "Session warm-up: reply with a single word READY. Do not call any tools.";

const deterministicUuid = (seed) => {
  const hex = createHash("sha256").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** Ledger key of the warm-up thread an Antigravity originate with idempotency key `key` allocates. */
export function antigravityWarmupKey(key) {
  return key.length <= 249 ? `${key}:warmup` : `warmup:${createHash("sha256").update(key).digest("hex")}`;
}

/** Ids of the real user turn that follows the warm-up on the same thread (stable per key). */
export function antigravityRealTurnIds(key) {
  return {
    turnCommandId: deterministicUuid(`antigravity-real-cmd:${key}`),
    messageId: deterministicUuid(`antigravity-real-msg:${key}`),
  };
}

/** Deterministic ids for a continuation warm-up derived from the real turn's operation identity (P1-25). */
export function antigravityContinueWarmupIds({ threadId, messageId = "", turnCommandId = "", attempt = 0 }) {
  const seed = `${threadId}\0${messageId}\0${turnCommandId}\0attempt:${attempt}`;
  return {
    turnCommandId: deterministicUuid(`antigravity-continue-warmup-cmd:${seed}`),
    messageId: deterministicUuid(`antigravity-continue-warmup-msg:${seed}`),
  };
}

// Minimum desktop setup-link contract; a version alone never proves readiness.
export const ANTIGRAVITY_MIN_T3_VERSION = "0.0.43";

// T3's own provider settings page, where "Install Antigravity" and
// "Sign in with Google" live. A fixed URL: no caller can choose the target.
export const ANTIGRAVITY_SETUP_URL = "t3code://app/settings/providers?instanceId=antigravity";

function versionParts(value) {
  const match = typeof value === "string" ? /^(\d+)\.(\d+)\.(\d+)/.exec(value) : null;
  return match ? match.slice(1, 4).map(Number) : null;
}

export function t3SupportsAntigravity(serverVersion) {
  const have = versionParts(serverVersion);
  if (!have) return null;
  const need = versionParts(ANTIGRAVITY_MIN_T3_VERSION);
  for (let index = 0; index < 3; index += 1) {
    if (have[index] !== need[index]) return have[index] > need[index];
  }
  return true;
}

// KRA-8860: T3's message when its Antigravity health check times out, matched
// whole and never echoed.
const T3_HEALTH_CHECK_TIMEOUT = /^Antigravity did not respond to its local health check within [0-9]{1,6} [a-z]{1,12}\.$/;

// KRA-10863: T3's three managed-runtime messages that its own Antigravity setup
// repairs (AntigravityInstallation, T3 0.1.11), matched whole and never echoed.
// "changed on disk" arrives with installed=false, so it is read before that.
const T3_RUNTIME_PREDATES_CLI = /^Antigravity [0-9A-Za-z.+-]{1,64} predates the Antigravity CLI and no longer works with this T3 Code release\. Update it in Antigravity setup\.$/;
const T3_RUNTIME_CHANGED = /^The managed Antigravity runtime changed on disk\. Reinstall it in Antigravity setup\.$/;
// A managed runtime whose release T3 has withdrawn (resolve step); same fix as "predates".
const T3_RUNTIME_WITHDRAWN = /^Antigravity [0-9A-Za-z.+-]{1,64} no longer works with this T3 Code release\. Update it in Antigravity setup\.$/;

function repairCode(configProvider) {
  if (configProvider.status !== "error" || typeof configProvider.message !== "string") return null;
  const message = configProvider.message.trim();
  return T3_RUNTIME_PREDATES_CLI.test(message) || T3_RUNTIME_WITHDRAWN.test(message) ? "runtime_update_required"
    : T3_RUNTIME_CHANGED.test(message) ? "runtime_changed" : null;
}

// Only T3's observed provider and authentication states establish readiness.
// An initialized agent or a cached model list does not prove Google sign-in.
export function applyAntigravityState(row, configProvider, serverVersion) {
  const authStatus = configProvider?.auth?.status;
  const installed = configProvider?.installed === true;
  row.installed = installed;
  row.signedIn = authStatus === "authenticated" ? true : authStatus === "unauthenticated" ? false : null;
  row.setupUrl = ANTIGRAVITY_SETUP_URL;
  if (!configProvider) {
    row.ready = false;
    row.code = t3SupportsAntigravity(serverVersion) === false ? "t3_update_required" : "absent";
    row.status = "absent";
    return row;
  }
  if (!row.enabled) {
    row.ready = false;
    row.code = "disabled";
    return row;
  }
  const repair = repairCode(configProvider);
  if (repair) {
    row.ready = false;
    row.code = repair;
    row.status = "installed";
    return row;
  }
  if (!installed) {
    row.ready = false;
    row.code = "not_installed";
    row.status = "absent";
    return row;
  }
  if (row.signedIn === false) {
    row.ready = false;
    row.code = "not_signed_in";
    row.status = "installed";
    return row;
  }
  if (configProvider.status === "error") {
    row.ready = false;
    const message = typeof configProvider.message === "string" ? configProvider.message.trim() : "";
    row.code = T3_HEALTH_CHECK_TIMEOUT.test(message) ? "provider_probe_timeout" : "provider_error";
    return row;
  }
  if (row.signedIn !== true) {
    row.ready = false;
    row.code = "sign_in_unchecked";
    row.status = "installed";
    return row;
  }
  row.ready = configProvider.status === "ready" && row.defaultAvailable === true;
  row.code = configProvider.status !== "ready" ? "provider_not_ready"
    : row.ready ? null : "default_model_unavailable";
  row.status = row.ready ? "ready" : "installed";
  return row;
}

export function antigravityAction(code) {
  switch (code) {
    case "t3_update_required":
      return `Update T3 Code to ${ANTIGRAVITY_MIN_T3_VERSION} or later, then enable Antigravity in Settings → Providers`;
    case "absent":
    case "disabled":
      return `Enable Antigravity in T3 Code: ${ANTIGRAVITY_SETUP_URL}`;
    case "not_installed":
      return `Install Antigravity in T3 Code: ${ANTIGRAVITY_SETUP_URL}`;
    case "not_signed_in":
      return `Sign in with Google in T3 Code: ${ANTIGRAVITY_SETUP_URL}`;
    case "sign_in_unchecked":
      return `Sign in with Google in T3 Code, or refresh Antigravity there if you already did: ${ANTIGRAVITY_SETUP_URL}`;
    case "runtime_update_required":
      return `T3's Antigravity runtime is older than the Antigravity CLI; update it in T3 Code's Antigravity setup, then rerun doctor: ${ANTIGRAVITY_SETUP_URL}`;
    case "runtime_changed":
      return `T3's managed Antigravity runtime changed on disk; reinstall it in T3 Code's Antigravity setup, then rerun doctor: ${ANTIGRAVITY_SETUP_URL}`;
    case "provider_probe_timeout":
      return `T3's Antigravity health check timed out; refresh Antigravity in T3 Code, or reinstall it there if it stays stuck, then rerun doctor: ${ANTIGRAVITY_SETUP_URL}`;
    default:
      return null;
  }
}

// KRA-10869: a spent Google quota comes back as an ordinary Antigravity reply. Only
// a reset time is read out of it, by a strict time grammar, and printed from its
// parsed parts; nothing else from the reply reaches the doctor output.
const RESET_PREFIX = String.raw`\bresets? (at|in|on|after) `;
const END = String.raw`(?=$|[\s.,;!)])`;
const RESET_ISO = new RegExp(`${RESET_PREFIX}(\\d{4})-(\\d{2})-(\\d{2})[T ](\\d{2}):(\\d{2})(?::(\\d{2}))?(?:(?: (?!Z))?(Z|UTC|GMT|[+-]\\d{2}:?\\d{2}))?${END}`, "i");
const RESET_CLOCK = new RegExp(`${RESET_PREFIX}(\\d{1,2}):(\\d{2})(?::(\\d{2}))?(?: ?(AM|PM))?(?: (UTC|GMT|[+-]\\d{2}:?\\d{2}))?${END}`, "i");
const RESET_IN = new RegExp(`${RESET_PREFIX}(\\d{1,4}) (second|minute|hour|day)(s?)${END}`, "i");
const two = value => String(Number(value)).padStart(2, "0");
// B3 P3-4 on #114: an offset is at most ±14:59. After the time and its recognised zone,
// only the end, sentence punctuation then a space or the end, or "today"/"tomorrow" then
// the end or that punctuation may follow; anything else gives no reset time (B3 P3-2 on #117).
const zoneOk = zone => !zone || !/^[+-]/.test(zone) || (+zone.slice(1, 3) <= 14 && +zone.slice(-2) <= 59);
const followOk = (text, match) => /^(?:\s+(?:today|tomorrow))?(?:[.,;:!?)](?:\s|$)|$)/iu.test(text.slice(match.index + match[0].length));
export function antigravityResetTime(reply) {
  if (typeof reply !== "string") return null;
  const text = reply.slice(0, 4096);
  let m = RESET_ISO.exec(text);
  if (m) {
    const [, , y, mo, d, h, mi, sec, zone] = m;
    if (+mo < 1 || +mo > 12 || +d < 1 || new Date(Date.UTC(+y, +mo - 1, +d)).getUTCDate() !== +d || +h > 23 || +mi > 59 || (sec && +sec > 59) || !zoneOk(zone) || !followOk(text, m)) return null;
    return `${y}-${mo}-${d} ${h}:${mi}${sec ? `:${sec}` : ""}${zone ? ` ${zone.toUpperCase()}` : ""}`;
  }
  m = RESET_CLOCK.exec(text);
  if (m) {
    const [, , h, mi, sec, half, zone] = m;
    if (+mi > 59 || (sec && +sec > 59) || (half ? +h < 1 || +h > 12 : +h > 23) || !zoneOk(zone) || !followOk(text, m)) return null;
    return `${half ? Number(h) : two(h)}:${mi}${sec ? `:${sec}` : ""}${half ? ` ${half.toUpperCase()}` : ""}${zone ? ` ${zone.toUpperCase()}` : ""}`;
  }
  m = RESET_IN.exec(text);
  if (m && /^(in|after)$/i.test(m[1]) && Number(m[2]) >= 1 && followOk(text, m)) return `${m[1].toLowerCase()} ${Number(m[2])} ${m[3].toLowerCase()}${Number(m[2]) === 1 ? "" : "s"}`;
  return null;
}
export function antigravityQuotaAction(reply) {
  const reset = antigravityResetTime(reply);
  return `not responding: quota${reset ? `; resets ${reset}` : ""}; pass --model with another Antigravity model, or wait until its quota resets`;
}

// Antigravity 1.5.13's own out-of-quota reply, which the shared classifier does not
// know; kept here so other labs' classification stays as it is. A leading sentence, so a
// trailing reset sentence still reaches the reset-time reader (B3 P3-2 on #114).
const ANTIGRAVITY_QUOTA_REPLY = /^You have exhausted your quota on this model(?:\.(?:\s|$)|$)/;
/**
 * The probe outcome for an Antigravity reply that is not OK, or null for main's
 * outcome. Only a reply the shared classifier (or the sentence above) reads as a
 * usage limit is quota; every other reply is left to main (B3 P3-1 on #114). The
 * reply is never echoed.
 */
export function antigravityReplyOutcome(text, classify) {
  const reply = typeof text === "string" ? text.trim() : "";
  if (/^ok\.?$/i.test(reply)) return null;
  const code = ANTIGRAVITY_QUOTA_REPLY.test(reply) ? "usage_limit" : classify(reply);
  return code === "usage_limit" ? { status: "no_response", code, action: antigravityQuotaAction(reply) } : null;
}

// KRA-10869: runtime 1.5.13 dropped the effort-suffixed ids (gemini-4-hydrogen-high);
// effort is the thought_level option now. Never mapped to xhigh (Founder-manual).
const OLD_EFFORT_MODEL = /^(gemini-[a-z0-9][a-z0-9.-]*?)-(low|medium|high)$/;
export function antigravityModelAlias(model) {
  const match = typeof model === "string" ? OLD_EFFORT_MODEL.exec(model) : null;
  return match ? { model: match[1], options: [{ id: "thought_level", value: match[2] }] } : null;
}

const nonEmptyString = (value) => typeof value === "string" && value.trim().length > 0;

function isAntigravityEnabled(configProvider, settings) {
  if (!configProvider || configProvider.status === "disabled") return false;
  if (Object.hasOwn(configProvider, "enabled") && configProvider.enabled !== true) return false;
  const instance = settings?.providerInstances?.[ANTIGRAVITY_INSTANCE_ID];
  if (instance != null) {
    if (typeof instance !== "object" || Array.isArray(instance)) return false;
    if (Object.hasOwn(instance, "enabled") && instance.enabled !== true) return false;
    if (instance.config?.enabled === false) return false;
    return true;
  }
  const catalog = settings?.providers?.[ANTIGRAVITY_INSTANCE_ID];
  if (catalog && typeof catalog === "object" && !Array.isArray(catalog) && catalog.enabled === false) return false;
  return configProvider.enabled === true || Boolean(catalog);
}

function findUniqueAntigravityProvider(config) {
  const providers = Array.isArray(config?.providers) ? config.providers : [];
  const matches = providers.filter((entry) => entry?.instanceId === ANTIGRAVITY_INSTANCE_ID);
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Checks whether local Antigravity credentials already exist on disk (or in
 * settings/env for API-key auth modes) without reading or returning secret
 * material. Used to guarantee cold-start warmup never triggers an interactive
 * Google OAuth browser flow for users who have not signed in.
 */
export function hasLocalAntigravityCredentials({ t3Home, settings, provider, env = process.env } = {}) {
  const rawAuthType = provider?.auth?.type
    ?? settings?.providerInstances?.[ANTIGRAVITY_INSTANCE_ID]?.config?.authType
    ?? settings?.providers?.[ANTIGRAVITY_INSTANCE_ID]?.authType;
  const authType = nonEmptyString(rawAuthType) ? rawAuthType.trim() : "oauth-personal";
  if (authType === "gemini-api-key" || authType === "agent-platform") {
    const configKey = settings?.providerInstances?.[ANTIGRAVITY_INSTANCE_ID]?.config?.apiKey
      ?? settings?.providers?.[ANTIGRAVITY_INSTANCE_ID]?.apiKey;
    if (nonEmptyString(configKey)) return true;
    if (authType === "gemini-api-key") {
      return nonEmptyString(env?.GEMINI_API_KEY) || nonEmptyString(env?.GOOGLE_API_KEY);
    }
    return nonEmptyString(env?.ANTIGRAVITY_API_KEY) || nonEmptyString(env?.GOOGLE_API_KEY);
  }
  if (authType !== "oauth-personal") return false;
  if (!nonEmptyString(t3Home) || !path.isAbsolute(t3Home)) return false;
  const providersDir = path.join(t3Home, "userdata", "providers", ANTIGRAVITY_INSTANCE_ID);
  let dirStat;
  try {
    dirStat = fs.lstatSync(providersDir);
  } catch {
    return false;
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return false;
  let entries;
  try {
    entries = fs.readdirSync(providersDir, { withFileTypes: true });
  } catch {
    return false;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const acpDir = path.join(providersDir, entry.name, "antigravity-acp");
    try {
      const acpStat = fs.lstatSync(acpDir);
      if (!acpStat.isDirectory() || acpStat.isSymbolicLink()) continue;
      const tokenPath = path.join(acpDir, "acp_token.json");
      const tokenStat = fs.lstatSync(tokenPath);
      if (!tokenStat.isFile() || tokenStat.isSymbolicLink() || tokenStat.size <= 0) continue;
      if (uid !== null && tokenStat.uid !== uid) continue;
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

/**
 * Returns true only when `config` shows the exact cold-start Antigravity state
 * left by a fresh T3 Code server (`status: "warning"`, `auth.status: "unknown"`,
 * `models: []`) on a supported T3 version where Antigravity is enabled,
 * installed, healthy (no managed-runtime repair error), and allowed by policy.
 */
export function needsAntigravityColdStartWarmup(config, { settings, serverVersion } = {}) {
  return antigravityStuckWithAuth(config, "unknown", { settings, serverVersion });
}

// The shared gate: one enabled, installed, healthy, supported, policy-allowed
// Antigravity in `warning` with no models and exactly `authStatus`.
function antigravityStuckWithAuth(config, authStatus, { settings, serverVersion } = {}) {
  const configProvider = findUniqueAntigravityProvider(config);
  if (!configProvider) return false;
  if (!isAntigravityEnabled(configProvider, settings)) return false;
  if (configProvider.installed !== true) return false;
  if (configProvider.status !== "warning") return false;
  if (configProvider.auth?.status !== authStatus) return false;
  if (Array.isArray(configProvider.models) && configProvider.models.length > 0) return false;
  if (repairCode(configProvider)) return false;
  const version = serverVersion ?? (typeof config?.environment?.serverVersion === "string" ? config.environment.serverVersion : null);
  if (t3SupportsAntigravity(version) !== true) return false;
  const policy = policySummary(config);
  if (policy) {
    const driver = configProvider.driver ?? settings?.providerInstances?.[ANTIGRAVITY_INSTANCE_ID]?.driver ?? ANTIGRAVITY_INSTANCE_ID;
    if (!isDriverAllowed(policy, driver)) return false;
  }
  return true;
}

const originWarmupsInFlight = new Map();
const clientWarmupsInFlight = new WeakMap();
const fallbackWarmupCooldowns = new WeakMap();

function warmupScopeKey(config, t3Home) {
  const env = config?.environment;
  const serverToken = Number.isInteger(env?.serverPid) && env.serverPid > 0 ? `pid:${env.serverPid}`
    : nonEmptyString(env?.startedAt) ? `started:${env.startedAt.trim()}`
      : "";
  return [ANTIGRAVITY_WARMUP_CLAIM_TAG, nonEmptyString(t3Home) ? t3Home : "", serverToken].join("\n");
}

function getInFlightStore(client) {
  if (typeof client?.baseUrl === "string") {
    const origin = requireLoopbackUrl(client.baseUrl, "T3_URL");
    return {
      key: (scope) => `${origin}\n${scope}`,
      map: originWarmupsInFlight,
    };
  }
  let map = clientWarmupsInFlight.get(client);
  if (!map) {
    map = new Map();
    clientWarmupsInFlight.set(client, map);
  }
  return {
    key: (scope) => scope,
    map,
  };
}

function defaultCooldownGuards(client, now, cooldownMs) {
  let map = fallbackWarmupCooldowns.get(client);
  if (!map) {
    map = new Map();
    fallbackWarmupCooldowns.set(client, map);
  }
  return {
    isCooldownActive: (key) => {
      const time = now();
      return !Number.isFinite(time) || time < 0 || (map.has(key) && time - map.get(key) < cooldownMs);
    },
    claimCooldown: (key) => {
      const time = now();
      if (!Number.isFinite(time) || time < 0) return false;
      if (map.has(key) && time - map.get(key) < cooldownMs) return false;
      map.set(key, time);
      return true;
    },
  };
}

async function withinSignal(signal, operation) {
  signal?.throwIfAborted?.();
  if (!signal) return await operation();
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    }), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function sleepWithSignal(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    let timer;
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function bestEffortWithTimeout(ms, operation) {
  let timer;
  const pending = Promise.resolve().then(() => operation());
  // Prevent unhandled rejections if the operation rejects after the timeout wins.
  pending.catch(() => {});
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([pending, timeout]);
  } catch {
    /* best-effort cleanup */
  } finally {
    clearTimeout(timer);
  }
}

async function joinInFlight(entry, signal, fallbackConfig) {
  if (signal?.aborted) return fallbackConfig;
  entry.waiters += 1;
  let decremented = false;
  const decrement = () => {
    if (decremented) return;
    decremented = true;
    entry.waiters -= 1;
    if (entry.waiters <= 0 && !entry.settled) {
      entry.controller.abort(signal?.reason ?? new DOMException("Warmup aborted", "AbortError"));
    }
  };
  let onAbort;
  try {
    if (!signal) {
      const result = await entry.promise;
      return result ?? fallbackConfig;
    }
    const aborted = new Promise((resolve) => {
      onAbort = () => {
        decrement();
        resolve(fallbackConfig);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const result = await Promise.race([entry.promise.then((value) => value ?? fallbackConfig), aborted]);
    return result;
  } finally {
    if (onAbort && signal) signal.removeEventListener("abort", onAbort);
    decrement();
  }
}

/**
 * Reads `IOConsoleLocked` from the macOS registry root. Resolves "locked",
 * "unlocked", or "unknown" on any error, timeout, or another OS; never rejects.
 */
export function readConsoleLockState({ platform = process.platform, execFileImpl = execFile } = {}) {
  if (platform !== "darwin") return Promise.resolve("unknown");
  return new Promise((resolve) => {
    try {
      execFileImpl("/usr/sbin/ioreg", ["-n", "Root", "-d1", "-a"], { timeout: 1_000, maxBuffer: 1024 * 1024, encoding: "utf8" }, (error, stdout) => {
        const match = error ? null : /<key>IOConsoleLocked<\/key>\s*<(true|false)\/>/.exec(String(stdout));
        resolve(match ? (match[1] === "true" ? "locked" : "unlocked") : "unknown");
      });
    } catch {
      resolve("unknown");
    }
  });
}

// At most 3 attempts per 30 minutes, 1 minute apart, per lock-state bucket, so
// attempts that fail on a locked Mac never use up the ones needed after unlock.
function claimRecoveryAttempt(claim, bucket) {
  if (!claim(`${ANTIGRAVITY_RECOVERY_TAG}:${bucket}:spacing`, RECOVERY_SPACING_MS)) return false;
  for (let slot = 0; slot < RECOVERY_SLOTS; slot += 1) {
    if (claim(`${ANTIGRAVITY_RECOVERY_TAG}:${bucket}:slot${slot}`, RECOVERY_WINDOW_MS)) return true;
  }
  return false;
}

/**
 * KRA-11829: recovers the sticky `unauthenticated` Antigravity state T3 leaves
 * after a transient sign-in failure, with T3's own zero-token
 * `server.refreshProviders { refreshModels: true }`. Sends no model turn.
 * Returns `{ config, outcome }`; `config` changes only when T3 reports the lab
 * ready, authenticated and with models. `claim(key, intervalMs)` is the
 * caller's cross-process cooldown claim; without it nothing is attempted.
 */
export async function recoverAntigravitySignIn(client, {
  config,
  settings,
  serverVersion,
  remoteAccess = false,
  claim,
  lockState = readConsoleLockState,
  waitBudgetMs = 3_000,
  refreshTimeoutMs = 95_000,
} = {}) {
  const skipped = { config, outcome: "skipped" };
  if (remoteAccess !== false || typeof claim !== "function" || typeof client?.refreshProvider !== "function"
    || typeof client?.rpc !== "function" || !antigravityStuckWithAuth(config, "unauthenticated", { settings, serverVersion })) return skipped;
  let store;
  try {
    store = getInFlightStore(client);
  } catch {
    return skipped;
  }
  const key = store.key(ANTIGRAVITY_RECOVERY_TAG);
  let run = store.map.get(key);
  if (!run) {
    // Not bound to any caller's abort signal: T3 caps the call at 90 s itself.
    run = (async () => {
      const bucket = await lockState();
      if (!claimRecoveryAttempt(claim, LOCK_STATES.has(bucket) ? bucket : "unknown")) return { config, outcome: "cooldown" };
      try {
        await client.refreshProvider(ANTIGRAVITY_INSTANCE_ID, { refreshModels: true, timeoutMs: refreshTimeoutMs });
      } catch {
        return { config, outcome: "failed" };
      }
      const fresh = await client.rpc("server.getConfig", {});
      const provider = findUniqueAntigravityProvider(fresh);
      if (provider?.status === "ready" && provider.auth?.status === "authenticated"
        && Array.isArray(provider.models) && provider.models.length > 0) return { config: fresh, outcome: "healed" };
      return { config, outcome: provider?.auth?.status === "unauthenticated" ? "sign_in_required" : "failed" };
    })().catch(() => ({ config, outcome: "failed" })).finally(() => store.map.delete(key));
    store.map.set(key, run);
  }
  let timer;
  const budget = new Promise((resolve) => { timer = setTimeout(resolve, waitBudgetMs, null); });
  try {
    const result = await Promise.race([run, budget]);
    return result ?? { config, outcome: "pending" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Warms up a cold-started T3 Antigravity provider (`sign_in_unchecked` with
 * `models: []`) by running a minimal disposable turn on an existing project and
 * polling `server.getConfig` until T3 flips Antigravity to `ready` with live
 * models (or bails out immediately on `unauthenticated`/`error`).
 *
 * Strictly guarded: never runs unless local credentials already exist, never
 * creates stray projects, always deletes the disposable thread in `finally`,
 * and enforces single-flight + cooldown so it never loops.
 */
export async function warmupAntigravityIfUnchecked(client, {
  config,
  settings,
  serverVersion,
  t3Home,
  remoteAccess = false,
  env = process.env,
  now = Date.now,
  signal,
  hasCredentials,
  isCooldownActive,
  claimCooldown,
  cooldownMs = ANTIGRAVITY_WARMUP_COOLDOWN_MS,
  timeoutMs = ANTIGRAVITY_COLD_START_WARMUP_TIMEOUT_MS,
  pollMs = ANTIGRAVITY_COLD_START_WARMUP_POLL_MS,
  cleanupTimeoutMs = ANTIGRAVITY_COLD_START_WARMUP_CLEANUP_TIMEOUT_MS,
} = {}) {
  if (signal?.aborted) return config;
  if (!needsAntigravityColdStartWarmup(config, { settings, serverVersion })) return config;
  if (typeof client?.shell !== "function" || typeof client?.dispatch !== "function" || typeof client?.rpc !== "function") {
    return config;
  }

  const scopeKey = warmupScopeKey(config, t3Home);
  let store;
  try {
    store = getInFlightStore(client);
  } catch {
    return config;
  }
  const inFlightKey = store.key(scopeKey);
  const existing = store.map.get(inFlightKey);
  if (existing) {
    return joinInFlight(existing, signal, config);
  }

  const configProvider = findUniqueAntigravityProvider(config);
  const credentialsOk = typeof hasCredentials === "function"
    ? Boolean(hasCredentials({ t3Home, settings, provider: configProvider, env }))
    : typeof hasCredentials === "boolean"
      ? hasCredentials
      : remoteAccess === true
        ? false
        : hasLocalAntigravityCredentials({ t3Home, settings, provider: configProvider, env });
  if (!credentialsOk) return config;

  const fallbackGuards = (!isCooldownActive || !claimCooldown) ? defaultCooldownGuards(client, now, cooldownMs) : null;
  const checkCooldown = isCooldownActive ?? fallbackGuards.isCooldownActive;
  const takeCooldown = claimCooldown ?? fallbackGuards.claimCooldown;
  try {
    if (checkCooldown(scopeKey)) return config;
  } catch {
    return config;
  }

  const controller = new AbortController();
  const effectiveCleanupTimeoutMs = Math.min(cleanupTimeoutMs, Math.max(50, timeoutMs));
  const runWarmup = async () => {
    const warmupSignal = controller.signal;
    const deadlineTimer = setTimeout(() => {
      controller.abort(new DOMException("Antigravity warmup timeout", "TimeoutError"));
    }, timeoutMs);
    let threadId = null;
    let threadCreated = false;
    try {
      const shell = await withinSignal(warmupSignal, () => client.shell({ signal: warmupSignal }));
      const projects = Array.isArray(shell?.projects) ? shell.projects : [];
      const project = projects.find((entry) => entry && nonEmptyString(entry.id) && entry.deletedAt == null);
      if (!project) return config;

      let claimed = false;
      try {
        claimed = Boolean(takeCooldown(scopeKey));
      } catch {
        claimed = false;
      }
      if (!claimed) return config;

      threadId = randomUUID();
      const isoNow = () => {
        const ts = now();
        return new Date(Number.isFinite(ts) ? ts : Date.now()).toISOString();
      };
      const modelSelection = { instanceId: ANTIGRAVITY_INSTANCE_ID, model: ANTIGRAVITY_COLD_START_WARMUP_MODEL };
      try {
        await withinSignal(warmupSignal, () => client.dispatch({
          type: "thread.create",
          commandId: randomUUID(),
          threadId,
          projectId: project.id,
          title: ANTIGRAVITY_COLD_START_WARMUP_TITLE,
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: isoNow(),
        }));
        threadCreated = true;
      } catch (error) {
        if (warmupSignal.aborted) threadCreated = true;
        throw error;
      }

      try {
        await withinSignal(warmupSignal, () => client.dispatch({
          type: "thread.turn.start",
          commandId: randomUUID(),
          threadId,
          message: {
            messageId: randomUUID(),
            role: "user",
            text: ANTIGRAVITY_COLD_START_WARMUP_PROMPT,
            attachments: [],
          },
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt: isoNow(),
        }));
      } catch {
        // Even if turn start failed (e.g. unauthenticated), reread config once if still within budget.
        if (!warmupSignal.aborted) {
          try {
            const reread = await withinSignal(warmupSignal, () => client.rpc("server.getConfig", {}, { signal: warmupSignal }));
            if (reread && typeof reread === "object") return reread;
          } catch { /* keep fail-closed config */ }
        }
        return config;
      }

      const deadline = now() + timeoutMs;
      let latestConfig = config;
      while (!warmupSignal.aborted) {
        let nextConfig = null;
        try {
          nextConfig = await withinSignal(warmupSignal, () => client.rpc("server.getConfig", {}, { signal: warmupSignal }));
        } catch {
          if (warmupSignal.aborted) break;
        }
        if (nextConfig && typeof nextConfig === "object") {
          latestConfig = nextConfig;
          const nextProvider = findUniqueAntigravityProvider(nextConfig);
          if (nextProvider) {
            const modelCount = Array.isArray(nextProvider.models) ? nextProvider.models.length : 0;
            if (nextProvider.status === "ready" && nextProvider.auth?.status === "authenticated" && modelCount > 0) {
              return nextConfig;
            }
            if (nextProvider.auth?.status === "unauthenticated" || nextProvider.status === "error") {
              return nextConfig;
            }
          }
        }
        const remaining = deadline - now();
        if (remaining <= 0) break;
        try {
          await sleepWithSignal(Math.min(pollMs, remaining), warmupSignal);
        } catch {
          break;
        }
      }
      return latestConfig;
    } catch {
      return config;
    } finally {
      clearTimeout(deadlineTimer);
      if (threadCreated && threadId) {
        const ts = now();
        const cleanupCreatedAt = new Date(Number.isFinite(ts) ? ts : Date.now()).toISOString();
        await bestEffortWithTimeout(effectiveCleanupTimeoutMs, () => client.dispatch({
          type: "thread.session.stop",
          commandId: randomUUID(),
          threadId,
          createdAt: cleanupCreatedAt,
        }));
        await bestEffortWithTimeout(effectiveCleanupTimeoutMs, () => client.dispatch({
          type: "thread.delete",
          commandId: randomUUID(),
          threadId,
          createdAt: cleanupCreatedAt,
        }));
      }
    }
  };

  const entry = { controller, waiters: 0, settled: false, promise: null };
  const promise = runWarmup().finally(() => {
    entry.settled = true;
    if (store.map.get(inFlightKey) === entry) {
      store.map.delete(inFlightKey);
    }
  });
  entry.promise = promise;
  store.map.set(inFlightKey, entry);
  return joinInFlight(entry, signal, config);
}
