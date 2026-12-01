import { baseLabId } from "./model-selection.mjs";

export const SUBSTRATE_CAPS_SCHEMA = "substrateCaps/v1";

const DEFAULT_ACP_CAP_BYTES = 8192;
const DEFAULT_TENTACLES_VERSION = "0.5.0-jack.20";

export const PROBE_CAPABLE_DRIVERS = Object.freeze([
  "codex",
  "claudeAgent",
  "opencode",
  "antigravity",
]);

const PROBE_CAPABLE_DRIVER_SET = new Set(PROBE_CAPABLE_DRIVERS);

const SURFACE_DEFINITIONS = Object.freeze({
  codex: Object.freeze({
    driver: "codex",
    promptFiles: Object.freeze([
      Object.freeze({ path: "AGENTS.md", capBytes: 8192 }),
    ]),
    combinedCapBytes: 8192,
    skillsDir: ".agents/skills",
    nativeIntents: Object.freeze(["before_tool", "after_tool"]),
    probeSupported: false,
    notes: "Single prompt surface (AGENTS.md, 8 KiB UTF-8 cap). Skills compile to .agents/skills/<slug>/SKILL.md outside prompt cap. Executable hooks disabled in Slice 1.",
  }),
  opencode: Object.freeze({
    driver: "opencode",
    promptFiles: Object.freeze([
      Object.freeze({
        path: "systemprompt.md",
        capBytes: 24576,
        sections: Object.freeze(["l0", "c1_system", "c6_triggers"]),
      }),
      Object.freeze({
        path: "guardrails.md",
        capBytes: 24576,
        sections: Object.freeze(["c2_guardrails"]),
      }),
      Object.freeze({
        path: "LongTermMEMORY.md",
        capBytes: 24576,
        sections: Object.freeze(["c3_memory_index"]),
      }),
      Object.freeze({
        path: "tool_descriptions/tool_guidance.md",
        capBytes: 24576,
        sections: Object.freeze(["c4_tool_guidance"]),
      }),
    ]),
    combinedCapBytes: 24576,
    skillsDir: "skills",
    nativeIntents: Object.freeze(["before_tool", "after_tool", "on_stop"]),
    probeSupported: false,
    notes: "Four prompt surfaces sharing a 24 KiB combined UTF-8 cap. Skills compile to skills/<slug>/SKILL.md outside prompt cap. TypeScript plugins disabled in Slice 1.",
  }),
  claudeAgent: Object.freeze({
    driver: "claudeAgent",
    promptFiles: Object.freeze([
      Object.freeze({ path: "CLAUDE.md", capBytes: 16384 }),
    ]),
    combinedCapBytes: 16384,
    skillsDir: ".claude/skills",
    nativeIntents: Object.freeze(["before_tool", "after_tool"]),
    probeSupported: false,
    guardFile: ".claude/settings.local.json",
    guardMergePrecedence: "guard_wins",
    notes: "Workspace CLAUDE.md (16 KiB UTF-8 cap; guard excludes only ancestor CLAUDE.md files). Native hooks must merge into .claude/settings.local.json where guard keys (claudeMdExcludes, autoMemoryEnabled) always win; compiler never writes the guard file directly.",
  }),
  antigravity: acpSurface("antigravity"),
  hermes: acpSurface("hermes"),
  deepseek: acpSurface("deepseek"),
  grok: acpSurface("grok"),
  kimi: acpSurface("kimi"),
  pi: acpSurface("pi"),
  cursor: acpSurface("cursor"),
});

function acpSurface(driver) {
  return Object.freeze({
    driver,
    promptFiles: Object.freeze([
      Object.freeze({ path: "AGENTS.md", capBytes: DEFAULT_ACP_CAP_BYTES }),
    ]),
    combinedCapBytes: DEFAULT_ACP_CAP_BYTES,
    skillsDir: ".agents/skills",
    nativeIntents: Object.freeze([]),
    probeSupported: false,
    notes: "Conservative 8 KiB UTF-8 prompt cap with no native middleware hook surface; all safety intents are marked enforcedByJack.",
  });
}

const DRIVER_ALIASES = Object.freeze({
  "codex-app": "codex",
  "claude": "claudeAgent",
});

function resolveDriverKey(rawDriver) {
  if (typeof rawDriver !== "string" || rawDriver.trim().length === 0) {
    throw new TypeError("driver must be a non-empty string");
  }
  const trimmed = rawDriver.trim();
  const base = baseLabId(trimmed);
  const resolved = Object.hasOwn(DRIVER_ALIASES, base) ? DRIVER_ALIASES[base] : base;
  if (!Object.hasOwn(SURFACE_DEFINITIONS, resolved)) {
    throw new Error(`Unsupported harness substrate driver: ${rawDriver}`);
  }
  return { instanceId: trimmed, definition: SURFACE_DEFINITIONS[resolved] };
}

function cloneCaps(instanceId, definition, tentaclesVersion, probeEnabled) {
  const result = {
    schema: SUBSTRATE_CAPS_SCHEMA,
    instanceId,
    driver: definition.driver,
    promptFiles: definition.promptFiles.map((file) => ({
      path: file.path,
      capBytes: file.capBytes,
      ...(file.sections ? { sections: [...file.sections] } : {}),
    })),
    combinedCapBytes: definition.combinedCapBytes,
    skillsDir: definition.skillsDir,
    nativeIntents: [...definition.nativeIntents],
    probeSupported: probeEnabled === true && PROBE_CAPABLE_DRIVER_SET.has(definition.driver),
    tentaclesVersion: tentaclesVersion ?? DEFAULT_TENTACLES_VERSION,
    ...(definition.guardFile ? { guardFile: definition.guardFile } : {}),
    ...(definition.guardMergePrecedence ? { guardMergePrecedence: definition.guardMergePrecedence } : {}),
    notes: definition.notes,
  };
  return result;
}

/**
 * Returns a fresh SubstrateCapsV1 object for a Tentacles lab driver.
 * Throws on unknown or empty drivers (fail closed).
 */
export function getSubstrateCaps(driver, { tentaclesVersion = null, probeEnabled = false } = {}) {
  if (tentaclesVersion !== null && typeof tentaclesVersion !== "string") {
    throw new TypeError("tentaclesVersion must be a string or null");
  }
  if (typeof probeEnabled !== "boolean") {
    throw new TypeError("probeEnabled must be a boolean");
  }
  const { instanceId, definition } = resolveDriverKey(driver);
  return cloneCaps(instanceId, definition, tentaclesVersion, probeEnabled);
}

/**
 * Returns SubstrateCapsV1 descriptors for all supported canonical drivers.
 */
export function listSubstrateCaps({ tentaclesVersion = null, probeEnabled = false } = {}) {
  if (tentaclesVersion !== null && typeof tentaclesVersion !== "string") {
    throw new TypeError("tentaclesVersion must be a string or null");
  }
  if (typeof probeEnabled !== "boolean") {
    throw new TypeError("probeEnabled must be a boolean");
  }
  return Object.keys(SURFACE_DEFINITIONS).map((driver) =>
    cloneCaps(driver, SURFACE_DEFINITIONS[driver], tentaclesVersion, probeEnabled),
  );
}
