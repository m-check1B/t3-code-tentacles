import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  LoopbackRuntimeAdapter,
  OutboundPairer,
  PAIR_PROTOCOL_VERSION,
  readPairOffer,
  reconnectDelayMs,
  RemoteRpcShim,
  SPHERE_ABILITY,
  SPHERE_PRODUCT_ID,
} from "../src/outbound-pairer.mjs";
import {
  acquirePairStateLock,
  PAIR_STALE_REASONS,
  readPairPresence,
  writePairPresence,
} from "../src/pair-state.mjs";
import { FAILURE_MESSAGES } from "../src/failure-codes.mjs";
import { BOT_CONNECTOR_CAPABILITIES } from "../src/bot-connectors.mjs";

const { jackMcpProxy: _proxy, jackMcpSelf: _self, ...UNPINNED_ALL } = BOT_CONNECTOR_CAPABILITIES;
// These doctors report no OpenCode version, so opencode is not advertised.
const UNPINNED_CAPABILITIES = { ...UNPINNED_ALL, jackMcpProviders: UNPINNED_ALL.jackMcpProviders.filter(id => id !== "opencode") };

const PAIR_TOKEN = "pair-secret-never-print-123456";

function temporaryDirectory(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `tentacles-${label}-`));
}

function writeOffer(directory, patch = {}) {
  const file = path.join(directory, "pair-offer.json");
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    endpoint: "wss://jack.example.test/api/tentacles/pair",
    pairToken: PAIR_TOKEN,
    expiresAt: "2099-01-01T00:00:00.000Z",
    ...patch,
  }), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

async function waitFor(check, label) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

class FakeWebSocket {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.sent = [];
    this.listeners = new Map();
    this.closed = false;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(listener);
  }

  send(raw) {
    this.sent.push(JSON.parse(raw));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }

  emit(type, data) {
    for (const listener of this.listeners.get(type) || []) listener({ data });
  }

  message(value) {
    this.emit("message", JSON.stringify(value));
  }
}

function delayedBlob(value) {
  const encoded = JSON.stringify(value);
  const blob = new Blob([encoded]);
  let release;
  const decoded = new Promise((resolve) => { release = () => resolve(encoded); });
  Object.defineProperty(blob, "text", { value: () => decoded });
  return { blob, release };
}

test("pair offers are owner-only WSS files and never serialize their secret", () => {
  const directory = temporaryDirectory("pair-offer");
  const file = writeOffer(directory);
  const offer = readPairOffer(file, { now: Date.parse("2026-08-29T00:00:00.000Z") });
  assert.equal(offer.endpoint, "wss://jack.example.test/api/tentacles/pair");
  assert.equal(offer.expired, false);
  assert.equal(JSON.stringify(offer).includes(PAIR_TOKEN), false);

  fs.chmodSync(file, 0o644);
  assert.throws(() => readPairOffer(file), /mode 0600/);
  fs.chmodSync(file, 0o600);
  writeOffer(directory, { endpoint: `wss://jack.example.test/pair?token=${PAIR_TOKEN}` });
  assert.throws(() => readPairOffer(file), /must not contain credentials, query, or fragment/);
  writeOffer(directory, { endpoint: "ws://jack.example.test/pair" });
  assert.throws(() => readPairOffer(file), /must use wss/);
  writeOffer(directory, { expiresAt: "January 1, 2099" });
  assert.throws(() => readPairOffer(file), /canonical ISO timestamp/);
});

test("pair presence is a secret-free lease with paired, unpaired, and expired states", () => {
  const directory = temporaryDirectory("pair-presence");
  const file = path.join(directory, "presence.json");
  assert.deepEqual(readPairPresence(file), { status: "unpaired" });
  writePairPresence("paired", { file, now: 1_000_000, leaseMs: 30_000 });
  assert.deepEqual(readPairPresence(file, { now: 1_010_000 }), { status: "paired" });
  assert.deepEqual(readPairPresence(file, { now: 1_040_000 }), { status: "unpaired" });
  writePairPresence("expired", { file, now: 1_050_000 });
  assert.deepEqual(readPairPresence(file, { now: 1_050_001 }), { status: "expired" });
  writePairPresence("unpaired", { file, now: 1_060_000, staleReason: "relay_connection_closed" });
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).staleReason, "relay_connection_closed");
  assert.deepEqual(readPairPresence(file, { now: 1_060_001 }), { status: "unpaired" });
  assert.equal(PAIR_STALE_REASONS.includes("relay_heartbeat_timeout"), true);
  assert.throws(
    () => writePairPresence("unpaired", { file, staleReason: "private relay failure text" }),
    /Invalid pair presence stale reason/,
  );
  assert.throws(
    () => writePairPresence("paired", { file, staleReason: "relay_connection_closed" }),
    /cannot carry a stale reason/,
  );
  assert.equal(fs.readFileSync(file, "utf8").includes(PAIR_TOKEN), false);
  assert.equal(fs.statSync(file).mode & 0o077, 0);
});

test("reconnect delay is capped exponential backoff with bounded jitter", () => {
  assert.equal(reconnectDelayMs(0, { baseMs: 100, capMs: 800, random: () => 0 }), 50);
  assert.equal(reconnectDelayMs(1, { baseMs: 100, capMs: 800, random: () => 0 }), 100);
  assert.equal(reconnectDelayMs(2, { baseMs: 100, capMs: 800, random: () => 0.999 }), 400);
  assert.equal(reconnectDelayMs(30, { baseMs: 100, capMs: 800, random: () => 0.999 }), 800);
  assert.throws(() => reconnectDelayMs(-1), /non-negative integer/);
  assert.throws(() => reconnectDelayMs(0, { random: () => 1 }), /in \[0, 1\)/);
});

test("pair state refuses broad custom directories and serializes pairer ownership", () => {
  const broadDirectory = temporaryDirectory("pair-broad-state");
  fs.chmodSync(broadDirectory, 0o755);
  const broadFile = path.join(broadDirectory, "presence.json");
  assert.throws(() => writePairPresence("unpaired", { file: broadFile }), /directory must have mode 0700/);
  assert.equal(fs.statSync(broadDirectory).mode & 0o077, 0o055);

  const privateDirectory = temporaryDirectory("pair-lock");
  const stateFile = path.join(privateDirectory, "presence.json");
  const release = acquirePairStateLock(stateFile);
  assert.equal(typeof release, "function");
  assert.equal(acquirePairStateLock(stateFile), null);
  release();
  const reacquired = acquirePairStateLock(stateFile);
  assert.equal(typeof reacquired, "function");
  reacquired();

  fs.writeFileSync(`${stateFile}.lock`, JSON.stringify({
    version: 1,
    owner: "deadbeef-dead-4eef-8ead-deadbeefdead",
    pid: 999_999_999,
  }), { mode: 0o600 });
  const recovered = acquirePairStateLock(stateFile);
  assert.equal(typeof recovered, "function");
  recovered();

  const target = path.join(privateDirectory, "target.json");
  fs.writeFileSync(target, JSON.stringify({ version: 1, status: "expired" }), { mode: 0o600 });
  fs.symlinkSync(target, stateFile);
  assert.throws(() => readPairPresence(stateFile), /must not be a symlink/);
});

test("loopback adapter keeps the relay surface honest about full-access", async () => {
  const calls = [];
  const allowedWorkspace = "/synthetic/bot-workspace";
  const adapter = new LoopbackRuntimeAdapter({
    client: { isLoopback: true, thread: async (id) => ({ thread: { id, worktreePath: allowedWorkspace } }) },
    allowedWorkspaces: [allowedWorkspace],
    observeImpl: async (client) => ({
      activeTurns: [{ threadId: "t1", providerInstanceId: client.isLoopback ? "codex" : "other", prompt: "private" }],
      threads: [
        { id: "t1", projectId: "p1", title: "private", session: { status: "running", lastError: "stale private error" } },
        { id: "t2", projectId: "p1", session: { status: "ready", lastError: null } },
        { id: "t3", projectId: "p1", hasPendingUserInput: true, session: { status: "ready", lastError: null } },
        { id: "t4", projectId: "p1", settledAt: "2026-09-09T12:00:00.000Z", session: { status: "ready", lastError: null } },
      ],
      projects: [{ id: "p1", workspaceRoot: allowedWorkspace }],
    }),
    originateImpl: async (client, params) => { calls.push(["originate", client, params]); return { threadId: "t1" }; },
    continueImpl: async (client, params) => { calls.push(["continue", client, params]); return { threadId: params.threadId }; },
    doctorImpl: async (_client, params) => ({ pairing: params.pairStateFile }),
    pairStateFile: "/tmp/synthetic-pair-presence.json",
  });
  assert.deepEqual(await adapter.seats(), {
    activeTurns: [{ threadId: "t1", providerInstanceId: "codex" }],
    threads: [
      {
        id: "t1",
        projectId: "p1",
        report: {
          status: "generating",
          lastActivity: null,
          summary: "generating. model unset, effort unset.",
          effort: null,
        },
      },
      {
        id: "t2",
        projectId: "p1",
        report: {
          status: "ready/idle",
          lastActivity: null,
          summary: "ready/idle. model unset, effort unset.",
          effort: null,
        },
      },
      {
        id: "t3",
        projectId: "p1",
        report: {
          status: "blocked",
          lastActivity: null,
          summary: "blocked. model unset, effort unset.",
          effort: null,
          code: "approval_required",
          message: FAILURE_MESSAGES.approval_required,
        },
      },
      {
        id: "t4",
        projectId: "p1",
        report: {
          status: "Done",
          lastActivity: null,
          summary: "Done. model unset, effort unset.",
          effort: null,
        },
      },
    ],
  });
  const projected = JSON.stringify(await adapter.seats());
  assert.equal(projected.includes("private"), false);
  assert.equal(projected.includes("stale private error"), false);
  // KRA-10939: an arbitrary non-Bot folder like /tmp/work is refused before T3.
  await assert.rejects(adapter.originate({ workspace: "/tmp/work", title: "T", message: "M" }), /outside the Bot workspace root/);
  assert.deepEqual(await adapter.originate({ workspace: allowedWorkspace, title: "T", message: "M" }), { threadId: "t1" });
  assert.deepEqual(await adapter.continue({ threadId: "t1", message: "again", runtimeMode: "full-access" }), { threadId: "t1" });
  assert.deepEqual(await adapter.doctorStatus(), { pairing: "/tmp/synthetic-pair-presence.json", capabilities: { talkTurnResult: null, turnInterrupt: null } });
  assert.deepEqual(calls.map((entry) => entry[2].runtimeMode), ["full-access", "full-access"]);
  assert.throws(() => adapter.originate({ runtimeMode: "approval-required" }), /requires runtimeMode full-access/);
  assert.throws(() => adapter.continue({ runtimeMode: "auto" }), /requires runtimeMode full-access/);
  assert.throws(() => adapter.originate({ stateFile: "/tmp/remote-controlled.json" }), /does not accept remote parameter stateFile/);
});

test("seats projection keeps a compact report and drops transcript text", async () => {
  const secret = "transcript-secret-must-not-project";
  const token = "pair-token-must-not-project";
  const adapter = new LoopbackRuntimeAdapter({
    client: { isLoopback: true },
    allowedWorkspaces: ["/synthetic/bot-workspace"],
    observeImpl: async () => ({
      activeTurns: [{ threadId: "t1", providerInstanceId: "grok", prompt: secret }],
      projects: [{ id: "p1", workspaceRoot: "/synthetic/bot-workspace" }],
      threads: [{
        id: "t1",
        projectId: "p1",
        title: secret,
        messages: [{ role: "assistant", text: secret }],
        activities: [
          { kind: "turn.completed", createdAt: "2026-09-24T20:00:00.000Z", payload: { text: secret } },
          { kind: "turn.completed", createdAt: "2026-09-24T21:15:00.000Z", payload: { text: token } },
        ],
        modelSelection: {
          instanceId: "grok",
          model: "grok-4.7",
          options: [{ id: "reasoningEffort", value: "high" }, { id: "fastMode", value: true }],
        },
        session: { status: "running", lastError: token, providerInstanceId: "grok" },
      }],
    }),
  });
  const projected = await adapter.seats();
  assert.deepEqual(projected, {
    activeTurns: [{ threadId: "t1", providerInstanceId: "grok" }],
    threads: [{
      id: "t1",
      projectId: "p1",
      report: {
        status: "generating",
        lastActivity: "2026-09-24T21:15:00.000Z",
        summary: "generating. grok-4.7, effort high.",
        effort: "high",
      },
    }],
  });
  const encoded = JSON.stringify(projected);
  assert.equal(encoded.includes(secret), false);
  assert.equal(encoded.includes(token), false);
  assert.equal(encoded.includes("fastMode"), false);
});

test("real observe carries a sanitized timestamp and an id-only thread stays unreported", async () => {
  const secret = "activity-payload-must-not-project";
  const adapter = new LoopbackRuntimeAdapter({
    allowedWorkspaces: ["/synthetic/bot-workspace"],
    client: {
      isLoopback: true,
      snapshot: async () => ({
        projects: [{ id: "p1", workspaceRoot: "/synthetic/bot-workspace" }],
        threads: [
          {
            id: "t1",
            projectId: "p1",
            updatedAt: "2026-09-24T21:00:00.000Z",
            lastActivity: "not-iso",
            activities: [
              { createdAt: "2026-09-24T21:15:00.000Z", payload: { text: secret } },
              { createdAt: "yesterday", payload: { text: secret } },
            ],
            modelSelection: {
              model: "grok-4.7",
              options: [{ id: "reasoningEffort", value: "high" }],
            },
            session: { status: "running" },
          },
          { id: "bare", projectId: "p1" },
        ],
      }),
      archivedShell: async () => ({ threads: [] }),
    },
  });
  const projected = await adapter.seats();
  assert.deepEqual(projected, {
    activeTurns: [{ threadId: "t1" }],
    threads: [
      {
        id: "t1",
        projectId: "p1",
        report: {
          status: "generating",
          lastActivity: "2026-09-24T21:15:00.000Z",
          summary: "generating. grok-4.7, effort high.",
          effort: "high",
        },
      },
      { id: "bare", projectId: "p1" },
    ],
  });
  assert.equal(JSON.stringify(projected).includes(secret), false);
  assert.equal(Object.hasOwn(projected.threads[1], "report"), false);
});

test("real observe omits the report when raw effort is prohibited or malformed", async () => {
  const cases = [
    { label: "xhigh option", selection: { model: "grok-4.7", options: [{ id: "reasoningEffort", value: "xhigh" }] } },
    { label: "xhigh space", selection: { model: "grok-4.7", options: [{ id: "reasoningEffort", value: "xhigh " }] } },
    { label: "XHIGH", selection: { model: "grok-4.7", options: [{ id: "effort", value: "XHIGH" }] } },
    { label: "thought_level xhigh", selection: { model: "gemini-4-hydrogen", options: [{ id: "thought_level", value: "xhigh" }] } },
    { label: "thought_level XHIGH", selection: { model: "gemini-4-hydrogen", options: [{ id: "thought_level", value: "XHIGH" }] } },
    { label: "thought_level empty", selection: { model: "gemini-4-hydrogen", options: [{ id: "thought_level", value: "" }] } },
    { label: "thought_level key", selection: { model: "gemini-4-hydrogen", thought_level: "xhigh " } },
    { label: "empty", selection: { model: "grok-4.7", options: [{ id: "budget", value: "" }] } },
    { label: "key", selection: { model: "grok-4.7", effort: "xhigh " } },
  ];
  for (const entry of cases) {
    const adapter = new LoopbackRuntimeAdapter({
      allowedWorkspaces: ["/synthetic/bot-workspace"],
      client: {
        isLoopback: true,
        snapshot: async () => ({
          projects: [{ id: "p1", workspaceRoot: "/synthetic/bot-workspace" }],
          threads: [{
            id: "t1",
            projectId: "p1",
            modelSelection: entry.selection,
            session: { status: "running" },
          }],
        }),
        archivedShell: async () => ({ threads: [] }),
      },
    });
    const projected = await adapter.seats();
    assert.equal(projected.threads.length, 1, entry.label);
    assert.equal(Object.hasOwn(projected.threads[0], "report"), false, entry.label);
    const encoded = JSON.stringify(projected);
    assert.equal(encoded.includes("effort unset"), false, entry.label);
    assert.equal(encoded.toLowerCase().includes("xhigh"), false, entry.label);
  }
});

test("KRA-11030: seats projects Antigravity thought_level effort accurately", async () => {
  for (const level of ["low", "medium", "high"]) {
    const adapter = new LoopbackRuntimeAdapter({
      allowedWorkspaces: ["/synthetic/bot-workspace"],
      client: {
        isLoopback: true,
        snapshot: async () => ({
          projects: [{ id: "p1", workspaceRoot: "/synthetic/bot-workspace" }],
          threads: [{
            id: "t-ag",
            projectId: "p1",
            updatedAt: "2026-11-23T12:00:00.000Z",
            modelSelection: {
              instanceId: "antigravity",
              model: "gemini-4-hydrogen",
              options: [{ id: "thought_level", value: level }],
            },
            session: { status: "running", providerInstanceId: "antigravity" },
          }],
        }),
        archivedShell: async () => ({ threads: [] }),
      },
    });
    const projected = await adapter.seats();
    assert.deepEqual(projected.threads[0].report, {
      status: "generating",
      lastActivity: "2026-11-23T12:00:00.000Z",
      summary: `generating. gemini-4-hydrogen, effort ${level}.`,
      effort: level,
    });
  }
});

test("RPC shim exposes exactly the loopback surface and fails closed without error details", async () => {
  const runtime = {
    seats: async () => ({ seats: ["codex"] }),
    originate: async () => { throw new Error(`do not leak ${PAIR_TOKEN}`); },
    continue: async () => ({ threadId: "t1" }),
    doctorStatus: async () => ({ pairing: { status: "paired" } }),
  };
  const shim = new RemoteRpcShim(runtime);
  assert.deepEqual(await shim.handle({ version: 1, type: "rpc.request", id: "r1", method: "seats", params: {} }), {
    version: 1,
    type: "rpc.result",
    id: "r1",
    result: { seats: ["codex"] },
  });
  const unavailable = await shim.handle({ version: 1, type: "rpc.request", id: "r2", method: "originate", params: {} });
  assert.deepEqual(unavailable.error, { code: "computer.unavailable", message: "Computer unavailable", data: null });
  assert.equal(JSON.stringify(unavailable).includes(PAIR_TOKEN), false);
  const unsupported = await shim.handle({ version: 1, type: "rpc.request", id: "r3", method: "device-list", params: {} });
  assert.equal(unsupported.error.code, "computer.unavailable");
  assert.equal(unsupported.error.data, null);
});

test("interrupt RPC is rejected by default and accepted only when opted in", async () => {
  let calls = 0;
  const runtime = { interrupt: async () => { calls++; return { ok: true }; } };
  const request = { version: 1, type: "rpc.request", id: "stop", method: "interrupt", params: {} };
  assert.equal((await new RemoteRpcShim(runtime).handle(request)).type, "rpc.error");
  assert.equal(calls, 0);
  assert.equal((await new RemoteRpcShim(runtime, { enableInterrupt: true }).handle(request)).type, "rpc.result");
  assert.equal(calls, 1);
});

test("opt-in advertises and serves interrupt on the same bind", async () => {
  FakeWebSocket.instances = [];
  const directory = temporaryDirectory("pair-interrupt");
  const controller = new AbortController();
  const pairer = new OutboundPairer({ runtime: { interrupt: async () => ({ ok: true }) }, enableInterrupt: true, WebSocketImpl: FakeWebSocket, pairStateFile: path.join(directory, "presence.json") });
  const run = pairer.run({ pairFile: writeOffer(directory), machineId: "sphere-machine-1", signal: controller.signal });
  try {
    const socket = await waitFor(() => FakeWebSocket.instances[0], "socket");
    socket.emit("open");
    const bind = await waitFor(() => socket.sent.find((message) => message.type === "pair.bind"), "bind");
    assert.deepEqual(bind.host.rpc, ["seats", "originate", "continue", "doctor-status", "turn-result", "thread-events", "thread-artifact", "interrupt"]);
    socket.message({ version: 1, type: "pair.bound", requestId: bind.requestId });
    socket.message({ version: 1, type: "rpc.request", id: "stop", method: "interrupt", params: {} });
    const reply = await waitFor(() => socket.sent.find((message) => message.id === "stop"), "interrupt reply");
    assert.equal(reply.type, "rpc.result");
  } finally {
    controller.abort();
    await run;
  }
});

test("outbound pair binds one Sphere machine, consumes the offer once, and serves RPC", async () => {
  FakeWebSocket.instances = [];
  const directory = temporaryDirectory("pair-run");
  const pairFile = writeOffer(directory);
  const stateFile = path.join(directory, "presence.json");
  const calls = [];
  const runtime = {
    seats: async (params) => { calls.push(["seats", params]); return { seats: ["codex"] }; },
    originate: async (params) => { calls.push(["originate", params]); return { threadId: "new" }; },
    continue: async (params) => { calls.push(["continue", params]); return { threadId: params.threadId }; },
    doctorStatus: async (params) => { calls.push(["doctor-status", params]); return { pairing: { status: "paired" } }; },
  };
  const events = [];
  const pairer = new OutboundPairer({ runtime, WebSocketImpl: FakeWebSocket, pairStateFile: stateFile, onEvent: (event) => events.push(event) });
  const runResult = pairer.run({ pairFile, machineId: "sphere-machine-1" }).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  const socket = await waitFor(() => FakeWebSocket.instances[0], "outbound socket");
  assert.equal(socket.url, "wss://jack.example.test/api/tentacles/pair");
  socket.emit("open");
  const bind = await waitFor(() => socket.sent.find((message) => message.type === "pair.bind"), "pair.bind");
  assert.equal(bind.version, PAIR_PROTOCOL_VERSION);
  assert.equal(bind.pairToken, PAIR_TOKEN);
  assert.deepEqual(bind.host, {
    machineId: "sphere-machine-1",
    productId: SPHERE_PRODUCT_ID,
    ability: SPHERE_ABILITY,
    runtime: "tentacles",
    rpc: ["seats", "originate", "continue", "doctor-status", "turn-result", "thread-events", "thread-artifact"],
  });
  assert.equal(fs.existsSync(pairFile), true);

  socket.message({ version: 1, type: "pair.bound", requestId: bind.requestId });
  await waitFor(() => !fs.existsSync(pairFile), "one-shot offer consumption");
  assert.deepEqual(readPairPresence(stateFile), { status: "paired" });
  assert.equal(events.some((event) => event.status === "paired"), true);
  assert.equal(JSON.stringify(events).includes(PAIR_TOKEN), false);

  for (const [id, method, params] of [
    ["rpc-1", "seats", {}],
    ["rpc-2", "originate", { title: "cloud" }],
    ["rpc-3", "continue", { threadId: "new" }],
    ["rpc-4", "doctor-status", {}],
  ]) {
    socket.message({ version: 1, type: "rpc.request", id, method, params });
    await waitFor(() => socket.sent.find((message) => message.type === "rpc.result" && message.id === id), `${method} result`);
  }
  assert.deepEqual(calls.map(([method]) => method), ["seats", "originate", "continue", "doctor-status"]);

  socket.message({ version: 1, type: "rpc.request", id: "rpc-4", method: "doctor-status", params: {} });
  const reconnectSocket = await waitFor(() => FakeWebSocket.instances[1], "protocol-failure reconnect");
  assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).staleReason, "relay_protocol_error");
  // This run has no controller, so an unrecoverable authorization response ends it.
  reconnectSocket.emit("open");
  const reconnectBind = await waitFor(
    () => reconnectSocket.sent.find((message) => message.type === "pair.bind"),
    "protocol-failure rebind",
  );
  assert.equal(reconnectBind.pairToken, PAIR_TOKEN);
  reconnectSocket.message({ version: 1, type: "pair.unpaired", reasonCode: "authorization_denied" });
  const outcome = await runResult;
  assert.match(outcome.error.message, /authorization was denied/);
  assert.deepEqual(readPairPresence(stateFile), { status: "unpaired" });
});

test("fake relay socket drop reconnects, re-announces, and refreshes presence on heartbeat", async () => {
  FakeWebSocket.instances = [];
  const directory = temporaryDirectory("pair-reconnect");
  const pairFile = writeOffer(directory);
  const stateFile = path.join(directory, "presence.json");
  const controller = new AbortController();
  const events = [];
  let now = Date.parse("2026-09-09T12:00:00.000Z");
  let modelRefreshes = 0;
  const runtime = { seats: async () => null, originate: async () => null, continue: async () => null, doctorStatus: async () => null,
    refreshModels: async () => { modelRefreshes += 1; throw new Error("Private upstream diagnostics"); },
  };
  const pairer = new OutboundPairer({
    runtime,
    WebSocketImpl: FakeWebSocket,
    pairStateFile: stateFile,
    leaseMs: 3_000,
    heartbeatTimeoutMs: 2_000,
    reconnectBaseMs: 1,
    reconnectCapMs: 1,
    random: () => 0,
    now: () => now,
    onEvent: (event) => events.push(event),
  });
  const runResult = pairer.run({ pairFile, machineId: "sphere-machine-1", signal: controller.signal });
  const first = await waitFor(() => FakeWebSocket.instances[0], "first relay socket");
  first.emit("open");
  const firstBind = await waitFor(() => first.sent.find((message) => message.type === "pair.bind"), "first relay bind");
  first.message({ version: 1, type: "pair.bound", requestId: firstBind.requestId });
  await waitFor(() => readPairPresence(stateFile, { now }).status === "paired", "first paired presence");
  const initialUpdatedAt = JSON.parse(fs.readFileSync(stateFile, "utf8")).updatedAt;

  now += 1_000;
  first.message({ version: 1, type: "ping" });
  await waitFor(
    () => JSON.parse(fs.readFileSync(stateFile, "utf8")).updatedAt !== initialUpdatedAt,
    "heartbeat-refreshed presence",
  );
  assert.equal(first.sent.some((message) => message.type === "pong"), true);
  await waitFor(() => modelRefreshes === 1, "heartbeat refreshes live models");
  assert.deepEqual(first.sent.find((message) => message.type === "pong"), { version: 1, type: "pong" });

  first.emit("close");
  await waitFor(
    () => JSON.parse(fs.readFileSync(stateFile, "utf8")).staleReason === "relay_connection_closed",
    "stale close reason",
  );
  const second = await waitFor(() => FakeWebSocket.instances[1], "reconnected relay socket");
  second.emit("open");
  const secondBind = await waitFor(() => second.sent.find((message) => message.type === "pair.bind"), "presence re-announce");
  assert.equal(secondBind.pairToken, PAIR_TOKEN);
  assert.notEqual(secondBind.requestId, firstBind.requestId);
  second.message({ version: 1, type: "pair.bound", requestId: secondBind.requestId });
  await waitFor(() => events.some((event) => event.event === "pair.paired" && event.reconnected), "reconnected event");
  assert.deepEqual(readPairPresence(stateFile, { now }), { status: "paired" });

  controller.abort();
  assert.deepEqual(await runResult, { status: "unpaired" });
  assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).staleReason, "stopped");
  assert.equal(events.some((event) => event.event === "pair.reannouncing"), true);
  assert.equal(JSON.stringify(events).includes(PAIR_TOKEN), false);
});

test("a bound pair outlives its consumed offer TTL and can reconnect after it", async () => {
  FakeWebSocket.instances = [];
  const directory = temporaryDirectory("pair-consumed-expiry");
  const expiresAtMs = Date.now() + 500;
  const pairFile = writeOffer(directory, { expiresAt: new Date(expiresAtMs).toISOString() });
  const stateFile = path.join(directory, "presence.json");
  const events = [];
  const runtime = { seats: async () => null, originate: async () => null, continue: async () => null, doctorStatus: async () => null };
  const pairer = new OutboundPairer({
    runtime,
    WebSocketImpl: FakeWebSocket,
    pairStateFile: stateFile,
    leaseMs: 2_000,
    heartbeatTimeoutMs: 2_000,
    reconnectBaseMs: 1,
    reconnectCapMs: 1,
    random: () => 0,
    onEvent: (event) => events.push(event),
  });
  let finished = false;
  const runResult = pairer.run({ pairFile, machineId: "sphere-machine-1" })
    .then((value) => ({ value }), (error) => ({ error }))
    .finally(() => { finished = true; });
  const first = await waitFor(() => FakeWebSocket.instances[0], "near-expiry socket");
  first.emit("open");
  const firstBind = await waitFor(() => first.sent.find((message) => message.type === "pair.bind"), "near-expiry bind");
  first.message({ version: 1, type: "pair.bound", requestId: firstBind.requestId });
  await waitFor(() => !fs.existsSync(pairFile), "near-expiry offer consumption");

  await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiresAtMs - Date.now() + 75)));
  assert.equal(finished, false);
  assert.deepEqual(readPairPresence(stateFile), { status: "paired" });

  first.emit("close");
  const second = await waitFor(() => FakeWebSocket.instances[1], "post-expiry reconnect socket");
  second.emit("open");
  const secondBind = await waitFor(() => second.sent.find((message) => message.type === "pair.bind"), "post-expiry rebind");
  second.message({ version: 1, type: "pair.bound", requestId: secondBind.requestId });
  await waitFor(() => events.some((event) => event.event === "pair.paired" && event.reconnected), "post-expiry rebound pair");
  assert.deepEqual(readPairPresence(stateFile), { status: "paired" });

  second.message({ version: 1, type: "pair.expired" });
  const outcome = await runResult;
  assert.match(outcome.error.message, /authorization expired/);
  assert.deepEqual(readPairPresence(stateFile), { status: "expired" });
});

test("RPC capacity and pending replay protection span reconnects without over-cap churn", async () => {
  FakeWebSocket.instances = [];
  const directory = temporaryDirectory("pair-global-rpc-cap");
  const pairFile = writeOffer(directory);
  const stateFile = path.join(directory, "presence.json");
  const controller = new AbortController();
  const resolvers = [];
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  const runtime = {
    seats: async () => {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      return await new Promise((resolve) => {
        resolvers.push(() => { active -= 1; resolve(null); });
      });
    },
    originate: async () => null,
    continue: async () => null,
    doctorStatus: async () => null,
  };
  const pairer = new OutboundPairer({
    runtime,
    WebSocketImpl: FakeWebSocket,
    pairStateFile: stateFile,
    reconnectBaseMs: 1,
    reconnectCapMs: 1,
    random: () => 0,
  });
  const runResult = pairer.run({ pairFile, machineId: "sphere-machine-1", signal: controller.signal });
  const first = await waitFor(() => FakeWebSocket.instances[0], "global-cap first socket");
  first.emit("open");
  const firstBind = await waitFor(() => first.sent.find((message) => message.type === "pair.bind"), "global-cap first bind");
  first.message({ version: 1, type: "pair.bound", requestId: firstBind.requestId });
  for (let index = 0; index < 16; index += 1) {
    first.message({ version: 1, type: "rpc.request", id: `pending-${index}`, method: "seats", params: {} });
  }
  await waitFor(() => calls === 16, "sixteen pairer-wide RPCs");

  for (let index = 0; index < 1_000; index += 1) {
    first.message({ version: 1, type: "rpc.request", id: `over-cap-${index}`, method: "seats", params: {} });
  }
  await waitFor(
    () => first.sent.some((message) => message.type === "rpc.error" && message.id === "over-cap-999"),
    "over-cap churn refusal",
  );
  assert.equal(calls, 16);

  first.emit("close");
  const second = await waitFor(() => FakeWebSocket.instances[1], "global-cap reconnect socket");
  second.emit("open");
  const secondBind = await waitFor(() => second.sent.find((message) => message.type === "pair.bind"), "global-cap reconnect bind");
  second.message({ version: 1, type: "pair.bound", requestId: secondBind.requestId });
  second.message({ version: 1, type: "rpc.request", id: "pending-0", method: "seats", params: {} });
  const third = await waitFor(() => FakeWebSocket.instances[2], "pending replay rejection reconnect");
  assert.equal(calls, 16);
  assert.equal(maxActive, 16);

  resolvers.shift()();
  await waitFor(() => active === 15, "one global RPC slot release");
  third.emit("open");
  const thirdBind = await waitFor(() => third.sent.find((message) => message.type === "pair.bind"), "post-replay reconnect bind");
  third.message({ version: 1, type: "pair.bound", requestId: thirdBind.requestId });
  third.message({ version: 1, type: "rpc.request", id: "over-cap-999", method: "seats", params: {} });
  await waitFor(() => calls === 17, "previously refused ID admission");
  assert.equal(maxActive, 16);

  controller.abort();
  assert.deepEqual(await runResult, { status: "unpaired" });
  for (const resolve of resolvers) resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(first.sent.some((message) => message.type === "rpc.result"), false);
  assert.equal(second.sent.some((message) => message.type === "rpc.result"), false);
  assert.equal(third.sent.some((message) => message.type === "rpc.result"), false);
});

test("a delayed bind frame from a closed socket cannot restore paired state", async () => {
  FakeWebSocket.instances = [];
  const directory = temporaryDirectory("pair-stale-close-frame");
  const pairFile = writeOffer(directory);
  const stateFile = path.join(directory, "presence.json");
  const controller = new AbortController();
  const events = [];
  const runtime = { seats: async () => null, originate: async () => null, continue: async () => null, doctorStatus: async () => null };
  const pairer = new OutboundPairer({ runtime, WebSocketImpl: FakeWebSocket, pairStateFile: stateFile, reconnectBaseMs: 1, reconnectCapMs: 1, random: () => 0, onEvent: (event) => events.push(event) });
  const runResult = pairer.run({ pairFile, machineId: "sphere-machine-1", signal: controller.signal });
  const first = await waitFor(() => FakeWebSocket.instances[0], "delayed-close socket");
  first.emit("open");
  const bind = await waitFor(() => first.sent.find((message) => message.type === "pair.bind"), "delayed-close bind");
  const delayed = delayedBlob({ version: 1, type: "pair.bound", requestId: bind.requestId });
  first.emit("message", delayed.blob);
  first.emit("close");
  await waitFor(() => FakeWebSocket.instances[1], "delayed-close reconnect");
  delayed.release();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(fs.existsSync(pairFile), true);
  assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).staleReason, "relay_connection_closed");
  assert.equal(events.some((event) => event.event === "pair.paired"), false);
  controller.abort();
  assert.deepEqual(await runResult, { status: "unpaired" });
});

test("a delayed bind frame from an aborted socket has no post-abort side effects", async () => {
  FakeWebSocket.instances = [];
  const directory = temporaryDirectory("pair-stale-abort-frame");
  const pairFile = writeOffer(directory);
  const stateFile = path.join(directory, "presence.json");
  const controller = new AbortController();
  const events = [];
  const runtime = { seats: async () => null, originate: async () => null, continue: async () => null, doctorStatus: async () => null };
  const pairer = new OutboundPairer({ runtime, WebSocketImpl: FakeWebSocket, pairStateFile: stateFile, onEvent: (event) => events.push(event) });
  const runResult = pairer.run({ pairFile, machineId: "sphere-machine-1", signal: controller.signal });
  const socket = await waitFor(() => FakeWebSocket.instances[0], "delayed-abort socket");
  socket.emit("open");
  const bind = await waitFor(() => socket.sent.find((message) => message.type === "pair.bind"), "delayed-abort bind");
  const delayed = delayedBlob({ version: 1, type: "pair.bound", requestId: bind.requestId });
  socket.emit("message", delayed.blob);
  controller.abort();
  assert.deepEqual(await runResult, { status: "unpaired" });
  delayed.release();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(fs.existsSync(pairFile), true);
  assert.deepEqual(readPairPresence(stateFile), { status: "unpaired" });
  assert.equal(events.some((event) => event.event === "pair.paired"), false);
});

test("a delayed RPC frame from a lost bound socket cannot start local work", async () => {
  FakeWebSocket.instances = [];
  const directory = temporaryDirectory("pair-stale-rpc-frame");
  const pairFile = writeOffer(directory);
  const stateFile = path.join(directory, "presence.json");
  const controller = new AbortController();
  let calls = 0;
  const runtime = {
    seats: async () => { calls += 1; return null; },
    originate: async () => null,
    continue: async () => null,
    doctorStatus: async () => null,
  };
  const pairer = new OutboundPairer({ runtime, WebSocketImpl: FakeWebSocket, pairStateFile: stateFile, reconnectBaseMs: 1, reconnectCapMs: 1, random: () => 0 });
  const runResult = pairer.run({ pairFile, machineId: "sphere-machine-1", signal: controller.signal });
  const first = await waitFor(() => FakeWebSocket.instances[0], "delayed-RPC socket");
  first.emit("open");
  const bind = await waitFor(() => first.sent.find((message) => message.type === "pair.bind"), "delayed-RPC bind");
  first.message({ version: 1, type: "pair.bound", requestId: bind.requestId });
  await waitFor(() => !fs.existsSync(pairFile), "delayed-RPC offer consumption");
  const delayed = delayedBlob({ version: 1, type: "rpc.request", id: "stale-rpc", method: "seats", params: {} });
  first.emit("message", delayed.blob);
  first.emit("close");
  await waitFor(() => FakeWebSocket.instances[1], "delayed-RPC reconnect");
  delayed.release();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(calls, 0);
  assert.equal(first.sent.some((message) => message.id === "stale-rpc"), false);
  controller.abort();
  assert.deepEqual(await runResult, { status: "unpaired" });
});

test("missed relay heartbeat marks presence stale and reconnects", async () => {
  FakeWebSocket.instances = [];
  const directory = temporaryDirectory("pair-heartbeat-timeout");
  const pairFile = writeOffer(directory);
  const stateFile = path.join(directory, "presence.json");
  const controller = new AbortController();
  const runtime = { seats: async () => null, originate: async () => null, continue: async () => null, doctorStatus: async () => null };
  const pairer = new OutboundPairer({
    runtime,
    WebSocketImpl: FakeWebSocket,
    pairStateFile: stateFile,
    leaseMs: 1_000,
    heartbeatTimeoutMs: 1_000,
    reconnectBaseMs: 1,
    reconnectCapMs: 1,
    random: () => 0,
  });
  const runResult = pairer.run({ pairFile, machineId: "sphere-machine-1", signal: controller.signal });
  const first = await waitFor(() => FakeWebSocket.instances[0], "heartbeat socket");
  first.emit("open");
  const bind = await waitFor(() => first.sent.find((message) => message.type === "pair.bind"), "heartbeat bind");
  first.message({ version: 1, type: "pair.bound", requestId: bind.requestId });
  const second = await waitFor(() => FakeWebSocket.instances[1], "heartbeat-timeout reconnect");
  assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).staleReason, "relay_heartbeat_timeout");
  controller.abort();
  assert.deepEqual(await runResult, { status: "unpaired" });
  assert.equal(second.closed, true);
});

test("Sphere revoke is handled while a local RPC remains in flight", async () => {
  FakeWebSocket.instances = [];
  const directory = temporaryDirectory("pair-revoke");
  const pairFile = writeOffer(directory);
  const stateFile = path.join(directory, "presence.json");
  let rpcStarted = false;
  let resolveRpc;
  const runtime = {
    seats: async () => {
      rpcStarted = true;
      return await new Promise((resolve) => { resolveRpc = resolve; });
    },
    originate: async () => null,
    continue: async () => null,
    doctorStatus: async () => null,
  };
  const pairer = new OutboundPairer({ runtime, WebSocketImpl: FakeWebSocket, pairStateFile: stateFile });
  const runResult = pairer.run({ pairFile, machineId: "sphere-machine-1" }).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  const socket = await waitFor(() => FakeWebSocket.instances[0], "revoke socket");
  socket.emit("open");
  const bind = await waitFor(() => socket.sent.find((message) => message.type === "pair.bind"), "revoke bind");
  socket.message({ version: 1, type: "pair.bound", requestId: bind.requestId });
  await waitFor(() => !fs.existsSync(pairFile), "revoke bind acknowledgement");
  socket.message({ version: 1, type: "rpc.request", id: "slow-rpc", method: "seats", params: {} });
  await waitFor(() => rpcStarted, "slow RPC start");
  socket.message({ version: 1, type: "pair.revoked" });
  const outcome = await runResult;
  assert.match(outcome.error.message, /authorization was revoked/);
  assert.deepEqual(readPairPresence(stateFile), { status: "unpaired" });
  resolveRpc({ seats: ["must-not-send-after-revoke"] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(socket.sent.some((message) => message.type === "rpc.result" && message.id === "slow-rpc"), false);
});

test("bind acknowledgement refuses to consume a replaced offer path", async () => {
  FakeWebSocket.instances = [];
  const directory = temporaryDirectory("pair-replaced-offer");
  const pairFile = writeOffer(directory);
  const originalFile = path.join(directory, "original-offer.json");
  const stateFile = path.join(directory, "presence.json");
  const runtime = { seats: async () => null, originate: async () => null, continue: async () => null, doctorStatus: async () => null };
  const pairer = new OutboundPairer({ runtime, WebSocketImpl: FakeWebSocket, pairStateFile: stateFile });
  const runResult = pairer.run({ pairFile, machineId: "sphere-machine-1" }).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  const socket = await waitFor(() => FakeWebSocket.instances[0], "replacement socket");
  socket.emit("open");
  const bind = await waitFor(() => socket.sent.find((message) => message.type === "pair.bind"), "replacement bind");
  fs.renameSync(pairFile, originalFile);
  writeOffer(directory, { pairToken: "different-one-shot-secret-1234" });
  socket.message({ version: 1, type: "pair.bound", requestId: bind.requestId });
  const outcome = await runResult;
  assert.match(outcome.error.message, /presence activation failed/);
  assert.equal(fs.existsSync(pairFile), true);
  assert.equal(fs.existsSync(originalFile), true);
  assert.equal(outcome.error.message.includes(PAIR_TOKEN), false);
});

test("abort before socket open never sends the one-shot pair offer", async () => {
  FakeWebSocket.instances = [];
  const directory = temporaryDirectory("pair-abort-before-open");
  const pairFile = writeOffer(directory);
  const stateFile = path.join(directory, "presence.json");
  const controller = new AbortController();
  const runtime = { seats: async () => null, originate: async () => null, continue: async () => null, doctorStatus: async () => null };
  const pairer = new OutboundPairer({ runtime, WebSocketImpl: FakeWebSocket, pairStateFile: stateFile });
  const runResult = pairer.run({ pairFile, machineId: "sphere-machine-1", signal: controller.signal });
  const socket = await waitFor(() => FakeWebSocket.instances[0], "aborted outbound socket");

  controller.abort();
  assert.deepEqual(await runResult, { status: "unpaired" });
  socket.emit("open");

  assert.deepEqual(socket.sent, []);
  assert.equal(fs.existsSync(pairFile), true);
  assert.deepEqual(readPairPresence(stateFile), { status: "unpaired" });
});

test("expired pair offers fail closed without exposing pair tokens", async () => {
  const directory = temporaryDirectory("pair-expired");
  const pairFile = writeOffer(directory, { expiresAt: "2020-01-01T00:00:00.000Z" });
  const stateFile = path.join(directory, "presence.json");
  const events = [];
  class MustNotConnect { constructor() { throw new Error("must not connect"); } }
  const pairer = new OutboundPairer({ runtime: {}, WebSocketImpl: MustNotConnect, pairStateFile: stateFile, onEvent: (event) => events.push(event) });
  await assert.rejects(pairer.run({ pairFile, machineId: "sphere-machine-1" }), /Pair offer has expired/);
  assert.deepEqual(readPairPresence(stateFile), { status: "expired" });
  assert.equal(fs.existsSync(pairFile), true);
  assert.equal(JSON.stringify(events).includes(PAIR_TOKEN), false);
});


test("turn-result validates exact correlation, terminal text, bounds and negotiated support", async () => {
  const params = { threadId: "thread", messageId: "message", turnCommandId: "command" };
  let result = { ...params, turnId: "turn", assistantMessageId: "assistant-message", instanceId: "codex", model: "model", effort: "high", state: "succeeded", outputText: "actual reply", internal: "must not escape" };
  const adapter = new LoopbackRuntimeAdapter({ allowedWorkspaces: ["/synthetic/bot-workspace"], client: {
    thread: async (id) => ({ thread: { id, worktreePath: "/synthetic/bot-workspace" } }),
    request: async (url, options) => {
      assert.equal(url, "/api/orchestration/turn-result");
      if (!options || options.method !== "POST") return { talkTurnResult: "v1" };
      assert.deepEqual(options.body, params);
      return result;
    } }, doctorImpl: async () => ({ ready: true }) });
  assert.deepEqual((await adapter.doctorStatus()).capabilities, { talkTurnResult: "v1", turnInterrupt: "turn-interrupt-v1", ...UNPINNED_CAPABILITIES, talkTurnProgress: "v1", talkAdoptedThreads: "v1" });
  assert.equal((await adapter.turnResult(params)).outputText, "actual reply");
  assert.equal((await adapter.turnResult(params)).assistantMessageId, "assistant-message");
  assert.equal("internal" in await adapter.turnResult(params), false);
  for (const mutation of [{ threadId: "foreign" }, { messageId: "old" }, { turnCommandId: "wrong" }, { turnId: null }, { assistantMessageId: null }, { assistantMessageId: undefined }, { assistantMessageId: "../foreign" }, { state: "pending", outputText: "stale" }, { outputText: "é".repeat(32768) }]) {
    const original = result;
    result = { ...result, ...mutation };
    await assert.rejects(adapter.turnResult(params), /Invalid correlated/);
    result = original;
  }
  for (const state of ["pending", "failed", "cancelled"]) {
    const original = result;
    result = { ...result, state, outputText: null };
    await assert.rejects(adapter.turnResult(params), /Invalid correlated/);
    result = { ...result, assistantMessageId: null };
    assert.equal((await adapter.turnResult(params)).assistantMessageId, null);
    result = original;
  }
  for (const invalid of [{}, { ...params, secret: "no" }, { ...params, messageId: "../other" }]) {
    await assert.rejects(adapter.turnResult(invalid));
  }
  const shim = new RemoteRpcShim(adapter);
  result = { ...result, threadId: "foreign" };
  assert.equal((await shim.handle({ version: 1, type: "rpc.request", id: "query", method: "turn-result", params })).type, "rpc.error");
});


// The pairer's bounded budget for ambiguous refusals (about 30 s at default backoff).
const AMBIGUOUS_DENIAL_LIMIT = 6;

// KRA-6929: Sphere answers a stale or competing registration of the same pair
// with a bare pair.unpaired (older relays) or pair.conflict. Neither is an
// authorization decision; the pairer reconnects without any RPC authority.
for (const frame of [{ type: "pair.unpaired" }, { type: "pair.conflict" }]) {
  test(`KRA-6929: ${frame.type} without a reason is retried, then the pair binds`, async (t) => {
    FakeWebSocket.instances = [];
    const directory = temporaryDirectory("pair-conflict");
    const pairFile = writeOffer(directory);
    const stateFile = path.join(directory, "presence.json");
    const controller = new AbortController();
    t.after(() => controller.abort());
    const pairer = new OutboundPairer({ runtime: {}, WebSocketImpl: FakeWebSocket, pairStateFile: stateFile, reconnectBaseMs: 5, reconnectCapMs: 10 });
    const run = pairer.run({ pairFile, machineId: "sphere-machine-1", signal: controller.signal }).then((value) => ({ value }), (error) => ({ error }));
    const first = await waitFor(() => FakeWebSocket.instances[0], "first socket");
    first.emit("open");
    await waitFor(() => first.sent.find((message) => message.type === "pair.bind"), "first bind");
    first.message({ version: 1, ...frame });
    const second = await waitFor(() => FakeWebSocket.instances[1], "retry socket");
    const presence = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal(presence.status, "unpaired");
    assert.equal(presence.staleReason, "relay_connection_closed");
    assert.equal(fs.existsSync(pairFile), true, "the offer is not consumed by a refused bind");
    second.emit("open");
    const bind = await waitFor(() => second.sent.find((message) => message.type === "pair.bind"), "retry bind");
    assert.equal(bind.pairToken, PAIR_TOKEN);
    second.message({ version: 1, type: "pair.bound", requestId: bind.requestId });
    await waitFor(() => readPairPresence(stateFile).status === "paired", "paired after retry");
    controller.abort();
    assert.deepEqual((await run).value, { status: "unpaired" });
  });
}

test("KRA-6929: repeated bare pair.unpaired without a bind ends as a denial", async () => {
  FakeWebSocket.instances = [];
  const directory = temporaryDirectory("pair-denied-bounded");
  const pairFile = writeOffer(directory);
  const stateFile = path.join(directory, "presence.json");
  const pairer = new OutboundPairer({ runtime: {}, WebSocketImpl: FakeWebSocket, pairStateFile: stateFile, reconnectBaseMs: 1, reconnectCapMs: 2 });
  const run = pairer.run({ pairFile, machineId: "sphere-machine-1" }).then((value) => ({ value }), (error) => ({ error }));
  for (let index = 0; index < AMBIGUOUS_DENIAL_LIMIT; index += 1) {
    const socket = await waitFor(() => FakeWebSocket.instances[index], `socket ${index}`);
    socket.emit("open");
    await waitFor(() => socket.sent.find((message) => message.type === "pair.bind"), `bind ${index}`);
    socket.message({ version: 1, type: "pair.unpaired" });
  }
  const outcome = await run;
  assert.match(outcome.error.message, /authorization was denied/);
  assert.equal(FakeWebSocket.instances.length, AMBIGUOUS_DENIAL_LIMIT);
  assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).staleReason, "authorization_denied");
});

test("KRA-6929: an explicit denial still ends at once", async () => {
  FakeWebSocket.instances = [];
  const directory = temporaryDirectory("pair-denied-explicit");
  const pairFile = writeOffer(directory);
  const stateFile = path.join(directory, "presence.json");
  const pairer = new OutboundPairer({ runtime: {}, WebSocketImpl: FakeWebSocket, pairStateFile: stateFile, reconnectBaseMs: 5, reconnectCapMs: 10 });
  const run = pairer.run({ pairFile, machineId: "sphere-machine-1" }).then((value) => ({ value }), (error) => ({ error }));
  const socket = await waitFor(() => FakeWebSocket.instances[0], "socket");
  socket.emit("open");
  await waitFor(() => socket.sent.find((message) => message.type === "pair.bind"), "bind");
  socket.message({ version: 1, type: "pair.unpaired", reasonCode: "authorization_denied" });
  assert.match((await run).error.message, /authorization was denied/);
  assert.equal(FakeWebSocket.instances.length, 1);
});

// Jack #1021: a failed turn carries why (T3 keeps it only in session.lastError).
test("failed turn-result carries the session's last error, redacted, first line only", async () => {
  const params = { threadId: "thread", messageId: "message", turnCommandId: "command" };
  const base = { ...params, turnId: "turn", assistantMessageId: null, instanceId: "claudeAgent", model: "claude-opus", effort: "high", outputText: null };
  let state = "failed";
  let lastError = "Claude usage limit reached. Send the message again once the limit resets.\nstack: /Users/someone/x";
  let threadReads = 0;
  const adapter = new LoopbackRuntimeAdapter({ allowedWorkspaces: ["/synthetic/bot-workspace"], client: {
    request: async () => ({ ...base, state }),
    thread: async (id) => { threadReads += 1; assert.equal(id, "thread"); return { thread: { id, worktreePath: "/synthetic/bot-workspace", session: { status: "error", lastError } } }; }
  }, doctorImpl: async () => ({ ready: true }) });
  assert.equal((await adapter.turnResult(params)).failureDetail, "Claude usage limit reached. Send the message again once the limit resets.");
  lastError = "Codex failed: Authorization: Bearer sk-SECRETSECRETSECRET for a@b.example at /Users/someone/project token=abc";
  const redacted = (await adapter.turnResult(params)).failureDetail;
  for (const secret of ["sk-SECRET", "a@b.example", "/Users/someone", "abc"]) assert.equal(redacted.includes(secret), false, secret);
  lastError = "x".repeat(900);
  assert.ok((await adapter.turnResult(params)).failureDetail.length <= 200);
  lastError = null;
  assert.equal("failureDetail" in await adapter.turnResult(params), false);
  state = "succeeded";
  await assert.rejects(adapter.turnResult(params), /Invalid correlated/); // succeeded still needs output
  assert.equal(threadReads, 6, "reuses non-empty prefetched lastError; re-reads when lastError is empty");
  state = "failed";
  // KRA-10940: when T3 thread lookup fails, turn-result fails closed rather than returning an unverified thread.
  const broken = new LoopbackRuntimeAdapter({ allowedWorkspaces: ["/synthetic/bot-workspace"], client: { request: async () => ({ ...base, state: "failed" }), thread: async () => { throw new Error("T3 down"); } }, doctorImpl: async () => ({ ready: true }) });
  await assert.rejects(broken.turnResult(params), /T3 down/);
});

// Review P1 (17 Oct): one shared vector set with Jack (api/tests/fixtures/redaction_vectors.json).
test("redactFailureLine rejects unsupported C0/C1 controls before recognizing keys", async () => {
  const { redactFailureLine } = await import("../src/outbound-pairer.mjs");
  for (let code = 0; code <= 0x9f; code++) {
    if (code > 0x1f && code < 0x7f || [9, 10, 13, 0x85].includes(code)) continue;
    const control = String.fromCharCode(code);
    for (const text of [`Error: Cookie${control}: sid=FAKE_SECRET_SESSION_0001`,
      `Error: {"coo${control}kie":"FAKE_SECRET_SESSION_0001"}`]) {
      assert.equal(redactFailureLine(text), null, `control U+${code.toString(16)}`);
    }
  }
  assert.equal(redactFailureLine("Error:\tCookie\t: sid=FAKE_SECRET_SESSION_0001"), "Error: Cookie : [redacted]");
});

test("redactFailureLine removes every shared secret shape and keeps limit text", async () => {
  const { redactFailureLine } = await import("../src/outbound-pairer.mjs");
  const vectors = JSON.parse(fs.readFileSync(new URL("./fixtures/redaction_vectors.json", import.meta.url), "utf8"));
  for (const secret of vectors.secrets) {
    const out = redactFailureLine(secret);
    assert.equal(/SECRET/.test(out ?? ""), false, `${JSON.stringify(secret)} -> ${out}`);
    assert.equal(/\u001b/.test(out ?? ""), false);
  }
  for (const text of vectors.unchanged) assert.equal(redactFailureLine(text), text);
});

// B3: exercise the real wire projection, not only the redaction helper.
test("failed turn-result never exports any shared credential shape", async (t) => {
  const params = { threadId: "thread", messageId: "message", turnCommandId: "command" };
  const base = { ...params, state: "failed", turnId: "turn", assistantMessageId: null,
    instanceId: "claudeAgent", model: "fixture", effort: "high", outputText: null };
  const vectors = JSON.parse(fs.readFileSync(new URL("./fixtures/redaction_vectors.json", import.meta.url), "utf8"));
  for (const [index, lastError] of vectors.secrets.entries()) {
    await t.test(`shared credential vector ${index + 1}`, async () => {
      const adapter = new LoopbackRuntimeAdapter({ allowedWorkspaces: ["/synthetic/bot-workspace"], client: {
        request: async () => base,
        thread: async () => ({ thread: { id: "thread", worktreePath: "/synthetic/bot-workspace", session: { lastError } } })
      } });
      const result = await adapter.turnResult(params);
      assert.equal(JSON.stringify(result).includes("SECRET"), false, lastError);
    });
  }
});

// Cross-language first-line contract covers CR/LF/CRLF, LS, PS and NEL.
test("failed turn-result selects the first nonempty line across all line boundaries", async () => {
  const params = { threadId: "thread", messageId: "message", turnCommandId: "command" };
  const vectors = JSON.parse(fs.readFileSync(new URL("./fixtures/redaction_vectors.json", import.meta.url), "utf8"));
  for (const { input: lastError, expected } of vectors.lines) {
    const adapter = new LoopbackRuntimeAdapter({ allowedWorkspaces: ["/synthetic/bot-workspace"], client: {
      request: async () => ({ ...params, state: "failed", turnId: "turn", assistantMessageId: null,
        instanceId: "claudeAgent", model: "fixture", effort: "high", outputText: null }),
      thread: async () => ({ thread: { id: "thread", worktreePath: "/synthetic/bot-workspace", session: { lastError } } })
    } });
    assert.equal((await adapter.turnResult(params)).failureDetail, expected, JSON.stringify(lastError));
  }
});

// B3 #55: the unchanged RPC probe, with a literal TAB inside each credential key.
test("key-interior TAB credentials never cross helper or RPC publication", async () => {
  const { redactFailureLine } = await import("../src/outbound-pairer.mjs");
  const marker = "FAKE_B3_SECRET_314";
  const params = { threadId: "b3-thread", messageId: "b3-message", turnCommandId: "b3-command" };
  for (const key of ["coo\tkie", "authori\tzation", "pass\tword", "client_secre\tt"]) {
    const raw = `Error: {"${key}":"${marker}"}`;
    assert.equal(redactFailureLine(raw), null);
    const adapter = new LoopbackRuntimeAdapter({ allowedWorkspaces: ["/synthetic/bot-workspace"], client: {
      request: async () => ({ ...params, state: "failed", turnId: "b3-turn",
        assistantMessageId: null, instanceId: "fixture", model: "fixture", effort: "high",
        outputText: null, failureDetail: marker, internalDiagnostic: marker }),
      thread: async () => ({ thread: { id: params.threadId, worktreePath: "/synthetic/bot-workspace", session: { lastError: raw } } })
    } });
    const out = await new RemoteRpcShim(adapter).handle({ version: 1, type: "rpc.request",
      id: "b3-probe", method: "turn-result", params });
    assert.equal(out.type, "rpc.result");
    assert.equal(Object.hasOwn(out.result, "failureDetail"), false);
    assert.equal(Object.hasOwn(out.result, "internalDiagnostic"), false);
    assert.equal(JSON.stringify(out).includes(marker), false);
  }
});

test("credential key whitespace is refused at every interior position", async () => {
  const { redactFailureLine } = await import("../src/outbound-pairer.mjs");
  const marker = "FAKE_B3_SECRET_314";
  for (const key of ["authorization", "cookie", "password", "passwd", "pwd", "client_secret",
    "api_key", "access_token", "private_key", "credentials"]) {
    for (let at = 1; at < key.length; at++) {
      for (const gap of ["\t", " ", " \t "]) {
        const raw = `Error: {"${key.slice(0, at)}${gap}${key.slice(at)}":"${marker}"}`;
        assert.equal(redactFailureLine(raw), null, `${key} interior ${at}`);
      }
    }
  }
});

test("ordinary TAB word and delimiter whitespace stays supported", async () => {
  const { redactFailureLine } = await import("../src/outbound-pairer.mjs");
  const params = { threadId: "thread", messageId: "message", turnCommandId: "command" };
  for (const [raw, expected] of [
    ["Error:\ttemporary\tfailure", "Error: temporary failure"],
    ["Error: provider\tfailed: unavailable", "Error: provider failed: unavailable"],
    ["Error:\tCookie\t: FAKE_B3_SECRET_314", "Error: Cookie : [redacted]"],
    ['Error: {"status"\t:\t"unavailable"}', 'Error: {"status" : "unavailable"}'],
    ["Claude usage limit reached.", "Claude usage limit reached."],
  ]) {
    assert.equal(redactFailureLine(raw), expected);
    const adapter = new LoopbackRuntimeAdapter({ allowedWorkspaces: ["/synthetic/bot-workspace"], client: {
      request: async () => ({ ...params, state: "failed", turnId: "turn", assistantMessageId: null,
        instanceId: "fixture", model: "fixture", effort: "high", outputText: null }),
      thread: async () => ({ thread: { id: params.threadId, worktreePath: "/synthetic/bot-workspace", session: { lastError: raw } } })
    } });
    const out = await new RemoteRpcShim(adapter).handle({ version: 1, type: "rpc.request",
      id: "tab-control", method: "turn-result", params });
    assert.equal(out.type, "rpc.result");
    assert.equal(out.result.failureDetail, expected);
  }
});


test("escaped diagnostics fail closed even at final RPC publication", async () => {
  const { redactFailureLine } = await import("../src/outbound-pairer.mjs");
  const vectors = JSON.parse(fs.readFileSync(new URL("./fixtures/redaction_vectors.json", import.meta.url), "utf8"));
  const params = { threadId: "thread", messageId: "message", turnCommandId: "command" };
  const splitKeys = ["coo\tkie", "authori\tzation", "pass\tword", "client_secre\tt"];
  const splitDiagnostics = splitKeys.flatMap((key) => [key, key.replace(/\t/g, " ")]
    .map((spelling) => `Error: {"${spelling}":"FAKE_B3_SECRET_314"}`));
  for (const raw of [...vectors.unsupportedEncodings, ...splitDiagnostics]) {
    assert.equal(redactFailureLine(raw), null);
    const adapter = new LoopbackRuntimeAdapter({ allowedWorkspaces: ["/synthetic/bot-workspace"], client: {
      request: async () => ({ ...params, state: "failed", turnId: "turn", assistantMessageId: null,
        instanceId: "claudeAgent", model: "fixture", effort: "high", outputText: null }),
      thread: async () => ({ thread: { id: "thread", worktreePath: "/synthetic/bot-workspace" } })
    } });
    // A helper regression must not bypass the final turn-result publication guard.
    adapter.sessionFailureDetail = async () => raw;
    const out = await new RemoteRpcShim(adapter).handle({ version: 1, type: "rpc.request", id: "encoded", method: "turn-result", params });
    assert.equal(out.type, "rpc.result");
    assert.equal(Object.hasOwn(out.result, "failureDetail"), false);
    assert.equal(JSON.stringify(out).includes("SECRET"), false);
  }
});

// KRA-7389 root cause: the same shared hostile key matrix as Agent Jack's API and
// web (whitespace_key_vectors.json, byte-identical copy), at the real RPC wire and
// at the final publication guard. Ordinary prose and literal redaction stay useful.
test("shared whitespace/quote key matrix never crosses helper or RPC publication", async () => {
  const { redactFailureLine } = await import("../src/outbound-pairer.mjs");
  const vectors = JSON.parse(fs.readFileSync(new URL("./fixtures/whitespace_key_vectors.json", import.meta.url), "utf8"));
  assert.ok(vectors.length >= 2000);
  const params = { threadId: "thread", messageId: "message", turnCommandId: "command" };
  const failed = { ...params, state: "failed", turnId: "turn", assistantMessageId: null,
    instanceId: "claudeAgent", model: "fixture", effort: "high", outputText: null };
  const disclosures = [];
  for (const raw of vectors) {
    if (redactFailureLine(raw) !== null) disclosures.push(["helper", raw]);
    for (const final of [false, true]) {
      const adapter = new LoopbackRuntimeAdapter({ allowedWorkspaces: ["/synthetic/bot-workspace"], client: { request: async () => failed,
        thread: async () => ({ thread: { id: "thread", worktreePath: "/synthetic/bot-workspace", session: { lastError: raw } } }) } });
      if (final) adapter.sessionFailureDetail = async () => raw;
      const out = await new RemoteRpcShim(adapter).handle({ version: 1, type: "rpc.request", id: "matrix", method: "turn-result", params });
      assert.equal(out.type, "rpc.result");
      if (JSON.stringify(out).includes("SECRET") || Object.hasOwn(out.result, "failureDetail")) disclosures.push([final ? "final" : "rpc", raw]);
    }
  }
  assert.deepEqual(disclosures, []);
  for (const [raw, expected] of [
    ["Error: provider failed: unavailable", "Error: provider failed: unavailable"],
    ["Error: process failed token=FAKE_B3_SECRET_314", "Error: process failed token=[redacted]"],
    ["Error: cookie = FAKE_B3_SECRET_314", "Error: cookie = [redacted]"],
    ['Error: api_key : "FAKE_B3_SECRET_314"', "Error: api_key : [redacted]"],
    ["Error: invalid api key", "Error: invalid api key"],
  ]) assert.equal(redactFailureLine(raw), expected);
});

test("oversized or adversarial lastError is refused or scanned in bounded time", async () => {
  const { redactFailureLine, MAX_RAW_DIAGNOSTIC } = await import("../src/outbound-pairer.mjs");
  for (const raw of [
    "Error: " + "a".repeat(40_000) + " token=FAKE_B3_SECRET_314",
    "Error: " + "word ".repeat(MAX_RAW_DIAGNOSTIC / 5 - 2),
    "Error: " + "token".repeat(MAX_RAW_DIAGNOSTIC / 5 - 2),
    "Error: " + "a.".repeat(MAX_RAW_DIAGNOSTIC / 2 - 6) + "=x",
  ]) {
    const started = performance.now();
    const out = redactFailureLine(raw);
    assert.ok(performance.now() - started < 100, `slow scan for ${raw.length} chars`);
    assert.ok(out === null || !out.includes("SECRET"));
    if (raw.length > MAX_RAW_DIAGNOSTIC) assert.equal(out, null);
  }
  for (const ws of ["\t", "\v", "\f", " ", "\u00a0", "\u1680", "\u2003", "\u2028", "\u202f", "\u3000", "\ufeff", "\n", "\u0085"])
    assert.equal(redactFailureLine(`Error: {"status${ws}name":"unavailable"}`), null, JSON.stringify(ws));
  assert.equal(redactFailureLine('Error: {"status"\t:\t"unavailable"}'), 'Error: {"status" : "unavailable"}');
});

// B3 816c P3-1 / grammar B5: no key-length limit; a long literal key is redacted like Jack.
test("long literal keys are redacted at any length, connector-led keys refused", async () => {
  const { redactFailureLine } = await import("../src/outbound-pairer.mjs");
  for (const n of [63, 64, 65, 500])
    assert.equal(redactFailureLine(`Error: provider failed: ${"a".repeat(n)}token=FAKE_B3_SECRET_991`), "Error: provider failed: [redacted][redacted]", String(n));
  assert.equal(redactFailureLine(`Error: _${"a".repeat(500)}token=FAKE_B3_SECRET_991`), null);
});

test("shared prose controls (contractions, possessives, quoted values) keep failureDetail", async () => {
  const { redactFailureLine } = await import("../src/outbound-pairer.mjs");
  const controls = JSON.parse(fs.readFileSync(new URL("./fixtures/diagnostic_key_controls.json", import.meta.url), "utf8"));
  const params = { threadId: "thread", messageId: "message", turnCommandId: "command" };
  for (const raw of controls) {
    const expected = raw.split(/[\s\u0085]+/).join(" ");
    assert.equal(redactFailureLine(raw), expected, JSON.stringify(raw));
    const adapter = new LoopbackRuntimeAdapter({ allowedWorkspaces: ["/synthetic/bot-workspace"], client: { request: async () => ({ ...params, state: "failed", turnId: "turn",
      assistantMessageId: null, instanceId: "claudeAgent", model: "fixture", effort: "high", outputText: null }),
      thread: async () => ({ thread: { id: "thread", worktreePath: "/synthetic/bot-workspace", session: { lastError: raw } } }) } });
    const out = await new RemoteRpcShim(adapter).handle({ version: 1, type: "rpc.request", id: "control", method: "turn-result", params });
    assert.equal(out.result.failureDetail, expected, JSON.stringify(raw));
  }
});

test("native-V2 turnResult and threadEvents reuse cached project roots, avoid double thread reads, and coalesce identical polls", async () => {
  const threadId = "a26c1756-21e5-41c2-b84c-647179eaab40";
  const projectId = "8d244755-0634-4c92-bf3c-2823625bc1f5";
  const messageId = "b21f4857-e142-5acc-ad21-ce5e0a2712f1";
  const turnCommandId = "cmd-fast-path-1";
  const directory = temporaryDirectory("pair-fast-path-events");
  let shellCalls = 0;
  let threadDetailCalls = 0;
  let threadCalls = 0;
  const v2Detail = {
    snapshotSequence: 10,
    projection: {
      thread: {
        id: threadId,
        projectId,
        title: "Fast path thread",
        worktreePath: null,
        runtimeMode: "full-access",
        interactionMode: "default",
        modelSelection: { provider: "antigravity", instanceId: "antigravity", model: "gemini-4-neon" },
        createdAt: "2026-11-29T20:00:00.000Z",
        updatedAt: "2026-11-29T20:01:00.000Z",
      },
      runs: [
        {
          id: "run:thread:a26c1756-21e5-41c2-b84c-647179eaab40:ordinal:1",
          ordinal: 1,
          status: "running",
          userMessageId: messageId,
          providerInstanceId: "antigravity",
          modelSelection: { provider: "antigravity", instanceId: "antigravity", model: "gemini-4-neon" },
        },
      ],
      messages: [
        { id: messageId, role: "user", text: "hi", createdAt: "2026-11-29T20:00:01.000Z" },
      ],
      turnItems: [],
      checkpoints: [],
      runtimeRequests: [],
    },
  };
  const client = {
    turnResultSource: "native-v2",
    protocol: async () => 2,
    talkCapabilities: async () => ({ talkTurnResult: "v1" }),
    shell: async () => {
      shellCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return {
        projects: [{ id: projectId, workspaceRoot: "/synthetic/bot-workspace" }],
        threads: [],
      };
    },
    request: async (pathname) => {
      assert.equal(pathname, `/api/orchestration/threads/${threadId}`);
      threadDetailCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return v2Detail;
    },
    thread: async (id) => {
      assert.equal(id, threadId);
      threadCalls += 1;
      return {
        thread: {
          id: threadId,
          projectId,
          worktreePath: null,
          messages: [{ id: messageId, role: "user", text: "hi", createdAt: "2026-11-29T20:00:01.000Z" }],
          activities: [],
          checkpoints: [],
          session: { status: "running" },
        },
      };
    },
  };
  const adapter = new LoopbackRuntimeAdapter({
    client,
    allowedWorkspaces: ["/synthetic/bot-workspace"],
    threadEventsDirectory: directory,
  });

  // 1. Three concurrent identical turn-result polls coalesce into ONE thread read + ONE shell read.
  const tuple = { threadId, messageId, turnCommandId };
  const [a, b, c] = await Promise.all([
    adapter.turnResult(tuple),
    adapter.turnResult(tuple),
    adapter.turnResult(tuple),
  ]);
  assert.equal(a.state, "pending");
  assert.equal(b.state, "pending");
  assert.equal(c.state, "pending");
  assert.equal(shellCalls, 1, "concurrent polls must share a single shell read");
  assert.equal(threadDetailCalls, 1, "concurrent identical turn-result polls must coalesce into one V2 thread detail read");
  assert.equal(threadCalls, 0, "native-V2 fast path must not invoke client.thread separately");

  // 2. Subsequent sequential turn-result poll reuses cached project root (0 extra shell calls) and 1 thread read.
  const second = await adapter.turnResult(tuple);
  assert.equal(second.state, "pending");
  assert.equal(shellCalls, 1, "project root cache must avoid repeat shell reads");
  assert.equal(threadDetailCalls, 2, "sequential poll does one single thread detail read, never two");

  // 3. threadEvents reuses cached project root (0 extra shell calls) and prefetched thread response (1 client.thread read, not 2).
  const page = await adapter.threadEvents({ threadId });
  assert.equal(page.threadId, threadId);
  assert.equal(shellCalls, 1, "threadEvents must reuse cached project root");
  assert.equal(threadCalls, 1, "threadEvents must not re-fetch client.thread after scope check");

  // 4. Disallowed workspace still fails closed even after project root cache is warm.
  const restricted = new LoopbackRuntimeAdapter({
    client,
    allowedWorkspaces: ["/synthetic/other-workspace"],
    threadEventsDirectory: directory,
  });
  await assert.rejects(restricted.turnResult(tuple), /not allowed|scope|workspace|outside|refused/i);
});

test("scopedThreadWorkspaces avoids repeat client.thread reads on threadArtifact, custom threadEvents, and harnessTrajectory while failing closed on out-of-scope and revoked adoptions", async (t) => {
  const { createHash } = await import("node:crypto");
  const { recordThreadEvents } = await import("../src/thread-events.mjs");
  const { REMOTE_WORKSPACE_REFUSAL } = await import("../src/local-talk-workspace.mjs");

  const home = fs.realpathSync(temporaryDirectory("scope-cache-home"));
  const eventsDir = temporaryDirectory("scope-cache-events");
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(eventsDir, { recursive: true, force: true });
  });
  const allowedWorkspace = path.join(home, "allowed-ws");
  const adoptedWorkspace = path.join(home, "adopted-ws");
  const privateWorkspace = path.join(home, "private-ws");
  fs.mkdirSync(allowedWorkspace, { recursive: true });
  fs.mkdirSync(adoptedWorkspace, { recursive: true });
  fs.mkdirSync(privateWorkspace, { recursive: true });

  const allowedThread = "11111111-1111-4111-8111-111111111111";
  const adoptedThread = "22222222-2222-4222-8222-222222222222";
  const privateThread = "33333333-3333-4333-8333-333333333333";
  const originatedThread = "44444444-4444-4444-8444-444444444444";

  const adoptedFile = path.join(home, "adopted-threads.json");
  fs.writeFileSync(
    adoptedFile,
    JSON.stringify({ version: 1, threads: { [adoptedThread]: { workspace: adoptedWorkspace } } }),
    { mode: 0o600 },
  );
  fs.chmodSync(adoptedFile, 0o600);

  const payload = Buffer.from("0123456789abcdef");
  const sha = createHash("sha256").update(payload).digest("hex");
  const when = "2026-12-10T10:00:00.000Z";
  for (const tid of [allowedThread, adoptedThread, privateThread, originatedThread]) {
    recordThreadEvents(tid, [{
      eventId: "file:art-1",
      kind: "artifact",
      occurredAt: when,
      payload: {
        name: "out.bin",
        mediaType: "application/octet-stream",
        contentBase64: payload.toString("base64"),
        sha256: sha,
      },
    }], { directory: eventsDir, state: "ready" });
  }

  const threads = {
    [allowedThread]: { id: allowedThread, projectId: "p-allowed", worktreePath: allowedWorkspace },
    [adoptedThread]: { id: adoptedThread, projectId: "p-adopted", worktreePath: adoptedWorkspace },
    [privateThread]: { id: privateThread, projectId: "p-private", worktreePath: privateWorkspace },
    [originatedThread]: { id: originatedThread, projectId: "p-allowed", worktreePath: allowedWorkspace },
  };
  const threadCalls = [];
  const customEventsCalls = [];
  const client = {
    thread: async (id) => {
      threadCalls.push(id);
      return { thread: threads[id] };
    },
    snapshot: async () => ({
      projects: [
        { id: "p-allowed", workspaceRoot: allowedWorkspace },
        { id: "p-adopted", workspaceRoot: adoptedWorkspace },
        { id: "p-private", workspaceRoot: privateWorkspace },
      ],
      threads: Object.values(threads),
    }),
  };

  const adapter = new LoopbackRuntimeAdapter({
    client,
    workspaceHome: home,
    allowedWorkspaces: [allowedWorkspace],
    adoptedThreadsFile: adoptedFile,
    threadEventsDirectory: eventsDir,
    prepareTalkWorkspaceImpl: async () => false,
    observeImpl: async () => ({
      projects: [
        { id: "p-allowed", workspaceRoot: allowedWorkspace },
        { id: "p-adopted", workspaceRoot: adoptedWorkspace },
        { id: "p-private", workspaceRoot: privateWorkspace },
      ],
      threads: [threads[allowedThread], threads[adoptedThread], threads[privateThread]],
      activeTurns: [],
    }),
    originateImpl: async () => ({ threadId: originatedThread, projectId: "p-allowed", messageId: "m-o", turnCommandId: "c-o" }),
    threadEventsImpl: async (_client, params) => {
      customEventsCalls.push(params.threadId);
      return { threadId: params.threadId, afterSequence: params.afterSequence ?? 0, events: [], nextSequence: 0, hasMore: false };
    },
  });

  // 1. seats() populates scopedThreadWorkspaces for allowed + adopted threads, never private threads.
  await adapter.seats();
  assert.equal(adapter.scopedThreadWorkspaces.has(allowedThread), true);
  assert.equal(adapter.scopedThreadWorkspaces.has(adoptedThread), true);
  assert.equal(adapter.scopedThreadWorkspaces.has(privateThread), false);
  assert.equal(threadCalls.length, 0);

  // 2. Repeated threadArtifact chunks + custom threadEvents + harnessTrajectory do ZERO client.thread() reads.
  const chunk1 = await adapter.threadArtifact({ threadId: allowedThread, eventId: "file:art-1", offset: 0, limit: 8 });
  const chunk2 = await adapter.threadArtifact({ threadId: allowedThread, eventId: "file:art-1", offset: 8, limit: 8 });
  assert.equal(Buffer.concat([Buffer.from(chunk1.contentBase64, "base64"), Buffer.from(chunk2.contentBase64, "base64")]).toString(), "0123456789abcdef");
  await adapter.threadEvents({ threadId: allowedThread });
  await adapter.threadEvents({ threadId: allowedThread, afterSequence: 1 });
  await adapter.harnessTrajectory({ threadId: allowedThread });
  assert.equal(threadCalls.length, 0, "cached in-scope thread must perform 0 client.thread() calls");
  assert.deepEqual(customEventsCalls, [allowedThread, allowedThread]);

  // 3. originate() also populates scopedThreadWorkspaces so immediate threadArtifact / threadEvents need 0 thread reads.
  await adapter.originate({ workspace: allowedWorkspace, title: "Orig", message: "hello", runtimeMode: "full-access" });
  assert.equal(adapter.scopedThreadWorkspaces.has(originatedThread), true);
  await adapter.threadArtifact({ threadId: originatedThread, eventId: "file:art-1" });
  await adapter.threadEvents({ threadId: originatedThread });
  assert.equal(threadCalls.length, 0, "originated thread must perform 0 client.thread() calls on artifact/events");

  // 4. Uncached private thread still checks live scope and fails closed with REMOTE_WORKSPACE_REFUSAL.
  await assert.rejects(() => adapter.threadArtifact({ threadId: privateThread, eventId: "file:art-1" }), new RegExp(REMOTE_WORKSPACE_REFUSAL));
  await assert.rejects(() => adapter.threadEvents({ threadId: privateThread }), new RegExp(REMOTE_WORKSPACE_REFUSAL));
  assert.equal(adapter.scopedThreadWorkspaces.has(privateThread), false);
  assert.deepEqual(threadCalls, [privateThread, privateThread]);

  // 5. Revoking adoption immediately refuses cached threadArtifact & threadEvents and evicts the cache entry.
  await adapter.threadArtifact({ threadId: adoptedThread, eventId: "file:art-1" });
  assert.equal(threadCalls.length, 2, "valid adopted thread hit cache with 0 extra thread() calls");
  fs.writeFileSync(adoptedFile, JSON.stringify({ version: 1, threads: {} }), { mode: 0o600 });
  await assert.rejects(() => adapter.threadArtifact({ threadId: adoptedThread, eventId: "file:art-1" }), new RegExp(REMOTE_WORKSPACE_REFUSAL));
  assert.equal(adapter.scopedThreadWorkspaces.has(adoptedThread), false);
  await assert.rejects(() => adapter.threadEvents({ threadId: adoptedThread }), new RegExp(REMOTE_WORKSPACE_REFUSAL));

  // 6. Cache stays strictly bounded to 2048 entries.
  for (let i = 0; i < 2100; i += 1) {
    adapter.rememberScopedThreadWorkspace(`thread-bound-${i}`, allowedWorkspace);
  }
  assert.equal(adapter.scopedThreadWorkspaces.size, 2048);
  assert.equal(adapter.scopedThreadWorkspaces.has("thread-bound-0"), false);
  assert.equal(adapter.scopedThreadWorkspaces.has("thread-bound-2099"), true);
});

test("waitForAntigravityWarmup defaults to 500ms polling and avoids redundant full-thread fetches on native-V2", async () => {
  const threadId = "55555555-5555-4555-8555-555555555555";
  const messageId = "m-warm-v2";
  const turnCommandId = "c-warm-v2";

  // 1. Default poll interval is >= 500ms (never sub-500ms polling against large threads).
  const defaultAdapter = new LoopbackRuntimeAdapter({ client: {} });
  assert.equal(defaultAdapter.antigravityWarmupPollMs, 500);

  // 2. Native-V2 with shell(): polls lightweight shell while running (0 full-thread reads),
  //    then reads full thread detail ONCE when idle and verifies fresh receipt with 0 client.thread() calls!
  let shellPolls = 0;
  let detailReads = 0;
  let threadReads = 0;
  const v2Detail = {
    snapshotSequence: 42,
    projection: {
      thread: {
        id: threadId,
        projectId: "proj-1",
        title: "Large AG thread",
        worktreePath: "/synthetic/bot-workspace",
        runtimeMode: "full-access",
        interactionMode: "default",
        modelSelection: { provider: "antigravity", instanceId: "antigravity", model: "gemini-4-neon" },
        createdAt: "2026-12-10T10:00:00.000Z",
        updatedAt: "2026-12-10T10:00:05.000Z",
      },
      runs: [
        {
          id: `run:thread:${threadId}:ordinal:1`,
          ordinal: 1,
          status: "completed",
          userMessageId: messageId,
          providerInstanceId: "antigravity",
          freshContext: true,
          modelSelection: { provider: "antigravity", instanceId: "antigravity", model: "gemini-4-neon" },
        },
      ],
      messages: [
        { id: messageId, role: "user", runId: `run:thread:${threadId}:ordinal:1`, text: "warmup", createdAt: "2026-12-10T10:00:01.000Z" },
        { id: "asst-warm-1", role: "assistant", runId: `run:thread:${threadId}:ordinal:1`, text: "READY", streaming: false, createdAt: "2026-12-10T10:00:04.000Z" },
      ],
      providerThreads: [{ providerInstanceId: "antigravity", status: "idle", pendingBackgroundTasks: [] }],
      turnItems: [],
      runtimeRequests: [],
    },
  };

  const clientWithShell = {
    turnResultSource: "native-v2",
    protocol: async () => 2,
    talkCapabilities: async () => ({ talkTurnResult: "v1", talkFreshProviderContext: "v1", talkFreshProviderContextProviders: ["antigravity"] }),
    shell: async () => {
      shellPolls += 1;
      const stillRunning = shellPolls < 3;
      return {
        projects: [{ id: "proj-1", workspaceRoot: "/synthetic/bot-workspace" }],
        threads: [{
          id: threadId,
          session: stillRunning
            ? { status: "running", activeTurnId: `run:thread:${threadId}:ordinal:1` }
            : { status: "stopped", activeTurnId: null },
        }],
      };
    },
    request: async (pathname) => {
      assert.equal(pathname, `/api/orchestration/threads/${threadId}`);
      detailReads += 1;
      return v2Detail;
    },
    thread: async () => {
      threadReads += 1;
      throw new Error("waitUntilIdle must not re-fetch client.thread when rawDetail already proves idle");
    },
  };

  const adapter = new LoopbackRuntimeAdapter({
    client: clientWithShell,
    allowedWorkspaces: ["/synthetic/bot-workspace"],
    antigravityWarmupTimeoutMs: 2_000,
    antigravityWarmupPollMs: 5,
  });

  const outcome = await adapter.waitForAntigravityWarmup(
    { threadId, messageId, turnCommandId },
    { requireFreshReceipt: true },
  );
  assert.equal(outcome.warmed, true);
  assert.equal(outcome.freshProof?.warmupTurnId, `run:thread:${threadId}:ordinal:1`);
  assert.equal(outcome.freshProof?.warmupTurnCommandId, turnCommandId);
  assert.equal(outcome.freshProof?.instanceId, "antigravity");
  assert.equal(shellPolls, 3, "lightweight shell polled while warmup was running");
  assert.equal(detailReads, 1, "full thread detail read exactly once after shell turned idle");
  assert.equal(threadReads, 0, "zero redundant client.thread() reads in waitUntilIdle");

  // 3. Native-V2 without shell(): still reuses rawDetail session state with 0 redundant client.thread() reads.
  let detailReadsNoShell = 0;
  let threadReadsNoShell = 0;
  const adapterNoShell = new LoopbackRuntimeAdapter({
    client: {
      turnResultSource: "native-v2",
      protocol: async () => 2,
      talkCapabilities: async () => ({ talkTurnResult: "v1" }),
      request: async (pathname) => {
        assert.equal(pathname, `/api/orchestration/threads/${threadId}`);
        detailReadsNoShell += 1;
        return v2Detail;
      },
      thread: async () => {
        threadReadsNoShell += 1;
        throw new Error("must not call client.thread when rawDetail already proves idle");
      },
    },
    allowedWorkspaces: ["/synthetic/bot-workspace"],
    antigravityWarmupTimeoutMs: 2_000,
    antigravityWarmupPollMs: 5,
  });

  const outcomeNoShell = await adapterNoShell.waitForAntigravityWarmup(
    { threadId, messageId, turnCommandId },
    { requireFreshReceipt: true },
  );
  assert.equal(outcomeNoShell.warmed, true);
  assert.equal(detailReadsNoShell, 1);
  assert.equal(threadReadsNoShell, 0);
});
