import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  PROBE_ENV_SCHEMA,
  buildProbeEnvironment,
  driverProbeArgs,
  stripSensitiveEnv,
} from "../src/harness-probe-env.mjs";

function makeTempDir(t, prefix = "harness-probe-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("buildProbeEnvironment creates 0o700 isolated dirs and sets all isolation env vars", (t) => {
  const probeRoot = makeTempDir(t);
  const res = buildProbeEnvironment({
    baseEnv: {
      PATH: "/usr/bin:/bin",
      LANG: "en_US.UTF-8",
      TERM: "xterm-256color",
      HOME: "/Users/victim",
      CODEX_HOME: "/Users/victim/.codex",
      CLAUDE_CONFIG_DIR: "/Users/victim/.claude",
      OPENCODE_CONFIG_DIR: "/Users/victim/.config/opencode",
    },
    probeRootDir: probeRoot,
    probeRunId: "probe_run-2026.12.01",
    driver: "claudeAgent",
  });
  t.after(() => res.cleanup());

  assert.equal(res.schema, PROBE_ENV_SCHEMA);
  assert.equal(res.probeRunId, "probe_run-2026.12.01");
  assert.equal(res.driver, "claudeAgent");

  const realRoot = fs.realpathSync(probeRoot);
  assert.equal(res.probeDir, path.join(realRoot, "probe_run-2026.12.01"));

  const expectedSubdirs = {
    HOME: "home",
    XDG_CONFIG_HOME: "xdg-config",
    XDG_CACHE_HOME: "xdg-cache",
    CODEX_HOME: "codex-home",
    CLAUDE_CONFIG_DIR: "claude-config",
    OPENCODE_CONFIG_DIR: "opencode-config",
    TMPDIR: "tmp",
  };

  if (process.platform !== "win32") {
    assert.equal(fs.lstatSync(res.probeDir).mode & 0o777, 0o700);
  }

  for (const [envKey, folder] of Object.entries(expectedSubdirs)) {
    const expectedPath = path.join(res.probeDir, folder);
    assert.equal(res.env[envKey], expectedPath);
    const stat = fs.lstatSync(expectedPath);
    assert.equal(stat.isDirectory(), true);
    assert.equal(stat.isSymbolicLink(), false);
    if (process.platform !== "win32") {
      assert.equal(stat.mode & 0o777, 0o700);
    }
  }

  assert.equal(res.env.JACK_PROBE_RUN_ID, "probe_run-2026.12.01");
  assert.equal(res.env.JACK_PROBE_MODE, "1");
  assert.equal(res.env.PATH, "/usr/bin:/bin");
  assert.equal(res.env.LANG, "en_US.UTF-8");
  assert.equal(res.env.TERM, "xterm-256color");
});

test("stripSensitiveEnv and buildProbeEnvironment strip all ambient credentials unless in allowedEnvKeys", (t) => {
  const probeRoot = makeTempDir(t);
  const ambient = {
    PATH: "/usr/local/bin:/usr/bin",
    LANG: "C.UTF-8",
    TZ: "UTC",
    NO_COLOR: "1",
    OPENAI_API_KEY: "sk-proj-canary-openai",
    ANTHROPIC_API_KEY: "sk-ant-canary-anthropic",
    XAI_API_KEY: "xai-canary",
    GEMINI_API_KEY: "AIzaCanaryKey12345678901234567890",
    GOOGLE_API_KEY: "AIzaCanaryGoogleKey12345678901234",
    GOOGLE_APPLICATION_CREDENTIALS: "/Users/victim/gcp-sa.json",
    GITHUB_TOKEN: "ghp_canarygithubtoken12345",
    GH_TOKEN: "gho_canaryghtoken12345",
    STRIPE_SECRET_KEY: ["sk", "live", "canarystripe12345"].join("_"),
    STRIPE_WEBHOOK_SIGNING: "whsec_canary",
    AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
    AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    DATABASE_URL: "postgres://admin:supersecret@db.internal/prod",
    CUSTOM_MY_SECRET_THING: "secret-val",
    SERVICE_TOKEN_VALUE: "token-val",
    SIGNING_KEY_HEX: "key-val",
    ADMIN_PASSWORD_HASH: "pass-val",
    SESSION_COOKIE_JAR: "cookie-val",
    UNLISTED_AMBIENT_VAR: "should-not-forward",
  };

  // Default: zero secrets forwarded.
  const stripped = stripSensitiveEnv(ambient);
  assert.deepEqual(Object.keys(stripped).sort(), ["LANG", "NO_COLOR", "PATH", "TZ"]);

  // Explicit allowlist forwards ONLY the named key(s).
  const withAllow = buildProbeEnvironment({
    baseEnv: ambient,
    probeRootDir: probeRoot,
    probeRunId: "probe-allow-01",
    driver: "codex",
    allowedEnvKeys: ["OPENAI_API_KEY", "HOME"],
  });
  t.after(() => withAllow.cleanup());

  assert.equal(withAllow.env.OPENAI_API_KEY, "sk-proj-canary-openai");
  // Even if HOME was listed in allowedEnvKeys, isolation HOME always wins.
  assert.equal(withAllow.env.HOME, path.join(withAllow.probeDir, "home"));
  // Every other credential remains stripped.
  for (const forbidden of [
    "ANTHROPIC_API_KEY",
    "XAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "STRIPE_SECRET_KEY",
    "STRIPE_WEBHOOK_SIGNING",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "DATABASE_URL",
    "CUSTOM_MY_SECRET_THING",
    "SERVICE_TOKEN_VALUE",
    "SIGNING_KEY_HEX",
    "ADMIN_PASSWORD_HASH",
    "SESSION_COOKIE_JAR",
    "UNLISTED_AMBIENT_VAR",
  ]) {
    assert.equal(Object.hasOwn(withAllow.env, forbidden), false, `Expected ${forbidden} to be stripped`);
  }
});

test("driverProbeArgs enforces --setting-sources=project,local (excluding user) for claudeAgent", () => {
  for (const alias of ["claudeAgent", "claude"]) {
    const args = driverProbeArgs(alias);
    assert.deepEqual(args, ["--setting-sources=project,local"]);
    assert.equal(args.some((arg) => arg.includes("user")), false);
  }

  for (const other of [
    "codex",
    "codex-app",
    "codex-noweb",
    "opencode",
    "opencode-noweb",
    "antigravity",
    "hermes",
    "deepseek",
    "deepseek-noweb",
    "grok",
    "grok-noweb",
    "kimi",
    "pi",
    "cursor",
    "cursor-noweb",
  ]) {
    assert.deepEqual(driverProbeArgs(other), []);
  }

  assert.throws(() => driverProbeArgs("unknown-lab"), /Unsupported harness substrate driver/i);
});

test("buildProbeEnvironment rejects unsafe probeRunId and symlinked probeRootDir", (t) => {
  const probeRoot = makeTempDir(t);
  const badIds = ["", "abc", "../escape", "a/b/c", "run..escape", "has space", "a".repeat(81)];
  for (const probeRunId of badIds) {
    assert.throws(
      () => buildProbeEnvironment({ probeRootDir: probeRoot, probeRunId, driver: "codex" }),
      /Invalid probeRunId|path separator/i,
      `Expected refusal for probeRunId=${JSON.stringify(probeRunId)}`,
    );
  }
  assert.deepEqual(fs.readdirSync(probeRoot), []);

  // Symlinked probeRootDir refused.
  const outer = makeTempDir(t);
  const linkRoot = path.join(outer, "link-root");
  fs.symlinkSync(probeRoot, linkRoot);
  assert.throws(
    () => buildProbeEnvironment({ probeRootDir: linkRoot, probeRunId: "valid-run-1", driver: "codex" }),
    /symlink/i,
  );
});

test("cleanup removes probeDir safely, preserves sibling runs, and is idempotent", (t) => {
  const probeRoot = makeTempDir(t);
  const runA = buildProbeEnvironment({ probeRootDir: probeRoot, probeRunId: "probe-run-aaa1", driver: "claudeAgent" });
  const runB = buildProbeEnvironment({ probeRootDir: probeRoot, probeRunId: "probe-run-bbb2", driver: "codex" });
  t.after(() => runB.cleanup());

  fs.writeFileSync(path.join(runA.directories.tmp, "scratch.txt"), "temp", "utf8");
  assert.equal(fs.existsSync(runA.probeDir), true);

  const first = runA.cleanup();
  assert.equal(first.removed, true);
  assert.equal(fs.existsSync(runA.probeDir), false);
  assert.equal(fs.existsSync(runB.probeDir), true);
  assert.equal(fs.existsSync(probeRoot), true);

  // Second cleanup is a safe no-op.
  const second = runA.cleanup();
  assert.equal(second.removed, false);
});
