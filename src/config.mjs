import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultStateDir, executableCandidates, privateModeOk } from "./platform.mjs";

export const DEFAULT_T3_URL = "http://127.0.0.1:3773";
export const DEFAULT_HERMES_URL = "http://127.0.0.1:8642";
export const DEFAULT_INSTANCE_ID = "hermes";
export const DEFAULT_MODEL = process.env.T3_HERMES_MODEL || "deepseek:deepseek-v4-flash";
export const DEFAULT_PI_INSTANCE_ID = "pi";
export const DEFAULT_PI_PROVIDER = process.env.T3_PI_PROVIDER || "openai-codex";
export const BUILT_IN_PI_MODEL = "gpt-5.6-terra";
export const DEFAULT_PI_MODEL = process.env.T3_PI_MODEL || BUILT_IN_PI_MODEL;
export const DEFAULT_DEEPSEEK_INSTANCE_ID = "deepseek";
export const BUILT_IN_DEEPSEEK_MODEL = "deepseek/deepseek-v4-flash";
// KRA-6909: the only read of T3_DEEPSEEK_MODEL. It runs at call time so doctor and
// originate (both through labDefaultModel in bridge.mjs) see the same override.
export function deepseekModelOverride() {
  return process.env.T3_DEEPSEEK_MODEL || null;
}
export const DEFAULT_DEEPSEEK_MODEL = deepseekModelOverride() || BUILT_IN_DEEPSEEK_MODEL;
export const DEFAULT_KIMI_INSTANCE_ID = "kimi";
export const BUILT_IN_KIMI_MODEL = "moonshotai/kimi-k3";
export const DEFAULT_KIMI_MODEL = process.env.T3_KIMI_MODEL || BUILT_IN_KIMI_MODEL;
export const DEFAULT_CODEX_APP_INSTANCE_ID = "codex-app";
export const DEFAULT_HERMES_PROFILE = process.env.HERMES_PROFILE || "default";
export const DEFAULT_STATE_DIR = defaultStateDir();
export const DEFAULT_TOKEN_FILE = path.join(DEFAULT_STATE_DIR, "t3.token");
export const DEFAULT_OPENROUTER_TOKEN_FILE = path.join(DEFAULT_STATE_DIR, "openrouter.token");
export const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const DEFAULT_BRIDGE_STATE_FILE = path.join(DEFAULT_STATE_DIR, "bridge-state.json");

function readPrivateTokenFile(tokenFile, label) {
  let linkStat;
  try {
    linkStat = fs.lstatSync(tokenFile);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`${label} file is missing: ${tokenFile}`);
    throw error;
  }
  if (linkStat.isSymbolicLink()) throw new Error(`Token file must not be a symlink: ${tokenFile}`);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const descriptor = fs.openSync(tokenFile, flags);
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) throw new Error(`Token path is not a regular file: ${tokenFile}`);
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      throw new Error(`Token file is not owned by the current user: ${tokenFile}`);
    }
    if (!privateModeOk(stat.mode)) {
      throw new Error(`Token file permissions are too broad: ${tokenFile}; expected mode 0600`);
    }
    if (stat.size < 16 || stat.size > 16_384) {
      throw new Error(`Token file size is outside the accepted range: ${tokenFile}`);
    }
    const token = fs.readFileSync(descriptor, "utf8").trim();
    if (!/^[^\s\u0000-\u001f\u007f]{16,16384}$/.test(token)) {
      throw new Error(`${label} has an invalid format: ${tokenFile}`);
    }
    return token;
  } finally {
    fs.closeSync(descriptor);
  }
}

// KRA-10852: a first run has no bearer yet. Only a missing file or a zero-byte,
// owner-owned regular file counts; every other bad token file still fails closed.
export function tokenFileUnset(tokenFile = process.env.T3_HERMES_TOKEN_FILE || DEFAULT_TOKEN_FILE) {
  let stat;
  try { stat = fs.lstatSync(tokenFile); } catch (error) { return error.code === "ENOENT"; }
  return stat.isFile() && stat.size === 0 && (typeof process.getuid !== "function" || stat.uid === process.getuid());
}

export function readToken(tokenFile = process.env.T3_HERMES_TOKEN_FILE || DEFAULT_TOKEN_FILE) {
  return readPrivateTokenFile(tokenFile, "T3 bearer token");
}

export function readOpenRouterToken(tokenFile = process.env.OPENROUTER_TOKEN_FILE || DEFAULT_OPENROUTER_TOKEN_FILE) {
  return readPrivateTokenFile(tokenFile, "OpenRouter API token");
}

export function ensurePrivateDirectory(directory = DEFAULT_STATE_DIR) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
}

// Windows honours PATHEXT (.exe/.cmd/.bat only); POSIX keeps the exact name.
export function resolveExecutable(name, searchPath = process.env.PATH || "", { platform = process.platform, env = process.env } = {}) {
  for (const candidate of executableCandidates(name, searchPath, { platform, env })) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return fs.realpathSync(candidate);
    } catch {}
  }
  throw new Error(`Executable not found on PATH: ${name}`);
}

export function isCodexAppBundleExecutablePath(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  const normalized = path.normalize(value.trim());
  return /(?:^|[/\\])[^/\\]+\.app[/\\]Contents[/\\]Resources(?:[/\\]codex-cli[/\\]bin)?[/\\]codex$/.test(normalized);
}

export function resolveCodexAppExecutable(
  configured = process.env.CODEX_APP_BIN,
  candidates = [
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
    "/Applications/ChatGPT.app/Contents/Resources/codex",
    "/Applications/Codex.app/Contents/Resources/codex",
    path.join(os.homedir(), "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex"),
    path.join(os.homedir(), "Applications", "ChatGPT.app", "Contents", "Resources", "codex"),
    path.join(os.homedir(), "Applications", "Codex.app", "Contents", "Resources", "codex"),
  ],
) {
  const requested = typeof configured === "string" && configured.trim() ? configured.trim() : null;
  if (requested && !path.isAbsolute(requested)) {
    throw new Error("CODEX_APP_BIN/--codex-app-bin must be an absolute path");
  }
  const choices = requested ? [requested] : candidates;
  for (const candidate of choices) {
    if (!path.isAbsolute(candidate) || !isCodexAppBundleExecutablePath(candidate)) continue;
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return path.resolve(candidate);
    } catch {}
  }
  if (requested && !isCodexAppBundleExecutablePath(requested)) {
    throw new Error("CODEX_APP_BIN/--codex-app-bin must point to <App>.app/Contents/Resources/codex or <App>.app/Contents/Resources/codex-cli/bin/codex");
  }
  throw new Error(
    "Codex app-bundled runtime not found; install the Codex/ChatGPT app or pass --codex-app-bin /absolute/<App>.app/Contents/Resources/codex",
  );
}

export function requireLoopbackUrl(value, label) {
  const url = new URL(value);
  const loopbackHosts = new Set(["127.0.0.1", "[::1]", "localhost"]);
  if (!loopbackHosts.has(url.hostname)) {
    throw new Error(`${label} must use a loopback host; received ${url.hostname}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${label} must use http or https`);
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error(`${label} must be an origin URL without credentials, path, query, or fragment`);
  }
  return url.origin;
}
