import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { materialiseHarness } from "./harness-materialise.mjs";
import { buildProbeEnvironment } from "./harness-probe-env.mjs";
import { getSubstrateCaps } from "./harness-surface.mjs";
import { buildTrajectoryFromEvents } from "./harness-trajectory.mjs";

export const PROBE_EXEC_RECEIPT_SCHEMA = "harnessProbeExecReceipt/v1";
export const PROBE_GRANT_SCHEMA = "probeGrant/v1";

export const MIN_PROBE_MAX_DURATION_MS = 1_000;
export const MAX_PROBE_MAX_DURATION_MS = 300_000;
export const DEFAULT_PROBE_MAX_DURATION_MS = 120_000;

export const PROBE_ERROR_CODES = Object.freeze({
  TIMED_OUT: "probe.timed_out",
  ABORTED: "probe.aborted",
  DRIVER_ERROR: "probe.driver_error",
  TRAJECTORY_ERROR: "probe.trajectory_error",
});

const SAFE_PROBE_RUN_ID = /^[a-zA-Z0-9._-]{4,80}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStrictlyInside(realRoot, candidatePath) {
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return candidatePath !== realRoot && candidatePath.startsWith(prefix);
}

class ProbeTimeoutError extends Error {
  constructor() {
    super("Probe turn timed out");
    this.name = "ProbeTimeoutError";
  }
}

/**
 * Strictly validates a ProbeGrantV1 payload (fail closed on missing, expired,
 * malformed, or out-of-bounds fields).
 */
export function validateProbeGrant(grant, { nowMs = Date.now() } = {}) {
  if (!isPlainObject(grant)) {
    throw new TypeError("Probe grant must be a plain object");
  }
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
    throw new TypeError("nowMs must be a finite number");
  }
  if (grant.schema !== undefined && grant.schema !== PROBE_GRANT_SCHEMA) {
    throw new Error(`Unsupported probe grant schema: ${String(grant.schema)}`);
  }

  const { probeRunId, driver, expiresAt, maxDurationMs, l0Sha } = grant;

  if (
    typeof probeRunId !== "string"
    || !SAFE_PROBE_RUN_ID.test(probeRunId)
    || probeRunId.includes("..")
    || path.basename(probeRunId) !== probeRunId
  ) {
    throw new Error(`Invalid probeRunId: must match ${SAFE_PROBE_RUN_ID} with no traversal`);
  }

  // Validate driver against known Tentacles substrate drivers (fail closed on unknown/empty).
  const caps = getSubstrateCaps(driver);

  if (typeof expiresAt !== "string" || !ISO_TIMESTAMP_RE.test(expiresAt)) {
    throw new Error("Probe grant expiresAt must be a valid ISO-8601 timestamp with timezone");
  }
  const expiresAtMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresAtMs)) {
    throw new Error("Probe grant expiresAt is not a parseable timestamp");
  }
  if (expiresAtMs <= nowMs) {
    throw new Error("Probe grant has expired");
  }

  const resolvedMaxDurationMs = maxDurationMs === undefined ? DEFAULT_PROBE_MAX_DURATION_MS : maxDurationMs;
  if (
    !Number.isSafeInteger(resolvedMaxDurationMs)
    || resolvedMaxDurationMs < MIN_PROBE_MAX_DURATION_MS
    || resolvedMaxDurationMs > MAX_PROBE_MAX_DURATION_MS
  ) {
    throw new RangeError(
      `Probe grant maxDurationMs must be an integer between ${MIN_PROBE_MAX_DURATION_MS} and ${MAX_PROBE_MAX_DURATION_MS}`,
    );
  }

  if (typeof l0Sha !== "string" || !SHA256_HEX.test(l0Sha)) {
    throw new Error("Probe grant l0Sha must be a 64-character lowercase SHA-256 hex digest");
  }

  return {
    probeRunId,
    driver: caps.driver,
    requestedDriver: driver.trim(),
    expiresAt,
    expiresAtMs,
    maxDurationMs: resolvedMaxDurationMs,
    l0Sha,
  };
}

function createPrivateWorkspaceDir(realProbeDir) {
  const workspaceDir = path.join(realProbeDir, "workspace");
  if (!isStrictlyInside(realProbeDir, path.resolve(workspaceDir))) {
    throw new Error("Refused probe workspaceDir outside probeDir");
  }
  fs.mkdirSync(workspaceDir, { mode: 0o700 });
  const stat = fs.lstatSync(workspaceDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Refused symlinked or non-directory probe workspaceDir");
  }
  if (process.platform !== "win32") {
    fs.chmodSync(workspaceDir, 0o700);
  }
  const realWorkspaceDir = fs.realpathSync(workspaceDir);
  if (!isStrictlyInside(realProbeDir, realWorkspaceDir)) {
    throw new Error("Refused probe workspaceDir symlink escape outside probeDir");
  }
  return realWorkspaceDir;
}

function extractTurnOutput(turnResult, probeRunId) {
  const defaultThreadId = `probe:${probeRunId}`;
  if (Array.isArray(turnResult)) {
    return { threadId: defaultThreadId, turnId: null, events: turnResult };
  }
  if (!isPlainObject(turnResult)) {
    return { threadId: defaultThreadId, turnId: null, events: [] };
  }
  const threadId = typeof turnResult.threadId === "string" && turnResult.threadId.trim().length > 0
    ? turnResult.threadId.trim()
    : defaultThreadId;
  const turnId = typeof turnResult.turnId === "string" && turnResult.turnId.trim().length > 0
    ? turnResult.turnId.trim()
    : null;
  const events = Array.isArray(turnResult.events) ? turnResult.events : [];
  return { threadId, turnId, events };
}

function classifySafeProbeError(error, timedOut) {
  if (timedOut || error instanceof ProbeTimeoutError) {
    return PROBE_ERROR_CODES.TIMED_OUT;
  }
  if (error?.name === "AbortError") {
    return PROBE_ERROR_CODES.ABORTED;
  }
  return PROBE_ERROR_CODES.DRIVER_ERROR;
}

function buildSafeTrajectory({
  threadId,
  turnId,
  probeRunId,
  events,
  home,
  maxTrajectoryBytes,
  maxExcerptChars,
}) {
  return buildTrajectoryFromEvents({
    threadId,
    turnId,
    probeRunId,
    events,
    home,
    ...(maxTrajectoryBytes !== undefined ? { maxBytes: maxTrajectoryBytes } : {}),
    ...(maxExcerptChars !== undefined ? { maxExcerptChars } : {}),
  });
}

/**
 * End-to-end isolated probe execution engine.
 *
 * 1. Validates ProbeGrantV1 (including expiry and L0 SHA-256 match) before touching disk.
 * 2. Builds an isolated 0o700 probe environment with stripped ambient secrets.
 * 3. Atomically materialises and SHA-verifies the candidate harness inside an
 *    ephemeral workspace under probeDir.
 * 4. Executes `runDriverTurn` under a strict AbortController timeout.
 * 5. Always projects returned events through `buildTrajectoryFromEvents` so
 *    secrets are redacted and raw artifact bytes are stripped.
 * 6. Always cleans up `probeDir` in `finally` before returning the receipt.
 */
export async function executeHarnessProbe({
  grant,
  compiled,
  probeRootDir,
  baseEnv = process.env,
  allowedEnvKeys = [],
  runDriverTurn,
  nowMs = Date.now(),
  maxTrajectoryBytes,
  maxExcerptChars,
} = {}) {
  // Phase 1: Fail-closed validation before creating any files or invoking driver.
  const validatedGrant = validateProbeGrant(grant, { nowMs });

  if (typeof runDriverTurn !== "function") {
    throw new TypeError("runDriverTurn must be a function");
  }
  if (!isPlainObject(compiled) || !isPlainObject(compiled.files) || !isPlainObject(compiled.receipt)) {
    throw new TypeError("compiled must be an object with { files, receipt }");
  }
  if (typeof compiled.receipt.l0Sha !== "string" || !SHA256_HEX.test(compiled.receipt.l0Sha)) {
    throw new Error("compiled.receipt.l0Sha must be a 64-character lowercase SHA-256 hex digest");
  }
  if (compiled.receipt.l0Sha !== validatedGrant.l0Sha) {
    throw new Error("Probe grant l0Sha does not match compiled.receipt.l0Sha");
  }
  if (compiled.receipt.driver !== undefined && compiled.receipt.driver !== null) {
    const compiledCaps = getSubstrateCaps(compiled.receipt.driver);
    if (compiledCaps.driver !== validatedGrant.driver) {
      throw new Error(
        `Probe grant driver (${validatedGrant.driver}) does not match compiled.receipt.driver (${compiledCaps.driver})`,
      );
    }
  }

  // Phase 2: Build isolated probe environment (0o700 dirs, stripped ambient secrets).
  const probeEnv = buildProbeEnvironment({
    baseEnv,
    probeRootDir,
    probeRunId: validatedGrant.probeRunId,
    driver: validatedGrant.driver,
    allowedEnvKeys,
  });

  const driverArgs = [...probeEnv.driverArgs];
  let materialiseReceipt = null;
  let trajectory = null;
  let status = "failed";
  let errorCode = PROBE_ERROR_CODES.DRIVER_ERROR;
  let durationMs = 0;
  let cleanedUp = false;
  let timer = null;

  try {
    // Phase 3: Create ephemeral 0o700 workspace and materialise candidate harness.
    const workspaceDir = createPrivateWorkspaceDir(probeEnv.probeDir);
    materialiseReceipt = materialiseHarness({
      workspaceDir,
      compiled,
      dryRun: false,
    });

    // Phase 4: Execute driver turn under bounded AbortController timeout.
    const controller = new AbortController();
    let timedOut = false;
    const startPerf = performance.now();

    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new ProbeTimeoutError());
        reject(new ProbeTimeoutError());
      }, validatedGrant.maxDurationMs);
    });

    const turnPromise = Promise.resolve().then(() =>
      runDriverTurn({
        workspaceDir,
        env: { ...probeEnv.env },
        driverArgs: [...driverArgs],
        driver: validatedGrant.driver,
        probeRunId: validatedGrant.probeRunId,
        signal: controller.signal,
      }),
    );
    // Prevent late unhandled rejections if the timeout wins the race.
    turnPromise.catch(() => {});

    let rawOutput = null;
    try {
      rawOutput = await Promise.race([turnPromise, timeoutPromise]);
      durationMs = Math.max(0, Math.round(performance.now() - startPerf));
      if (timedOut) {
        status = "timed_out";
        errorCode = PROBE_ERROR_CODES.TIMED_OUT;
      } else {
        status = "completed";
        errorCode = null;
      }
    } catch (error) {
      durationMs = Math.max(0, Math.round(performance.now() - startPerf));
      if (timedOut || error instanceof ProbeTimeoutError) {
        status = "timed_out";
        errorCode = PROBE_ERROR_CODES.TIMED_OUT;
      } else {
        status = "failed";
        errorCode = classifySafeProbeError(error, timedOut);
      }
      if (Array.isArray(error?.events)) {
        rawOutput = { events: error.events };
      }
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    }

    // Phase 5: Always project events through redacted TrajectoryV1 builder.
    const { threadId, turnId, events } = extractTurnOutput(rawOutput, validatedGrant.probeRunId);
    try {
      trajectory = buildSafeTrajectory({
        threadId,
        turnId,
        probeRunId: validatedGrant.probeRunId,
        events,
        home: probeEnv.env.HOME,
        maxTrajectoryBytes,
        maxExcerptChars,
      });
    } catch {
      if (status === "completed") {
        status = "failed";
        errorCode = PROBE_ERROR_CODES.TRAJECTORY_ERROR;
      }
      trajectory = buildSafeTrajectory({
        threadId: `probe:${validatedGrant.probeRunId}`,
        turnId: null,
        probeRunId: validatedGrant.probeRunId,
        events: [],
        home: probeEnv.env.HOME,
        maxTrajectoryBytes,
        maxExcerptChars,
      });
    }
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    probeEnv.cleanup();
    cleanedUp = !fs.existsSync(probeEnv.probeDir);
  }

  return {
    schema: PROBE_EXEC_RECEIPT_SCHEMA,
    probeRunId: validatedGrant.probeRunId,
    driver: validatedGrant.driver,
    l0Sha: validatedGrant.l0Sha,
    status,
    durationMs,
    driverArgs,
    materialiseReceipt,
    trajectory,
    errorCode,
    cleanedUp,
  };
}
