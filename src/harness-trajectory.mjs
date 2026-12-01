import os from "node:os";
import { canonicalJsonString, canonicalSha256, sha256Utf8, utf8ByteLength } from "./harness-canonical.mjs";
import { redactHomePaths } from "./platform.mjs";
import { findSequenceGap } from "./thread-events.mjs";

export const TRAJECTORY_SCHEMA = "trajectory/v1";
export const DEFAULT_MAX_TRAJECTORY_BYTES = 65536;
export const DEFAULT_MAX_EXCERPT_CHARS = 400;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const PLACEHOLDER = "[REDACTED]";

// Ordered from broadest multi-line blocks to specific token shapes and paths.
// Every pattern runs BEFORE truncation so secrets near the end of an excerpt
// cannot leak a partial prefix or stripped PEM footer.
const REDACTION_PATTERNS = [
  // Full PEM private key blocks (multi-line) and truncated PEM private key headers.
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: PLACEHOLDER,
  },
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g,
    replace: PLACEHOLDER,
  },
  // Authorization headers / Bearer & Basic tokens.
  {
    regex: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi,
    replace: (_m, scheme) => `${scheme} ${PLACEHOLDER}`,
  },
  // URL userinfo credentials (e.g. https://user:pass@host, postgres://u:p@host).
  {
    regex: /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    replace: (_m, scheme) => `${scheme}${PLACEHOLDER}@`,
  },
  // Well-known vendor API keys and OAuth/JWT tokens.
  { regex: /\bsk-(?:proj-|ant-|svcacct-|admin-)?[A-Za-z0-9_-]{8,}/g, replace: PLACEHOLDER },
  { regex: /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}/g, replace: PLACEHOLDER },
  { regex: /\bpk_[A-Za-z0-9_]{16,}/g, replace: PLACEHOLDER },
  { regex: /\bxai-[A-Za-z0-9_-]{8,}/g, replace: PLACEHOLDER },
  { regex: /\bgh[pousr]_[A-Za-z0-9]{8,}/g, replace: PLACEHOLDER },
  { regex: /\bgithub_pat_[A-Za-z0-9_]{8,}/g, replace: PLACEHOLDER },
  { regex: /\bglpat-[A-Za-z0-9_-]{8,}/g, replace: PLACEHOLDER },
  { regex: /\bxox[abprs]-[A-Za-z0-9-]{8,}/g, replace: PLACEHOLDER },
  { regex: /\bxapp-[A-Za-z0-9-]{8,}/g, replace: PLACEHOLDER },
  { regex: /\blin_(?:api|oauth)_[A-Za-z0-9]{8,}/g, replace: PLACEHOLDER },
  { regex: /\bhf_[A-Za-z0-9]{8,}/g, replace: PLACEHOLDER },
  { regex: /\b(?:ntn|secret)_[A-Za-z0-9]{8,}/g, replace: PLACEHOLDER },
  { regex: /\bAIza[0-9A-Za-z_-]{20,}/g, replace: PLACEHOLDER },
  { regex: /\bya29\.[A-Za-z0-9_-]{8,}/g, replace: PLACEHOLDER },
  { regex: /\bA(?:KIA|SIA)[0-9A-Z]{12,}/g, replace: PLACEHOLDER },
  { regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g, replace: PLACEHOLDER },
  { regex: /\b\d{6,}:[A-Za-z0-9_-]{20,}/g, replace: PLACEHOLDER },
  // Environment variable secret assignments (e.g. OPENAI_API_KEY=..., DATABASE_PASSWORD="...").
  {
    regex: /\b([A-Z][A-Z0-9_]*(?:_API_KEY|_SECRET_KEY|_ACCESS_KEY|_PRIVATE_KEY|_TOKEN|_SECRET|_PASSWORD|_PASSWD|_CREDENTIAL|_AUTH))\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"`]+)/g,
    replace: (_m, key) => `${key}=${PLACEHOLDER}`,
  },
  // Generic key=value / key: value secrets (password=, token=, api_key=, secret=, etc.).
  {
    regex: /\b(password|passwd|pwd|token|access_token|refresh_token|id_token|auth_token|session_token|client_secret|private_key|secret_key|secret|api[_-]?key|apikey|authorization)\s*([:=])\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"`]+)/gi,
    replace: (_m, key, sep) => `${key}${sep}${PLACEHOLDER}`,
  },
  // Credential store paths (after home folding, catches ~/..., /..., and relative paths).
  {
    regex: /(?:~|\/[^\s"'`,;)\]]*|\.{1,2})(?:\/|\\)(?:\.ssh|\.aws|\.gnupg|Library\/Keychains|Keychains|\.claude\/\.credentials\.json|\.codex\/auth\.json|\.config\/gh\/hosts\.yml|\.docker\/config\.json|\.jack-credentials|credential-store|credentials(?:\.[A-Za-z0-9_.-]+)?|secrets(?:\.[A-Za-z0-9_.-]+)?|oauth[_-]?tokens(?:\.[A-Za-z0-9_.-]+)?|\.netrc|\.npmrc|\.pypirc|\.env(?:\.[A-Za-z0-9_.-]+)?)(?:\/[^\s"'`,;)\]]*)?/gi,
    replace: PLACEHOLDER,
  },
  {
    regex: /(?:^|[\s"'(=`])(?:\.env(?:\.[A-Za-z0-9_.-]+)?|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|\.netrc|\.npmrc|\.pypirc|credentials\.json|secrets\.json)\b/gi,
    replace: (match) => {
      const lead = /^[\s"'(=`]/.test(match) ? match[0] : "";
      return `${lead}${PLACEHOLDER}`;
    },
  },
  // High-entropy base64-like secret blobs (40+ chars mixing upper, lower, and digit; skips 64-hex hashes).
  {
    regex: /\b(?=[A-Za-z0-9+/_=-]{40,}\b)(?=[A-Za-z0-9+/_=-]*[a-z])(?=[A-Za-z0-9+/_=-]*[A-Z])(?=[A-Za-z0-9+/_=-]*[0-9])[A-Za-z0-9+/_=-]{40,}\b/g,
    replace: PLACEHOLDER,
  },
];

const OUTCOME_MAP = Object.freeze({
  succeeded: "completed",
  completed: "completed",
  failed: "failed",
  error: "failed",
  cancelled: "cancelled",
  interrupted: "cancelled",
  unknown: "unknown",
});

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Redacts secrets, env credentials, and credential-store paths from text.
 * Returns `{ text, redactions }`.
 */
export function redactText(rawText, { home = os.homedir() } = {}) {
  let text = redactHomePaths(String(rawText ?? ""), home)
    .replace(/(^|[\s"'(=])\/root(?=\/|$|\s)/g, "$1~");
  let redactions = 0;

  for (const rule of REDACTION_PATTERNS) {
    rule.regex.lastIndex = 0;
    text = text.replace(rule.regex, (...args) => {
      const matched = args[0];
      if (matched === PLACEHOLDER) return matched;
      const replaced = typeof rule.replace === "function" ? rule.replace(...args) : rule.replace;
      if (replaced !== matched) redactions += 1;
      return replaced;
    });
  }
  return { text, redactions };
}

function excerptText(rawText, maxExcerptChars, options) {
  const { text, redactions } = redactText(rawText, options);
  if (text.length <= maxExcerptChars) {
    return { text, redactions };
  }
  const budget = Math.max(1, maxExcerptChars - 1);
  return { text: `${text.slice(0, budget)}…`, redactions };
}

const MAX_ENUMERATED_GAPS = 256;

function detectSequenceGaps(events, afterSequence) {
  const gaps = [];
  if (events.length === 0) return gaps;
  const hasAnySequence = events.some((event) => isPlainObject(event) && event.sequence !== undefined);
  if (!hasAnySequence) return gaps;

  const lastSeq = events[events.length - 1]?.sequence;
  const page = {
    events,
    afterSequence,
    nextSequence: Number.isSafeInteger(lastSeq) ? lastSeq : afterSequence,
  };
  const firstGap = findSequenceGap(page, afterSequence);
  if (firstGap === null) return gaps;

  let expected = afterSequence + 1;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    const seq = isPlainObject(event) ? event.sequence : undefined;
    if (!Number.isSafeInteger(seq) || seq < 1) {
      if (gaps.length < MAX_ENUMERATED_GAPS) gaps.push(expected);
      expected += 1;
      continue;
    }
    if (seq > expected) {
      for (let missing = expected; missing < seq && gaps.length < MAX_ENUMERATED_GAPS; missing += 1) {
        gaps.push(missing);
      }
      expected = seq + 1;
    } else if (seq < expected) {
      if (gaps.length < MAX_ENUMERATED_GAPS) gaps.push(expected);
    } else {
      expected += 1;
    }
  }
  return gaps;
}

const KNOWN_TOOL_CLASSES = new Set(["read", "write", "outbound", "destructive", "spend"]);

function inferToolClass(payload) {
  const raw = payload.toolClass ?? payload.class;
  if (typeof raw === "string" && KNOWN_TOOL_CLASSES.has(raw)) return raw;
  return "unknown";
}

function computeArgsDigest(payload, redactedSummary) {
  if (typeof payload.argsDigest === "string" && SHA256_HEX.test(payload.argsDigest)) {
    return payload.argsDigest;
  }
  if (payload.args !== undefined) {
    return canonicalSha256(payload.args);
  }
  return sha256Utf8(redactedSummary);
}

function deriveOutcome(turnEndOutcomes, lastStateStatus) {
  if (turnEndOutcomes.length > 0) {
    const last = turnEndOutcomes[turnEndOutcomes.length - 1];
    return OUTCOME_MAP[last] ?? "unknown";
  }
  if (lastStateStatus === "ready") return "completed";
  if (lastStateStatus === "failed") return "failed";
  if (lastStateStatus === "generating" || lastStateStatus === "blocked") return "in_progress";
  return "unknown";
}

function redactShallowObject(input, maxExcerptChars, options) {
  let redactions = 0;
  if (typeof input === "string") {
    return excerptText(input, maxExcerptChars, options);
  }
  if (Array.isArray(input)) {
    const out = input.map((item) => {
      const res = redactShallowObject(item, maxExcerptChars, options);
      redactions += res.redactions;
      return res.text;
    });
    return { text: out, redactions };
  }
  if (isPlainObject(input)) {
    const out = {};
    for (const [key, value] of Object.entries(input)) {
      if (value === undefined) continue;
      if (typeof value === "string") {
        const res = excerptText(value, maxExcerptChars, options);
        redactions += res.redactions;
        out[key] = res.text;
      } else if (typeof value === "number" || typeof value === "boolean" || value === null) {
        out[key] = value;
      } else {
        const res = redactShallowObject(value, maxExcerptChars, options);
        redactions += res.redactions;
        out[key] = res.text;
      }
    }
    return { text: out, redactions };
  }
  return { text: null, redactions: 0 };
}

/**
 * Pure redacted trajectory exporter.
 * Consumes `thread-events.mjs` journal/projected events, redacts secrets before
 * data leaves the machine, detects sequence gaps, and enforces a strict UTF-8 byte cap.
 */
export function buildTrajectoryFromEvents({
  threadId,
  turnId = null,
  probeRunId = null,
  events,
  maxBytes = DEFAULT_MAX_TRAJECTORY_BYTES,
  maxExcerptChars = DEFAULT_MAX_EXCERPT_CHARS,
  afterSequence = 0,
  home = os.homedir(),
} = {}) {
  if (typeof threadId !== "string" || threadId.trim().length === 0) {
    throw new TypeError("threadId must be a non-empty string");
  }
  if (turnId !== null && (typeof turnId !== "string" || turnId.trim().length === 0)) {
    throw new TypeError("turnId must be a non-empty string or null");
  }
  if (probeRunId !== null && (typeof probeRunId !== "string" || probeRunId.trim().length === 0)) {
    throw new TypeError("probeRunId must be a non-empty string or null");
  }
  if (!Array.isArray(events)) {
    throw new TypeError("events must be an array");
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 128) {
    throw new RangeError("maxBytes must be an integer >= 128");
  }
  if (!Number.isSafeInteger(maxExcerptChars) || maxExcerptChars < 16) {
    throw new RangeError("maxExcerptChars must be an integer >= 16");
  }
  if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
    throw new RangeError("afterSequence must be a non-negative integer");
  }

  const sequenceGaps = detectSequenceGaps(events, afterSequence);
  const redactOptions = { home };

  let totalRedactions = 0;
  const allSteps = [];
  const allWriteIntents = [];
  const turnEndOutcomes = [];
  let lastStateStatus = null;

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (!isPlainObject(event) || !isPlainObject(event.payload)) continue;
    const payload = event.payload;

    // If a turnId filter was requested, exclude events explicitly tagged with a different turnId.
    if (turnId !== null && typeof payload.turnId === "string" && payload.turnId !== turnId) {
      continue;
    }

    const seq = Number.isSafeInteger(event.sequence) ? event.sequence : index + 1;
    const occurredAt = typeof event.occurredAt === "string" ? event.occurredAt : null;
    const eventId = typeof event.eventId === "string" ? event.eventId : null;

    if (event.kind === "tool_summary") {
      const rawSummary = typeof payload.summary === "string" ? payload.summary : "";
      const summary = excerptText(rawSummary, maxExcerptChars, redactOptions);
      totalRedactions += summary.redactions;

      const rawName = typeof payload.name === "string" && payload.name.trim()
        ? payload.name.trim()
        : "tool";
      const nameRedacted = excerptText(rawName, 128, redactOptions);
      totalRedactions += nameRedacted.redactions;

      const toolClass = inferToolClass(payload);
      const isNonReadWrite = toolClass === "write" || toolClass === "outbound" || toolClass === "destructive" || toolClass === "spend";
      const simulated = payload.simulated === true || (probeRunId !== null && isNonReadWrite);
      const argsDigest = computeArgsDigest(payload, summary.text);

      allSteps.push({
        seq,
        ...(eventId ? { eventId } : {}),
        ...(occurredAt ? { occurredAt } : {}),
        kind: "tool",
        name: nameRedacted.text,
        toolClass: toolClass === "unknown" ? null : toolClass,
        argsDigest,
        resultExcerpt: summary.text,
        simulated,
      });

      if (isPlainObject(payload.writeIntent)) {
        const sanitizedIntent = redactShallowObject(payload.writeIntent, maxExcerptChars, redactOptions);
        totalRedactions += sanitizedIntent.redactions;
        allWriteIntents.push({
          seq,
          name: nameRedacted.text,
          toolClass: toolClass === "unknown" ? "write" : toolClass,
          argsDigest,
          ...sanitizedIntent.text,
        });
      } else if (probeRunId !== null && isNonReadWrite) {
        allWriteIntents.push({
          seq,
          name: nameRedacted.text,
          toolClass,
          argsDigest,
          summaryExcerpt: summary.text,
          simulated: true,
        });
      }
      continue;
    }

    if (event.kind === "message") {
      const role = payload.role === "user" || payload.role === "assistant" ? payload.role : "unknown";
      const excerpt = excerptText(typeof payload.text === "string" ? payload.text : "", maxExcerptChars, redactOptions);
      totalRedactions += excerpt.redactions;
      allSteps.push({
        seq,
        ...(eventId ? { eventId } : {}),
        ...(occurredAt ? { occurredAt } : {}),
        kind: "message",
        role,
        excerpt: excerpt.text,
      });
      continue;
    }

    if (event.kind === "artifact") {
      // Never export raw contentBase64 — metadata only, with name redacted.
      const name = excerptText(typeof payload.name === "string" ? payload.name : "artifact", 160, redactOptions);
      totalRedactions += name.redactions;
      allSteps.push({
        seq,
        ...(eventId ? { eventId } : {}),
        ...(occurredAt ? { occurredAt } : {}),
        kind: "artifact",
        name: name.text,
        mediaType: typeof payload.mediaType === "string" ? payload.mediaType : "application/octet-stream",
        sha256: typeof payload.sha256 === "string" ? payload.sha256 : null,
        sizeBytes: Number.isSafeInteger(payload.sizeBytes) ? payload.sizeBytes : null,
      });
      continue;
    }

    if (event.kind === "memory") {
      const excerpt = excerptText(typeof payload.text === "string" ? payload.text : "", maxExcerptChars, redactOptions);
      totalRedactions += excerpt.redactions;
      allSteps.push({
        seq,
        ...(eventId ? { eventId } : {}),
        ...(occurredAt ? { occurredAt } : {}),
        kind: "memory",
        scope: typeof payload.scope === "string" ? payload.scope : "face",
        excerpt: excerpt.text,
      });
      continue;
    }

    if (event.kind === "state") {
      if (typeof payload.status === "string") {
        lastStateStatus = payload.status;
      }
      allSteps.push({
        seq,
        ...(eventId ? { eventId } : {}),
        ...(occurredAt ? { occurredAt } : {}),
        kind: "state",
        status: typeof payload.status === "string" ? payload.status : "unknown",
      });
      continue;
    }

    if (event.kind === "turn_end") {
      if (typeof payload.outcome === "string") {
        turnEndOutcomes.push(payload.outcome);
      }
    }
  }

  const outcome = deriveOutcome(turnEndOutcomes, lastStateStatus);

  const trajectory = {
    schema: TRAJECTORY_SCHEMA,
    threadId,
    turnId,
    probeRunId,
    steps: [],
    writeIntents: [],
    outcome,
    sequenceGaps,
    redactions: totalRedactions,
    truncated: false,
    droppedSteps: 0,
  };

  const baseSize = utf8ByteLength(canonicalJsonString(trajectory));
  if (baseSize > maxBytes) {
    throw new Error(`Trajectory envelope (${baseSize} bytes) exceeds maxBytes (${maxBytes})`);
  }

  // Pack writeIntents first (critical audit evidence), respecting maxBytes.
  for (const intent of allWriteIntents) {
    trajectory.writeIntents.push(intent);
    if (utf8ByteLength(canonicalJsonString(trajectory)) > maxBytes) {
      trajectory.writeIntents.pop();
      trajectory.truncated = true;
      break;
    }
  }

  // Pack steps in order until hitting strict maxBytes ceiling.
  for (let index = 0; index < allSteps.length; index += 1) {
    trajectory.steps.push(allSteps[index]);
    if (utf8ByteLength(canonicalJsonString(trajectory)) > maxBytes) {
      trajectory.steps.pop();
      trajectory.truncated = true;
      trajectory.droppedSteps = allSteps.length - trajectory.steps.length;
      break;
    }
  }

  // Re-verify size after setting truncated/droppedSteps (true/digits add a few bytes).
  while (trajectory.steps.length > 0 && utf8ByteLength(canonicalJsonString(trajectory)) > maxBytes) {
    trajectory.steps.pop();
    trajectory.truncated = true;
    trajectory.droppedSteps = allSteps.length - trajectory.steps.length;
  }
  while (trajectory.writeIntents.length > 0 && utf8ByteLength(canonicalJsonString(trajectory)) > maxBytes) {
    trajectory.writeIntents.pop();
    trajectory.truncated = true;
  }

  if (utf8ByteLength(canonicalJsonString(trajectory)) > maxBytes) {
    throw new Error(`Trajectory could not fit within maxBytes (${maxBytes})`);
  }

  return trajectory;
}
