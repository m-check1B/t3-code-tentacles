import assert from "node:assert/strict";
import test from "node:test";
import { doctor } from "../src/bridge.mjs";
import { ANTIGRAVITY_SETUP_URL, t3SupportsAntigravity } from "../src/antigravity.mjs";
import { labName } from "../src/lab-names.mjs";
import { ORIGINATE_LABS, labKind, resolveModelSelection } from "../src/model-selection.mjs";

const fetchImpl = async () => { throw new Error("Synthetic Hermes is absent"); };
const MODELS = [
  { slug: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)", isDefault: true },
  { slug: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
];

function client({ provider, enabled = true, version = "0.0.45" } = {}) {
  return {
    snapshot: async () => ({ projects: [], threads: [] }),
    getSettings: async () => ({ providers: { antigravity: { enabled } } }),
    rpc: async () => ({
      environment: { serverVersion: version },
      providers: provider ? [{ instanceId: "antigravity", driver: "antigravity", models: MODELS, ...provider }] : [],
    }),
  };
}

async function antigravityRow(options) {
  return (await doctor(client(options), { fetchImpl })).labs.find((lab) => lab.instanceId === "antigravity");
}

test("antigravity is an advertised native lab with its public name", () => {
  assert.equal(ORIGINATE_LABS.includes("antigravity"), true);
  assert.equal(labKind("antigravity"), "native");
  assert.equal(labName("antigravity"), "Antigravity (Gemini)");
  // No effort knob is invented: the thinking level is part of the model slug.
  assert.deepEqual(resolveModelSelection({ instanceId: "antigravity", model: "gemini-3.8-flash-high", budget: "high" }),
    { instanceId: "antigravity", model: "gemini-3.8-flash-high" });
});

test("signed-in antigravity is ready with the live default model", async () => {
  const row = await antigravityRow({ provider: { status: "ready", installed: true, auth: { status: "authenticated" } } });
  assert.equal(row.ready, true);
  assert.equal(row.code, null);
  assert.equal(row.signedIn, true);
  assert.equal(row.defaultModel, "gemini-3.8-flash-high");
  // KRA-9785: originate defaults to gemini-4-neon, so a different T3 default carries an action.
  assert.match(row.defaultSource, /^t3-/);
  assert.equal(row.action, `T3 ${row.defaultSource === "t3-marked" ? "marks" : "declares"} gemini-3.8-flash-high as the antigravity default, but originate without --model picks gemini-4-neon; pass --model gemini-3.8-flash-high or make gemini-4-neon the T3 default`);
});

test("installed antigravity with unchecked sign-in stays not ready despite cached models", async () => {
  const row = await antigravityRow({ provider: { status: "warning", installed: true, auth: { status: "unknown" } } });
  assert.equal(row.ready, false);
  assert.equal(row.code, "sign_in_unchecked");
  assert.equal(row.signedIn, null);
  assert.equal(row.status, "installed");
});

test("fresh install with no models yet asks for the Google sign-in", async () => {
  const c = client({ provider: { status: "warning", installed: true, auth: { status: "unknown" } } });
  const base = c.rpc;
  c.rpc = async () => { const config = await base(); config.providers[0].models = []; return config; };
  const row = (await doctor(c, { fetchImpl })).labs.find((lab) => lab.instanceId === "antigravity");
  assert.equal(row.ready, false);
  assert.equal(row.code, "sign_in_unchecked");
  assert.match(row.action, /Sign in with Google in T3 Code, or refresh/);
});

test("signed-out antigravity points to T3's own Google sign-in", async () => {
  const row = await antigravityRow({ provider: { status: "warning", installed: true, auth: { status: "unauthenticated" } } });
  assert.equal(row.ready, false);
  assert.equal(row.code, "not_signed_in");
  assert.equal(row.signedIn, false);
  assert.equal(row.setupUrl, ANTIGRAVITY_SETUP_URL);
  assert.match(row.action, /Sign in with Google in T3 Code/);
});

test("missing agent points to Install Antigravity even when T3 settings list the instance", async () => {
  const row = await antigravityRow({ provider: { status: "warning", installed: false, auth: { status: "unknown" } } });
  assert.equal(row.ready, false);
  assert.equal(row.installed, false);
  assert.equal(row.code, "not_installed");
  assert.match(row.action, /Install Antigravity in T3 Code/);
});

test("disabled antigravity asks to enable it in T3", async () => {
  const row = await antigravityRow({ enabled: false, provider: { status: "disabled", installed: false, auth: { status: "unknown" } } });
  assert.equal(row.code, "disabled");
  assert.match(row.action, /Enable Antigravity in T3 Code/);
});

test("T3 older than 0.0.43 asks for a T3 update instead of an install", async () => {
  const row = await antigravityRow({ version: "0.0.42" });
  assert.equal(row.ready, false);
  assert.equal(row.code, "t3_update_required");
  assert.match(row.action, /Update T3 Code to 0\.0\.43/);
  assert.equal(t3SupportsAntigravity("0.0.46-nightly.20261008.2833"), true);
  assert.equal(t3SupportsAntigravity("garbage"), null);
});

test("an agent error is reported as a provider error, never as ready", async () => {
  const row = await antigravityRow({ provider: { status: "error", installed: true, auth: { status: "authenticated" } } });
  assert.equal(row.ready, false);
  assert.equal(row.code, "provider_error");
});


test("unknown or absent authentication never becomes ready, including upstream ready", async () => {
  for (const auth of [undefined, {}, { status: "unknown" }, { status: "future-auth" }]) {
    const row = await antigravityRow({ provider: { status: "ready", installed: true, auth } });
    assert.equal(row.ready, false);
    assert.equal(row.signedIn, null);
    assert.equal(row.code, "sign_in_unchecked");
  }
});

test("authenticated lab still requires explicit ready, installed and a live model", async () => {
  for (const status of [undefined, "warning", "future-status"]) {
    const row = await antigravityRow({ provider: { status, installed: true, auth: { status: "authenticated" } } });
    assert.equal(row.ready, false);
    assert.equal(row.signedIn, true);
  }
  const row = await antigravityRow({ provider: { status: "ready", installed: "true", auth: { status: "authenticated" } } });
  assert.equal(row.installed, false);
  assert.equal(row.ready, false);
});

test("Antigravity uses built-in default when T3 omits isDefault and fails closed if unadvertised", async () => {
  const advertised = client({ provider: { status: "ready", installed: true, auth: { status: "authenticated" } } });
  const advertisedRpc = advertised.rpc;
  advertised.rpc = async () => {
    const config = await advertisedRpc();
    config.providers[0].models = [
      { slug: "gemini-4-neon", name: "Gemini 4 Neon" },
      { slug: "gemini-helium", name: "Gemini Helium" },
    ];
    return config;
  };
  const readyRow = (await doctor(advertised, { fetchImpl })).labs.find((lab) => lab.instanceId === "antigravity");
  assert.equal(readyRow.defaultModel, "gemini-4-neon");
  assert.equal(readyRow.defaultSource, "built-in");
  assert.equal(readyRow.defaultAvailable, true);
  assert.equal(readyRow.ready, true);
  assert.equal(readyRow.code, null);
  assert.equal(readyRow.status, "ready");

  // Unadvertised default still fails closed (never marks an absent model ready).
  const missing = client({ provider: { status: "ready", installed: true, auth: { status: "authenticated" } } });
  const missingRpc = missing.rpc;
  missing.rpc = async () => {
    const config = await missingRpc();
    config.providers[0].models = MODELS.map(({ isDefault, ...model }) => model);
    return config;
  };
  const unreadyRow = (await doctor(missing, { fetchImpl })).labs.find((lab) => lab.instanceId === "antigravity");
  assert.equal(unreadyRow.defaultModel, "gemini-4-neon");
  assert.equal(unreadyRow.defaultAvailable, false);
  assert.equal(unreadyRow.ready, false);
  assert.equal(unreadyRow.code, "default_model_unavailable");
});

// KRA-10863: T3 0.1.11's two repairable managed-runtime messages get their own code and fix.
const PREDATES = "Antigravity 1.20.3 predates the Antigravity CLI and no longer works with this T3 Code release. Update it in Antigravity setup.";
const CHANGED = "The managed Antigravity runtime changed on disk. Reinstall it in Antigravity setup.";
// B3 P3-2 on #100: a withdrawn managed release, same fix (AntigravityInstallation.ts:659 at v0.1.11).
const WITHDRAWN = "Antigravity 1.5.9 no longer works with this T3 Code release. Update it in Antigravity setup.";
for (const [message, installed, code, fix] of [
  [PREDATES, true, "runtime_update_required", /update it in T3 Code's Antigravity setup/],
  [WITHDRAWN, true, "runtime_update_required", /update it in T3 Code's Antigravity setup/],
  // T3 reports this one as a missing installation; it is still a repair, not an install.
  [CHANGED, false, "runtime_changed", /reinstall it in T3 Code's Antigravity setup/],
]) {
  test(`T3's repairable runtime message becomes ${code} with T3's setup link, never echoed`, async () => {
    for (const auth of ["authenticated", "unauthenticated", "unknown"]) {
      const row = await antigravityRow({ provider: { status: "error", installed, auth: { status: auth }, message: ` ${message} ` } });
      assert.equal(row.ready, false);
      assert.equal(row.code, code);
      assert.match(row.action, fix);
      assert.equal(row.action.endsWith(ANTIGRAVITY_SETUP_URL), true);
      assert.equal(JSON.stringify(row).includes(message), false);
    }
  });
}

test("a near miss of a repairable message stays a plain provider error", async () => {
  for (const message of [`${CHANGED} SECRET-CANARY`, PREDATES.replace("1.20.3", "1.20.3 /tmp/x"), CHANGED.toLowerCase(), WITHDRAWN.replace("1.5.9", "1.5.9 SECRET-CANARY")]) {
    const row = await antigravityRow({ provider: { status: "error", installed: true, auth: { status: "authenticated" }, message } });
    assert.equal(row.code, "provider_error");
    assert.equal(JSON.stringify(row).includes("SECRET-CANARY"), false);
  }
  const missing = await antigravityRow({ provider: { status: "error", installed: false, auth: { status: "unknown" }, message: `${CHANGED}x` } });
  assert.equal(missing.code, "not_installed");
});

test("after the runtime update, a signed-out Antigravity reaches not_signed_in", async () => {
  // T3 0.1.11 after a repair: installed, the Google session gone.
  const row = await antigravityRow({ provider: { status: "warning", installed: true, auth: { status: "unauthenticated" }, message: "Sign in with Google to use Antigravity." } });
  assert.equal(row.code, "not_signed_in");
  assert.equal(row.signedIn, false);
  assert.match(row.action, /^Sign in with Google in T3 Code: /);
});

test("KRA-10869 B3 P2-2 on #114: an old effort id maps only on evidence from T3's live list; never xhigh", async () => {
  const { liveModelSelection } = await import("../src/bridge.mjs");
  const live = (models) => ({ rpc: async (method) => { assert.equal(method, "server.getConfig"); return { providers: [{ instanceId: "antigravity", ...(models === undefined ? {} : { models }) }] }; } });
  const slugs = (...ids) => ids.map((slug) => ({ slug }));
  const old = { instanceId: "antigravity", model: "gemini-4-argon-high" };
  const mapped = { instanceId: "antigravity", model: "gemini-4-argon", options: [{ id: "thought_level", value: "high" }] };
  const level = (...ids) => [{ slug: "gemini-4-argon", capabilities: { optionDescriptors: [{ id: "thought_level", type: "select", label: "Thinking", options: ids.map((id) => ({ id, label: id })) }] } }];
  const all = level("low", "medium", "high");
  assert.deepEqual(await liveModelSelection(live([...all, ...slugs("gemini-4-neon")]), old), mapped);
  // B3 P3-3 on #114: a listed base id with no thought_level descriptor is not enough evidence.
  assert.deepEqual(await liveModelSelection(live(slugs("gemini-4-argon", "gemini-4-neon")), old), old);
  // The target is found by the slug list's own key: `model`, or `id` after an empty `slug`, and trimmed.
  const lowOnly = level("low")[0].capabilities;
  for (const entry of [{ model: "gemini-4-argon", capabilities: lowOnly }, { slug: "", id: "gemini-4-argon", capabilities: lowOnly }, { slug: " gemini-4-argon ", capabilities: lowOnly }]) {
    assert.deepEqual(await liveModelSelection(live([entry]), old), old, JSON.stringify(entry));
  }
  assert.deepEqual(await liveModelSelection(live([{ model: "gemini-4-argon", capabilities: all[0].capabilities }]), old), mapped);
  // No evidence keeps the id: an empty list, no models field, a base id T3 does not list.
  assert.deepEqual(await liveModelSelection(live([]), old), old);
  assert.deepEqual(await liveModelSelection(live(undefined), old), old);
  assert.deepEqual(await liveModelSelection(live(slugs("gemini-4-neon")), old), old);
  // A runtime that still lists the old id keeps it.
  assert.deepEqual(await liveModelSelection(live(slugs("gemini-4-argon-high", "gemini-4-argon")), old), old);
  // T3's thought_level descriptor must offer the level.
  assert.deepEqual(await liveModelSelection(live(level("low", "medium", "high", "xhigh")), old), mapped);
  assert.deepEqual(await liveModelSelection(live(level("low", "medium")), old), old);
  assert.deepEqual(await liveModelSelection(live([{ slug: "gemini-4-argon", capabilities: { optionDescriptors: [] } }]), old), old);
  // xhigh is never produced, and is not an alias source.
  assert.deepEqual(await liveModelSelection(live(level("low", "medium", "high", "xhigh")), { instanceId: "antigravity", model: "gemini-4-argon-xhigh" }), { instanceId: "antigravity", model: "gemini-4-argon-xhigh" });
  await assert.rejects(liveModelSelection(live(all), { ...old, options: [{ id: "thought_level", value: "low" }] }), /conflicts with option thought_level/);
  // B3 P3-2 on #117: the conflict refuses before the evidence gate, mapped or not, with no T3 call.
  const noCall = { rpc: async () => assert.fail("no T3 call") };
  await assert.rejects(liveModelSelection(noCall, { ...old, options: [{ id: "thought_level", value: "low" }] }), /^Error: Antigravity model alias gemini-4-argon-high conflicts with option thought_level$/);
  assert.deepEqual(await liveModelSelection(live(slugs("gemini-4-argon")), { ...old, options: [{ id: "thought_level", value: "high" }] }), { ...old, options: [{ id: "thought_level", value: "high" }] });
  // Other labs and plain ids make no T3 call.
  const none = { rpc: async () => assert.fail("no T3 call") };
  assert.deepEqual(await liveModelSelection(none, { instanceId: "codex", model: "gpt-5-high" }), { instanceId: "codex", model: "gpt-5-high" });
  assert.deepEqual(await liveModelSelection(none, { instanceId: "antigravity", model: "gemini-4-argon" }), { instanceId: "antigravity", model: "gemini-4-argon" });
});

test("KRA-10869 B3 P2-1 on #114: only a strictly parsed reset time reaches the action, rendered from its parts", async () => {
  const { antigravityQuotaAction, antigravityResetTime } = await import("../src/antigravity.mjs");
  const cases = [
    ["Your quota resets at 9 SECRET CANARY sk-ant-api03-ABCDEFGH", null],
    ["resets at 14:05 UTC. Your password is hunter2 ok", "14:05 UTC"],
    ["quota resets in 1 token ghp-AbCdEf0123456789xyz now", null],
    ["Individual quota reached. Your quota resets at 9:05 pm.", "9:05 PM"],
    ["It resets at 2026-11-22T07:00:00Z.", "2026-11-22 07:00:00 Z"],
    ["It resets at 2026-11-22 07:00 +01:00, sorry", "2026-11-22 07:00 +01:00"],
    ["It resets in 3 hours", "in 3 hours"],
    ["It resets after 1 day!", "after 1 day"],
    ["resets in 03 minutes", "in 3 minutes"],
    ["resets at 25:61 UTC", null],
    ["resets at 13:00 PM", null],
    ["resets at 14:05UTCSECRET", null],
    ["resets at 14:05 UTC-SECRET", null], // an unknown capital-letter zone refuses the time
    // B3 P3-4 on #114: offsets in range, real days, counts of at least 1, no dropped zone.
    ["resets at 14:05 +99:99", null],
    ["resets at 14:05 +15:00", null],
    ["resets at 14:05 -14:59", "14:05 -14:59"],
    ["resets at 2026-11-22 07:00 +14:60", null],
    ["resets at 2026-02-31 10:00", null],
    ["resets at 2028-02-29 10:00", "2028-02-29 10:00"],
    ["resets at 2026-02-29 10:00", null],
    ["resets in 0 minutes", null],
    ["resets after 0 days", null],
    ["resets at 14:05 EST", null],
    ["resets at 2026-11-22 07:00 CET", null],
    ["resets at 9:05 PM PST.", null],
    ["resets at 14:05 tomorrow", "14:05"],
    // B3 P3-1 on #117: any other word or a bracket after the time is an unknown zone.
    ["resets at 14:05 est", null],
    ["resets at 14:05 Europe/Prague", null],
    ["resets at 14:05 (PST)", null],
    ["resets at 14:05 Pacific Time", null],
    ["resets at 14:05\u00a0UTC", null],
    ["resets at 14:05 today", "14:05"],
    ["resets at 14:05 and then some", null],
    ["resets at 14:05 on Monday", null],
    ["resets at 14:05 in your region", null],
    ["resets at 2026-11-22 07:00 est", null],
    ["resets at 2026-11-22 07:00 GMT", "2026-11-22 07:00 GMT"],
    // B3 P3-2 on #117 (2nd review): after the time and its zone only the end, punctuation then a space or the end, or today/tomorrow then either.
    ...["[PST]", "{PST}", "<PST>", "\u00abPST\u00bb", '"PST"', "'PST'", "\u00dcnknown", "\u00e9t\u00e9", "UTC PST", "Z", "todayX", "+1:00"].map((after) => [`resets at 14:05 ${after}`, null]),
    ...["-PST", "_PST", "9PST", ".5", ",x"].map((after) => [`resets at 14:05${after}`, null]),
    ["resets at 14:05.", "14:05"],
    ["resets at 14:05, then", "14:05"],
    ["resets at 14:05!", "14:05"],
    ["resets at 14:05", "14:05"],
    ["resets at 14:05 Today.", "14:05"],
    ["resets at 14:05 tomorrow morning", null],
    ["resets at 14:05 UTC tomorrow", "14:05 UTC"],
    ["resets at 14:05 +01:00 and", null],
    ["resets at 14:05 in PST", null],
    ["resets at 2:05 PM in Pacific Time", null],
    ["resets at 14:05 on PST", null],
    ["resets at 14:05 and CET", null],
    ["resets at 14:05 UTC in PST", null],
    ["resets at 14:05 on_", null],
    ["resets at 2026-11-22T07:00 Z", null],
    ["resets at 14:05 today.", "14:05"],
    ["resets at 14:05 Tomorrow", "14:05"],
    ["resets in 2 hours. Try later", "in 2 hours"],
    ["resets in 2 hours-ish", null],
    ["resets at 2026-11-22T07:00Z, sorry", "2026-11-22 07:00 Z"],
    ["resets on Monday", null],
    ["resets at 2026-13-01T00:00Z", null],
    ["no time here", null],
  ];
  for (const [reply, reset] of cases) {
    assert.equal(antigravityResetTime(reply), reset, reply);
    const action = antigravityQuotaAction(reply);
    assert.equal(action, `not responding: quota${reset ? `; resets ${reset}` : ""}; pass --model with another Antigravity model, or wait until its quota resets`, reply);
    assert.doesNotMatch(action, /SECRET|CANARY|sk-ant|hunter2|ghp-|token/, reply);
  }
});

test("KRA-10869 B3 P3-2 on #114: both model-alias conflicts carry a refusal code with a fixed text", async () => {
  const { refusalOf } = await import("../src/refusal-codes.mjs");
  assert.deepEqual(refusalOf(new Error("Antigravity model alias gemini-4-argon-high conflicts with option thought_level")),
    { code: "model.thinking_level_twice", text: "This Antigravity model already sets a thinking level; drop the old -low/-medium/-high from the model or the thinking-level option." });
  assert.throws(() => resolveModelSelection({ instanceId: "cursor", model: "composer-2.5-fast", options: [{ id: "fastMode", value: false }] }), (error) => {
    assert.deepEqual(refusalOf(error), { code: "model.fast_mode_twice", text: "This Cursor model already sets fast mode; use composer-2.5 with the fast-mode option, or composer-2.5-fast without it." });
    return true;
  });
  assert.equal(refusalOf(new Error("Antigravity model alias gemini-4-argon-high conflicts with option thought_level SECRET")).code, "unknown");
});

// KRA-11829 Slice 1: deterministic sign-in recovery with T3's own refreshModels start.
const { recoverAntigravitySignIn, readConsoleLockState, needsAntigravityColdStartWarmup } = await import("../src/antigravity.mjs");
const { T3Client } = await import("../src/t3-client.mjs");
const { LoopbackRuntimeAdapter, OutboundPairer } = await import("../src/outbound-pairer.mjs");

const STUCK = { instanceId: "antigravity", driver: "antigravity", enabled: true, installed: true, status: "warning", auth: { status: "unauthenticated" }, models: [] };
const HEALED = { ...STUCK, status: "ready", auth: { status: "authenticated" }, models: MODELS };
const stuckConfig = (provider = {}) => ({ environment: { serverVersion: "0.0.45" }, providers: [{ ...STUCK, ...provider }] });

function healClient({ refresh = async ({ set }) => set(stuckConfig(HEALED)) } = {}) {
  let current = stuckConfig();
  const set = (next) => { current = next; };
  const calls = { refresh: [], dispatch: [] };
  const client = {
    snapshot: async () => ({ projects: [{ id: "p1" }], threads: [] }),
    shell: async () => ({ projects: [{ id: "p1" }], threads: [] }),
    getSettings: async () => ({ providers: { antigravity: { enabled: true } } }),
    rpc: async (tag) => { assert.equal(tag, "server.getConfig"); return current; },
    refreshProvider: async (id, options) => {
      calls.refresh.push({ id, ...options });
      if (options?.refreshModels) await refresh({ set });
    },
    dispatch: async (command) => { calls.dispatch.push(command); },
  };
  return { client, calls, set };
}

function memoryClaim(clock) {
  const claims = new Map();
  return (key, intervalMs) => {
    if (claims.has(key) && clock.now - claims.get(key) < intervalMs) return false;
    claims.set(key, clock.now);
    return true;
  };
}

const recover = (client, options = {}) => recoverAntigravitySignIn(client, {
  config: stuckConfig(),
  settings: { providers: { antigravity: { enabled: true } } },
  claim: memoryClaim({ now: 0 }),
  lockState: async () => "unlocked",
  ...options,
});

test("KRA-11829: recovery heals the sticky sign-in with refreshModels, re-reads config and sends no turn", async () => {
  const { client, calls } = healClient();
  const result = await recover(client);
  assert.equal(result.outcome, "healed");
  assert.equal(result.config.providers[0].status, "ready");
  assert.deepEqual(calls.refresh, [{ id: "antigravity", refreshModels: true, timeoutMs: 95_000 }]); // no abort signal passed
  assert.deepEqual(calls.dispatch, []);
});

test("KRA-11829: recovery stays fail-closed: rejected refresh, still signed out, or ready without models", async () => {
  const cases = [
    [async () => { throw new Error("SYNTHETIC No browser is available here"); }, "failed"],
    [async () => {}, "sign_in_required"],
    [async ({ set }) => set(stuckConfig({ ...HEALED, models: [] })), "failed"],
    [async ({ set }) => set(stuckConfig({ ...HEALED, auth: { status: "unknown" } })), "failed"],
  ];
  for (const [refresh, outcome] of cases) {
    const { client } = healClient({ refresh });
    const config = stuckConfig();
    const result = await recover(client, { config });
    assert.equal(result.outcome, outcome);
    assert.equal(result.config, config); // the old not_signed_in snapshot is kept
  }
});

test("KRA-11829: recovery runs only for the exact sticky state", async () => {
  const skips = [
    [{ config: stuckConfig({ auth: { status: "unknown" } }) }],
    [{ config: stuckConfig({ models: MODELS }) }],
    [{ config: stuckConfig({ status: "ready" }) }],
    [{ config: stuckConfig({ status: "error", message: "boom" }) }],
    [{ config: stuckConfig({ installed: false }) }],
    [{ config: stuckConfig({ enabled: false }), settings: { providers: { antigravity: { enabled: false } } } }],
    [{ config: { environment: { serverVersion: "0.0.45" }, providers: [STUCK, STUCK] } }],
    [{ config: { environment: { serverVersion: "0.0.42" }, providers: [STUCK] } }],
    [{ config: { ...stuckConfig(), managedPolicy: { organization: "Acme", limits: { providers: { allowedDrivers: ["codex"] } } } } }],
    [{ remoteAccess: true }],
    [{ claim: undefined }],
  ];
  for (const [options] of skips) {
    const { client, calls } = healClient();
    assert.equal((await recover(client, options)).outcome, "skipped", JSON.stringify(options));
    assert.deepEqual(calls.refresh, []);
  }
  // The cold-start warmup gate is unchanged and does not take the signed-out state.
  assert.equal(needsAntigravityColdStartWarmup(stuckConfig({ auth: { status: "unknown" } }), { settings: { providers: { antigravity: { enabled: true } } } }), true);
  assert.equal(needsAntigravityColdStartWarmup(stuckConfig(), { settings: { providers: { antigravity: { enabled: true } } } }), false);
});

test("KRA-11829: concurrent recoveries share one T3 call", async () => {
  let release;
  const { client, calls } = healClient({ refresh: ({ set }) => new Promise((resolve) => { release = () => { set(stuckConfig(HEALED)); resolve(); }; }) });
  const claim = memoryClaim({ now: 0 });
  const both = Promise.all([recover(client, { claim }), recover(client, { claim })]);
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const results = await both;
  assert.deepEqual(results.map((result) => result.outcome), ["healed", "healed"]);
  assert.equal(calls.refresh.length, 1);
});

test("KRA-11829: at most 3 attempts per 30 minutes, 1 minute apart, per lock-state bucket", async () => {
  const clock = { now: 0 };
  const claim = memoryClaim(clock);
  const { client, calls } = healClient({ refresh: async () => {} });
  const attempt = (lockState = "locked") => recover(client, { claim, lockState: async () => lockState });
  assert.equal((await attempt()).outcome, "sign_in_required");
  clock.now = 10_000;
  assert.equal((await attempt()).outcome, "cooldown"); // spacing
  for (const at of [60_000, 120_000]) {
    clock.now = at;
    assert.equal((await attempt()).outcome, "sign_in_required");
  }
  clock.now = 180_000;
  assert.equal((await attempt()).outcome, "cooldown"); // 3 used
  assert.equal(calls.refresh.length, 3);
  // Attempts burned on a locked Mac do not use up the ones after unlock.
  assert.equal((await attempt("unlocked")).outcome, "sign_in_required");
  assert.equal(calls.refresh.length, 4);
  // A full window later the locked bucket refills.
  clock.now = 30 * 60_000 + 1;
  assert.equal((await attempt()).outcome, "sign_in_required");
  // An unexpected lock reading falls into the unknown bucket, never a new key.
  assert.equal((await attempt("evil/../key")).outcome, "sign_in_required");
});

test("KRA-11829: recovery returns pending after the wait budget and lets the call finish in the background", async () => {
  let finish;
  const { client, calls } = healClient({ refresh: () => new Promise((_, reject) => { finish = () => reject(new Error("late failure")); }) });
  const config = stuckConfig();
  const started = Date.now();
  const result = await recover(client, { config, waitBudgetMs: 30 });
  assert.equal(result.outcome, "pending");
  assert.equal(result.config, config);
  assert.ok(Date.now() - started < 1_000);
  // A joiner while it runs does not start a second call.
  assert.equal((await recover(client, { config, waitBudgetMs: 10 })).outcome, "pending");
  assert.equal(calls.refresh.length, 1);
  finish(); // a late rejection is handled and never crashes the pairer
  await new Promise((resolve) => setTimeout(resolve, 10));
  // The finished run is cleared, so a later read may claim a fresh attempt.
  assert.equal((await recover(client, { config, claim: memoryClaim({ now: 0 }), waitBudgetMs: 10 })).outcome, "pending");
  assert.equal(calls.refresh.length, 2);
  finish();
});

test("KRA-11829: the default wait budget is 3 s", async (t) => {
  const { client } = healClient({ refresh: () => new Promise(() => {}) });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let outcome = null;
  const settled = recoverAntigravitySignIn(client, {
    config: stuckConfig(), settings: { providers: { antigravity: { enabled: true } } }, claim: memoryClaim({ now: 0 }), lockState: async () => "unlocked",
  }).then((result) => { outcome = result.outcome; });
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(2_999);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(outcome, null);
  t.mock.timers.tick(1);
  await settled;
  assert.equal(outcome, "pending");
});

test("KRA-11829: console lock state reads IOConsoleLocked and is unknown on any error or another OS", async () => {
  const plist = (value) => `<?xml version="1.0"?><plist><dict>\n\t<key>IOConsoleLocked</key>\n\t<${value}/>\n</dict></plist>`;
  const seen = [];
  const execFileImpl = (stdout, error = null) => (file, args, options, callback) => { seen.push({ file, args, timeout: options.timeout }); callback(error, stdout); };
  assert.equal(await readConsoleLockState({ platform: "darwin", execFileImpl: execFileImpl(plist("true")) }), "locked");
  assert.equal(await readConsoleLockState({ platform: "darwin", execFileImpl: execFileImpl(plist("false")) }), "unlocked");
  assert.equal(await readConsoleLockState({ platform: "darwin", execFileImpl: execFileImpl("", new Error("ETIMEDOUT")) }), "unknown");
  assert.equal(await readConsoleLockState({ platform: "darwin", execFileImpl: execFileImpl("<dict></dict>") }), "unknown");
  assert.equal(await readConsoleLockState({ platform: "darwin", execFileImpl: () => { throw new Error("spawn"); } }), "unknown");
  assert.equal(await readConsoleLockState({ platform: "linux", execFileImpl: () => assert.fail("no ioreg off macOS") }), "unknown");
  assert.deepEqual(seen[0], { file: "/usr/sbin/ioreg", args: ["-n", "Root", "-d1", "-a"], timeout: 1_000 });
});

test("KRA-11829: refreshProvider sends refreshModels only when asked", async () => {
  const sent = [];
  const fake = { rpc: async (tag, payload, options) => { sent.push({ tag, payload, options }); } };
  await T3Client.prototype.refreshProvider.call(fake, "antigravity");
  await T3Client.prototype.refreshProvider.call(fake, "antigravity", { refreshModels: true, timeoutMs: 95_000 });
  assert.deepEqual(sent, [
    { tag: "server.refreshProviders", payload: { instanceId: "antigravity" }, options: { timeoutMs: 30_000, signal: undefined } },
    { tag: "server.refreshProviders", payload: { instanceId: "antigravity", refreshModels: true }, options: { timeoutMs: 95_000, signal: undefined } },
  ]);
});

test("KRA-11829: doctor heals the row, reports the outcome once and skips the cold-start warmup", async () => {
  const { client, calls } = healClient();
  const heals = [];
  const report = await doctor(client, { fetchImpl, antigravityLockState: async () => "unlocked", onLabHeal: (heal) => heals.push(heal) });
  const row = report.labs.find((lab) => lab.instanceId === "antigravity");
  assert.equal(row.ready, true);
  assert.deepEqual(heals, [{ lab: "antigravity", outcome: "healed" }]);
  assert.deepEqual(calls.dispatch, []);
  assert.doesNotMatch(JSON.stringify(report), /lab\.heal|"outcome"/);
});

test("KRA-11829: doctor keeps not_signed_in while recovery is pending, and a ready lab reports nothing", async () => {
  const { client } = healClient({ refresh: () => new Promise(() => {}) });
  const heals = [];
  const report = await doctor(client, { fetchImpl, antigravityLockState: async () => "unlocked", antigravityRecoveryWaitMs: 20, onLabHeal: (heal) => heals.push(heal) });
  const row = report.labs.find((lab) => lab.instanceId === "antigravity");
  assert.equal(row.ready, false);
  assert.equal(row.code, "not_signed_in");
  assert.deepEqual(heals, [{ lab: "antigravity", outcome: "pending" }]);
  const ready = healClient();
  ready.set(stuckConfig(HEALED));
  const none = [];
  await doctor(ready.client, { fetchImpl, onLabHeal: (heal) => none.push(heal) });
  assert.deepEqual(none, []);
});

test("KRA-11829: the pairer emits one closed lab.heal line, never error text", async () => {
  const events = [];
  const runtime = new LoopbackRuntimeAdapter({ client: {}, doctorImpl: async (_client, options) => {
    options.onLabHeal({ lab: "antigravity", outcome: "failed" });
    options.onLabHeal({ lab: "antigravity", outcome: "SYNTHETIC secret text" });
    options.onLabHeal({ lab: "codex", outcome: "healed" });
    return { labs: [] };
  } });
  new OutboundPairer({ runtime, WebSocketImpl: function () {}, onEvent: (event) => events.push(event) });
  await runtime.refreshModels();
  assert.deepEqual(events, [{ event: "lab.heal", lab: "antigravity", outcome: "failed" }]);
});
