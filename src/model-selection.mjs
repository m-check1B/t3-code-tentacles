import { antigravityModelAlias } from "./antigravity.mjs";
import { BUILT_IN_KIMI_MODEL, BUILT_IN_PI_MODEL, DEFAULT_DEEPSEEK_MODEL } from "./config.mjs";

export const NOWEB_LAB_DRIVERS = Object.freeze({
  "codex-noweb": "codex",
  "opencode-noweb": "opencode",
  "grok-noweb": "grok",
  "cursor-noweb": "cursor",
  "deepseek-noweb": "grok",
});
export const NOWEB_LABS = Object.freeze(Object.keys(NOWEB_LAB_DRIVERS));
const NOWEB_BASES = Object.freeze(Object.fromEntries(NOWEB_LABS.map(id => [id, id.slice(0, -6)])));
export const baseLabId = (instanceId) => Object.hasOwn(NOWEB_BASES, instanceId) ? NOWEB_BASES[instanceId] : instanceId;

export const ORIGINATE_LABS = Object.freeze([
  "hermes",
  "codex",
  "codex-app",
  "claudeAgent",
  "grok",
  "cursor",
  "deepseek",
  "kimi",
  "pi",
  "opencode",
  ...NOWEB_LABS,
  "antigravity",
]);

export const ADAPTER_LABS = Object.freeze(["hermes", "pi", "deepseek", "kimi"]);
export const EXPLICIT_LABS = Object.freeze(["cursor"]);

export const LAB_DEFAULT_MODELS = Object.freeze({
  hermes: process.env.T3_HERMES_MODEL || "deepseek:deepseek-v4-flash",
  pi: process.env.T3_PI_MODEL || BUILT_IN_PI_MODEL,
  deepseek: DEFAULT_DEEPSEEK_MODEL,
  kimi: process.env.T3_KIMI_MODEL || BUILT_IN_KIMI_MODEL,
  grok: process.env.T3_GROK_MODEL || "grok-4.6",
  codex: process.env.T3_CODEX_MODEL || "gpt-5.6-luna",
  "codex-app": process.env.T3_CODEX_APP_MODEL || process.env.T3_CODEX_MODEL || "gpt-5.6-luna",
  claudeAgent: process.env.T3_CLAUDE_MODEL || "claude-opus-5-6",
  opencode: process.env.T3_OPENCODE_MODEL || "opencode/big-pickle",
  antigravity: process.env.T3_ANTIGRAVITY_MODEL || "gemini-4-neon",
});

// The environment variable that overrides each lab's default model above.
export const LAB_DEFAULT_MODEL_ENV = Object.freeze({
  hermes: "T3_HERMES_MODEL",
  pi: "T3_PI_MODEL",
  deepseek: "T3_DEEPSEEK_MODEL",
  kimi: "T3_KIMI_MODEL",
  grok: "T3_GROK_MODEL",
  codex: "T3_CODEX_MODEL",
  "codex-app": "T3_CODEX_APP_MODEL",
  claudeAgent: "T3_CLAUDE_MODEL",
  opencode: "T3_OPENCODE_MODEL",
  antigravity: "T3_ANTIGRAVITY_MODEL",
});

// codex-app falls back to the codex override when its own is unset.
export const LAB_DEFAULT_MODEL_ENV_FALLBACK = Object.freeze({
  "codex-app": "T3_CODEX_MODEL",
});

// KRA-9785: the labs whose LAB_DEFAULT_MODELS entry came from the environment at load.
export const LAB_DEFAULT_MODELS_FROM_ENV = Object.freeze(Object.keys(LAB_DEFAULT_MODEL_ENV)
  .filter((id) => process.env[LAB_DEFAULT_MODEL_ENV[id]] || (LAB_DEFAULT_MODEL_ENV_FALLBACK[id] && process.env[LAB_DEFAULT_MODEL_ENV_FALLBACK[id]])));

export function labKind(instanceId) {
  if (!ORIGINATE_LABS.includes(instanceId)) return "external";
  instanceId = baseLabId(instanceId);
  if (ADAPTER_LABS.includes(instanceId)) return "adapter";
  if (EXPLICIT_LABS.includes(instanceId)) return "explicit";
  return "native";
}

export function defaultModelForLab(instanceId) {
  const id = baseLabId(requireNonEmptyString(instanceId, "instanceId"));
  if (Object.hasOwn(LAB_DEFAULT_MODELS, id)) return LAB_DEFAULT_MODELS[id];
  return null;
}

export function labInstallHint(instanceId) {
  switch (instanceId) {
    case "hermes":
      return "tentacles install-provider --instance hermes";
    case "pi":
      return "tentacles install-pi-provider --instance pi";
    case "deepseek":
      return "tentacles install-deepseek-provider --instance deepseek";
    // Explicit, not via baseLabId: other noweb ids (cursor-noweb, codex-noweb) have no installer of their own.
    case "deepseek-noweb":
      return "tentacles install-deepseek-provider --instance deepseek-noweb";
    case "kimi":
      return "tentacles install-kimi-provider --instance kimi";
    case "cursor":
      return "Enable the T3 Cursor instance, then originate with --instance cursor --model <advertised>";
    case "codex-app":
      return "tentacles install-codex-app-provider --instance codex-app";
    default:
      return null;
  }
}

export const RUNTIME_MODES = Object.freeze([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);

export const BUDGETS = Object.freeze(["low", "medium", "high"]);

const RUNTIME_MODE_SET = new Set(RUNTIME_MODES);
const BUDGET_SET = new Set(BUDGETS);

const CURSOR_PARAMETERIZED_MODEL_ALIASES = Object.freeze({
  "composer-2.5-fast": {
    model: "composer-2.5",
    options: [{ id: "fastMode", value: true }],
  },
});

function requireNonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

export function requireAdvertisedLab(instanceId, label = "instance") {
  const id = requireNonEmptyString(instanceId, label);
  if (!ORIGINATE_LABS.includes(id)) {
    throw new Error(`${label} must be an advertised Tentacles lab: ${ORIGINATE_LABS.join(", ")}`);
  }
  return id;
}

function normalizeOptionValue(value, label) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) throw new Error(`${label} must be a non-empty string or boolean`);
    return trimmed;
  }
  throw new Error(`${label} must be a non-empty string or boolean`);
}

export function requireRuntimeMode(runtimeMode, label = "runtimeMode") {
  const value = requireNonEmptyString(runtimeMode, label);
  if (!RUNTIME_MODE_SET.has(value)) {
    throw new Error(`${label} must be one of ${RUNTIME_MODES.join(", ")}`);
  }
  return value;
}

export const RUNTIME_MODE_INVARIANT =
  'runtime mode "full-access" is mandatory on every originate and every non-empty continue for every lab and effort; omitting it fails closed';

export function requireExplicitRuntimeMode(runtimeMode, label = "runtimeMode") {
  if (runtimeMode === undefined || runtimeMode === null || (typeof runtimeMode === "string" && runtimeMode.trim().length === 0)) {
    throw new Error(`${label} is required — ${RUNTIME_MODE_INVARIANT}`);
  }
  return requireRuntimeMode(runtimeMode, label);
}

export function parseModelOptionFlag(raw) {
  if (typeof raw !== "string") throw new Error("--option must be id=value");
  const separator = raw.indexOf("=");
  if (separator <= 0 || separator === raw.length - 1) throw new Error("--option must be id=value");
  const id = raw.slice(0, separator).trim();
  const value = raw.slice(separator + 1).trim();
  if (!id || !value) throw new Error("--option must be id=value");
  return { id, value };
}

export function parseModelOptionFlags(raw) {
  if (raw === undefined) return undefined;
  const items = Array.isArray(raw) ? raw : [raw];
  return items.map(parseModelOptionFlag);
}

export function normalizeModelOptions(options, label = "modelSelection.options") {
  if (options === undefined || options === null) return undefined;
  if (!Array.isArray(options)) throw new Error(`${label} must be an array of {id, value}`);
  const normalized = [];
  for (const entry of options) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`${label} entries must be objects with id and value`);
    }
    const id = requireNonEmptyString(entry.id, `${label} id`);
    // Ambiguous duplicates would let a later entry bypass first-match
    // validation (e.g. high then xhigh), and provider precedence is unproven.
    if (normalized.some((existing) => existing.id === id)) {
      throw new Error(`${label} must not repeat option id ${id}`);
    }
    normalized.push({ id, value: normalizeOptionValue(entry.value, `${label} value`) });
  }
  return normalized.length > 0 ? normalized : undefined;
}

// Lab effort knobs seen on live T3 threads. Other labs stay instance+model
// only — do not invent option ids T3 has not advertised for that lab.
export function budgetOptionId(instanceId, model) {
  instanceId = baseLabId(instanceId);
  if (instanceId === "claudeAgent") return "effort";
  if (instanceId === "codex" || instanceId === "codex-app" || instanceId === "grok") return "reasoningEffort";
  if (instanceId === "hermes" && typeof model === "string" && model.startsWith("openai-codex:")) {
    return "reasoningEffort";
  }
  if (instanceId === "antigravity" && !antigravityModelAlias(model)) return "thought_level";
  return null;
}

export function defaultBudget(model) {
  return typeof model === "string" && /(^|[-:/])(claude-opus|gpt-[\d.]+-astra)/.test(model) ? "medium" : "high";
}

export function resolveModelSelection({ instanceId, model, options, budget } = {}) {
  const resolvedInstanceId = requireNonEmptyString(instanceId, "modelSelection.instanceId");
  let resolvedModel = requireNonEmptyString(model, "modelSelection.model");
  const explicit = normalizeModelOptions(options) ?? [];
  const cursorAlias = baseLabId(resolvedInstanceId) === "cursor"
    ? CURSOR_PARAMETERIZED_MODEL_ALIASES[resolvedModel]
    : undefined;
  if (cursorAlias) {
    resolvedModel = cursorAlias.model;
    for (const requiredOption of cursorAlias.options) {
      const configured = explicit.find((entry) => entry.id === requiredOption.id);
      if (configured && configured.value !== requiredOption.value) {
        throw new Error(`Cursor model alias ${model} conflicts with option ${requiredOption.id}`);
      }
      if (!configured) explicit.push({ ...requiredOption });
    }
  }
  return pinSelection(resolvedInstanceId, resolvedModel, explicit, budget);
}

/**
 * KRA-12101: options and budget for a synthetic Antigravity warm-up turn. The turn only
 * answers READY, so it runs at low thought_level whatever the caller asked for; T3 applies
 * the real turn's thought_level in place on the same live session.
 * Returns null when no override is safe: an omitted model (T3 would retain "low" on the
 * thread) or a lab/model without the knob, such as a legacy effort-suffixed alias whose
 * level is part of its id (the pairer first maps an alias T3 no longer lists). The caller's own selection is validated first, so an effort the
 * policy refuses is still refused before the warm-up reaches T3.
 */
export function antigravityWarmupSelection({ instanceId, model, options, budget } = {}) {
  if (typeof model !== "string" || model.trim().length === 0) return null;
  if (budgetOptionId(instanceId, model.trim()) !== "thought_level") return null;
  const kept = resolveModelSelection({ instanceId, model, options, budget }).options
    .filter((entry) => entry.id !== "thought_level");
  return { ...(kept.length > 0 ? { options: kept } : {}), budget: "low" };
}

function pinSelection(resolvedInstanceId, resolvedModel, explicit, budget) {
  if (budget !== undefined && budget !== null && budget !== "") {
    const resolvedBudget = requireNonEmptyString(budget, "budget");
    if (!BUDGET_SET.has(resolvedBudget)) {
      throw new Error(`budget must be one of ${BUDGETS.join(", ")}`);
    }
    const optionId = budgetOptionId(resolvedInstanceId, resolvedModel);
    if (optionId && !explicit.some((entry) => entry.id === optionId)) {
      explicit.push({ id: optionId, value: resolvedBudget });
    }
  }
  // Founder effort policy: every seat with an effort knob pins one, so no lab
  // inherits a local default (e.g. ~/.grok/config.toml xhigh). Default high;
  // Opus and Astra start at medium. Above high is Founder-manual only.
  const effortId = budgetOptionId(resolvedInstanceId, resolvedModel);
  if (effortId) {
    const effort = explicit.find((entry) => entry.id === effortId);
    if (!effort) {
      explicit.push({ id: effortId, value: defaultBudget(resolvedModel) });
    } else if (!BUDGET_SET.has(effort.value)) {
      throw new Error(`${effortId} must be one of ${BUDGETS.join(", ")}; above high is Founder-manual only`);
    }
  }
  const selection = { instanceId: resolvedInstanceId, model: resolvedModel };
  if (explicit.length > 0) selection.options = explicit;
  return selection;
}

// A continue or restart either keeps the retained selection (every selection
// field omitted) or names a complete new one. Partial input (budget or options
// alone, or only one of instanceId/model, including null/empty values) fails
// closed instead of falling back to Hermes defaults or being silently dropped.
// Returns true for an explicit selection, false for the retained path.
export function requireContinueSelection(fields) {
  const supplied = Object.keys(fields).filter((key) => fields[key] !== undefined);
  if (supplied.length === 0) return false;
  if (fields.instanceId !== undefined && fields.model !== undefined) return true;
  throw new Error(`Partial continue selection (${supplied.join(", ")}): pass both instanceId and model, or omit instanceId, model, options and budget to keep the retained selection`);
}

// Omitted-selection continues keep the thread's retained lab and model, but
// still pass the effort policy: a missing known knob is pinned, and an
// above-high or ambiguous retained effort fails closed before dispatch.
// Returns undefined when the retained selection is already valid as-is, so
// the turn dispatches without a selection exactly as before.
export function retainedSelectionPin(retained) {
  if (!retained || typeof retained !== "object" || Array.isArray(retained)) {
    throw new Error("Retained thread model selection is unproven; pass instanceId and model explicitly");
  }
  const instanceId = requireNonEmptyString(retained.instanceId, "retained modelSelection.instanceId");
  const model = requireNonEmptyString(retained.model, "retained modelSelection.model");
  const options = normalizeModelOptions(retained.options, "retained modelSelection.options") ?? [];
  const pinned = pinSelection(instanceId, model, options, undefined);
  const unchanged = pinned.instanceId === retained.instanceId
    && pinned.model === retained.model
    && JSON.stringify(pinned.options ?? []) === JSON.stringify(retained.options ?? []);
  return unchanged ? undefined : pinned;
}
