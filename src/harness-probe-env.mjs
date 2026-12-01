import fs from "node:fs";
import path from "node:path";
import { getSubstrateCaps } from "./harness-surface.mjs";

export const PROBE_ENV_SCHEMA = "harnessProbeEnv/v1";

const SAFE_PROBE_RUN_ID = /^[a-zA-Z0-9._-]{4,80}$/;
const SAFE_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export const SAFE_BASELINE_ENV_KEYS = Object.freeze([
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "SHELL",
  "USER",
  "LOGNAME",
  "NODE_ENV",
  "NO_COLOR",
]);

const SAFE_BASELINE_SET = new Set(SAFE_BASELINE_ENV_KEYS);

const EXPLICIT_SENSITIVE_KEYS = new Set([
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "XAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "DATABASE_URL",
]);

const SENSITIVE_KEY_PATTERNS = [
  /^STRIPE_/i,
  /^AWS_/i,
  /_SECRET/i,
  /_TOKEN/i,
  /_KEY/i,
  /_PASSWORD/i,
  /_COOKIE/i,
];

const ISOLATED_SUBDIRS = Object.freeze([
  ["home", "home"],
  ["xdgConfig", "xdg-config"],
  ["xdgCache", "xdg-cache"],
  ["codexHome", "codex-home"],
  ["claudeConfig", "claude-config"],
  ["opencodeConfig", "opencode-config"],
  ["tmp", "tmp"],
]);

/**
 * Returns true if an environment variable name matches known ambient credential
 * patterns that must never be forwarded implicitly into probe runs.
 */
export function isSensitiveEnvKey(key) {
  if (typeof key !== "string" || key.length === 0) return true;
  if (EXPLICIT_SENSITIVE_KEYS.has(key)) return true;
  return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

function isStrictlyInside(realRoot, candidatePath) {
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return candidatePath !== realRoot && candidatePath.startsWith(prefix);
}

/**
 * Constructs a sanitized environment object copying ONLY safe baseline keys
 * plus explicitly approved `allowedEnvKeys`. All ambient credentials and
 * unlisted variables are stripped.
 */
export function stripSensitiveEnv(baseEnv = process.env, { allowedEnvKeys = [] } = {}) {
  if (baseEnv === null || typeof baseEnv !== "object" || Array.isArray(baseEnv)) {
    throw new TypeError("baseEnv must be an object");
  }
  if (!Array.isArray(allowedEnvKeys)) {
    throw new TypeError("allowedEnvKeys must be an array");
  }

  const explicitAllow = new Set();
  for (const key of allowedEnvKeys) {
    if (typeof key !== "string" || !SAFE_ENV_KEY.test(key)) {
      throw new Error(`Invalid allowedEnvKeys entry: ${String(key)}`);
    }
    explicitAllow.add(key);
  }

  const sanitized = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== "string") continue;
    if (explicitAllow.has(key)) {
      sanitized[key] = value;
      continue;
    }
    if (SAFE_BASELINE_SET.has(key) && !isSensitiveEnvKey(key)) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

/**
 * Returns isolation CLI arguments for a given Tentacles driver during probe runs.
 *
 * - `claudeAgent`: ALWAYS passes `["--setting-sources=project,local"]`, explicitly
 *   excluding `user` so `~/.claude/settings.json` MCPs/hooks/rules cannot bleed
 *   into probe workspaces.
 * - `codex`: `[]` — isolated via ephemeral `CODEX_HOME`, `HOME`, and `XDG_CONFIG_HOME`.
 * - `opencode`: `[]` — isolated via ephemeral `OPENCODE_CONFIG_DIR`, `HOME`, and `XDG_CONFIG_HOME`.
 * - `antigravity` and ACP labs (`hermes`, `deepseek`, `grok`, `kimi`, `pi`, `cursor`):
 *   `[]` — isolated via ephemeral `HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, and `TMPDIR`.
 */
export function driverProbeArgs(driver) {
  const caps = getSubstrateCaps(driver);
  if (caps.driver === "claudeAgent") {
    return ["--setting-sources=project,local"];
  }
  return [];
}

function ensurePrivateDir(dirPath) {
  let stat = null;
  try {
    stat = fs.lstatSync(dirPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (stat === null) {
    fs.mkdirSync(dirPath, { mode: 0o700 });
    stat = fs.lstatSync(dirPath);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refused symlink or non-directory probe path: ${dirPath}`);
  }
  if (process.platform !== "win32") {
    fs.chmodSync(dirPath, 0o700);
  }
}

function resolveProbeRootDir(probeRootDir) {
  if (typeof probeRootDir !== "string" || probeRootDir.length === 0) {
    throw new Error("probeRootDir must be a non-empty string");
  }
  if (/[\u0000-\u001f\u007f]/.test(probeRootDir)) {
    throw new Error("probeRootDir contains forbidden control characters");
  }
  let stat = null;
  try {
    stat = fs.lstatSync(probeRootDir);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (stat === null) {
    fs.mkdirSync(probeRootDir, { recursive: true, mode: 0o700 });
    stat = fs.lstatSync(probeRootDir);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Refused symlinked or non-directory probeRootDir");
  }
  return fs.realpathSync(probeRootDir);
}

/**
 * Builds a fully isolated ephemeral probe environment directory (0o700),
 * sanitized child env map, driver-specific isolation args, and safe cleanup().
 */
export function buildProbeEnvironment({
  baseEnv = process.env,
  probeRootDir,
  probeRunId,
  driver,
  allowedEnvKeys = [],
} = {}) {
  if (typeof probeRunId !== "string" || !SAFE_PROBE_RUN_ID.test(probeRunId) || probeRunId.includes("..")) {
    throw new Error(`Invalid probeRunId: must match ${SAFE_PROBE_RUN_ID} with no traversal`);
  }
  if (path.basename(probeRunId) !== probeRunId) {
    throw new Error(`Refused path separator in probeRunId: ${probeRunId}`);
  }

  // Validate driver early (fail closed before creating directories on disk).
  const caps = getSubstrateCaps(driver);
  const driverArgs = driverProbeArgs(caps.driver);
  const sanitizedEnv = stripSensitiveEnv(baseEnv, { allowedEnvKeys });

  const realProbeRootDir = resolveProbeRootDir(probeRootDir);
  const probeDir = path.join(realProbeRootDir, probeRunId);
  if (!isStrictlyInside(realProbeRootDir, path.resolve(probeDir))) {
    throw new Error("Refused probeDir outside probeRootDir");
  }

  ensurePrivateDir(probeDir);
  const realProbeDir = fs.realpathSync(probeDir);
  if (!isStrictlyInside(realProbeRootDir, realProbeDir)) {
    throw new Error("Refused probeDir symlink escape outside probeRootDir");
  }

  const directories = {};
  for (const [key, folderName] of ISOLATED_SUBDIRS) {
    const subdir = path.join(realProbeDir, folderName);
    ensurePrivateDir(subdir);
    const realSubdir = fs.realpathSync(subdir);
    if (!isStrictlyInside(realProbeDir, realSubdir)) {
      throw new Error(`Refused probe subdirectory escape: ${folderName}`);
    }
    directories[key] = realSubdir;
  }

  const env = {
    ...sanitizedEnv,
    HOME: directories.home,
    XDG_CONFIG_HOME: directories.xdgConfig,
    XDG_CACHE_HOME: directories.xdgCache,
    CODEX_HOME: directories.codexHome,
    CLAUDE_CONFIG_DIR: directories.claudeConfig,
    OPENCODE_CONFIG_DIR: directories.opencodeConfig,
    TMPDIR: directories.tmp,
    JACK_PROBE_RUN_ID: probeRunId,
    JACK_PROBE_MODE: "1",
  };

  const cleanup = () => {
    if (!isStrictlyInside(realProbeRootDir, realProbeDir)) {
      throw new Error("Refused probe cleanup outside probeRootDir");
    }
    let stat;
    try {
      stat = fs.lstatSync(realProbeDir);
    } catch (error) {
      if (error.code === "ENOENT") return { removed: false, probeDir: realProbeDir };
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error("Refused probe cleanup on symlink or non-directory");
    }
    const resolved = fs.realpathSync(realProbeDir);
    if (!isStrictlyInside(realProbeRootDir, resolved)) {
      throw new Error("Refused probe cleanup escaping probeRootDir");
    }
    fs.rmSync(resolved, { recursive: true, force: true });
    return { removed: true, probeDir: resolved };
  };

  return {
    schema: PROBE_ENV_SCHEMA,
    probeRunId,
    driver: caps.driver,
    probeDir: realProbeDir,
    directories,
    env,
    driverArgs,
    cleanup,
  };
}
