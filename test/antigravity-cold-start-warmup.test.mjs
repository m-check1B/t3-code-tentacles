import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ANTIGRAVITY_COLD_START_WARMUP_MODEL,
  ANTIGRAVITY_COLD_START_WARMUP_PROMPT,
  ANTIGRAVITY_COLD_START_WARMUP_TITLE,
  ANTIGRAVITY_WARMUP_COOLDOWN_MS,
  hasLocalAntigravityCredentials,
  needsAntigravityColdStartWarmup,
  warmupAntigravityIfUnchecked,
} from "../src/antigravity.mjs";
import { doctor } from "../src/bridge.mjs";
import { LoopbackRuntimeAdapter } from "../src/outbound-pairer.mjs";
import { translateCommand } from "../src/t3-v2.mjs";

const MODELS = [
  { slug: "gemini-4-neon", name: "Gemini 4 Neon", isDefault: true },
  { slug: "gemini-4-argon", name: "Gemini 4 Argon" },
];

const COLD_START_PROVIDER = Object.freeze({
  instanceId: "antigravity",
  driver: "antigravity",
  enabled: true,
  installed: true,
  status: "warning",
  auth: { status: "unknown", type: "oauth-personal" },
  message: "Antigravity is installed. Google account access is not checked yet.",
  models: [],
});

function createSyntheticT3Home(t, { withToken = true, tokenBytes = "{\"synthetic\":true}\n", symlinkToken = false } = {}) {
  const t3Home = fs.mkdtempSync(path.join(os.tmpdir(), "tentacles-ag-t3home-"));
  t.after(() => fs.rmSync(t3Home, { recursive: true, force: true }));
  if (withToken) {
    const acpDir = path.join(t3Home, "userdata", "providers", "antigravity", "profile-hash-01", "antigravity-acp");
    fs.mkdirSync(acpDir, { recursive: true, mode: 0o700 });
    const tokenPath = path.join(acpDir, "acp_token.json");
    if (symlinkToken) {
      const target = path.join(t3Home, "outside-token.json");
      fs.writeFileSync(target, tokenBytes, { mode: 0o600 });
      fs.symlinkSync(target, tokenPath);
    } else {
      fs.writeFileSync(tokenPath, tokenBytes, { mode: 0o600 });
    }
  }
  return t3Home;
}

function createWarmupFixture(t, {
  provider = { ...COLD_START_PROVIDER, auth: { ...COLD_START_PROVIDER.auth }, models: [] },
  settings = { providerInstances: { antigravity: { driver: "antigravity", enabled: true } } },
  projects = [{ id: "proj-1", title: "Workspace", workspaceRoot: "/synthetic/workspace" }],
  version = "0.1.15",
  baseUrl,
  t3Home,
  pollsUntilTransition = 1,
  transitionTo = {
    ...COLD_START_PROVIDER,
    status: "ready",
    auth: { status: "authenticated", type: "oauth-personal" },
    message: undefined,
    models: MODELS,
  },
  onDispatch,
  onShell,
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tentacles-ag-warmup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const effectiveT3Home = t3Home ?? createSyntheticT3Home(t, { withToken: true });
  let currentProvider = provider;
  let pollsAfterStart = 0;
  let started = false;
  const calls = {
    shell: 0,
    refresh: [],
    config: 0,
    dispatches: [],
  };

  const client = {
    ...(baseUrl ? { baseUrl } : {}),
    snapshot: async () => ({ projects, threads: [] }),
    shell: async (opts) => {
      calls.shell += 1;
      if (onShell) return onShell(opts);
      return { projects, threads: [] };
    },
    getSettings: async () => settings,
    refreshProvider: async (id) => {
      // Stock T3 Code leaves Antigravity in warning/unknown/models:[] after refreshProviders.
      calls.refresh.push(id);
    },
    rpc: async (tag) => {
      assert.equal(tag, "server.getConfig");
      calls.config += 1;
      if (started && transitionTo !== null) {
        pollsAfterStart += 1;
        if (pollsAfterStart >= pollsUntilTransition) {
          currentProvider = transitionTo;
        }
      }
      return {
        environment: { serverVersion: version },
        providers: currentProvider ? [currentProvider] : [],
      };
    },
    dispatch: async (command) => {
      calls.dispatches.push(command);
      if (onDispatch) await onDispatch(command);
      if (command.type === "thread.turn.start") {
        started = true;
      }
      return { sequence: calls.dispatches.length };
    },
    request: async () => ({ talkTurnResult: "v1" }),
  };

  const options = {
    fetchImpl: async () => { throw new Error("Synthetic Hermes absent"); },
    pairStateFile: path.join(dir, "pair.json"),
    openrouterTokenFile: path.join(dir, "absent-token"),
    hermesHome: dir,
    refreshDirectory: path.join(dir, "doctor-refresh"),
    t3Home: effectiveT3Home,
    antigravityWarmupPollMs: 10,
    antigravityWarmupTimeoutMs: 2_000,
    antigravityWarmupCleanupTimeoutMs: 500,
  };

  return { client, calls, options, dir, setProvider: (next) => { currentProvider = next; } };
}

const antigravityRow = (report) => report.labs.find((lab) => lab.instanceId === "antigravity");

test("hasLocalAntigravityCredentials detects non-empty oauth token and refuses empty/missing/symlinked files", (t) => {
  const validHome = createSyntheticT3Home(t, { withToken: true });
  assert.equal(hasLocalAntigravityCredentials({ t3Home: validHome, provider: COLD_START_PROVIDER }), true);

  const missingHome = createSyntheticT3Home(t, { withToken: false });
  assert.equal(hasLocalAntigravityCredentials({ t3Home: missingHome, provider: COLD_START_PROVIDER }), false);

  const emptyHome = createSyntheticT3Home(t, { withToken: true, tokenBytes: "" });
  assert.equal(hasLocalAntigravityCredentials({ t3Home: emptyHome, provider: COLD_START_PROVIDER }), false);

  const symlinkHome = createSyntheticT3Home(t, { withToken: true, symlinkToken: true });
  assert.equal(hasLocalAntigravityCredentials({ t3Home: symlinkHome, provider: COLD_START_PROVIDER }), false);

  // API-key and agent-platform modes check settings or env, never requiring acp_token.json.
  assert.equal(hasLocalAntigravityCredentials({
    t3Home: missingHome,
    provider: { ...COLD_START_PROVIDER, auth: { status: "unknown", type: "gemini-api-key" } },
    settings: { providerInstances: { antigravity: { config: { apiKey: "synthetic-key" } } } },
    env: {},
  }), true);
  assert.equal(hasLocalAntigravityCredentials({
    t3Home: missingHome,
    provider: { ...COLD_START_PROVIDER, auth: { status: "unknown", type: "gemini-api-key" } },
    settings: {},
    env: { GEMINI_API_KEY: "synthetic-env-key" },
  }), true);
  assert.equal(hasLocalAntigravityCredentials({
    t3Home: missingHome,
    provider: { ...COLD_START_PROVIDER, auth: { status: "unknown", type: "agent-platform" } },
    settings: {},
    env: { ANTIGRAVITY_API_KEY: "synthetic-platform-key" },
  }), true);
  assert.equal(hasLocalAntigravityCredentials({
    t3Home: missingHome,
    provider: { ...COLD_START_PROVIDER, auth: { status: "unknown", type: "gemini-api-key" } },
    settings: {},
    env: {},
  }), false);
  assert.equal(hasLocalAntigravityCredentials({
    t3Home: validHome,
    provider: { ...COLD_START_PROVIDER, auth: { status: "unknown", type: "unknown-future-auth" } },
    settings: {},
    env: {},
  }), false);
});

test("cold-start sign_in_unchecked with local credentials warms up, populates models, cleans up thread, and makes doctor ready", async (t) => {
  const { client, calls, options } = createWarmupFixture(t, { pollsUntilTransition: 2 });
  const report = await doctor(client, options);
  const row = antigravityRow(report);

  assert.equal(row.ready, true);
  assert.equal(row.code, null);
  assert.equal(row.signedIn, true);
  assert.equal(row.status, "ready");
  assert.equal(row.defaultModel, "gemini-4-neon");
  assert.deepEqual(row.models, ["gemini-4-neon", "gemini-4-argon"]);

  assert.deepEqual(calls.refresh, ["antigravity"]);
  assert.equal(calls.shell, 1);
  assert.deepEqual(
    calls.dispatches.map((command) => command.type),
    ["thread.create", "thread.turn.start", "thread.session.stop", "thread.delete"],
  );
  const [createCmd, startCmd, stopCmd, deleteCmd] = calls.dispatches;
  assert.equal(createCmd.projectId, "proj-1");
  assert.equal(createCmd.title, ANTIGRAVITY_COLD_START_WARMUP_TITLE);
  assert.deepEqual(createCmd.modelSelection, { instanceId: "antigravity", model: ANTIGRAVITY_COLD_START_WARMUP_MODEL });
  assert.equal(createCmd.runtimeMode, "approval-required");
  assert.equal(startCmd.threadId, createCmd.threadId);
  assert.equal(startCmd.message.role, "user");
  assert.equal(startCmd.message.text, ANTIGRAVITY_COLD_START_WARMUP_PROMPT);
  assert.deepEqual(startCmd.message.attachments, []);
  assert.equal(stopCmd.threadId, createCmd.threadId);
  assert.equal(deleteCmd.threadId, createCmd.threadId);

  // Every dispatched command must pass T3 V2 closed translation cleanly.
  for (const command of calls.dispatches) {
    const steps = await translateCommand(command, { readProjection: async () => ({ runs: [], turnItems: [], subagents: [], providerThreads: [], runtimeRequests: [] }) });
    assert.ok(Array.isArray(steps) && steps.length >= 1, command.type);
  }
});

test("tentacles pair LoopbackRuntimeAdapter benefits from cold-start warmup via doctorStatus", async (t) => {
  const { client, calls, options } = createWarmupFixture(t);
  const adapter = new LoopbackRuntimeAdapter({
    client,
    pairStateFile: options.pairStateFile,
    t3Home: options.t3Home,
    refreshDirectory: options.refreshDirectory,
    doctorImpl: (c, doctorOpts) => doctor(c, {
      ...options,
      ...doctorOpts,
    }),
  });
  const status = await adapter.doctorStatus();
  const row = antigravityRow(status);
  assert.equal(row.ready, true);
  assert.equal(row.defaultModel, "gemini-4-neon");
  assert.deepEqual(calls.dispatches.map((c) => c.type), ["thread.create", "thread.turn.start", "thread.session.stop", "thread.delete"]);
});

test("cold-start sign_in_unchecked without local credentials skips warmup completely and stays sign_in_unchecked", async (t) => {
  const emptyT3Home = createSyntheticT3Home(t, { withToken: false });
  const { client, calls, options } = createWarmupFixture(t, { t3Home: emptyT3Home });
  const report = await doctor(client, options);
  const row = antigravityRow(report);

  assert.equal(row.ready, false);
  assert.equal(row.code, "sign_in_unchecked");
  assert.equal(calls.shell, 0);
  assert.deepEqual(calls.dispatches, []);
});

test("remoteAccess skips local disk credential check unless explicitly injected", async (t) => {
  const { client, calls, options } = createWarmupFixture(t);
  const report = await doctor(client, { ...options, remoteAccess: true });
  const row = antigravityRow(report);

  assert.equal(row.ready, false);
  assert.equal(row.code, "sign_in_unchecked");
  assert.equal(calls.shell, 0);
  assert.deepEqual(calls.dispatches, []);
});

test("already ready antigravity skips warmup completely", async (t) => {
  const { client, calls, options } = createWarmupFixture(t, {
    provider: {
      ...COLD_START_PROVIDER,
      status: "ready",
      auth: { status: "authenticated", type: "oauth-personal" },
      models: MODELS,
    },
  });
  const report = await doctor(client, options);
  const row = antigravityRow(report);

  assert.equal(row.ready, true);
  assert.equal(calls.shell, 0);
  assert.deepEqual(calls.dispatches, []);
});

test("pre-condition guards skip warmup when no project exists, models are cached, T3 is too old, or policy forbids driver", async (t) => {
  // No existing project -> skips cleanly without creating stray projects or burning cooldown.
  const noProjects = createWarmupFixture(t, { projects: [] });
  const noProjReport = await doctor(noProjects.client, noProjects.options);
  assert.equal(antigravityRow(noProjReport).code, "sign_in_unchecked");
  assert.equal(noProjects.calls.shell, 1);
  assert.deepEqual(noProjects.calls.dispatches, []);

  // Cached models non-empty -> not the empty cold-start shape.
  const withModels = createWarmupFixture(t, {
    provider: { ...COLD_START_PROVIDER, models: MODELS },
  });
  await doctor(withModels.client, withModels.options);
  assert.equal(withModels.calls.shell, 0);
  assert.deepEqual(withModels.calls.dispatches, []);

  // T3 older than ANTIGRAVITY_MIN_T3_VERSION (0.0.43).
  assert.equal(needsAntigravityColdStartWarmup({
    environment: { serverVersion: "0.0.42" },
    providers: [COLD_START_PROVIDER],
  }, { settings: { providerInstances: { antigravity: { enabled: true } } } }), false);

  // Managed policy forbidding antigravity driver.
  assert.equal(needsAntigravityColdStartWarmup({
    environment: { serverVersion: "0.1.15" },
    managedPolicy: { organization: "Acme", limits: { providers: { allowedDrivers: ["codex"] } } },
    providers: [COLD_START_PROVIDER],
  }, { settings: { providerInstances: { antigravity: { enabled: true } } } }), false);

  // Client missing shell/dispatch (narrow mock client).
  const narrow = createWarmupFixture(t);
  delete narrow.client.shell;
  delete narrow.client.dispatch;
  const narrowReport = await doctor(narrow.client, narrow.options);
  assert.equal(antigravityRow(narrowReport).code, "sign_in_unchecked");
});

for (const [label, nextProvider, expectedCode] of [
  [
    "unauthenticated",
    { ...COLD_START_PROVIDER, status: "warning", auth: { status: "unauthenticated", type: "oauth-personal" }, models: [] },
    "not_signed_in",
  ],
  [
    "error",
    { ...COLD_START_PROVIDER, status: "error", auth: { status: "unknown", type: "oauth-personal" }, message: "Antigravity failed", models: [] },
    "provider_error",
  ],
]) {
  test(`warmup bails out promptly on ${label} and still deletes disposable thread`, async (t) => {
    const { client, calls, options } = createWarmupFixture(t, {
      pollsUntilTransition: 1,
      transitionTo: nextProvider,
    });
    const startedAt = Date.now();
    const report = await doctor(client, {
      ...options,
      antigravityWarmupTimeoutMs: 5_000,
      antigravityWarmupPollMs: 500,
    });
    const elapsedMs = Date.now() - startedAt;
    const row = antigravityRow(report);

    assert.equal(row.ready, false);
    assert.equal(row.code, expectedCode);
    assert.ok(elapsedMs < 1_500, `expected prompt bailout, took ${elapsedMs}ms`);
    assert.deepEqual(
      calls.dispatches.map((c) => c.type),
      ["thread.create", "thread.turn.start", "thread.session.stop", "thread.delete"],
    );
  });
}

test("cleanup still deletes disposable thread even when thread.session.stop fails or warmup times out", async (t) => {
  const { client, calls, options } = createWarmupFixture(t, {
    transitionTo: null, // Never transitions -> hits warmup timeout
    onDispatch: async (command) => {
      if (command.type === "thread.session.stop") {
        throw new Error("Synthetic stop failure");
      }
    },
  });
  const report = await doctor(client, {
    ...options,
    antigravityWarmupTimeoutMs: 40,
    antigravityWarmupPollMs: 10,
  });
  assert.equal(antigravityRow(report).code, "sign_in_unchecked");
  assert.deepEqual(
    calls.dispatches.map((c) => c.type),
    ["thread.create", "thread.turn.start", "thread.session.stop", "thread.delete"],
  );
});

test("cooldown prevents re-running warmup within 10 minutes and allows retry after cooldown expires", async (t) => {
  let clock = 10_000;
  const { client, calls, options } = createWarmupFixture(t, {
    baseUrl: "http://127.0.0.1:3773",
    transitionTo: null, // Stays sign_in_unchecked so a naive implementation would loop
  });
  const run = (targetClient = client) => doctor(targetClient, {
    ...options,
    now: () => clock,
    antigravityWarmupTimeoutMs: 30,
    antigravityWarmupPollMs: 10,
  });

  await run();
  assert.equal(calls.dispatches.filter((c) => c.type === "thread.create").length, 1);

  // Second call within cooldown window (even via a new client instance on same origin) skips warmup.
  clock += ANTIGRAVITY_WARMUP_COOLDOWN_MS - 1;
  await run({ ...client });
  assert.equal(calls.dispatches.filter((c) => c.type === "thread.create").length, 1);
  assert.equal(calls.shell, 1);

  // Cooldown files in refreshDirectory stay 0-byte sha256 names.
  for (const name of fs.readdirSync(options.refreshDirectory)) {
    assert.match(name, /^[a-f0-9]{64}$/);
    assert.equal(fs.statSync(path.join(options.refreshDirectory, name)).size, 0);
  }

  // After 10 minutes, warmup is permitted once more.
  clock += 1;
  await run({ ...client });
  assert.equal(calls.dispatches.filter((c) => c.type === "thread.create").length, 2);
});

test("in-process single-flight coalesces concurrent doctor calls into one warmup thread", async (t) => {
  const { client, calls, options } = createWarmupFixture(t, {
    pollsUntilTransition: 2,
    onShell: async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { projects: [{ id: "proj-1" }], threads: [] };
    },
  });

  const [first, second] = await Promise.all([
    doctor(client, options),
    doctor(client, options),
  ]);

  assert.equal(antigravityRow(first).ready, true);
  assert.equal(antigravityRow(second).ready, true);
  assert.equal(calls.dispatches.filter((c) => c.type === "thread.create").length, 1);
  assert.equal(calls.dispatches.filter((c) => c.type === "thread.turn.start").length, 1);
  assert.equal(calls.dispatches.filter((c) => c.type === "thread.delete").length, 1);
});

test("standalone warmupAntigravityIfUnchecked enforces built-in cooldown and injectable hasCredentials", async (t) => {
  const { client, calls, options } = createWarmupFixture(t, {
    t3Home: createSyntheticT3Home(t, { withToken: false }),
    transitionTo: null,
  });
  const config = {
    environment: { serverVersion: "0.1.15" },
    providers: [COLD_START_PROVIDER],
  };
  let clock = 5_000;
  // Injectable hasCredentials: false skips completely.
  await warmupAntigravityIfUnchecked(client, {
    config,
    settings: {},
    now: () => clock,
    hasCredentials: () => false,
    timeoutMs: 30,
    pollMs: 10,
  });
  assert.equal(calls.dispatches.length, 0);

  // Injectable hasCredentials: true runs once, then built-in cooldown blocks immediate retry.
  await warmupAntigravityIfUnchecked(client, {
    config,
    settings: {},
    now: () => clock,
    hasCredentials: () => true,
    timeoutMs: 30,
    pollMs: 10,
  });
  assert.equal(calls.dispatches.filter((c) => c.type === "thread.create").length, 1);

  clock += 1_000;
  await warmupAntigravityIfUnchecked(client, {
    config,
    settings: {},
    now: () => clock,
    hasCredentials: () => true,
    timeoutMs: 30,
    pollMs: 10,
  });
  assert.equal(calls.dispatches.filter((c) => c.type === "thread.create").length, 1);
  void options;
});

test("unsafe persisted refreshDirectory refuses warmup without touching directory permissions", async (t) => {
  const { client, calls, options } = createWarmupFixture(t, {
    baseUrl: "http://127.0.0.1:3773",
  });
  fs.mkdirSync(options.refreshDirectory, { mode: 0o755 });
  const report = await doctor(client, options);
  assert.equal(antigravityRow(report).code, "sign_in_unchecked");
  assert.equal(calls.shell, 0);
  assert.deepEqual(calls.dispatches, []);
  assert.equal(fs.statSync(options.refreshDirectory).mode & 0o777, 0o755);
});

test("doctor deadline abort during warmup returns fail-closed promptly and still deletes disposable thread", async (t) => {
  let deleteResolve;
  const deleted = new Promise((resolve) => { deleteResolve = resolve; });
  const { client, calls, options } = createWarmupFixture(t, {
    transitionTo: null,
    onDispatch: async (command) => {
      if (command.type === "thread.delete") deleteResolve(command.threadId);
    },
  });
  const report = await doctor(client, {
    ...options,
    timeoutMs: 60,
    antigravityWarmupTimeoutMs: 5_000,
    antigravityWarmupPollMs: 500,
  });
  assert.equal(antigravityRow(report).code, "sign_in_unchecked");
  const deletedThreadId = await deleted;
  const created = calls.dispatches.find((c) => c.type === "thread.create");
  assert.equal(deletedThreadId, created.threadId);
  assert.deepEqual(
    calls.dispatches.map((c) => c.type),
    ["thread.create", "thread.turn.start", "thread.session.stop", "thread.delete"],
  );
});
