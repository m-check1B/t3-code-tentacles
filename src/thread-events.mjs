import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { DEFAULT_STATE_DIR } from "./config.mjs";
import { acquirePairStateLock } from "./pair-state.mjs";
import { privateModeOk } from "./platform.mjs";
import { classifyFailure } from "./failure-codes.mjs";
import { safeResultId, sanitizeBackgroundSubagentsPayload } from "./t3-v2.mjs";
import { ANTIGRAVITY_WARMUP_PROMPT } from "./antigravity.mjs";

export const DEFAULT_THREAD_EVENTS_DIRECTORY = path.join(DEFAULT_STATE_DIR, "thread-events");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const MAX_JOURNAL_BYTES = 128 * 1024 * 1024;
const MAX_MIGRATION_BYTES = 512 * 1024 * 1024;
const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024;
const MAX_MESSAGE_TEXT_CHARS = 100_000;
const MESSAGE_TRUNCATION_SUFFIX = "\n…[truncated]";
const ARTIFACTS_SUBDIR = "artifacts";
const PAGE_BYTES = 750_000; // Preserve existing 1 MiB relay frame limit.
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const safeText = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max;

function privateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !privateModeOk(stat.mode)
    || (process.getuid && stat.uid !== process.getuid())) throw new Error("Invalid thread journal directory");
}

function artifactsDirectory(directory) {
  const dir = path.join(directory, ARTIFACTS_SUBDIR);
  privateDirectory(dir);
  return dir;
}

function artifactBlobPath(directory, sha256) {
  if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256)) throw new Error("Invalid artifact digest");
  return path.join(directory, ARTIFACTS_SUBDIR, `${sha256}.bin`);
}

function writeArtifactBlob(directory, content, sha256) {
  if (!Buffer.isBuffer(content) || content.length > MAX_ARTIFACT_BYTES) throw new Error("Thread artifact exceeds bound");
  if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256) || hash(content) !== sha256) {
    throw new Error("Invalid artifact content");
  }
  const dir = artifactsDirectory(directory);
  const blobPath = artifactBlobPath(directory, sha256);
  let existingFd;
  try { existingFd = fs.openSync(blobPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (existingFd !== undefined) {
    try {
      const stat = fs.fstatSync(existingFd);
      if (!stat.isFile() || stat.nlink !== 1 || !privateModeOk(stat.mode)
        || (process.getuid && stat.uid !== process.getuid()) || stat.size !== content.length) {
        throw new Error("Invalid thread artifact file");
      }
      const existing = fs.readFileSync(existingFd);
      if (hash(existing) !== sha256) throw new Error("Invalid thread artifact file");
      return;
    } finally { fs.closeSync(existingFd); }
  }
  const temporary = `${blobPath}.${process.pid}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, blobPath);
    const dirFd = fs.openSync(dir, fs.constants.O_RDONLY);
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

function readArtifactBlob(directory, sha256, expectedSize) {
  const blobPath = artifactBlobPath(directory, sha256);
  let fd;
  try { fd = fs.openSync(blobPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); }
  catch (error) { if (error.code === "ENOENT") throw new Error("Artifact content missing"); throw error; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !privateModeOk(stat.mode)
      || (process.getuid && stat.uid !== process.getuid()) || stat.size > MAX_ARTIFACT_BYTES) {
      throw new Error("Invalid thread artifact file");
    }
    if (expectedSize !== undefined && stat.size !== expectedSize) throw new Error("Invalid artifact content");
    const content = fs.readFileSync(fd);
    if (hash(content) !== sha256) throw new Error("Invalid artifact content");
    return content;
  } finally { fs.closeSync(fd); }
}

function normalizeArtifactPayload(directory, payload) {
  if (!record(payload) || typeof payload.contentBase64 !== "string") {
    return { migrated: false, payload };
  }
  const content = Buffer.from(payload.contentBase64, "base64");
  const digest = typeof payload.sha256 === "string" && SHA256_HEX.test(payload.sha256)
    ? payload.sha256 : hash(content);
  if (hash(content) !== digest) throw new Error("Invalid artifact content");
  writeArtifactBlob(directory, content, digest);
  return {
    migrated: true,
    payload: {
      name: payload.name,
      mediaType: payload.mediaType,
      sizeBytes: content.length,
      sha256: digest,
    },
  };
}

function hasLegacyInlineArtifacts(data) {
  return data.some((event) => event?.kind === "artifact" && record(event.payload) && typeof event.payload.contentBase64 === "string");
}

function migrateJournalEntries(data, directory) {
  let migrated = false;
  const result = data.map((event) => {
    if (event?.kind === "artifact" && record(event.payload) && typeof event.payload.contentBase64 === "string") {
      const normalized = normalizeArtifactPayload(directory, event.payload);
      migrated = true;
      return { ...event, payload: normalized.payload };
    }
    return event;
  });
  return { journal: result, migrated };
}

function writeJournalAtomic(file, directory, journal, maxJournalBytes) {
  const encoded = JSON.stringify(journal);
  if (Buffer.byteLength(encoded) > maxJournalBytes) throw new Error("Thread journal storage bound exceeded");
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(fd, encoded);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, file);
    const dirFd = fs.openSync(directory, fs.constants.O_RDONLY);
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

/**
 * Pure read-only check: never writes artifact blobs or rewrites the journal.
 * Signals `needsMigration: true` for oversized or legacy-inline journals so the
 * caller acquires `acquirePairStateLock(file)` before migrating and persisting.
 */
function readJournalSnapshot(file, { maxJournalBytes = MAX_JOURNAL_BYTES } = {}) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); }
  catch (error) { if (error.code === "ENOENT") return { journal: [], needsMigration: false }; throw error; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !privateModeOk(stat.mode)
      || (process.getuid && stat.uid !== process.getuid())) {
      throw new Error("Invalid thread journal file");
    }
    if (stat.size > maxJournalBytes) return { journal: null, needsMigration: true };
    const data = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (!Array.isArray(data) || data.some((event, index) => event.sequence !== index + 1)) {
      throw new Error("Invalid thread journal sequence");
    }
    if (hasLegacyInlineArtifacts(data)) return { journal: null, needsMigration: true };
    return { journal: data, needsMigration: false };
  } finally { fs.closeSync(fd); }
}

/** Must be called strictly while `acquirePairStateLock(file)` is held. */
function readJournalUnderLock(file, { directory = path.dirname(file), maxJournalBytes = MAX_JOURNAL_BYTES, allowOversizedRecovery = false } = {}) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); }
  catch (error) { if (error.code === "ENOENT") return { journal: [], migrated: false }; throw error; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !privateModeOk(stat.mode)
      || (process.getuid && stat.uid !== process.getuid())) {
      throw new Error("Invalid thread journal file");
    }
    if (stat.size > maxJournalBytes) {
      if (!allowOversizedRecovery) throw new Error("Invalid thread journal file");
      if (stat.size > MAX_MIGRATION_BYTES) return { journal: [], migrated: true };
      try {
        const data = JSON.parse(fs.readFileSync(fd, "utf8"));
        if (!Array.isArray(data) || data.some((event, index) => event.sequence !== index + 1)) {
          return { journal: [], migrated: true };
        }
        const { journal } = migrateJournalEntries(data, directory);
        return { journal, migrated: true };
      } catch {
        return { journal: [], migrated: true };
      }
    }
    const data = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (!Array.isArray(data) || data.some((event, index) => event.sequence !== index + 1)) {
      throw new Error("Invalid thread journal sequence");
    }
    return migrateJournalEntries(data, directory);
  } finally { fs.closeSync(fd); }
}

/**
 * Read a journal; if oversized or containing legacy inline artifacts, migrate
 * and atomically persist the compacted journal strictly under the file lock.
 */
function loadJournal(file, { directory = path.dirname(file), maxJournalBytes = MAX_JOURNAL_BYTES } = {}) {
  const snapshot = readJournalSnapshot(file, { maxJournalBytes });
  if (!snapshot.needsMigration) return snapshot.journal;
  const release = acquirePairStateLock(file);
  if (!release) throw new Error("Thread journal is busy");
  try {
    const loaded = readJournalUnderLock(file, { directory, maxJournalBytes, allowOversizedRecovery: true });
    if (loaded.migrated) writeJournalAtomic(file, directory, loaded.journal, maxJournalBytes);
    return loaded.journal;
  } finally {
    release();
  }
}

function iso(value) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new Error("Missing event time");
  return new Date(value).toISOString();
}

function filterAntigravityWarmup(thread) {
  const rawMessages = Array.isArray(thread.messages) ? thread.messages : [];
  const excludedIndices = new Set();
  const warmupTurnIds = new Set();
  let inWarmup = false;
  for (let i = 0; i < rawMessages.length; i += 1) {
    const message = rawMessages[i];
    if (!record(message)) continue;
    if (message.role === "user") {
      if (message.text === ANTIGRAVITY_WARMUP_PROMPT) {
        inWarmup = true;
        excludedIndices.add(i);
        if (safeText(message.turnId, 200)) warmupTurnIds.add(message.turnId);
      } else {
        inWarmup = false;
      }
    } else if (message.role === "assistant") {
      if (inWarmup || (safeText(message.turnId, 200) && warmupTurnIds.has(message.turnId))) {
        excludedIndices.add(i);
        if (safeText(message.turnId, 200)) warmupTurnIds.add(message.turnId);
      }
    }
  }
  if (warmupTurnIds.size > 0) {
    for (let i = 0; i < rawMessages.length; i += 1) {
      const message = rawMessages[i];
      if (record(message) && safeText(message.turnId, 200) && warmupTurnIds.has(message.turnId)) {
        excludedIndices.add(i);
      }
    }
  }
  const messages = rawMessages.filter((_, index) => !excludedIndices.has(index));
  const rawActivities = Array.isArray(thread.activities) ? thread.activities : [];
  const activities = warmupTurnIds.size > 0
    ? rawActivities.filter((activity) => !(record(activity) && safeText(activity.turnId, 200) && warmupTurnIds.has(activity.turnId)))
    : rawActivities;
  const latestTurn = record(thread.latestTurn) && safeText(thread.latestTurn.turnId, 200) && warmupTurnIds.has(thread.latestTurn.turnId)
    ? null
    : thread.latestTurn;
  return { messages, activities, latestTurn, warmupTurnIds };
}

function capMessageText(text) {
  if (text.length <= MAX_MESSAGE_TEXT_CHARS) return text;
  let sliceEnd = MAX_MESSAGE_TEXT_CHARS - MESSAGE_TRUNCATION_SUFFIX.length;
  // Avoid splitting a UTF-16 surrogate pair at the truncation boundary.
  if (sliceEnd > 0) {
    const lastCode = text.charCodeAt(sliceEnd - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      sliceEnd -= 1;
    }
  }
  return `${text.slice(0, sliceEnd)}${MESSAGE_TRUNCATION_SUFFIX}`;
}

/**
 * Compact allowlisted projection; raw terminal input/output and auth stay unread.
 * `journaled` holds event ids already in the journal: a message journaled under
 * its raw id keeps it, so an old journal never gains a second copy.
 */
export function projectThreadEvents(thread, { journaled } = {}) {
  if (!record(thread) || !UUID.test(thread.id)) throw new Error("Invalid thread identity");
  const projected = [];
  const { messages, activities, latestTurn, warmupTurnIds } = filterAntigravityWarmup(thread);
  for (const message of messages) {
    if (!record(message) || !["user", "assistant"].includes(message.role)) continue;
    // A streaming assistant message is not an immutable journal entry yet.
    if (message.streaming === true || message.isStreaming === true) continue;
    if (message.role === "assistant" && thread.session?.status === "running"
      && (!message.turnId || message.turnId === thread.session?.activeTurnId)) continue;
    if (!safeText(message.id, 160) || typeof message.text !== "string") throw new Error("Invalid thread message");
    if (!message.text) continue;
    const messageText = capMessageText(message.text);
    // turn-result reports an unsafe upstream id as safeResultId(id); the journal
    // must name the same message the same way or Jack imports the reply twice.
    const messageId = journaled?.has(`message:${message.id}`) ? message.id : safeResultId(message.id);
    const eventId = `message:${messageId}`;
    projected.push({ eventId, kind: "message", occurredAt: iso(message.createdAt),
      payload: { role: message.role, text: messageText, messageId,
        ...(safeText(message.turnId, 200) ? { turnId: message.turnId } : {}) } });
    // Only explicit user marks become memory candidates. Jack revalidates the
    // complete original text against its durable-facts parser, including
      // fences, quotes and message-wide negation. This is a candidate, not
      // authorization to persist memory; Jack resolves face/team scope.
    if (message.role === "user") {
      for (const line of messageText.split(/\r?\n/)) {
        const match = /^[ \t]*(?:Remember that|Remember:|Fact:)[ \t]+(.{1,280})[ \t]*$/.exec(line);
        if (!match) continue;
        const text = match[1].replace(/\s+/g, " ").trim();
        projected.push({ eventId: `memory:${hash(`${message.id}:${text}`)}`, kind: "memory",
          occurredAt: iso(message.createdAt), payload: { text, scope: "face", sourceEventId: eventId } });
      }
    }
  }
  for (const activity of activities) {
    if (!record(activity) || !safeText(activity.id, 160)) continue;
    if (!["tool.completed", "terminal.completed", "tool.result"].includes(activity.kind)) continue;
    // Summary/title is deliberately separate from rawInput/rawOutput.
    const summary = activity.summary ?? activity.title;
    if (!safeText(summary, 4000)) continue;
    projected.push({ eventId: `tool:${activity.id}`, kind: "tool_summary",
      occurredAt: iso(activity.createdAt), payload: { summary } });
  }
  projected.push(...turnEndEvents({ ...thread, messages, latestTurn }).filter((event) => !warmupTurnIds.has(event.payload.turnId)));
  projected.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  const status = thread.hasPendingApprovals || thread.hasPendingUserInput ? "blocked"
    : ["starting", "running"].includes(thread.session?.status) ? "generating"
      : thread.session?.status === "error" ? "failed" : "ready";
  // State transition IDs are assigned by the journal, not snapshot timestamps.
  return { events: projected, state: status };
}

// KRA-8958: T3 turn states that end a turn, mapped to the public outcome.
const TURN_END_OUTCOMES = Object.freeze({ completed: "succeeded", error: "failed", failed: "failed",
  interrupted: "cancelled", cancelled: "cancelled" });

const validTime = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));

/**
 * One `turn_end` candidate per ended turn, keyed `turn:<turnId>`. The latest
 * turn uses T3's own terminal state; an older turn that has a final assistant
 * message has ended because a later turn exists, but its outcome was not
 * observed, so it is `unknown`. Failed ends carry a typed code, never text.
 */
function turnEndEvents(thread) {
  const session = record(thread.session) ? thread.session : {};
  const running = ["starting", "running"].includes(session.status);
  const lastError = typeof session.lastError === "string" ? session.lastError : null;
  const end = (turnId, occurredAt, outcome) => ({ eventId: `turn:${turnId}`, kind: "turn_end", occurredAt,
    payload: { turnId, outcome, ...(["failed", "cancelled"].includes(outcome)
      ? classifyFailure({ state: outcome, error: lastError }) : {}) } });
  const lastMessageAt = new Map();
  for (const message of Array.isArray(thread.messages) ? thread.messages : []) {
    if (!record(message) || message.role !== "assistant" || !safeText(message.turnId, 200)) continue;
    if (message.streaming === true || message.isStreaming === true || !validTime(message.createdAt)) continue;
    const at = iso(message.createdAt);
    if (!(lastMessageAt.get(message.turnId) >= at)) lastMessageAt.set(message.turnId, at);
  }
  const ordered = [...lastMessageAt].sort((a, b) => a[1].localeCompare(b[1]));
  const latest = record(thread.latestTurn) && safeText(thread.latestTurn.turnId, 200) ? thread.latestTurn : null;
  const newestMessageTurn = ordered.at(-1);
  // A message turn other than latestTurn is newer when latestTurn has no
  // later reply of its own and did not complete after that turn's reply.
  const messageTurnIsNewer = Boolean(latest && newestMessageTurn && newestMessageTurn[0] !== latest.turnId
    && (lastMessageAt.has(latest.turnId) || !validTime(latest.completedAt) || iso(latest.completedAt) < newestMessageTurn[1]));
  // The turn whose outcome is still open: never ended here. Without an
  // activeTurnId on a running session, the newest message turn is live when it
  // is newer than latestTurn (T3 may not have published it yet); otherwise
  // latestTurn, or the newest message turn when latestTurn is missing.
  const live = !running ? undefined : safeText(session.activeTurnId, 200) ? session.activeTurnId
    : messageTurnIsNewer || !latest ? newestMessageTurn?.[0] : latest.turnId;
  const newest = latest?.turnId ?? newestMessageTurn?.[0];
  const ends = [];
  if (newest !== undefined && newest !== live) {
    let outcome = latest ? TURN_END_OUTCOMES[latest.state]
      : session.status === "error" ? "failed" : session.status === "interrupted" ? "cancelled"
        : ["ready", "idle", "stopped"].includes(session.status) ? "succeeded" : undefined;
    // Without latestTurn, a failure or cancel after a newer user message may
    // belong to a turn that never replied; attribute it to no turn.
    if (!latest && ["failed", "cancelled"].includes(outcome) && newestUserAt(thread) > lastMessageAt.get(newest)) outcome = undefined;
    const occurredAt = latest && validTime(latest.completedAt) ? iso(latest.completedAt) : lastMessageAt.get(newest);
    if (outcome && occurredAt) ends.push(end(newest, occurredAt, outcome));
  }
  // An older turn with a final reply has ended because a later turn exists;
  // its own terminal state was not observed, so the outcome is `unknown`.
  // KRA-8998: a message turn newer than latestTurn is not older, whatever the
  // session status; a later poll journals its real outcome.
  const pending = messageTurnIsNewer ? newestMessageTurn[0] : undefined;
  for (const [turnId, occurredAt] of ordered) {
    if (turnId !== newest && turnId !== live && turnId !== pending) ends.push(end(turnId, occurredAt, "unknown"));
  }
  return ends;
}

function newestUserAt(thread) {
  let newest = "";
  for (const message of Array.isArray(thread.messages) ? thread.messages : []) {
    if (!record(message) || message.role !== "user" || !validTime(message.createdAt)) continue;
    const at = iso(message.createdAt);
    if (at > newest) newest = at;
  }
  return newest;
}

/**
 * Reader-side resume check: a page continues exactly from its cursor with
 * contiguous sequence numbers. Returns the first missing sequence, or null.
 */
export function findSequenceGap(page, afterSequence = page?.afterSequence ?? 0) {
  // KRA-8998: a cursor with no safe next sequence has no meaningful gap.
  if (!Number.isSafeInteger(afterSequence) || afterSequence < 0 || afterSequence >= Number.MAX_SAFE_INTEGER) {
    throw new TypeError("Invalid thread-events cursor");
  }
  if (!record(page) || !Array.isArray(page.events)) return afterSequence + 1;
  let expected = afterSequence + 1;
  for (const event of page.events) {
    if (!record(event) || event.sequence !== expected) return expected;
    expected += 1;
  }
  if (page.nextSequence !== expected - 1) return expected;
  return null;
}

/** Append-only durable source journal. No secrets/payloads are logged. */
export function recordThreadEvents(threadId, candidates, { directory = DEFAULT_THREAD_EVENTS_DIRECTORY, state, maxJournalBytes = MAX_JOURNAL_BYTES } = {}) {
  if (!UUID.test(threadId)) throw new Error("Invalid thread identity");
  privateDirectory(directory);
  const file = path.join(directory, `${threadId}.json`);
  // Reuse private owner/PID locks with safe dead-process recovery.
  const release = acquirePairStateLock(file);
  if (!release) throw new Error("Thread journal is busy");
  try {
    const loaded = readJournalUnderLock(file, { directory, maxJournalBytes, allowOversizedRecovery: true });
    const journal = loaded.journal;
    let dirty = loaded.migrated;
    const existing = new Map(journal.map((event) => [event.eventId, event]));
    for (const candidate of candidates) {
      if (!record(candidate) || !safeText(candidate.eventId, 200)
        || !["message", "tool_summary", "artifact", "state", "memory", "turn_end"].includes(candidate.kind)
        || !record(candidate.payload)) throw new Error("Invalid journal candidate");
      const payload = candidate.kind === "artifact" && typeof candidate.payload.contentBase64 === "string"
        ? normalizeArtifactPayload(directory, candidate.payload).payload
        : candidate.payload;
      const old = existing.get(candidate.eventId);
      // A turn ends once. Checked under the lock, so a concurrent poller that
      // saw the same turn differently drops its later observation.
      if (old?.kind === "turn_end" && candidate.kind === "turn_end") continue;
      // A tool line was delivered once with the words of that release; a later
      // wording for the same call keeps the stored line instead of stopping the sync.
      if (old?.kind === "tool_summary" && candidate.kind === "tool_summary") continue;
      if (old) {
        if (old.kind !== candidate.kind || JSON.stringify(old.payload) !== JSON.stringify(payload)) {
          throw new Error("Source event changed after journaling");
        }
        continue;
      }
      const event = { threadId, eventId: candidate.eventId, sequence: journal.length + 1,
        occurredAt: iso(candidate.occurredAt), kind: candidate.kind, payload };
      if (Buffer.byteLength(JSON.stringify(event)) > 36 * 1024 * 1024) throw new Error("Event exceeds relay frame bound");
      journal.push(event);
      existing.set(event.eventId, event);
      dirty = true;
    }
    if (state && journal.findLast((event) => event.kind === "state")?.payload.status !== state) {
      const sequence = journal.length + 1;
      journal.push({ threadId, eventId: `state:${sequence}`, sequence,
        occurredAt: new Date().toISOString(), kind: "state", payload: { status: state } });
      dirty = true;
    }
    if (!dirty) return journal;
    writeJournalAtomic(file, directory, journal, maxJournalBytes);
    return journal;
  } finally {
    release();
  }
}

export async function threadEvents(client, params, { directory = DEFAULT_THREAD_EVENTS_DIRECTORY, maxJournalBytes = MAX_JOURNAL_BYTES, prefetchedResponse = null } = {}) {
  if (!record(params) || Object.keys(params).some((key) => !["threadId", "afterSequence", "limit", "includeTurnEnd"].includes(key))) {
    throw new Error("Invalid thread-events params");
  }
  const { threadId, afterSequence = 0, limit = 100, includeTurnEnd = false } = params;
  if (typeof includeTurnEnd !== "boolean") throw new Error("Invalid thread-events params");
  if (!UUID.test(threadId) || !Number.isSafeInteger(afterSequence) || afterSequence < 0
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error("Invalid thread-events cursor");
  const response = prefetchedResponse ?? await client.thread(threadId);
  if (!record(response?.thread) || response.thread.id !== threadId) throw new Error("Thread identity mismatch");
  // If upstream announces windowed history, refuse silent loss. A future T3
  // full-history/event API adapter must explicitly page it before projecting.
  if (response.hasMore || response.nextCursor || response.pagination?.hasMore || response.page?.hasMore || response.page?.beforeCursor) throw new Error("Incomplete T3 history");
  privateDirectory(directory);
  const previous = loadJournal(path.join(directory, `${threadId}.json`), { directory, maxJournalBytes });
  const projected = projectThreadEvents(response.thread, { journaled: new Set(previous.map((event) => event.eventId)) });
  projected.events.push(...await attachmentEvents(client, response.thread, previous, directory));
  projected.events.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  const journal = recordThreadEvents(threadId, projected.events, { directory, state: projected.state, maxJournalBytes });
  const view = includeTurnEnd ? journal : baseView(journal);
  if (afterSequence > view.length) throw new Error("Thread journal cursor is ahead of source");
  const events = [];
  let bytes = 0; let artifactBytes = 0;
  for (const stored of view.slice(afterSequence, afterSequence + limit)) {
    const sizeBytes = stored.kind === "artifact"
      ? (Number.isSafeInteger(stored.payload.sizeBytes) ? stored.payload.sizeBytes : Buffer.from(stored.payload.contentBase64, "base64").length)
      : 0;
    const event = stored.kind === "artifact" ? { ...stored, payload: {
      name: stored.payload.name, mediaType: stored.payload.mediaType, sha256: stored.payload.sha256,
      artifactId: stored.eventId, sizeBytes,
    } } : stored;
    const artifactSize = event.kind === "artifact" ? event.payload.sizeBytes : 0;
    if (artifactBytes + artifactSize > MAX_ARTIFACT_BYTES) break;
    artifactBytes += artifactSize;
    const size = Buffer.byteLength(JSON.stringify(event));
    if (bytes + size > PAGE_BYTES) break;
    events.push(event); bytes += size;
  }
  const nextSequence = events.at(-1)?.sequence ?? afterSequence;
  const backgroundSubagents = sanitizeBackgroundSubagentsPayload(response.thread.backgroundSubagents);
  return {
    threadId,
    afterSequence,
    events,
    nextSequence,
    hasMore: nextSequence < view.length,
    ...(backgroundSubagents ? { backgroundSubagents } : {}),
  };
}

/**
 * KRA-8958: readers that do not pass `includeTurnEnd: true` get the base
 * kinds only, numbered 1..n within that view, so a strict base importer sees
 * the same contiguous sequences and cursors it saw before turn_end existed.
 * A journal without turn_end is its own base view.
 */
function baseView(journal) {
  const view = [];
  for (const event of journal) {
    if (event.kind === "turn_end") continue;
    const sequence = view.length + 1;
    view.push(event.sequence === sequence ? event : { ...event, sequence });
  }
  return view;
}

async function readAsset(client, resource, expectedSize) {
  const signed = await client.rpc("assets.createUrl", { resource });
  if (typeof signed?.relativeUrl !== "string" || !signed.relativeUrl.startsWith("/api/assets/")
    || signed.relativeUrl.includes("\\") || signed.relativeUrl.length > 4096) throw new Error("Invalid local asset URL");
  const url = new URL(signed.relativeUrl, client.baseUrl);
  if (url.origin !== new URL(client.baseUrl).origin || !url.pathname.startsWith("/api/assets/")) {
    throw new Error("Invalid local asset origin");
  }
  const response = await client.fetchImpl(url.href, {
    redirect: "error", signal: AbortSignal.timeout(client.requestTimeoutMs),
  });
  if (!response.ok || !response.body) throw new Error("Thread artifact unavailable");
  const chunks = []; let size = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 25 * 1024 * 1024 || (expectedSize !== undefined && size > expectedSize)) {
        throw new Error("Thread artifact exceeds bound");
      }
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel(); }
  if (expectedSize !== undefined && size !== expectedSize) throw new Error("Thread artifact size changed");
  return Buffer.concat(chunks, size);
}

const sensitivePath = (name) => name.split(/[\\/]/).some((part) =>
  /^(?:\.env(?:\..*)?|\.ssh|\.aws|\.git|credentials(?:\..*)?|id_rsa|id_ed25519)$/i.test(part)
  || /\.(?:pem|key|p12|pfx)$/i.test(part));

// KRA-6577: one bad or unreadable item is skipped for this poll, never the
// whole journal. Invalid names and paths are still never read; an unreadable
// asset is retried on the next poll because it is not journaled yet.
async function attachmentEvents(client, thread, previous, directory) {
  const result = [];
  const existing = new Map(previous.map((event) => [event.eventId, event]));
  for (const message of thread.messages ?? []) {
    for (const attachment of message.attachments ?? []) {
      try {
        if (!["file", "image"].includes(attachment.type)) continue;
        if (sensitivePath(attachment.name ?? "")) continue;
        if (!safeText(attachment.id, 256) || !safeText(attachment.name, 255)
          || attachment.name === "." || attachment.name === ".." || /[/\\\x00]/.test(attachment.name)
          || !safeText(attachment.mimeType, 100) || !Number.isSafeInteger(attachment.sizeBytes)
          || attachment.sizeBytes < 0 || attachment.sizeBytes > MAX_ARTIFACT_BYTES) throw new Error("Invalid thread attachment");
        const eventId = `artifact:${hash(`${message.id}:${attachment.id}`)}`;
        if (existing.has(eventId)) { result.push(existing.get(eventId)); continue; }
        const content = await readAsset(client, { _tag: "attachment", attachmentId: attachment.id,
          fileName: attachment.name, mimeType: attachment.mimeType }, attachment.sizeBytes);
        const digest = hash(content);
        writeArtifactBlob(directory, content, digest);
        result.push({ eventId, kind: "artifact",
          occurredAt: iso(message.createdAt), payload: { name: attachment.name, mediaType: attachment.mimeType,
            sizeBytes: content.length, sha256: digest } });
      } catch { continue; }
    }
  }
  // T3 checkpoint summaries are the authoritative set of generated/changed
  // files. Resolve only those relative paths through T3's workspace-file gate;
  // never parse terminal text into paths or crawl the user's filesystem.
  const latest = new Map();
  for (const checkpoint of thread.checkpoints ?? []) {
    if (checkpoint.status !== "ready") continue;
    for (const file of checkpoint.files ?? []) latest.set(file.path, { file, checkpoint });
  }
  for (const [relativePath, { file, checkpoint }] of latest) {
    try {
      if (file.kind === "deleted" || file.kind === "delete" || sensitivePath(relativePath ?? "")) continue;
      if (!safeText(relativePath, 1024) || path.isAbsolute(relativePath)
        || relativePath.includes("\\") || relativePath.split("/").includes("..")) throw new Error("Invalid checkpoint path");
      const eventId = `file:${hash(`${relativePath}:${checkpoint.checkpointRef}`)}`;
      if (existing.has(eventId)) { result.push(existing.get(eventId)); continue; }
      const content = await readAsset(client, { _tag: "workspace-file", threadId: thread.id, path: relativePath });
      const digest = hash(content);
      writeArtifactBlob(directory, content, digest);
      result.push({ eventId, kind: "artifact",
        occurredAt: iso(checkpoint.completedAt), payload: { name: path.posix.basename(relativePath),
          mediaType: "application/octet-stream", sizeBytes: content.length, sha256: digest } });
    } catch { continue; }
  }
  return result;
}

export function threadArtifact(params, { directory = DEFAULT_THREAD_EVENTS_DIRECTORY, maxJournalBytes = MAX_JOURNAL_BYTES } = {}) {
  if (!record(params) || Object.keys(params).some((key) => !["threadId", "eventId", "offset", "limit"].includes(key))) {
    throw new Error("Invalid thread-artifact params");
  }
  const { threadId, eventId, offset = 0, limit = 393216 } = params;
  if (!UUID.test(threadId) || !safeText(eventId, 200) || !Number.isSafeInteger(offset) || offset < 0
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 393216) throw new Error("Invalid artifact range");
  privateDirectory(directory);
  const journal = loadJournal(path.join(directory, `${threadId}.json`), { directory, maxJournalBytes });
  const event = journal.find((entry) => entry.eventId === eventId && entry.kind === "artifact");
  if (!event) throw new Error("Artifact not journaled for this thread");
  const content = typeof event.payload.contentBase64 === "string"
    ? Buffer.from(event.payload.contentBase64, "base64")
    : readArtifactBlob(directory, event.payload.sha256, event.payload.sizeBytes);
  if (offset > content.length || hash(content) !== event.payload.sha256) throw new Error("Invalid artifact content");
  const chunk = content.subarray(offset, offset + limit);
  return { threadId, eventId, offset, totalBytes: content.length,
    contentBase64: chunk.toString("base64"), sha256: event.payload.sha256,
    nextOffset: offset + chunk.length };
}

/**
 * Pure read-only journal reader for Harness² trajectory export.
 * Never creates directories, never migrates or rewrites disk state, and strips
 * any legacy inline `contentBase64` from artifact events in memory.
 */
export function readThreadJournal(threadId, {
  directory = DEFAULT_THREAD_EVENTS_DIRECTORY,
  afterSequence = 0,
  maxJournalBytes = MAX_JOURNAL_BYTES,
} = {}) {
  if (!UUID.test(threadId)) throw new Error("Invalid thread identity");
  if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
    throw new Error("Invalid thread-events cursor");
  }
  let dirStat;
  try { dirStat = fs.lstatSync(directory); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || !privateModeOk(dirStat.mode)
    || (process.getuid && dirStat.uid !== process.getuid())) {
    throw new Error("Invalid thread journal directory");
  }
  const file = path.join(directory, `${threadId}.json`);
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !privateModeOk(stat.mode)
      || (process.getuid && stat.uid !== process.getuid()) || stat.size > maxJournalBytes) {
      throw new Error("Invalid thread journal file");
    }
    const data = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (!Array.isArray(data) || data.some((event, index) => !record(event) || event.sequence !== index + 1)) {
      throw new Error("Invalid thread journal sequence");
    }
    const events = [];
    for (const event of data) {
      if (event.sequence <= afterSequence) continue;
      if (event.kind === "artifact" && record(event.payload) && typeof event.payload.contentBase64 === "string") {
        const { contentBase64: _stripped, ...safePayload } = event.payload;
        events.push({ ...event, payload: safePayload });
      } else {
        events.push(event);
      }
    }
    return events;
  } finally {
    fs.closeSync(fd);
  }
}
