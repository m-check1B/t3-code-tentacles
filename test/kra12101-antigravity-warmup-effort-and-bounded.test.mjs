import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ANTIGRAVITY_WARMUP_PROMPT, antigravityRealTurnIds, antigravityWarmupKey } from "../src/antigravity.mjs";
import { createAntigravityMcpProxy } from "../src/antigravity-mcp-proxy.mjs";
import { continueThread, originate } from "../src/bridge.mjs";
import { ensureLocalTalkWorkspace } from "../src/local-talk-workspace.mjs";
import { antigravityWarmupSelection, resolveModelSelection } from "../src/model-selection.mjs";
import { LoopbackRuntimeAdapter } from "../src/outbound-pairer.mjs";
import { T3Client } from "../src/t3-client.mjs";

const THREAD_ID = "12101000-1111-4111-8111-111111111111";
const PROJECT_ID = "proj-kra12101";
const ORIGIN = "https://jack.example.test";
const SCOPE = Object.freeze({
  businessId: "11111111-1111-4111-8111-111111111111",
  seatId: "22222222-2222-4222-8222-222222222222",
  agentId: "33333333-3333-4333-8333-333333333333",
});
const MODEL = "gemini-4-neon";
const LEGACY_ALIAS = "gemini-4-argon-high";
const ALIAS_BASE = "gemini-4-argon";
const baseModel = (...levels) => ({
  slug: ALIAS_BASE,
  capabilities: { optionDescriptors: [{ id: "thought_level", options: levels.map((id) => ({ id })) }] },
});
const DISCOVERY_REFUSAL = "Antigravity Jack tools were not discovered during warm-up; try again";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const json = (body, headers = {}) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...headers } });
const html = () => new Response("<!doctype html><html></html>", { status: 200, headers: { "content-type": "text/html" } });
const optionValue = (selection, id) => selection?.options?.find((entry) => entry.id === id)?.value;
const selectionFields = (params) => Object.fromEntries(
  ["model", "options", "budget"].filter((key) => Object.hasOwn(params, key)).map((key) => [key, params[key]]),
);

/**
 * A real T3Client, bridge originate/continueThread and MCP proxy over a synthetic native-V2 T3
 * that, like the real one, keeps the selection of every dispatched message on the thread.
 * `state.thread` is the one live thread: an existing Bot Talk, or whatever originate creates.
 * `onWarmup({ index, complete, listTools })` scripts each READY turn: when its run
 * completes and when the lab finishes remote tools/list.
 */
async function makeRig(t, {
  onWarmup = ({ complete, listTools }) => { complete(); void listTools(); },
  boundedClient = true,
  shellFails = () => false,
  models = [{ slug: MODEL }, { slug: LEGACY_ALIAS }],
  newWorkspace = false,
  ...adapterOptions
} = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kra12101-")));
  fs.chmodSync(home, 0o700);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // The proxy's discovery timer is unref'd; the real pairer's socket keeps the process alive.
  const keepAlive = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(keepAlive));
  const seatDigest = createHash("sha256").update(`${SCOPE.businessId}:${SCOPE.seatId}`).digest("hex");
  const workspace = path.join(home, ".jack-local-scratch", "seats", seatDigest, "agents", SCOPE.agentId);
  ensureLocalTalkWorkspace(workspace, { home });

  const reads = { full: 0, bounded: [] };
  const dispatches = [];
  const params = [];
  const pending = [];
  const highSelection = { instanceId: "antigravity", model: MODEL, options: [{ id: "thought_level", value: "high" }] };
  const state = {
    providerStatus: "closed", warmups: 0, configFails: false, rejectRpc: () => null,
    project: newWorkspace ? null : { id: PROJECT_ID, workspaceRoot: workspace },
    thread: newWorkspace ? null : { id: THREAD_ID, projectId: PROJECT_ID, modelSelection: highSelection },
  };
  const runs = [{ id: "run-prev", ordinal: 1, status: "completed", providerInstanceId: "antigravity", userMessageId: "m-prev-user" }];
  const messages = [
    { id: "m-prev-user", role: "user", runId: "run-prev", text: "Earlier question" },
    { id: "m-prev-asst", role: "assistant", runId: "run-prev", text: "Earlier answer", streaming: false },
  ];
  if (newWorkspace) { runs.length = 0; messages.length = 0; }
  const activeRun = () => runs.find((run) => run.status === "running") ?? null;
  const thread = () => ({
    title: "Bot Talk", worktreePath: workspace, runtimeMode: "full-access", interactionMode: "default", ...state.thread,
  });
  const detail = () => json({
    snapshotSequence: 100,
    projection: {
      thread: thread(), runs, messages, turnItems: [], runtimeRequests: [],
      providerThreads: [{ id: "pt-1", providerInstanceId: "antigravity", providerSessionId: "ps-1", status: "idle", pendingBackgroundTasks: [] }],
      providerSessions: [{ id: "ps-1", providerInstanceId: "antigravity", status: state.providerStatus }],
    },
  });

  const client = new T3Client({
    orchestrationProtocol: 2,
    token: "synthetic",
    fetchImpl: async (url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === "/api/orchestration/turn-result") return html();
      if (pathname === "/api/orchestration/shell") {
        if (shellFails(state)) return new Response("", { status: 503 });
        return json({
          schemaVersion: 2,
          snapshotSequence: 1,
          projects: state.project ? [state.project] : [],
          threads: !state.thread ? [] : [{
            ...thread(), providerInstanceId: "antigravity",
            status: activeRun() ? "running" : "completed", activeRunId: activeRun()?.id ?? null,
            updatedAt: "2026-12-24T08:00:00.000Z",
          }],
        });
      }
      const fullPath = `/api/orchestration/threads/${state.thread?.id}`;
      if (pathname === `${fullPath}/bounded`) {
        reads.bounded.push(Number(searchParams.get("maxUserTurns")));
        return detail();
      }
      if (pathname === fullPath) {
        reads.full += 1;
        return detail();
      }
      return new Response("", { status: 404 });
    },
  });
  if (!boundedClient) client.threadDetailBounded = undefined;

  const proxy = createAntigravityMcpProxy({
    fetchImpl: async (_url, init) => {
      const message = JSON.parse(init.body);
      if (message.method === "notifications/initialized") return new Response(null, { status: 204, headers: { "Mcp-Session-Id": "up-1" } });
      return json({
        jsonrpc: "2.0", id: message.id,
        result: message.method === "tools/list" ? { tools: [{ name: "talk_post" }] } : { protocolVersion: "2025-03-26" },
      }, { "Mcp-Session-Id": "up-1" });
    },
  });
  await proxy.ensureStarted();
  // The lab's own MCP client: initialize -> notifications/initialized -> (optionally) tools/list.
  const mcp = async ({ list = true } = {}) => {
    const entry = proxy.entryFor(workspace, "jack");
    if (!entry) return;
    const post = (body, sid) => fetch(entry.serverUrl, {
      method: "POST",
      headers: { Authorization: entry.headers.Authorization, "Content-Type": "application/json", ...(sid ? { "Mcp-Session-Id": sid } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    });
    const init = await post({ id: 1, method: "initialize", params: {} });
    const sid = init.headers.get("mcp-session-id");
    await post({ method: "notifications/initialized" }, sid);
    if (list) await post({ id: 2, method: "tools/list", params: {} }, sid);
  };
  const later = (ms, fn) => pending.push(sleep(ms).then(fn));

  client.rpc = async (method, payload, { beforeSend } = {}) => {
    if (beforeSend) await beforeSend();
    if (method === "server.getConfig") {
      if (state.configFails) throw new Error("synthetic getConfig failure");
      return {
        environment: { orchestrationProtocolVersion: 2, capabilities: { freshContext: true } },
        providers: [{ instanceId: "antigravity", enabled: true, installed: true, models }],
      };
    }
    dispatches.push({ ...payload, toolsListed: proxy.hasObservedToolsList(workspace, { serverName: "jack", minGeneration: proxy.generationFor(workspace) }) });
    const rejection = state.rejectRpc(payload);
    if (rejection) return rejection;
    if (payload.type === "project.create") state.project = { id: payload.projectId, workspaceRoot: payload.workspaceRoot };
    if (payload.type === "thread.create") {
      state.thread = { id: payload.threadId, projectId: payload.projectId, modelSelection: payload.modelSelection };
      runs.length = 0;
      messages.length = 0;
    }
    if (payload.type === "thread.model-selection.set") state.thread.modelSelection = payload.modelSelection;
    if (payload.type === "thread.stop") state.providerStatus = "closed";
    if (payload.type === "message.dispatch") {
      state.providerStatus = "ready";
      if (payload.modelSelection) state.thread.modelSelection = payload.modelSelection;
      const run = {
        id: `run-${runs.length + 1}`, ordinal: runs.length + 1, userMessageId: payload.messageId,
        status: "running", providerInstanceId: "antigravity", modelSelection: state.thread.modelSelection,
        ...(payload.freshContext === true ? { freshContext: true } : {}),
      };
      runs.push(run);
      messages.push({ id: payload.messageId, role: "user", runId: run.id, text: payload.text });
      const complete = () => {
        run.status = "completed";
        messages.push({ id: `asst-${run.id}`, role: "assistant", runId: run.id, text: "READY", streaming: false });
      };
      if (payload.text === ANTIGRAVITY_WARMUP_PROMPT) {
        onWarmup({ index: state.warmups++, complete, listTools: mcp, later });
      } else complete();
    }
    return { sequence: dispatches.length };
  };

  const capture = (op, impl) => async (c, input, options) => {
    params.push({ op, ...input });
    return impl(c, input, options);
  };
  const stateFile = path.join(home, "bridge-state.json");
  const adapter = new LoopbackRuntimeAdapter({
    client,
    workspaceHome: home,
    antigravityProxy: proxy,
    antigravityWarmupTimeoutMs: 2_000,
    antigravityWarmupPollMs: 5,
    antigravityDiscoveryWaitMs: 1_000,
    antigravityToolsSettleMs: 0,
    prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
    continueImpl: capture("continue", continueThread),
    originateImpl: capture("originate", (c, input, options) => originate(c, { ...input, stateFile }, options)),
    ...adapterOptions,
  });
  adapter.jackOrigin = ORIGIN;
  t.after(async () => { await Promise.allSettled(pending); await adapter.close(); });

  const connectors = () => ({
    mcpServers: [{ name: "jack", type: "http", url: `${ORIGIN}/mcp`, headers: [{ name: "Authorization", value: "Bearer synthetic-turn-token" }] }],
    mcpScope: SCOPE,
    mcpExpiresAt: Date.now() + 60_000,
  });
  const turn = (extra) => ({
    threadId: THREAD_ID, message: "Real question", messageId: "m-real", turnCommandId: "c-real",
    runtimeMode: "full-access", ...connectors(), ...extra,
  });
  const originateInput = (extra) => ({
    workspace, title: "Bot Talk", message: "Real question", instanceId: "antigravity",
    runtimeMode: "full-access", ...connectors(), ...extra,
  });
  const starts = () => dispatches.filter((entry) => entry.type === "message.dispatch");
  return { adapter, client, proxy, workspace, home, reads, dispatches, params, runs, messages, state, starts, turn, originateInput, stateFile, mcp };
}

const CALLER = Object.freeze({
  model: MODEL,
  budget: "high",
  options: [{ id: "thought_level", value: "high" }, { id: "mode", value: "agent" }],
});
// Attempt 0 answers READY but never lists tools, so the one bounded recovery warm-up runs.
const recoverOnSecond = ({ index, complete, listTools }) => { complete(); if (index > 0) void listTools(); };

function assertEffort(rig, { warmups }) {
  const starts = rig.starts();
  assert.deepEqual(starts.map((entry) => entry.text), [...Array(warmups).fill(ANTIGRAVITY_WARMUP_PROMPT), "Real question"]);
  for (const warmup of starts.slice(0, -1)) {
    assert.equal(warmup.modelSelection.model, MODEL);
    assert.equal(optionValue(warmup.modelSelection, "thought_level"), "low", "warm-up must run at low effort");
    assert.equal(optionValue(warmup.modelSelection, "mode"), "agent", "warm-up must keep unrelated options");
  }
  assert.equal(rig.dispatches.some((entry) => entry.type === "thread.model-selection.set"), false, "the real turn itself replaces the warm-up's selection");
  const real = starts.at(-1);
  assert.equal(optionValue(real.modelSelection, "thought_level"), "high", "real turn must restore the caller's effort");
  assert.equal(optionValue(real.modelSelection, "mode"), "agent");
  assert.equal(real.toolsListed, true, "real turn must follow tools/list");
  assert.deepEqual(selectionFields(rig.params.findLast((entry) => entry.message === "Real question")), CALLER);
}

test("KRA-12101: antigravityWarmupSelection pins low, keeps other options, and returns null when no override is safe", () => {
  const options = [{ id: "thought_level", value: "high" }, { id: "mode", value: "agent" }];
  const pick = (extra) => antigravityWarmupSelection({ instanceId: "antigravity", model: MODEL, ...extra });
  assert.deepEqual(pick({}), { budget: "low" });
  assert.deepEqual(pick({ budget: "high" }), { budget: "low" });
  assert.deepEqual(pick({ options: [options[0]] }), { budget: "low" });
  assert.deepEqual(pick({ options, budget: "medium" }), { options: [options[1]], budget: "low" });
  assert.deepEqual(pick({ options: [{ id: " thought_level ", value: "high" }] }), { budget: "low" });
  assert.equal(options.length, 2, "caller options must not be mutated");
  assert.deepEqual(resolveModelSelection({ instanceId: "antigravity", model: MODEL, ...pick({ options }) }).options,
    [{ id: "mode", value: "agent" }, { id: "thought_level", value: "low" }]);

  for (const model of [undefined, null, "", "  ", 7]) assert.equal(pick({ model, budget: "high" }), null);
  for (const model of [LEGACY_ALIAS, ` ${LEGACY_ALIAS} `]) assert.equal(pick({ model, budget: "high" }), null);
  for (const instanceId of ["codex", "claudeAgent", "cursor"]) {
    assert.equal(antigravityWarmupSelection({ instanceId, model: "some-model", budget: "high" }), null);
  }
  // Stripping the caller's level must not hide one the effort policy refuses.
  assert.throws(() => pick({ options: [{ id: "thought_level", value: "xhigh" }] }), /above high is Founder-manual only/);
  assert.throws(() => pick({ budget: "xhigh" }), /budget must be one of/);
});

test("KRA-12101: continue() primary warm-up runs at low effort, real turn at the caller's, with zero unbounded thread reads", async (t) => {
  const rig = await makeRig(t);
  assert.equal(new LoopbackRuntimeAdapter({ client: rig.client, workspaceHome: rig.home, antigravityProxy: rig.proxy }).antigravityWarmupTimeoutMs, 24_000);
  await rig.adapter.continue(rig.turn({ instanceId: "antigravity", ...CALLER }));
  assertEffort(rig, { warmups: 1 });
  assert.equal(rig.reads.full, 0, "no unbounded GET /threads/:id on the cold check, warm-up poll or dispatch");
  assert.ok(rig.reads.bounded.filter((turns) => turns === 4).length >= 2, `cold check + warm-up result use maxUserTurns=4: ${rig.reads.bounded}`);
  assert.ok(rig.reads.bounded.every((turns) => turns >= 1 && turns <= 10));
});

test("KRA-12101: continue() recovery warm-up also runs at low effort", async (t) => {
  const rig = await makeRig(t, { onWarmup: recoverOnSecond, antigravityDiscoveryWaitMs: 250 });
  await rig.adapter.continue(rig.turn({ instanceId: "antigravity", ...CALLER }));
  assertEffort(rig, { warmups: 2 });
});

test("KRA-12101: originate primary and recovery warm-ups run at low effort, real turn at the caller's", async (t) => {
  for (const [warmups, onWarmup] of [[1, undefined], [2, recoverOnSecond]]) {
    const rig = await makeRig(t, { ...(onWarmup ? { onWarmup } : {}), antigravityDiscoveryWaitMs: 250 });
    await rig.adapter.originate(rig.originateInput(CALLER));
    assertEffort(rig, { warmups });
    assert.equal(rig.params[0].op, "originate");
    assert.deepEqual(selectionFields(rig.params[0]), CALLER, "originate params keep the caller's selection");
  }
});

test("KRA-12101: originate refuses an effort above high before the low-effort warm-up reaches T3", async (t) => {
  const rig = await makeRig(t);
  await assert.rejects(
    rig.adapter.originate(rig.originateInput({ model: MODEL, options: [{ id: "thought_level", value: "xhigh" }] })),
    /above high is Founder-manual only/,
  );
  assert.deepEqual(rig.dispatches, []);
});

const ALIAS_CALLER = Object.freeze({ model: LEGACY_ALIAS, budget: "high", options: [{ id: "mode", value: "agent" }] });
async function runAlias(t, op, models) {
  const rig = await makeRig(t, { models, onWarmup: recoverOnSecond, antigravityDiscoveryWaitMs: 250 });
  await (op === "continue"
    ? rig.adapter.continue(rig.turn({ instanceId: "antigravity", ...ALIAS_CALLER }))
    : rig.adapter.originate(rig.originateInput(ALIAS_CALLER)));
  assert.deepEqual(rig.starts().map((entry) => entry.text), [ANTIGRAVITY_WARMUP_PROMPT, ANTIGRAVITY_WARMUP_PROMPT, "Real question"], `${op}: primary, recovery, real`);
  assert.deepEqual(selectionFields(rig.params.findLast((entry) => entry.message === "Real question")), ALIAS_CALLER, `${op}: real turn untouched`);
  return rig;
}

test("KRA-12101: a legacy alias T3 still lists keeps the caller's selection on every warm-up, without a level conflict", async (t) => {
  // T3 lists only the alias, or both ids.
  for (const models of [[{ slug: LEGACY_ALIAS }], [{ slug: LEGACY_ALIAS }, baseModel("low", "medium", "high")]]) {
    for (const op of ["continue", "originate"]) {
      const rig = await runAlias(t, op, models);
      assert.deepEqual(rig.params.filter((entry) => entry.message === ANTIGRAVITY_WARMUP_PROMPT).map(selectionFields), [ALIAS_CALLER, ALIAS_CALLER], op);
      for (const start of rig.starts()) {
        assert.equal(start.modelSelection.model, LEGACY_ALIAS);
        assert.equal(optionValue(start.modelSelection, "thought_level"), undefined, op);
      }
    }
  }
});

test("KRA-12101: a legacy alias T3 lists only as its base id warms up on the base id at low, real turn on it at the alias level", async (t) => {
  for (const op of ["continue", "originate"]) {
    const rig = await runAlias(t, op, [baseModel("low", "medium", "high")]);
    assert.deepEqual(rig.starts().map((entry) => entry.modelSelection.model), [ALIAS_BASE, ALIAS_BASE, ALIAS_BASE], op);
    assert.deepEqual(rig.starts().map((entry) => optionValue(entry.modelSelection, "thought_level")), ["low", "low", "high"], op);
    assert.deepEqual(rig.starts().map((entry) => optionValue(entry.modelSelection, "mode")), ["agent", "agent", "agent"], op);
  }
  // A base model that does not offer low gets no level T3 would refuse.
  const noLow = await runAlias(t, "continue", [baseModel("medium", "high")]);
  assert.deepEqual(noLow.starts().map((entry) => optionValue(entry.modelSelection, "thought_level")), ["high", "high", "high"]);
});

test("KRA-12101: a legacy alias that conflicts with an explicit level is refused before the warm-up reaches T3", async (t) => {
  const rig = await makeRig(t, { models: [baseModel("low", "medium", "high")] });
  await assert.rejects(
    rig.adapter.originate(rig.originateInput({ model: LEGACY_ALIAS, options: [{ id: "thought_level", value: "low" }] })),
    /conflicts with option thought_level/,
  );
  assert.deepEqual(rig.dispatches, []);
});

test("KRA-12101: an omitted-selection continue leaves T3's retained selection alone", async (t) => {
  const rig = await makeRig(t);
  const plain = Object.fromEntries(Object.entries(rig.turn({})).filter(([key]) => !key.startsWith("mcp")));
  await rig.adapter.continue(plain);
  assert.deepEqual(rig.starts().map((entry) => entry.text), ["Real question"], "no Jack tools, so no warm-up");
  assert.equal(Object.hasOwn(rig.starts()[0], "modelSelection"), false);
  // With Jack tools both an omitted and a partial selection are refused before T3, so no
  // warm-up can run whose effort the real turn would not restore.
  for (const partial of [{}, { instanceId: "antigravity" }]) {
    assert.throws(() => rig.adapter.continue(rig.turn(partial)));
  }
  assert.equal(rig.starts().length, 1);
});

test("KRA-12101: cross-restart busy replay check and queued-run check use bounded reads", async (t) => {
  const rig = await makeRig(t);
  rig.runs.push({ id: "run-live", ordinal: 2, status: "running", providerInstanceId: "antigravity", userMessageId: "m-real" });
  rig.runs.push({ id: "run-queued", ordinal: 3, status: "queued", providerInstanceId: "antigravity", userMessageId: "m-queued" });
  rig.messages.push({ id: "m-real", role: "user", runId: "run-live", text: "Real question" });
  const fresh = { instanceId: "antigravity", model: MODEL, budget: "high", freshProviderContext: true };

  const replay = await rig.adapter.continue(rig.turn(fresh));
  assert.equal(replay.messageId, "m-real");
  assert.deepEqual(rig.reads, { full: 0, bounded: [10] });
  await assert.rejects(rig.adapter.continue(rig.turn({ ...fresh, messageId: "m-other", turnCommandId: "c-other" })), /already has an active turn/);
  assert.deepEqual(rig.starts(), []);

  rig.reads.bounded.length = 0;
  assert.equal(await rig.adapter.isQueuedRunOnThread(THREAD_ID, "run-queued"), true);
  assert.equal(await rig.adapter.isQueuedRunOnThread(THREAD_ID, "run-live"), false);
  assert.deepEqual(rig.reads, { full: 0, bounded: [4, 4] });
});

test("KRA-12101: the idle wait stays bounded when the shell probe fails", async (t) => {
  // The run result settles while its session still reports active, and /shell is down.
  const rig = await makeRig(t, { shellFails: (state) => state.warmups > 0 });
  rig.state.warmups = 1;
  rig.runs.push({ id: "run-warm", ordinal: 2, status: "completed", providerInstanceId: "antigravity", userMessageId: "m-warm" });
  rig.messages.push({ id: "m-warm", role: "user", runId: "run-warm", text: ANTIGRAVITY_WARMUP_PROMPT });
  rig.messages.push({ id: "a-warm", role: "assistant", runId: "run-warm", text: "READY", streaming: false });
  const other = { id: "run-other", ordinal: 3, status: "running", providerInstanceId: "antigravity", userMessageId: "m-other" };
  rig.runs.push(other);
  setTimeout(() => { other.status = "completed"; }, 40);
  const outcome = await rig.adapter.waitForAntigravityWarmup({ threadId: THREAD_ID, messageId: "m-warm", turnCommandId: "c-warm" });
  assert.equal(outcome.warmed, true);
  assert.equal(rig.reads.full, 0);
  assert.ok(rig.reads.bounded.length >= 2 && rig.reads.bounded.every((turns) => turns === 4));
});

test("KRA-12101: clients without threadDetailBounded, and V1 clients, keep the full-read fallback", async (t) => {
  const older = await makeRig(t, { boundedClient: false });
  await older.adapter.continue(older.turn({ instanceId: "antigravity", ...CALLER }));
  assertEffort(older, { warmups: 1 });
  assert.equal(older.reads.bounded.length, 0);
  assert.ok(older.reads.full >= 2);
  assert.equal(await older.adapter.isQueuedRunOnThread(THREAD_ID, "run-prev"), false);

  let threadReads = 0;
  const v1 = new LoopbackRuntimeAdapter({
    client: { thread: async (id) => { threadReads += 1; return { thread: { id, worktreePath: older.workspace, messages: [] } }; } },
    workspaceHome: older.home,
    antigravityProxy: older.proxy,
  });
  const scoped = await v1.readScopedThread(THREAD_ID, { wantNativeV2Detail: true, bounded: true, maxUserTurns: 4 });
  assert.equal(scoped.workspace, older.workspace);
  assert.equal(scoped.rawDetail, null);
  assert.equal(threadReads, 1);
});

test("KRA-12101: a warm-up that completes after the last poll is rescued by the final check, with a discovery grace over 1500 ms", async (t) => {
  const rig = await makeRig(t, {
    antigravityWarmupTimeoutMs: 100,
    antigravityWarmupPollMs: 1_000, // one poll at the start, then a sleep to the deadline
    antigravityDiscoveryWaitMs: 2_500,
    onWarmup: ({ complete, listTools, later }) => { later(50, complete); later(1_900, listTools); },
  });
  let interrupts = 0;
  rig.adapter.interrupter.interruptLockFree = async () => { interrupts += 1; return null; };
  const startedAt = Date.now();
  await rig.adapter.continue(rig.turn({ instanceId: "antigravity", ...CALLER }));
  assert.ok(Date.now() - startedAt > 1_600, "tools/list must land after the old 1500 ms grace");
  assertEffort(rig, { warmups: 1 });
  assert.equal(interrupts, 0, "a completed warm-up must not be interrupted");
  assert.equal(rig.reads.full, 0);
});

test("KRA-12101: a warm-up that completes while being interrupted gets the same grace window", async (t) => {
  let completeWarmup;
  const rig = await makeRig(t, {
    antigravityWarmupTimeoutMs: 60,
    antigravityDiscoveryWaitMs: 2_500,
    onWarmup: ({ complete, listTools, later }) => { completeWarmup = complete; later(1_900, listTools); },
  });
  let interrupts = 0;
  rig.adapter.interrupter.interruptLockFree = async () => {
    interrupts += 1;
    completeWarmup();
    return { status: "already_terminal", outcome: "succeeded" };
  };
  await rig.adapter.continue(rig.turn({ instanceId: "antigravity", ...CALLER }));
  assertEffort(rig, { warmups: 1 });
  assert.equal(interrupts, 1);
});

test("KRA-12101: the final check still enforces the tools/list gate and the fresh receipt", async (t) => {
  // READY arrives late and MCP only initializes: one recovery, then fail closed.
  const late = {
    antigravityWarmupTimeoutMs: 60,
    antigravityWarmupPollMs: 1_000,
    antigravityDiscoveryWaitMs: 120,
  };
  const gated = await makeRig(t, { ...late, onWarmup: ({ complete, listTools, later }) => { later(20, complete); void listTools({ list: false }); } });
  await assert.rejects(gated.adapter.continue(gated.turn({ instanceId: "antigravity", ...CALLER })), { message: DISCOVERY_REFUSAL });
  assert.deepEqual(gated.starts().map((entry) => entry.text), [ANTIGRAVITY_WARMUP_PROMPT, ANTIGRAVITY_WARMUP_PROMPT]);

  // A late success without T3's fresh-context receipt is refused even though tools were listed.
  const rig = await makeRig(t, late);
  const run = { id: "run-warm", ordinal: 2, status: "running", providerInstanceId: "antigravity", userMessageId: "m-warm" };
  rig.runs.push(run);
  rig.messages.push({ id: "m-warm", role: "user", runId: "run-warm", text: ANTIGRAVITY_WARMUP_PROMPT });
  rig.messages.push({ id: "a-warm", role: "assistant", runId: "run-warm", text: "READY", streaming: false });
  const wait = () => {
    run.status = "running";
    setTimeout(() => { run.status = "completed"; }, 20);
    return rig.adapter.waitForAntigravityWarmup({ threadId: THREAD_ID, messageId: "m-warm", turnCommandId: "c-warm" }, { requireFreshReceipt: true });
  };
  await assert.rejects(wait(), /did not establish fresh provider context/);
  run.freshContext = true;
  assert.equal((await wait()).freshProof.warmupTurnId, "run-warm");
});

// A warm-up turn already on the thread, for driving waitForAntigravityWarmup directly.
function addWarmup(rig, status) {
  const run = { id: "run-warm", ordinal: 2, status, providerInstanceId: "antigravity", userMessageId: "m-warm" };
  rig.runs.push(run);
  rig.messages.push({ id: "m-warm", role: "user", runId: run.id, text: ANTIGRAVITY_WARMUP_PROMPT });
  rig.messages.push({ id: "a-warm", role: "assistant", runId: run.id, text: "READY", streaming: false });
  return run;
}
const waitWarmup = (rig, options) => rig.adapter.waitForAntigravityWarmup({ threadId: THREAD_ID, messageId: "m-warm", turnCommandId: "c-warm" }, options);
// One poll at the start, then a sleep to the 60 ms deadline. The late grace is the 1500 ms minimum.
const LATE = Object.freeze({ antigravityWarmupTimeoutMs: 60, antigravityWarmupPollMs: 1_000, antigravityDiscoveryWaitMs: 100 });
async function timed(promise) {
  const startedAt = Date.now();
  let error = null;
  let value;
  try { value = await promise; } catch (caught) { error = caught; }
  return { error, value, ms: Date.now() - startedAt };
}

test("KRA-12101: the late grace is one shared 4.5 s window at default settings, even while the session stays busy", async (t) => {
  const rig = await makeRig(t, { ...LATE, antigravityDiscoveryWaitMs: undefined, antigravityWarmupPollMs: 20 });
  addWarmup(rig, "completed");
  rig.runs.push({ id: "run-other", ordinal: 3, status: "running", providerInstanceId: "antigravity", userMessageId: "m-other" });
  const budgets = [];
  const interrupt = rig.adapter.interrupter.interruptLockFree.bind(rig.adapter.interrupter);
  rig.adapter.interrupter.interruptLockFree = (input, options) => { budgets.push(options.totalBudgetMs); return interrupt(input, options); };
  const { error, ms } = await timed(waitWarmup(rig));
  assert.equal(error?.message, "Antigravity session warm-up timed out");
  assert.ok(ms >= 4_500 && ms < 5_500, `60 ms deadline + 4500 ms grace + short cleanup, got ${ms} ms`);
  assert.deepEqual(budgets, [500], "only the tight cleanup budget is left after the shared deadline");
});

test("KRA-12101: a warm-up that settles after the shared late deadline is never rescued", async (t) => {
  const rig = await makeRig(t, LATE);
  const run = addWarmup(rig, "running");
  let readsAtInterrupt;
  rig.adapter.interrupter.interruptLockFree = async (_input, { totalBudgetMs }) => {
    assert.ok(totalBudgetMs >= 500 && totalBudgetMs <= 1_500, `interrupt stays inside the grace: ${totalBudgetMs}`);
    await sleep(1_600);
    run.status = "completed";
    readsAtInterrupt = rig.reads.bounded.length;
    return { status: "already_terminal", outcome: "succeeded" };
  };
  const { error } = await timed(waitWarmup(rig));
  assert.equal(error?.message, "Antigravity session warm-up timed out");
  assert.equal(rig.reads.bounded.length, readsAtInterrupt, "no result read after the shared late deadline");
});

test("KRA-12101: a hung final read that ignores its signal ends at the shared late deadline", async (t) => {
  const rig = await makeRig(t, LATE);
  addWarmup(rig, "running");
  await rig.client.talkCapabilities();
  rig.client.threadDetailBounded = () => new Promise(() => {});
  rig.adapter.interrupter.interruptLockFree = async () => null;
  const { error, ms } = await timed(waitWarmup(rig));
  assert.equal(error?.message, "Antigravity session warm-up timed out");
  assert.ok(ms >= 1_500 && ms < 2_300, `capped at 1560 ms, got ${ms} ms`);
});

test("KRA-12101: a Stop during the final check cancels at once and never reports a warmed session", async (t) => {
  for (const phase of ["read", "discovery"]) {
    const rig = await makeRig(t, { ...LATE, antigravityDiscoveryWaitMs: 1_000 });
    const run = addWarmup(rig, "running");
    await rig.client.talkCapabilities();
    setTimeout(() => { run.status = "completed"; }, 30);
    if (phase === "read") rig.client.threadDetailBounded = () => new Promise(() => {});
    let discoveryWaits = 0;
    rig.proxy.waitForDiscovery = (_workspace, { signal }) => new Promise((resolve) => {
      discoveryWaits += 1;
      signal.addEventListener("abort", () => resolve(true), { once: true }); // tools/list lands with the Stop
    });
    rig.adapter.interrupter.interruptLockFree = async () => ({ status: "already_terminal", outcome: "succeeded" });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 250);
    const { error, value, ms } = await timed(waitWarmup(rig, { signal: controller.signal, workspace: rig.workspace, requiredServerName: "jack" }));
    assert.equal(value, undefined, phase);
    assert.equal(error?.message, "Antigravity session warm-up cancelled", phase);
    assert.equal(discoveryWaits, phase === "discovery" ? 1 : 0, "the Stop landed in the intended phase");
    assert.ok(ms < 1_000, `${phase}: ${ms} ms`);
  }
});

test("KRA-12101: a warm-up that failed or was cancelled by the deadline reports warmed:false without an interrupt", async (t) => {
  for (const status of ["failed", "cancelled"]) {
    const rig = await makeRig(t, LATE);
    const run = addWarmup(rig, "running");
    setTimeout(() => { run.status = status; }, 30);
    rig.adapter.interrupter.interruptLockFree = async () => assert.fail("must not interrupt a finished warm-up");
    assert.deepEqual(await waitWarmup(rig), { warmed: false, discoveryObserved: null, freshProof: null }, status);
    assert.equal(rig.adapter.unresolvedWarmups.size, 0);
  }
});

const lowOf = (selection) => optionValue(selection, "thought_level");
const ofType = (rig, type) => rig.dispatches.filter((entry) => entry.type === type);
const plainTurn = (rig, extra = {}) => ({
  threadId: rig.state.thread.id, message: "Follow-up without a selection", messageId: "m-follow", turnCommandId: "c-follow", runtimeMode: "full-access", ...extra,
});

test("KRA-12101: originate on a new workspace stores the caller's effort on the project and thread; only the warm-up turn is low", async (t) => {
  for (const [name, caller, models, model] of [
    ["base model", CALLER, undefined, MODEL],
    ["mapped legacy alias", ALIAS_CALLER, [baseModel("low", "medium", "high")], ALIAS_BASE],
  ]) {
    for (const idempotencyKey of [undefined, "kra12101-new-workspace"]) {
      const rig = await makeRig(t, { newWorkspace: true, ...(models ? { models } : {}) });
      await rig.adapter.originate(rig.originateInput({ ...caller, ...(idempotencyKey ? { idempotencyKey } : {}) }));
      const [project] = ofType(rig, "project.create");
      const [thread] = ofType(rig, "thread.create");
      assert.equal(lowOf(project.defaultModelSelection), "high", `${name}: project default`);
      assert.equal(project.defaultModelSelection.model, model);
      assert.equal(lowOf(thread.modelSelection), "high", `${name}: thread`);
      assert.deepEqual(rig.starts().map((entry) => [entry.text, entry.modelSelection.model, lowOf(entry.modelSelection), optionValue(entry.modelSelection, "mode")]), [
        [ANTIGRAVITY_WARMUP_PROMPT, model, "low", "agent"],
        ["Real question", model, "high", "agent"],
      ], name);
      assert.equal(lowOf(rig.state.thread.modelSelection), "high");
    }
  }
});

// Every way a warm-up can end without its real turn.
const DEAD_ENDS = {
  failed: { error: /warm-up failed; try again/, onWarmup: ({ run }) => { run.status = "failed"; } },
  "discovery missing": { error: /were not discovered/, onWarmup: ({ complete }) => complete() },
  "timed out": { error: /timed out/, onWarmup: () => {} },
  stopped: { error: /cancelled/, onWarmup: ({ rig, later }) => { later(40, () => rig().adapter.interrupt({ requestId: "stop-1", threadId: rig().state.thread.id, messageId: rig().real.messageId, turnCommandId: rig().real.turnCommandId, reason: "user_stop" })); } },
};

test("KRA-12101: a warm-up that never reaches its real turn gives the thread its selection back, on originate and continue", async (t) => {
  for (const op of ["originate", "continue"]) {
    for (const [name, { error, onWarmup }] of Object.entries(DEAD_ENDS)) {
      let rig;
      rig = await makeRig(t, {
        newWorkspace: op === "originate",
        antigravityWarmupTimeoutMs: 200,
        antigravityDiscoveryWaitMs: 60,
        onWarmup: (warmup) => onWarmup({ ...warmup, run: rig.runs.at(-1), rig: () => rig }),
      });
      // T3 cancels the active run on interrupt.
      rig.state.rejectRpc = (payload) => { if (payload.type === "run.interrupt") for (const run of rig.runs) if (run.status === "running") run.status = "cancelled"; return null; };
      const before = op === "continue" ? structuredClone(rig.state.thread.modelSelection) : null;
      const idempotencyKey = `kra12101-dead-end-${name.replace(" ", "-")}`;
      rig.real = op === "originate" ? antigravityRealTurnIds(idempotencyKey) : { messageId: "m-real", turnCommandId: "c-real" };
      await assert.rejects(op === "originate"
        ? rig.adapter.originate(rig.originateInput({ ...CALLER, idempotencyKey }))
        : rig.adapter.continue(rig.turn({ instanceId: "antigravity", ...CALLER })), error, `${op}: ${name}`);

      assert.ok(rig.starts().length >= 1 && rig.starts().every((entry) => entry.text === ANTIGRAVITY_WARMUP_PROMPT && lowOf(entry.modelSelection) === "low"), `${op}: ${name}`);
      assert.equal(ofType(rig, "thread.model-selection.set").length, 1, `${op}: ${name}: one restore`);
      assert.equal(rig.dispatches.at(-1).type, "thread.model-selection.set");
      if (op === "continue") assert.deepEqual(rig.state.thread.modelSelection, before, name);
      else assert.deepEqual(rig.state.thread.modelSelection, ofType(rig, "thread.create")[0].modelSelection, name);

      await rig.adapter.continue(plainTurn(rig));
      assert.equal(rig.starts().at(-1).modelSelection, undefined);
      assert.equal(lowOf(rig.runs.at(-1).modelSelection), "high", `${op}: ${name}: an omitted-selection continue runs at high`);
    }
  }
});

test("KRA-12101: a real turn T3 refuses leaves continue's pre-warm-up selection, not the caller's", async (t) => {
  const rig = await makeRig(t);
  const before = { instanceId: "antigravity", model: MODEL, options: [{ id: "thought_level", value: "medium" }] };
  rig.state.thread.modelSelection = structuredClone(before);
  rig.state.rejectRpc = (payload) => (payload.text === "Real question" ? Promise.reject(new Error("synthetic refusal")) : null);
  await assert.rejects(rig.adapter.continue(rig.turn({ instanceId: "antigravity", ...CALLER })), /synthetic refusal/);
  assert.deepEqual(rig.state.thread.modelSelection, before);
});

test("KRA-12101: a failing or hung restore never masks the warm-up error or holds it up", async (t) => {
  for (const outcome of [() => Promise.reject(new Error("restore refused")), () => new Promise(() => {})]) {
    const rig = await makeRig(t, { onWarmup: ({ complete }) => complete(), antigravityDiscoveryWaitMs: 60 });
    rig.state.rejectRpc = (payload) => (payload.type === "thread.model-selection.set" ? outcome() : null);
    const { error, ms } = await timed(rig.adapter.continue(rig.turn({ instanceId: "antigravity", ...CALLER })));
    assert.equal(error?.message, DISCOVERY_REFUSAL);
    assert.equal(ofType(rig, "thread.model-selection.set").length, 1);
    assert.ok(ms < 1_600, `${ms} ms`);
  }
});

test("KRA-12101: a warm-up on the caller's own selection needs no restore", async (t) => {
  const rig = await makeRig(t, { onWarmup: ({ complete }) => complete(), antigravityDiscoveryWaitMs: 60 });
  await assert.rejects(rig.adapter.continue(rig.turn({ instanceId: "antigravity", ...ALIAS_CALLER })), { message: DISCOVERY_REFUSAL });
  assert.equal(ofType(rig, "thread.model-selection.set").length, 0);
});

test("KRA-12101: a same-key originate retry of a legacy alias survives getConfig failing on either attempt", async (t) => {
  const idempotencyKey = "kra12101-alias-retry";
  for (const failsFirst of [true, false]) {
    const rig = await makeRig(t, {
      newWorkspace: true,
      models: [baseModel("low", "medium", "high")],
      antigravityWarmupTimeoutMs: 200,
      antigravityDiscoveryWaitMs: 1_000,
      onWarmup: () => {}, // attempt 1 times out before READY
    });
    await rig.client.talkCapabilities(); // T3's protocol is known; only the model-list reads fail
    rig.adapter.interrupter.interruptLockFree = async () => null;
    const input = () => rig.originateInput({ ...ALIAS_CALLER, idempotencyKey });
    const intent = () => JSON.parse(fs.readFileSync(rig.stateFile, "utf8")).originations[antigravityWarmupKey(idempotencyKey)];

    rig.state.configFails = failsFirst;
    await assert.rejects(rig.adapter.originate(input()), /timed out/);
    const first = intent();
    // The digest is the caller's own selection, exactly what jack.49 recorded.
    const callerSelection = resolveModelSelection({ instanceId: "antigravity", ...ALIAS_CALLER });
    assert.equal(first.modelSelectionDigest, createHash("sha256").update(JSON.stringify(callerSelection)).digest("hex"));

    // The warm-up turn finishes meanwhile; the retry reuses it and lists tools for its new generation.
    rig.runs.at(-1).status = "completed";
    rig.messages.push({ id: "a-warm", role: "assistant", runId: rig.runs.at(-1).id, text: "READY", streaming: false });
    rig.state.configFails = !failsFirst;
    const generation = rig.proxy.generationFor(rig.workspace);
    const retry = rig.adapter.originate(input());
    while (rig.proxy.generationFor(rig.workspace) === generation) await sleep(2);
    await rig.mcp();
    const result = await retry;
    assert.equal(result.threadId, first.threadId);
    assert.deepEqual(intent(), first, "same ledger entry and digest");
    assert.deepEqual(rig.starts().map((entry) => entry.text), [ANTIGRAVITY_WARMUP_PROMPT, "Real question"]);
    assert.equal(ofType(rig, "thread.create").length, 1);
  }
});
