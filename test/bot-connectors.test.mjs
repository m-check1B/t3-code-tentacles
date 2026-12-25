import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { BOT_CONNECTOR_CAPABILITIES, BOT_CONNECTOR_PROVIDERS, GROK_TRUST_MARKER, PUBLIC_MCP_URL, codexHomeAllowed, checkCodexLaunchArgs, codexHomeFor, connectorsNeedRestart, readT3ServiceEnv, codexOuterFiles, codexHomeFromSettings, codexServerNames, commitCodexTrust, grokHomeFor, planGrokTrust, planGrokUntrust, trustCodexWorkspace, writeBotConnectors } from "../src/bot-connectors.mjs";
import { continueThread, doctor, formatDoctor, readSmallRegularFile } from "../src/bridge.mjs";
import { freshCapability } from "./helpers/fresh-context-wire.mjs";
import { ensureLocalTalkWorkspace } from "../src/local-talk-workspace.mjs";
import { ANTIGRAVITY_WARMUP_PROMPT, LoopbackRuntimeAdapter, OutboundPairer, readPairOffer } from "../src/outbound-pairer.mjs";
import { refusalOf } from "../src/refusal-codes.mjs";
import { threadDetailToV1 } from "../src/t3-v2.mjs";
import { projectThreadEvents } from "../src/thread-events.mjs";

const ORIGIN = "https://jack.example";
const scope = { businessId: "11111111-1111-4111-8111-111111111111", seatId: "22222222-2222-4222-8222-222222222222", agentId: "33333333-3333-4333-8333-333333333333" };
const bearer = [{ name: "Authorization", value: "Bearer synthetic-turn-token" }];
const learn = { name: "microsoft-learn", type: "http", url: PUBLIC_MCP_URL, headers: [] };
const linear = { name: "linear", type: "http", url: `${ORIGIN}/mcp/connectors/linear`, headers: bearer };
const jack = { name: "jack", type: "http", url: `${ORIGIN}/mcp`, headers: bearer };
const connectors = (servers, extra = {}) => ({ mcpServers: servers, mcpScope: scope, mcpExpiresAt: Date.now() + 60_000, ...extra });
const claude = { instanceId: "claudeAgent", model: "claude-opus-5-5" };
const codex = { instanceId: "codex", model: "gpt-6-astra" };
const opencode = { instanceId: "opencode", model: "opencode-go/glm-5.3-flash" };
const grok = { instanceId: "grok", model: "grok-4.7" };
const cursor = { instanceId: "cursor", model: "composer-2.5" };
const antigravity = { instanceId: "antigravity", model: "gemini-4-argon" };
// Jack's paired_mcp_workspace for this scope.
const seatDigest = (value = scope) => createHash("sha256").update(`${value.businessId}:${value.seatId}`).digest("hex");

function setup({ jackOrigin = ORIGIN, running = () => false } = {}) {
  const settings = {};
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-connectors-")));
  fs.chmodSync(home, 0o700);
  const workspace = path.join(home, ".jack-local-scratch", "seats", seatDigest(), "agents", scope.agentId);
  const sent = [];
  const stops = [];
  const at = { workspace: null }; // the thread's folder as T3 reports it on continue
  // T3's service.env and Codex's system layers, inside the throwaway home.
  const codexFiles = { serviceEnv: path.join(home, ".t3", "service.env"), system: ["config.toml", "managed_config.toml"].map(name => path.join(home, "etc-codex", name)) };
  const adapter = new LoopbackRuntimeAdapter({
    client: {
      getSettings: async () => settings,
      thread: async (id) => ({ thread: { id, worktreePath: at.workspace ?? workspace } }),
    },
    workspaceHome: home,
    codexFiles,
    // Pure config-write mock harness (no ACP subprocess sends MCP HTTP traffic to proxy).
    requireAntigravityMcpDiscovery: false,
    prepareTalkWorkspaceImpl: value => ensureLocalTalkWorkspace(value, { home }),
    originateImpl: (_client, params) => { sent.push(params); return { ok: true }; },
    // The same hook contract continueThread uses: stop first, then the hook writes.
    continueImpl: async (_client, params, { prepareTalkWorkspace }) => {
      await prepareTalkWorkspace(at.workspace ?? workspace, { restartIdleSession: async () => {
        if (running()) throw new Error("This Talk is still answering.");
        stops.push(params.threadId);
      } });
      sent.push(params);
      return { ok: true };
    },
  });
  adapter.jackOrigin = jackOrigin; // what the pairer pins from the owner's pair offer
  const read = file => JSON.parse(fs.readFileSync(path.join(workspace, file), "utf8"));
  // T3's Codex homePath, as the owner's Settings would hold it.
  settings.providerInstances = { codex: { config: { homePath: path.join(home, ".codex") } } };
  return { home, workspace, sent, stops, adapter, read, at, settings, codexFiles };
}

test("a Bot's connectors are written into its own workspace and never reach T3", async () => {
  const { workspace, sent, stops, adapter, read } = setup();
  await adapter.originate({ workspace, message: "hi", ...claude, ...connectors([learn]) });
  assert.deepEqual(read(".mcp.json"), { mcpServers: { "microsoft-learn": { type: "http", url: PUBLIC_MCP_URL } } });
  const settings = read(path.join(".claude", "settings.local.json"));
  assert.equal(settings.enableAllProjectMcpServers, true);
  assert.equal(settings.autoMemoryEnabled, false); // the instruction guard survives
  assert.equal(fs.statSync(path.join(workspace, ".mcp.json")).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(sent[0]).filter(key => key.startsWith("mcp")), []);

  // The next turn's list is the truth: an empty list takes the tools away, and
  // the live session that still holds the old list is stopped first.
  await adapter.continue({ threadId: "t1", message: "again", ...claude, ...connectors([]) });
  assert.deepEqual(read(".mcp.json"), { mcpServers: {} });
  assert.equal(read(path.join(".claude", "settings.local.json")).enableAllProjectMcpServers, false);
  assert.deepEqual(Object.keys(sent[1]).filter(key => key.startsWith("mcp")), []);
  assert.deepEqual(stops, ["t1"]);
  await adapter.continue({ threadId: "t1", message: "again", ...claude, ...connectors([]) });
  assert.deepEqual(stops, ["t1"]); // empty after empty changes nothing
});

test("a signed-in connector reaches the lab as Jack's proxy with the turn token, in a private file", async (t) => {
  const { workspace, sent, stops, adapter, read } = setup();
  t.after(() => adapter.close());
  const reply = await adapter.originate({ workspace, message: "hi", ...claude, ...connectors([learn, linear, jack]) });
  const written = read(".mcp.json").mcpServers;
  // Authenticated Claude connectors route via Tentacles' loopback HTTP proxy:
  // raw upstream Jack bearer tokens stay strictly in RAM (never on disk) and follow-up
  // turns rotate tokens without restarting the warm Claude session.
  for (const name of ["linear", "jack"]) {
    assert.equal(written[name].type, "http");
    assert.equal(written[name].url, adapter.antigravityProxy.entryFor(workspace, name).serverUrl);
    assert.deepEqual(written[name].headers, adapter.antigravityProxy.entryFor(workspace, name).headers);
  }
  assert.equal(fs.statSync(path.join(workspace, ".mcp.json")).mode & 0o777, 0o600);
  // The upstream token never reaches disk, the reply, or T3.
  assert.equal(fs.readFileSync(path.join(workspace, ".mcp.json"), "utf8").includes("synthetic-turn-token"), false);
  assert.equal(JSON.stringify([reply, sent]).includes("synthetic-turn-token"), false);
  // Follow-up turn with a rotated bearer token MUST NOT stop/restart the session.
  const rotated = [{ name: "Authorization", value: "Bearer synthetic-turn-token-2" }];
  await adapter.continue({ threadId: "t1", message: "next", ...claude, ...connectors([learn, { ...linear, headers: rotated }, { ...jack, headers: rotated }]) });
  assert.deepEqual(stops, []);
  await adapter.continue({ threadId: "t1", message: "again", ...claude, ...connectors([]) });
  assert.deepEqual(stops, ["t1"]);
  assert.equal(adapter.antigravityProxy.entryFor(workspace, "jack"), null);
  assert.equal(fs.readFileSync(path.join(workspace, ".mcp.json"), "utf8").includes("synthetic-turn-token"), false);
  // No temporary file with the token is ever left next to it.
  assert.deepEqual(fs.readdirSync(workspace).filter(name => name.endsWith(".tmp")), []);
});

test("B3 P3-1 on #109: a token with OpenCode substitution braces refuses before the stop, on every lab", async (t) => {
  tryLab(t, "opencode");
  for (const lab of [claude, codex, opencode]) {
    for (const value of ["Bearer {env:OPENCODE_PASSWORD}", "Bearer X{file:~/.ssh/id_ed25519}Y", "Bearer a:b"]) {
      const { workspace, sent, stops, adapter } = setup();
      const turn = { threadId: "t1", message: "again", ...lab, ...connectors([{ ...linear, headers: [{ name: "Authorization", value }] }]) };
      await assert.rejects(async () => adapter.continue(turn), /not an admitted list/, `${lab.instanceId} ${value}`);
      assert.deepEqual(stops, []);
      assert.deepEqual(sent, []);
      assert.equal(fs.existsSync(workspace), false);
    }
  }
  // Jack's real token shape (secrets.token_urlsafe(32)) and padded token68 still pass.
  for (const token of [randomBytes(32).toString("base64url"), "abc+/=="]) {
    const { workspace, adapter, read } = setup();
    await adapter.originate({ workspace, message: "hi", ...opencode, ...connectors([{ ...linear, headers: [{ name: "Authorization", value: `Bearer ${token}` }] }]) });
    assert.equal(read("opencode.json").mcp.linear.headers.Authorization, `Bearer ${token}`);
  }
});

test("a turn without connector fields leaves the workspace as it is", async () => {
  const { workspace, stops, adapter } = setup();
  await adapter.originate({ workspace, message: "hi", ...codex });
  assert.equal(fs.existsSync(path.join(workspace, ".mcp.json")), false);
  assert.equal(fs.existsSync(path.join(workspace, ".codex")), false);
  await adapter.continue({ threadId: "t1", message: "again", ...codex });
  assert.equal(fs.existsSync(path.join(workspace, ".mcp.json")), false);
  assert.deepEqual(stops, []);
});

test("anything Jack's gate would not admit is refused before the workspace or T3 is touched", async () => {
  const { home, workspace, sent, adapter } = setup();
  const base = { workspace, message: "hi", ...claude };
  for (const [bad, pattern] of [
    [connectors([{ ...learn, url: "https://example.com/mcp" }]), /not an admitted list/],
    [connectors([{ ...learn, headers: bearer }]), /not an admitted list/],
    [connectors([learn, { ...learn }]), /not an admitted list/],
    [connectors([{ ...linear, headers: [] }]), /not an admitted list/],
    [connectors([{ ...linear, headers: [{ name: "Cookie", value: "Bearer x" }] }]), /not an admitted list/],
    [connectors([{ ...linear, headers: [{ name: "Authorization", value: "Bearer a b" }] }]), /not an admitted list/],
    [connectors([{ ...linear, url: "http://jack.example/mcp/connectors/linear" }]), /not an admitted list/],
    [connectors([{ ...linear, url: `${ORIGIN}/mcp/connectors/clickup` }]), /not an admitted list/],
    [connectors([{ ...linear, url: "https://user@jack.example/mcp/connectors/linear" }]), /not an admitted list/],
    [connectors([{ ...linear, url: `${ORIGIN}/mcp/connectors/linear?x=1` }]), /not an admitted list/],
    [connectors([learn], { mcpScope: { ...scope, agentId: "nope" } }), /exact ownership/],
    [connectors([learn], { mcpExpiresAt: Date.now() - 1 }), /expired/],
    [connectors([learn], { mcpExpiresAt: Date.now() + 600_000 }), /expired/],
    [connectors([learn], { instanceId: "grok" }), /This lab cannot use Jack tools on Local yet; run this Bot on Server to use them$/],
    [connectors([learn], { instanceId: undefined }), /cannot use Jack tools on Local yet/],
    [connectors([{ ...jack, headers: [] }]), /not an admitted list/],
    [connectors([{ ...jack, name: "jack2" }]), /not an admitted list/],
    [connectors([{ ...jack, url: `${ORIGIN}/mcp/` }]), /not an admitted list/],
    [connectors([{ ...learn, name: "jack" }]), /not an admitted list/],
    [connectors([jack, { ...linear, url: "https://other.example/mcp/connectors/linear" }]), /not an admitted list/],
    [{ mcpScope: scope }, /requires mcpServers/],
  ]) assert.throws(() => adapter.originate({ ...base, ...bad }), pattern);
  // An operator seat's folder is not a Bot workspace.
  await assert.rejects(() => adapter.originate({ ...base, workspace: home, ...connectors([learn]) }), /this Bot's own workspace/);
  assert.equal(fs.existsSync(path.join(home, ".mcp.json")), false);
  assert.equal(fs.existsSync(path.join(home, ".jack-local-scratch")), false);
  assert.equal(sent.length, 0);
});

test("B3 P1-1: Jack-hosted entries go only to the Jack origin pinned at pairing", async () => {
  // A host the computer is not paired with, even in the exact proxy or self shape.
  for (const url of ["https://evil.example/mcp", "https://jack.example:8443/mcp", "https://10.0.0.1/mcp"]) {
    const { workspace, sent, adapter } = setup();
    assert.throws(() => adapter.originate({ workspace, message: "hi", ...claude, ...connectors([{ ...jack, url }]) }), /not paired with/);
    assert.throws(() => adapter.continue({ threadId: "t1", message: "hi", ...claude, ...connectors([{ ...linear, url: `${url}/connectors/linear` }]) }), /not paired with/);
    assert.equal(fs.existsSync(workspace), false);
    assert.equal(sent.length, 0);
  }
  // Paired by an Agent Jack that named no origin: Jack entries fail closed with the fix; the public docs server still works.
  const { workspace, adapter, read } = setup({ jackOrigin: null });
  assert.throws(() => adapter.originate({ workspace, message: "hi", ...claude, ...connectors([jack]) }), /paired again from an updated Agent Jack/);
  await adapter.originate({ workspace, message: "hi", ...claude, ...connectors([learn]) });
  assert.deepEqual(Object.keys(read(".mcp.json").mcpServers), ["microsoft-learn"]);
});

test("B3 P1-1: the pair offer carries the pinned origin, canonical https only", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pair-offer-"));
  const offer = (extra) => {
    const file = path.join(dir, `offer-${Math.random().toString(16).slice(2)}.json`);
    fs.writeFileSync(file, JSON.stringify({ version: 1, endpoint: "wss://sphere.example/api/v1/jack/pairs/relay", pairToken: "p".repeat(40), expiresAt: new Date(Date.now() + 60_000).toISOString(), ...extra }), { mode: 0o600 });
    return readPairOffer(file);
  };
  assert.equal(offer({ jackOrigin: ORIGIN }).jackOrigin, ORIGIN);
  assert.equal(offer({}).jackOrigin, null);
  for (const bad of ["http://jack.example", `${ORIGIN}/`, `${ORIGIN}/mcp`, "https://user@jack.example", 7]) {
    assert.throws(() => offer({ jackOrigin: bad }), /jackOrigin/);
  }
});

test("B3 P2-1: a list lands only in the folder Jack derives from its own scope", async () => {
  const { home, sent, adapter, at } = setup();
  const otherBot = path.join(home, ".jack-local-scratch", "seats", seatDigest(), "agents", "44444444-4444-4444-8444-444444444444");
  const otherSeat = path.join(home, ".jack-local-scratch", "seats", "b".repeat(64), "agents", scope.agentId);
  for (const workspace of [otherBot, otherSeat]) {
    await assert.rejects(() => adapter.originate({ workspace, message: "hi", ...claude, ...connectors([learn]) }), /this Bot's own workspace/);
    at.workspace = workspace;
    await assert.rejects(() => adapter.continue({ threadId: "t1", message: "hi", ...claude, ...connectors([learn]) }), /this Bot's own workspace/);
    assert.equal(fs.existsSync(workspace), false);
  }
  assert.equal(sent.length, 0);
});

test("B3 P2-2: a refused clear changes no file, and its retry still stops the stale session", async () => {
  let running = true;
  const { workspace, stops, sent, adapter, read } = setup({ running: () => running });
  await adapter.originate({ workspace, message: "hi", ...claude, ...connectors([learn]) });
  // The Talk is still answering: the clear is refused before any file changes.
  await assert.rejects(() => adapter.continue({ threadId: "t1", message: "clear", ...claude, ...connectors([]) }), /still answering/);
  assert.deepEqual(Object.keys(read(".mcp.json").mcpServers), ["microsoft-learn"]);
  assert.equal(read(path.join(".claude", "settings.local.json")).enableAllProjectMcpServers, true);
  // Once idle, the retry stops the session that loaded the old list, then clears.
  running = false;
  await adapter.continue({ threadId: "t1", message: "clear", ...claude, ...connectors([]) });
  assert.deepEqual(stops, ["t1"]);
  assert.deepEqual(read(".mcp.json"), { mcpServers: {} });
  assert.equal(sent.length, 2);
});

test("doctor-status advertises exactly what Jack's gate reads, only with Local Talk support", async () => {
  const report = capabilities => {
    const adapter = new LoopbackRuntimeAdapter({ client: {}, doctorImpl: async () => ({ capabilities }) });
    adapter.jackOrigin = ORIGIN; // paired by an Agent Jack that pinned its origin
    return adapter.doctorStatus();
  };
  const { capabilities } = await report({ talkTurnResult: "v1", turnInterrupt: null });
  assert.deepEqual({ ...capabilities, jackMcpProviders: [...capabilities.jackMcpProviders], jackMcpPublicUrls: [...capabilities.jackMcpPublicUrls] },
    { talkTurnResult: "v1", turnInterrupt: null, jackMcpConfig: "v1", jackMcpProviders: ["claudeAgent", "codex", "antigravity"], jackMcpHeaders: false, jackMcpPublicUrls: [PUBLIC_MCP_URL], jackMcpProxy: "v1", jackMcpSelf: "v1", talkTurnProgress: "v1", talkAdoptedThreads: "v1" });
  assert.equal(JSON.parse(JSON.stringify(capabilities)).jackMcpConfig, BOT_CONNECTOR_CAPABILITIES.jackMcpConfig);
  assert.deepEqual((await report({ talkTurnResult: null, turnInterrupt: null })).capabilities, { talkTurnResult: null, turnInterrupt: null });
});

test("B3 P3-2 on #109: opencode is advertised only when T3 reports OpenCode 2 or newer", async (t) => {
  const before = process.env.TENTACLES_JACK_TOOLS_TRY;
  delete process.env.TENTACLES_JACK_TOOLS_TRY;
  t.after(() => { if (before !== undefined) process.env.TENTACLES_JACK_TOOLS_TRY = before; });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bot-connectors-doctor-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const providersFor = async version => {
    const provider = { instanceId: "opencode", driver: "opencode", status: "ready", installed: true, enabled: true, version, models: [{ slug: opencode.model }] };
    const client = {
      snapshot: async () => ({ projects: [], threads: [] }),
      getSettings: async () => ({ providerInstances: {} }),
      rpc: async () => ({ environment: { serverVersion: "0.1.11" }, providers: [provider] }),
      refreshProvider: async () => {},
      request: async () => ({ talkTurnResult: "v1" }),
    };
    const report = await doctor(client, {
      fetchImpl: async () => new Response(JSON.stringify({ status: "ok" }), { status: 200 }),
      pairStateFile: path.join(directory, "pair.json"),
      openrouterTokenFile: path.join(directory, "none"),
      hermesHome: directory,
      refreshDirectory: path.join(directory, "refresh"),
    });
    const adapter = new LoopbackRuntimeAdapter({ client, doctorImpl: async () => report });
    adapter.jackOrigin = ORIGIN;
    const { capabilities } = await adapter.doctorStatus();
    assert.equal(Object.hasOwn(report.labs.find(lab => lab.instanceId === "opencode"), "version"), false); // kept off the wire
    return [...capabilities.jackMcpProviders];
  };
  for (const version of ["2.3.0", "2.0.0", "10.1.0"]) assert.deepEqual(await providersFor(version), ["claudeAgent", "codex", "antigravity", "opencode"], version);
  for (const version of ["1.14.2", "0.9.0", null, "garbage"]) assert.deepEqual(await providersFor(version), ["claudeAgent", "codex", "antigravity"], String(version));
});

test("Jack's own tools and a connector reach Local Codex through a trusted per-folder config", async () => {
  const { home, workspace, sent, stops, adapter } = setup();
  const reply = await adapter.originate({ workspace, message: "weather?", ...codex, ...connectors([jack, linear, learn]) });
  const toml = fs.readFileSync(path.join(workspace, ".codex", "config.toml"), "utf8");
  assert.match(toml, /\[mcp_servers\.jack\]\nurl = "https:\/\/jack\.example\/mcp"\nhttp_headers = \{ "Authorization" = "Bearer synthetic-turn-token" \}/);
  assert.match(toml, /\[mcp_servers\.microsoft-learn\]\nurl = "https:\/\/learn\.microsoft\.com\/api\/mcp"\n/);
  assert.equal(fs.statSync(path.join(workspace, ".codex", "config.toml")).mode & 0o777, 0o600);
  // P1-26: Codex turns write ONLY .codex/config.toml (never authenticated .mcp.json).
  assert.equal(fs.existsSync(path.join(workspace, ".mcp.json")), false);
  // T3's Codex home now trusts exactly this workspace, once.
  const trust = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
  assert.equal(trust.split(`[projects.${JSON.stringify(workspace)}]`).length, 2);
  assert.equal(trust.includes("synthetic-turn-token"), false);
  await adapter.continue({ threadId: "t1", message: "again", ...codex, ...connectors([jack]) });
  assert.equal(fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8"), trust);
  assert.deepEqual(stops, ["t1"]);
  assert.equal(JSON.stringify([reply, sent]).includes("synthetic-turn-token"), false);
  await adapter.continue({ threadId: "t1", message: "again", ...codex, ...connectors([]) });
  assert.equal(fs.readFileSync(path.join(workspace, ".codex", "config.toml"), "utf8").includes("mcp_servers"), false);
});

test("the Codex trust entry respects the owner's file", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-home-"));
  const file = path.join(home, "config.toml");
  // B3 P3-2: an existing empty file is a normal file, not a refusal.
  fs.writeFileSync(file, "", { mode: 0o640 });
  assert.equal(trustCodexWorkspace(home, "/u"), true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o640); // the owner's mode stays
  fs.writeFileSync(file, 'model = "x"\n[projects."/w"]\ntrust_level = "untrusted"\n');
  assert.equal(trustCodexWorkspace(home, "/w"), false); // the owner's own table stays
  assert.equal(trustCodexWorkspace(home, "/v"), true);
  assert.match(fs.readFileSync(file, "utf8"), /^model = "x"\n\[projects\."\/w"\]\ntrust_level = "untrusted"\n\n# Agent Jack.*\n\[projects\."\/v"\]\ntrust_level = "trusted"\n$/);
  assert.deepEqual(fs.readdirSync(home).filter(name => name.endsWith(".tmp")), []);
  // B3 P3-3: a dotted-key entry for the same folder is the owner's, other dotted or inline projects refuse.
  fs.writeFileSync(file, 'projects."/w".trust_level = "trusted"\n');
  assert.equal(trustCodexWorkspace(home, "/w"), false);
  assert.throws(() => trustCodexWorkspace(home, "/v"), /projects in a form/);
  fs.writeFileSync(file, 'projects = { "/w" = { trust_level = "trusted" } }\n');
  assert.throws(() => trustCodexWorkspace(home, "/v"), /projects in a form/);
  assert.equal(fs.readFileSync(file, "utf8"), 'projects = { "/w" = { trust_level = "trusted" } }\n');
  // A dotfiles symlink keeps pointing at the owner's real file.
  const real = path.join(home, "real.toml");
  fs.rmSync(file);
  fs.writeFileSync(real, 'model = "y"\n');
  fs.symlinkSync(real, file);
  assert.equal(trustCodexWorkspace(home, "/v"), true);
  assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
  assert.match(fs.readFileSync(real, "utf8"), /\[projects\."\/v"\]/);
  assert.equal(await codexHomeFor({ getSettings: async () => ({ providerInstances: { codex: { config: { homePath: "~/alt" } } } }) }, { home: "/h" }), "/h/alt");
  assert.equal(await codexHomeFor({ getSettings: async () => { throw new Error("no"); } }, { home: "/h" }), "/h/.codex");
});

test("continue restarts an idle live session before a turn with tools, never a running one", async () => {
  const threadId = "11111111-2222-4333-8444-555555555555";
  const fake = (status) => {
    const state = { status, commands: [], messages: [] };
    state.client = {
      async request() { return freshCapability; },
      async thread() {
        return { thread: { id: threadId, projectId: "p", worktreePath: "/ws", messages: state.messages, modelSelection: { instanceId: "codex", model: "gpt-5.5" },
          session: state.status === null ? null : { status: state.status, activeTurnId: state.status === "running" ? "turn" : null } } };
      },
      async dispatch(command) {
        state.commands.push(command.type);
        if (command.type === "thread.session.stop") state.status = "stopped";
        if (command.type === "thread.turn.start") state.messages.push({ id: command.message.messageId, text: command.message.text });
        return {};
      },
    };
    return state;
  };
  const input = { threadId, message: "weather?", runtimeMode: "full-access", messageId: "m1" };
  const order = [];
  const restart = { prepareTalkWorkspace: async (_workspace, { restartIdleSession }) => { await restartIdleSession(); order.push("write"); } };
  const live = fake("ready");
  await continueThread(live.client, input, restart);
  assert.deepEqual(live.commands, ["thread.session.stop", "thread.turn.start"]);
  assert.deepEqual(order, ["write"]); // stop, then write, then start
  const stopped = fake("stopped");
  await continueThread(stopped.client, input, restart);
  assert.deepEqual(stopped.commands, ["thread.turn.start"]);
  const unchanged = fake("ready");
  await continueThread(unchanged.client, input, { prepareTalkWorkspace: async () => {} });
  assert.deepEqual(unchanged.commands, ["thread.turn.start"]);
  const running = fake("running");
  order.length = 0;
  await assert.rejects(continueThread(running.client, input, restart), /still answering/);
  assert.deepEqual(running.commands, []);
  assert.deepEqual(order, []); // nothing written for a refused turn
});

test("B3 P3-A/P3-B on #99: owner Codex files Tentacles cannot edit safely refuse, the owner's mode stays", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-home-"));
  const file = path.join(home, "config.toml");
  // A bare [projects] table holding this folder as a sub-key: a second definition would break the file.
  const bare = '[projects]\n"/w" = { trust_level = "untrusted" }\n';
  fs.writeFileSync(file, bare);
  assert.throws(() => trustCodexWorkspace(home, "/w"), /projects in a form/);
  assert.equal(fs.readFileSync(file, "utf8"), bare);
  // The owner's own header with a trailing comment is the owner's entry.
  fs.writeFileSync(file, '[projects."/w"]  # mine\ntrust_level = "untrusted"\n');
  assert.equal(trustCodexWorkspace(home, "/w"), false);
  // A dangling dotfiles link refuses instead of being replaced by a plain file.
  fs.rmSync(file);
  fs.symlinkSync(path.join(home, "missing.toml"), file);
  assert.throws(() => trustCodexWorkspace(home, "/w"), /links to a missing file/);
  assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
  // A group-writable owner file keeps 0664 although the umask would drop it.
  fs.rmSync(file);
  fs.writeFileSync(file, 'model = "x"\n');
  fs.chmodSync(file, 0o664);
  const umask = process.umask(0o022);
  try { assert.equal(trustCodexWorkspace(home, "/w"), true); } finally { process.umask(umask); }
  assert.equal(fs.statSync(file).mode & 0o777, 0o664);
});

test("B3 P3-C on #99: run() pins the origin from the offer, and an offer without one resets it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pair-run-"));
  const runtime = { jackOrigin: "https://stale.example" };
  const pairer = new OutboundPairer({ runtime, WebSocketImpl: class {}, pairStateFile: path.join(dir, "state.json") });
  const run = async (extra) => {
    const file = path.join(dir, `offer-${Math.random().toString(16).slice(2)}.json`);
    // Already expired, so run() stops right after it reads the offer and pins.
    fs.writeFileSync(file, JSON.stringify({ version: 1, endpoint: "wss://sphere.example/api/v1/jack/pairs/relay", pairToken: "p".repeat(40), expiresAt: new Date(Date.now() - 1000).toISOString(), ...extra }), { mode: 0o600 });
    await assert.rejects(pairer.run({ pairFile: file, machineId: "11111111-2222-4333-8444-555555555555" }), /expired/);
  };
  await run({ jackOrigin: ORIGIN });
  assert.equal(runtime.jackOrigin, ORIGIN);
  await run({});
  assert.equal(runtime.jackOrigin, null);
});

test("B3 P3-D on #99: a custody or Codex-home refusal comes before the stop", async () => {
  const { home, workspace, stops, adapter } = setup();
  await adapter.originate({ workspace, message: "hi", ...codex, ...connectors([learn]) });
  const threadId = "11111111-2222-4333-8444-555555555555";
  // The owner's Codex home config takes a form Tentacles refuses to edit.
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'projects = { "/x" = {} }\n');
  fs.rmSync(path.join(workspace, ".codex"), { recursive: true });
  await assert.rejects(adapter.continue({ threadId, message: "again", runtimeMode: "full-access", ...codex, ...connectors([learn]) }), /projects in a form/);
  assert.deepEqual(stops, []);
  // Workspace custody: a group-writable home refuses before any stop as well.
  fs.chmodSync(home, 0o770);
  try {
    await assert.rejects(adapter.continue({ threadId, message: "again", runtimeMode: "full-access", ...claude, ...connectors([learn]) }), /custody|outside the Bot workspace root/);
  } finally { fs.chmodSync(home, 0o700); }
  assert.deepEqual(stops, []);
});

test("B3 P3-1 on #101: any projects header but Codex's own exact form refuses, the owner's file stays", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-home-"));
  const file = path.join(home, "config.toml");
  const forms = [
    '[ projects."/w" ]\ntrust_level = "untrusted"\n',
    '[projects . "/w"]\ntrust_level = "untrusted"\n',
    '[projects."\\u002fw"]\ntrust_level = "untrusted"\n', // the same key, escaped
    '["projects"."/w"]\ntrust_level = "untrusted"\n',
    '["\\u0070rojects"."/w"]\ntrust_level = "untrusted"\n',
    '[[projects]]\npath = "/w"\n',
    '[projects."/w".extra]\nx = 1\n',
    '"projects"."/w".trust_level = "untrusted"\n',
    // B3 P3-1 on #105: escaped top-level key lines.
    '"\\u0070rojects"."/w".trust_level = "untrusted"\n',
    '"\\u0070rojects" = { "/w" = { trust_level = "untrusted" } }\n',
  ];
  for (const text of forms) {
    fs.writeFileSync(file, text);
    assert.throws(() => trustCodexWorkspace(home, "/w"), /projects in a form/, text);
    assert.equal(fs.readFileSync(file, "utf8"), text);
  }
  // Codex's own forms for other folders, with a comment, still take the new table.
  fs.writeFileSync(file, '[projects."/a"]  # mine\ntrust_level = "trusted"\n[projects.\'/b\']\ntrust_level = "trusted"\n[other]\nx = 1\n');
  assert.equal(trustCodexWorkspace(home, "/w"), true);
  assert.match(fs.readFileSync(file, "utf8"), /\n\[projects\."\/w"\]\ntrust_level = "trusted"\n$/);
});

test("B3 P3-2 on #101: a planted .codex or .claude link, or a directory file target, refuses before the stop", async () => {
  const { home, workspace, stops, adapter } = setup();
  await adapter.originate({ workspace, message: "hi", ...codex, ...connectors([learn]) });
  const threadId = "11111111-2222-4333-8444-555555555555";
  const snapshot = () => ["", ".codex/config.toml", ".cursor/mcp.json", ".mcp.json", "opencode.json", ".claude/settings.local.json"].map(name => {
    try { return fs.readFileSync(path.join(workspace, name), "utf8"); } catch (error) { return error.code; }
  });
  const elsewhere = fs.mkdtempSync(path.join(home, "elsewhere-"));
  const plants = [
    [".codex", () => { fs.rmSync(path.join(workspace, ".codex"), { recursive: true }); fs.symlinkSync(elsewhere, path.join(workspace, ".codex")); }, /real directory/],
    [".claude", () => { fs.rmSync(path.join(workspace, ".claude"), { recursive: true }); fs.symlinkSync(elsewhere, path.join(workspace, ".claude")); }, /real directory|director/],
    // B3 P3-3 on #105: the custody guard refuses with a fixed text and leaves no temp file.
    [".claude/settings.local.json", () => { fs.mkdirSync(path.join(workspace, ".claude"), { recursive: true, mode: 0o700 }); fs.rmSync(path.join(workspace, ".claude/settings.local.json"), { force: true }); fs.mkdirSync(path.join(workspace, ".claude/settings.local.json")); }, { message: "Talk instruction guard file must not be a directory" }],
    [".mcp.json", () => { fs.rmSync(path.join(workspace, ".mcp.json"), { force: true }); fs.mkdirSync(path.join(workspace, ".mcp.json")); }, /must not be a directory/],
  ];
  for (const [name, plant, message] of plants) {
    plant();
    // The first refusal lets the existing custody guard settle .claude (idempotent, B3 on #101).
    await assert.rejects(adapter.continue({ threadId, message: "again", runtimeMode: "full-access", ...codex, ...connectors([learn]) }), message, name);
    const before = snapshot();
    for (const lab of [codex, claude]) {
      await assert.rejects(adapter.continue({ threadId, message: "again", runtimeMode: "full-access", ...lab, ...connectors([learn]) }), message, name);
      await assert.rejects(adapter.continue({ threadId, message: "clear", runtimeMode: "full-access", ...lab, ...connectors([]) }), message, name);
    }
    assert.deepEqual(stops, [], name);
    assert.deepEqual(snapshot(), before, name);
    fs.rmSync(path.join(workspace, name), { recursive: true });
  }
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.deepEqual(fs.readdirSync(path.join(workspace, ".claude")).filter(name => name.endsWith(".tmp")), []);
  // Without the plants the turn stops once and writes again.
  await adapter.continue({ threadId, message: "again", runtimeMode: "full-access", ...codex, ...connectors([learn]) });
  assert.equal(stops.length, 1);
});

test("B3 P2-1 on #102: a pairing without a pinned Jack origin invites no Jack-hosted entry", async () => {
  const adapter = new LoopbackRuntimeAdapter({ client: {}, doctorImpl: async () => ({ capabilities: { talkTurnResult: "v1" } }) });
  // Paired by today's Agent Jack: its offer names no origin.
  adapter.jackOrigin = null;
  const unpinned = (await adapter.doctorStatus()).capabilities;
  assert.equal(Object.hasOwn(unpinned, "jackMcpProxy"), false);
  assert.equal(Object.hasOwn(unpinned, "jackMcpSelf"), false);
  // The public docs server road is unchanged.
  assert.deepEqual([unpinned.jackMcpConfig, [...unpinned.jackMcpProviders], unpinned.jackMcpHeaders, [...unpinned.jackMcpPublicUrls]],
    ["v1", ["claudeAgent", "codex", "antigravity"], false, [PUBLIC_MCP_URL]]);
  // A pairing from an Agent Jack that pins its origin gets the whole advert.
  adapter.jackOrigin = ORIGIN;
  const pinned = (await adapter.doctorStatus()).capabilities;
  assert.deepEqual([pinned.jackMcpProxy, pinned.jackMcpSelf], ["v1", "v1"]);
});

test("B3 P2-1 on #102: an older Agent Jack's Bot with no plugins gives T3 the same turn as jack.19", async () => {
  const { home, workspace, sent, stops, adapter, at } = setup({ jackOrigin: null });
  // A new Talk: that Agent Jack sends an empty list with its scope, in the Bot's own folder.
  await adapter.originate({ workspace, message: "hi", ...claude, ...connectors([]) });
  await adapter.originate({ workspace, message: "hi", ...claude });
  assert.deepEqual(sent[0], sent[1]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(workspace, ".mcp.json"), "utf8")), { mcpServers: {} });
  // An existing Talk in its old folder: nothing is written there and no session is stopped.
  const old = path.join(home, ".jack-local-scratch", "jack-talk", "a".repeat(32), "b".repeat(32));
  at.workspace = old;
  await adapter.continue({ threadId: "t1", message: "again", runtimeMode: "full-access", ...claude, ...connectors([]) });
  await adapter.continue({ threadId: "t1", message: "again", runtimeMode: "full-access", ...claude });
  assert.deepEqual(sent[2], sent[3]);
  assert.deepEqual(stops, []);
  assert.equal(fs.existsSync(path.join(old, ".mcp.json")), false);
  // B3 P3-3 on #106: a docs-only list there is refused with the fix, before any stop or write.
  await assert.rejects(adapter.continue({ threadId: "t1", message: "again", runtimeMode: "full-access", ...claude, ...connectors([learn]) }),
    { message: "This Talk started before plugins worked on Local; start a new Talk to use plugins on Local" });
  assert.equal(sent.length, 4);
  assert.deepEqual(stops, []);
  assert.equal(fs.existsSync(path.join(old, ".mcp.json")), false);
});

test("KRA-10869: Jack's own tools, a connector and the docs server reach Local OpenCode through the folder's opencode.json", async (t) => {
  tryLab(t, "opencode");
  const { home, workspace, sent, stops, adapter } = setup();
  const reply = await adapter.originate({ workspace, message: "weather?", ...opencode, ...connectors([jack, linear, learn]) });
  const file = path.join(workspace, "opencode.json");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { $schema: "https://opencode.ai/config.json", mcp: {
    jack: { type: "remote", url: `${ORIGIN}/mcp`, oauth: false, headers: { Authorization: "Bearer synthetic-turn-token" } },
    linear: { type: "remote", url: `${ORIGIN}/mcp/connectors/linear`, oauth: false, headers: { Authorization: "Bearer synthetic-turn-token" } },
    "microsoft-learn": { type: "remote", url: PUBLIC_MCP_URL, oauth: false },
  } });
  // OpenCode needs no trust entry: nothing outside the Bot workspace changes.
  assert.equal(fs.existsSync(path.join(home, ".codex")), false);
  assert.equal(fs.existsSync(path.join(home, ".config")), false);
  assert.equal(JSON.stringify([reply, sent]).includes("synthetic-turn-token"), false);
  // A new token applies to the next turn: the idle session is stopped first.
  await adapter.continue({ threadId: "t1", message: "again", ...opencode, ...connectors([jack], { mcpScope: scope }) });
  assert.deepEqual(stops, ["t1"]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).mcp), ["jack"]);
  // An empty list removes the tools.
  await adapter.continue({ threadId: "t1", message: "again", ...opencode, ...connectors([]) });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).mcp, {});
  // A directory planted at opencode.json refuses before the stop.
  const stopped = stops.length;
  fs.rmSync(file);
  fs.mkdirSync(file);
  await assert.rejects(async () => adapter.continue({ threadId: "t1", message: "again", ...opencode, ...connectors([jack]) }), /must not be a directory/);
  assert.equal(stops.length, stopped);
  assert.equal(JSON.stringify(sent).includes("synthetic-turn-token"), false);
  assert.equal(sent.some(params => Object.keys(params).some(key => key.startsWith("mcp"))), false);
});

test("OpenCode is promoted by default (no TENTACLES_JACK_TOOLS_TRY needed), writes opencode.json on OpenCode turns only, and advertises only on OpenCode >= 2", async (t) => {
  const before = process.env.TENTACLES_JACK_TOOLS_TRY;
  delete process.env.TENTACLES_JACK_TOOLS_TRY;
  t.after(() => { if (before !== undefined) process.env.TENTACLES_JACK_TOOLS_TRY = before; });
  assert.equal(BOT_CONNECTOR_PROVIDERS.includes("opencode"), true);
  const { workspace, stops, adapter } = setup();
  let reads = 0;
  const inner = adapter.client;
  adapter.client = { ...inner, getSettings: async () => { reads += 1; return inner.getSettings(); } };
  // A plain OpenCode turn (no list) does not create opencode.json.
  await adapter.originate({ workspace, message: "plain", ...opencode });
  assert.equal(fs.existsSync(path.join(workspace, "opencode.json")), false);
  // An OpenCode turn with connectors succeeds by default and writes opencode.json.
  await adapter.continue({ threadId: "t1", message: "hi", ...opencode, ...connectors([jack, learn]) });
  const file = path.join(workspace, "opencode.json");
  assert.equal(fs.existsSync(file), true);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).mcp), ["jack", "microsoft-learn"]);
  assert.equal(stops.length, 1);
  // Clearing back to empty drops the servers cleanly.
  await adapter.continue({ threadId: "t1", message: "clear", ...opencode, ...connectors([]) });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).mcp, {});
  // Claude/Codex turns never read, refuse on, or modify opencode.json.
  fs.rmSync(file);
  fs.rmSync(path.join(workspace, ".jack-opencode-mcp"));
  const owner = '{"mcp":{"mine":{"type":"local","command":["x"]}}}\n';
  fs.writeFileSync(file, owner, { mode: 0o644 });
  await adapter.continue({ threadId: "t1", message: "docs", ...claude, ...connectors([learn]) });
  assert.equal(fs.readFileSync(file, "utf8"), owner);
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
  fs.rmSync(file);
  fs.mkdirSync(file);
  await adapter.continue({ threadId: "t1", message: "docs", ...claude, ...connectors([learn]) });
  assert.equal(reads, 0);
  // Without an OpenCode >= 2 doctor row, opencode is filtered from the advert.
  const noOpencode = { capabilities: { talkTurnResult: "v1" }, labs: [] };
  const statusWithout = await new LoopbackRuntimeAdapter({ client: {}, doctorImpl: async () => noOpencode }).doctorStatus();
  assert.deepEqual([...statusWithout.capabilities.jackMcpProviders], ["claudeAgent", "codex", "antigravity"]);
});

// Grok's road is unproven (no signed-in Grok on dev-workers): the owner opts in for a proof run.
function tryGrok(t, labs = "grok") { tryLab(t, labs); }
function tryLab(t, lab) {
  const before = process.env.TENTACLES_JACK_TOOLS_TRY;
  process.env.TENTACLES_JACK_TOOLS_TRY = lab;
  t.after(() => { if (before === undefined) delete process.env.TENTACLES_JACK_TOOLS_TRY; else process.env.TENTACLES_JACK_TOOLS_TRY = before; });
}

test("KRA-10869: Grok is unproven, so it is refused and not advertised unless the owner opts in for a proof", async (t) => {
  const { workspace, sent, adapter } = setup();
  const before = process.env.TENTACLES_JACK_TOOLS_TRY;
  delete process.env.TENTACLES_JACK_TOOLS_TRY;
  t.after(() => { if (before === undefined) delete process.env.TENTACLES_JACK_TOOLS_TRY; else process.env.TENTACLES_JACK_TOOLS_TRY = before; });
  await assert.rejects(async () => adapter.originate({ workspace, message: "hi", ...grok, ...connectors([learn]) }), /cannot use Jack tools on Local/);
  assert.deepEqual(sent, []);
  assert.equal(fs.existsSync(path.join(workspace, ".mcp.json")), false);
  const doctor = new LoopbackRuntimeAdapter({ client: {}, doctorImpl: async () => ({ capabilities: { talkTurnResult: "v1" } }) });
  assert.deepEqual([...(await doctor.doctorStatus()).capabilities.jackMcpProviders], ["claudeAgent", "codex", "antigravity"]);
  process.env.TENTACLES_JACK_TOOLS_TRY = "grok, cursor, kiro";
  assert.deepEqual([...(await doctor.doctorStatus()).capabilities.jackMcpProviders], ["claudeAgent", "codex", "antigravity", "grok", "cursor"]);
});

test("KRA-10869: Jack's tools reach Local Grok through the folder's .mcp.json once Grok trusts the Bot workspace", async (t) => {
  tryGrok(t);
  const { home, workspace, sent, stops, adapter, read } = setup();
  const grokHome = path.join(home, "grok-home");
  // T3's grok instance can move Grok's home through its environment list.
  const settings = await adapter.client.getSettings();
  settings.providerInstances.grok = { environment: [{ name: "GROK_HOME", value: grokHome }] };
  const reply = await adapter.originate({ workspace, message: "weather?", ...grok, ...connectors([jack, linear, learn]) });
  assert.deepEqual(Object.keys(read(".mcp.json").mcpServers), ["jack", "linear", "microsoft-learn"]);
  const trustFile = path.join(grokHome, "trusted_folders.toml");
  const trust = fs.readFileSync(trustFile, "utf8");
  assert.match(trust, new RegExp(`^\\[folders\\.${JSON.stringify(workspace).replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\]\ntrusted = true\ndecided_at = \\d+\n$`));
  assert.equal(fs.statSync(trustFile).mode & 0o777, 0o600);
  assert.equal(trust.includes("synthetic-turn-token"), false);
  assert.equal(fs.existsSync(path.join(home, ".grok")), false); // GROK_HOME wins over ~/.grok
  assert.equal(JSON.stringify([reply, sent]).includes("synthetic-turn-token"), false);
  // Once is enough; the next turn stops the idle session and keeps the trust file as it is.
  await adapter.continue({ threadId: "t1", message: "again", ...grok, ...connectors([jack]) });
  assert.equal(fs.readFileSync(trustFile, "utf8"), trust);
  assert.deepEqual(stops, ["t1"]);
  // A trust file Tentacles will not edit refuses before the stop, on a fresh workspace trust.
  const kept = fs.readFileSync(trustFile, "utf8");
  fs.writeFileSync(trustFile, "version = 2\n");
  settings.providerInstances.grok.environment[0].value = path.join(home, "grok-home-2");
  fs.mkdirSync(path.join(home, "grok-home-2"), { mode: 0o700 });
  fs.writeFileSync(path.join(home, "grok-home-2", "trusted_folders.toml"), "version = 2\n");
  await assert.rejects(adapter.continue({ threadId: "t1", message: "again", ...grok, ...connectors([jack]) }), /does not edit/);
  assert.deepEqual(stops, ["t1"]);
  fs.writeFileSync(trustFile, kept);
  settings.providerInstances.grok.environment[0].value = grokHome;
  await adapter.continue({ threadId: "t1", message: "again", ...grok, ...connectors([]) });
  assert.deepEqual(read(".mcp.json").mcpServers, {});
  // B3 P3-5 on #110: the empty list also drops the trust Tentacles added.
  assert.equal(fs.readFileSync(trustFile, "utf8").includes(JSON.stringify(workspace)), false);
  assert.equal(await grokHomeFor({ getSettings: async () => ({}) }, { home: "/h" }), "/h/.grok");
});

test("B3 P3-2/P3-5 on #110: an untrusted or git-repo Grok workspace refuses before the stop; a turn without tools drops the trust", async (t) => {
  tryGrok(t);
  const { home, workspace, stops, sent, adapter } = setup();
  const grokHome = path.join(home, "grok-home");
  const settings = await adapter.client.getSettings();
  settings.providerInstances.grok = { environment: [{ name: "GROK_HOME", value: grokHome }] };
  await adapter.originate({ workspace, message: "hi", ...grok, ...connectors([learn]) });
  const trustFile = path.join(grokHome, "trusted_folders.toml");
  const ours = fs.readFileSync(trustFile, "utf8");
  // The owner's own table for another folder, and a turn with no fields at all.
  const owner = '[folders."/owner"]\ntrusted = true\ndecided_at = 7\n';
  fs.writeFileSync(trustFile, owner + ours);
  await adapter.continue({ threadId: "t1", message: "plain", ...grok });
  assert.equal(fs.readFileSync(trustFile, "utf8"), owner);
  assert.equal(sent.length, 2);
  // An owner's explicit "no" for this folder refuses with the fix, before any stop.
  fs.writeFileSync(trustFile, `${owner}[folders.${JSON.stringify(workspace)}]\ntrusted = false\ndecided_at = 9\n`);
  const refused = fs.readFileSync(trustFile, "utf8");
  await assert.rejects(async () => adapter.continue({ threadId: "t1", message: "again", ...grok, ...connectors([learn]) }), /Grok does not trust this Bot workspace/);
  assert.deepEqual(stops, []);
  // A turn without tools leaves the owner's "no" as it is.
  await adapter.continue({ threadId: "t1", message: "plain", ...grok });
  assert.equal(fs.readFileSync(trustFile, "utf8"), refused);
  // A Talk root inside a git repository: Grok decides at the repository root, so refuse.
  fs.writeFileSync(trustFile, owner);
  fs.mkdirSync(path.join(home, ".git"));
  await assert.rejects(async () => adapter.continue({ threadId: "t1", message: "again", ...grok, ...connectors([learn]) }), /inside a git repository/);
  assert.deepEqual(stops, []);
  assert.equal(fs.readFileSync(trustFile, "utf8"), owner);
});

test("B3 P3-2 on #110: the marker outlives a failed removal, and the removal uses the Grok home it recorded", async (t) => {
  tryGrok(t);
  const run = async (breakIt, restore) => {
    const { home, workspace, adapter } = setup();
    const grokHome = path.join(home, "grok-home");
    const settings = await adapter.client.getSettings();
    settings.providerInstances.grok = { environment: [{ name: "GROK_HOME", value: grokHome }] };
    await adapter.originate({ workspace, message: "hi", ...grok, ...connectors([learn]) });
    const trustFile = path.join(grokHome, "trusted_folders.toml");
    const marker = path.join(workspace, GROK_TRUST_MARKER);
    assert.match(fs.readFileSync(marker, "utf8"), new RegExp(`^\\d+\\n${grokHome}\\n$`));
    const ctx = { settings, grokHome, trustFile, home };
    await breakIt(ctx);
    await adapter.continue({ threadId: "t1", message: "plain", ...grok });
    return { ...ctx, marker, workspace, adapter };
  };
  const header = workspace => `[folders.${JSON.stringify(workspace)}]`;
  // The two settings cases the reviewer ran: the recorded home is used, so the removal commits.
  for (const value of ["relative/g", "/elsewhere/grok"]) {
    const r = await run(({ settings }) => { settings.providerInstances.grok.environment[0].value = value; });
    assert.doesNotMatch(fs.readFileSync(r.trustFile, "utf8"), /folders/, value);
    assert.equal(fs.existsSync(r.marker), false, value);
  }
  // A file form Tentacles does not edit: nothing changes, the marker stays, and the next turn succeeds.
  const form = await run(({ trustFile }) => { fs.appendFileSync(trustFile, "version = 2\n"); });
  assert.match(fs.readFileSync(form.trustFile, "utf8"), /version = 2/);
  assert.ok(fs.readFileSync(form.trustFile, "utf8").includes(header(form.workspace)));
  assert.equal(fs.existsSync(form.marker), true);
  fs.writeFileSync(form.trustFile, fs.readFileSync(form.trustFile, "utf8").replace("version = 2\n", ""));
  await form.adapter.continue({ threadId: "t1", message: "plain", ...grok });
  assert.equal(fs.readFileSync(form.trustFile, "utf8").includes(header(form.workspace)), false);
  assert.equal(fs.existsSync(form.marker), false);
  // A concurrent Grok edit between the read and the compare: refused, the marker stays.
  const openSync = fs.openSync;
  let grokEdit = true;
  const race = await run(({ trustFile }) => {
    fs.openSync = (file, ...rest) => {
      if (grokEdit && String(file).startsWith(`${trustFile}.`)) { grokEdit = false; fs.appendFileSync(trustFile, '[folders."/grok-just-now"]\ntrusted = true\ndecided_at = 3\n'); }
      return openSync(file, ...rest);
    };
    syncBuiltinESMExports();
  });
  fs.openSync = openSync;
  syncBuiltinESMExports();
  assert.equal(grokEdit, false, "the edit ran inside the commit");
  assert.ok(fs.readFileSync(race.trustFile, "utf8").includes(header(race.workspace)));
  assert.equal(fs.existsSync(race.marker), true);
  await race.adapter.continue({ threadId: "t1", message: "plain", ...grok });
  assert.equal(fs.readFileSync(race.trustFile, "utf8"), '[folders."/grok-just-now"]\ntrusted = true\ndecided_at = 3\n');
  assert.equal(fs.existsSync(race.marker), false);
});

test("B3 P3-1 on #115: an old one-line marker is removed through T3's settings, and stays when settings fail", async (t) => {
  tryGrok(t);
  for (const fail of [false, true]) {
    const { home, workspace, adapter } = setup();
    const grokHome = path.join(home, "grok-home");
    const settings = await adapter.client.getSettings();
    settings.providerInstances.grok = { environment: [{ name: "GROK_HOME", value: grokHome }] };
    await adapter.originate({ workspace, message: "hi", ...grok, ...connectors([learn]) });
    const trustFile = path.join(grokHome, "trusted_folders.toml");
    const marker = path.join(workspace, GROK_TRUST_MARKER);
    const ours = fs.readFileSync(trustFile, "utf8");
    // The marker an earlier build wrote: decided_at only.
    fs.writeFileSync(marker, `${fs.readFileSync(marker, "utf8").split("\n")[0]}\n`, { mode: 0o600 });
    // No GROK_HOME would mean ~/.grok; a failing call must not guess that.
    fs.mkdirSync(path.join(home, ".grok"), { mode: 0o700 });
    const fallback = path.join(home, ".grok", "trusted_folders.toml");
    fs.writeFileSync(fallback, ours);
    if (fail) adapter.client = { ...adapter.client, getSettings: async () => { throw new Error("T3 settings unavailable"); } };
    await adapter.continue({ threadId: "t1", message: "plain", ...grok });
    assert.equal(fs.readFileSync(fallback, "utf8"), ours, String(fail));
    assert.equal(fs.readFileSync(trustFile, "utf8"), fail ? ours : "", String(fail));
    assert.equal(fs.existsSync(marker), fail, String(fail));
  }
});

test("B3 P3-2 on #115: a table left in another Grok home is removed first, and a failure there refuses before the stop", async (t) => {
  tryGrok(t);
  const { home, workspace, stops, adapter } = setup();
  const first = path.join(home, "grok-a");
  const second = path.join(home, "grok-b");
  const settings = await adapter.client.getSettings();
  settings.providerInstances.grok = { environment: [{ name: "GROK_HOME", value: first }] };
  await adapter.originate({ workspace, message: "hi", ...grok, ...connectors([learn]) });
  const marker = path.join(workspace, GROK_TRUST_MARKER);
  const [fileA, fileB] = [first, second].map(dir => path.join(dir, "trusted_folders.toml"));
  // GROK_HOME moves, and the old file holds a form Tentacles does not edit: refused, nothing changes.
  settings.providerInstances.grok.environment[0].value = second;
  fs.appendFileSync(fileA, "version = 2\n");
  const kept = [fs.readFileSync(fileA, "utf8"), fs.readFileSync(marker, "utf8")];
  await assert.rejects(adapter.continue({ threadId: "t1", message: "again", ...grok, ...connectors([learn]) }), /^Error: Grok trusted_folders\.toml holds a form Tentacles does not edit/);
  assert.deepEqual([fs.readFileSync(fileA, "utf8"), fs.readFileSync(marker, "utf8")], kept);
  assert.equal(fs.existsSync(fileB), false);
  assert.deepEqual(stops, []);
  // Fixed: the old table goes, the new home gets one, and the marker names the new home.
  fs.writeFileSync(fileA, kept[0].replace("version = 2\n", ""));
  await adapter.continue({ threadId: "t1", message: "again", ...grok, ...connectors([learn]) });
  assert.equal(fs.readFileSync(fileA, "utf8"), "");
  assert.ok(fs.readFileSync(fileB, "utf8").includes(`[folders.${JSON.stringify(workspace)}]`));
  assert.match(fs.readFileSync(marker, "utf8"), new RegExp(`^\\d+\\n${second}\\n$`));
});

test("B3 P3-1 on #109: an opencode.json Tentacles did not write refuses before the stop and keeps its bytes", async (t) => {
  tryLab(t, "opencode");
  const { home, workspace, stops, adapter } = setup();
  await adapter.originate({ workspace, message: "plain", ...opencode });
  const file = path.join(workspace, "opencode.json");
  const owner = '{"mcp":{"mine":{"type":"local","command":["x"]}}}\n';
  fs.writeFileSync(file, owner, { mode: 0o644 });
  const text = /^Error: This Bot workspace has an opencode\.json that Tentacles did not write; remove it, then send again$/;
  await assert.rejects(adapter.continue({ threadId: "t1", message: "hi", ...opencode, ...connectors([learn]) }), text);
  await assert.rejects(adapter.continue({ threadId: "t1", message: "hi", ...opencode, ...connectors([]) }), text);
  assert.deepEqual(stops, []);
  assert.equal(fs.readFileSync(file, "utf8"), owner);
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
  fs.rmSync(file);
  await adapter.continue({ threadId: "t1", message: "hi", ...opencode, ...connectors([learn]) });
  const ours = fs.readFileSync(file, "utf8");
  // Our own file is written again; an edited one or a link is not.
  await adapter.continue({ threadId: "t1", message: "again", ...opencode, ...connectors([learn]) });
  assert.equal(fs.readFileSync(file, "utf8"), ours);
  const target = path.join(home, "target.json");
  fs.writeFileSync(target, "{}\n");
  for (const plant of [() => fs.writeFileSync(file, ours.replace("microsoft-learn", "microsoft-learm")), () => { fs.rmSync(file, { force: true }); fs.symlinkSync(target, file); }]) {
    plant();
    const stopped = stops.length;
    await assert.rejects(adapter.continue({ threadId: "t1", message: "again", ...opencode, ...connectors([learn]) }), text);
    assert.equal(stops.length, stopped);
    fs.rmSync(file);
  }
  assert.equal(fs.readFileSync(target, "utf8"), "{}\n");
});

test("B3 P3-3 on #117: a GROK_HOME with a trailing slash is the recorded home, so a second tools turn leaves the owner's file as it is", async (t) => {
  tryGrok(t);
  const { home, workspace, adapter } = setup();
  const grokHome = path.join(home, "grok-home");
  const settings = await adapter.client.getSettings();
  settings.providerInstances.grok = { environment: [{ name: "GROK_HOME", value: `${grokHome}/` }] };
  await adapter.originate({ workspace, message: "hi", ...grok, ...connectors([learn]) });
  const trustFile = path.join(grokHome, "trusted_folders.toml");
  const first = fs.readFileSync(trustFile, "utf8");
  const stat = fs.statSync(trustFile);
  await adapter.continue({ threadId: "t1", message: "again", ...grok, ...connectors([learn]) });
  assert.equal(fs.readFileSync(trustFile, "utf8"), first);
  assert.equal(fs.statSync(trustFile).ino, stat.ino); // not rewritten (a commit renames a new file in)
  assert.match(fs.readFileSync(path.join(workspace, GROK_TRUST_MARKER), "utf8"), new RegExp(`\\n${grokHome}\\n$`));
});

test("B3 P3-4 on #117: with TRY=opencode, a Codex or Claude turn never reads, refuses on or writes an opencode.json", async (t) => {
  tryLab(t, "opencode");
  const { workspace, stops, adapter } = setup();
  await adapter.originate({ workspace, message: "plain", ...codex });
  const file = path.join(workspace, "opencode.json");
  const owner = '{"mcp":{"mine":{"type":"local","command":["x"]}}}\n';
  fs.writeFileSync(file, owner, { mode: 0o644 });
  for (const lab of [codex, claude]) {
    await adapter.continue({ threadId: "t1", message: "docs", ...lab, ...connectors([learn]) });
    await adapter.continue({ threadId: "t1", message: "clear", ...lab, ...connectors([]) });
  }
  assert.equal(fs.readFileSync(file, "utf8"), owner);
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
  assert.equal(fs.existsSync(path.join(workspace, ".jack-opencode-mcp")), false);
  assert.ok(stops.length > 0); // the turns ran
});

test("delta P2-1 on #110: switched off and with no marker, a Grok turn reads nothing outside the Bot workspace", async (t) => {
  const before = process.env.TENTACLES_JACK_TOOLS_TRY;
  delete process.env.TENTACLES_JACK_TOOLS_TRY;
  t.after(() => { if (before !== undefined) process.env.TENTACLES_JACK_TOOLS_TRY = before; });
  const { home, workspace, adapter } = setup();
  const grokHome = path.join(home, "grok-home");
  fs.mkdirSync(grokHome, { mode: 0o700 });
  const trustFile = path.join(grokHome, "trusted_folders.toml");
  // The owner trusted this folder in Grok itself: the same three lines Tentacles would write.
  const owner = `[folders.${JSON.stringify(workspace)}]\ntrusted = true\ndecided_at = 1795247300\n`;
  fs.writeFileSync(trustFile, owner, { mode: 0o600 });
  let reads = 0;
  const settings = { providerInstances: { grok: { environment: [{ name: "GROK_HOME", value: grokHome }] } } };
  adapter.client = { ...adapter.client, getSettings: async () => { reads += 1; return settings; } };
  await adapter.originate({ workspace, message: "plain", ...grok });
  await adapter.continue({ threadId: "t1", message: "plain", ...grok });
  await adapter.continue({ threadId: "t1", message: "clear", ...grok, ...connectors([]) });
  assert.equal(reads, 0);
  assert.equal(fs.readFileSync(trustFile, "utf8"), owner);
  // A marker whose decided_at is not the table's removes nothing either.
  fs.writeFileSync(path.join(workspace, GROK_TRUST_MARKER), "5\n", { mode: 0o600 });
  await adapter.continue({ threadId: "t1", message: "plain", ...grok });
  assert.equal(fs.readFileSync(trustFile, "utf8"), owner);
  assert.equal(fs.existsSync(path.join(workspace, GROK_TRUST_MARKER)), false); // a stale marker is dropped
});

test("delta P2-2 on #110: the untrust removes only the header plus exactly its two keys, and the file stays valid TOML", (t) => {
  const python = spawnSync("python3", ["-c", "import tomllib"]);
  if (python.status !== 0) { t.skip("python3 with tomllib is not available to parse the result"); return; }
  const parse = text => spawnSync("python3", ["-c", "import sys, tomllib; tomllib.loads(sys.stdin.read())"], { input: text }).status === 0;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "grok-untrust-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "trusted_folders.toml");
  const above = '[folders."/a"]\ntrusted = false\ndecided_at = 1\n';
  for (const [middle, removed] of [["", true], ["\n", false], ["# note\n", false]]) {
    for (const keys of ["trusted = true\ndecided_at = 5\n", "decided_at = 5\ntrusted = true\n"]) {
      const text = `${above}[folders."/w"]\n${middle}${keys}`;
      fs.writeFileSync(file, text);
      const plan = planGrokUntrust(home, "/w", "5");
      if (!removed) { assert.equal(plan, null, JSON.stringify(middle)); continue; }
      assert.equal(commitCodexTrust(plan), true);
      const after = fs.readFileSync(file, "utf8");
      assert.equal(after, above);
      assert.ok(parse(after));
    }
  }
  fs.writeFileSync(file, `${above}[folders."/w"]\ntrusted = true\ndecided_at = 6\n`);
  assert.equal(planGrokUntrust(home, "/w", "5"), null); // not the decided_at Tentacles wrote
  assert.equal(planGrokUntrust(path.join(home, "missing"), "/w", "5"), null);
  // B3 P3-1 on #110: a duplicate key after the pair, or a second header, leaves the file untouched.
  for (const extra of ["trusted = true\n", "decided_at = 5\n", '[folders."/w"]\ntrusted = true\ndecided_at = 5\n']) {
    fs.writeFileSync(file, `${above}[folders."/w"]\ntrusted = true\ndecided_at = 5\n${extra}`);
    assert.equal(planGrokUntrust(home, "/w", "5"), null, extra);
  }
});

test("B3 P3-1/P3-3 on #110: the Grok home is T3's last GROK_HOME, absolute only, and a bad one refuses with a fixed text", async () => {
  const client = values => ({ getSettings: async () => ({ providerInstances: { grok: { environment: values.map(value => ({ name: "GROK_HOME", value })) } } }) });
  assert.equal(await grokHomeFor(client(["/first", "/last"]), { home: "/h" }), "/last");
  assert.equal(await grokHomeFor(client(["~/g"]), { home: "/h" }), "/h/g");
  assert.equal(await grokHomeFor(client([""]), { home: "/h" }), "/h/.grok");
  for (const bad of ["relative/g", " /padded", "/padded ", 42, null]) {
    await assert.rejects(grokHomeFor(client([bad]), { home: "/h" }), /^Error: Grok home in T3's grok settings is not an absolute path/, String(bad));
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "grok-home-bad-"));
  fs.writeFileSync(path.join(home, "file"), "");
  fs.symlinkSync(path.join(home, "missing"), path.join(home, "dangling"));
  for (const name of ["file", "dangling"]) {
    assert.throws(() => planGrokTrust(path.join(home, name), "/w"), /^Error: Grok home is not a directory$/, name);
  }
  // A concurrent change names Grok, not Codex.
  const grokHome = path.join(home, "g");
  const plan = planGrokTrust(grokHome, "/w");
  fs.writeFileSync(path.join(grokHome, "trusted_folders.toml"), "# changed\n");
  assert.throws(() => commitCodexTrust(plan), /^Error: Grok trusted_folders\.toml changed while trusting this Bot workspace; try again$/);
  fs.rmSync(home, { recursive: true, force: true });
});

test("KRA-10869: the Grok trust entry respects the owner's file and refuses forms Grok does not write", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "grok-home-"));
  const file = path.join(home, "trusted_folders.toml");
  const own = '[folders."/a"]\ntrusted = true\ndecided_at = 1795247300\n\n[folders."/w"]\ntrusted = false\ndecided_at = 1\n';
  fs.writeFileSync(file, own, { mode: 0o640 });
  // B3 P3-2 on #110: the owner's "no" for this folder refuses rather than running without tools.
  assert.throws(() => planGrokTrust(home, "/w"), /^Error: Grok does not trust this Bot workspace; trust it in Grok first, or run this Bot on Server$/);
  assert.equal(planGrokTrust(home, "/a"), null); // the owner's trust for this folder stays as it is
  assert.equal(commitCodexTrust(planGrokTrust(home, "/v", { now: () => 5000 })), true);
  assert.equal(fs.readFileSync(file, "utf8"), `${own}[folders."/v"]\ntrusted = true\ndecided_at = 5\n`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  for (const text of ['version = 1\n', '[ folders."/w" ]\ntrusted = true\n', '[folders."\\u002fw"]\ntrusted = true\n', '[[folders]]\npath = "/w"\n', '[folders."/a"]\ntrusted = "yes"\n', '[other]\nx = 1\n']) {
    fs.writeFileSync(file, text);
    assert.throws(() => planGrokTrust(home, "/w"), /Grok trusted_folders\.toml holds a form Tentacles does not edit/, text);
    assert.equal(fs.readFileSync(file, "utf8"), text);
  }
  fs.rmSync(file);
  fs.symlinkSync(path.join(home, "elsewhere.toml"), file);
  assert.throws(() => planGrokTrust(home, "/w"), /is a link/);
});

test("KRA-10891: an owner's Codex server named like a Bot's refuses before the stop; the owner's stale agent-jack does not shadow ours", async () => {
  const { home, workspace, sent, stops, adapter } = setup();
  const codexHome = path.join(home, ".codex");
  fs.mkdirSync(codexHome, { mode: 0o700 });
  const file = path.join(codexHome, "config.toml");
  // Codex deep-merges same-named tables: an owner's stdio `jack` plus Bot `url` breaks every Codex config load
  // (codex-cli 0.169.0: "url is not supported for stdio"), and an owner's http `jack` adds its own keys to ours.
  const clash = "The Codex config in the Codex home T3 uses already has a server named like one of this Bot's Jack tools (for example jack), and Codex would merge the two; rename or remove that server there, then send again";
  const form = "The Codex config in the Codex home T3 uses keeps servers in a form Tentacles does not read; write each server as its own [mcp_servers.<name>] table, then send again";
  for (const [owner, message] of [['[mcp_servers.jack]\ncommand = "owner-jack"\n', clash], ['[mcp_servers."jack"]\nurl = "https://owner.example/mcp"\nbearer_token_env_var = "OWNER_TOKEN"\n', clash], ['mcp_servers.jack.enabled = false\n', clash], ['[mcp_servers.linear.env]\nX = "1"\n', clash], ['mcp_servers = { other = { command = "x" } }\n', form], ['["mcp_servers".other]\ncommand = "x"\n', form], ['[mcp_servers."\\u006aack"]\ncommand = "x"\n', form], ['["\\u006dcp_servers".jack]\ncommand = "x"\n', form], ['"\\u006dcp_servers".jack.command = "x"\n', form], ['developer_instructions = """\n[x]\n"""\nmcp_servers.jack.command = "x"\n', clash]]) {
    fs.writeFileSync(file, owner, { mode: 0o640 });
    await assert.rejects(async () => adapter.originate({ workspace, message: "hi", ...codex, ...connectors([jack, linear, learn]) }), { message }, owner);
    assert.equal(fs.readFileSync(file, "utf8"), owner);
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
    assert.deepEqual([sent, stops], [[], []]);
    assert.equal(fs.existsSync(path.join(workspace, ".codex", "config.toml")), false);
  }
  // The Founder's shape: the old static `agent-jack` road plus servers of his own. No name clash, so the
  // Bot's `jack` is the Bot's alone; the owner's tables stay byte for byte (only the folder trust is appended).
  const owner = '[mcp_servers.agent-jack]\ncommand = "agent-jack-mcp"\nenv_vars = ["AGENT_JACK_TOKEN"]\n\n[mcp_servers.mine]\ncommand = "fails-to-start"\n';
  fs.writeFileSync(file, owner, { mode: 0o640 });
  await adapter.originate({ workspace, message: "hi", ...codex, ...connectors([jack, learn]) });
  assert.ok(fs.readFileSync(file, "utf8").startsWith(owner));
  assert.deepEqual([...codexServerNames(fs.readFileSync(file, "utf8")).names], ["agent-jack", "mine"]);
  assert.match(fs.readFileSync(path.join(workspace, ".codex", "config.toml"), "utf8"), /^\[mcp_servers\.jack\]$/m);
  // A turn without tools for another lab never reads the Codex home.
  fs.writeFileSync(file, '[mcp_servers.jack]\ncommand = "owner-jack"\n');
  await adapter.continue({ threadId: "t1", message: "docs", ...claude, ...connectors([jack]) });
});

test("KRA-10891: codexServerNames reads every form Codex accepts for a server name", () => {
  const names = text => [...codexServerNames(text).names];
  assert.deepEqual(names('mcp_servers.d.url = "u"\n[mcp_servers.a]\n[mcp_servers."b"]\n[mcp_servers.\'c\'.env]\n[mcp_servers]\ne = { url = "u" }\n[other]\nf = 1\n'), ["d", "a", "b", "c", "e"]);
  assert.equal(codexServerNames('mcp_servers = { a = {} }\n').inline, true);
  assert.deepEqual(names('[projects."/w"]\ntrust_level = "trusted"\n# [mcp_servers.x]\n'), []);
  // B3 P3-1 on #116: one row per form Codex 0.169.0 reads as server `jack`. A quoted root or an escaped name is `form`.
  const read = text => { const r = codexServerNames(text); return { names: [...r.names], inline: r.inline, form: r.form }; };
  for (const [text, want] of [
    ['["mcp_servers".jack]\ncommand = "x"\n', { names: ["jack"], inline: false, form: true }],
    ["['mcp_servers'.jack]\ncommand = \"x\"\n", { names: ["jack"], inline: false, form: true }],
    ['["mcp_servers"]\njack = { command = "x" }\n', { names: ["jack"], inline: false, form: true }],
    ['"mcp_servers".jack.command = "x"\n', { names: ["jack"], inline: false, form: true }],
    ['[mcp_servers."\\u006aack"]\ncommand = "x"\n', { names: [], inline: false, form: true }],
    ['[ mcp_servers . jack ]\ncommand = "x"\n', { names: ["jack"], inline: false, form: false }],
    ['\uFEFF[mcp_servers.jack]\r\ncommand = "x"\r\n', { names: ["jack"], inline: false, form: false }],
    ['mcp_servers = { jack = { command = "x" } }\n', { names: [], inline: true, form: false }],
  ]) assert.deepEqual(read(text), want, text);
  // B3 P3-2 on #116: forms Codex does not read as a server name.
  for (const text of [
    '[projects."/w"]\nmcp_servers.jack.command = "x"\n', // a dotted key under another table belongs to that table
    '[[mcp_servers.jack]]\ncommand = "x"\n', // an array of tables
    '[profiles.p]\nmcp_servers = { jack = {} }\n', // inline under a profile
    '[profiles.p.mcp_servers.jack]\ncommand = "x"\n',
  ]) assert.deepEqual(read(text), { names: [], inline: false, form: false }, text);
  // B3 P3-1 on #116: a `[` line inside a multi-line string is not a header (codex-cli 0.169.0 reads `jack` in each).
  for (const [text, want] of [
    ['developer_instructions = """\n[x]\n"""\nmcp_servers.jack.command = "x"\n', ["jack"]],
    ['developer_instructions = """\n[x]\n"""\nmcp_servers.jack.url = "u"\nmcp_servers.jack.bearer_token_env_var = "OWNER_TOKEN_NAME"\n', ["jack"]],
    ['[mcp_servers]\nother = { command = "x", args = ["""\n[y]\n"""] }\njack = { command = "x" }\n', ["other", "jack"]],
    ["notes = '''\n[mcp_servers.fake]\n'''\n[mcp_servers.real]\n", ["real"]],
    ['notes = """\nno brackets here \\""" still inside\n"""\n[mcp_servers.jack]\n', ["jack"]], // no [ line: unchanged
    ['a = "x\"\"\"" # """\n[mcp_servers.jack]\n', ["jack"]], // quotes in a basic string or a comment open nothing
  ]) assert.deepEqual(read(text).names, want, text);
  // B3 P3-2 on #116: an escaped root key, as a header and as a dotted key, is `form`.
  for (const text of ['["\\u006dcp_servers".jack]\ncommand = "x"\n', '"\\u006dcp_servers".jack.command = "x"\n']) {
    assert.deepEqual(read(text), { names: [], inline: false, form: true }, text);
  }
});

// Every row a B3 ran against codex-cli 0.169.0 (`codex mcp get jack`, throwaway homes, fake values, no turn),
// with what Codex itself said: "jack" = it loads server jack (the reader must refuse), "none" = it does not,
// "broken" = Codex refuses to load the whole file (refusing it too is right).
const CODEX_ROWS = [
  // B3 P2-1 on #117 (a closing quote run, then more on the line)
  ['a = ["""q"""", """\n[x]\n"""]\nmcp_servers.jack.command = "x"\n', "jack"],
  ["a = ['''q'''', '''\n[x]\n''']\nmcp_servers.jack.command = \"x\"\n", "jack"],
  ['[mcp_servers]\nother = { command = "x", args = ["""say "hi"""", """\n[y]\n"""] }\njack = { command = "x" }\n', "jack"],
  ['x = { a = """q"""", b = """\n[x]\n""" }\nmcp_servers.jack.command = "x"\n', "jack"],
  ["x = { a = '''q'''', b = '''\n[x]\n''' }\nmcp_servers.jack.command = \"x\"\n", "jack"],
  ['x = { a = """q"""", b = """\nnone\n""" }\nmcp_servers.jack.command = "x"\n', "jack"],
  // B3 P2-2 on #117 (a `[` line inside a multi-line array)
  ['arr = [\n  [1, 2],\n]\nmcp_servers.jack.command = "x"\n', "jack"],
  ['arr = [\n[1],\n]\nmcp_servers.jack.command = "x"\n', "jack"],
  // B3 delta on #116 (multi-line strings)
  ['developer_instructions = """\n[x]\n"""\nmcp_servers.jack.command = "x"\n', "jack"],
  ['developer_instructions = """\n[x]\n"""\nmcp_servers.jack.url = "u"\nmcp_servers.jack.bearer_token_env_var = "OWNER_TOKEN_NAME"\n', "jack"],
  ['[mcp_servers]\nother = { command = "x", args = ["""\n[y]\n"""] }\njack = { command = "x" }\n', "jack"],
  // B3 on #116 (forms)
  ['["mcp_servers".jack]\ncommand = "x"\n', "jack"],
  ["['mcp_servers'.jack]\ncommand = \"x\"\n", "jack"],
  ['["mcp_servers"]\njack = { command = "x" }\n', "jack"],
  ['"mcp_servers".jack.command = "x"\n', "jack"],
  ['[mcp_servers."\\u006aack"]\ncommand = "x"\n', "jack"],
  ['["\\u006dcp_servers".jack]\ncommand = "x"\n', "jack"],
  ['"\\u006dcp_servers".jack.command = "x"\n', "jack"],
  ['[ mcp_servers . jack ]\ncommand = "x"\n', "jack"],
  ['[\tmcp_servers.jack\t]\ncommand = "x"\n', "jack"],
  ['[mcp_servers.jack] # mine\ncommand = "x"\n', "jack"],
  ['\uFEFF[mcp_servers.jack]\r\ncommand = "x"\r\n', "jack"],
  ["[mcp_servers.'jack']\ncommand = \"x\"\n", "jack"],
  ['[mcp_servers]\n"jack" = { command = "x" }\n', "jack"],
  ['[mcp_servers]\njack.command = "x"\n', "jack"],
  ['mcp_servers.jack = { command = "x" }\n', "jack"],
  ['[mcp_servers.jack.env]\nX = "1"\n', "broken"],
  [`# ${"c".repeat(2 * 1024 * 1024)}\n[mcp_servers.jack]\ncommand = "x"\n`, "jack"],
  ['[projects."/w"]\nmcp_servers.jack.command = "x"\n', "none"],
  ['[profiles.p]\nmcp_servers = { jack = {} }\n', "none"],
  ['[profiles.p.mcp_servers.jack]\ncommand = "x"\n', "none"],
  ['[mcp_servers.JACK]\ncommand = "x"\n', "none"],
  ["", "none"],
  ['[other]\nx = 1\n', "none"],
  ['[mcp_servers]\n[other]\njack = 1\n', "none"],
  ['notes = """\n[mcp_servers.jack]\n"""\n', "none"],
  ["notes = '''\n[mcp_servers.jack]\n'''\n", "none"],
  // B3 P3-1 on #117 (2nd review): a # inside a ''' string is text, not a comment
  ["notes = '''#\n'''\n[mcp_servers.other]\ncommand = \"x\"\n", "none"],
  ["notes = '''#\n'''\nmcp_servers.jack.command = \"x\"\n", "jack"],
  ['a = "x\\"\\"\\"" # """\n[mcp_servers.other]\ncommand = "x"\n', "none"],
];

test("B3 P2-1/P2-2 on #117: the reader agrees with Codex on every row a review ran", () => {
  for (const [text, codexSays] of CODEX_ROWS) {
    const { names, inline, form } = codexServerNames(text);
    assert.equal(names.has("jack") || inline || form, codexSays !== "none", JSON.stringify(text.slice(0, 120)));
  }
  // B3 P3-1 on #117: a file that ends inside a string or an open value is not TOML: `form`, nothing parsed.
  for (const text of ['x = """\n[mcp_servers.other]\n', "x = '''\n", "x = [\n1,\n", "x = { a = [1\n", 'x = "open\n[mcp_servers.jack]\n', "x = ]\n", 'x = """q""""""\n']) {
    assert.equal(codexServerNames(text).form, true, JSON.stringify(text));
  }
});

test("B3 P2-1/P2-2 on #117: on 200 seeded files of strings, quote runs, comments, nested values and CRLF, a clash after them is always found and never invented", async () => {
  const { codexTomlFiles } = await import("./fixtures/codex-toml-gen.mjs");
  const files = codexTomlFiles(200, 10891);
  assert.equal(files.filter(file => file.clash).length, 100);
  for (const [n, { text, clash }] of files.entries()) {
    const { names, inline, form } = codexServerNames(text);
    assert.equal(form, false, `file ${n} is valid TOML`);
    assert.equal(inline, false, `file ${n}`);
    assert.equal(names.has("jack"), clash, `file ${n}: ${JSON.stringify(text.slice(0, 200))}`);
  }
});

// B3 P2-1 on #117 (2nd review): how codex-cli 0.169.0 reads a -c override, each checked with a
// throwaway HOME, CODEX_HOME and XDG_CONFIG_HOME and `codex <args> mcp get jack --json` (no turn):
// "jack" = Codex loaded a server jack, "none" = it did not, "error" = Codex refused to start.
const LAUNCH_ARG_ROWS = [
  ['-c mcp_servers.jack.command="x"', "jack"],
  ["-c 'mcp_servers={jack={command=\"x\"}}'", "jack"],
  ["-c 'mcp_servers.jack={command=\"x\"}'", "jack"],
  ["-c ' mcp_servers.jack.command=\"x\"'", "jack"],
  ["-c 'mcp_servers.jack.command =\"x\"'", "jack"],
  ["-c 'mcp_servers.jack.command= \"x\"'", "jack"],
  ["-c mcp_servers.jack.command=x", "jack"],
  ["--config mcp_servers.jack.command=x", "jack"],
  ["--config=mcp_servers.jack.command=x", "jack"],
  ["-cmcp_servers.jack.command=x", "jack"],
  ["-c=mcp_servers.jack.command=x", "jack"],
  ["-c 'mcp_servers.jack.command=\"x\" '", "jack"],
  ['-c mcp_servers.jack.command="x"=y', "jack"],
  ["-c mcp_servers.jack.command=x -c mcp_servers.jack.enabled=false", "jack"],
  ["-c '\"mcp_servers\".jack.command=\"x\"'", "none"],
  ["-c \"'mcp_servers'.jack.command=x\"", "none"],
  ["-c 'mcp_servers.\"jack\".command=\"x\"'", "none"],
  ["-c \"mcp_servers.'jack'.command=x\"", "none"],
  ["-c 'mcp_servers .jack.command=x'", "none"],
  ["-c 'mcp_servers. jack.command=x'", "none"],
  ["-c '\"mcp\\u005fservers\".jack.command=x'", "none"],
  ["-c 'mcp_servers.\"ja\\u0063k\".command=x'", "none"],
  ["-c .mcp_servers.jack.command=x", "none"],
  ["-c mcp_servers.jack", "error"],
  ["-c mcp_servers..jack.command=x", "error"],
  // Harmless: a plain bare dotted key outside mcp_servers.
  ['-c model="o3"', "none", false],
  ["-c thread_unload_delay_secs=0", "none", false], // T3 passes this one itself
  ["-c profiles.p.mcp_servers.jack.command=x", "none", false],
  ["-c MCP_SERVERS.jack.command=x", "none", false],
  ["-c mcp-servers.jack.command=x", "none", false],
];

test("B3 P2-1 on #117: a Codex launch argument override that is not a plain key outside mcp_servers refuses; every row Codex loads jack from refuses", () => {
  const refusal = "T3's Codex launch arguments carry a config override Tentacles cannot check (any mcp_servers key, a quoted or spaced key, an unclosed quote, or a hidden launch-argument entry); move server definitions from T3's Codex launch arguments into the Codex config file, then send again";
  const at = launchArgs => ({ providerInstances: { codex: { config: { launchArgs } } } });
  for (const [args, codexSaw, refuses = true] of LAUNCH_ARG_ROWS) {
    assert.ok(refuses || codexSaw !== "jack", args);
    if (refuses) assert.throws(() => checkCodexLaunchArgs(at(args)), { message: refusal }, args);
    else assert.doesNotThrow(() => checkCodexLaunchArgs(at(args)), args);
  }
  // A quote left open cannot be split safely; a value that is not text cannot be read.
  for (const args of ["-c 'model=o3", '-c "model=o3', "-c model=o3 '", 42]) assert.throws(() => checkCodexLaunchArgs(at(args)), { message: refusal }, String(args));
  // The legacy setting, and the instance environment entry T3 lets win; a hidden value refuses.
  assert.throws(() => checkCodexLaunchArgs({ providers: { codex: { launchArgs: "-c mcp_servers.jack.url=x" } } }), { message: refusal });
  const env = entry => ({ providerInstances: { codex: { config: { launchArgs: '-c model="o3"' }, environment: [{ name: "OTHER", value: "-c mcp_servers.x=1" }, entry] } } });
  assert.throws(() => checkCodexLaunchArgs(env({ name: "T3CODE_CODEX_LAUNCH_ARGS", value: "-c mcp_servers.jack.url=x" })), { message: refusal });
  for (const hidden of [{ valueRedacted: true }, { sensitive: true, value: "x" }]) assert.throws(() => checkCodexLaunchArgs(env({ name: "T3CODE_CODEX_LAUNCH_ARGS", ...hidden })), { message: refusal });
  assert.doesNotThrow(() => checkCodexLaunchArgs(env({ name: "T3CODE_CODEX_LAUNCH_ARGS", value: "-c model=o3" })));
  for (const nothing of [undefined, {}, at(""), at(undefined)]) assert.doesNotThrow(() => checkCodexLaunchArgs(nothing));
});

test("B3 P2-1 on #117: a launch argument server override refuses before the stop and any write; with no list or on another lab it is never read", async () => {
  const { home, workspace, sent, stops, adapter, settings, codexFiles } = setup();
  const codexHome = path.join(home, ".codex");
  fs.mkdirSync(codexHome, { mode: 0o700 });
  const file = path.join(codexHome, "config.toml");
  const owner = '[mcp_servers.mine]\ncommand = "x"\n';
  fs.writeFileSync(file, owner, { mode: 0o640 });
  const config = settings.providerInstances.codex.config;
  for (const [args, environment] of [['-c mcp_servers.jack.command="x"', undefined], ["", [{ name: "T3CODE_CODEX_LAUNCH_ARGS", value: "--config=mcp_servers.linear.url=x" }]], ["", [{ name: "T3CODE_CODEX_LAUNCH_ARGS", valueRedacted: true }]]]) {
    config.launchArgs = args;
    settings.providerInstances.codex.environment = environment;
    await assert.rejects(async () => adapter.originate({ workspace, message: "hi", ...codex, ...connectors([jack, linear]) }), /launch arguments/, args);
    await assert.rejects(async () => adapter.continue({ threadId: "t1", message: "hi", ...codex, ...connectors([jack]) }), /launch arguments/, args);
    assert.deepEqual([sent, stops], [[], []]);
    assert.equal(fs.readFileSync(file, "utf8"), owner);
    assert.equal(fs.existsSync(path.join(workspace, ".codex", "config.toml")), false);
  }
  delete settings.providerInstances.codex.environment;
  let reads = 0;
  Object.defineProperty(config, "launchArgs", { configurable: true, get() { reads += 1; return '-c mcp_servers.jack.command="x"'; } });
  // A FIFO service.env would refuse if it were read (B3 P2-1 on #117, 3rd review).
  fs.mkdirSync(path.dirname(codexFiles.serviceEnv));
  execFileSync("mkfifo", [codexFiles.serviceEnv]);
  await adapter.originate({ workspace, message: "hi", ...codex, ...connectors([]) });
  await adapter.continue({ threadId: "t1", message: "hi", ...claude, ...connectors([jack]) });
  assert.equal(reads, 0);
  fs.rmSync(codexFiles.serviceEnv);
  Object.defineProperty(config, "launchArgs", { configurable: true, writable: true, value: "-c model=o3 --enable x" });
  await adapter.continue({ threadId: "t1", message: "hi", ...codex, ...connectors([jack]) });
  assert.match(fs.readFileSync(path.join(workspace, ".codex", "config.toml"), "utf8"), /^\[mcp_servers\.jack\]$/m);
});

test("B3 P2-1 on #117 (3rd review): with the Codex home field blank, an instance CODEX_HOME is the home T3 uses; the name check and the trust both use it", async () => {
  const { home, workspace, sent, stops, adapter, settings, codexFiles } = setup();
  const config = settings.providerInstances.codex.config;
  config.homePath = "";
  // The reviewer's row, checked with codex-cli 0.169.0: Codex started with CODEX_HOME=<owner> merges the
  // owner's bearer_token_env_var into the Bot's jack. The first entry loses: the last string entry wins.
  const ownerHome = path.join(home, "owner", ".codex");
  fs.mkdirSync(ownerHome, { recursive: true, mode: 0o700 });
  const file = path.join(ownerHome, "config.toml");
  const owner = '[mcp_servers.jack]\nbearer_token_env_var = "FAKE_OWNER_VAR"\n';
  fs.writeFileSync(file, owner, { mode: 0o640 });
  settings.providerInstances.codex.environment = [{ name: "CODEX_HOME", value: path.join(home, "first") }, { name: "OTHER", value: "x" }, { name: "CODEX_HOME", value: ownerHome }];
  const clash = "The Codex config in the Codex home T3 uses already has a server named like one of this Bot's Jack tools (for example jack), and Codex would merge the two; rename or remove that server there, then send again";
  const field = "T3 sets the Codex home in a way Tentacles has not proven equal to its own (for example a ~ home with HOME in T3's service.env, a hidden, blank or relative CODEX_HOME, or unreadable settings); put the absolute path of the Codex home folder into the CODEX_HOME path field of T3's Codex settings and leave the shadow home field blank, then send again";
  await assert.rejects(async () => adapter.originate({ workspace, message: "hi", ...codex, ...connectors([jack]) }), { message: clash });
  await assert.rejects(async () => adapter.continue({ threadId: "t1", message: "hi", ...codex, ...connectors([jack]) }), { message: clash });
  // A home Tentacles cannot read, or one T3 takes from HOME or service.env, refuses with one fixed text.
  const hidden = [
    [[{ name: "CODEX_HOME", value: ownerHome }, { name: "CODEX_HOME", valueRedacted: true }]],
    [[{ name: "CODEX_HOME", sensitive: true, value: ownerHome }]],
    [[{ name: "CODEX_HOME", value: { secretRef: "x" } }]],
    [[{ name: "HOME", value: path.join(home, "owner") }]],
    [[{ name: "HOME", valueRedacted: true }]],
    [[], "CODEX_HOME=/somewhere\n"],
    [[], "HOME=/somewhere\n"],
    [[{ name: "CODEX_HOME", value: ` ${ownerHome}` }]], // T3 does not trim it
    [[{ name: "CODEX_HOME", value: "relative/.codex" }]], // T3 resolves it against its own folder
  ];
  fs.mkdirSync(path.dirname(codexFiles.serviceEnv));
  for (const [environment, serviceEnv] of hidden) {
    settings.providerInstances.codex.environment = environment;
    if (serviceEnv) fs.writeFileSync(codexFiles.serviceEnv, serviceEnv); else fs.rmSync(codexFiles.serviceEnv, { force: true });
    await assert.rejects(async () => adapter.originate({ workspace, message: "hi", ...codex, ...connectors([jack]) }), { message: field }, JSON.stringify(environment));
  }
  // service.env launch arguments are checked like T3's own; a FIFO service.env cannot be read.
  fs.writeFileSync(codexFiles.serviceEnv, "T3CODE_CODEX_LAUNCH_ARGS='-c mcp_servers.jack.url=x'\n");
  settings.providerInstances.codex.environment = [{ name: "CODEX_HOME", value: ownerHome }];
  await assert.rejects(async () => adapter.originate({ workspace, message: "hi", ...codex, ...connectors([jack]) }), /launch arguments carry a config override Tentacles cannot check/);
  fs.rmSync(codexFiles.serviceEnv);
  execFileSync("mkfifo", [codexFiles.serviceEnv]);
  await assert.rejects(async () => adapter.originate({ workspace, message: "hi", ...codex, ...connectors([jack]) }), { message: field });
  fs.rmSync(codexFiles.serviceEnv);
  assert.deepEqual([sent, stops], [[], []]);
  assert.equal(fs.readFileSync(file, "utf8"), owner);
  assert.equal(fs.existsSync(path.join(workspace, ".codex", "config.toml")), false);
  // Without the clash, the trust goes into the same owner home, and the default home stays untouched.
  fs.writeFileSync(file, '[mcp_servers.mine]\ncommand = "x"\n');
  settings.providerInstances.codex.environment = [{ name: "CODEX_HOME", value: ownerHome }, { name: "HOME", value: "/elsewhere" }];
  await adapter.originate({ workspace, message: "hi", ...codex, ...connectors([jack]) });
  assert.ok(fs.readFileSync(file, "utf8").includes(`[projects.${JSON.stringify(workspace)}]`));
  assert.equal(fs.existsSync(path.join(home, ".codex")), false);
});

test("B3 P2-1 on #117 (3rd review): doctor's Codex home follows T3 0.1.11, field first, then the last readable instance CODEX_HOME, never in managed mode", () => {
  const home = "/home/owner";
  const at = (config, environment) => codexHomeFromSettings({ providerInstances: { codex: { config, environment } } }, { home });
  assert.equal(at({ homePath: "" }), "/home/owner/.codex"); // the unchanged default
  assert.equal(at({}), "/home/owner/.codex");
  assert.equal(at({ homePath: "/field" }, [{ name: "CODEX_HOME", value: "/env" }]), "/field");
  assert.equal(at({ homePath: " " }, [{ name: "CODEX_HOME", value: "/a" }, { name: "CODEX_HOME", value: "~/b" }]), "/home/owner/b");
  assert.equal(at({ homePath: "", setupMode: "managed" }, [{ name: "CODEX_HOME", value: "/env" }]), "/home/owner/.codex");
  assert.equal(at({ homePath: "" }, [{ name: "CODEX_HOME", valueRedacted: true }]), "/home/owner/.codex");
  // Doctor only: a Bot turn with a list uses codexHomeAllowed (the closed table below), which refuses
  // a blank last CODEX_HOME such as " " (fifth review P2-2: T3 hands Codex <cwd>/" ").
});

// EACCES on one path, also when the tests run as root (CI), where mode 0000 still reads.
async function withEacces(file, run) {
  const { openSync } = fs;
  fs.openSync = (target, ...rest) => {
    if (String(target) === file) throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: "EACCES" });
    return openSync(target, ...rest);
  };
  syncBuiltinESMExports();
  try { return await run(); } finally { fs.openSync = openSync; syncBuiltinESMExports(); }
}

// KRA-10891: Table 2 of the README (Local · Codex), one entry per row. "svc" is T3's
// service.env as file text (absent when undefined, or a FIFO, folder, oversize or 0000 file).
const OWN = "/home/owner";
const S = (config, environment, extra = {}) => ({ providerInstances: { codex: { config, ...(environment ? { environment } : {}) } }, ...extra });
const CH = value => ({ name: "CODEX_HOME", value });
const REFUSE = "codex_home_field";
const CODEX_HOME_TABLE = [
  [1, "field absolute, direct", S({ homePath: "/field" }), undefined, "/field"],
  [1, "field absolute, managed, HOME and hidden CODEX_HOME entries, HOME in svc", S({ homePath: "/field", setupMode: "managed" }, [{ name: "HOME", value: "/x" }, { name: "CODEX_HOME", valueRedacted: true }]), "HOME=/svc\nCODEX_HOME=/svc\n", "/field"],
  [1, "field absolute padded (T3's schema trims it)", S({ homePath: "  /field  " }), undefined, "/field"],
  [2, "field ~, no HOME in svc", S({ homePath: "~" }), undefined, OWN],
  [2, "field ~/x, a HOME entry, no HOME in svc", S({ homePath: "~/x" }, [{ name: "HOME", value: "/x" }]), "OTHER=1\n", `${OWN}/x`],
  [3, "P2-1: field ~/x, HOME in svc", S({ homePath: "~/x" }), "HOME=/svc\n", REFUSE],
  [3, "P2-1: field ~, HOME in svc", S({ homePath: "~" }), "HOME=/svc\n", REFUSE],
  [3, "field ~/x, managed, HOME in svc", S({ homePath: "~/x", setupMode: "managed" }), "HOME=/svc\n", REFUSE],
  [4, "managed, field blank, no HOME in svc", S({ homePath: "", setupMode: "managed" }, [CH("/env")]), undefined, `${OWN}/.codex`],
  [5, "P2-1: managed, field blank, HOME in svc", S({ homePath: "", setupMode: "managed" }), "HOME=/svc\n", REFUSE],
  [6, "direct, the last of two absolute CODEX_HOME entries", S({ homePath: "" }, [CH("/a"), { name: "OTHER", value: "x" }, CH("/b")]), undefined, "/b"],
  [6, "direct, absolute CODEX_HOME, HOME entry and HOME/CODEX_HOME in svc", S({ homePath: " " }, [{ name: "HOME", value: "/x" }, CH("/b")]), "HOME=/svc\nCODEX_HOME=/svc\n", "/b"],
  [7, "direct, last CODEX_HOME ~/b, no HOME in svc", S({ homePath: "" }, [CH("/a"), CH("~/b")]), undefined, `${OWN}/b`],
  [7, "direct, last CODEX_HOME ~, no HOME in svc", S({}, [CH("~")]), undefined, OWN],
  [8, "P2-1: direct, CODEX_HOME ~/x, HOME in svc", S({ homePath: "" }, [CH("~/x")]), "HOME=/svc\n", REFUSE],
  [8, "P2-1: direct, CODEX_HOME ~, HOME in svc", S({ homePath: "" }, [CH("~")]), "HOME=/svc\n", REFUSE],
  [9, "a redacted CODEX_HOME before a readable one", S({ homePath: "" }, [{ name: "CODEX_HOME", valueRedacted: true }, CH("/b")]), undefined, REFUSE],
  [9, "a sensitive CODEX_HOME", S({ homePath: "" }, [{ name: "CODEX_HOME", sensitive: true, value: "/b" }]), undefined, REFUSE],
  [9, "a CODEX_HOME that is not a string", S({ homePath: "" }, [{ name: "CODEX_HOME", value: { secretRef: "x" } }]), undefined, REFUSE],
  [10, "P2-2: last CODEX_HOME one space", S({ homePath: "" }, [CH("/a"), CH(" ")]), undefined, REFUSE],
  [10, "P2-2: last CODEX_HOME tab and newline", S({ homePath: "" }, [CH("\t\n")]), undefined, REFUSE],
  [10, "last CODEX_HOME padded", S({ homePath: "" }, [CH(" /a")]), undefined, REFUSE],
  [10, "last CODEX_HOME relative", S({ homePath: "" }, [CH("relative/.codex")]), undefined, REFUSE],
  [10, "last CODEX_HOME ~\\x", S({ homePath: "" }, [CH("~\\x")]), undefined, REFUSE],
  [10, "last CODEX_HOME ~user/x", S({ homePath: "" }, [CH("~user/x")]), undefined, REFUSE],
  [11, "last CODEX_HOME exactly empty", S({ homePath: "" }, [CH("/a"), CH("")]), undefined, REFUSE],
  [12, "direct, no entries, service.env absent", S({ homePath: "" }), undefined, `${OWN}/.codex`],
  [12, "direct, other entries only, other svc names", S({}, [{ name: "OTHER", value: "x" }]), "OTHER=x\nT3CODE_CODEX_LAUNCH_ARGS=\n", `${OWN}/.codex`],
  [13, "direct, no CODEX_HOME, a HOME entry", S({ homePath: "" }, [{ name: "HOME", value: "/x" }]), undefined, REFUSE],
  [13, "direct, no CODEX_HOME, a hidden HOME entry", S({ homePath: "" }, [{ name: "HOME", valueRedacted: true }]), undefined, REFUSE],
  [14, "direct, no instance CODEX_HOME, CODEX_HOME in svc", S({ homePath: "" }), "CODEX_HOME=/svc\n", REFUSE],
  [14, "direct, no instance CODEX_HOME, HOME in svc", S({ homePath: "" }), "HOME=/svc\n", REFUSE],
  [15, "an entry codex_home", S({ homePath: "" }, [{ name: "codex_home", value: "/x" }]), undefined, REFUSE],
  [15, "an entry Home with a ~ field", S({ homePath: "~/x" }, [{ name: "Home", value: "/x" }]), undefined, REFUSE],
  [15, "svc home, managed", S({ homePath: "", setupMode: "managed" }), "home=/svc\n", REFUSE],
  [16, "svc a FIFO", S({ homePath: "~/x" }), "fifo", REFUSE],
  [16, "svc a folder", S({ homePath: "" }), "dir", REFUSE],
  [16, "svc over 64 KiB", S({ homePath: "" }), "big", REFUSE],
  [16, "svc unreadable (EACCES)", S({ homePath: "" }), "eacces", REFUSE],
  [17, "settings call failed", undefined, undefined, REFUSE],
  [17, "no providerInstances", {}, undefined, REFUSE],
  [17, "providerInstances.codex null", { providerInstances: { codex: null } }, undefined, REFUSE],
  [17, "providerInstances.codex an array", { providerInstances: { codex: [] } }, undefined, REFUSE],
  [17, "config an array", { providerInstances: { codex: { config: [] } } }, undefined, REFUSE],
  [17, "environment an object", { providerInstances: { codex: { config: {}, environment: {} } } }, undefined, REFUSE],
  [17, "homePath a number", S({ homePath: 1 }), undefined, REFUSE],
  [18, "field relative", S({ homePath: "x/.codex" }), undefined, REFUSE],
  [18, "field ~user/x", S({ homePath: "~user/x" }), undefined, REFUSE],
  [18, "field ~\\x", S({ homePath: "~\\x" }), undefined, REFUSE],
  [19, "no instance field, a legacy providers.codex.homePath", S({}, undefined, { providers: { codex: { homePath: "/legacy" } } }), undefined, REFUSE],
  [19, "no instance field, a legacy homePath that is not text", S({}, undefined, { providers: { codex: { homePath: 1 } } }), undefined, REFUSE],
  [12, "no instance field, a blank legacy homePath", S({}, undefined, { providers: { codex: { homePath: "" } } }), undefined, `${OWN}/.codex`],
  [20, "shadow home set, with row 1 (field absolute)", S({ homePath: "/field", shadowHomePath: "/shadow" }), undefined, REFUSE],
  [20, "shadow home set, with row 2 (field ~/x)", S({ homePath: "~/x", shadowHomePath: "~/shadow" }), undefined, REFUSE],
  [20, "shadow home set, with row 4 (managed, field blank)", S({ homePath: "", setupMode: "managed", shadowHomePath: "/shadow" }), undefined, REFUSE],
  [20, "shadow home set, with row 6 (absolute CODEX_HOME)", S({ homePath: "", shadowHomePath: "/shadow" }, [CH("/b")]), undefined, REFUSE],
  [20, "shadow home set, with row 7 (CODEX_HOME ~/b)", S({ homePath: "", shadowHomePath: "/shadow" }, [CH("~/b")]), undefined, REFUSE],
  [20, "shadow home set, with row 12 (nothing else set)", S({ homePath: "", shadowHomePath: "/shadow" }), undefined, REFUSE],
  [20, "shadow home a non-string", S({ homePath: "/field", shadowHomePath: 1 }), undefined, REFUSE],
  [1, "shadow home blank passes", S({ homePath: "/field", shadowHomePath: "" }), undefined, "/field"],
  [12, "shadow home whitespace only passes as blank", S({ homePath: "", shadowHomePath: "  " }), undefined, `${OWN}/.codex`],
];

test("KRA-10891 Codex home allow-list: every row of the closed table", async () => {
  const field = "T3 sets the Codex home in a way Tentacles has not proven equal to its own (for example a ~ home with HOME in T3's service.env, a hidden, blank or relative CODEX_HOME, or unreadable settings); put the absolute path of the Codex home folder into the CODEX_HOME path field of T3's Codex settings and leave the shadow home field blank, then send again";
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-home-table-")));
  const rows = new Set();
  try {
    for (const [row, name, settings, svc, expected] of CODEX_HOME_TABLE) {
      rows.add(row);
      const file = path.join(root, `service-${rows.size}-${name.length}.env`);
      fs.rmSync(file, { recursive: true, force: true });
      if (svc === "fifo") execFileSync("mkfifo", [file]);
      else if (svc === "dir") fs.mkdirSync(file);
      else if (svc === "big") fs.writeFileSync(file, `OTHER=${"x".repeat(64 * 1024)}\n`);
      else if (svc === "eacces") fs.writeFileSync(file, "OTHER=1\n");
      else if (svc !== undefined) fs.writeFileSync(file, svc);
      const home = () => codexHomeAllowed(settings, readT3ServiceEnv(file), { home: OWN });
      const run = svc === "eacces" ? () => withEacces(file, home) : async () => home();
      if (expected === REFUSE) await assert.rejects(run, { message: field }, `row ${row}: ${name}`);
      else assert.equal(await run(), expected, `row ${row}: ${name}`);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  assert.deepEqual([...rows].sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 1));
  // Row 17 on a real turn: a failing settings call refuses before the stop and any write.
  const { workspace, sent, stops, adapter } = setup();
  adapter.client = { getSettings: async () => { throw new Error("settings unavailable"); } };
  await assert.rejects(async () => adapter.originate({ workspace, message: "hi", ...codex, ...connectors([jack]) }), { message: field });
  assert.deepEqual([sent, stops], [[], []]);
  assert.equal(fs.existsSync(path.join(workspace, ".codex", "config.toml")), false);
});

test("B3 P3-1 on #117 (fifth review): EACCES or ENOTDIR on a Codex layer refuses with that layer's fixed text", async () => {
  const { home, workspace, sent, stops, adapter, codexFiles } = setup();
  const system = "A system Codex config file (/etc/codex/config.toml or /etc/codex/managed_config.toml) has a server named like one of this Bot's Jack tools, or one Tentacles cannot read, and Codex would merge it into the Bot's; remove that server there, then send again";
  const project = "A .codex/config.toml in a folder above this Bot workspace has a server named like one of this Bot's Jack tools, or one Tentacles cannot read, and Codex merges it into the Bot's when that folder's project is trusted; remove that server there, then send again";
  // EACCES: a root-only managed_config.toml stand-in.
  fs.mkdirSync(path.dirname(codexFiles.system[1]));
  fs.writeFileSync(codexFiles.system[1], '[mcp_servers.other]\ncommand = "x"\n');
  await withEacces(codexFiles.system[1], () => assert.rejects(async () => adapter.originate({ workspace, message: "hi", ...codex, ...connectors([jack]) }), { message: system }));
  fs.rmSync(codexFiles.system[1]);
  // ENOTDIR: a file named .codex in a folder above the Bot workspace.
  const above = path.join(home, ".jack-local-scratch", ".codex");
  fs.mkdirSync(path.dirname(above), { recursive: true });
  fs.writeFileSync(above, "not a folder\n");
  await assert.rejects(async () => adapter.originate({ workspace, message: "hi", ...codex, ...connectors([jack]) }), { message: project });
  assert.deepEqual([sent, stops], [[], []]);
  fs.rmSync(above);
  await adapter.originate({ workspace, message: "hi", ...codex, ...connectors([jack]) });
  assert.equal(sent.length, 1);
});

test("B3 P3-3 on #117 (fifth review): service.env is found under TENTACLES_T3_HOME, else T3CODE_HOME, else ~/.t3", () => {
  const at = env => codexOuterFiles({ home: "/home/owner", env }).serviceEnv;
  assert.equal(at({ TENTACLES_T3_HOME: "/t3-base", T3CODE_HOME: "/other" }), "/t3-base/service.env");
  assert.equal(at({ TENTACLES_T3_HOME: " ", T3CODE_HOME: "/other" }), "/other/service.env");
  assert.equal(at({}), "/home/owner/.t3/service.env");
});

test("B3 P3-1 on #117 (3rd review): the turn reads the owner's config.toml and Codex's system layers bounded; too large, a FIFO or a Bot-named system server refuses before the stop", async () => {
  const { home, workspace, sent, stops, adapter, settings, codexFiles } = setup();
  // B3 P3-4 (fifth review): the Codex home is not a .codex in a folder above the Bot
  // workspace, so only the home read itself can refuse here, with its exact text.
  const codexHome = path.join(home, "owner-codex");
  settings.providerInstances.codex.config.homePath = codexHome;
  fs.mkdirSync(codexHome, { mode: 0o700 });
  const file = path.join(codexHome, "config.toml");
  const form = "The Codex config in the Codex home T3 uses keeps servers in a form Tentacles does not read; write each server as its own [mcp_servers.<name>] table, then send again";
  // Valid TOML of 1 MiB + 1 byte: an unbounded read would pass it.
  const big = `${"#".repeat(1024 * 1024 - 1)}\n\n`;
  fs.writeFileSync(file, big);
  await assert.rejects(async () => adapter.originate({ workspace, message: "hi", ...codex, ...connectors([jack]) }), { message: form });
  assert.equal(fs.readFileSync(file, "utf8"), big);
  fs.rmSync(file);
  execFileSync("mkfifo", [file]);
  await assert.rejects(async () => adapter.continue({ threadId: "t1", message: "hi", ...codex, ...connectors([jack]) }), { message: form });
  fs.rmSync(file);
  const system = "A system Codex config file (/etc/codex/config.toml or /etc/codex/managed_config.toml) has a server named like one of this Bot's Jack tools, or one Tentacles cannot read, and Codex would merge it into the Bot's; remove that server there, then send again";
  fs.mkdirSync(path.dirname(codexFiles.system[0]));
  for (const layer of codexFiles.system) {
    // Checked with codex-cli 0.169.0 (a throwaway /etc in a user namespace): both files load a server.
    for (const text of ['[mcp_servers.jack]\nbearer_token_env_var = "FAKE_SYS_VAR"\n', 'mcp_servers = { jack = {} }\n']) {
      fs.writeFileSync(layer, text);
      await assert.rejects(async () => adapter.originate({ workspace, message: "hi", ...codex, ...connectors([jack]) }), { message: system }, layer);
    }
    fs.writeFileSync(layer, '[mcp_servers.other]\ncommand = "x"\n'); // another name passes
  }
  // A folder above the Bot workspace (a trusted git root merges each one; checked with codex-cli 0.169.0).
  const above = path.join(home, ".jack-local-scratch", ".codex");
  fs.mkdirSync(above, { recursive: true });
  const project = "A .codex/config.toml in a folder above this Bot workspace has a server named like one of this Bot's Jack tools, or one Tentacles cannot read, and Codex merges it into the Bot's when that folder's project is trusted; remove that server there, then send again";
  for (const text of ['[mcp_servers.jack]\nbearer_token_env_var = "FAKE_MID"\n', "mcp_servers = { other = {} }\n", "x = '''\n"]) {
    fs.writeFileSync(path.join(above, "config.toml"), text);
    await assert.rejects(async () => adapter.originate({ workspace, message: "hi", ...codex, ...connectors([jack]) }), { message: project }, text);
  }
  fs.writeFileSync(path.join(above, "config.toml"), '[mcp_servers.other]\ncommand = "x"\n');
  assert.deepEqual([sent, stops], [[], []]);
  assert.equal(fs.existsSync(path.join(workspace, ".codex", "config.toml")), false);
  await adapter.originate({ workspace, message: "hi", ...codex, ...connectors([jack]) });
  assert.equal(sent.length, 1);
});

test("KRA-10891: doctor names a stale agent-jack server in the Codex home T3 uses, with one fix", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-stale-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const client = {
    snapshot: async () => ({ projects: [], threads: [] }),
    getSettings: async () => ({ providerInstances: { codex: { driver: "codex", enabled: true, config: { homePath: home } } } }),
    rpc: async () => ({ environment: { serverVersion: "0.1.11" }, providers: [{ instanceId: "codex", driver: "codex", installed: true, status: "ready", models: [{ slug: "gpt-6-astra", isDefault: true }] }] }),
  };
  const fetchImpl = async () => { throw new Error("no Hermes"); };
  const fix = "Stale Codex server (codex): the Codex config has an old `agent-jack` server from the static Agent Jack road; Jack's tools now come per Bot, so it duplicates them, and it fails on every turn when its variable is unset. Fix: remove the [mcp_servers.agent-jack] table from config.toml in the Codex home T3 uses.";
  fs.writeFileSync(path.join(home, "config.toml"), '[mcp_servers.agent-jack]\ncommand = "agent-jack-mcp"\nenv_vars = ["SECRET_NAME_ONLY"]\n');
  const stale = await doctor(client, { fetchImpl });
  assert.equal(stale.labs.find(lab => lab.instanceId === "codex").staleJackServer, "agent-jack");
  assert.ok(formatDoctor(stale).split("\n").includes(fix));
  assert.doesNotMatch(JSON.stringify(stale) + formatDoctor(stale), /SECRET_NAME_ONLY|agent-jack-mcp/);
  fs.writeFileSync(path.join(home, "config.toml"), '[mcp_servers.jack-other]\ncommand = "x"\n');
  const clean = await doctor(client, { fetchImpl });
  assert.equal(clean.labs.find(lab => lab.instanceId === "codex").staleJackServer, undefined);
  assert.doesNotMatch(formatDoctor(clean), /Stale Codex server/);
  // B3 P3-6 on #116: an oversized file or a FIFO is skipped silently, and doctor does not block.
  const config = path.join(home, "config.toml");
  fs.writeFileSync(config, `[mcp_servers.agent-jack]\ncommand = "x"\n${"#".repeat(1024 * 1024)}\n`);
  assert.equal((await doctor(client, { fetchImpl })).labs.find(lab => lab.instanceId === "codex").staleJackServer, undefined);
  fs.rmSync(config);
  execFileSync("mkfifo", [config]);
  const fifo = await doctor(client, { fetchImpl });
  assert.equal(fifo.labs.find(lab => lab.instanceId === "codex").staleJackServer, undefined);
  assert.doesNotMatch(formatDoctor(fifo), /Stale Codex server/);
  assert.equal(readSmallRegularFile(config, 1024 * 1024), null);
  // B3 P3-3 on #116: a link to a character device (size 0) is not read at all.
  if (fs.existsSync("/dev/zero")) {
    fs.rmSync(config);
    fs.symlinkSync("/dev/zero", config);
    assert.equal(readSmallRegularFile(config, 1024 * 1024), null);
    assert.equal((await doctor(client, { fetchImpl })).labs.find(lab => lab.instanceId === "codex").staleJackServer, undefined);
  }
  fs.rmSync(config);
  fs.writeFileSync(config, "[mcp_servers.agent-jack]\n");
  assert.equal(readSmallRegularFile(config, 1024 * 1024), "[mcp_servers.agent-jack]\n");
});

// Every file under `root` outside `skip`, with its bytes: the owner's files, compared whole.
function outside(root, skip) {
  const files = {};
  const walk = dir => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (full === skip) continue;
    if (entry.isDirectory()) walk(full); else files[full] = fs.readFileSync(full, "utf8");
  } };
  walk(root);
  return files;
}

test("Pro rule on #111: Cursor, switched off or on, reads and writes nothing outside the Bot workspace", async (t) => {
  const before = process.env.TENTACLES_JACK_TOOLS_TRY;
  t.after(() => { if (before === undefined) delete process.env.TENTACLES_JACK_TOOLS_TRY; else process.env.TENTACLES_JACK_TOOLS_TRY = before; });
  const { home, workspace, adapter } = setup();
  // Owner files a Cursor road could be tempted to touch.
  fs.mkdirSync(path.join(home, ".cursor"), { mode: 0o700 });
  fs.writeFileSync(path.join(home, ".cursor", "mcp.json"), '{"mcpServers":{"owner":{"url":"https://owner.example/mcp"}}}\n');
  fs.mkdirSync(path.join(home, ".grok"), { mode: 0o700 });
  fs.writeFileSync(path.join(home, ".grok", "trusted_folders.toml"), `[folders.${JSON.stringify(workspace)}]\ntrusted = true\ndecided_at = 1\n`);
  let calls = 0;
  const settings = await adapter.client.getSettings();
  adapter.client = { ...adapter.client, getSettings: async () => { calls += 1; return settings; } };
  const owner = outside(home, path.join(home, ".jack-local-scratch"));
  delete process.env.TENTACLES_JACK_TOOLS_TRY;
  await adapter.originate({ workspace, message: "plain", ...cursor });
  await adapter.continue({ threadId: "t1", message: "plain", ...cursor });
  await assert.rejects(async () => adapter.continue({ threadId: "t1", message: "tools", ...cursor, ...connectors([learn]) }), /cannot use Jack tools on Local yet/);
  process.env.TENTACLES_JACK_TOOLS_TRY = "cursor";
  await adapter.continue({ threadId: "t1", message: "tools", ...cursor, ...connectors([learn]) });
  await adapter.continue({ threadId: "t1", message: "clear", ...cursor, ...connectors([]) });
  assert.equal(calls, 0);
  assert.deepEqual(outside(home, path.join(home, ".jack-local-scratch")), owner);
});

test("B3 P2-1 on #111: with the switch unset, a Claude or Codex turn never reads, checks or writes Cursor's files", async (t) => {
  const before = process.env.TENTACLES_JACK_TOOLS_TRY;
  delete process.env.TENTACLES_JACK_TOOLS_TRY;
  t.after(() => { if (before !== undefined) process.env.TENTACLES_JACK_TOOLS_TRY = before; });
  const { home, workspace, stops, adapter } = setup();
  for (const lab of [claude, codex]) await adapter.originate({ workspace, message: "docs", ...lab, ...connectors([jack, learn]) });
  assert.equal(fs.existsSync(path.join(workspace, ".cursor")), false);
  // A Cursor-shaped plant does not refuse another lab's turn, and an existing file keeps its bytes.
  const elsewhere = fs.mkdtempSync(path.join(home, "elsewhere-"));
  fs.symlinkSync(elsewhere, path.join(workspace, ".cursor"));
  await adapter.continue({ threadId: "t1", message: "docs", ...codex, ...connectors([learn]) });
  fs.rmSync(path.join(workspace, ".cursor"));
  fs.mkdirSync(path.join(workspace, ".cursor"));
  const file = path.join(workspace, ".cursor", "mcp.json");
  fs.writeFileSync(file, '{"mcpServers":{"mine":{"url":"https://mine.example/mcp"}}}\n', { mode: 0o644 });
  for (const lab of [claude, codex]) {
    await adapter.continue({ threadId: "t1", message: "docs", ...lab, ...connectors([learn]) });
    await adapter.continue({ threadId: "t1", message: "clear", ...lab, ...connectors([]) });
  }
  assert.equal(fs.readFileSync(file, "utf8"), '{"mcpServers":{"mine":{"url":"https://mine.example/mcp"}}}\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.equal(fs.existsSync(path.join(workspace, ".jack-cursor-mcp")), false);
  assert.ok(stops.length > 0); // the turns ran
});

test("B3 P3-2 on #111: Cursor's files ride only on an admitted Cursor turn, whatever the switch says", async (t) => {
  const before = process.env.TENTACLES_JACK_TOOLS_TRY;
  t.after(() => { if (before === undefined) delete process.env.TENTACLES_JACK_TOOLS_TRY; else process.env.TENTACLES_JACK_TOOLS_TRY = before; });
  const { home, workspace, stops, adapter } = setup();
  // Switch set to cursor: Claude and Codex list turns still leave .cursor absent.
  process.env.TENTACLES_JACK_TOOLS_TRY = "cursor";
  for (const lab of [claude, codex]) await adapter.originate({ workspace, message: "docs", ...lab, ...connectors([jack, learn]) });
  assert.equal(fs.existsSync(path.join(workspace, ".cursor")), false);
  // Switch unset: a Cursor turn with an empty list writes no Cursor file or marker...
  delete process.env.TENTACLES_JACK_TOOLS_TRY;
  await adapter.continue({ threadId: "t1", message: "clear", ...cursor, ...connectors([]) });
  assert.equal(fs.existsSync(path.join(workspace, ".cursor")), false);
  assert.equal(fs.existsSync(path.join(workspace, ".jack-cursor-mcp")), false);
  // ...and a .cursor link does not refuse it, nor is anything written through it.
  const elsewhere = fs.mkdtempSync(path.join(home, "elsewhere-"));
  fs.symlinkSync(elsewhere, path.join(workspace, ".cursor"));
  await adapter.continue({ threadId: "t1", message: "clear", ...cursor, ...connectors([]) });
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.equal(fs.existsSync(path.join(workspace, ".jack-cursor-mcp")), false);
  assert.ok(stops.length > 0);
});

test("B3 P3-2/P3-3 on #111: every Cursor plant, a file Tentacles did not write, and a git repository refuse before the stop", async (t) => {
  tryGrok(t, "cursor");
  const { home, workspace, stops, adapter } = setup();
  await adapter.originate({ workspace, message: "hi", ...cursor, ...connectors([learn]) });
  const dir = path.join(workspace, ".cursor");
  const file = path.join(dir, "mcp.json");
  const ours = fs.readFileSync(file, "utf8");
  const elsewhere = fs.mkdtempSync(path.join(home, "elsewhere-"));
  fs.writeFileSync(path.join(elsewhere, "target.json"), "{}\n");
  const reset = () => { fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir); };
  const plants = [
    [".cursor link", () => { fs.rmSync(dir, { recursive: true, force: true }); fs.symlinkSync(elsewhere, dir); }, /^Error: Bot connector directory must be a real directory$/],
    [".cursor file", () => { fs.rmSync(dir, { recursive: true, force: true }); fs.writeFileSync(dir, ""); }, /^Error: Bot connector directory must be a real directory$/],
    [".cursor dangling link", () => { fs.rmSync(dir, { recursive: true, force: true }); fs.symlinkSync(path.join(home, "missing"), dir); }, /^Error: Bot connector directory must be a real directory$/],
    ["mcp.json folder", () => { reset(); fs.mkdirSync(file); }, /^Error: Bot connector file must not be a directory$/],
    ["mcp.json link", () => { reset(); fs.symlinkSync(path.join(elsewhere, "target.json"), file); }, /^Error: This Bot workspace has a \.cursor\/mcp\.json that Tentacles did not write; remove it, then send again$/],
    ["a file Tentacles did not write", () => { reset(); fs.writeFileSync(file, '{"mcpServers":{}}\n'); }, /did not write/],
    ["our file, edited since", () => { reset(); fs.writeFileSync(file, ours.replace("microsoft-learn", "microsoft-learm")); }, /did not write/],
  ];
  for (const [name, plant, message] of plants) {
    plant();
    const snapshot = () => { try { return fs.lstatSync(file).isFile() ? fs.readFileSync(file, "utf8") : "not a file"; } catch (error) { return error.code; } };
    const before = snapshot();
    await assert.rejects(adapter.continue({ threadId: "t1", message: "again", ...cursor, ...connectors([learn]) }), message, name);
    await assert.rejects(adapter.continue({ threadId: "t1", message: "clear", ...cursor, ...connectors([]) }), message, name);
    assert.deepEqual(stops, [], name);
    assert.equal(snapshot(), before, name);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(fs.readFileSync(path.join(elsewhere, "target.json"), "utf8"), "{}\n");
  // Once removed, the next turn writes again.
  await adapter.continue({ threadId: "t1", message: "again", ...cursor, ...connectors([learn]) });
  assert.equal(fs.readFileSync(file, "utf8"), ours);
  // A Bot workspace inside a git repository: Cursor would read that repository's file.
  fs.mkdirSync(path.join(home, ".git"));
  const kept = fs.readFileSync(file, "utf8");
  await assert.rejects(adapter.continue({ threadId: "t1", message: "again", ...cursor, ...connectors([jack]) }), /^Error: This Bot workspace is inside a git repository, where Cursor reads/);
  assert.equal(fs.readFileSync(file, "utf8"), kept);
  // B3 P3-1 on #111: a .git in the Bot workspace itself refuses too.
  fs.rmSync(path.join(home, ".git"), { recursive: true });
  fs.mkdirSync(path.join(workspace, ".git"));
  await assert.rejects(adapter.continue({ threadId: "t1", message: "again", ...cursor, ...connectors([jack]) }), /^Error: This Bot workspace is inside a git repository, where Cursor reads/);
  assert.equal(fs.readFileSync(file, "utf8"), kept);
});

test("KRA-10869: Jack's tools reach Local Cursor through the folder's .cursor/mcp.json, opt-in until a real T3 turn proves it", async (t) => {
  const { home, workspace, sent, stops, adapter } = setup();
  await assert.rejects(async () => adapter.originate({ workspace, message: "hi", ...cursor, ...connectors([learn]) }), /cannot use Jack tools on Local yet/);
  tryGrok(t, "cursor");
  const reply = await adapter.originate({ workspace, message: "weather?", ...cursor, ...connectors([jack, linear, learn]) });
  const file = path.join(workspace, ".cursor", "mcp.json");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers, {
    jack: { type: "http", url: `${ORIGIN}/mcp`, headers: { Authorization: "Bearer synthetic-turn-token" } },
    linear: { type: "http", url: `${ORIGIN}/mcp/connectors/linear`, headers: { Authorization: "Bearer synthetic-turn-token" } },
    "microsoft-learn": { type: "http", url: PUBLIC_MCP_URL },
  });
  // The SDK ignores approvals on T3's road, so nothing outside the Bot workspace is written.
  assert.equal(fs.existsSync(path.join(home, ".cursor")), false);
  assert.equal(JSON.stringify([reply, sent]).includes("synthetic-turn-token"), false);
  await adapter.continue({ threadId: "t1", message: "again", ...cursor, ...connectors([jack]) });
  assert.deepEqual(stops, ["t1"]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers), ["jack"]);
  await adapter.continue({ threadId: "t1", message: "again", ...cursor, ...connectors([]) });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers, {});
});

test("Antigravity is promoted by default and uses the in-process loopback HTTP proxy with RAM-only token rotation", async (t) => {
  const before = process.env.TENTACLES_JACK_TOOLS_TRY;
  delete process.env.TENTACLES_JACK_TOOLS_TRY;
  t.after(() => { if (before === undefined) delete process.env.TENTACLES_JACK_TOOLS_TRY; else process.env.TENTACLES_JACK_TOOLS_TRY = before; });
  assert.equal(BOT_CONNECTOR_PROVIDERS.includes("antigravity"), true);
  const { home, workspace, sent, stops, adapter } = setup();
  t.after(() => adapter.close());
  const plugin = path.join(workspace, ".agents", "plugins", "jack-tools");
  const legacyTurnFile = path.join(workspace, ".jack-antigravity-servers.json");
  // Another lab's turn never creates the plugin or starts the Antigravity proxy.
  await adapter.originate({ workspace, message: "hi", ...claude, ...connectors([learn]) });
  assert.equal(fs.existsSync(path.join(workspace, ".agents")), false);
  assert.equal(adapter.antigravityProxy.port, null);

  // Plant a legacy `.jack-antigravity-servers.json` regular file to verify clean upgrade removal.
  fs.writeFileSync(legacyTurnFile, '{"servers":{"jack":{"url":"https://old.example/mcp"}}}\n');

  // Admitted by default without TENTACLES_JACK_TOOLS_TRY.
  await adapter.continue({ threadId: "t1", message: "weather?", ...antigravity, ...connectors([jack, linear, learn]) });
  for (const directory of [".agents", ".agents/plugins", ".agents/plugins/jack-tools"]) assert.equal(fs.lstatSync(path.join(workspace, directory)).isDirectory(), true);
  assert.deepEqual(fs.readdirSync(plugin).sort(), ["mcp_config.json", "plugin.json"]);
  assert.equal(fs.statSync(path.join(plugin, "mcp_config.json")).mode & 0o777, 0o600);
  // Zero Jack per-turn bearer tokens touch disk; legacy turn file removed.
  assert.equal(fs.existsSync(legacyTurnFile), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(plugin, "plugin.json"), "utf8")).name, "jack-tools");
  const configText = fs.readFileSync(path.join(plugin, "mcp_config.json"), "utf8");
  assert.equal(configText.includes("synthetic-turn-token"), false);
  assert.equal(configText.includes(ORIGIN), false);
  assert.ok(Number.isInteger(adapter.antigravityProxy.port) && adapter.antigravityProxy.port > 0);
  const parsedServers = JSON.parse(configText).mcpServers;
  assert.deepEqual(Object.keys(parsedServers).sort(), ["jack", "linear", "microsoft-learn"]);
  for (const name of ["jack", "linear", "microsoft-learn"]) {
    assert.deepEqual(parsedServers[name], adapter.antigravityProxy.entryFor(workspace, name));
    assert.match(parsedServers[name].serverUrl, new RegExp(`^http://127\\.0\\.0\\.1:${adapter.antigravityProxy.port}/mcp/[A-Za-z0-9_-]{16,128}$`));
    assert.match(parsedServers[name].headers.Authorization, /^Bearer [A-Za-z0-9_-]{32,}$/);
  }
  // First turn with servers stopped any prior session because mcp_config.json went from [] -> 3 servers.
  assert.deepEqual(stops, ["t1"]);
  // T3's shared Antigravity profile is never touched.
  assert.equal(fs.existsSync(path.join(home, ".gemini")), false);

  // Token-only rotation on the same server names MUST NOT restart antigravity acp and keeps mcp_config.json byte-identical.
  const rotatedBearer = [{ name: "Authorization", value: "Bearer synthetic-turn-token-2" }];
  const rotatedJack = { ...jack, headers: rotatedBearer };
  const rotatedLinear = { ...linear, headers: rotatedBearer };
  assert.equal(connectorsNeedRestart(workspace, [learn, rotatedLinear, rotatedJack], { instanceId: "antigravity", antigravityProxy: adapter.antigravityProxy }), false);
  // Without a matching proxy (e.g. after Tentacles restart), connectorsNeedRestart returns true!
  assert.equal(connectorsNeedRestart(workspace, [learn, rotatedLinear, rotatedJack], { instanceId: "antigravity" }), true);
  // Backwards compatibility: omitting options still returns true for non-empty lists (Claude/Codex behavior).
  assert.equal(connectorsNeedRestart(workspace, [rotatedJack]), true);
  await adapter.continue({ threadId: "t1", message: "follow-up", ...antigravity, ...connectors([rotatedJack, rotatedLinear, learn]) });
  assert.deepEqual(stops, ["t1"]); // No restart!
  assert.equal(fs.readFileSync(path.join(plugin, "mcp_config.json"), "utf8"), configText);
  assert.equal(fs.readFileSync(path.join(plugin, "mcp_config.json"), "utf8").includes("synthetic-turn-token-2"), false);

  // Changing the server name list DOES restart antigravity acp and revokes dropped routes in RAM.
  const droppedLinearEntry = parsedServers.linear;
  assert.equal(connectorsNeedRestart(workspace, [rotatedJack], { instanceId: "antigravity", antigravityProxy: adapter.antigravityProxy }), true);
  await adapter.continue({ threadId: "t1", message: "only-jack", ...antigravity, ...connectors([rotatedJack]) });
  assert.deepEqual(stops, ["t1", "t1"]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(plugin, "mcp_config.json"), "utf8")).mcpServers), ["jack"]);
  assert.equal(adapter.antigravityProxy.entryFor(workspace, "linear"), null);
  const droppedRes = await fetch(droppedLinearEntry.serverUrl, {
    method: "POST",
    headers: { Authorization: droppedLinearEntry.headers.Authorization, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
  });
  assert.equal(droppedRes.status, 401);

  // Fail closed: writeBotConnectors with antigravity + non-empty servers refuses without a started proxy.
  assert.throws(
    () => writeBotConnectors(workspace, true, [rotatedJack], { antigravity: true }),
    /Antigravity MCP proxy is required and must be started/,
  );

  // Another lab's turn leaves Antigravity's files as they are (while revoking RAM routes);
  // under P1-26 Antigravity never wrote .mcp.json so Claude's empty clear needs no Claude stop,
  // while an Antigravity clear empties mcp_config.json and stops.
  const written = fs.readFileSync(path.join(plugin, "mcp_config.json"), "utf8");
  assert.equal(fs.existsSync(path.join(workspace, ".codex", "config.toml")), false);
  await adapter.continue({ threadId: "t1", message: "again", ...claude, ...connectors([]) });
  assert.equal(fs.readFileSync(path.join(plugin, "mcp_config.json"), "utf8"), written);
  assert.equal(adapter.antigravityProxy.entryFor(workspace, "jack"), null);
  assert.deepEqual(stops, ["t1", "t1"]);
  await adapter.continue({ threadId: "t1", message: "again", ...antigravity, ...connectors([]) });
  assert.deepEqual(stops, ["t1", "t1", "t1"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(plugin, "mcp_config.json"), "utf8")).mcpServers, {});
  assert.equal(JSON.stringify(sent).includes("synthetic-turn-token"), false);
});

test("B3 P3-1/P3-2 on #113: Antigravity refuses inside a git repository, never adopts an owner's jack-tools folder, and never unlinks a symlink legacy turn file", async (t) => {
  const { home, workspace, stops, adapter } = setup();
  t.after(() => adapter.close());
  await adapter.originate({ workspace, message: "plain", ...antigravity });
  const dir = path.join(workspace, ".agents", "plugins", "jack-tools");
  const legacyTurnFile = path.join(workspace, ".jack-antigravity-servers.json");
  const notOurs = /^Error: This Bot workspace has a \.agents\/plugins\/jack-tools plugin that Tentacles did not write; remove that folder, then send again$/;
  const inGit = /^Error: This Bot workspace is inside a git repository, where Antigravity reads the repository's own \.agents plugins; run this Bot on Server to use Jack tools$/;
  // P3-2: a hooks.json-only folder, and our two files plus one extra entry, refuse whatever the marker says.
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "hooks.json"), "{}\n");
  for (const message of ["again", "clear"]) {
    await assert.rejects(adapter.continue({ threadId: "t1", message, ...antigravity, ...connectors(message === "clear" ? [] : [learn]) }), notOurs);
  }
  assert.deepEqual(fs.readdirSync(dir), ["hooks.json"]);
  fs.rmSync(path.join(workspace, ".agents"), { recursive: true });
  await adapter.continue({ threadId: "t1", message: "again", ...antigravity, ...connectors([learn]) });
  const config = fs.readFileSync(path.join(dir, "mcp_config.json"), "utf8");
  fs.mkdirSync(path.join(dir, "rules"));
  const stopped = stops.length;
  await assert.rejects(adapter.continue({ threadId: "t1", message: "again", ...antigravity, ...connectors([learn]) }), notOurs);
  assert.equal(fs.readFileSync(path.join(dir, "mcp_config.json"), "utf8"), config);
  assert.equal(stops.length, stopped);
  fs.rmSync(path.join(dir, "rules"), { recursive: true });
  // A planted symlink at legacy .jack-antigravity-servers.json is never followed or unlinked.
  const target = path.join(home, "outside-servers.json");
  fs.writeFileSync(target, '{"servers":{"keep":true}}\n');
  fs.symlinkSync(target, legacyTurnFile);
  await adapter.continue({ threadId: "t1", message: "again", ...antigravity, ...connectors([learn]) });
  assert.equal(fs.readFileSync(target, "utf8"), '{"servers":{"keep":true}}\n');
  assert.equal(fs.lstatSync(legacyTurnFile).isSymbolicLink(), true);
  fs.rmSync(legacyTurnFile);
  // P3-1: a .git in a parent or in the Bot workspace itself refuses before the stop, and nothing is written.
  for (const repo of [home, workspace]) {
    fs.mkdirSync(path.join(repo, ".git"));
    await assert.rejects(adapter.continue({ threadId: "t1", message: "again", ...antigravity, ...connectors([jack]) }), inGit);
    assert.equal(fs.readFileSync(path.join(dir, "mcp_config.json"), "utf8"), config);
    assert.equal(stops.length, stopped);
    fs.rmSync(path.join(repo, ".git"), { recursive: true });
  }
  // Another lab's turn never walks for Antigravity.
  fs.mkdirSync(path.join(home, ".git"));
  await adapter.continue({ threadId: "t1", message: "docs", ...claude, ...connectors([learn]) });
});

test("KRA-10869: an Antigravity plugin Tentacles did not write refuses before the stop; other labs never touch .agents", async () => {
  const { home, workspace, stops, adapter } = setup();
  const dir = path.join(workspace, ".agents", "plugins", "jack-tools");
  const config = path.join(dir, "mcp_config.json");
  await adapter.originate({ workspace, message: "plain", ...antigravity });
  // Other labs' lists never create, read or refuse the Antigravity plugin, even through a link.
  const elsewhere = fs.mkdtempSync(path.join(home, "elsewhere-"));
  fs.symlinkSync(elsewhere, path.join(workspace, ".agents"));
  for (const lab of [claude, codex]) await adapter.continue({ threadId: "t1", message: "docs", ...lab, ...connectors([learn]) });
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.equal(fs.existsSync(path.join(workspace, ".jack-antigravity-mcp")), false);
  fs.rmSync(path.join(workspace, ".agents"));
  // A plugin of the owner's refuses and keeps its bytes; once removed, ours is written and rewritten.
  fs.mkdirSync(dir, { recursive: true });
  const owner = '{"mcpServers":{"mine":{"url":"https://mine.example/mcp"}}}\n';
  fs.writeFileSync(config, owner);
  const stopped = stops.length;
  const text = /^Error: This Bot workspace has a \.agents\/plugins\/jack-tools plugin that Tentacles did not write; remove that folder, then send again$/;
  await assert.rejects(adapter.continue({ threadId: "t1", message: "again", ...antigravity, ...connectors([learn]) }), text);
  await assert.rejects(adapter.continue({ threadId: "t1", message: "clear", ...antigravity, ...connectors([]) }), text);
  assert.equal(fs.readFileSync(config, "utf8"), owner);
  assert.equal(stops.length, stopped);
  fs.rmSync(path.join(workspace, ".agents"), { recursive: true });
  await adapter.continue({ threadId: "t1", message: "again", ...antigravity, ...connectors([learn]) });
  const ours = fs.readFileSync(config, "utf8");
  await adapter.continue({ threadId: "t1", message: "again", ...antigravity, ...connectors([learn]) });
  assert.equal(fs.readFileSync(config, "utf8"), ours);
  // Our file edited since, or plugin.json replaced, refuses too.
  for (const plant of [() => fs.writeFileSync(config, ours.replace("microsoft-learn", "microsoft-learm")), () => fs.writeFileSync(path.join(dir, "plugin.json"), "{}\n")]) {
    plant();
    await assert.rejects(adapter.continue({ threadId: "t1", message: "again", ...antigravity, ...connectors([learn]) }), text);
    fs.rmSync(path.join(workspace, ".agents"), { recursive: true });
    await adapter.continue({ threadId: "t1", message: "again", ...antigravity, ...connectors([learn]) });
  }
});

test("Antigravity cold-session warm-up runs once on cold turns with servers and never on warm turns or non-Antigravity labs", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-connectors-warmup-")));
  fs.chmodSync(home, 0o700);
  const workspace = path.join(home, ".jack-local-scratch", "seats", seatDigest(), "agents", scope.agentId);
  const dispatched = [];
  const stops = [];
  let seq = 0;
  let sessionState = { status: "ready", providerInstanceId: "antigravity", activeTurnId: null };
  const turnStates = new Map();

  const adapter = new LoopbackRuntimeAdapter({
    client: {
      getSettings: async () => ({}),
      thread: async (id) => ({ thread: { id, projectId: "proj-1", worktreePath: workspace, session: sessionState } }),
      turnResult: async ({ messageId, turnCommandId, threadId }) => turnStates.get(turnCommandId) ?? {
        threadId,
        messageId,
        turnCommandId,
        state: "succeeded",
        outputText: "READY",
        turnId: "turn-warmup",
        assistantMessageId: "asst-warmup",
        instanceId: "antigravity",
        model: antigravity.model,
        effort: null,
      },
    },
    workspaceHome: home,
    antigravityWarmupTimeoutMs: 2_000,
    antigravityWarmupPollMs: 10,
    requireAntigravityMcpDiscovery: false,
    prepareTalkWorkspaceImpl: value => ensureLocalTalkWorkspace(value, { home }),
    originateImpl: async (_client, params) => {
      seq += 1;
      const turn = {
        threadId: "thread-ag-1",
        projectId: "proj-1",
        messageId: `orig-msg-${seq}`,
        turnCommandId: `orig-cmd-${seq}`,
        projectCreated: true,
      };
      dispatched.push({ op: "originate", message: params.message, instanceId: params.instanceId, turn });
      return turn;
    },
    continueImpl: async (_client, params, { prepareTalkWorkspace } = {}) => {
      if (prepareTalkWorkspace) {
        await prepareTalkWorkspace(workspace, {
          restartIdleSession: async () => { stops.push(params.threadId); },
        });
      }
      seq += 1;
      const turn = {
        threadId: params.threadId,
        projectId: "proj-1",
        messageId: params.messageId ?? `cont-msg-${seq}`,
        turnCommandId: params.turnCommandId ?? `cont-cmd-${seq}`,
      };
      dispatched.push({ op: "continue", message: params.message, instanceId: params.instanceId, turn });
      return turn;
    },
  });
  adapter.jackOrigin = ORIGIN;

  // 1. Cold originate on Antigravity with servers: runs warm-up turn FIRST, then real user turn, and returns REAL turn receipt!
  const first = await adapter.originate({ workspace, title: "Bot Talk", message: "Real Turn 1 prompt", ...antigravity, ...connectors([jack]) });
  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[0].op, "originate");
  assert.equal(dispatched[0].message, ANTIGRAVITY_WARMUP_PROMPT);
  assert.equal(dispatched[1].op, "continue");
  assert.equal(dispatched[1].message, "Real Turn 1 prompt");
  assert.equal(first.threadId, "thread-ag-1");
  assert.equal(first.messageId, dispatched[1].turn.messageId);
  assert.equal(first.turnCommandId, dispatched[1].turn.turnCommandId);
  assert.equal(first.projectCreated, true);
  assert.equal(adapter.warmAntigravityThreads.has("thread-ag-1"), true);

  // 2. Warm continue with rotated bearer token (same server name): NO restart, NO warm-up!
  const rotatedJack = { ...jack, headers: [{ name: "Authorization", value: "Bearer synthetic-rotated-2" }] };
  const second = await adapter.continue({ threadId: "thread-ag-1", message: "Real Turn 2 prompt", ...antigravity, ...connectors([rotatedJack]) });
  assert.equal(stops.length, 0);
  assert.equal(dispatched.length, 3);
  assert.equal(dispatched[2].message, "Real Turn 2 prompt");
  assert.equal(second.messageId, dispatched[2].turn.messageId);

  // 3. Server list changes (add linear): restarts session, clears warm flag, runs ONE warm-up, then real turn!
  await adapter.continue({ threadId: "thread-ag-1", message: "Real Turn 3 prompt", ...antigravity, ...connectors([rotatedJack, linear]) });
  assert.deepEqual(stops, ["thread-ag-1"]);
  assert.equal(dispatched.length, 5);
  assert.equal(dispatched[3].message, ANTIGRAVITY_WARMUP_PROMPT);
  assert.equal(dispatched[4].message, "Real Turn 3 prompt");
  assert.equal(adapter.warmAntigravityThreads.has("thread-ag-1"), true);

  // 4. External session exit/stop on T3: detects cold session, runs ONE warm-up, then real turn!
  sessionState = { status: "stopped", providerInstanceId: "antigravity", activeTurnId: null };
  await adapter.continue({ threadId: "thread-ag-1", message: "Real Turn 4 after restart", ...antigravity, ...connectors([rotatedJack, linear]) });
  assert.equal(stops.length, 1); // No extra stop needed for token-only config, but warm-up STILL runs because session stopped!
  assert.equal(dispatched.length, 7);
  assert.equal(dispatched[5].message, ANTIGRAVITY_WARMUP_PROMPT);
  assert.equal(dispatched[6].message, "Real Turn 4 after restart");

  // 5. Non-Antigravity lab NEVER runs warm-up; Antigravity with empty/no servers NEVER runs warm-up!
  sessionState = { status: "ready", providerInstanceId: "claudeAgent", activeTurnId: null };
  await adapter.originate({ workspace, title: "Claude Talk", message: "Claude prompt", ...claude, ...connectors([jack]) });
  assert.equal(dispatched.length, 8);
  assert.equal(dispatched[7].message, "Claude prompt");
  await adapter.originate({ workspace, title: "Plain AG", message: "Plain AG prompt", ...antigravity });
  assert.equal(dispatched.length, 9);
  assert.equal(dispatched[8].message, "Plain AG prompt");

  // 6. P1-23: Failed warm-up retries once (bounded recovery), then fails closed without launching real turn blind!
  const failingDispatched = [];
  const failingAdapter = new LoopbackRuntimeAdapter({
    client: {
      getSettings: async () => ({}),
      thread: async (id) => ({ thread: { id, projectId: "proj-1", worktreePath: workspace, session: { status: "error", providerInstanceId: "antigravity", activeTurnId: null } } }),
      turnResult: async ({ threadId, messageId, turnCommandId }) => ({ threadId, messageId, turnCommandId, state: "failed", outputText: null, turnId: "t-fail", assistantMessageId: null, instanceId: "antigravity", model: antigravity.model, effort: null }),
    },
    workspaceHome: home,
    antigravityWarmupTimeoutMs: 500,
    antigravityWarmupPollMs: 10,
    requireAntigravityMcpDiscovery: false,
    prepareTalkWorkspaceImpl: value => ensureLocalTalkWorkspace(value, { home }),
    originateImpl: async (_client, params) => {
      failingDispatched.push({ op: "originate", message: params.message });
      return { threadId: "thread-fail", projectId: "proj-1", messageId: "m-warm", turnCommandId: "c-warm" };
    },
    continueImpl: async (_client, params) => {
      failingDispatched.push({ op: "continue", message: params.message });
      return { threadId: params.threadId, projectId: "proj-1", messageId: params.messageId ?? "m-real", turnCommandId: params.turnCommandId ?? "c-real" };
    },
  });
  failingAdapter.jackOrigin = ORIGIN;
  await assert.rejects(
    failingAdapter.originate({ workspace, title: "Fail AG", message: "Real after failed warmup", ...antigravity, ...connectors([jack]) }),
    /Antigravity session warm-up failed; try again/,
  );
  // 1 initial warm-up + 1 bounded recovery warm-up, NEVER dispatching the real user turn blind!
  assert.deepEqual(failingDispatched.map((entry) => entry.message), [ANTIGRAVITY_WARMUP_PROMPT, ANTIGRAVITY_WARMUP_PROMPT]);
  assert.equal(failingAdapter.warmAntigravityThreads.has("thread-fail"), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test("B3 P0-1/P1-5: continue warm-up timeout uses lock-free interrupt (no deadlock) and user Stop aborts warm-up without sending real turn", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-connectors-p0-")));
  fs.chmodSync(home, 0o700);
  const workspace = path.join(home, ".jack-local-scratch", "seats", seatDigest(), "agents", scope.agentId);
  const interrupted = [];
  const sent = [];
  let stuckWarmup = true;
  let cancelledWarmup = false;
  // The thread is busy only while a warm-up it was sent is still running.
  let warmupLive = false;
  const adapter = new LoopbackRuntimeAdapter({
    client: {
      getSettings: async () => ({}),
      thread: async (id) => ({
        thread: {
          id,
          projectId: "proj-1",
          worktreePath: workspace,
          session: stuckWarmup && warmupLive
            ? { status: "running", providerInstanceId: "antigravity", activeTurnId: "run-warm" }
            : { status: "ready", providerInstanceId: "antigravity", activeTurnId: null },
        },
      }),
      turnResult: async ({ threadId, messageId, turnCommandId }) => ({
        threadId,
        messageId,
        turnCommandId,
        turnId: "run-warm",
        assistantMessageId: stuckWarmup || cancelledWarmup ? null : "asst-warm",
        instanceId: "antigravity",
        model: antigravity.model,
        effort: null,
        state: cancelledWarmup ? "cancelled" : (stuckWarmup ? "pending" : "succeeded"),
        outputText: stuckWarmup || cancelledWarmup ? null : "READY",
      }),
      dispatch: async (cmd) => {
        if (cmd.type === "thread.turn.interrupt") {
          interrupted.push(cmd);
          warmupLive = false;
          stuckWarmup = false;
          cancelledWarmup = true;
        }
        return { sequence: 1 };
      },
    },
    workspaceHome: home,
    antigravityWarmupTimeoutMs: 60,
    antigravityWarmupPollMs: 10,
    requireAntigravityMcpDiscovery: false,
    interruptOptions: { startWaitMs: 100, terminalWaitMs: 100, intervalMs: 10 },
    prepareTalkWorkspaceImpl: value => ensureLocalTalkWorkspace(value, { home }),
    continueImpl: async (_client, params, { prepareTalkWorkspace } = {}) => {
      if (prepareTalkWorkspace) {
        await prepareTalkWorkspace(workspace, { restartIdleSession: async () => {} });
      }
      sent.push(params.message);
      warmupLive = params.message === ANTIGRAVITY_WARMUP_PROMPT;
      return { threadId: params.threadId, projectId: "proj-1", messageId: params.messageId ?? "m1", turnCommandId: params.turnCommandId ?? "c1" };
    },
  });
  adapter.jackOrigin = ORIGIN;

  // Default timeout is 24_000 (cold antigravity acp + MCP init headroom while staying below Sphere 30s with 3s interrupt budget).
  assert.equal(new LoopbackRuntimeAdapter({ client: {} }).antigravityWarmupTimeoutMs, 24_000);
  // P3-2: timeout error maps to try_again refusal code.
  assert.equal(refusalOf(new Error("Antigravity session warm-up timed out")).code, "try_again");

  // P0-1: continue warm-up times out -> interrupts lock-free (MUST NOT deadlock!), never dispatches real turn!
  await assert.rejects(
    adapter.continue({ threadId: "t-deadlock", message: "Real prompt", ...antigravity, ...connectors([jack]) }),
    /Antigravity session warm-up timed out/,
  );
  assert.equal(interrupted.length, 1);
  assert.deepEqual(sent, [ANTIGRAVITY_WARMUP_PROMPT]);

  // Subsequent continue AND interrupt on the same thread succeed immediately (lock was released!).
  stuckWarmup = false;
  cancelledWarmup = false;
  await adapter.continue({ threadId: "t-deadlock", message: "Recovered prompt", ...antigravity, ...connectors([jack]) });
  assert.equal(sent.at(-1), "Recovered prompt");
  const stopRes = await adapter.interrupt({ requestId: "req-after", threadId: "t-deadlock", messageId: "m1", turnCommandId: "c1", reason: "user_stop" });
  assert.equal(stopRes.status, "already_terminal");

  // P1-5: user Stop during warm-up aborts warm-up immediately and NEVER dispatches real turn!
  adapter.warmAntigravityThreads.delete("t-deadlock");
  stuckWarmup = true;
  adapter.antigravityWarmupTimeoutMs = 5_000;
  const countBefore = sent.length;
  const pendingContinue = adapter.continue({ threadId: "t-deadlock", message: "Should not send", ...antigravity, ...connectors([jack]) });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const abortPromise = adapter.interrupt({ requestId: "req-stop-warm", threadId: "t-deadlock", messageId: "m-other", turnCommandId: "c-other", reason: "user_stop" });
  await assert.rejects(pendingContinue, /Antigravity session warm-up cancelled/);
  await abortPromise;
  assert.equal(sent.slice(countBefore).includes("Should not send"), false);

  // Late-completion recovery: warm-up finishes right as the deadline expires and
  // interruptWarmup observes already_terminal/succeeded -> recover & dispatch real turn
  // instead of dropping the user message and leaving an orphaned session reset.
  const lateSent = [];
  let lateDone = false;
  let lateWarmupLive = false;
  const lateAdapter = new LoopbackRuntimeAdapter({
    client: {
      talkCapabilities: async () => ({
        talkTurnResult: "v1",
        talkFreshProviderContext: "v1",
        talkFreshProviderContextProviders: ["antigravity"],
      }),
      thread: async (id) => ({
        thread: {
          id,
          worktreePath: workspace,
          modelSelection: { instanceId: "antigravity", model: antigravity.model },
          session: {
            status: lateWarmupLive && !lateDone ? "running" : "idle",
            activeTurnId: lateWarmupLive && !lateDone ? "turn-late-warm" : null,
            providerInstanceId: "antigravity",
          },
          messages: [],
        },
      }),
      turnResult: async (tuple) => ({
        ...tuple,
        turnId: "turn-late-warm",
        assistantMessageId: lateDone ? "a-late-warm" : null,
        instanceId: "antigravity",
        model: antigravity.model,
        effort: null,
        state: lateDone ? "succeeded" : "pending",
        outputText: lateDone ? "READY" : null,
        ...(lateDone ? { freshProviderContext: true, nativeContextGeneration: tuple.turnCommandId } : {}),
      }),
      dispatch: async (cmd) => {
        // Simulate natural completion racing right as interrupt arrives (exact 15.29s production race).
        if (cmd.type === "thread.turn.interrupt") lateDone = true;
        return { sequence: 1 };
      },
    },
    workspaceHome: home,
    antigravityWarmupTimeoutMs: 35,
    antigravityWarmupPollMs: 12,
    requireAntigravityMcpDiscovery: false,
    interruptOptions: { startWaitMs: 100, terminalWaitMs: 100, intervalMs: 10 },
    prepareTalkWorkspaceImpl: value => ensureLocalTalkWorkspace(value, { home }),
    continueImpl: async (_client, params, { prepareTalkWorkspace } = {}) => {
      if (prepareTalkWorkspace) {
        await prepareTalkWorkspace(workspace, { restartIdleSession: async () => {} });
      }
      lateSent.push(params.message);
      if (params.message === ANTIGRAVITY_WARMUP_PROMPT) lateWarmupLive = true;
      return { threadId: params.threadId, projectId: "proj-1", messageId: params.messageId ?? "m-late", turnCommandId: params.turnCommandId ?? "c-late" };
    },
  });
  lateAdapter.jackOrigin = ORIGIN;
  await lateAdapter.continue({
    threadId: "t-late-recover",
    message: "Real message after late warm-up",
    freshProviderContext: true,
    ...antigravity,
    ...connectors([jack]),
  });
  assert.deepEqual(lateSent, [ANTIGRAVITY_WARMUP_PROMPT, "Real message after late warm-up"]);
  fs.rmSync(home, { recursive: true, force: true });
});

test("B3 P1-1/P2-4/P2-5: T3 V2 providerThread liveness, fail-closed missing session, transient retry, and freshProviderContext handoff", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-connectors-v2-")));
  fs.chmodSync(home, 0o700);
  const workspace = path.join(home, ".jack-local-scratch", "seats", seatDigest(), "agents", scope.agentId);

  // Verify T3 V2 threadDetailToV1 preserves live providerThreads status even when session.status === "stopped".
  const v2Idle = threadDetailToV1({
    projection: {
      thread: { id: "t-v2", projectId: "p1", title: "T", modelSelection: { instanceId: "antigravity", model: antigravity.model }, worktreePath: workspace },
      runs: [{ id: "run-1", ordinal: 1, status: "completed" }],
      providerThreads: [{ providerInstanceId: "antigravity", status: "idle", pendingBackgroundTasks: [] }],
    },
  }, "t-v2").thread;
  assert.equal(v2Idle.session.status, "stopped");
  assert.equal(v2Idle.session.providerThreadStatus, "idle");

  const v2Crashed = threadDetailToV1({
    projection: {
      thread: { id: "t-v2", projectId: "p1", title: "T", modelSelection: { instanceId: "antigravity", model: antigravity.model }, worktreePath: workspace },
      runs: [{ id: "run-1", ordinal: 1, status: "completed" }],
      providerThreads: [{ providerInstanceId: "antigravity", status: "not_loaded", pendingBackgroundTasks: [] }],
    },
  }, "t-v2").thread;
  assert.equal(v2Crashed.session.providerThreadStatus, "not_loaded");

  let currentThread = v2Idle;
  let transientFailures = 2;
  const dispatched = [];
  const adapter = new LoopbackRuntimeAdapter({
    client: {
      getSettings: async () => ({}),
      thread: async () => ({ thread: currentThread }),
      turnResult: async ({ threadId, messageId, turnCommandId }) => {
        if (transientFailures > 0) {
          transientFailures -= 1;
          throw new Error("transient network hiccup");
        }
        return {
          threadId,
          messageId,
          turnCommandId,
          turnId: "run-w",
          assistantMessageId: "a-w",
          instanceId: "antigravity",
          model: antigravity.model,
          effort: null,
          state: "succeeded",
          outputText: "READY",
          ...(turnCommandId === "c-w" ? { freshProviderContext: true, nativeContextGeneration: turnCommandId } : {}),
        };
      },
      request: async () => ({ talkTurnResult: "v1", talkFreshProviderContext: "v1", talkFreshProviderContextProviders: ["antigravity"] }),
    },
    workspaceHome: home,
    antigravityWarmupTimeoutMs: 2_000,
    antigravityWarmupPollMs: 10,
    requireAntigravityMcpDiscovery: false,
    prepareTalkWorkspaceImpl: value => ensureLocalTalkWorkspace(value, { home }),
    originateImpl: async (_client, params) => {
      dispatched.push({ op: "originate", message: params.message, freshProviderContext: params.freshProviderContext });
      return { threadId: "t-v2", projectId: "p1", messageId: "m-w", turnCommandId: "c-w" };
    },
    continueImpl: async (_client, params, { prepareTalkWorkspace } = {}) => {
      if (prepareTalkWorkspace) await prepareTalkWorkspace(workspace, { restartIdleSession: async () => {} });
      dispatched.push({ op: "continue", message: params.message, freshProviderContext: params.freshProviderContext });
      return { threadId: params.threadId, projectId: "p1", messageId: params.messageId ?? "m-c", turnCommandId: params.turnCommandId ?? "c-c" };
    },
  });
  adapter.jackOrigin = ORIGIN;

  // P2-4 & P2-5: transient turnResult errors retry cleanly; freshProviderContext goes ONLY to warm-up, NOT real turn!
  await adapter.originate({ workspace, title: "V2 AG", message: "Real V2 Turn 1", freshProviderContext: true, ...antigravity, ...connectors([jack]) });
  assert.equal(transientFailures, 0);
  assert.equal(dispatched[0].message, ANTIGRAVITY_WARMUP_PROMPT);
  assert.equal(dispatched[0].freshProviderContext, true);
  assert.equal(dispatched[1].message, "Real V2 Turn 1");
  assert.equal(dispatched[1].freshProviderContext, undefined);

  // P1-1: V2 idle live providerThread -> WARM (NO re-warm)!
  const rotated = { ...jack, headers: [{ name: "Authorization", value: "Bearer v2-rot-2" }] };
  await adapter.continue({ threadId: "t-v2", message: "Real V2 Turn 2", ...antigravity, ...connectors([rotated]) });
  assert.equal(dispatched.length, 3);
  assert.equal(dispatched[2].message, "Real V2 Turn 2");

  // P1-1: V2 background crash -> providerThreadStatus === "not_loaded" -> RE-WARMS!
  currentThread = v2Crashed;
  await adapter.continue({ threadId: "t-v2", message: "Real V2 Turn 3", ...antigravity, ...connectors([rotated]) });
  assert.equal(dispatched.length, 5);
  assert.equal(dispatched[3].message, ANTIGRAVITY_WARMUP_PROMPT);
  assert.equal(dispatched[4].message, "Real V2 Turn 3");

  // P1-1: missing thread.session fails CLOSED -> cold (RE-WARMS)!
  assert.equal(adapter.isAntigravityCold("t-v2", { id: "t-v2", worktreePath: workspace }), true);
  fs.rmSync(home, { recursive: true, force: true });
});

test("B3 P1-2: thread-events excludes synthetic Antigravity warm-up prompt, READY reply, warm-up tool activity, and warm-up turn_end", () => {
  const threadId = "11111111-1111-4111-8111-111111111111";
  const projected = projectThreadEvents({
    id: threadId,
    session: { status: "ready", activeTurnId: null },
    messages: [
      { id: "m-warm-u", role: "user", text: ANTIGRAVITY_WARMUP_PROMPT, turnId: "run-warm", createdAt: "2026-11-27T10:00:00.000Z" },
      { id: "m-warm-a", role: "assistant", text: "READY", turnId: "run-warm", createdAt: "2026-11-27T10:00:01.000Z" },
      { id: "m-real-u", role: "user", text: "Hello Jack", turnId: "run-real", createdAt: "2026-11-27T10:00:02.000Z" },
      { id: "m-real-a", role: "assistant", text: "Hi there!", turnId: "run-real", createdAt: "2026-11-27T10:00:03.000Z" },
    ],
    activities: [
      { id: "act-warm", kind: "tool.completed", summary: "Spurious tool", turnId: "run-warm", createdAt: "2026-11-27T10:00:00.500Z" },
      { id: "act-real", kind: "tool.completed", summary: "Used tool: ping (jack)", turnId: "run-real", createdAt: "2026-11-27T10:00:02.500Z" },
    ],
    latestTurn: { turnId: "run-real", state: "completed", completedAt: "2026-11-27T10:00:03.500Z" },
  });
  assert.deepEqual(
    projected.events.map((event) => [event.kind, event.eventId]),
    [
      ["message", "message:m-real-u"],
      ["tool_summary", "tool:act-real"],
      ["message", "message:m-real-a"],
      ["turn_end", "turn:run-real"],
    ],
  );
  assert.equal(JSON.stringify(projected).includes("READY"), false);
  assert.equal(JSON.stringify(projected).includes(ANTIGRAVITY_WARMUP_PROMPT), false);
});

test("B3 P1-3: retained-selection continue with mcpServers: [] and lab-switch away from Antigravity both immediately revoke in-RAM proxy routes", async (t) => {
  const { workspace, stops, adapter } = setup();
  t.after(() => adapter.close());
  const configFile = path.join(workspace, ".agents", "plugins", "jack-tools", "mcp_config.json");
  // Report retained Antigravity modelSelection on the thread.
  const baseThread = adapter.client.thread;
  adapter.client.thread = async (id) => {
    const res = await baseThread(id);
    return { thread: { ...res.thread, modelSelection: { instanceId: "antigravity", model: antigravity.model } } };
  };

  // Seed Antigravity with jack token.
  await adapter.continue({ threadId: "t1", message: "first", ...antigravity, ...connectors([jack]) });
  const seededEntry = adapter.antigravityProxy.entryFor(workspace, "jack");
  assert.ok(seededEntry);
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, "utf8")).mcpServers.jack, seededEntry);

  // 1. Retained-selection continue (instanceId omitted!) with mcpServers: [] MUST clear mcp_config.json and revoke RAM route.
  const stopsBeforeClear = stops.length;
  await adapter.continue({ threadId: "t1", message: "clear retained", ...connectors([]) });
  assert.equal(stops.length, stopsBeforeClear + 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, "utf8")).mcpServers, {});
  assert.equal(adapter.antigravityProxy.entryFor(workspace, "jack"), null);
  const revokedAfterClear = await fetch(seededEntry.serverUrl, {
    method: "POST",
    headers: { Authorization: seededEntry.headers.Authorization, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
  });
  assert.equal(revokedAfterClear.status, 401);

  // 2. Re-seed Antigravity, then switch lab to Codex -> RAM route MUST be revoked immediately!
  await adapter.continue({ threadId: "t1", message: "reseed", ...antigravity, ...connectors([jack]) });
  const reseededEntry = adapter.antigravityProxy.entryFor(workspace, "jack");
  assert.ok(reseededEntry);
  await adapter.continue({ threadId: "t1", message: "switch to codex", ...codex, ...connectors([jack]) });
  assert.equal(adapter.antigravityProxy.entryFor(workspace, "jack"), null);
  const revokedAfterSwitch = await fetch(reseededEntry.serverUrl, {
    method: "POST",
    headers: { Authorization: reseededEntry.headers.Authorization, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "server/discover" }),
  });
  assert.equal(revokedAfterSwitch.status, 401);
});

test("B3 P3-1/P3-4: writeBotConnectors fail-closed proxy guard leaves zero partial disk writes, and refusing turns leave proxy state untouched", async (t) => {
  // 1. P3-1: direct writeBotConnectors call without a started proxy throws BEFORE writing .mcp.json, .codex, .agents, or Codex trust.
  const freshHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-connectors-p31-")));
  t.after(() => fs.rmSync(freshHome, { recursive: true, force: true }));
  fs.chmodSync(freshHome, 0o700);
  const freshWorkspace = path.join(freshHome, ".jack-local-scratch", "seats", seatDigest(), "agents", scope.agentId);
  await ensureLocalTalkWorkspace(freshWorkspace, { home: freshHome });
  const codexHome = path.join(freshHome, ".codex");
  assert.throws(
    () => writeBotConnectors(freshWorkspace, true, [jack], { antigravity: true, codexHome }),
    /Antigravity MCP proxy is required and must be started/,
  );
  assert.equal(fs.existsSync(path.join(freshWorkspace, ".mcp.json")), false);
  assert.equal(fs.existsSync(path.join(freshWorkspace, ".codex")), false);
  assert.equal(fs.existsSync(path.join(freshWorkspace, ".agents")), false);
  assert.equal(fs.existsSync(path.join(codexHome, "config.toml")), false);

  // 2. Refusing turn via checkBotConnectorPaths does NOT start an unstarted proxy.
  const unstarted = setup();
  t.after(() => unstarted.adapter.close());
  await unstarted.adapter.originate({ workspace: unstarted.workspace, message: "plain", ...antigravity });
  fs.mkdirSync(path.join(unstarted.workspace, ".git"));
  await assert.rejects(
    unstarted.adapter.continue({ threadId: "t1", message: "blocked", ...antigravity, ...connectors([jack]) }),
    /inside a git repository/,
  );
  assert.equal(unstarted.adapter.antigravityProxy.port, null);

  // 3. Refusing turn (checkBotConnectorPaths AND busy restartIdleSession) leaves live RAM proxy routes untouched!
  let busy = false;
  const live = setup({ running: () => busy });
  t.after(() => live.adapter.close());
  await live.adapter.continue({ threadId: "t1", message: "seed", ...antigravity, ...connectors([jack]) });
  const originalEntry = live.adapter.antigravityProxy.entryFor(live.workspace, "jack");
  assert.ok(originalEntry);

  // Refused by checkBotConnectorPaths (.git planted): live route stays intact.
  fs.mkdirSync(path.join(live.workspace, ".git"));
  await assert.rejects(
    live.adapter.continue({ threadId: "t1", message: "blocked-git", ...antigravity, ...connectors([]) }),
    /inside a git repository/,
  );
  assert.deepEqual(live.adapter.antigravityProxy.entryFor(live.workspace, "jack"), originalEntry);
  fs.rmSync(path.join(live.workspace, ".git"), { recursive: true });

  // Refused by busy restartIdleSession (changing server list while turn is running): live route stays intact.
  busy = true;
  await assert.rejects(
    live.adapter.continue({ threadId: "t1", message: "blocked-busy", ...antigravity, ...connectors([jack, linear]) }),
    /still answering/,
  );
  assert.deepEqual(live.adapter.antigravityProxy.entryFor(live.workspace, "jack"), originalEntry);
  assert.equal(live.adapter.antigravityProxy.entryFor(live.workspace, "linear"), null);
});

test("Antigravity freshProviderContext warm-up receipt propagates on continue & originate, fails closed, and stays bounded", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-connectors-fresh-warmup-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.chmodSync(home, 0o700);
  const workspace = path.join(home, ".jack-local-scratch", "seats", seatDigest(), "agents", scope.agentId);

  const makeHarness = ({ caps = { talkTurnResult: "v1", talkFreshProviderContext: "v1", talkFreshProviderContextProviders: ["antigravity"] }, warmupResultOverride = null } = {}) => {
    let currentCaps = caps;
    let seq = 0;
    const dispatched = [];
    const messagesByThread = new Map();
    const rawTurnResults = new Map();
    const adapter = new LoopbackRuntimeAdapter({
      client: {
        getSettings: async () => ({}),
        thread: async (id) => ({
          thread: {
            id,
            projectId: "proj-1",
            worktreePath: workspace,
            modelSelection: { instanceId: "antigravity", model: antigravity.model },
            session: { status: "ready", providerInstanceId: "antigravity", activeTurnId: null },
            messages: messagesByThread.get(id) ?? [],
          },
        }),
        turnResult: async ({ threadId, messageId, turnCommandId }) => {
          if (rawTurnResults.has(turnCommandId)) return rawTurnResults.get(turnCommandId);
          const base = {
            threadId,
            messageId,
            turnCommandId,
            turnId: `run-${turnCommandId}`,
            assistantMessageId: `asst-${turnCommandId}`,
            instanceId: "antigravity",
            model: antigravity.model,
            effort: null,
            state: "succeeded",
            outputText: "READY",
          };
          if (warmupResultOverride) return warmupResultOverride(base);
          return base;
        },
        request: async () => currentCaps,
      },
      workspaceHome: home,
      antigravityWarmupTimeoutMs: 2_000,
      antigravityWarmupPollMs: 10,
      requireAntigravityMcpDiscovery: false,
      prepareTalkWorkspaceImpl: value => ensureLocalTalkWorkspace(value, { home }),
      originateImpl: async (_client, params) => {
        seq += 1;
        const threadId = `thread-orig-${seq}`;
        const turn = {
          threadId,
          projectId: "proj-1",
          messageId: `orig-msg-${seq}`,
          turnCommandId: `orig-cmd-${seq}`,
          projectCreated: true,
        };
        if (params.freshProviderContext === true && !warmupResultOverride) {
          rawTurnResults.set(turn.turnCommandId, {
            threadId,
            messageId: turn.messageId,
            turnCommandId: turn.turnCommandId,
            turnId: `run-warm-${seq}`,
            assistantMessageId: `asst-warm-${seq}`,
            instanceId: "antigravity",
            model: antigravity.model,
            effort: null,
            state: "succeeded",
            outputText: "READY",
            freshProviderContext: true,
            nativeContextGeneration: turn.turnCommandId,
          });
        }
        dispatched.push({ op: "originate", message: params.message, freshProviderContext: params.freshProviderContext, turn });
        return turn;
      },
      continueImpl: async (_client, params, { prepareTalkWorkspace } = {}) => {
        const list = messagesByThread.get(params.threadId) ?? [];
        const existing = params.messageId && list.some((m) => m.id === params.messageId);
        if (!existing && prepareTalkWorkspace) {
          await prepareTalkWorkspace(workspace, { restartIdleSession: async () => {} });
        }
        seq += 1;
        const turn = {
          threadId: params.threadId,
          projectId: "proj-1",
          messageId: params.messageId ?? `cont-msg-${seq}`,
          turnCommandId: params.turnCommandId ?? `cont-cmd-${seq}`,
        };
        if (!existing) {
          list.push({ id: turn.messageId, role: "user", text: params.message });
          messagesByThread.set(params.threadId, list);
          if (params.freshProviderContext === true && !warmupResultOverride) {
            rawTurnResults.set(turn.turnCommandId, {
              threadId: params.threadId,
              messageId: turn.messageId,
              turnCommandId: turn.turnCommandId,
              turnId: `run-warm-${seq}`,
              assistantMessageId: `asst-warm-${seq}`,
              instanceId: "antigravity",
              model: antigravity.model,
              effort: null,
              state: "succeeded",
              outputText: "READY",
              freshProviderContext: true,
              nativeContextGeneration: turn.turnCommandId,
            });
          }
          dispatched.push({ op: "continue", message: params.message, freshProviderContext: params.freshProviderContext, turn });
        }
        return turn;
      },
    });
    adapter.jackOrigin = ORIGIN;
    t.after(() => adapter.close());
    return { adapter, dispatched, rawTurnResults, setCaps: (next) => { currentCaps = next; } };
  };

  // 1. continue() with freshProviderContext: true on cold Antigravity + Jack MCP tools:
  //    warm-up verifies T3 fresh receipt -> real turn runs without freshProviderContext ->
  //    turnResult omits fresh fields while pending, and propagates them once terminal (succeeded & failed with turnId),
  //    including across idempotent replay.
  {
    const { adapter, dispatched, rawTurnResults } = makeHarness();
    const res = await adapter.continue({
      threadId: "t-cont-fresh",
      messageId: "m-real-1",
      turnCommandId: "c-real-1",
      message: "List my bots",
      freshProviderContext: true,
      ...antigravity,
      ...connectors([jack]),
    });
    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[0].message, ANTIGRAVITY_WARMUP_PROMPT);
    assert.equal(dispatched[0].freshProviderContext, true);
    assert.equal(dispatched[1].message, "List my bots");
    assert.equal(dispatched[1].freshProviderContext, undefined);
    assert.equal(res.messageId, "m-real-1");
    assert.equal(res.turnCommandId, "c-real-1");

    const tuple = { threadId: "t-cont-fresh", messageId: "m-real-1", turnCommandId: "c-real-1" };
    // Pending real turn MUST NOT emit fresh fields.
    rawTurnResults.set("c-real-1", {
      ...tuple, turnId: null, assistantMessageId: null, instanceId: "antigravity", model: antigravity.model, effort: null, state: "pending", outputText: null,
    });
    const pendingRes = await adapter.turnResult(tuple);
    assert.equal(Object.hasOwn(pendingRes, "freshProviderContext"), false);
    assert.equal(Object.hasOwn(pendingRes, "nativeContextGeneration"), false);

    // Terminal succeeded real turn (raw T3 omits fresh fields) propagates verified fresh receipt!
    rawTurnResults.set("c-real-1", {
      ...tuple, turnId: "run-real-1", assistantMessageId: "asst-real-1", instanceId: "antigravity", model: antigravity.model, effort: null, state: "succeeded", outputText: "BOTS_LIST_OK count=7",
    });
    const succeededRes = await adapter.turnResult(tuple);
    assert.equal(succeededRes.freshProviderContext, true);
    assert.equal(succeededRes.nativeContextGeneration, "c-real-1");
    assert.equal(succeededRes.outputText, "BOTS_LIST_OK count=7");

    // Terminal failed real turn WITH turnId also propagates verified fresh receipt.
    rawTurnResults.set("c-real-1", {
      ...tuple, turnId: "run-real-1", assistantMessageId: null, instanceId: "antigravity", model: antigravity.model, effort: null, state: "failed", outputText: null,
    });
    const failedWithTurnRes = await adapter.turnResult(tuple);
    assert.equal(failedWithTurnRes.freshProviderContext, true);
    assert.equal(failedWithTurnRes.nativeContextGeneration, "c-real-1");

    // Idempotent replay of the same continue() does not re-run warm-up and turnResult still finds the receipt.
    const replay = await adapter.continue({
      threadId: "t-cont-fresh",
      messageId: "m-real-1",
      turnCommandId: "c-real-1",
      message: "List my bots",
      freshProviderContext: true,
      ...antigravity,
      ...connectors([jack]),
    });
    assert.equal(dispatched.length, 2);
    assert.equal(replay.turnCommandId, "c-real-1");
    const replayTurnRes = await adapter.turnResult(tuple);
    assert.equal(replayTurnRes.freshProviderContext, true);
    assert.equal(replayTurnRes.nativeContextGeneration, "c-real-1");
  }

  // 2. originate() with freshProviderContext: true (both WITH and WITHOUT idempotencyKey).
  {
    const { adapter, dispatched, rawTurnResults } = makeHarness();
    for (const extra of [{ idempotencyKey: "orig-idem-fresh-1" }, {}]) {
      const before = dispatched.length;
      const origRes = await adapter.originate({
        workspace,
        title: "TOP G · Antigravity",
        message: "Originate fresh turn",
        freshProviderContext: true,
        ...extra,
        ...antigravity,
        ...connectors([jack]),
      });
      assert.equal(dispatched.length, before + 2);
      assert.equal(dispatched[before].op, "originate");
      assert.equal(dispatched[before].freshProviderContext, true);
      assert.equal(dispatched[before + 1].op, "continue");
      assert.equal(dispatched[before + 1].freshProviderContext, undefined);

      rawTurnResults.set(origRes.turnCommandId, {
        threadId: origRes.threadId,
        messageId: origRes.messageId,
        turnCommandId: origRes.turnCommandId,
        turnId: `run-${origRes.turnCommandId}`,
        assistantMessageId: `asst-${origRes.turnCommandId}`,
        instanceId: "antigravity",
        model: antigravity.model,
        effort: null,
        state: "succeeded",
        outputText: "OK",
      });
      const turnRes = await adapter.turnResult({
        threadId: origRes.threadId,
        messageId: origRes.messageId,
        turnCommandId: origRes.turnCommandId,
      });
      assert.equal(turnRes.freshProviderContext, true);
      assert.equal(turnRes.nativeContextGeneration, origRes.turnCommandId);
    }
  }

  // 3. Fail-closed: if warm-up turn-result lacks freshProviderContext, mismatches nativeContextGeneration,
  //    has wrong instanceId, failed state, or missing turnId -> warm-up throws, real turn NEVER dispatches,
  //    and freshAntigravityWarmupReceipts stays empty.
  const badWarmupCases = [
    { label: "missing fresh fields", patch: (base) => base },
    { label: "mismatched nativeContextGeneration", patch: (base) => ({ ...base, freshProviderContext: true, nativeContextGeneration: "wrong-gen" }) },
    { label: "wrong instanceId", patch: (base) => ({ ...base, freshProviderContext: true, nativeContextGeneration: base.turnCommandId, instanceId: "codex" }) },
    { label: "failed warmup state", patch: (base) => ({ ...base, state: "failed", outputText: null, assistantMessageId: null, freshProviderContext: true, nativeContextGeneration: base.turnCommandId }) },
    { label: "missing turnId", patch: (base) => ({ ...base, turnId: null, freshProviderContext: true, nativeContextGeneration: base.turnCommandId }) },
  ];
  for (const { label, patch } of badWarmupCases) {
    const hCont = makeHarness({ warmupResultOverride: patch });
    await assert.rejects(
      hCont.adapter.continue({
        threadId: "t-bad-cont",
        messageId: "m-bad-1",
        turnCommandId: "c-bad-1",
        message: "Should never dispatch",
        freshProviderContext: true,
        ...antigravity,
        ...connectors([jack]),
      }),
      /Antigravity warm-up did not establish fresh provider context/,
      `continue fail-closed: ${label}`,
    );
    assert.equal(hCont.dispatched.length, 1, `continue real turn must not dispatch (${label})`);
    assert.equal(hCont.dispatched[0].message, ANTIGRAVITY_WARMUP_PROMPT);
    assert.equal(hCont.adapter.freshAntigravityWarmupReceipts.size, 0);
    assert.equal(hCont.adapter.warmAntigravityThreads.has("t-bad-cont"), false);

    const hOrig = makeHarness({ warmupResultOverride: patch });
    await assert.rejects(
      hOrig.adapter.originate({
        workspace,
        title: "Bad Warmup",
        message: "Should never dispatch",
        freshProviderContext: true,
        ...antigravity,
        ...connectors([jack]),
      }),
      /Antigravity warm-up did not establish fresh provider context/,
      `originate fail-closed: ${label}`,
    );
    assert.equal(hOrig.dispatched.length, 1, `originate real turn must not dispatch (${label})`);
    assert.equal(hOrig.dispatched[0].message, ANTIGRAVITY_WARMUP_PROMPT);
    assert.equal(hOrig.adapter.freshAntigravityWarmupReceipts.size, 0);
  }

  // 4. Provider mismatch, missing turnId, pending state, and capability withdrawal guards in turnResult().
  {
    const { adapter, rawTurnResults, setCaps } = makeHarness();
    const res = await adapter.continue({
      threadId: "t-guard",
      messageId: "m-guard",
      turnCommandId: "c-guard",
      message: "Guard test",
      freshProviderContext: true,
      ...antigravity,
      ...connectors([jack]),
    });
    const tuple = { threadId: "t-guard", messageId: res.messageId, turnCommandId: res.turnCommandId };

    // Wrong provider instanceId -> MUST NOT attach fresh fields.
    rawTurnResults.set("c-guard", {
      ...tuple, turnId: "run-g", assistantMessageId: "asst-g", instanceId: "codex", model: "gpt-5.6-sol", effort: null, state: "succeeded", outputText: "ok",
    });
    const wrongProvider = await adapter.turnResult(tuple);
    assert.equal(Object.hasOwn(wrongProvider, "freshProviderContext"), false);
    assert.equal(Object.hasOwn(wrongProvider, "nativeContextGeneration"), false);

    // Failed without turnId -> MUST NOT attach fresh fields.
    rawTurnResults.set("c-guard", {
      ...tuple, turnId: null, assistantMessageId: null, instanceId: "antigravity", model: antigravity.model, effort: null, state: "failed", outputText: null,
    });
    const noTurnId = await adapter.turnResult(tuple);
    assert.equal(Object.hasOwn(noTurnId, "freshProviderContext"), false);
    assert.equal(Object.hasOwn(noTurnId, "nativeContextGeneration"), false);

    // Pending even with turnId -> MUST NOT attach fresh fields.
    rawTurnResults.set("c-guard", {
      ...tuple, turnId: "run-g", assistantMessageId: null, instanceId: "antigravity", model: antigravity.model, effort: null, state: "pending", outputText: null,
    });
    const pendingWithTurn = await adapter.turnResult(tuple);
    assert.equal(Object.hasOwn(pendingWithTurn, "freshProviderContext"), false);
    assert.equal(Object.hasOwn(pendingWithTurn, "nativeContextGeneration"), false);

    // Capability withdrawn between warm-up and turnResult -> fails closed!
    rawTurnResults.set("c-guard", {
      ...tuple, turnId: "run-g", assistantMessageId: "asst-g", instanceId: "antigravity", model: antigravity.model, effort: null, state: "succeeded", outputText: "ok",
    });
    setCaps({ talkTurnResult: "v1", talkFreshProviderContext: 0 });
    await assert.rejects(adapter.turnResult(tuple), /unavailable/);
  }

  // 5. Bounded FIFO map: inserting > 256 receipts evicts oldest entries cleanly without unbounded growth.
  {
    const { adapter } = makeHarness();
    for (let i = 0; i < 270; i += 1) {
      adapter.recordFreshAntigravityWarmupReceipt("t-cap", `m-${i}`, `c-${i}`, {
        warmupTurnCommandId: `w-${i}`,
        warmupTurnId: `run-${i}`,
        instanceId: "antigravity",
      });
    }
    assert.equal(adapter.freshAntigravityWarmupReceipts.size, 256);
    assert.equal(adapter.freshAntigravityWarmupReceipts.has("t-cap\0m-0\0c-0"), false);
    assert.equal(adapter.freshAntigravityWarmupReceipts.has("t-cap\0m-13\0c-13"), false);
    assert.equal(adapter.freshAntigravityWarmupReceipts.has("t-cap\0m-14\0c-14"), true);
    assert.equal(adapter.freshAntigravityWarmupReceipts.has("t-cap\0m-269\0c-269"), true);
  }

  // 6. Normal Antigravity turn WITHOUT freshProviderContext: true does NOT attach fresh fields.
  {
    const { adapter, rawTurnResults } = makeHarness();
    const normal = await adapter.continue({
      threadId: "t-normal",
      messageId: "m-normal",
      turnCommandId: "c-normal",
      message: "Regular turn",
      ...antigravity,
      ...connectors([jack]),
    });
    assert.equal(adapter.freshAntigravityWarmupReceipts.size, 0);
    const tuple = { threadId: "t-normal", messageId: normal.messageId, turnCommandId: normal.turnCommandId };
    rawTurnResults.set("c-normal", {
      ...tuple, turnId: "run-normal", assistantMessageId: "asst-normal", instanceId: "antigravity", model: antigravity.model, effort: null, state: "succeeded", outputText: "Normal reply",
    });
    const turnRes = await adapter.turnResult(tuple);
    assert.equal(Object.hasOwn(turnRes, "freshProviderContext"), false);
    assert.equal(Object.hasOwn(turnRes, "nativeContextGeneration"), false);
  }
});

test("Slice 2: steer/queue with Jack tools on a busy thread is refused as still answering, and runs on an idle one", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-connectors-steer-")));
  fs.chmodSync(home, 0o700);
  const workspace = path.join(home, ".jack-local-scratch", "seats", seatDigest(), "agents", scope.agentId);
  const threadId = "44444444-4444-4444-8444-444444444444";
  const state = { status: "running", dispatched: [], messages: [] };
  const adapter = new LoopbackRuntimeAdapter({
    client: {
      getSettings: async () => ({}),
      protocol: async () => 2,
      thread: async (id) => ({ thread: { id, projectId: "p", worktreePath: workspace, messages: state.messages,
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "effort", value: "high" }] },
        session: state.status === "running" ? { status: "running", activeTurnId: "run-a" } : { status: state.status, activeTurnId: null } } }),
      dispatch: async (command) => {
        state.dispatched.push(command);
        if (command.type === "thread.session.stop") state.status = "stopped";
        if (command.type === "thread.turn.start") state.messages.push({ id: command.message.messageId, role: "user", text: command.message.text });
        return {};
      },
      request: async () => ({ projection: { thread: { id: threadId }, runs: [{ id: "run-b", status: "running", userMessageId: "m-steer" }], messages: [] } }),
    },
    workspaceHome: home,
    prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
  });
  adapter.jackOrigin = ORIGIN;
  const send = (deliveryIntent, messageId) => adapter.continue({ threadId, message: "also do y", runtimeMode: "full-access", messageId, turnCommandId: `c-${messageId}`, deliveryIntent, ...claude, ...connectors([jack]) });

  // Jack tools rotate their token every turn, so a non-Antigravity lab must restart
  // its session first; a busy thread cannot, and nothing reaches T3.
  for (const intent of ["steer", "queue"]) {
    await assert.rejects(send(intent, `m-busy-${intent}`), (error) => refusalOf(error).code === "talk.still_answering");
  }
  assert.deepEqual(state.dispatched, []);

  state.status = "ready";
  const result = await send("steer", "m-steer");
  assert.deepEqual(state.dispatched.map((command) => command.type), ["thread.session.stop", "thread.turn.start"]);
  assert.equal(state.dispatched[1].deliveryIntent, "steer");
  assert.deepEqual(result.delivery, { requested: "steer", accepted: true, deliveredAs: "turn", turnId: "run-b", activeRunId: "run-b" });
  fs.rmSync(home, { recursive: true, force: true });
});

test("Slice 2: a busy Antigravity thread gets no warm-up, even when this pairer has not seen it warm", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-connectors-ag-busy-")));
  fs.chmodSync(home, 0o700);
  const workspace = path.join(home, ".jack-local-scratch", "seats", seatDigest(), "agents", scope.agentId);
  const sent = [];
  let busy = true;
  const adapter = new LoopbackRuntimeAdapter({
    client: {
      getSettings: async () => ({}),
      thread: async (id) => ({ thread: { id, projectId: "p", worktreePath: workspace, modelSelection: { instanceId: "antigravity", model: antigravity.model },
        session: busy ? { status: "running", providerInstanceId: "antigravity", activeTurnId: "run-user" } : { status: "stopped", providerInstanceId: "antigravity", activeTurnId: null } } }),
      turnResult: async (tuple) => ({ ...tuple, turnId: "run-warm", assistantMessageId: "a", instanceId: "antigravity", model: antigravity.model, effort: null, state: "succeeded", outputText: "READY" }),
      dispatch: async () => ({}),
    },
    workspaceHome: home,
    antigravityWarmupTimeoutMs: 200,
    antigravityWarmupPollMs: 10,
    requireAntigravityMcpDiscovery: false,
    prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
    continueImpl: async (_client, params, { prepareTalkWorkspace } = {}) => {
      if (prepareTalkWorkspace) await prepareTalkWorkspace(workspace, { restartIdleSession: async () => {} });
      sent.push(params.message);
      return { threadId: params.threadId, projectId: "p", messageId: params.messageId ?? "m", turnCommandId: params.turnCommandId ?? "c" };
    },
  });
  adapter.jackOrigin = ORIGIN;
  assert.equal(adapter.warmAntigravityThreads.has("t-ag"), false);
  await adapter.continue({ threadId: "t-ag", message: "steer this", deliveryIntent: "steer", ...antigravity, ...connectors([jack]) });
  assert.deepEqual(sent, ["steer this"], "no warm-up prompt joins or queues behind the user's running turn");

  // The same cold thread when idle still warms up first.
  busy = false;
  await adapter.continue({ threadId: "t-ag", message: "next", ...antigravity, ...connectors([jack]) });
  assert.deepEqual(sent.slice(1), [ANTIGRAVITY_WARMUP_PROMPT, "next"]);
  fs.rmSync(home, { recursive: true, force: true });
});

test("KRA-11298: Antigravity fresh warmup receipts survive mid-turn pairer restarts via disk and T3 V2 projection", async (t) => {
  const { nativeWarmupFreshProof } = await import("../src/t3-v2.mjs");
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-connectors-durable-warmup-")));
  fs.chmodSync(home, 0o700);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, ".jack-local-scratch", "seats", seatDigest(), "agents", scope.agentId);
  const rawTurnResults = new Map();
  const threadId = "t-restart-survive";
  const makeClient = () => ({
    getSettings: async () => ({}),
    talkCapabilities: async () => ({
      talkTurnResult: "v1",
      talkFreshProviderContext: "v1",
      talkFreshProviderContextProviders: ["antigravity"],
    }),
    serverCapabilities: async () => ({ talkTurnResult: "v1", talkFreshProviderContext: "v1", freshContext: true }),
    request: async () => ({ talkTurnResult: "v1", talkFreshProviderContext: "v1", talkFreshProviderContextProviders: ["antigravity"] }),
    shell: async () => ({ projects: [{ id: "proj-1", workspaceRoot: workspace }], threads: [] }),
    thread: async (id) => ({
      thread: {
        id,
        projectId: "proj-1",
        worktreePath: workspace,
        modelSelection: { instanceId: "antigravity", model: antigravity.model },
        session: { status: "idle", providerInstanceId: "antigravity", activeTurnId: null },
        messages: [],
      },
    }),
    turnResult: async (tuple) => rawTurnResults.get(tuple.turnCommandId) ?? {
      ...tuple, turnId: null, assistantMessageId: null, instanceId: "antigravity", model: antigravity.model, effort: null, state: "pending", outputText: null,
    },
    dispatch: async () => ({}),
  });

  // 1. Pairer process #1 starts fresh Antigravity turn with Jack MCP tools (records durable disk receipt).
  const adapter1 = new LoopbackRuntimeAdapter({
    client: makeClient(),
    workspaceHome: home,
    antigravityWarmupTimeoutMs: 2_000,
    antigravityWarmupPollMs: 5,
    requireAntigravityMcpDiscovery: false,
    prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
    continueImpl: async (_client, params, { prepareTalkWorkspace } = {}) => {
      if (prepareTalkWorkspace) await prepareTalkWorkspace(workspace, { restartIdleSession: async () => {} });
      const turn = {
        threadId: params.threadId,
        projectId: "proj-1",
        messageId: params.messageId ?? "m-warm",
        turnCommandId: params.turnCommandId ?? "c-warm",
      };
      if (params.freshProviderContext === true) {
        rawTurnResults.set(turn.turnCommandId, {
          ...turn,
          turnId: "run-warm-1",
          assistantMessageId: "asst-warm-1",
          instanceId: "antigravity",
          model: antigravity.model,
          effort: null,
          state: "succeeded",
          outputText: "READY",
          freshProviderContext: true,
          nativeContextGeneration: turn.turnCommandId,
        });
      }
      return turn;
    },
  });
  adapter1.jackOrigin = ORIGIN;
  t.after(() => adapter1.close());

  const res = await adapter1.continue({
    threadId,
    messageId: "m-long-1",
    turnCommandId: "c-long-1",
    message: "Run a 30-minute Octopus task",
    freshProviderContext: true,
    ...antigravity,
    ...connectors([jack]),
  });

  // Simulate long turn finishing AFTER pairer process #1 was killed and pairer process #2 booted (empty RAM Map!).
  rawTurnResults.set("c-long-1", {
    threadId,
    messageId: res.messageId,
    turnCommandId: res.turnCommandId,
    turnId: "run-long-1",
    assistantMessageId: "asst-long-1",
    instanceId: "antigravity",
    model: antigravity.model,
    effort: "high",
    state: "succeeded",
    outputText: "Completed 30-minute Octopus work cleanly.",
  });

  const adapter2 = new LoopbackRuntimeAdapter({
    client: makeClient(),
    workspaceHome: home,
    prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
  });
  adapter2.jackOrigin = ORIGIN;
  t.after(() => adapter2.close());
  assert.equal(adapter2.freshAntigravityWarmupReceipts.size, 0, "fresh process starts with empty RAM map");

  const recovered = await adapter2.turnResult({ threadId, messageId: "m-long-1", turnCommandId: "c-long-1" });
  assert.equal(recovered.state, "succeeded");
  assert.equal(recovered.outputText, "Completed 30-minute Octopus work cleanly.");
  assert.equal(recovered.freshProviderContext, true);
  assert.equal(recovered.nativeContextGeneration, "c-long-1");

  // 2. Fail-closed disk security: insecure (0644) or symlinked receipt file is ignored.
  if (process.platform !== "win32") {
    fs.chmodSync(adapter2.warmupReceiptsFile, 0o644);
    const adapter3 = new LoopbackRuntimeAdapter({
      client: makeClient(),
      workspaceHome: home,
      prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
    });
    adapter3.jackOrigin = ORIGIN;
    t.after(() => adapter3.close());
    const unverified = await adapter3.turnResult({ threadId, messageId: "m-long-1", turnCommandId: "c-long-1" });
    assert.equal(Object.hasOwn(unverified, "freshProviderContext"), false, "world-readable receipt file must be refused");
  }

  // 3. T3 V2 thread projection fallback: even with no disk receipt at all (warmupReceiptsFile: null),
  //    adjacent completed Antigravity warmup run with freshContext: true proves fresh context;
  //    non-adjacent, failed, wrong-prompt, wrong-provider, or steered turns fail closed.
  const makeV2Detail = ({ prevOverrides = {}, prevText = ANTIGRAVITY_WARMUP_PROMPT, extraBetween = false, targetOverrides = {} } = {}) => ({
    projection: {
      thread: { id: threadId, projectId: "proj-1", worktreePath: workspace },
      runs: [
        {
          id: "run:thread:1:ordinal:1",
          ordinal: 1,
          status: "completed",
          userMessageId: "m-warm",
          providerInstanceId: "antigravity",
          freshContext: true,
          modelSelection: { instanceId: "antigravity", model: antigravity.model },
          ...prevOverrides,
        },
        ...(extraBetween ? [{
          id: "run:thread:1:ordinal:2",
          ordinal: 2,
          status: "completed",
          userMessageId: "m-mid",
          providerInstanceId: "antigravity",
          freshContext: false,
          modelSelection: { instanceId: "antigravity", model: antigravity.model },
        }] : []),
        {
          id: "run:thread:1:ordinal:3",
          ordinal: 3,
          status: "completed",
          userMessageId: "m-real",
          providerInstanceId: "antigravity",
          freshContext: false,
          modelSelection: { instanceId: "antigravity", model: antigravity.model },
          ...targetOverrides,
        },
      ],
      messages: [
        { id: "m-warm", role: "user", runId: "run:thread:1:ordinal:1", text: prevText },
        ...(extraBetween ? [{ id: "m-mid", role: "user", runId: "run:thread:1:ordinal:2", text: "intervening" }] : []),
        { id: "m-real", role: "user", runId: "run:thread:1:ordinal:3", text: "Real turn" },
        { id: "asst-real", role: "assistant", runId: "run:thread:1:ordinal:3", text: "Done", streaming: false },
      ],
      turnItems: [],
    },
  });

  const validProof = nativeWarmupFreshProof(makeV2Detail(), { threadId, messageId: "m-real", warmupPrompt: ANTIGRAVITY_WARMUP_PROMPT });
  assert.deepEqual(validProof, { warmupTurnId: "run:thread:1:ordinal:1", instanceId: "antigravity" });
  assert.equal(nativeWarmupFreshProof(makeV2Detail({ extraBetween: true }), { threadId, messageId: "m-real", warmupPrompt: ANTIGRAVITY_WARMUP_PROMPT }), null);
  assert.equal(nativeWarmupFreshProof(makeV2Detail({ prevOverrides: { freshContext: false } }), { threadId, messageId: "m-real", warmupPrompt: ANTIGRAVITY_WARMUP_PROMPT }), null);
  assert.equal(nativeWarmupFreshProof(makeV2Detail({ prevOverrides: { status: "failed" } }), { threadId, messageId: "m-real", warmupPrompt: ANTIGRAVITY_WARMUP_PROMPT }), null);
  assert.equal(nativeWarmupFreshProof(makeV2Detail({ prevText: "Not a warmup prompt" }), { threadId, messageId: "m-real", warmupPrompt: ANTIGRAVITY_WARMUP_PROMPT }), null);
  assert.equal(nativeWarmupFreshProof(makeV2Detail({ prevOverrides: { providerInstanceId: "codex" } }), { threadId, messageId: "m-real", warmupPrompt: ANTIGRAVITY_WARMUP_PROMPT }), null);
  assert.equal(nativeWarmupFreshProof(makeV2Detail({ targetOverrides: { providerInstanceId: "codex" } }), { threadId, messageId: "m-real", warmupPrompt: ANTIGRAVITY_WARMUP_PROMPT }), null);
});

test("Wave 2: fresh Antigravity turn on a busy thread refuses immediately without queuing a warm-up; steer still passes", async (t) => {
  const { classifyFailure } = await import("../src/failure-codes.mjs");
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-connectors-busy-fresh-")));
  fs.chmodSync(home, 0o700);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, ".jack-local-scratch", "seats", seatDigest(), "agents", scope.agentId);

  let sessionState = { status: "running", providerInstanceId: "antigravity", activeTurnId: "run-active" };
  const dispatched = [];
  const adapter = new LoopbackRuntimeAdapter({
    client: {
      getSettings: async () => ({}),
      talkCapabilities: async () => ({
        talkTurnResult: "v1",
        talkFreshProviderContext: "v1",
        talkFreshProviderContextProviders: ["antigravity"],
      }),
      request: async () => ({
        talkTurnResult: "v1",
        talkFreshProviderContext: "v1",
        talkFreshProviderContextProviders: ["antigravity"],
      }),
      thread: async (id) => ({
        thread: {
          id,
          projectId: "proj-1",
          worktreePath: workspace,
          modelSelection: { instanceId: "antigravity", model: antigravity.model },
          session: sessionState,
          messages: [{ id: "m-existing", role: "user", text: "prior turn" }],
        },
      }),
      dispatch: async () => ({ sequence: 1 }),
    },
    workspaceHome: home,
    antigravityWarmupTimeoutMs: 200,
    antigravityWarmupPollMs: 10,
    requireAntigravityMcpDiscovery: false,
    prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
    continueImpl: async (_client, params, { prepareTalkWorkspace } = {}) => {
      if (prepareTalkWorkspace) await prepareTalkWorkspace(workspace, { restartIdleSession: async () => {} });
      dispatched.push({ message: params.message, deliveryIntent: params.deliveryIntent, freshProviderContext: params.freshProviderContext });
      return { threadId: params.threadId, projectId: "proj-1", messageId: params.messageId ?? "m-1", turnCommandId: params.turnCommandId ?? "c-1" };
    },
  });
  adapter.jackOrigin = ORIGIN;
  t.after(() => adapter.close());

  for (const busySession of [
    { status: "running", providerInstanceId: "antigravity", activeTurnId: "run-active" },
    { status: "starting", providerInstanceId: "antigravity", activeTurnId: null },
    { status: "idle", providerInstanceId: "antigravity", activeTurnId: "run-draining" },
  ]) {
    sessionState = busySession;
    await assert.rejects(
      adapter.continue({
        threadId: "t-busy-fresh",
        messageId: "m-fresh-1",
        turnCommandId: "c-fresh-1",
        message: "Fresh prompt while busy",
        freshProviderContext: true,
        ...antigravity,
        ...connectors([jack]),
      }),
      (error) => {
        assert.match(error.message, /Thread already has an active turn/);
        assert.equal(refusalOf(error).code, "talk.still_answering");
        assert.equal(classifyFailure({ error }).code, "session_busy");
        return true;
      },
    );
  }
  assert.deepEqual(dispatched, [], "zero warm-ups or real turns dispatched onto busy thread");
  assert.equal(adapter.antigravityProxy.port, null, "refused fresh turn did not even start proxy or mutate connectors");

  // Steer (without freshProviderContext) on the same busy thread STILL works without warm-up.
  sessionState = { status: "running", providerInstanceId: "antigravity", activeTurnId: "run-active" };
  await adapter.continue({
    threadId: "t-busy-fresh",
    message: "Steer while running",
    deliveryIntent: "steer",
    ...antigravity,
    ...connectors([jack]),
  });
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].message, "Steer while running");
  assert.equal(dispatched[0].deliveryIntent, "steer");

  // Idempotent replay of an existing message on a busy thread still succeeds without warm-up.
  const replay = await adapter.continue({
    threadId: "t-busy-fresh",
    messageId: "m-existing",
    turnCommandId: "c-existing",
    message: "prior turn",
    freshProviderContext: true,
    ...antigravity,
    ...connectors([jack]),
  });
  assert.equal(replay.messageId, "m-existing");
  assert.equal(dispatched.length, 2);
});

test("Wave 2: unresolved timed-out warm-up is tracked, blocks subsequent continue until cancelled, then recovers cleanly", async (t) => {
  const { classifyFailure } = await import("../src/failure-codes.mjs");
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-connectors-unresolved-warmup-")));
  fs.chmodSync(home, 0o700);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, ".jack-local-scratch", "seats", seatDigest(), "agents", scope.agentId);

  let warmupLive = false;
  let allowCancel = false;
  let warmupState = "pending";
  const interrupted = [];
  const dispatched = [];
  const adapter = new LoopbackRuntimeAdapter({
    client: {
      getSettings: async () => ({}),
      thread: async (id) => ({
        thread: {
          id,
          projectId: "proj-1",
          worktreePath: workspace,
          modelSelection: { instanceId: "antigravity", model: antigravity.model },
          session: warmupLive
            ? { status: "running", providerInstanceId: "antigravity", activeTurnId: "run-orphan-warm" }
            : { status: "ready", providerInstanceId: "antigravity", activeTurnId: null },
          messages: [],
        },
      }),
      turnResult: async ({ threadId, messageId, turnCommandId }) => ({
        threadId,
        messageId,
        turnCommandId,
        turnId: "run-orphan-warm",
        assistantMessageId: warmupState === "succeeded" ? "asst-warm" : null,
        instanceId: "antigravity",
        model: antigravity.model,
        effort: null,
        state: warmupState,
        outputText: warmupState === "succeeded" ? "READY" : null,
      }),
      dispatch: async (cmd) => {
        if (cmd.type === "thread.turn.interrupt") {
          interrupted.push(cmd);
          if (allowCancel) {
            warmupLive = false;
            warmupState = "cancelled";
          }
        }
        return { sequence: 1 };
      },
    },
    workspaceHome: home,
    antigravityWarmupTimeoutMs: 40,
    antigravityWarmupPollMs: 10,
    requireAntigravityMcpDiscovery: false,
    interruptOptions: { startWaitMs: 60, terminalWaitMs: 60, totalBudgetMs: 120, intervalMs: 10 },
    prepareTalkWorkspaceImpl: (value) => ensureLocalTalkWorkspace(value, { home }),
    continueImpl: async (_client, params, { prepareTalkWorkspace } = {}) => {
      if (prepareTalkWorkspace) await prepareTalkWorkspace(workspace, { restartIdleSession: async () => {} });
      dispatched.push(params.message);
      if (params.message === ANTIGRAVITY_WARMUP_PROMPT && !allowCancel) {
        warmupLive = true;
        warmupState = "pending";
      } else if (params.message === ANTIGRAVITY_WARMUP_PROMPT && allowCancel) {
        warmupLive = false;
        warmupState = "succeeded";
      }
      return { threadId: params.threadId, projectId: "proj-1", messageId: params.messageId ?? "m-1", turnCommandId: params.turnCommandId ?? "c-1" };
    },
  });
  adapter.jackOrigin = ORIGIN;
  t.after(() => adapter.close());

  // 1. Warm-up times out AND interruptWarmup() fails to confirm (returns unavailable) -> recorded in unresolvedWarmups.
  await assert.rejects(
    adapter.continue({ threadId: "t-orphan", message: "Turn 1", ...antigravity, ...connectors([jack]) }),
    /Antigravity session warm-up timed out/,
  );
  assert.deepEqual(dispatched, [ANTIGRAVITY_WARMUP_PROMPT]);
  assert.equal(interrupted.length, 1);
  assert.equal(adapter.unresolvedWarmups.has("t-orphan"), true);
  const tracked = adapter.unresolvedWarmups.get("t-orphan");
  assert.equal(tracked.threadId, "t-orphan");
  assert.ok(tracked.messageId);
  assert.ok(tracked.turnCommandId);

  // 2. Next continue() attempts cleanup interruptLockFree first; still unconfirmed -> refuses BEFORE dispatching!
  await assert.rejects(
    adapter.continue({ threadId: "t-orphan", message: "Turn 2 blocked", ...antigravity, ...connectors([jack]) }),
    (error) => {
      assert.match(error.message, /Previous Antigravity session warm-up is still active/);
      assert.equal(refusalOf(error).code, "talk.still_answering");
      assert.equal(classifyFailure({ error }).code, "session_busy");
      return true;
    },
  );
  assert.equal(interrupted.length, 2, "cleanup interrupt was retried under thread lock");
  assert.deepEqual(dispatched, [ANTIGRAVITY_WARMUP_PROMPT], "no new turn or warm-up dispatched while orphan is unconfirmed");
  assert.equal(adapter.unresolvedWarmups.has("t-orphan"), true);

  // 3. Once the orphaned warm-up cancels cleanly on retry, unresolvedWarmups clears and continue() proceeds!
  allowCancel = true;
  await adapter.continue({ threadId: "t-orphan", message: "Turn 3 recovered", ...antigravity, ...connectors([jack]) });
  assert.equal(interrupted.length, 3);
  assert.equal(adapter.unresolvedWarmups.has("t-orphan"), false);
  assert.equal(dispatched.at(-1), "Turn 3 recovered");

  // 4. Bounded map invariant: inserting > 256 unresolved warmups evicts oldest.
  for (let i = 0; i < 270; i += 1) {
    adapter.recordUnresolvedWarmup({ threadId: `t-cap-${i}`, messageId: `m-${i}`, turnCommandId: `c-${i}` });
  }
  assert.equal(adapter.unresolvedWarmups.size, 256);
  assert.equal(adapter.unresolvedWarmups.has("t-cap-0"), false);
  assert.equal(adapter.unresolvedWarmups.has("t-cap-13"), false);
  assert.equal(adapter.unresolvedWarmups.has("t-cap-14"), true);
  assert.equal(adapter.unresolvedWarmups.has("t-cap-269"), true);
});

test("Wave 2: isAntigravityCold trusts T3 V2 live providerThreads across pairer restarts while failing closed otherwise", () => {
  const adapter = new LoopbackRuntimeAdapter({ client: {} });
  assert.equal(adapter.warmAntigravityThreads.size, 0);

  const v2Idle = threadDetailToV1({
    projection: {
      thread: { id: "t-v2-restart", projectId: "p1", title: "T", modelSelection: { instanceId: "antigravity", model: antigravity.model } },
      runs: [{ id: "run-1", ordinal: 1, status: "completed" }],
      providerThreads: [{ providerInstanceId: "antigravity", status: "idle", pendingBackgroundTasks: [] }],
    },
  }, "t-v2-restart").thread;

  // Fresh pairer (empty warmAntigravityThreads) trusts live V2 antigravity providerThread when restarted === false.
  assert.equal(adapter.isAntigravityCold("t-v2-restart", v2Idle, { restarted: false }), false);
  assert.equal(adapter.warmAntigravityThreads.has("t-v2-restart"), true);

  // Also trusts active V2 providerThread and providerThreadStatus fallback on a fresh pairer.
  const adapterActive = new LoopbackRuntimeAdapter({ client: {} });
  assert.equal(adapterActive.isAntigravityCold("t-v2-active", {
    id: "t-v2-active",
    orchestrationProtocol: 2,
    session: { status: "stopped", providerInstanceId: "antigravity", providerThreadStatus: "idle" },
  }, { restarted: false }), false);
  assert.equal(adapterActive.warmAntigravityThreads.has("t-v2-active"), true);

  // Fail-closed: restarted === true ALWAYS reports cold and clears warm cache.
  assert.equal(adapter.isAntigravityCold("t-v2-restart", v2Idle, { restarted: true }), true);
  assert.equal(adapter.warmAntigravityThreads.has("t-v2-restart"), false);

  // Fail-closed: non-live V2 providerThreads statuses, wrong provider, empty providerThreads, missing session.
  for (const status of ["not_loaded", "closed", "error", "archived"]) {
    const dead = threadDetailToV1({
      projection: {
        thread: { id: "t-dead", projectId: "p1", title: "T", modelSelection: { instanceId: "antigravity", model: antigravity.model } },
        runs: [{ id: "run-1", ordinal: 1, status: "completed" }],
        providerThreads: [{ providerInstanceId: "antigravity", status, pendingBackgroundTasks: [] }],
      },
    }, "t-dead").thread;
    assert.equal(adapter.isAntigravityCold("t-dead", dead, { restarted: false }), true, `status=${status}`);
  }
  const wrongProvider = threadDetailToV1({
    projection: {
      thread: { id: "t-codex", projectId: "p1", title: "T", modelSelection: { instanceId: "antigravity", model: antigravity.model } },
      runs: [{ id: "run-1", ordinal: 1, status: "completed" }],
      providerThreads: [{ providerInstanceId: "codex", status: "idle", pendingBackgroundTasks: [] }],
    },
  }, "t-codex").thread;
  assert.equal(adapter.isAntigravityCold("t-codex", wrongProvider, { restarted: false }), true);

  const emptyProviders = threadDetailToV1({
    projection: {
      thread: { id: "t-empty", projectId: "p1", title: "T", modelSelection: { instanceId: "antigravity", model: antigravity.model } },
      runs: [{ id: "run-1", ordinal: 1, status: "completed" }],
      providerThreads: [],
    },
  }, "t-empty").thread;
  assert.equal(adapter.isAntigravityCold("t-empty", emptyProviders, { restarted: false }), true);

  // Fail-closed: V1 thread without warmAntigravityThreads stays cold even when session.status === "ready".
  const freshV1 = new LoopbackRuntimeAdapter({ client: {} });
  assert.equal(freshV1.isAntigravityCold("t-v1", {
    id: "t-v1",
    session: { status: "ready", providerInstanceId: "antigravity", activeTurnId: null },
  }, { restarted: false }), true);
});
