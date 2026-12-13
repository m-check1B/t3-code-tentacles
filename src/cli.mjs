#!/usr/bin/env node
import { IntentDispatchError } from "./orchestrate.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createAutoReauth, policyT3Bin, reauthenticate } from "./t3-auth.mjs";
import { runPolicyShow } from "./managed-policy.mjs";
import { COMPUTER_COMMANDS, ensureForward, loadComputer, remoteIssueSpawn } from "./computers.mjs";
import { requireFullThreadId, T3Client } from "./t3-client.mjs";
import {
  ALLOW_ALL_MENTION_POLICY,
  doctor,
  formatDoctor,
  installCodexAppProvider,
  installDeepSeekProvider,
  installKimiProvider,
  installProvider,
  installPiProvider,
  originate,
  originateDefaultModel,
  originateLookup,
  removeDeepSeekProvider,
  removeCodexAppProvider,
  removeKimiProvider,
  removeProvider,
  removePiProvider,
  restoreNativeGrok,
  routeMentionsOnce,
  useNativeGrokCachedAuth,
} from "./bridge.mjs";
import {
  DEFAULT_DEEPSEEK_INSTANCE_ID,
  DEFAULT_DEEPSEEK_MODEL,
  DEFAULT_CODEX_APP_INSTANCE_ID,
  DEFAULT_HERMES_PROFILE,
  DEFAULT_INSTANCE_ID,
  DEFAULT_KIMI_INSTANCE_ID,
  DEFAULT_KIMI_MODEL,
  DEFAULT_MODEL,
  DEFAULT_PI_INSTANCE_ID,
  DEFAULT_PI_MODEL,
  DEFAULT_PI_PROVIDER,
  resolveCodexAppExecutable,
  resolveExecutable,
} from "./config.mjs";
import { requireRequestedProviderConstructable } from "./hermes-acp-launch.mjs";
import {
  defaultModelForLab,
  ORIGINATE_LABS,
  parseModelOptionFlags,
  requireAdvertisedLab,
  requireExplicitRuntimeMode,
  resolveModelSelection,
  RUNTIME_MODES,
} from "./model-selection.mjs";
import { applyIntents, observe, report, streamStallIdleMs, INTENT_ACTIONS } from "./orchestrate.mjs";
import { LoopbackRuntimeAdapter, OutboundPairer } from "./outbound-pairer.mjs";
import {
  CapabilityCache,
  DEFAULT_CAPABILITIES_FILE,
  formatCapabilities,
  scanCapabilities,
  writeCapabilitiesFile,
} from "./capabilities.mjs";
import { probeResponds, respondsRequest } from "./doctor-probe.mjs";
import { DEFAULT_PAIR_STATE_FILE } from "./pair-state.mjs";
import { redactHomePaths } from "./platform.mjs";
import {
  installService,
  restartService,
  serviceIdentity,
  serviceStatus,
  uninstallService,
} from "./service.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PACKAGE_VERSION = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")).version;
const RESERVED_REMOVED_INSTANCE_IDS = new Set(["claude-openrouter"]);
const PROVIDER_INSTANCE_COMMANDS = new Set([
  "install-provider", "remove-provider", "install-pi-provider", "remove-pi-provider",
  "install-deepseek-provider", "remove-deepseek-provider", "install-kimi-provider", "remove-kimi-provider",
  "install-codex-app-provider", "remove-codex-app-provider",
]);
export const KNOWN_COMMANDS = new Set([
  "reauth", "doctor", "pair", "install-provider", "remove-provider", "install-pi-provider", "remove-pi-provider",
  "install-deepseek-provider", "remove-deepseek-provider", "install-kimi-provider", "remove-kimi-provider",
  "install-codex-app-provider", "remove-codex-app-provider",
  "restore-native-grok", "use-native-grok-cached-auth", "observe", "report", "act", "orchestrate", "originate", "originate-lookup", "watch",
  "install-service", "service-status", "restart-service", "uninstall-service", "capabilities",
]);

function assertNoReservedRemovedInstance(command, instanceId) {
  if (PROVIDER_INSTANCE_COMMANDS.has(command) && RESERVED_REMOVED_INSTANCE_IDS.has(instanceId)) {
    throw new Error(`Provider instance '${instanceId}' is reserved legacy state and cannot be installed, repurposed, or removed by Tentacles`);
  }
}

const ORIGINATE_OPTION_KEYS = new Set([
  "computer",
  "workspace",
  "title",
  "message",
  "runtime-mode",
  "idempotency-key",
  "instance",
  "model",
  "budget",
  "option",
  "state-file",
]);

export function parseArgs(argv) {
  const [command = "help", ...rest] = argv;
  const options = { _: [] };
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    if (!argument.startsWith("--")) {
      options._.push(argument);
      continue;
    }
    const key = argument.slice(2);
    if (command === "originate" && !ORIGINATE_OPTION_KEYS.has(key)) {
      throw new Error(`Unknown originate option --${key}; run tentacles help for supported options`);
    }
    if (key === "help" || key === "once" || key === "allow-all-projects" || key === "no-wait" || key === "json" || key === "no-labs" || key === "enable-interrupt" || key === "enable-originate-lookup") {
      options[key] = true;
      continue;
    }
    const value = rest[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for --${key}`);
    if (key === "option" || key === "allow-workspace") {
      if (!Array.isArray(options[key])) options[key] = [];
      options[key].push(value);
    } else {
      options[key] = value;
    }
    index += 1;
  }
  return { command, options };
}

function required(options, key) {
  const value = options[key];
  if (!value) throw new Error(`Missing required option --${key}`);
  return value;
}

/**
 * Parse owner-local workspace allowlist entries from repeatable `--allow-workspace`
 * flags and `TENTACLES_ALLOWED_WORKSPACES` (path-delimiter separated). Never read
 * from remote RPC parameters. Existing entries are validated as real non-symlink
 * directories and canonicalized with realpath.
 */
export function parseAllowedWorkspaces({ flagValues = [], envValue = process.env.TENTACLES_ALLOWED_WORKSPACES } = {}) {
  const rawEntries = [];
  if (Array.isArray(flagValues)) {
    for (const value of flagValues) rawEntries.push(value);
  } else if (flagValues !== undefined && flagValues !== null) {
    rawEntries.push(flagValues);
  }
  if (typeof envValue === "string" && envValue.length > 0) {
    for (const part of envValue.split(path.delimiter)) {
      if (part.length > 0) rawEntries.push(part);
    }
  }
  const canonical = new Set();
  for (const raw of rawEntries) {
    if (typeof raw !== "string" || raw.length === 0 || raw.length > 1024 || /[\u0000-\u001f\u007f]/.test(raw) || !path.isAbsolute(raw)) {
      throw new Error("--allow-workspace / TENTACLES_ALLOWED_WORKSPACES entries must be absolute directory paths");
    }
    const resolved = path.resolve(raw);
    try {
      const stat = fs.lstatSync(resolved);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error("--allow-workspace / TENTACLES_ALLOWED_WORKSPACES entries must be real non-symlink directories");
      }
      canonical.add(fs.realpathSync(resolved));
    } catch (error) {
      if (error.code === "ENOENT") {
        canonical.add(resolved);
      } else {
        throw error;
      }
    }
  }
  return [...canonical];
}

export function parseIntentOption(options) {
  const hasIntent = options.intent !== undefined;
  const hasIntentFile = options["intent-file"] !== undefined;
  if (hasIntent && hasIntentFile) {
    throw new Error("act accepts --intent or --intent-file, not both; pass exactly one");
  }
  const raw = hasIntent ? options.intent : hasIntentFile ? readIntentFile(options["intent-file"]) : null;
  if (raw === null) throw new Error("act requires --intent '{...}' or --intent-file PATH");
  try { return JSON.parse(raw); }
  catch (error) { throw new Error(`Intent is not valid JSON: ${error.message}`); }
}

function parseIntentFileOption(options) {
  const file = required(options, "intent-file");
  const raw = readIntentFile(file);
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (error) { throw new Error(`Intent file is not valid JSON: ${error.message}`); }
  const intents = Array.isArray(parsed) ? parsed : parsed.intents;
  if (!Array.isArray(intents)) throw new Error("Intent file must contain an array of intents or an object with an intents array");
  return intents;
}

function readIntentFile(file) {
  const destination = path.resolve(file);
  const stat = fs.statSync(destination);
  if (!stat.isFile()) throw new Error(`Intent file is not a regular file: ${destination}`);
  if (stat.size > 4 * 1024 * 1024) throw new Error(`Intent file exceeds the 4 MiB bound: ${destination}`);
  return fs.readFileSync(destination, "utf8");
}

function resolvePiExecutable() {
  const configured = process.env.PI_BIN;
  if (!configured) return resolveExecutable("pi");
  if (!path.isAbsolute(configured)) throw new Error("PI_BIN must be an absolute executable path when installing the Pi provider");
  fs.accessSync(configured, fs.constants.X_OK);
  return fs.realpathSync(configured);
}

function resolveDshAcpExecutable(option) {
  const configured = option || process.env.DSH_ACP_BIN;
  if (!configured) return undefined;
  if (!path.isAbsolute(configured)) throw new Error("DSH_ACP_BIN must be an absolute executable path when installing the DeepSeek provider");
  fs.accessSync(configured, fs.constants.X_OK);
  return fs.realpathSync(configured);
}

function resolveKimiExecutable(option) {
  const configured = option || process.env.KIMI_BIN;
  if (!configured) return resolveExecutable("kimi");
  if (!path.isAbsolute(configured)) throw new Error("KIMI_BIN must be an absolute executable path when installing the Kimi provider");
  fs.accessSync(configured, fs.constants.X_OK);
  return fs.realpathSync(configured);
}

export function usage() {
  return `Tentacles — chair CLI and additive ACP adapters for T3 Code.
Hermes was the first tentacle. The public command is tentacles; t3-agent-bridge is an exact alias.

Valid act actions:
  ${[...INTENT_ACTIONS].join("\n  ")}
  thread.session.stop is an alias of thread.stop.

Usage:
  tentacles --version | -V
  tentacles reauth --t3-bin /absolute/t3 --t3-home /absolute/.t3 [--token-file /absolute/t3.token]
  tentacles reauth --computer NAME [--t3-bin /remote/t3] [--t3-home /remote/.t3]
  tentacles doctor [--json] [--models summary|full] [--responds all|LAB,LAB] [--responds-timeout SECONDS]
  tentacles capabilities scan [--json] [--no-labs]
  tentacles pair --pair-file OWNER_ONLY_JSON --machine-id SPHERE_MACHINE_ID [--pair-state-file PATH] [--enable-interrupt] [--enable-originate-lookup] [--allow-workspace DIR]
  tentacles install-provider [--instance hermes] [--profile default] [--model MODEL]
  tentacles remove-provider [--instance hermes]
  tentacles install-codex-app-provider [--instance codex-app] [--codex-app-bin PATH]
  tentacles remove-codex-app-provider [--instance codex-app]
  tentacles install-pi-provider [--instance pi] [--model gpt-5.6-terra] [--pi-provider openai-codex]
  tentacles remove-pi-provider [--instance pi]
  tentacles install-deepseek-provider [--instance deepseek] [--model deepseek/deepseek-v4-flash] [--dsh-acp-bin PATH]
  tentacles remove-deepseek-provider [--instance deepseek]
  tentacles install-kimi-provider [--instance kimi] [--model moonshotai/kimi-k3] [--kimi-bin PATH]
  tentacles remove-kimi-provider [--instance kimi]
  tentacles restore-native-grok
  tentacles use-native-grok-cached-auth
  tentacles observe
  tentacles report --thread THREAD_ID
  tentacles act --intent '{...}' [--intent-file PATH] [--no-wait]
  tentacles orchestrate --intent-file PATH [--no-wait]
  tentacles originate --workspace PATH --title TITLE --message TEXT --runtime-mode ${RUNTIME_MODES.join("|")} [--idempotency-key KEY] [--instance ${ORIGINATE_LABS.join("|")}] [--model MODEL] [--budget low|medium|high] [--option id=value]
  tentacles originate-lookup --idempotency-key KEY [--state-file PATH]
  tentacles watch --once --allow-all-projects [--profile PROFILE] [--instance INSTANCE]
  tentacles watch --allow-all-projects [--interval 2000] [--state-file PATH] [--max-messages 10]
  tentacles install-service --profile PROFILE --instance INSTANCE [service options]
  tentacles service-status --profile PROFILE --instance INSTANCE
  tentacles restart-service --profile PROFILE --instance INSTANCE
  tentacles uninstall-service --profile PROFILE --instance INSTANCE

The tentacles command is the public CLI. t3-agent-bridge is an exact alias.
The legacy t3-hermes command remains an exact compatibility alias.
Run doctor to print the advertised lab matrix for this machine
(ready / installed / explicit). Advertised is not proved. Use --json for the
machine-readable document. Doctor never prints tokens or secrets.
--responds (opt-in, one model call per lab) sends one no-tools probe turn to
every ready lab (or the listed labs) in a doctor-probe workspace and reports
responds / no_response / error with the time to the first model event. A probe
that gets no answer within --responds-timeout (default 60) is interrupted.

report --thread returns a compact parent-check document (Done | generating |
ready/idle | blocked | stalled, plus an error-presence marker and a bounded model label)
from one per-thread HTTP read; provider error text is never printed. stalled is a
generating turn whose newest activity is a stream disconnect/reconnect warning
and that has been idle past TENTACLES_STALL_IDLE_MINUTES (default 10).
It does not scrape the observe snapshot. observe remains the additive full-state
read. THREAD_ID must be a full thread UUID; short IDs are display-only. Use
threadId from tentacles originate or threads[].id from tentacles observe.

capabilities scan lists the connectors on this computer: vendor CLIs from the
curated registry (installed, version, signed in or out), MCP servers, plugins and
skills configured per lab (names only), and lab readiness. Each missing or
signed-out row carries its one fix. Probes are time-boxed and never start a
login. The result is also written owner-only to <state dir>/capabilities.v1.json.
A running pair refreshes it every 5 minutes and sends it with doctor-status.

Codex routes are explicit: --instance codex uses T3's standalone CLI runtime;
--instance codex-app uses the separately configured Codex app-bundled runtime.
Both use T3's native codex driver and its app-server transport.

Remote pairing is opt-in. The pair command opens one outbound WSS connection;
T3 remains on loopback. The one-shot pair offer is read from a 0600 file and
removed only after the relay acknowledges the bind. Never pass a token on the
command line.

Runtime mode safety invariant:
  Every originate and every non-empty continue runs full-access, for every lab
  (T3-native selections and every Tentacles-additive adapter). Pass
  --runtime-mode full-access on originate and "runtimeMode":"full-access" on
  thread.continue intents. Omitting the runtime mode fails closed; it is never
  a compliant operation, and no approval popup is part of the validated path.

Environment:
  Service options:
  --model MODEL --interval MS --t3-url LOOPBACK_ORIGIN --hermes-url LOOPBACK_ORIGIN
  --token-file PATH --state-file PATH --max-messages 1..100 --allow-all-projects

Service operations are namespaced by an explicit filesystem-safe profile and
instance. They never choose a profile implicitly.

Environment:
  T3_URL                    default http://127.0.0.1:3773
  TENTACLES_COMPUTER        default for --computer NAME (doctor, observe, report, act, orchestrate, originate, reauth):
                            run against the T3 environment on that computer through an SSH loopback forward
  TENTACLES_COMPUTERS_FILE  default <state dir>/computers.json
  TENTACLES_T3_AUTO_REAUTH  0 disables the local one-time reauth + retry on a T3 401 (default on)
  TENTACLES_T3_BIN          T3 CLI for that reauth (default: t3 on PATH, else newest <T3 home>/runtime/versions/*/t3, else <T3 home>/bin/t3)
  TENTACLES_T3_HOME         T3 home for that reauth (default ~/.t3)
  TENTACLES_STALL_IDLE_MINUTES  default 10: idle window before report/observe call a disconnected turn stalled
  TENTACLES_ALLOWED_WORKSPACES  optional colon-separated (semicolon on Windows) absolute folders admitted by tentacles pair
  T3_HERMES_TOKEN_FILE      default ~/.local/state/t3-hermes-bridge/t3.token
  T3_HERMES_MODEL           default deepseek:deepseek-v4-flash
  CODEX_APP_BIN             optional absolute <App>.app/Contents/Resources/codex path
  HERMES_URL                default http://127.0.0.1:8642
  HERMES_PROFILE            used by bin/t3-hermes-acp; default default`;
}

function serviceOptions(options, { requireIdentity = true } = {}) {
  const identity = requireIdentity
    ? serviceIdentity({ profile: required(options, "profile"), instance: required(options, "instance") })
    : { profile: options.profile || DEFAULT_HERMES_PROFILE, instance: options.instance || DEFAULT_INSTANCE_ID };
  return {
    ...identity,
    model: options.model || DEFAULT_MODEL,
    interval: options.interval || 2000,
    t3Url: options["t3-url"] || process.env.T3_URL,
    hermesUrl: options["hermes-url"] || process.env.HERMES_URL,
    tokenFile: options["token-file"] || process.env.T3_HERMES_TOKEN_FILE,
    stateFile: options["state-file"],
    maxMessages: options["max-messages"] || 10,
    allowAllProjects: options["allow-all-projects"] === true,
  };
}

function writeWatchStatus(statusFile, event) {
  if (!statusFile) return;
  const destination = path.resolve(statusFile);
  const directory = path.dirname(destination);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  const temporary = `${destination}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({ ...event, at: new Date().toISOString() }) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, destination);
    fs.chmodSync(destination, 0o600);
  } finally {
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (options.help === true || command === "help" || command === "--help" || command === "-h") {
    console.log(usage());
    return;
  }
  if (command === "--version" || command === "-V") {
    console.log(PACKAGE_VERSION);
    return;
  }
  if (!KNOWN_COMMANDS.has(command)) throw new Error(`Unknown command: ${command}\n\n${usage()}`);
  if (command === "originate-lookup") {
    // Read-only and local: the ledger file only, no T3 connection.
    console.log(JSON.stringify(originateLookup({ idempotencyKey: required(options, "idempotency-key"), ...(options["state-file"] ? { stateFile: options["state-file"] } : {}) }), null, 2));
    return;
  }
  const reportThreadId = command === "report" ? requireFullThreadId(required(options, "thread")) : null;
  const instanceId = options.instance || DEFAULT_INSTANCE_ID;
  assertNoReservedRemovedInstance(command, instanceId);
  const model = options.model || DEFAULT_MODEL;
  let originateSelection = null;
  const selectOriginateModel = (labId, labModel) => resolveModelSelection({
    instanceId: labId,
    model: labModel,
    options: parseModelOptionFlags(options.option),
    budget: options.budget,
  });
  if (command === "originate") {
    const labInstanceId = requireAdvertisedLab(options.instance || DEFAULT_INSTANCE_ID, "--instance");
    // Validates --instance/--option early; without --model the real default is resolved after the client exists.
    const labModel = options.model || defaultModelForLab(labInstanceId);
    if (!labModel) {
      throw new Error(`${labInstanceId} is an explicit lab; pass --model with a model T3 currently advertises`);
    }
    originateSelection = selectOriginateModel(labInstanceId, labModel);
  }

  if (command === "capabilities") {
    const [subcommand = "scan"] = options._;
    if (subcommand !== "scan") throw new Error(`Unknown capabilities subcommand: ${subcommand}; use capabilities scan`);
    let doctorReport;
    if (options["no-labs"] !== true) {
      try {
        doctorReport = await Promise.race([
          doctor(new T3Client({ reauth: createAutoReauth() }), { pairStateFile: DEFAULT_PAIR_STATE_FILE }),
          delay(10_000).then(() => null),
        ]);
      } catch {
        doctorReport = null;
      }
    }
    const document = await scanCapabilities({ version: PACKAGE_VERSION, doctorReport });
    writeCapabilitiesFile(document, options["capabilities-file"] || DEFAULT_CAPABILITIES_FILE);
    console.log(options.json ? JSON.stringify(document, null, 2) : formatCapabilities(document));
    return;
  }

  if (command === "install-service") {
    console.log(JSON.stringify(installService({ cliPath: fileURLToPath(import.meta.url), ...serviceOptions(options) }), null, 2));
    return;
  }
  if (command === "service-status") {
    console.log(JSON.stringify(serviceStatus(serviceOptions(options)), null, 2));
    return;
  }
  if (command === "restart-service") {
    console.log(JSON.stringify(restartService(serviceOptions(options)), null, 2));
    return;
  }
  if (command === "uninstall-service") {
    console.log(JSON.stringify(uninstallService(serviceOptions(options)), null, 2));
    return;
  }

  const computerName = options.computer || process.env.TENTACLES_COMPUTER || null;
  let computer = null;
  if (computerName) {
    if (!COMPUTER_COMMANDS.has(command)) throw new Error(`--computer is not supported for ${command}`);
    computer = loadComputer(computerName);
  }

  if (command === "reauth" && computer) {
    const t3Bin = options["t3-bin"] || computer.t3Bin;
    const t3Home = options["t3-home"] || computer.t3Home;
    if (!t3Bin || !t3Home) throw new Error(`Computer ${computer.name} needs t3Bin and t3Home in the registry or --t3-bin/--t3-home`);
    console.log(JSON.stringify({ computer: computer.name, ...reauthenticate({
      t3Bin,
      t3Home,
      tokenFile: computer.tokenFile,
      spawnImpl: remoteIssueSpawn(computer),
      remote: true,
    }) }));
    return;
  }
  if (command === "reauth") {
    console.log(JSON.stringify(reauthenticate({
      t3Bin: required(options, "t3-bin"),
      t3Home: required(options, "t3-home"),
      tokenFile: options["token-file"],
    })));
    return;
  }
  // Refuse bad probe flags before any forward or doctor round-trip.
  const responds = command === "doctor" ? respondsRequest(options, computerName) : null;
  if (computer) await ensureForward(computer);
  const client = computer ? new T3Client({ baseUrl: computer.t3Url, tokenFile: computer.tokenFile }) : new T3Client({ reauth: createAutoReauth() });

  if (command === "doctor") {
    const localT3Home = process.env.TENTACLES_T3_HOME?.trim() || process.env.T3CODE_HOME?.trim() || path.join(os.homedir(), ".t3");
    const result = await doctor(client, {
      instanceId,
      pairStateFile: options["pair-state-file"] || DEFAULT_PAIR_STATE_FILE,
      models: options.models || "summary",
      t3Home: computer ? null : localT3Home,
      // KRA-8715: the installed fingerprint comes from the local `t3 policy show`; a remote computer reports it unknown.
      policyShow: computer ? null : runPolicyShow({
        t3Bin: policyT3Bin({ t3Bin: process.env.TENTACLES_T3_BIN || null, t3Home: localT3Home }),
        t3Home: process.env.TENTACLES_T3_HOME || null,
      }),
      remoteAccess: Boolean(computer),
    });
    if (responds) result.responds = await probeResponds(client, result.labs, responds);
    console.log(options.json ? JSON.stringify(result, null, 2) : formatDoctor(result));
    if (result.t3?.auth?.status === "invalid" || result.t3?.reachable === false) process.exitCode = 1;
    return;
  }
  if (command === "pair") {
    const pairStateFile = options["pair-state-file"] || DEFAULT_PAIR_STATE_FILE;
    const allowedWorkspaces = parseAllowedWorkspaces({
      flagValues: options["allow-workspace"],
      envValue: process.env.TENTACLES_ALLOWED_WORKSPACES,
    });
    const capabilityCache = new CapabilityCache({ scan: () => scanCapabilities({ version: PACKAGE_VERSION }) });
    void capabilityCache.refresh().catch(() => {});
    const runtime = new LoopbackRuntimeAdapter({ client, pairStateFile, capabilityCache, allowedWorkspaces });
    const pairer = new OutboundPairer({
      runtime,
      pairStateFile,
      enableInterrupt: options["enable-interrupt"] === true,
      enableOriginateLookup: options["enable-originate-lookup"] === true,
      onEvent: (event) => console.error(JSON.stringify(event)),
    });
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    try {
      await pairer.run({
        pairFile: path.resolve(required(options, "pair-file")),
        machineId: required(options, "machine-id"),
        signal: controller.signal,
      });
    } finally {
      process.removeListener("SIGTERM", stop);
      process.removeListener("SIGINT", stop);
      await runtime.close?.();
    }
    return;
  }
  if (command === "install-provider") {
    const wrapperPath = path.join(repoRoot, "bin", "t3-hermes-acp");
    const result = await installProvider(client, {
      wrapperPath,
      instanceId,
      model,
      hermesBin: process.env.HERMES_BIN || resolveExecutable("hermes"),
      hermesProfile: options.profile || DEFAULT_HERMES_PROFILE,
    });
    console.log(JSON.stringify({ installed: true, instanceId, provider: result.provider?.instanceId || instanceId }, null, 2));
    return;
  }
  if (command === "remove-provider") {
    console.log(JSON.stringify(await removeProvider(client, { instanceId }), null, 2));
    return;
  }
  if (command === "install-codex-app-provider") {
    const codexAppInstanceId = options.instance || DEFAULT_CODEX_APP_INSTANCE_ID;
    const binaryPath = resolveCodexAppExecutable(options["codex-app-bin"]);
    const result = await installCodexAppProvider(client, { binaryPath, instanceId: codexAppInstanceId });
    console.log(JSON.stringify({
      installed: true,
      instanceId: codexAppInstanceId,
      runtime: "codex-app",
      integration: "t3-native",
      provider: result.provider?.instanceId || codexAppInstanceId,
    }, null, 2));
    return;
  }
  if (command === "remove-codex-app-provider") {
    console.log(JSON.stringify(await removeCodexAppProvider(client, {
      instanceId: options.instance || DEFAULT_CODEX_APP_INSTANCE_ID,
    }), null, 2));
    return;
  }
  if (command === "install-pi-provider") {
    const piInstanceId = options.instance || DEFAULT_PI_INSTANCE_ID;
    const piModel = options.model || DEFAULT_PI_MODEL;
    const result = await installPiProvider(client, {
      wrapperPath: path.join(repoRoot, "bin", "t3-pi-acp"),
      instanceId: piInstanceId,
      model: piModel,
      piBin: resolvePiExecutable(),
      piProvider: options["pi-provider"] || process.env.PI_PROVIDER || DEFAULT_PI_PROVIDER,
    });
    console.log(JSON.stringify({ installed: true, instanceId: piInstanceId, provider: result.provider?.instanceId || piInstanceId }, null, 2));
    return;
  }
  if (command === "remove-pi-provider") {
    console.log(JSON.stringify(await removePiProvider(client, { instanceId: options.instance || DEFAULT_PI_INSTANCE_ID }), null, 2));
    return;
  }
  if (command === "install-deepseek-provider") {
    const deepseekInstanceId = options.instance || DEFAULT_DEEPSEEK_INSTANCE_ID;
    const deepseekModel = options.model || DEFAULT_DEEPSEEK_MODEL;
    const result = await installDeepSeekProvider(client, {
      wrapperPath: path.join(repoRoot, "bin", "t3-deepseek-acp"),
      instanceId: deepseekInstanceId,
      model: deepseekModel,
      dshAcpBin: resolveDshAcpExecutable(options["dsh-acp-bin"]),
    });
    console.log(JSON.stringify({ installed: true, instanceId: deepseekInstanceId, provider: result.provider?.instanceId || deepseekInstanceId }, null, 2));
    return;
  }
  if (command === "remove-deepseek-provider") {
    console.log(JSON.stringify(await removeDeepSeekProvider(client, { instanceId: options.instance || DEFAULT_DEEPSEEK_INSTANCE_ID }), null, 2));
    return;
  }
  if (command === "install-kimi-provider") {
    const kimiInstanceId = options.instance || DEFAULT_KIMI_INSTANCE_ID;
    const kimiModel = options.model || DEFAULT_KIMI_MODEL;
    const result = await installKimiProvider(client, {
      wrapperPath: path.join(repoRoot, "bin", "t3-kimi-acp"),
      instanceId: kimiInstanceId,
      model: kimiModel,
      kimiBin: resolveKimiExecutable(options["kimi-bin"]),
    });
    console.log(JSON.stringify({ installed: true, instanceId: kimiInstanceId, provider: result.provider?.instanceId || kimiInstanceId }, null, 2));
    return;
  }
  if (command === "remove-kimi-provider") {
    console.log(JSON.stringify(await removeKimiProvider(client, { instanceId: options.instance || DEFAULT_KIMI_INSTANCE_ID }), null, 2));
    return;
  }
  if (command === "restore-native-grok") {
    console.log(JSON.stringify(await restoreNativeGrok(client), null, 2));
    return;
  }
  if (command === "use-native-grok-cached-auth") {
    console.log(JSON.stringify(await useNativeGrokCachedAuth(client, {
      wrapperPath: path.join(repoRoot, "bin", "t3-native-grok-cached-auth"),
    }), null, 2));
    return;
  }
  if (command === "observe") {
    console.log(JSON.stringify(await observe(client, { stallIdleMs: streamStallIdleMs() }), null, 2));
    return;
  }
  if (command === "report") {
    console.log(JSON.stringify(await report(client, reportThreadId, { stallIdleMs: streamStallIdleMs() }), null, 2));
    return;
  }
  if (command === "act") {
    const intent = parseIntentOption(options);
    console.log(JSON.stringify(await applyIntents(client, [intent], { wait: options["no-wait"] !== true }), null, 2));
    return;
  }
  if (command === "orchestrate") {
    const intents = parseIntentFileOption(options);
    console.log(JSON.stringify(await applyIntents(client, intents, { wait: options["no-wait"] !== true }), null, 2));
    return;
  }
  if (command === "originate") {
    const runtimeMode = requireExplicitRuntimeMode(options["runtime-mode"], "--runtime-mode");
    // KRA-6909: without --model, use the same default doctor reports for this lab.
    if (!options.model) {
      const { instanceId: labInstanceId } = originateSelection;
      originateSelection = selectOriginateModel(labInstanceId, await originateDefaultModel(client, labInstanceId));
    }
    if (originateSelection.instanceId === "hermes") {
      requireRequestedProviderConstructable(originateSelection.model);
    }
    const workspace = required(options, "workspace");
    // On another computer the workspace is a path there; never resolve it against this cwd.
    if (computer && !path.posix.isAbsolute(workspace)) throw new Error("--workspace must be an absolute path on the target computer");
    const result = await originate(client, {
      workspace: computer ? workspace : path.resolve(workspace),
      title: required(options, "title"),
      message: required(options, "message"),
      instanceId: originateSelection.instanceId,
      model: originateSelection.model,
      options: originateSelection.options,
      runtimeMode,
      idempotencyKey: options["idempotency-key"],
      stateFile: options["state-file"] || computer?.stateFile,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === "watch") {
    const watch = serviceOptions(options, { requireIdentity: false });
    if (!watch.allowAllProjects) {
      throw new Error("Mention routing is deny-by-default; pass --allow-all-projects to explicitly authorise all non-Hermes T3 projects");
    }
    const interval = Number(watch.interval);
    if (!Number.isFinite(interval) || interval < 250 || interval > 3_600_000) throw new Error("--interval must be between 250ms and 3600000ms");
    const maxMessages = Number(watch.maxMessages);
    if (!Number.isInteger(maxMessages) || maxMessages < 1 || maxMessages > 100) throw new Error("--max-messages must be an integer between 1 and 100");
    let stopping = false;
    let wake = null;
    const stop = () => { stopping = true; wake?.(); };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    let consecutiveFailures = 0;
    const wait = async (milliseconds) => {
      await new Promise((resolve) => { wake = resolve; delay(milliseconds).then(resolve); });
      wake = null;
    };
    do {
      try {
        const routed = await routeMentionsOnce(client, {
          stateFile: watch.stateFile,
          instanceId: watch.instance,
          model: watch.model,
          maxMessages,
          policy: ALLOW_ALL_MENTION_POLICY,
        });
        for (const route of routed) console.log(JSON.stringify({ event: "mention.routed", ...route }));
        writeWatchStatus(options["status-file"], { event: "watch.ok", profile: watch.profile, instance: watch.instance, routed: routed.length });
        consecutiveFailures = 0;
      } catch (error) {
        consecutiveFailures += 1;
        const baseDelay = Math.min(60_000, 1_000 * (2 ** Math.min(consecutiveFailures - 1, 6)));
        const retryDelayMs = Math.max(250, Math.floor(baseDelay * (0.8 + Math.random() * 0.4)));
        writeWatchStatus(options["status-file"], { event: "watch.error", profile: watch.profile, instance: watch.instance, errorType: error?.name || "Error", consecutiveFailures, retryDelayMs });
        console.error(JSON.stringify({ event: "watch.error", errorType: error?.name || "Error", consecutiveFailures, retryDelayMs }));
        if (options.once) throw error;
        await wait(retryDelayMs);
        continue;
      }
      if (options.once) break;
      await wait(interval);
    } while (!stopping);
    return;
  }
  throw new Error(`Unknown command: ${command}\n\n${usage()}`);
}

export function isDirectCliInvocation(moduleUrl, argv1, { platform = process.platform, realpath = fs.realpathSync } = {}) {
  if (!argv1) return false;
  const invoked = pathToFileURL(realpath(argv1)).href;
  // Windows paths are case-insensitive; drive-letter case can differ (c: vs C:).
  return platform === "win32" ? moduleUrl.toLowerCase() === invoked.toLowerCase() : moduleUrl === invoked;
}

// Only run the CLI when executed directly (bin/t3-agent-bridge execs this
// module); importing it for tests must not start a command.
if (isDirectCliInvocation(import.meta.url, process.argv[1])) {
  main().catch((error) => {
    if (error instanceof IntentDispatchError) console.log(JSON.stringify([...(error.results ?? []), error.receipt], null, 2));
    const message = redactHomePaths(error?.message || "command failed", os.homedir())
      .replace(/\b(?:authorization|bearer)\s*[:=]?\s*\S+/gi, "$1 [redacted]")
      .replace(/\b(?:sk|xox[baprs]|gh[pousr])-[A-Za-z0-9_-]{8,}\b/g, "[redacted]");
    console.error(`tentacles: ${message}`);
    process.exitCode = 1;
  });
}
