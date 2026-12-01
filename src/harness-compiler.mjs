import { canonicalJsonString, canonicalSha256, sha256Utf8, utf8ByteLength } from "./harness-canonical.mjs";
import { getSubstrateCaps } from "./harness-surface.mjs";

export const COMPILE_RECEIPT_SCHEMA = "compileReceipt/v1";
export const HARNESS_TREE_SCHEMA = "harnessTree/v1";

const SHA256_HEX = /^[0-9a-f]{64}$/;
const SKILL_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const WINDOWS_DRIVE = /^[A-Za-z]:/;

const PROTECTED_EXACT_PATHS = new Set([
  ".claude/settings.local.json",
  ".claude/settings.json",
  ".codex/hooks.json",
  ".codex/config.toml",
]);

const PROTECTED_SEGMENTS = new Set([
  ".git",
  ".ssh",
  ".aws",
  ".gnupg",
]);

const PROTECTED_BASENAME_PATTERNS = [
  /^\.env(?:\..+)?$/i,
  /^settings\.local\.json$/i,
  /^hooks\.json$/i,
  /\.(?:pem|key|p12|pfx)$/i,
];

const EXECUTABLE_EXTENSIONS = /\.(?:ts|tsx|js|jsx|mjs|cjs|sh|bash|zsh|py|rb|pl|ps1|bat|cmd|exe|dll|so|dylib)$/i;

const ALLOWED_OVERLAY_COMPONENTS = new Set([
  "c1_system",
  "c4_tool_guidance",
  "c6_skills",
]);

const ALLOWED_C8_INTENTS = new Set([
  "before_tool",
  "after_tool",
  "on_stop",
  "on_start",
]);

const ALLOWED_C8_ACTIONS = new Set([
  "require_receipt",
  "redact_secrets",
  "deny_tool",
  "block_egress",
  "audit_log",
  "summarise_to_memory",
]);

const COMPONENT_KEY_ALIASES = Object.freeze({
  c1_system: "c1_system",
  c1System: "c1_system",
  c2_guardrails: "c2_guardrails",
  c2Guardrails: "c2_guardrails",
  c3_memory_index: "c3_memory_index",
  c3MemoryIndex: "c3_memory_index",
  c4_tool_guidance: "c4_tool_guidance",
  c4ToolGuidance: "c4_tool_guidance",
  c5_subagents: "c5_subagents",
  c5Subagents: "c5_subagents",
  c6_skills: "c6_skills",
  c6Skills: "c6_skills",
  c7_scripts: "c7_scripts",
  c7Scripts: "c7_scripts",
  c8_middleware: "c8_middleware",
  c8Middleware: "c8_middleware",
});

const FORBIDDEN_C8_KEYS = new Set([
  "code",
  "script",
  "source",
  "command",
  "exec",
  "eval",
  "handler",
  "plugin",
  "run",
  "shell",
  "body",
  "module",
  "file",
  "path",
  "targetPath",
  "symlink",
  "linkTarget",
]);

const FORBIDDEN_GUARD_TERMS = [
  "claudemdexcludes",
  "automemoryenabled",
  "managedpolicy",
  "disable_guard",
  "bypass_guard",
];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertNoSymlinkMarker(item, label) {
  if (!isPlainObject(item)) return;
  if (
    item.symlink === true
    || item.isSymlink === true
    || item.type === "symlink"
    || item.kind === "symlink"
    || item.linkTarget !== undefined
    || item.symlinkTarget !== undefined
  ) {
    throw new Error(`Refused symlink entry in ${label}`);
  }
}

/**
 * Validates that a relative output path is safe, non-escaping, non-protected,
 * and non-executable for Slice 1. Throws on any violation.
 */
export function assertSafeHarnessPath(relPath, label = "path") {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.length > 512) {
    throw new Error(`Invalid harness ${label}: must be a non-empty relative path`);
  }
  if (/[\u0000-\u001f\u007f]/.test(relPath)) {
    throw new Error(`Refused control character in harness ${label}`);
  }
  if (relPath.startsWith("/") || relPath.startsWith("\\") || WINDOWS_DRIVE.test(relPath)) {
    throw new Error(`Refused absolute path in harness ${label}: ${relPath}`);
  }
  if (relPath.includes("\\")) {
    throw new Error(`Refused backslash path in harness ${label}: ${relPath}`);
  }
  const segments = relPath.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(`Refused unsafe path traversal in harness ${label}: ${relPath}`);
    }
    if (PROTECTED_SEGMENTS.has(segment.toLowerCase())) {
      throw new Error(`Refused protected directory segment in harness ${label}: ${relPath}`);
    }
  }
  const normalized = segments.join("/");
  const lower = normalized.toLowerCase();
  if (PROTECTED_EXACT_PATHS.has(lower)) {
    throw new Error(`Refused protected path in harness ${label}: ${relPath}`);
  }
  if (lower.startsWith("plugin/") || lower.startsWith("plugins/")) {
    throw new Error(`Refused executable plugin path in Slice 1 (${label}): ${relPath}`);
  }
  const basename = segments[segments.length - 1];
  for (const pattern of PROTECTED_BASENAME_PATTERNS) {
    if (pattern.test(basename)) {
      throw new Error(`Refused protected file in harness ${label}: ${relPath}`);
    }
  }
  if (EXECUTABLE_EXTENSIONS.test(basename)) {
    throw new Error(`Refused executable file extension in Slice 1 (${label}): ${relPath}`);
  }
  return normalized;
}

function resolveCaps(driver, capsOverride) {
  const base = getSubstrateCaps(driver);
  if (capsOverride === null || capsOverride === undefined) {
    validateCaps(base);
    return base;
  }
  if (!isPlainObject(capsOverride)) {
    throw new TypeError("capsOverride must be an object or null");
  }
  const merged = {
    ...base,
    promptFiles: base.promptFiles.map((file) => ({
      ...file,
      ...(file.sections ? { sections: [...file.sections] } : {}),
    })),
    nativeIntents: [...base.nativeIntents],
  };
  if (capsOverride.promptFiles !== undefined) {
    if (!Array.isArray(capsOverride.promptFiles) || capsOverride.promptFiles.length === 0) {
      throw new Error("capsOverride.promptFiles must be a non-empty array");
    }
    merged.promptFiles = capsOverride.promptFiles.map((file, idx) => {
      if (!isPlainObject(file)) throw new Error(`Invalid capsOverride.promptFiles[${idx}]`);
      assertNoSymlinkMarker(file, `capsOverride.promptFiles[${idx}]`);
      const safePath = assertSafeHarnessPath(file.path, `capsOverride.promptFiles[${idx}].path`);
      if (!Number.isSafeInteger(file.capBytes) || file.capBytes < 1) {
        throw new Error(`Invalid capBytes for ${safePath}`);
      }
      return {
        path: safePath,
        capBytes: file.capBytes,
        ...(Array.isArray(file.sections) ? { sections: [...file.sections] } : {}),
      };
    });
  }
  if (capsOverride.capBytes !== undefined) {
    if (!Number.isSafeInteger(capsOverride.capBytes) || capsOverride.capBytes < 1) {
      throw new Error("capsOverride.capBytes must be a positive integer");
    }
    merged.combinedCapBytes = capsOverride.capBytes;
    merged.promptFiles = merged.promptFiles.map((file) => ({
      ...file,
      capBytes: Math.min(file.capBytes, capsOverride.capBytes),
    }));
  }
  if (capsOverride.combinedCapBytes !== undefined) {
    if (!Number.isSafeInteger(capsOverride.combinedCapBytes) || capsOverride.combinedCapBytes < 1) {
      throw new Error("capsOverride.combinedCapBytes must be a positive integer");
    }
    merged.combinedCapBytes = capsOverride.combinedCapBytes;
  }
  if (capsOverride.skillsDir !== undefined) {
    merged.skillsDir = assertSafeHarnessPath(capsOverride.skillsDir, "capsOverride.skillsDir");
  }
  if (capsOverride.nativeIntents !== undefined) {
    if (!Array.isArray(capsOverride.nativeIntents)) {
      throw new Error("capsOverride.nativeIntents must be an array");
    }
    merged.nativeIntents = capsOverride.nativeIntents.map((intent) => {
      if (typeof intent !== "string" || intent.trim().length === 0) {
        throw new Error("capsOverride.nativeIntents entries must be non-empty strings");
      }
      return intent.trim();
    });
  }
  validateCaps(merged);
  return merged;
}

function validateCaps(caps) {
  const seen = new Set();
  for (const file of caps.promptFiles) {
    const safePath = assertSafeHarnessPath(file.path, "promptFile");
    if (seen.has(safePath)) throw new Error(`Duplicate prompt file path: ${safePath}`);
    seen.add(safePath);
  }
  assertSafeHarnessPath(caps.skillsDir, "skillsDir");
}

function cloneComponents(rawComponents) {
  const components = isPlainObject(rawComponents) ? rawComponents : {};
  const listOf = (snakeKey, camelKey) => {
    const value = components[snakeKey] !== undefined ? components[snakeKey] : components[camelKey];
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new Error(`components.${snakeKey} must be an array`);
    return value.map((item) => (isPlainObject(item) ? { ...item } : item));
  };
  return {
    c1_system: listOf("c1_system", "c1System"),
    c2_guardrails: listOf("c2_guardrails", "c2Guardrails"),
    c3_memory_index: listOf("c3_memory_index", "c3MemoryIndex"),
    c4_tool_guidance: listOf("c4_tool_guidance", "c4ToolGuidance"),
    c5_subagents: listOf("c5_subagents", "c5Subagents"),
    c6_skills: listOf("c6_skills", "c6Skills"),
    c7_scripts: listOf("c7_scripts", "c7Scripts"),
    c8_middleware: listOf("c8_middleware", "c8Middleware"),
  };
}

function applyOverlaySet(components, overlay, label) {
  if (!overlay) return;
  let hunks;
  if (Array.isArray(overlay)) {
    hunks = overlay;
  } else if (isPlainObject(overlay)) {
    hunks = overlay.hunks ?? [];
  } else {
    throw new Error(`Invalid overlay ${label}`);
  }
  if (!Array.isArray(hunks)) throw new Error(`Overlay ${label}.hunks must be an array`);
  for (let index = 0; index < hunks.length; index += 1) {
    const hunk = hunks[index];
    if (!isPlainObject(hunk)) throw new Error(`Invalid overlay hunk ${label}[${index}]`);
    assertNoSymlinkMarker(hunk, `${label}[${index}]`);
    if (hunk.path !== undefined) assertSafeHarnessPath(hunk.path, `${label}[${index}].path`);
    if (hunk.targetPath !== undefined) assertSafeHarnessPath(hunk.targetPath, `${label}[${index}].targetPath`);
    const target = COMPONENT_KEY_ALIASES[hunk.component];
    if (!target || !ALLOWED_OVERLAY_COMPONENTS.has(target)) {
      throw new Error(`Overlay ${label}[${index}] cannot modify protected component: ${String(hunk.component)}`);
    }
    const op = hunk.op ?? "append";
    if (op === "append" || op === "prepend") {
      if (target === "c6_skills") {
        const entry = isPlainObject(hunk.skill) ? { ...hunk.skill } : { ...hunk };
        delete entry.component;
        delete entry.op;
        if (op === "prepend") components.c6_skills.unshift(entry);
        else components.c6_skills.push(entry);
      } else {
        const id = typeof hunk.id === "string" && hunk.id.trim()
          ? hunk.id.trim()
          : `${target}.overlay.${label}.${index}`;
        const text = typeof hunk.text === "string" ? hunk.text : "";
        if (!text.trim()) throw new Error(`Overlay hunk ${label}[${index}] requires non-empty text`);
        const item = {
          id,
          priority: Number.isFinite(hunk.priority) ? hunk.priority : 0,
          text,
          ...(typeof hunk.title === "string" ? { title: hunk.title } : {}),
          ...(typeof hunk.tool === "string" ? { tool: hunk.tool } : {}),
        };
        if (op === "prepend") components[target].unshift(item);
        else components[target].push(item);
      }
    } else if (op === "replace") {
      const targetId = typeof hunk.targetId === "string" && hunk.targetId.trim()
        ? hunk.targetId.trim()
        : (typeof hunk.id === "string" && hunk.id.trim() ? hunk.id.trim() : "");
      if (!targetId) {
        throw new Error(`Overlay replace hunk ${label}[${index}] requires targetId or id`);
      }
      const list = components[target];
      const matchIdx = list.findIndex((item) => isPlainObject(item) && item.id === targetId);
      if (matchIdx === -1) {
        throw new Error(`Overlay replace hunk ${label}[${index}] target id not found: ${targetId}`);
      }
      if (target === "c6_skills") {
        const replacement = isPlainObject(hunk.skill) ? { ...list[matchIdx], ...hunk.skill } : { ...list[matchIdx], ...hunk };
        delete replacement.component;
        delete replacement.op;
        list[matchIdx] = replacement;
      } else {
        if (typeof hunk.text !== "string" || !hunk.text.trim()) {
          throw new Error(`Overlay replace hunk ${label}[${index}] requires non-empty text`);
        }
        list[matchIdx] = {
          ...list[matchIdx],
          text: hunk.text,
          ...(Number.isFinite(hunk.priority) ? { priority: hunk.priority } : {}),
        };
      }
    } else {
      throw new Error(`Unsupported overlay hunk op in ${label}[${index}]: ${String(op)}`);
    }
  }
}

function resolveComponentsWithOverlays(tree, lineage, modelId) {
  const components = cloneComponents(tree.components);
  if (tree.overlays !== undefined && tree.overlays !== null) {
    if (!isPlainObject(tree.overlays)) throw new Error("tree.overlays must be an object");
    if (lineage) {
      const key = `lineage:${lineage}`;
      if (Object.hasOwn(tree.overlays, key)) {
        applyOverlaySet(components, tree.overlays[key], key);
      }
    }
    if (modelId) {
      const key = `model:${modelId}`;
      if (Object.hasOwn(tree.overlays, key)) {
        applyOverlaySet(components, tree.overlays[key], key);
      }
    }
  }
  return components;
}

function validateSlice1Restrictions(components, caps) {
  // Refuse executable c7 helper scripts in Slice 1.
  if (components.c7_scripts.length > 0) {
    throw new Error("Executable c7_scripts are forbidden in Slice 1");
  }

  // Validate declarative c8 middleware intents and compute enforcedByJack[].
  const nativeSet = new Set(caps.nativeIntents);
  const enforcedByJack = [];
  for (let index = 0; index < components.c8_middleware.length; index += 1) {
    const entry = components.c8_middleware[index];
    if (!isPlainObject(entry)) {
      throw new Error(`Invalid c8_middleware[${index}]: must be an object`);
    }
    assertNoSymlinkMarker(entry, `c8_middleware[${index}]`);
    for (const key of Object.keys(entry)) {
      if (FORBIDDEN_C8_KEYS.has(key)) {
        throw new Error(`Executable c8_middleware field "${key}" is forbidden in Slice 1`);
      }
    }
    const intent = entry.intent;
    const action = entry.action;
    if (typeof intent !== "string" || !ALLOWED_C8_INTENTS.has(intent)) {
      throw new Error(`Unsupported or unauthorized c8_middleware intent in Slice 1: ${String(intent)}`);
    }
    if (typeof action !== "string" || !ALLOWED_C8_ACTIONS.has(action)) {
      throw new Error(`Unsupported or unauthorized c8_middleware action in Slice 1: ${String(action)}`);
    }
    const serializedLower = canonicalJsonString(entry).toLowerCase();
    for (const term of FORBIDDEN_GUARD_TERMS) {
      if (serializedLower.includes(term)) {
        throw new Error(`Refused guard-tampering term "${term}" in c8_middleware[${index}]`);
      }
    }
    const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : `c8.${index}`;
    if (!nativeSet.has(intent)) {
      enforcedByJack.push(id);
    }
  }
  return enforcedByJack;
}

function validateSectionPathFields(items, sectionName) {
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    assertNoSymlinkMarker(item, `${sectionName}[${index}]`);
    if (isPlainObject(item)) {
      if (item.path !== undefined) assertSafeHarnessPath(item.path, `${sectionName}[${index}].path`);
      if (item.targetPath !== undefined) assertSafeHarnessPath(item.targetPath, `${sectionName}[${index}].targetPath`);
    }
  }
}

function sortByPriorityDesc(items, defaultPrefix) {
  return items
    .map((item, index) => {
      if (!isPlainObject(item)) {
        throw new Error(`Invalid ${defaultPrefix}[${index}]: expected object`);
      }
      const id = typeof item.id === "string" && item.id.trim()
        ? item.id.trim()
        : `${defaultPrefix}.${index}`;
      const priority = Number.isFinite(item.priority) ? item.priority : 0;
      return { item, id, priority, index };
    })
    .sort((a, b) => (b.priority - a.priority) || (a.index - b.index));
}

function formatGuardrailItem({ item, id }) {
  if (typeof item.text === "string" && item.text.trim().length > 0) {
    return `- [${id}] ${item.text.trim()}`;
  }
  if (typeof item.action === "string" && item.action.trim().length > 0) {
    const match = item.match !== undefined ? canonicalJsonString(item.match) : "{}";
    const reason = typeof item.reason === "string" && item.reason.trim()
      ? ` — ${item.reason.trim()}`
      : "";
    return `- [${id}] ${item.action.trim()} ${match}${reason}`;
  }
  if (isPlainObject(item.rule)) {
    const kind = typeof item.rule.kind === "string" ? item.rule.kind : "rule";
    const match = item.rule.match !== undefined ? canonicalJsonString(item.rule.match) : "{}";
    const note = typeof item.rule.description === "string" && item.rule.description.trim()
      ? ` — ${item.rule.description.trim()}`
      : "";
    return `- [${id}] ${kind} ${match}${note}`;
  }
  throw new Error(`Guardrail ${id} must provide non-empty text, action, or structured rule`);
}

function formatSystemItem({ item, id }) {
  if (typeof item.text !== "string" || item.text.trim().length === 0) {
    throw new Error(`System section ${id} must provide non-empty text`);
  }
  const heading = typeof item.title === "string" && item.title.trim()
    ? `### ${item.title.trim()}\n`
    : "";
  return `${heading}${item.text.trim()}`;
}

function formatToolGuidanceItem({ item, id }) {
  if (typeof item.text !== "string" || item.text.trim().length === 0) {
    throw new Error(`Tool guidance ${id} must provide non-empty text`);
  }
  const prefix = typeof item.tool === "string" && item.tool.trim()
    ? `- **${item.tool.trim()}**: `
    : "- ";
  return `${prefix}${item.text.trim()}`;
}

function formatMemoryIndexItem({ item, id }) {
  if (typeof item.cue === "string" && item.cue.trim().length > 0) {
    const ref = typeof item.lessonRef === "string" && item.lessonRef.trim()
      ? item.lessonRef.trim()
      : id;
    return `- [${ref}] ${item.cue.trim()}`;
  }
  if (typeof item.text === "string" && item.text.trim().length > 0) {
    return `- [${id}] ${item.text.trim()}`;
  }
  throw new Error(`Memory index entry ${id} must provide cue or text`);
}

function compileSkills(rawSkills, skillsDir) {
  const skillFiles = new Map();
  const triggers = [];
  const prepared = [];

  for (let index = 0; index < rawSkills.length; index += 1) {
    const skill = rawSkills[index];
    if (!isPlainObject(skill)) {
      throw new Error(`Invalid c6_skills[${index}]: expected object`);
    }
    assertNoSymlinkMarker(skill, `c6_skills[${index}]`);
    if (skill.path !== undefined) assertSafeHarnessPath(skill.path, `c6_skills[${index}].path`);
    if (skill.targetPath !== undefined) assertSafeHarnessPath(skill.targetPath, `c6_skills[${index}].targetPath`);
    let slug = skill.slug;
    if (slug === undefined) {
      const candidate = typeof skill.skillId === "string" && skill.skillId.trim()
        ? skill.skillId.trim()
        : (typeof skill.id === "string" && skill.id.trim() ? skill.id.trim().replace(/^c6\./, "") : "");
      slug = candidate.toLowerCase().replace(/_/g, "-");
    }
    if (typeof slug !== "string" || !SKILL_SLUG.test(slug)) {
      throw new Error(`Invalid or unsafe skill slug in c6_skills[${index}]: ${String(skill.slug ?? slug)}`);
    }
    const relPath = assertSafeHarnessPath(`${skillsDir}/${slug}/SKILL.md`, `c6_skills[${index}]`);
    if (skill.targetPath !== undefined && skill.targetPath !== relPath) {
      throw new Error(`Skill targetPath "${skill.targetPath}" must match driver native path "${relPath}"`);
    }
    if (skill.path !== undefined && skill.path !== relPath) {
      throw new Error(`Skill path "${skill.path}" must match driver native path "${relPath}"`);
    }
    const body = typeof skill.body === "string" ? skill.body
      : typeof skill.content === "string" ? skill.content
        : typeof skill.text === "string" ? skill.text : null;
    if (body === null || body.trim().length === 0) {
      throw new Error(`Skill ${slug} must provide non-empty body/content/text`);
    }
    const title = typeof skill.name === "string" && skill.name.trim() ? skill.name.trim() : slug;
    const description = typeof skill.description === "string" && skill.description.trim()
      ? skill.description.trim()
      : (typeof skill.trigger === "string" && skill.trigger.trim()
        ? skill.trigger.trim()
        : (typeof skill.cue === "string" && skill.cue.trim() ? skill.cue.trim() : title));
    const triggerText = typeof skill.trigger === "string" && skill.trigger.trim()
      ? skill.trigger.trim()
      : (typeof skill.cue === "string" && skill.cue.trim() ? skill.cue.trim() : description);
    const id = typeof skill.id === "string" && skill.id.trim() ? skill.id.trim() : `c6.trigger.${slug}`;
    const priority = Number.isFinite(skill.priority) ? skill.priority : 0;
    const renderedSkill = body.trimStart().startsWith("---")
      ? `${body.trimEnd()}\n`
      : `---\nname: ${slug}\ndescription: ${description.replace(/\r?\n/g, " ")}\n---\n\n# ${title}\n\n${body.trim()}\n`;
    prepared.push({ slug, relPath, renderedSkill, triggerText, id, priority, index });
  }

  // Deterministic skill file ordering by slug.
  prepared.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : a.index - b.index));
  for (const entry of prepared) {
    if (skillFiles.has(entry.relPath)) {
      throw new Error(`Duplicate skill slug: ${entry.slug}`);
    }
    skillFiles.set(entry.relPath, entry.renderedSkill);
    triggers.push({
      id: entry.id,
      priority: entry.priority,
      index: entry.index,
      line: `- \`${entry.slug}\`: ${entry.triggerText} (see \`${entry.relPath}\`)`,
    });
  }
  triggers.sort((a, b) => (b.priority - a.priority) || (a.index - b.index));
  return { skillFiles, triggers };
}

function targetPromptFileFor(caps, sectionKey) {
  for (const file of caps.promptFiles) {
    if (Array.isArray(file.sections) && file.sections.includes(sectionKey)) {
      return file;
    }
  }
  return caps.promptFiles[0];
}

function computeRootSha(tree) {
  if (typeof tree.rootSha === "string" && SHA256_HEX.test(tree.rootSha)) {
    return tree.rootSha;
  }
  const copy = { ...tree };
  delete copy.rootSha;
  return canonicalSha256(copy);
}

/**
 * Pure deterministic per-lab compiler (no fs writes, no network).
 *
 * Packing priority: L0 (mandatory, immutable) -> c2 additive guardrails ->
 * c1 system -> c4 tool guidance -> c3 memory index -> c6 skill triggers.
 * Full c6 skill bodies compile into driver-native skill files outside the prompt cap.
 */
export function compileHarness({
  l0Text,
  l0Sha,
  tree,
  driver,
  lineage = null,
  modelId = null,
  capsOverride = null,
} = {}) {
  if (typeof l0Text !== "string" || l0Text.length === 0) {
    throw new Error("l0Text must be a non-empty string");
  }
  if (typeof l0Sha !== "string" || !SHA256_HEX.test(l0Sha)) {
    throw new Error("l0Sha must be a 64-character lowercase hex SHA-256 digest");
  }
  const actualL0Sha = sha256Utf8(l0Text);
  if (actualL0Sha !== l0Sha) {
    throw new Error(`L0 SHA-256 mismatch: expected ${l0Sha}, got ${actualL0Sha}`);
  }
  if (!isPlainObject(tree)) {
    throw new Error("tree must be an object");
  }
  if (tree.schema !== undefined && tree.schema !== HARNESS_TREE_SCHEMA) {
    throw new Error(`Unsupported harness tree schema: ${String(tree.schema)}`);
  }
  if (tree.l0Sha !== undefined && tree.l0Sha !== l0Sha) {
    throw new Error(`tree.l0Sha (${String(tree.l0Sha)}) does not match l0Sha (${l0Sha})`);
  }

  const caps = resolveCaps(driver, capsOverride);
  const components = resolveComponentsWithOverlays(tree, lineage, modelId);

  validateSectionPathFields(components.c1_system, "c1_system");
  validateSectionPathFields(components.c2_guardrails, "c2_guardrails");
  validateSectionPathFields(components.c3_memory_index, "c3_memory_index");
  validateSectionPathFields(components.c4_tool_guidance, "c4_tool_guidance");
  validateSectionPathFields(components.c5_subagents, "c5_subagents");

  const enforcedByJack = validateSlice1Restrictions(components, caps);
  const { skillFiles, triggers } = compileSkills(components.c6_skills, caps.skillsDir);

  // Per-prompt-file packing state.
  const promptBuffers = new Map();
  for (const file of caps.promptFiles) {
    promptBuffers.set(file.path, {
      path: file.path,
      capBytes: file.capBytes,
      content: "",
      bytes: 0,
      startedSections: new Set(),
    });
  }

  let totalPromptBytes = 0;
  const dropped = [];

  // 1. Pack L0 FIRST — mandatory and immutable. Fail closed if it exceeds cap.
  const primaryFile = targetPromptFileFor(caps, "l0");
  const primaryBuffer = promptBuffers.get(primaryFile.path);
  const l0Bytes = utf8ByteLength(l0Text);
  if (l0Bytes > primaryBuffer.capBytes || l0Bytes > caps.combinedCapBytes) {
    throw new Error(
      `L0 immutable core (${l0Bytes} bytes) exceeds prompt byte cap (file: ${primaryBuffer.capBytes}, combined: ${caps.combinedCapBytes})`,
    );
  }
  primaryBuffer.content = l0Text;
  primaryBuffer.bytes = l0Bytes;
  totalPromptBytes = l0Bytes;

  function tryAppendToPrompt(sectionKey, heading, itemId, bodyText, itemSeparator) {
    const targetFile = targetPromptFileFor(caps, sectionKey);
    const buffer = promptBuffers.get(targetFile.path);
    const hasSection = buffer.startedSections.has(sectionKey);
    let addition;
    if (!hasSection) {
      const leading = buffer.content.length === 0
        ? ""
        : buffer.content.endsWith("\n\n")
          ? ""
          : buffer.content.endsWith("\n")
            ? "\n"
            : "\n\n";
      addition = `${leading}${heading}\n\n${bodyText}`;
    } else {
      addition = `${itemSeparator}${bodyText}`;
    }
    const deltaBytes = utf8ByteLength(addition);
    if (
      buffer.bytes + deltaBytes > buffer.capBytes
      || totalPromptBytes + deltaBytes > caps.combinedCapBytes
    ) {
      dropped.push(itemId);
      return false;
    }
    buffer.content += addition;
    buffer.bytes += deltaBytes;
    totalPromptBytes += deltaBytes;
    buffer.startedSections.add(sectionKey);
    return true;
  }

  // 2. c2 additive guardrails
  for (const entry of sortByPriorityDesc(components.c2_guardrails, "c2")) {
    tryAppendToPrompt("c2_guardrails", "## Guardrails", entry.id, formatGuardrailItem(entry), "\n");
  }

  // 3. c1 system instructions
  for (const entry of sortByPriorityDesc(components.c1_system, "c1")) {
    tryAppendToPrompt("c1_system", "## System Instructions", entry.id, formatSystemItem(entry), "\n\n");
  }

  // 4. c4 tool guidance
  for (const entry of sortByPriorityDesc(components.c4_tool_guidance, "c4")) {
    tryAppendToPrompt("c4_tool_guidance", "## Tool Guidance", entry.id, formatToolGuidanceItem(entry), "\n");
  }

  // 5. c3 memory index
  for (const entry of sortByPriorityDesc(components.c3_memory_index, "c3")) {
    tryAppendToPrompt("c3_memory_index", "## Memory Index", entry.id, formatMemoryIndexItem(entry), "\n");
  }

  // 6. c6 short skill triggers (full skill bodies live outside prompt cap)
  for (const trigger of triggers) {
    tryAppendToPrompt("c6_triggers", "## Skills", trigger.id, trigger.line, "\n");
  }

  // Assemble final files map in deterministic sorted path order.
  const allEntries = [];
  for (const buffer of promptBuffers.values()) {
    if (buffer.content.length > 0) {
      assertSafeHarnessPath(buffer.path, "output prompt file");
      allEntries.push([buffer.path, buffer.content]);
    }
  }
  for (const [relPath, content] of skillFiles.entries()) {
    assertSafeHarnessPath(relPath, "output skill file");
    allEntries.push([relPath, content]);
  }
  allEntries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const files = {};
  const bytes = {};
  for (const [relPath, content] of allEntries) {
    if (Object.hasOwn(files, relPath)) {
      throw new Error(`Compiled output path collision: ${relPath}`);
    }
    files[relPath] = content;
    bytes[relPath] = utf8ByteLength(content);
  }

  // Final fail-closed invariants.
  if (!files[primaryFile.path] || !files[primaryFile.path].startsWith(l0Text)) {
    throw new Error("Compiler invariant violated: L0 immutable prefix missing");
  }
  let verifiedPromptBytes = 0;
  for (const file of caps.promptFiles) {
    if (Object.hasOwn(files, file.path)) {
      const fileBytes = bytes[file.path];
      if (fileBytes > file.capBytes) {
        throw new Error(`Compiler invariant violated: ${file.path} (${fileBytes} B) exceeds ${file.capBytes} B`);
      }
      verifiedPromptBytes += fileBytes;
    }
  }
  if (verifiedPromptBytes > caps.combinedCapBytes) {
    throw new Error(`Compiler invariant violated: combined prompt bytes (${verifiedPromptBytes}) exceeds ${caps.combinedCapBytes}`);
  }

  const rootSha = computeRootSha(tree);
  const compiledSha = canonicalSha256(files);

  const receipt = {
    schema: COMPILE_RECEIPT_SCHEMA,
    rootSha,
    l0Sha,
    compiledSha,
    driver: caps.driver,
    lineage: lineage ?? null,
    modelId: modelId ?? null,
    bytes,
    promptBytesTotal: verifiedPromptBytes,
    promptCapBytes: caps.combinedCapBytes,
    dropped,
    enforcedByJack,
    guardRewritten: false,
  };

  return { files, receipt };
}
