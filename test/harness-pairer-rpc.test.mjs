import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sha256Utf8 } from "../src/harness-canonical.mjs";
import { compileHarness } from "../src/harness-compiler.mjs";
import {
  HARNESS_MANIFEST_FILENAME,
  MATERIALISE_RECEIPT_SCHEMA,
} from "../src/harness-materialise.mjs";
import { SUBSTRATE_CAPS_SCHEMA } from "../src/harness-surface.mjs";
import { PROBE_EXEC_RECEIPT_SCHEMA } from "../src/harness-probe-exec.mjs";
import { TRAJECTORY_SCHEMA } from "../src/harness-trajectory.mjs";
import {
  HARNESS_RPC_METHODS,
  LoopbackRuntimeAdapter,
  OutboundPairer,
  REMOTE_RPC_METHODS,
  RemoteRpcShim,
} from "../src/outbound-pairer.mjs";
import { projectThreadEvents, recordThreadEvents } from "../src/thread-events.mjs";

const THREAD_ID = "513a9a59-ff51-405c-a655-d6ef4fc46b3b";
const PRIVATE_THREAD_ID = "613a9a59-ff51-405c-a655-d6ef4fc46b3c";
const L0_TEXT = "# L0 Core\n\nStay within workspace scope.\n";
const L0_SHA = sha256Utf8(L0_TEXT);

function makeTempDir(t, prefix = "harness-rpc-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeCompiled(driver = "codex") {
  return compileHarness({
    l0Text: L0_TEXT,
    l0Sha: L0_SHA,
    driver,
    tree: {
      schema: "harnessTree/v1",
      l0Sha: L0_SHA,
      components: {
        c1_system: [{ id: "c1.rpc", priority: 10, text: "Work safely." }],
        c6_skills: [{ slug: "rpc-skill", trigger: "RPC test", body: "Skill body." }],
      },
    },
  });
}

function rpc(id, method, params = {}) {
  return { version: 1, type: "rpc.request", id, method, params };
}

test("harness RPCs do not mutate legacy REMOTE_RPC_METHODS and require enableHarness opt-in", async (t) => {
  for (const method of HARNESS_RPC_METHODS) {
    assert.equal(REMOTE_RPC_METHODS.includes(method), false);
  }
  const ws = makeTempDir(t);
  const adapter = new LoopbackRuntimeAdapter({
    client: { thread: async () => ({ thread: { id: THREAD_ID, worktreePath: ws } }) },
    allowedWorkspaces: [ws],
  });

  // Disabled by default (preserves Sphere legacy contract).
  const defaultShim = new RemoteRpcShim(adapter);
  const rejected = await defaultShim.handle(rpc("h-off", "harness-surface", { driver: "codex" }));
  assert.equal(rejected.type, "rpc.error");
  assert.equal(rejected.error.code, "computer.unavailable");

  // Enabled when opted in via enableHarness: true.
  const harnessShim = new RemoteRpcShim(adapter, { enableHarness: true });
  assert.deepEqual(
    harnessShim.rpcMethods,
    [...REMOTE_RPC_METHODS, ...HARNESS_RPC_METHODS],
  );
  const ok = await harnessShim.handle(rpc("h-on", "harness-surface", { driver: "codex" }));
  assert.equal(ok.type, "rpc.result");
  assert.equal(ok.result.driver, "codex");

  // OutboundPairer forwards enableHarness to RemoteRpcShim.
  class StubWS { constructor() {} addEventListener() {} close() {} }
  const pairer = new OutboundPairer({
    runtime: adapter,
    enableHarness: true,
    WebSocketImpl: StubWS,
    pairStateFile: path.join(ws, "presence.json"),
  });
  assert.deepEqual(pairer.shim.rpcMethods, [...REMOTE_RPC_METHODS, ...HARNESS_RPC_METHODS]);
});

test("harness-surface RPC returns single driver caps or full list and fails closed on unknown driver/params", async () => {
  const adapter = new LoopbackRuntimeAdapter({ client: {} });
  const shim = new RemoteRpcShim(adapter, { enableHarness: true });

  const single = await shim.handle(rpc("surf-1", "harness-surface", { driver: "claudeAgent" }));
  assert.equal(single.type, "rpc.result");
  assert.equal(single.result.schema, SUBSTRATE_CAPS_SCHEMA);
  assert.equal(single.result.driver, "claudeAgent");
  assert.equal(single.result.guardFile, ".claude/settings.local.json");

  const all = await shim.handle(rpc("surf-2", "harness-surface", {}));
  assert.equal(all.type, "rpc.result");
  assert.ok(Array.isArray(all.result));
  assert.ok(all.result.some((cap) => cap.driver === "codex"));
  assert.ok(all.result.some((cap) => cap.driver === "opencode"));
  assert.ok(all.result.some((cap) => cap.driver === "claudeAgent"));

  const unknownDriver = await shim.handle(rpc("surf-3", "harness-surface", { driver: "nonexistent" }));
  assert.equal(unknownDriver.type, "rpc.error");

  const extraParam = await shim.handle(rpc("surf-4", "harness-surface", { driver: "codex", evil: true }));
  assert.equal(extraParam.type, "rpc.error");
});

test("harness-trajectory RPC reads real journal events, redacts secrets, strips raw artifacts, and enforces thread scope", async (t) => {
  const allowedWs = makeTempDir(t, "harness-traj-ws-");
  const privateWs = makeTempDir(t, "harness-traj-priv-");
  const journalDir = makeTempDir(t, "harness-traj-journal-");
  const fakeHome = "/Users/alice-canary";

  const thread = {
    id: THREAD_ID,
    worktreePath: allowedWs,
    messages: [
      {
        id: "m1",
        role: "user",
        text: `Check ${fakeHome}/secrets.json with OPENAI_API_KEY=sk-proj-CanarySecret12345678`,
        createdAt: "2026-12-01T08:00:00.000Z",
        turnId: "turn-1",
      },
      {
        id: "m2",
        role: "assistant",
        text: "Done! Token sk-ant-CanaryAnthropic999999 was masked.",
        createdAt: "2026-12-01T08:00:05.000Z",
        turnId: "turn-1",
      },
    ],
    activities: [
      {
        id: "act1",
        kind: "tool.completed",
        summary: "Ran check with Authorization: Bearer topSecretJwtCanaryToken123",
        createdAt: "2026-12-01T08:00:02.000Z",
      },
    ],
    session: { status: "ready" },
    latestTurn: { turnId: "turn-1", state: "completed", completedAt: "2026-12-01T08:00:06.000Z" },
  };

  const projected = projectThreadEvents(thread);
  const rawBlob = Buffer.from("SUPER_SECRET_RAW_ARTIFACT_BYTES_DO_NOT_EXPORT");
  const rawSha = crypto.createHash("sha256").update(rawBlob).digest("hex");
  projected.events.push({
    eventId: "artifact:blob1",
    kind: "artifact",
    occurredAt: "2026-12-01T08:00:03.000Z",
    payload: {
      name: "report.pdf",
      mediaType: "application/pdf",
      sha256: rawSha,
      sizeBytes: rawBlob.length,
      contentBase64: rawBlob.toString("base64"),
    },
  });
  recordThreadEvents(THREAD_ID, projected.events, { directory: journalDir, state: projected.state });

  // Also record a journal for a private out-of-scope thread to ensure it is refused.
  recordThreadEvents(
    PRIVATE_THREAD_ID,
    [
      {
        eventId: "priv:1",
        kind: "message",
        occurredAt: "2026-12-01T08:00:00.000Z",
        payload: { role: "user", text: "Private thread content" },
      },
    ],
    { directory: journalDir },
  );

  const client = {
    thread: async (id) => {
      if (id === THREAD_ID) return { thread };
      if (id === PRIVATE_THREAD_ID) return { thread: { id: PRIVATE_THREAD_ID, worktreePath: privateWs } };
      throw new Error("not found");
    },
  };

  const adapter = new LoopbackRuntimeAdapter({
    client,
    allowedWorkspaces: [allowedWs],
    threadEventsDirectory: journalDir,
    workspaceHome: fakeHome,
  });
  const shim = new RemoteRpcShim(adapter, { enableHarness: true });

  const reply = await shim.handle(
    rpc("traj-1", "harness-trajectory", {
      threadId: THREAD_ID,
      turnId: "turn-1",
      probeRunId: "probe-42",
      maxBytes: 16384,
      maxExcerptChars: 300,
      afterSequence: 0,
    }),
  );

  assert.equal(reply.type, "rpc.result");
  const traj = reply.result;
  assert.equal(traj.schema, TRAJECTORY_SCHEMA);
  assert.equal(traj.threadId, THREAD_ID);
  assert.equal(traj.turnId, "turn-1");
  assert.equal(traj.probeRunId, "probe-42");
  assert.equal(traj.outcome, "completed");
  assert.deepEqual(traj.sequenceGaps, []);
  assert.ok(traj.redactions >= 3);

  const serialized = JSON.stringify(traj);
  assert.equal(serialized.includes("sk-proj-CanarySecret12345678"), false);
  assert.equal(serialized.includes("sk-ant-CanaryAnthropic999999"), false);
  assert.equal(serialized.includes("topSecretJwtCanaryToken123"), false);
  assert.equal(serialized.includes("alice-canary"), false);
  assert.equal(serialized.includes("SUPER_SECRET_RAW_ARTIFACT_BYTES_DO_NOT_EXPORT"), false);
  assert.equal(serialized.includes(rawBlob.toString("base64")), false);
  assert.ok(traj.steps.some((step) => step.kind === "artifact" && step.name === "report.pdf" && step.sha256 === rawSha));

  // Pagination via afterSequence returns only subsequent events with no false gaps.
  const tail = await shim.handle(
    rpc("traj-2", "harness-trajectory", { threadId: THREAD_ID, afterSequence: 2 }),
  );
  assert.equal(tail.type, "rpc.result");
  assert.deepEqual(tail.result.sequenceGaps, []);
  assert.ok(tail.result.steps.every((step) => step.seq > 2));

  // Private out-of-scope thread MUST fail closed.
  const refused = await shim.handle(
    rpc("traj-3", "harness-trajectory", { threadId: PRIVATE_THREAD_ID }),
  );
  assert.equal(refused.type, "rpc.error");
  assert.equal(refused.error.code, "computer.unavailable");
});

test("harness-materialise RPC defaults to dryRun: true, enforces root containment, and blocks traversal/symlinks", async (t) => {
  const allowedRoot = makeTempDir(t, "harness-rpc-root-");
  const allowedSub = path.join(allowedRoot, "workspace-a");
  fs.mkdirSync(allowedSub);
  const outsideDir = makeTempDir(t, "harness-rpc-outside-");

  const compiled = makeCompiled("codex");
  const adapter = new LoopbackRuntimeAdapter({
    client: {},
    allowedWorkspaces: [allowedRoot],
  });
  const shim = new RemoteRpcShim(adapter, { enableHarness: true });

  // 1. Omitting dryRun defaults to dryRun: true (no files written!).
  const dryDefault = await shim.handle(
    rpc("mat-1", "harness-materialise", { workspaceDir: allowedSub, compiled }),
  );
  assert.equal(dryDefault.type, "rpc.result");
  assert.equal(dryDefault.result.schema, MATERIALISE_RECEIPT_SCHEMA);
  assert.equal(dryDefault.result.dryRun, true);
  assert.deepEqual(dryDefault.result.written, []);
  assert.equal(dryDefault.result.manifestSha256, null);
  assert.deepEqual(fs.readdirSync(allowedSub), []);

  // 2. Explicit dryRun: false inside allowed root writes files + manifest.
  const applied = await shim.handle(
    rpc("mat-2", "harness-materialise", { workspaceDir: allowedSub, compiled, dryRun: false }),
  );
  assert.equal(applied.type, "rpc.result");
  assert.equal(applied.result.dryRun, false);
  assert.equal(applied.result.written.length, 2);
  assert.equal(fs.existsSync(path.join(allowedSub, "AGENTS.md")), true);
  assert.equal(fs.existsSync(path.join(allowedSub, HARNESS_MANIFEST_FILENAME)), true);

  // 3. Outside workspace is refused (fail closed).
  const refusedOutside = await shim.handle(
    rpc("mat-3", "harness-materialise", { workspaceDir: outsideDir, compiled, dryRun: false }),
  );
  assert.equal(refusedOutside.type, "rpc.error");
  assert.deepEqual(fs.readdirSync(outsideDir), []);

  // 4. Lexical traversal outside allowed root is refused.
  const traversalPath = path.join(allowedRoot, "..", path.basename(outsideDir));
  const refusedTraversal = await shim.handle(
    rpc("mat-4", "harness-materialise", { workspaceDir: `${allowedRoot}/../${path.basename(outsideDir)}`, compiled, dryRun: false }),
  );
  assert.equal(refusedTraversal.type, "rpc.error");
  assert.notEqual(traversalPath, allowedRoot);

  // 5. Symlink inside allowed root pointing outside is refused.
  const escapeLink = path.join(allowedRoot, "escape-link");
  fs.symlinkSync(outsideDir, escapeLink);
  const refusedSymlink = await shim.handle(
    rpc("mat-5", "harness-materialise", { workspaceDir: escapeLink, compiled, dryRun: false }),
  );
  assert.equal(refusedSymlink.type, "rpc.error");
  assert.deepEqual(fs.readdirSync(outsideDir), []);

  // 6. Nested directory behind a symlinked parent inside allowed root is refused.
  const nestedOutside = path.join(outsideDir, "nested");
  fs.mkdirSync(nestedOutside);
  const refusedNestedSymlink = await shim.handle(
    rpc("mat-6", "harness-materialise", {
      workspaceDir: path.join(escapeLink, "nested"),
      compiled,
      dryRun: false,
    }),
  );
  assert.equal(refusedNestedSymlink.type, "rpc.error");
  assert.deepEqual(fs.readdirSync(nestedOutside), []);

  // 7. Untracked file in another allowed subdir is refused unless allowOverwriteUntracked: true.
  const userSub = path.join(allowedRoot, "workspace-user");
  fs.mkdirSync(userSub);
  fs.writeFileSync(path.join(userSub, "AGENTS.md"), "# User handwritten", "utf8");
  const refusedUntracked = await shim.handle(
    rpc("mat-7", "harness-materialise", { workspaceDir: userSub, compiled, dryRun: false }),
  );
  assert.equal(refusedUntracked.type, "rpc.error");
  assert.equal(fs.readFileSync(path.join(userSub, "AGENTS.md"), "utf8"), "# User handwritten");

  const allowedOverwrite = await shim.handle(
    rpc("mat-8", "harness-materialise", {
      workspaceDir: userSub,
      compiled,
      dryRun: false,
      allowOverwriteUntracked: true,
    }),
  );
  assert.equal(allowedOverwrite.type, "rpc.result");
  assert.equal(fs.readFileSync(path.join(userSub, "AGENTS.md"), "utf8"), compiled.files["AGENTS.md"]);

  // 8. Non-boolean dryRun or unknown param is refused.
  const badDryRun = await shim.handle(
    rpc("mat-9", "harness-materialise", { workspaceDir: allowedSub, compiled, dryRun: "false" }),
  );
  assert.equal(badDryRun.type, "rpc.error");
  const extraParam = await shim.handle(
    rpc("mat-10", "harness-materialise", { workspaceDir: allowedSub, compiled, unknownFlag: 1 }),
  );
  assert.equal(extraParam.type, "rpc.error");
});

test("harness-probe RPC fails closed when unconfigured and harness-surface accurately reports probeSupported", async (t) => {
  const probeRoot = makeTempDir(t, "harness-rpc-probe-unconf-");
  const compiled = makeCompiled("claudeAgent");
  const fixedNow = Date.parse("2026-12-01T10:00:00.000Z");
  const grant = {
    schema: "probeGrant/v1",
    probeRunId: "probe-rpc-unconf-01",
    driver: "claudeAgent",
    expiresAt: "2026-12-01T10:10:00.000Z",
    maxDurationMs: 10_000,
    l0Sha: L0_SHA,
  };

  assert.equal(HARNESS_RPC_METHODS.includes("harness-probe"), true);
  assert.equal(REMOTE_RPC_METHODS.includes("harness-probe"), false);

  // Neither probeRootDir nor runProbeTurnImpl configured.
  const unconfigured = new LoopbackRuntimeAdapter({ client: {}, now: () => fixedNow });
  const shimUnconf = new RemoteRpcShim(unconfigured, { enableHarness: true });

  const surfOff = await shimUnconf.handle(rpc("ps-1", "harness-surface", { driver: "claudeAgent" }));
  assert.equal(surfOff.type, "rpc.result");
  assert.equal(surfOff.result.probeSupported, false);

  const refusedUnconf = await shimUnconf.handle(rpc("pr-1", "harness-probe", { grant, compiled }));
  assert.equal(refusedUnconf.type, "rpc.error");
  assert.equal(refusedUnconf.error.code, "computer.unavailable");

  // Only probeRootDir configured without runProbeTurnImpl still fails closed.
  const rootOnly = new LoopbackRuntimeAdapter({ client: {}, probeRootDir: probeRoot, now: () => fixedNow });
  const shimRootOnly = new RemoteRpcShim(rootOnly, { enableHarness: true });
  const surfRootOnly = await shimRootOnly.handle(rpc("ps-2", "harness-surface", { driver: "codex" }));
  assert.equal(surfRootOnly.type, "rpc.result");
  assert.equal(surfRootOnly.result.probeSupported, false);
  const refusedRootOnly = await shimRootOnly.handle(rpc("pr-2", "harness-probe", { grant, compiled }));
  assert.equal(refusedRootOnly.type, "rpc.error");
  assert.deepEqual(fs.readdirSync(probeRoot), []);
});

test("harness-probe RPC executes isolated probe, intersects allowedEnvKeys against adapter allowlist, and updates harness-surface", async (t) => {
  const probeRoot = makeTempDir(t, "harness-rpc-probe-live-");
  const compiled = makeCompiled("claudeAgent");
  const fixedNow = Date.parse("2026-12-01T10:00:00.000Z");
  const grant = {
    schema: "probeGrant/v1",
    probeRunId: "probe-rpc-live-01",
    driver: "claudeAgent",
    expiresAt: "2026-12-01T10:10:00.000Z",
    maxDurationMs: 10_000,
    l0Sha: L0_SHA,
  };

  const probeBaseEnv = {
    PATH: "/usr/bin:/bin",
    LANG: "C.UTF-8",
    OPENAI_API_KEY: "sk-proj-AllowedOpenAiCanary111111",
    ANTHROPIC_API_KEY: "sk-ant-BlockedAnthropicCanary222222",
    STRIPE_SECRET_KEY: ["sk", "live", "BlockedStripeCanary333333"].join("_"),
    DATABASE_URL: "postgres://admin:secret@db.internal/prod",
  };

  let capturedEnv = null;
  let capturedArgs = null;
  let capturedWorkspace = null;

  const adapter = new LoopbackRuntimeAdapter({
    client: {},
    probeRootDir: probeRoot,
    probeAllowedEnvKeys: ["OPENAI_API_KEY"],
    probeBaseEnv,
    now: () => fixedNow,
    runProbeTurnImpl: async ({ workspaceDir, env, driverArgs }) => {
      capturedEnv = env;
      capturedArgs = driverArgs;
      capturedWorkspace = workspaceDir;
      assert.equal(fs.existsSync(path.join(workspaceDir, "CLAUDE.md")), true);
      return {
        events: [
          {
            sequence: 1,
            kind: "message",
            payload: { role: "assistant", text: "Probe ran with sk-proj-AllowedOpenAiCanary111111" },
          },
          {
            sequence: 2,
            kind: "turn_end",
            payload: { outcome: "completed" },
          },
        ],
      };
    },
  });

  // Disabled when enableHarness is false.
  const disabledShim = new RemoteRpcShim(adapter);
  const disabledRes = await disabledShim.handle(rpc("pr-off", "harness-probe", { grant, compiled }));
  assert.equal(disabledRes.type, "rpc.error");

  const shim = new RemoteRpcShim(adapter, { enableHarness: true });

  // harness-surface reflects live probe readiness accurately per driver.
  for (const supported of ["codex", "claudeAgent", "opencode", "antigravity"]) {
    const res = await shim.handle(rpc(`surf-ok-${supported}`, "harness-surface", { driver: supported }));
    assert.equal(res.type, "rpc.result");
    assert.equal(res.result.probeSupported, true);
  }
  for (const unisolated of ["hermes", "deepseek", "grok", "kimi", "pi", "cursor"]) {
    const res = await shim.handle(rpc(`surf-no-${unisolated}`, "harness-surface", { driver: unisolated }));
    assert.equal(res.type, "rpc.result");
    assert.equal(res.result.probeSupported, false);
  }
  const allSurf = await shim.handle(rpc("surf-all", "harness-surface", {}));
  assert.equal(allSurf.type, "rpc.result");
  const supportedInList = allSurf.result.filter((c) => c.probeSupported).map((c) => c.driver).sort();
  assert.deepEqual(supportedInList, ["antigravity", "claudeAgent", "codex", "opencode"]);

  // RPC asks for blocked master secrets alongside OPENAI_API_KEY -> intersection admits ONLY OPENAI_API_KEY.
  const ok = await shim.handle(
    rpc("pr-live-1", "harness-probe", {
      grant,
      compiled,
      allowedEnvKeys: ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "STRIPE_SECRET_KEY", "DATABASE_URL"],
    }),
  );
  assert.equal(ok.type, "rpc.result");
  assert.equal(ok.result.schema, PROBE_EXEC_RECEIPT_SCHEMA);
  assert.equal(ok.result.status, "completed");
  assert.equal(ok.result.errorCode, null);
  assert.equal(ok.result.cleanedUp, true);
  assert.deepEqual(ok.result.driverArgs, ["--setting-sources=project,local"]);
  assert.deepEqual(capturedArgs, ["--setting-sources=project,local"]);
  assert.equal(capturedEnv.OPENAI_API_KEY, "sk-proj-AllowedOpenAiCanary111111");
  assert.equal(Object.hasOwn(capturedEnv, "ANTHROPIC_API_KEY"), false);
  assert.equal(Object.hasOwn(capturedEnv, "STRIPE_SECRET_KEY"), false);
  assert.equal(Object.hasOwn(capturedEnv, "DATABASE_URL"), false);
  assert.equal(fs.existsSync(capturedWorkspace), false);
  assert.deepEqual(fs.readdirSync(probeRoot), []);

  // Trajectory redacts canary secret even for allowed env key value.
  assert.equal(JSON.stringify(ok.result.trajectory).includes("sk-proj-AllowedOpenAiCanary111111"), false);
  assert.ok(ok.result.trajectory.redactions >= 1);

  // Adapter with empty probeAllowedEnvKeys (default) strips ALL requested secrets.
  let capturedZeroSecretsEnv = null;
  const zeroAllowAdapter = new LoopbackRuntimeAdapter({
    client: {},
    probeRootDir: probeRoot,
    probeBaseEnv,
    now: () => fixedNow,
    runProbeTurnImpl: async ({ env }) => {
      capturedZeroSecretsEnv = env;
      return { events: [] };
    },
  });
  const zeroAllowShim = new RemoteRpcShim(zeroAllowAdapter, { enableHarness: true });
  const zeroRes = await zeroAllowShim.handle(
    rpc("pr-zero", "harness-probe", {
      grant: { ...grant, probeRunId: "probe-rpc-zero-01" },
      compiled,
      allowedEnvKeys: ["OPENAI_API_KEY", "STRIPE_SECRET_KEY"],
    }),
  );
  assert.equal(zeroRes.type, "rpc.result");
  assert.equal(Object.hasOwn(capturedZeroSecretsEnv, "OPENAI_API_KEY"), false);
  assert.equal(Object.hasOwn(capturedZeroSecretsEnv, "STRIPE_SECRET_KEY"), false);

  // Unknown param, non-array allowedEnvKeys, and expired grant fail closed.
  const badParam = await shim.handle(rpc("pr-bad-1", "harness-probe", { grant, compiled, extra: 1 }));
  assert.equal(badParam.type, "rpc.error");
  const badEnvKeys = await shim.handle(rpc("pr-bad-2", "harness-probe", { grant, compiled, allowedEnvKeys: "OPENAI_API_KEY" }));
  assert.equal(badEnvKeys.type, "rpc.error");
  const expiredRes = await shim.handle(
    rpc("pr-bad-3", "harness-probe", {
      grant: { ...grant, probeRunId: "probe-rpc-exp-01", expiresAt: "2026-12-01T09:00:00.000Z" },
      compiled,
    }),
  );
  assert.equal(expiredRes.type, "rpc.error");
  assert.deepEqual(fs.readdirSync(probeRoot), []);
});
