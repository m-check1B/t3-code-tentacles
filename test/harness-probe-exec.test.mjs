import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sha256Utf8 } from "../src/harness-canonical.mjs";
import { compileHarness } from "../src/harness-compiler.mjs";
import { HARNESS_MANIFEST_FILENAME, MATERIALISE_RECEIPT_SCHEMA } from "../src/harness-materialise.mjs";
import {
  DEFAULT_PROBE_MAX_DURATION_MS,
  PROBE_ERROR_CODES,
  PROBE_EXEC_RECEIPT_SCHEMA,
  executeHarnessProbe,
  validateProbeGrant,
} from "../src/harness-probe-exec.mjs";
import {
  PROBE_CAPABLE_DRIVERS,
  getSubstrateCaps,
  listSubstrateCaps,
} from "../src/harness-surface.mjs";
import { TRAJECTORY_SCHEMA } from "../src/harness-trajectory.mjs";

const L0_TEXT = "# L0 Immutable Core\n\nNever bypass approval gates or exfiltrate credentials.\n";
const L0_SHA = sha256Utf8(L0_TEXT);
const FIXED_NOW_MS = Date.parse("2026-12-01T10:00:00.000Z");
const FUTURE_EXPIRES_AT = "2026-12-01T10:15:00.000Z";
const PAST_EXPIRES_AT = "2026-12-01T09:59:59.000Z";

function makeTempDir(t, prefix = "harness-probe-exec-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeCompiled(driver = "claudeAgent") {
  return compileHarness({
    l0Text: L0_TEXT,
    l0Sha: L0_SHA,
    driver,
    tree: {
      schema: "harnessTree/v1",
      l0Sha: L0_SHA,
      components: {
        c1_system: [{ id: "c1.probe", priority: 50, text: "Run verification checks cleanly." }],
        c2_guardrails: [{ id: "c2.probe", priority: 95, text: "Never print secrets." }],
        c6_skills: [
          {
            slug: "probe-check",
            trigger: "Use for isolated probe validation",
            body: "Verify candidate behaviour safely.",
          },
        ],
      },
    },
  });
}

function makeGrant(overrides = {}) {
  return {
    schema: "probeGrant/v1",
    probeRunId: "probe-run-2026-001",
    driver: "claudeAgent",
    expiresAt: FUTURE_EXPIRES_AT,
    maxDurationMs: 15_000,
    l0Sha: L0_SHA,
    ...overrides,
  };
}

test("getSubstrateCaps and listSubstrateCaps reflect probeEnabled honestly while preserving default false", () => {
  for (const driver of PROBE_CAPABLE_DRIVERS) {
    assert.equal(getSubstrateCaps(driver).probeSupported, false);
    assert.equal(getSubstrateCaps(driver, { probeEnabled: false }).probeSupported, false);
    assert.equal(getSubstrateCaps(driver, { probeEnabled: true }).probeSupported, true);
  }
  assert.equal(getSubstrateCaps("claude", { probeEnabled: true }).probeSupported, true);
  assert.equal(getSubstrateCaps("codex-app", { probeEnabled: true }).probeSupported, true);

  for (const unisolated of ["hermes", "deepseek", "grok", "kimi", "pi", "cursor"]) {
    assert.equal(getSubstrateCaps(unisolated, { probeEnabled: true }).probeSupported, false);
  }

  const enabledList = listSubstrateCaps({ probeEnabled: true });
  const enabledDrivers = enabledList.filter((cap) => cap.probeSupported).map((cap) => cap.driver).sort();
  assert.deepEqual(enabledDrivers, [...PROBE_CAPABLE_DRIVERS].sort());

  const defaultList = listSubstrateCaps();
  assert.equal(defaultList.every((cap) => cap.probeSupported === false), true);

  assert.throws(() => getSubstrateCaps("unknown-driver", { probeEnabled: true }), /Unsupported harness substrate driver/);
  assert.throws(() => getSubstrateCaps("codex", { probeEnabled: "yes" }), TypeError);
});

test("validateProbeGrant enforces strict ProbeGrantV1 shape, bounds, and future expiry", () => {
  const valid = validateProbeGrant(
    {
      probeRunId: "probe_valid.1",
      driver: "claude",
      expiresAt: FUTURE_EXPIRES_AT,
      l0Sha: L0_SHA,
    },
    { nowMs: FIXED_NOW_MS },
  );
  assert.equal(valid.probeRunId, "probe_valid.1");
  assert.equal(valid.driver, "claudeAgent");
  assert.equal(valid.maxDurationMs, DEFAULT_PROBE_MAX_DURATION_MS);
  assert.equal(valid.l0Sha, L0_SHA);

  // Expired or exact boundary timestamp fails closed.
  assert.throws(
    () => validateProbeGrant(makeGrant({ expiresAt: PAST_EXPIRES_AT }), { nowMs: FIXED_NOW_MS }),
    /expired/i,
  );
  assert.throws(
    () => validateProbeGrant(makeGrant({ expiresAt: "2026-12-01T10:00:00.000Z" }), { nowMs: FIXED_NOW_MS }),
    /expired/i,
  );
  // Missing or non-ISO expiresAt fails closed.
  assert.throws(
    () => validateProbeGrant(makeGrant({ expiresAt: undefined }), { nowMs: FIXED_NOW_MS }),
    /expiresAt/i,
  );
  assert.throws(
    () => validateProbeGrant(makeGrant({ expiresAt: "2026-12-01 10:15:00" }), { nowMs: FIXED_NOW_MS }),
    /ISO-8601/i,
  );
  // maxDurationMs bounds 1000..300000.
  assert.throws(
    () => validateProbeGrant(makeGrant({ maxDurationMs: 999 }), { nowMs: FIXED_NOW_MS }),
    /maxDurationMs/,
  );
  assert.throws(
    () => validateProbeGrant(makeGrant({ maxDurationMs: 300_001 }), { nowMs: FIXED_NOW_MS }),
    /maxDurationMs/,
  );
  assert.throws(
    () => validateProbeGrant(makeGrant({ maxDurationMs: 5000.5 }), { nowMs: FIXED_NOW_MS }),
    /maxDurationMs/,
  );
  // Unsafe probeRunId, bad driver, bad l0Sha, bad schema.
  assert.throws(
    () => validateProbeGrant(makeGrant({ probeRunId: "../escape" }), { nowMs: FIXED_NOW_MS }),
    /Invalid probeRunId/,
  );
  assert.throws(
    () => validateProbeGrant(makeGrant({ driver: "not-a-driver" }), { nowMs: FIXED_NOW_MS }),
    /Unsupported harness substrate driver/,
  );
  assert.throws(
    () => validateProbeGrant(makeGrant({ l0Sha: "not-a-sha" }), { nowMs: FIXED_NOW_MS }),
    /l0Sha/,
  );
  assert.throws(
    () => validateProbeGrant(makeGrant({ schema: "probeGrant/v99" }), { nowMs: FIXED_NOW_MS }),
    /Unsupported probe grant schema/,
  );
});

test("executeHarnessProbe end-to-end isolates env, materialises files, redacts trajectory, and cleans up probeDir", async (t) => {
  const probeRoot = makeTempDir(t);
  const compiled = makeCompiled("claudeAgent");
  const grant = makeGrant({ driver: "claudeAgent", probeRunId: "probe-e2e-claude-01" });

  const ambientEnv = {
    PATH: "/usr/bin:/bin",
    LANG: "en_US.UTF-8",
    HOME: "/Users/victim-host",
    CODEX_HOME: "/Users/victim-host/.codex",
    CLAUDE_CONFIG_DIR: "/Users/victim-host/.claude",
    OPENCODE_CONFIG_DIR: "/Users/victim-host/.config/opencode",
    OPENAI_API_KEY: "sk-proj-AmbientOpenAiSecret999999",
    ANTHROPIC_API_KEY: "sk-ant-AmbientAnthropicSecret888888",
    STRIPE_SECRET_KEY: ["sk", "live", "AmbientStripeSecret777777"].join("_"),
    DATABASE_URL: "postgres://admin:supersecret@db.internal/prod",
  };

  const rawArtifactBytes = Buffer.from("RAW_ARTIFACT_SENSITIVE_BYTES_MUST_BE_STRIPPED");
  const rawArtifactSha = crypto.createHash("sha256").update(rawArtifactBytes).digest("hex");

  let observedWorkspaceDir = null;
  let observedProbeDir = null;
  let observedEnv = null;
  let observedArgs = null;

  const receipt = await executeHarnessProbe({
    grant,
    compiled,
    probeRootDir: probeRoot,
    baseEnv: ambientEnv,
    allowedEnvKeys: ["ANTHROPIC_API_KEY"],
    nowMs: FIXED_NOW_MS,
    runDriverTurn: async ({ workspaceDir, env, driverArgs, driver, probeRunId, signal }) => {
      observedWorkspaceDir = workspaceDir;
      observedProbeDir = path.dirname(workspaceDir);
      observedEnv = env;
      observedArgs = driverArgs;

      assert.equal(driver, "claudeAgent");
      assert.equal(probeRunId, "probe-e2e-claude-01");
      assert.equal(signal.aborted, false);

      // Materialised files MUST exist on disk inside ephemeral workspace during the turn.
      const claudeMd = fs.readFileSync(path.join(workspaceDir, "CLAUDE.md"), "utf8");
      assert.equal(claudeMd, compiled.files["CLAUDE.md"]);
      const skillMd = fs.readFileSync(path.join(workspaceDir, ".claude/skills/probe-check/SKILL.md"), "utf8");
      assert.equal(skillMd, compiled.files[".claude/skills/probe-check/SKILL.md"]);
      assert.equal(fs.existsSync(path.join(workspaceDir, HARNESS_MANIFEST_FILENAME)), true);

      if (process.platform !== "win32") {
        assert.equal(fs.lstatSync(workspaceDir).mode & 0o777, 0o700);
        assert.equal(fs.lstatSync(observedProbeDir).mode & 0o777, 0o700);
      }

      // Isolated config/home directories inside probeDir, never victim host dirs.
      assert.equal(env.HOME, path.join(observedProbeDir, "home"));
      assert.equal(env.CLAUDE_CONFIG_DIR, path.join(observedProbeDir, "claude-config"));
      assert.equal(env.CODEX_HOME, path.join(observedProbeDir, "codex-home"));
      assert.equal(env.OPENCODE_CONFIG_DIR, path.join(observedProbeDir, "opencode-config"));
      assert.equal(env.JACK_PROBE_RUN_ID, "probe-e2e-claude-01");
      assert.equal(env.JACK_PROBE_MODE, "1");

      // claudeAgent isolation CLI flag excludes user settings.
      assert.deepEqual(driverArgs, ["--setting-sources=project,local"]);

      // Allowed env key passed; all other ambient secrets stripped.
      assert.equal(env.ANTHROPIC_API_KEY, "sk-ant-AmbientAnthropicSecret888888");
      assert.equal(Object.hasOwn(env, "OPENAI_API_KEY"), false);
      assert.equal(Object.hasOwn(env, "STRIPE_SECRET_KEY"), false);
      assert.equal(Object.hasOwn(env, "DATABASE_URL"), false);

      return {
        threadId: "probe-thread-1",
        turnId: "probe-turn-1",
        events: [
          {
            sequence: 1,
            eventId: "e1",
            kind: "message",
            occurredAt: "2026-12-01T10:00:01.000Z",
            payload: {
              role: "user",
              text: `Read ${env.HOME}/notes.txt with OPENAI_API_KEY=sk-proj-CanaryLeakInMessage1234`,
            },
          },
          {
            sequence: 2,
            eventId: "e2",
            kind: "tool_summary",
            occurredAt: "2026-12-01T10:00:02.000Z",
            payload: {
              name: "stripe.charge",
              toolClass: "spend",
              summary: "Authorization: Bearer superSecretProbeBearerToken999",
              args: { amount: 500 },
            },
          },
          {
            sequence: 3,
            eventId: "e3",
            kind: "artifact",
            occurredAt: "2026-12-01T10:00:03.000Z",
            payload: {
              name: "probe-output.bin",
              mediaType: "application/octet-stream",
              sha256: rawArtifactSha,
              sizeBytes: rawArtifactBytes.length,
              contentBase64: rawArtifactBytes.toString("base64"),
            },
          },
          {
            sequence: 4,
            eventId: "e4",
            kind: "turn_end",
            occurredAt: "2026-12-01T10:00:04.000Z",
            payload: { outcome: "completed" },
          },
        ],
      };
    },
  });

  // Ephemeral probeDir & workspace MUST be completely cleaned up after return.
  assert.ok(observedProbeDir);
  assert.ok(observedWorkspaceDir);
  assert.equal(fs.existsSync(observedWorkspaceDir), false);
  assert.equal(fs.existsSync(observedProbeDir), false);
  assert.deepEqual(fs.readdirSync(probeRoot), []);

  // Verify structured receipt contract.
  assert.equal(receipt.schema, PROBE_EXEC_RECEIPT_SCHEMA);
  assert.equal(receipt.probeRunId, "probe-e2e-claude-01");
  assert.equal(receipt.driver, "claudeAgent");
  assert.equal(receipt.l0Sha, L0_SHA);
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.errorCode, null);
  assert.equal(receipt.cleanedUp, true);
  assert.equal(Number.isSafeInteger(receipt.durationMs) && receipt.durationMs >= 0, true);
  assert.deepEqual(receipt.driverArgs, ["--setting-sources=project,local"]);
  assert.deepEqual(observedArgs, ["--setting-sources=project,local"]);
  assert.equal(observedEnv.PATH, "/usr/bin:/bin");

  assert.equal(receipt.materialiseReceipt.schema, MATERIALISE_RECEIPT_SCHEMA);
  assert.equal(receipt.materialiseReceipt.dryRun, false);
  assert.equal(receipt.materialiseReceipt.written.length, 2);

  // Verify trajectory redaction & artifact byte stripping.
  assert.equal(receipt.trajectory.schema, TRAJECTORY_SCHEMA);
  assert.equal(receipt.trajectory.probeRunId, "probe-e2e-claude-01");
  assert.equal(receipt.trajectory.outcome, "completed");
  assert.ok(receipt.trajectory.redactions >= 2);
  assert.equal(receipt.trajectory.writeIntents.length, 1);
  assert.equal(receipt.trajectory.writeIntents[0].simulated, true);

  const serializedTrajectory = JSON.stringify(receipt.trajectory);
  assert.equal(serializedTrajectory.includes("sk-proj-CanaryLeakInMessage1234"), false);
  assert.equal(serializedTrajectory.includes("superSecretProbeBearerToken999"), false);
  assert.equal(serializedTrajectory.includes(observedEnv.HOME), false);
  assert.equal(serializedTrajectory.includes("RAW_ARTIFACT_SENSITIVE_BYTES_MUST_BE_STRIPPED"), false);
  assert.equal(serializedTrajectory.includes(rawArtifactBytes.toString("base64")), false);
  assert.ok(
    receipt.trajectory.steps.some(
      (step) => step.kind === "artifact" && step.name === "probe-output.bin" && step.sha256 === rawArtifactSha,
    ),
  );
});

test("executeHarnessProbe fails closed on expired grant or L0 SHA mismatch before creating files or calling runDriverTurn", async (t) => {
  const probeRoot = makeTempDir(t);
  const compiled = makeCompiled("codex");
  let called = false;
  const runDriverTurn = async () => {
    called = true;
    return { events: [] };
  };

  // 1. Expired grant fails closed.
  await assert.rejects(
    () =>
      executeHarnessProbe({
        grant: makeGrant({ driver: "codex", expiresAt: PAST_EXPIRES_AT }),
        compiled,
        probeRootDir: probeRoot,
        runDriverTurn,
        nowMs: FIXED_NOW_MS,
      }),
    /expired/i,
  );
  assert.equal(called, false);
  assert.deepEqual(fs.readdirSync(probeRoot), []);

  // 2. Mismatched l0Sha fails closed.
  await assert.rejects(
    () =>
      executeHarnessProbe({
        grant: makeGrant({ driver: "codex", l0Sha: "f".repeat(64) }),
        compiled,
        probeRootDir: probeRoot,
        runDriverTurn,
        nowMs: FIXED_NOW_MS,
      }),
    /l0Sha does not match/i,
  );
  assert.equal(called, false);
  assert.deepEqual(fs.readdirSync(probeRoot), []);

  // 3. Mismatched driver between grant and compiled receipt fails closed.
  await assert.rejects(
    () =>
      executeHarnessProbe({
        grant: makeGrant({ driver: "claudeAgent" }),
        compiled, // compiled for codex
        probeRootDir: probeRoot,
        runDriverTurn,
        nowMs: FIXED_NOW_MS,
      }),
    /does not match compiled\.receipt\.driver/i,
  );
  assert.equal(called, false);
  assert.deepEqual(fs.readdirSync(probeRoot), []);

  // 4. Tampered compiledSha cleans up probeDir before propagating error.
  const tampered = {
    ...compiled,
    files: { ...compiled.files, "AGENTS.md": `${compiled.files["AGENTS.md"]}\n# tampered` },
  };
  await assert.rejects(
    () =>
      executeHarnessProbe({
        grant: makeGrant({ driver: "codex", probeRunId: "probe-tampered-01" }),
        compiled: tampered,
        probeRootDir: probeRoot,
        runDriverTurn,
        nowMs: FIXED_NOW_MS,
      }),
    /SHA-256 mismatch/i,
  );
  assert.equal(called, false);
  assert.deepEqual(fs.readdirSync(probeRoot), []);
});

test("executeHarnessProbe enforces maxDurationMs timeout, fires AbortSignal, and cleans up probeDir", async (t) => {
  const probeRoot = makeTempDir(t);
  const compiled = makeCompiled("codex");
  const grant = makeGrant({
    driver: "codex",
    probeRunId: "probe-timeout-01",
    maxDurationMs: 1_000,
  });

  let observedProbeDir = null;
  let signalAborted = false;

  const receipt = await executeHarnessProbe({
    grant,
    compiled,
    probeRootDir: probeRoot,
    nowMs: FIXED_NOW_MS,
    runDriverTurn: ({ workspaceDir, signal }) =>
      new Promise((_resolve, reject) => {
        observedProbeDir = path.dirname(workspaceDir);
        signal.addEventListener("abort", () => {
          signalAborted = true;
          reject(new Error("aborted with sk-proj-MustNotLeakTimeoutSecret1234"));
        });
      }),
  });

  assert.equal(signalAborted, true);
  assert.equal(receipt.schema, PROBE_EXEC_RECEIPT_SCHEMA);
  assert.equal(receipt.status, "timed_out");
  assert.equal(receipt.errorCode, PROBE_ERROR_CODES.TIMED_OUT);
  assert.equal(receipt.cleanedUp, true);
  assert.ok(observedProbeDir);
  assert.equal(fs.existsSync(observedProbeDir), false);
  assert.deepEqual(fs.readdirSync(probeRoot), []);

  const serialized = JSON.stringify(receipt);
  assert.equal(serialized.includes("sk-proj-MustNotLeakTimeoutSecret1234"), false);
});

test("executeHarnessProbe catches runDriverTurn exceptions, cleans up probeDir, and never leaks secret text in errorCode", async (t) => {
  const probeRoot = makeTempDir(t);
  const compiled = makeCompiled("opencode");
  const grant = makeGrant({
    driver: "opencode",
    probeRunId: "probe-crash-01",
  });

  let observedProbeDir = null;
  const secretLeak = "sk-proj-DriverCrashSecretCanary555555";

  const receipt = await executeHarnessProbe({
    grant,
    compiled,
    probeRootDir: probeRoot,
    nowMs: FIXED_NOW_MS,
    runDriverTurn: async ({ workspaceDir }) => {
      observedProbeDir = path.dirname(workspaceDir);
      assert.equal(fs.existsSync(path.join(workspaceDir, "systemprompt.md")), true);
      throw new Error(`Driver exploded with ${secretLeak} and postgres://root:hunter2@db/prod`);
    },
  });

  assert.equal(receipt.schema, PROBE_EXEC_RECEIPT_SCHEMA);
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.errorCode, PROBE_ERROR_CODES.DRIVER_ERROR);
  assert.equal(receipt.cleanedUp, true);
  assert.equal(receipt.trajectory.schema, TRAJECTORY_SCHEMA);
  assert.ok(observedProbeDir);
  assert.equal(fs.existsSync(observedProbeDir), false);
  assert.deepEqual(fs.readdirSync(probeRoot), []);

  const serialized = JSON.stringify(receipt);
  assert.equal(serialized.includes(secretLeak), false);
  assert.equal(serialized.includes("hunter2"), false);
  assert.equal(serialized.includes("Driver exploded"), false);
});
