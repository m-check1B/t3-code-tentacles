import { randomUUID } from "node:crypto";
import { requireFreshProviderContext } from "./fresh-provider-context.mjs";
import { DEFAULT_T3_URL, DEFAULT_TOKEN_FILE, readToken, requireLoopbackUrl, tokenFileUnset } from "./config.mjs";
import { PolicyRefusedError, policyDenialText } from "./managed-policy.mjs";
import { archivedShellToV1, classifySteerRejectionExit, isUnknownTagError, isUnknownTagExit, nativeTurnResult, PATCHED_MESSAGE_METHOD, sanitizeBackgroundSubagentsPayload, shellToV1, T3RpcRejectedError, threadDetailToV1, translateCommand, T3V2UnsupportedError, upstreamMessageStep, V2_PROTOCOL, V2_PROTOCOL_HEADER } from "./t3-v2.mjs";

export const TURN_RESULT_PATH = "/api/orchestration/turn-result";
const MAX_FRESH_PROVIDERS = 32;
const DEFAULT_SHELL_CACHE_TTL_MS = 1_500;
const DEFAULT_REAUTH_COOLDOWN_MS = 30_000;
const MAX_PENDING_TURN_IDENTITIES = 256;

const isPlainRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function awaitWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

function pendingTurnIdentityKey(tuple) {
  if (!isPlainRecord(tuple)) return null;
  if (typeof tuple.threadId !== "string" || !tuple.threadId
    || typeof tuple.messageId !== "string" || !tuple.messageId
    || typeof tuple.turnCommandId !== "string" || !tuple.turnCommandId) {
    return null;
  }
  return `${tuple.threadId}\0${tuple.messageId}\0${tuple.turnCommandId}`;
}

export function requireFullThreadId(threadId) {
  if (typeof threadId !== "string" || threadId.length !== 36 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(threadId)) {
    throw new Error("A full thread UUID is required; short IDs are display-only. Use threadId from tentacles originate or threads[].id from tentacles observe.");
  }
  return threadId;
}

function safeErrorBody(body) {
  // T3 error payloads are not a trusted logging surface: they can echo bearer
  // material or the prompt that caused a rejected command. Keep diagnostics to
  // the status/path and never reflect a server-controlled body.
  void body;
  return "[redacted error body]";
}

export async function readBoundedResponseText(response, maxBytes, label = "T3 response") {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new Error(`${label} exceeds ${maxBytes} bytes`);
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`${label} exceeds ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export async function readBoundedWebSocketData(data, maxBytes, label = "T3 websocket frame") {
  if (typeof data === "string") {
    if (Buffer.byteLength(data, "utf8") > maxBytes) throw new Error(`${label} is too large`);
    return data;
  }
  if (data instanceof Blob) {
    if (data.size > maxBytes) throw new Error(`${label} is too large`);
    return await data.text();
  }
  const buffer = Buffer.isBuffer(data)
    ? data
    : data instanceof ArrayBuffer
      ? Buffer.from(data)
      : ArrayBuffer.isView(data)
        ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        : null;
  if (!buffer) throw new Error(`Unsupported ${label} type`);
  if (buffer.byteLength > maxBytes) throw new Error(`${label} is too large`);
  return buffer.toString("utf8");
}

export const DEFAULT_RESPONSE_MAX_BYTES = 128 * 1024 * 1024;
const MIN_RESPONSE_MAX_BYTES = 1 * 1024 * 1024;
const MAX_RESPONSE_MAX_BYTES = 512 * 1024 * 1024;

function resolveDefaultResponseMaxBytes(raw = process.env.TENTACLES_T3_RESPONSE_MAX_BYTES) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_RESPONSE_MAX_BYTES;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < MIN_RESPONSE_MAX_BYTES || parsed > MAX_RESPONSE_MAX_BYTES) {
    return DEFAULT_RESPONSE_MAX_BYTES;
  }
  return parsed;
}

export class T3Client {
  constructor({
    baseUrl = process.env.T3_URL || DEFAULT_T3_URL,
    token,
    tokenFile = process.env.T3_HERMES_TOKEN_FILE || DEFAULT_TOKEN_FILE,
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    requestTimeoutMs = 15_000,
    responseMaxBytes = resolveDefaultResponseMaxBytes(),
    // 1 | 2 pins the T3 orchestration protocol; auto reads the environment descriptor.
    orchestrationProtocol = process.env.T3_ORCHESTRATION_PROTOCOL || "auto",
    // Optional 401 recovery hook (t3-auth.mjs createAutoReauth); one run at a time, and none
    // within reauthCooldownMs of a failure.
    reauth = null,
    reauthCooldownMs = DEFAULT_REAUTH_COOLDOWN_MS,
    // Short-TTL single-flight cache for lightweight /api/orchestration/shell reads.
    shellCacheTtlMs = DEFAULT_SHELL_CACHE_TTL_MS,
    now = Date.now,
  } = {}) {
    this.baseUrl = requireLoopbackUrl(baseUrl, "T3_URL");
    this.tokenFile = token === undefined ? tokenFile : null;
    // KRA-10852: with a reauth hook, a first run (no or empty token file) defers
    // to one issuance on the first request instead of failing here.
    this.token = token !== undefined ? token : reauth && tokenFileUnset(tokenFile) ? null : readToken(tokenFile);
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.requestTimeoutMs = requestTimeoutMs;
    this.responseMaxBytes = responseMaxBytes;
    this.reauth = reauth;
    this.reauthCooldownMs = reauthCooldownMs;
    this.reauthAttempt = null;
    this.lastReauth = null;
    this.shellCacheTtlMs = Number.isFinite(shellCacheTtlMs) && shellCacheTtlMs >= 0 ? shellCacheTtlMs : DEFAULT_SHELL_CACHE_TTL_MS;
    this.now = typeof now === "function" ? now : Date.now;
    this.shellCache = null;
    this.shellInFlight = null;
    this.shellCacheEpoch = 0;
    this.pendingTurnIdentities = new Map();
    this.boundedThreadUnsupported = false;
    if (!["auto", "1", "2", 1, 2].includes(orchestrationProtocol)) {
      throw new Error("T3_ORCHESTRATION_PROTOCOL must be auto, 1 or 2");
    }
    this.protocolVersion = orchestrationProtocol === "auto" ? null : Number(orchestrationProtocol);
  }

  // KRA-6436: T3 >= v0.1.0 speaks orchestration protocol 2. Older T3 has no
  // version field (or no descriptor) and is protocol 1. Anything else fails closed.
  async protocol({ signal } = {}) {
    if (this.protocolVersion !== null) return this.protocolVersion;
    const response = await this.fetchImpl(`${this.baseUrl}/.well-known/t3/environment`, {
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(this.requestTimeoutMs)]) : AbortSignal.timeout(this.requestTimeoutMs),
    });
    let version = 1;
    if (response.ok) {
      const text = await readBoundedResponseText(response, 1024 * 1024, "T3 environment descriptor");
      let descriptor;
      try { descriptor = JSON.parse(text); } catch { throw new Error("T3 environment descriptor is not JSON"); }
      if (!isPlainRecord(descriptor)) throw new Error("T3 environment descriptor must be an object");
      version = Object.hasOwn(descriptor, "orchestrationProtocolVersion") ? descriptor.orchestrationProtocolVersion : 1;
    } else {
      try { await response.body?.cancel(); } catch { /* status alone decides */ }
      if (response.status !== 404) throw new T3HttpError({ method: "GET", pathname: "/.well-known/t3/environment", status: response.status });
    }
    if (version !== 1 && version !== V2_PROTOCOL) {
      const label = typeof version === "number" ? version : `type ${typeof version}`;
      throw new Error(`T3 orchestration protocol ${label} is not supported by this Tentacles release`);
    }
    this.protocolVersion = version;
    return version;
  }

  // retried: false, "rotated" (operator replaced the token file) or "reauth".
  // Concurrent callers (first run and 401s alike) share one issuance. A failed one answers for
  // reauthCooldownMs; after that, and after a later expiry of an issued bearer, a new one runs.
  // cause: "first-run" (no bearer yet, nothing sent) or "401" (T3 rejected the bearer).
  runReauth(cause) {
    if (this.reauthAttempt) return this.reauthAttempt;
    if (this.lastReauth?.reason && this.now() < this.lastReauth.retryAt) return Promise.resolve(this.lastReauth);
    this.reauthAttempt = Promise.resolve().then(() => this.reauth({ tokenFile: this.tokenFile, cause, accepts: token => this.accepts(token) }))
      .then(result => this.noteReauth(result?.action), error => this.noteReauth(error.action, error.message))
      .finally(() => { this.reauthAttempt = null; });
    return this.reauthAttempt;
  }

  noteReauth(action, reason) {
    this.lastReauth = { action, reason, retryAt: this.now() + this.reauthCooldownMs };
    return this.lastReauth;
  }

  // KRA-10860: does the running T3 accept this bearer? Only a 401 is a rejection;
  // an unreachable or failing T3 cannot judge it, so the issued bearer is kept as before.
  async accepts(token) {
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/orchestration/shell`, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(this.requestTimeoutMs),
        headers: { authorization: `Bearer ${token}`, ...(this.protocolVersion === V2_PROTOCOL ? { [V2_PROTOCOL_HEADER]: "2" } : {}) },
      });
      try { await response.body?.cancel(); } catch { /* the status alone decides */ }
      return response.status !== 401;
    } catch { return true; }
  }

  async request(pathname, { method = "GET", body, signal } = {}, retried = false) {
    if (this.token === null && this.tokenFile) {
      // The operator may have written the file since; read it before an issuance and before failing.
      const adopt = () => { try { this.token = readToken(this.tokenFile); } catch { /* fail closed below */ } };
      adopt();
      const { action, reason } = this.token === null ? await this.runReauth("first-run") : {};
      if (this.token === null) adopt();
      if (this.token === null) throw new T3AuthError({ method, pathname, action, reason: reason ?? "the issued bearer could not be read", missing: this.tokenFile });
    }
    const usedToken = this.token;
    const response = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
      method,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(this.requestTimeoutMs)]) : AbortSignal.timeout(this.requestTimeoutMs),
      headers: {
        authorization: `Bearer ${usedToken}`,
        ...(this.protocolVersion === V2_PROTOCOL ? { [V2_PROTOCOL_HEADER]: "2" } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 401) {
      // An unauthenticated request has not executed. Retry the same command only
      // when the owner-controlled token file was replaced (by an operator or reauth).
      try { await response.body?.cancel(); } catch { /* 401 diagnostics never reflect a body error */ }
      const rotated = () => {
        let current;
        try { current = readToken(this.tokenFile); } catch { /* fail closed below */ }
        if (current && current !== usedToken) this.token = current;
        return current && current !== usedToken;
      };
      if (!retried && this.tokenFile && rotated()) return this.request(pathname, { method, body, signal }, "rotated");
      if (this.reauth && this.tokenFile && (!retried || this.reauthAttempt || this.lastReauth)) {
        // A retried request never issues again; it only reports the last attempt.
        const { action, reason } = retried ? await this.reauthAttempt ?? this.lastReauth : await this.runReauth("401");
        // Safe to retry once even for dispatches: a 401 means T3 rejected the request before acting.
        if (!retried && !reason && rotated()) return this.request(pathname, { method, body, signal }, "reauth");
        const rejected = { rotated: "the replaced bearer in the token file was also rejected", reauth: "a newly issued session was also rejected" }[retried];
        if (retried === "reauth") this.noteReauth(action, rejected);
        // After an operator rotation the replaced bearer is the latest news, even when the shared reauth failed.
        throw new T3AuthError({ method, pathname, action, reason: retried === "rotated" ? rejected : reason ?? rejected });
      }
      throw new T3AuthError({ method, pathname });
    }
    const text = await readBoundedResponseText(response, this.responseMaxBytes);
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!response.ok) {
      throw new T3HttpError({ method, pathname, status: response.status, body: parsed });
    }
    return parsed;
  }

  async shell(options) {
    if (await this.protocol(options) === V2_PROTOCOL) return shellToV1(await this.request("/api/orchestration/shell", options));
    return this.request("/api/orchestration/shell", options);
  }

  invalidateShellCache() {
    this.shellCacheEpoch += 1;
    this.shellCache = null;
    this.shellInFlight = null;
  }

  async cachedShell({ fresh = false, signal } = {}) {
    signal?.throwIfAborted?.();
    if (!fresh && this.shellCache && this.shellCache.expiresAt > this.now()) {
      return this.shellCache.snapshot;
    }
    if (!fresh && this.shellInFlight && this.shellInFlight.epoch === this.shellCacheEpoch) {
      return awaitWithSignal(this.shellInFlight.promise, signal);
    }
    const epoch = this.shellCacheEpoch;
    const store = (snapshot) => {
      if (epoch === this.shellCacheEpoch && this.shellCacheTtlMs > 0 && isPlainRecord(snapshot)) {
        this.shellCache = { snapshot, expiresAt: this.now() + this.shellCacheTtlMs };
      }
      return snapshot;
    };
    if (fresh) {
      return store(await this.shell({ signal }));
    }
    const pending = Promise.resolve()
      .then(() => this.shell())
      .then(store)
      .finally(() => {
        if (this.shellInFlight?.promise === pending) {
          this.shellInFlight = null;
        }
      });
    this.shellInFlight = { epoch, promise: pending };
    return awaitWithSignal(pending, signal);
  }

  async threadShell(threadId, { fresh = false, signal } = {}) {
    if (typeof threadId !== "string" || threadId === "") return null;
    const snapshot = await this.cachedShell({ fresh, signal });
    const threads = Array.isArray(snapshot?.threads) ? snapshot.threads : [];
    return threads.find((entry) => isPlainRecord(entry) && entry.id === threadId) ?? null;
  }

  // Shell snapshot of archived threads. Unlike the active shell, this lives
  // behind the WebSocket RPC surface (orchestration.getArchivedShellSnapshot).
  async archivedShell(options) {
    const archived = await this.rpc("orchestration.getArchivedShellSnapshot", {}, { timeoutMs: 30_000, ...options });
    return this.protocolVersion === V2_PROTOCOL ? archivedShellToV1(archived) : archived;
  }

  // V2 has no full snapshot; its shell is the bounded equivalent.
  async snapshot(options) {
    if (await this.protocol(options) === V2_PROTOCOL) return this.shell(options);
    return this.request("/api/orchestration/snapshot", options);
  }

  async thread(threadId) {
    requireFullThreadId(threadId);
    const pathname = `/api/orchestration/threads/${encodeURIComponent(threadId)}`;
    if (await this.protocol() === V2_PROTOCOL) return threadDetailToV1(await this.request(pathname), threadId);
    return this.request(pathname);
  }

  // Windowed thread read. `turnLimit` bounds returned turns and `beforeCursor`
  // pages backwards through older history.
  threadDetail(threadId, { turnLimit, beforeCursor } = {}) {
    const query = new URLSearchParams();
    if (turnLimit !== undefined) query.set("turnLimit", String(turnLimit));
    if (beforeCursor !== undefined) query.set("beforeCursor", beforeCursor);
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return this.request(`/api/orchestration/threads/${encodeURIComponent(threadId)}${suffix}`);
  }

  // T3 v0.1.15 bounded thread snapshot: fetches only the recent window instead of
  // an unbounded 128 MiB full thread history, with transparent fallback to
  // /api/orchestration/threads/:id when an older T3 returns 404/405 or SPA HTML.
  async threadDetailBounded(threadId, { maxUserTurns, signal } = {}) {
    if (typeof threadId !== "string" || threadId === "") {
      throw new Error("threadId must be a non-empty string");
    }
    const query = new URLSearchParams();
    if (maxUserTurns !== undefined) {
      if (!Number.isInteger(maxUserTurns) || maxUserTurns < 1) {
        throw new Error("maxUserTurns must be a positive integer");
      }
      query.set("maxUserTurns", String(maxUserTurns));
    }
    const encodedId = encodeURIComponent(threadId);
    const fullPath = `/api/orchestration/threads/${encodedId}`;
    if (await this.protocol({ signal }) !== V2_PROTOCOL || this.boundedThreadUnsupported) {
      return this.request(fullPath, { signal });
    }
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    let fellBack = false;
    try {
      const payload = await this.request(`${fullPath}/bounded${suffix}`, { signal });
      if (isPlainRecord(payload) && isPlainRecord(payload.projection)) {
        return payload;
      }
      fellBack = true;
    } catch (error) {
      if (!(error instanceof T3HttpError && [404, 405].includes(error.status))) {
        throw error;
      }
      fellBack = true;
    }
    const fallback = await this.request(fullPath, { signal });
    // Remember /bounded as unsupported only when the same thread exists on the
    // unbounded route (so a genuine thread-not-found 404 never disables /bounded).
    if (fellBack) this.boundedThreadUnsupported = true;
    return fallback;
  }

  // T3 v0.1.15 escape hatch for hung providers when run.interrupt times out.
  async forceStopThread(threadId, { runId, timeoutMs = 15_000, signal } = {}) {
    requireFullThreadId(threadId);
    if (await this.protocol({ signal }) !== V2_PROTOCOL) {
      throw new T3V2UnsupportedError("orchestration.forceStopThread requires T3 orchestration protocol 2");
    }
    const payload = {
      threadId,
      ...(typeof runId === "string" && runId !== "" ? { runId } : {}),
    };
    const result = await this.rpc("orchestration.forceStopThread", payload, { timeoutMs, signal });
    this.invalidateShellCache();
    return result;
  }

  async dispatch(command) {
    if (command?.type === "thread.turn.start" && Object.hasOwn(command, "freshProviderContext")) {
      if (command.freshProviderContext !== true) throw new T3V2UnsupportedError("freshProviderContext must be true when dispatched");
      await requireFreshProviderContext(this, { freshProviderContext: true, instanceId: command.modelSelection?.instanceId });
    }
    if (await this.protocol() !== V2_PROTOCOL) {
      const response = await this.request("/api/orchestration/dispatch", { method: "POST", body: command });
      this.invalidateShellCache();
      return response;
    }
    const readProjection = async (threadId) => {
      // thread.turn.interrupt without turnId only needs the active non-queued run id,
      // which /api/orchestration/shell already exposes without downloading full thread history.
      // thread.session.stop validates runs, turnItems, subagents, providerThreads and
      // runtimeRequests, so it keeps the full thread projection read.
      if (command.type === "thread.turn.interrupt") {
        let shellThread = null;
        try {
          shellThread = await this.threadShell(threadId, { fresh: true });
        } catch (error) {
          if (error instanceof T3AuthError) throw error;
          shellThread = null;
        }
        if (shellThread) {
          const sourceStatus = shellThread.session?.sourceStatus;
          const activeTurnId = shellThread.session?.activeTurnId;
          const activeWithoutId = ["preparing", "starting", "running", "waiting"].includes(sourceStatus) && !activeTurnId;
          if (!activeWithoutId) {
            return {
              thread: shellThread,
              runs: activeTurnId && typeof sourceStatus === "string"
                ? [{ id: activeTurnId, ordinal: 1, status: sourceStatus }]
                : [],
            };
          }
        }
      }
      return (await this.request(`/api/orchestration/threads/${encodeURIComponent(threadId)}`)).projection;
    };
    const steps = await translateCommand(command, { readProjection });
    let result = { sequence: 0, protocol: V2_PROTOCOL, noop: steps.length === 0 };
    for (const step of steps) {
      const beforeSend = step.payload.type === "message.dispatch" && command.runtimeMode !== undefined
        ? async () => {
          let thread = null;
          try {
            thread = await this.threadShell(command.threadId, { fresh: true });
          } catch (error) {
            if (error instanceof T3AuthError) throw error;
            thread = null;
          }
          if (!thread) {
            const detail = await this.request(`/api/orchestration/threads/${encodeURIComponent(command.threadId)}`);
            thread = detail?.projection?.thread ?? null;
          }
          if (thread?.id !== command.threadId
            || thread.runtimeMode !== command.runtimeMode) {
            throw new T3V2UnsupportedError("T3 V2 message refused: runtime mode prerequisite changed or is unproven");
          }
        }
        : undefined;
      const value = await this.sendStep(step, { beforeSend });
      this.invalidateShellCache();
      result = { ...(isPlainRecord(value) && typeof value.sequence === "number" ? { sequence: value.sequence } : { sequence: result.sequence }), protocol: V2_PROTOCOL };
    }
    return result;
  }

  // KRA-10175: send a translated step. Patched T3 v2 keeps its atomic message
  // RPC; upstream answers that tag with "Unknown request tag" (never applied),
  // so the same message goes once through dispatchCommand and the choice is kept.
  async sendStep(step, { beforeSend } = {}) {
    if (step.method !== PATCHED_MESSAGE_METHOD) return this.rpc(step.method, step.payload, { beforeSend });
    if (this.messageDispatch !== "upstream") {
      try {
        const value = await this.rpc(step.method, step.payload, { beforeSend });
        this.messageDispatch = "patched";
        return value;
      } catch (error) {
        if (!isUnknownTagError(error, PATCHED_MESSAGE_METHOD)) throw error;
        this.messageDispatch = "upstream";
      }
    }
    const freshContext = step.payload?.freshProviderContext === true ? (await this.serverCapabilities()).freshContext === true : false;
    const upstream = upstreamMessageStep(step, { freshContext });
    return this.rpc(upstream.method, upstream.payload, { beforeSend });
  }

  async serverConfig(options) {
    return this.rpc("server.getConfig", {}, options);
  }

  async serverCapabilities(options) {
    const capabilities = (await this.serverConfig(options))?.environment?.capabilities;
    return isPlainRecord(capabilities) ? capabilities : {};
  }

  // shortcut: the "patched" branches below serve only patched builds (0.0.42-tplus.*, 0.1.0-jack.*);
  // remove them once the estate runs stock T3 (STOCK-T3-ROLLOUT.md, T3_SUPPORT.legacy in t3-support.mjs).
  // KRA-10175: talkTurnResult/v1 capabilities. A patched T3 answers the GET with
  // a JSON record. Upstream T3 v2 has no such route (its SPA fallback answers
  // HTML, or 404/405); there the record is derived from server.getConfig and
  // the result is read from the thread projection. Protocol 1 keeps the old
  // behaviour exactly, including a 404 error.
  async talkCapabilities({ signal } = {}) {
    let payload;
    try {
      payload = await this.request(TURN_RESULT_PATH, { signal });
    } catch (error) {
      if (!(error instanceof T3HttpError && [404, 405].includes(error.status)) || await this.protocol({ signal }) !== V2_PROTOCOL) throw error;
    }
    if (isPlainRecord(payload)) {
      this.turnResultSource = "patched";
      return payload;
    }
    if (await this.protocol({ signal }) !== V2_PROTOCOL) return payload;
    const config = await this.serverConfig({ signal });
    if (config?.environment?.orchestrationProtocolVersion !== V2_PROTOCOL) return payload;
    this.turnResultSource = "native-v2";
    const providers = (Array.isArray(config.providers) ? config.providers : [])
      .filter((entry) => entry?.enabled === true && entry.installed === true && typeof entry.instanceId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(entry.instanceId))
      .map((entry) => entry.instanceId);
    const unique = [...new Set(providers)].slice(0, MAX_FRESH_PROVIDERS);
    return {
      talkTurnResult: "v1",
      ...(config.environment.capabilities?.freshContext === true && unique.length
        ? { talkFreshProviderContext: "v1", talkFreshProviderContextProviders: unique } : {}),
    };
  }

  rememberPendingTurnIdentity(key, identity) {
    if (!key) return;
    if (this.pendingTurnIdentities.has(key)) this.pendingTurnIdentities.delete(key);
    this.pendingTurnIdentities.set(key, identity);
    while (this.pendingTurnIdentities.size > MAX_PENDING_TURN_IDENTITIES) {
      const oldestKey = this.pendingTurnIdentities.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingTurnIdentities.delete(oldestKey);
    }
  }

  // Exact turn result for { threadId, messageId, turnCommandId }.
  async turnResult(tuple, { signal, bounded = false, maxUserTurns } = {}) {
    if (this.turnResultSource === undefined) {
      try { await this.talkCapabilities({ signal }); } catch { /* the POST below reports the failure */ }
    }
    if (this.turnResultSource !== "native-v2") return this.request(TURN_RESULT_PATH, { method: "POST", body: tuple, signal });
    requireFullThreadId(tuple?.threadId);
    const key = pendingTurnIdentityKey(tuple);
    const known = key ? this.pendingTurnIdentities.get(key) : null;
    if (known) {
      let shellThread = null;
      try {
        shellThread = await this.threadShell(tuple.threadId, { fresh: true, signal });
      } catch (error) {
        if (error instanceof T3AuthError) throw error;
        shellThread = null;
      }
      if (shellThread
        && shellThread.session?.activeTurnId === known.turnId
        && ["running", "starting"].includes(shellThread.session?.status)) {
        const rawShellBg = sanitizeBackgroundSubagentsPayload(shellThread.backgroundSubagents);
        const shellBackgroundSubagents = rawShellBg && rawShellBg.activeCount > 0 && rawShellBg.summary === null
          && known.lastBackgroundSubagents?.activeCount === rawShellBg.activeCount
          && known.lastBackgroundSubagents?.summary
          ? { activeCount: rawShellBg.activeCount, summary: known.lastBackgroundSubagents.summary }
          : rawShellBg;
        return {
          threadId: tuple.threadId,
          messageId: tuple.messageId,
          turnCommandId: tuple.turnCommandId,
          turnId: known.turnId,
          assistantMessageId: null,
          instanceId: known.instanceId,
          model: known.model,
          effort: known.effort,
          state: "pending",
          outputText: null,
          ...(shellBackgroundSubagents ? { backgroundSubagents: shellBackgroundSubagents } : {}),
        };
      }
      this.pendingTurnIdentities.delete(key);
    }
    const detail = bounded
      ? await this.threadDetailBounded(tuple.threadId, { maxUserTurns, signal })
      : await this.request(`/api/orchestration/threads/${encodeURIComponent(tuple.threadId)}`, { signal });
    const result = nativeTurnResult(detail, tuple);
    if (key) {
      if (result.state === "pending" && typeof result.turnId === "string" && result.turnId && result.deliveredAs !== "steer") {
        this.rememberPendingTurnIdentity(key, {
          turnId: result.turnId,
          instanceId: result.instanceId,
          model: result.model,
          effort: result.effort,
          lastBackgroundSubagents: sanitizeBackgroundSubagentsPayload(result.backgroundSubagents),
        });
      } else {
        this.pendingTurnIdentities.delete(key);
      }
    }
    return result;
  }

  async rpc(tag, payload = {}, { timeoutMs = 15_000, beforeSend, signal } = {}) {
    const ticket = await this.request("/api/auth/websocket-ticket", { method: "POST", signal });
    const wsUrl = new URL(this.baseUrl);
    wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
    wsUrl.pathname = "/ws";
    wsUrl.search = "";
    wsUrl.searchParams.set("wsTicket", ticket.ticket);
    if (await this.protocol({ signal }) === V2_PROTOCOL) wsUrl.searchParams.set("orchestrationProtocol", "2");

    signal?.throwIfAborted();
    const id = randomUUID();
    return await new Promise((resolve, reject) => {
      const socket = new this.WebSocketImpl(wsUrl.toString());
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        try {
          socket.close();
        } catch {}
        callback(value);
      };
      const onAbort = () => finish(reject, signal.reason);
      const timer = setTimeout(
        () => finish(reject, new Error(`T3 RPC ${tag} timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );

      signal?.addEventListener("abort", onAbort, { once: true });

      // KRA-6576: once settled the socket is closed. Any later open, message or
      // Ping must not write to it: a throwing send would reject unhandled and
      // exit the pairer process.
      const send = (frame) => {
        if (settled) return;
        try {
          socket.send(JSON.stringify(frame));
        } catch {
          finish(reject, new Error(`T3 RPC ${tag} websocket send failed`));
        }
      };
      socket.addEventListener("open", async () => {
        try {
          // Early refusal after handshake. Atomic message mode enforcement at
          // the server remains required even when this snapshot was full-access.
          if (beforeSend) await beforeSend();
          send({ _tag: "Request", id, tag, payload, headers: [] });
        } catch (error) {
          finish(reject, error);
        }
      });
      socket.addEventListener("message", async (event) => {
        if (settled) return;
        let raw;
        try {
          raw = await readBoundedWebSocketData(event.data, this.responseMaxBytes);
        } catch (error) {
          finish(reject, error);
          return;
        }
        if (settled) return;
        let message;
        try {
          message = JSON.parse(raw);
        } catch {
          return;
        }
        if (message?._tag === "Ping") {
          send({ _tag: "Pong" });
          return;
        }
        if (message?._tag !== "Exit" || message.requestId !== id) return;
        if (message.exit?._tag === "Success") {
          // KRA-8715: remember the policy organization so a later refusal is matched on that exact name.
          if (tag === "server.getConfig") {
            const organization = message.exit.value?.managedPolicy?.organization;
            this.policyOrganization = typeof organization === "string" ? organization : null;
          }
          finish(resolve, message.exit.value);
        } else {
          // KRA-8715: T3's managed-policy sentence is the one part of a refusal that is shown.
          let denial = null;
          try { denial = policyDenialText(JSON.stringify(message.exit ?? null), { organization: this.policyOrganization }); } catch { /* unserializable exit */ }
          finish(reject, denial ? new PolicyRefusedError(denial, { rpcTag: tag }) : new T3RpcRejectedError(tag, safeErrorBody(message.exit), { unknownTag: isUnknownTagExit(message.exit, tag), steerReason: classifySteerRejectionExit(message.exit) }));
        }
      });
      socket.addEventListener("error", () => finish(reject, new Error(`T3 RPC ${tag} websocket failed`)));
      socket.addEventListener("close", () => {
        if (!settled) finish(reject, new Error(`T3 RPC ${tag} websocket closed before a response`));
      });
    });
  }

  // KRA-10176: upstream T3 >= 0.1.8 removed server.getSettings; the same
  // settings ride server.getConfig().settings. Feature detection, not version
  // sniffing: only an exact unknown-tag reply switches the source.
  async getSettings(options) {
    if (this.settingsSource !== "config") {
      try {
        return await this.rpc("server.getSettings", {}, options);
      } catch (error) {
        if (!isUnknownTagError(error, "server.getSettings")) throw error;
        this.settingsSource = "config";
      }
    }
    const settings = (await this.serverConfig(options))?.settings;
    if (!isPlainRecord(settings)) throw new T3V2UnsupportedError("T3 server.getConfig carries no settings");
    return settings;
  }

  updateSettings(patch) {
    return this.rpc("server.updateSettings", { patch });
  }

  refreshProvider(instanceId, { timeoutMs = 30_000, signal, refreshModels = false } = {}) {
    return this.rpc("server.refreshProviders",
      { instanceId, ...(refreshModels ? { refreshModels: true } : {}) }, { timeoutMs, signal });
  }
}

// T3 0.0.34 can leave the compact shell query blocked while the full
// orchestration snapshot and per-thread reads remain healthy. Standard
// T3Client instances always expose snapshot(); the shell fallback preserves
// compatibility with narrow embedders and existing synthetic clients.
export function readOrchestrationSnapshot(client, options) {
  if (typeof client?.snapshot === "function") return client.snapshot(options);
  if (typeof client?.shell === "function") return client.shell(options);
  throw new Error("T3 client does not expose an orchestration snapshot read");
}

export class T3HttpError extends Error {
  constructor({ method, pathname, status, body }) {
    super(`T3 ${method} ${pathname} failed (${status}): ${safeErrorBody(body)}`);
    this.name = "T3HttpError";
    this.status = status;
    this.pathname = pathname;
  }
}

export const T3_REAUTH_ACTION = 'tentacles reauth --t3-bin "$(command -v t3)" --t3-home "$HOME/.t3"';

export class T3AuthError extends T3HttpError {
  // missing: the token file path when no bearer existed yet (KRA-10852); same 401 code so every caller maps it.
  constructor({ method, pathname, action = T3_REAUTH_ACTION, reason, missing = null }) {
    super({ method, pathname, status: 401 });
    this.name = "T3AuthError";
    this.code = "t3_reauth_required";
    this.action = action;
    this.message = `${missing ? `No T3 bearer yet (token file missing or empty: ${missing}).` : "T3 authentication rejected (401); the bearer expired, was revoked, or belongs to another T3 home."}${reason ? ` ${reason[0].toUpperCase()}${reason.slice(1)}.` : ""} Re-authenticate using the colocated T3 CLI: ${this.action}`;
  }
}
