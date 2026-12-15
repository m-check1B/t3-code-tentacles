/**
 * Zero-dependency in-process loopback Streamable-HTTP MCP proxy for Local · Antigravity.
 *
 * Antigravity discovers `.agents/plugins/jack-tools/mcp_config.json` lazily on
 * Turn 1 of an `antigravity acp` session. Pointing `mcp_config.json` at this
 * loopback proxy (`http://127.0.0.1:<port>/mcp/<routeId>` with a per-route
 * local bearer secret) keeps upstream Jack bearer tokens strictly in RAM,
 * works inside packaged Electron Desktop (`runAsNode: false`,
 * `onlyLoadAppFromAsar: true`, zero child processes), and transparently
 * rotates upstream tokens and re-handshakes stateful upstream MCP sessions
 * without restarting the warm `antigravity acp` process.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import path from "node:path";

export const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,100}$/;
export const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const MAX_IN_FLIGHT = 16;
export const MAX_SESSIONS_PER_ROUTE = 64;
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
export const DEFAULT_BODY_TIMEOUT_MS = 15_000;
export const DEFAULT_HEADERS_TIMEOUT_MS = 10_000;
export const DEFAULT_SERVER_REQUEST_TIMEOUT_MS = 30_000;

const ROUTE_PATH_RE = /^\/mcp\/([A-Za-z0-9_-]{16,128})$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
// RFC 9110 field-name token characters (tchar).
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// Reject ASCII control characters (CR, LF, NUL, DEL) and non-ByteString chars (> 0xff)
// so `new Headers().set()` can never throw at forward time.
const HEADER_VALUE_FORBIDDEN_RE = /[\u0000-\u001f\u007f\u0100-\uffff]/;
const MAX_HEADER_BYTES = 16 * 1024;
const FORBIDDEN_UPSTREAM_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "upgrade",
]);
const DUMMY_SECRET_DIGEST = createHash("sha256").update("tentacles-antigravity-mcp-proxy-dummy").digest();

class PayloadTooLargeError extends Error {
  constructor() {
    super("Payload Too Large");
    this.name = "PayloadTooLargeError";
  }
}

class RequestTimeoutError extends Error {
  constructor() {
    super("Request Timeout");
    this.name = "RequestTimeoutError";
  }
}

class ResponseTooLargeError extends Error {
  constructor() {
    super("Upstream MCP response exceeded size limit");
    this.name = "ResponseTooLargeError";
  }
}

class UpstreamHttpError extends Error {
  constructor(status) {
    super(`Upstream MCP HTTP ${status}`);
    this.name = "UpstreamHttpError";
    this.status = status;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256Buffer(value) {
  return createHash("sha256").update(value).digest();
}

function configFingerprint(url, headers) {
  const sortedHeaders = Object.keys(headers).sort().map((key) => [key, headers[key]]);
  return createHash("sha256").update(JSON.stringify([url, sortedHeaders])).digest("hex");
}

function hasRequestId(message) {
  return isPlainObject(message) && Object.hasOwn(message, "id") && message.id !== undefined;
}

function isAllowedServerUrl(value, { allowLoopbackHttp = false } = {}) {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return false;
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === "https:") return true;
    return allowLoopbackHttp === true && parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

function sanitizeHeaders(raw) {
  const headers = {};
  if (raw === undefined) return headers;

  let entries;
  if (Array.isArray(raw)) {
    entries = [];
    for (const item of raw) {
      if (!isPlainObject(item)) return null;
      const keys = Object.keys(item);
      if (keys.length !== 2 || !Object.hasOwn(item, "name") || !Object.hasOwn(item, "value")) return null;
      entries.push([item.name, item.value]);
    }
  } else if (isPlainObject(raw)) {
    entries = Object.entries(raw);
  } else {
    return null;
  }

  const seenLower = new Set();
  let totalBytes = 0;
  for (const [key, value] of entries) {
    if (typeof key !== "string" || !HEADER_NAME_RE.test(key)) return null;
    const lower = key.toLowerCase();
    if (FORBIDDEN_UPSTREAM_HEADERS.has(lower) || seenLower.has(lower)) return null;
    if (typeof value !== "string" || HEADER_VALUE_FORBIDDEN_RE.test(value)) return null;
    const entryBytes = Buffer.byteLength(key, "utf8") + Buffer.byteLength(value, "utf8");
    totalBytes += entryBytes;
    if (entryBytes > MAX_HEADER_BYTES || totalBytes > MAX_HEADER_BYTES) return null;
    seenLower.add(lower);
    headers[key] = value;
  }
  return headers;
}

function sanitizeContentType(raw) {
  const lower = String(raw ?? "").toLowerCase();
  if (lower.includes("text/event-stream")) return "text/event-stream";
  return "application/json";
}

function isSuccessfulToolsListResponse(contentType, responseBody) {
  const text = Buffer.isBuffer(responseBody) ? responseBody.toString("utf8") : String(responseBody ?? "");
  if (contentType === "text/event-stream") {
    let sawResult = false;
    let sawError = false;
    let dataLines = [];
    const flushEvent = () => {
      if (dataLines.length === 0) return;
      const payload = dataLines.join("\n").trim();
      dataLines = [];
      if (!payload || payload === "[DONE]") return;
      try {
        const parsed = JSON.parse(payload);
        if (isPlainObject(parsed)) {
          if (Object.hasOwn(parsed, "error") && parsed.error != null) sawError = true;
          else if (Object.hasOwn(parsed, "result")) sawResult = true;
        }
      } catch {}
    };
    for (const rawLine of text.split(/\r?\n/)) {
      if (rawLine === "") {
        flushEvent();
      } else if (rawLine.startsWith("data:")) {
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    flushEvent();
    return sawResult && !sawError;
  }
  try {
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed)) return false;
    if (Object.hasOwn(parsed, "error") && parsed.error != null) return false;
    return Object.hasOwn(parsed, "result");
  } catch {
    return false;
  }
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  try {
    res.writeHead(statusCode, {
      "Content-Type": "application/json",
      "Content-Length": String(body.byteLength),
      ...extraHeaders,
    });
    res.end(body);
  } catch {}
}

function sendBuffer(res, statusCode, contentType, body, extraHeaders = {}, onSent = null) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.writeHead(statusCode, {
      "Content-Type": contentType,
      "Content-Length": String(body.byteLength),
      ...extraHeaders,
    });
    res.end(body);
  } catch {
    return;
  }
  if (!res.destroyed && typeof onSent === "function") {
    try { onSent(); } catch {}
  }
}

function sendEmpty(res, statusCode, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.writeHead(statusCode, {
      "Content-Length": "0",
      ...extraHeaders,
    });
    res.end();
  } catch {}
}

async function readRequestBody(req, maxBytes, bodyTimeoutMs) {
  const rawLength = req.headers["content-length"];
  if (rawLength !== undefined) {
    const parsedLength = Number(rawLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      req.pause();
      throw new PayloadTooLargeError();
    }
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onClose);
    };

    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        req.pause();
        fail(new PayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, total).toString("utf8"));
    };

    const onError = (error) => fail(error);
    const onAborted = () => fail(new Error("Request aborted"));
    const onClose = () => {
      if (!req.complete) fail(new Error("Request closed prematurely"));
    };

    if (Number.isFinite(bodyTimeoutMs) && bodyTimeoutMs > 0) {
      timer = setTimeout(() => {
        req.pause();
        fail(new RequestTimeoutError());
      }, bodyTimeoutMs);
      timer.unref?.();
    }

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
  });
}

async function drainBody(response) {
  try {
    if (response?.body?.cancel) await response.body.cancel();
    else if (typeof response?.arrayBuffer === "function") await response.arrayBuffer();
    else if (typeof response?.text === "function") await response.text();
  } catch {}
}

async function readBoundedBuffer(response, maxBytes) {
  const rawLength = response?.headers?.get?.("content-length");
  if (rawLength !== null && rawLength !== undefined && rawLength !== "") {
    const parsedLength = Number(rawLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await drainBody(response);
      throw new ResponseTooLargeError();
    }
  }
  if (response?.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        total += buf.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw new ResponseTooLargeError();
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock?.(); } catch {}
    }
    return Buffer.concat(chunks, total);
  }
  if (typeof response?.arrayBuffer === "function") {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new ResponseTooLargeError();
    return buf;
  }
  const text = await response.text();
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength > maxBytes) throw new ResponseTooLargeError();
  return buf;
}

function snapshotRoute(route, expectedGeneration = null) {
  if (!route || !route.active || route.revoked || !route.url || !route.headers || !route.configHash) return null;
  if (expectedGeneration !== null && route.generation !== expectedGeneration) return null;
  return {
    url: route.url,
    headers: route.headers,
    configHash: route.configHash,
    generation: route.generation,
  };
}

function runSessionSerialized(session, task) {
  const run = session.sessionGate.catch(() => {}).then(task);
  session.sessionGate = run.catch(() => {});
  return run;
}

function clearRouteState(route) {
  route.active = false;
  route.revoked = true;
  route.url = null;
  route.headers = null;
  route.configHash = null;
  route.lastDiscoveryAt = null;
  route.lastDiscoveryGeneration = null;
  route.lastDiscoveryMethod = null;
  route.lastToolsListAt = null;
  route.lastToolsListGeneration = null;
  route.toolsListCount = 0;
  for (const session of route.sessions.values()) {
    session.deleted = true;
    session.upstreamSid = null;
  }
  route.sessions.clear();
  try { route.turnAbortController?.abort(new Error("Route revoked")); } catch {}
  try { route.abortController?.abort(new Error("Route revoked")); } catch {}
}

export class AntigravityMcpProxy {
  constructor({
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    bodyTimeoutMs = DEFAULT_BODY_TIMEOUT_MS,
    headersTimeoutMs = DEFAULT_HEADERS_TIMEOUT_MS,
    serverRequestTimeoutMs = DEFAULT_SERVER_REQUEST_TIMEOUT_MS,
    allowLoopbackHttp = false,
    maxRequestBytes = MAX_REQUEST_BYTES,
    maxResponseBytes = MAX_RESPONSE_BYTES,
    maxInFlight = MAX_IN_FLIGHT,
    maxSessionsPerRoute = MAX_SESSIONS_PER_ROUTE,
    now = Date.now,
  } = {}) {
    this._fetchImpl = fetchImpl;
    this._timeoutMs = timeoutMs;
    this._bodyTimeoutMs = bodyTimeoutMs;
    this._headersTimeoutMs = headersTimeoutMs;
    this._serverRequestTimeoutMs = serverRequestTimeoutMs;
    this._allowLoopbackHttp = allowLoopbackHttp === true;
    this._maxRequestBytes = maxRequestBytes;
    this._maxResponseBytes = maxResponseBytes;
    this._maxInFlight = maxInFlight;
    this._maxSessionsPerRoute = maxSessionsPerRoute;
    this._now = now;
    this._server = null;
    this._port = null;
    this._startPromise = null;
    this._generation = 0;
    this._nextWorkspaceGeneration = 0;
    this._routesById = new Map();
    this._workspaceRoutes = new Map();
    this._workspaceStates = new Map();
    this._discoveryWaiters = new Set();
  }

  get port() {
    return this._port;
  }

  async ensureStarted() {
    if (this._server && this._port !== null) {
      return { port: this._port };
    }
    if (this._startPromise) {
      return this._startPromise;
    }
    const generation = this._generation;
    this._startPromise = new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this._handleRequest(req, res);
      });
      server.headersTimeout = this._headersTimeoutMs;
      server.requestTimeout = this._serverRequestTimeoutMs;
      const onError = (error) => {
        server.off("listening", onListening);
        if (this._generation === generation) {
          this._startPromise = null;
        }
        if (this._server === server) {
          this._server = null;
          this._port = null;
        }
        try { server.close(); } catch {}
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        if (this._generation !== generation) {
          try { server.closeAllConnections?.(); } catch {}
          try { server.close(); } catch {}
          reject(new Error("Antigravity MCP proxy closed while starting"));
          return;
        }
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : null;
        if (!Number.isInteger(port) || port <= 0) {
          this._startPromise = null;
          try { server.close(); } catch {}
          reject(new Error("Antigravity MCP proxy failed to bind loopback port"));
          return;
        }
        server.unref();
        this._server = server;
        this._port = port;
        this._startPromise = null;
        resolve({ port });
      };
      server.once("error", onError);
      server.once("listening", onListening);
      try {
        server.listen(0, "127.0.0.1");
      } catch (error) {
        onError(error);
      }
    });
    return this._startPromise;
  }

  async close() {
    this._generation += 1;
    for (const waiter of [...this._discoveryWaiters]) {
      waiter.finish(false);
    }
    for (const state of this._workspaceStates.values()) {
      state.revoked = true;
      try { state.abortController.abort(new Error("Proxy closed")); } catch {}
    }
    this._workspaceStates.clear();
    for (const route of this._routesById.values()) {
      clearRouteState(route);
    }
    this._routesById.clear();
    this._workspaceRoutes.clear();

    const server = this._server;
    this._server = null;
    this._port = null;
    this._startPromise = null;
    if (!server) return;
    try { server.closeAllConnections?.(); } catch {}
    await new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  _formatEntry(route) {
    return {
      serverUrl: `http://127.0.0.1:${this._port}/mcp/${route.routeId}`,
      headers: { Authorization: `Bearer ${route.localSecret}` },
    };
  }

  setWorkspaceServers(workspace, servers) {
    if (!this._server || this._port === null) {
      throw new Error("Antigravity MCP proxy is not started");
    }
    if (typeof workspace !== "string" || !workspace.trim()) {
      throw new Error("Invalid workspace");
    }
    if (!Array.isArray(servers)) {
      throw new Error("Invalid MCP servers list");
    }

    const validated = [];
    const seenNames = new Set();
    for (const server of servers) {
      if (!isPlainObject(server)) throw new Error("Invalid MCP server entry");
      if (typeof server.name !== "string" || !SERVER_NAME_RE.test(server.name)) {
        throw new Error("Invalid MCP server name");
      }
      if (seenNames.has(server.name)) {
        throw new Error("Duplicate MCP server name");
      }
      if (!isAllowedServerUrl(server.url, { allowLoopbackHttp: this._allowLoopbackHttp })) {
        throw new Error("Disallowed MCP server URL");
      }
      const headers = sanitizeHeaders(server.headers);
      if (headers === null) {
        throw new Error("Invalid MCP server headers");
      }
      seenNames.add(server.name);
      validated.push({
        name: server.name,
        url: server.url,
        headers,
        configHash: configFingerprint(server.url, headers),
      });
    }

    const wsKey = path.resolve(workspace);
    if (validated.length === 0) {
      this.clearWorkspace(workspace);
      return {};
    }

    let wsMap = this._workspaceRoutes.get(wsKey);
    if (!wsMap) {
      wsMap = new Map();
      this._workspaceRoutes.set(wsKey, wsMap);
    }

    // P0-6: Advance workspace turn generation monotonically and abort any prior
    // active turn generation so delayed/in-flight Turn A requests cannot overlap
    // with or inherit Turn B's credentials.
    const prevState = this._workspaceStates.get(wsKey) ?? null;
    const generation = ++this._nextWorkspaceGeneration;
    const turnAbortController = new AbortController();
    this._workspaceStates.set(wsKey, {
      generation,
      revoked: false,
      abortController: turnAbortController,
    });
    if (prevState) {
      prevState.revoked = true;
      try { prevState.abortController.abort(new Error("Superseded by newer turn generation")); } catch {}
    }

    // Revoke any previously registered routes for this workspace that are no longer in `servers`.
    for (const [existingName, existingRoute] of [...wsMap.entries()]) {
      if (!seenNames.has(existingName)) {
        clearRouteState(existingRoute);
        this._routesById.delete(existingRoute.routeId);
        wsMap.delete(existingName);
      }
    }

    const entries = {};
    for (const item of validated) {
      let route = wsMap.get(item.name);
      if (route) {
        route.url = item.url;
        route.headers = item.headers;
        route.configHash = item.configHash;
        route.active = true;
        route.revoked = false;
        route.generation = generation;
        route.turnAbortController = turnAbortController;
      } else {
        const routeId = randomBytes(18).toString("base64url");
        const localSecret = randomBytes(32).toString("base64url");
        route = {
          workspaceKey: wsKey,
          serverName: item.name,
          routeId,
          localSecret,
          secretDigest: sha256Buffer(localSecret),
          url: item.url,
          headers: item.headers,
          configHash: item.configHash,
          generation,
          revoked: false,
          turnAbortController,
          sessions: new Map(),
          inFlight: 0,
          active: true,
          abortController: new AbortController(),
          lastDiscoveryAt: null,
          lastDiscoveryGeneration: null,
          lastDiscoveryMethod: null,
          discoveryCount: 0,
          lastToolsListAt: null,
          lastToolsListGeneration: null,
          toolsListCount: 0,
        };
        wsMap.set(item.name, route);
        this._routesById.set(routeId, route);
      }
      entries[item.name] = this._formatEntry(route);
    }

    if (wsMap.size === 0) {
      this._workspaceRoutes.delete(wsKey);
    }
    return entries;
  }

  generationFor(workspace) {
    if (typeof workspace !== "string" || !workspace.trim()) return null;
    const state = this._workspaceStates.get(path.resolve(workspace));
    if (!state || state.revoked) return null;
    return state.generation;
  }

  revokeGeneration(workspace, generation = null) {
    if (typeof workspace !== "string" || !workspace.trim()) return false;
    const wsKey = path.resolve(workspace);
    const state = this._workspaceStates.get(wsKey);
    if (!state) return false;
    if (generation !== null && state.generation !== generation) return false;
    state.revoked = true;
    const wsMap = this._workspaceRoutes.get(wsKey);
    if (wsMap) {
      for (const route of wsMap.values()) {
        route.revoked = true;
        route.url = null;
        route.headers = null;
        route.configHash = null;
      }
    }
    try { state.abortController.abort(new Error("Turn generation revoked")); } catch {}
    for (const waiter of [...this._discoveryWaiters]) {
      if (waiter.wsKey === wsKey && (waiter.minGeneration === null || waiter.minGeneration <= state.generation)) {
        waiter.finish(false);
      }
    }
    return true;
  }

  clearTurn(workspace, generation = null) {
    return this.revokeGeneration(workspace, generation);
  }

  _matchesDiscovery(route, { minGeneration = null, requireToolsList = false } = {}) {
    if (!route || !route.active) return false;
    if (requireToolsList) {
      if (route.lastToolsListAt === null) return false;
      if (minGeneration !== null && (route.lastToolsListGeneration === null || route.lastToolsListGeneration < minGeneration)) {
        return false;
      }
      return true;
    }
    if (route.lastDiscoveryAt === null) return false;
    if (minGeneration !== null && (route.lastDiscoveryGeneration === null || route.lastDiscoveryGeneration < minGeneration)) {
      return false;
    }
    return true;
  }

  hasObservedDiscovery(workspace, { serverName = "jack", serverNames = null, minGeneration = null, requireToolsList = false } = {}) {
    if (typeof workspace !== "string" || !workspace.trim()) return false;
    const wsMap = this._workspaceRoutes.get(path.resolve(workspace));
    if (!wsMap) return false;
    const matchOpts = { minGeneration, requireToolsList: requireToolsList === true };
    if (Array.isArray(serverNames) && serverNames.length > 0) {
      return serverNames.every((name) => this._matchesDiscovery(wsMap.get(name), matchOpts));
    }
    return this._matchesDiscovery(wsMap.get(serverName), matchOpts);
  }

  hasObservedToolsList(workspace, { serverName = "jack", serverNames = null, minGeneration = null } = {}) {
    return this.hasObservedDiscovery(workspace, { serverName, serverNames, minGeneration, requireToolsList: true });
  }

  lastDiscoveryAt(workspace, { serverName = "jack" } = {}) {
    if (typeof workspace !== "string" || !workspace.trim()) return null;
    const route = this._workspaceRoutes.get(path.resolve(workspace))?.get(serverName);
    if (!route || !route.active) return null;
    return route.lastDiscoveryAt;
  }

  lastToolsListAt(workspace, { serverName = "jack" } = {}) {
    if (typeof workspace !== "string" || !workspace.trim()) return null;
    const route = this._workspaceRoutes.get(path.resolve(workspace))?.get(serverName);
    if (!route || !route.active) return null;
    return route.lastToolsListAt;
  }

  toolsListAgeMs(workspace, { serverName = "jack" } = {}) {
    const listedAt = this.lastToolsListAt(workspace, { serverName });
    if (listedAt === null) return null;
    return Math.max(0, this._now() - listedAt);
  }

  waitForDiscovery(workspace, { serverName = "jack", minGeneration = null, requireToolsList = false, timeoutMs = 4_000, signal = null } = {}) {
    const needsToolsList = requireToolsList === true;
    if (this.hasObservedDiscovery(workspace, { serverName, minGeneration, requireToolsList: needsToolsList })) {
      return Promise.resolve(true);
    }
    if (typeof workspace !== "string" || !workspace.trim() || signal?.aborted || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return Promise.resolve(false);
    }
    const wsKey = path.resolve(workspace);
    const state = this._workspaceStates.get(wsKey);
    if (!state || state.revoked) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const onAbort = () => finish(false);
      const finish = (observed) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        signal?.removeEventListener("abort", onAbort);
        this._discoveryWaiters.delete(waiter);
        resolve(observed);
      };
      const waiter = { wsKey, serverName, minGeneration, requireToolsList: needsToolsList, finish };
      this._discoveryWaiters.add(waiter);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
    });
  }

  waitForToolsList(workspace, { serverName = "jack", minGeneration = null, timeoutMs = 4_000, signal = null } = {}) {
    return this.waitForDiscovery(workspace, { serverName, minGeneration, requireToolsList: true, timeoutMs, signal });
  }

  _recordDiscovery(route, method, generation) {
    if (!route || !route.active || route.revoked || route.generation !== generation) return;
    const at = this._now();
    route.lastDiscoveryAt = at;
    route.lastDiscoveryGeneration = generation;
    route.lastDiscoveryMethod = method;
    route.discoveryCount += 1;
    const isToolsList = method === "tools/list";
    if (isToolsList) {
      route.lastToolsListAt = at;
      route.lastToolsListGeneration = generation;
      route.toolsListCount += 1;
    }
    for (const waiter of [...this._discoveryWaiters]) {
      if (waiter.wsKey === route.workspaceKey
        && waiter.serverName === route.serverName
        && (!waiter.requireToolsList || isToolsList)
        && (waiter.minGeneration === null || generation >= waiter.minGeneration)) {
        waiter.finish(true);
      }
    }
  }

  entryFor(workspace, serverName) {
    if (!this._server || this._port === null) return null;
    if (typeof workspace !== "string" || !workspace.trim()) return null;
    if (typeof serverName !== "string" || !SERVER_NAME_RE.test(serverName)) return null;
    const route = this._workspaceRoutes.get(path.resolve(workspace))?.get(serverName);
    if (!route || !route.active) return null;
    return this._formatEntry(route);
  }

  clearWorkspace(workspace) {
    if (typeof workspace !== "string" || !workspace.trim()) return;
    const wsKey = path.resolve(workspace);
    const state = this._workspaceStates.get(wsKey);
    if (state) {
      state.revoked = true;
      try { state.abortController.abort(new Error("Workspace cleared")); } catch {}
      this._workspaceStates.delete(wsKey);
    }
    for (const waiter of [...this._discoveryWaiters]) {
      if (waiter.wsKey === wsKey) waiter.finish(false);
    }
    const wsMap = this._workspaceRoutes.get(wsKey);
    if (!wsMap) return;
    for (const route of wsMap.values()) {
      clearRouteState(route);
      this._routesById.delete(route.routeId);
    }
    this._workspaceRoutes.delete(wsKey);
  }

  async _postUpstream({ route, url, headers, body, currentSessionId, turnSignal = null }) {
    const requestHeaders = new Headers();
    for (const [key, value] of Object.entries(headers)) {
      requestHeaders.set(key, value);
    }
    // Proxy-owned headers always win case-insensitively.
    requestHeaders.set("Content-Type", "application/json");
    requestHeaders.set("Accept", "application/json, text/event-stream");
    if (currentSessionId) requestHeaders.set("Mcp-Session-Id", currentSessionId);
    else requestHeaders.delete("Mcp-Session-Id");
    const timeoutSignal = AbortSignal.timeout(this._timeoutMs);
    const signals = [timeoutSignal];
    if (route?.abortController?.signal) signals.push(route.abortController.signal);
    if (turnSignal) signals.push(turnSignal);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : timeoutSignal;
    return this._fetchImpl(url, {
      method: "POST",
      headers: requestHeaders,
      body,
      redirect: "error",
      signal,
    });
  }

  async _reinitializeUpstreamSession(route, session, upstream, { expectedGeneration, turnSignal = null } = {}) {
    if (session.deleted) return;
    if (!snapshotRoute(route, expectedGeneration)) return;
    const initBody = JSON.stringify({
      jsonrpc: "2.0",
      id: "__tentacles_proxy_reinit__",
      method: "initialize",
      params: session.initParams,
    });
    let initResponse;
    try {
      initResponse = await this._postUpstream({
        route,
        url: upstream.url,
        headers: upstream.headers,
        body: initBody,
        currentSessionId: null,
        turnSignal,
      });
    } catch (error) {
      session.upstreamSid = null;
      session.upstreamConfigHash = null;
      throw error;
    }
    const nextUpstreamSid = initResponse?.headers?.get?.("mcp-session-id")?.trim() || null;
    await drainBody(initResponse);
    if (!initResponse.ok) {
      session.upstreamSid = null;
      session.upstreamConfigHash = null;
      throw new UpstreamHttpError(initResponse.status);
    }
    if (session.deleted || !route.active || route.revoked || route.generation !== expectedGeneration || route.configHash !== upstream.configHash) {
      return;
    }
    if (nextUpstreamSid) {
      try {
        const notifResponse = await this._postUpstream({
          route,
          url: upstream.url,
          headers: upstream.headers,
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
          currentSessionId: nextUpstreamSid,
          turnSignal,
        });
        await drainBody(notifResponse);
      } catch {
        // Best-effort initialized notification; keep session usable.
      }
    }
    if (session.deleted || !route.active || route.revoked || route.generation !== expectedGeneration || route.configHash !== upstream.configHash) {
      return;
    }
    session.upstreamSid = nextUpstreamSid;
    session.upstreamConfigHash = upstream.configHash;
  }

  async _ensureSessionFresh(route, session, { forceForSid = null, expectedGeneration, turnSignal = null } = {}) {
    await runSessionSerialized(session, async () => {
      if (session.deleted) return;
      const latest = snapshotRoute(route, expectedGeneration);
      if (!latest) return;
      const needsForce = forceForSid !== null
        && session.upstreamConfigHash === latest.configHash
        && session.upstreamSid === forceForSid;
      const needsSync = session.upstreamConfigHash !== latest.configHash;
      if (!needsForce && !needsSync) return;
      session.upstreamSid = null;
      session.upstreamConfigHash = null;
      await this._reinitializeUpstreamSession(route, session, latest, { expectedGeneration, turnSignal });
    });
  }

  async _handleRequest(req, res) {
    try {
      // 1. Strict Host header check (blocks DNS rebinding).
      const expectedHost = `127.0.0.1:${this._port}`;
      if (req.headers.host !== expectedHost) {
        return sendJson(res, 403, { error: "Forbidden" });
      }
      // 2. Reject any Origin header (blocks browser CSRF).
      if (req.headers.origin !== undefined) {
        return sendJson(res, 403, { error: "Forbidden" });
      }
      // 3. Strict path matching.
      const match = typeof req.url === "string" ? ROUTE_PATH_RE.exec(req.url) : null;
      if (!match) {
        return sendJson(res, 404, { error: "Not Found" });
      }
      const routeId = match[1];
      const route = this._routesById.get(routeId);

      // 4. Constant-time Bearer token check via SHA-256 digests.
      const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
      const hasBearer = authHeader.startsWith("Bearer ");
      const token = hasBearer ? authHeader.slice(7) : "";
      const providedDigest = sha256Buffer(token);
      const expectedDigest = route ? route.secretDigest : DUMMY_SECRET_DIGEST;
      const secretOk = timingSafeEqual(providedDigest, expectedDigest);
      if (!route || !route.active || route.revoked || !hasBearer || token.length === 0 || !secretOk) {
        return sendJson(res, 401, { error: "Unauthorized" }, { "WWW-Authenticate": "Bearer" });
      }

      // P0-6: Pin the incoming HTTP request to the route's generation at arrival.
      const requestGeneration = route.generation;
      const turnSignal = route.turnAbortController?.signal ?? null;

      // 5. HTTP method handling.
      if (req.method === "GET") {
        return sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST, DELETE" });
      }
      if (req.method === "DELETE") {
        const localSid = typeof req.headers["mcp-session-id"] === "string"
          ? req.headers["mcp-session-id"].trim()
          : "";
        if (localSid) {
          const session = route.sessions.get(localSid);
          if (session) {
            session.deleted = true;
            session.upstreamSid = null;
            route.sessions.delete(localSid);
          }
        }
        return sendEmpty(res, 204);
      }
      if (req.method !== "POST") {
        return sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST, DELETE" });
      }

      // 6. Per-route concurrency cap.
      if (route.inFlight >= this._maxInFlight) {
        return sendJson(res, 429, { error: "Too Many Requests" });
      }
      route.inFlight += 1;
      try {
        await this._handlePost(req, res, route, requestGeneration, turnSignal);
      } finally {
        route.inFlight -= 1;
      }
    } catch {
      sendJson(res, 500, { error: "Internal Server Error" });
    }
  }

  async _handlePost(req, res, route, requestGeneration, turnSignal) {
    const sendCloseError = (statusCode, errorText) => {
      if (!res.writableEnded && !res.destroyed) {
        const body = Buffer.from(JSON.stringify({ error: errorText }), "utf8");
        try {
          res.writeHead(statusCode, {
            "Content-Type": "application/json",
            "Content-Length": String(body.byteLength),
            Connection: "close",
          });
          res.end(body, () => {
            try { req.destroy(); } catch {}
          });
        } catch {
          try { req.destroy(); } catch {}
        }
      }
    };

    let rawBody;
    try {
      rawBody = await readRequestBody(req, this._maxRequestBytes, this._bodyTimeoutMs);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        sendCloseError(413, "Payload Too Large");
        return;
      }
      if (error instanceof RequestTimeoutError) {
        sendCloseError(408, "Request Timeout");
        return;
      }
      return sendJson(res, 400, { error: "Bad Request" });
    }

    let message;
    try {
      message = JSON.parse(rawBody);
    } catch {
      return sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    if (!isPlainObject(message)) {
      return sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    }

    const isRequest = hasRequestId(message);
    const errorId = isRequest ? message.id : null;
    const isInitialize = message.method === "initialize";
    const isToolsList = message.method === "tools/list";
    const rawLocalSid = req.headers["mcp-session-id"];
    const localSid = typeof rawLocalSid === "string" && rawLocalSid.trim() ? rawLocalSid.trim() : null;

    const sendUnauthorized = () => sendJson(res, 401, { error: "Unauthorized" }, { "WWW-Authenticate": "Bearer" });
    const sendGenerationRejected = () => {
      if (!route.active || route.revoked) return sendUnauthorized();
      return sendJson(res, 409, {
        jsonrpc: "2.0",
        id: errorId,
        error: { code: -32001, message: "MCP turn generation superseded" },
      });
    };
    const isSameGeneration = () => route.active && !route.revoked && route.generation === requestGeneration;

    const sendUpstreamFailure = (error, sessionHeader) => {
      if (!isSameGeneration()) return sendGenerationRejected();
      const extra = sessionHeader ? { "Mcp-Session-Id": sessionHeader } : {};
      let safeMessage = "Upstream MCP request failed";
      if (error instanceof ResponseTooLargeError) {
        safeMessage = "Upstream MCP response exceeded size limit";
      } else if (error instanceof UpstreamHttpError) {
        safeMessage = `Upstream MCP HTTP ${error.status}`;
      } else if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        safeMessage = "Upstream MCP request timed out";
      }
      return sendJson(res, 502, {
        jsonrpc: "2.0",
        id: errorId,
        error: { code: -32000, message: safeMessage },
      }, extra);
    };

    // Case 1: initialize — forward without Mcp-Session-Id and allocate opaque localSid on 2xx.
    if (isInitialize) {
      const upstream = snapshotRoute(route, requestGeneration);
      if (!upstream) return sendGenerationRejected();
      let response;
      try {
        response = await this._postUpstream({
          route,
          url: upstream.url,
          headers: upstream.headers,
          body: rawBody,
          currentSessionId: null,
          turnSignal,
        });
      } catch (error) {
        return sendUpstreamFailure(error, null);
      }

      if (!response.ok) {
        await drainBody(response);
        if (!isSameGeneration()) return sendGenerationRejected();
        return sendJson(res, response.status, {
          jsonrpc: "2.0",
          id: errorId,
          error: { code: -32000, message: `Upstream MCP HTTP ${response.status}` },
        });
      }

      let responseBody;
      try {
        responseBody = await readBoundedBuffer(response, this._maxResponseBytes);
      } catch (error) {
        return sendUpstreamFailure(error, null);
      }

      if (!isSameGeneration()) return sendGenerationRejected();

      const upstreamSid = response?.headers?.get?.("mcp-session-id")?.trim() || null;
      const newLocalSid = randomBytes(24).toString("base64url");
      while (route.sessions.size >= this._maxSessionsPerRoute) {
        const oldest = route.sessions.keys().next().value;
        if (oldest === undefined) break;
        const evicted = route.sessions.get(oldest);
        if (evicted) evicted.deleted = true;
        route.sessions.delete(oldest);
      }
      route.sessions.set(newLocalSid, {
        initParams: isPlainObject(message.params) ? structuredClone(message.params) : {},
        upstreamSid,
        upstreamConfigHash: upstream.configHash,
        sessionGate: Promise.resolve(),
        deleted: false,
      });

      return sendBuffer(
        res,
        response.status,
        sanitizeContentType(response.headers?.get?.("content-type")),
        responseBody,
        { "Mcp-Session-Id": newLocalSid },
        () => {
          if (isSameGeneration()) this._recordDiscovery(route, "initialize", requestGeneration);
        },
      );
    }

    // Case 2: Non-initialize without localSid (e.g. `server/discover`) — forward statelessly.
    if (!localSid) {
      const upstream = snapshotRoute(route, requestGeneration);
      if (!upstream) return sendGenerationRejected();
      let response;
      try {
        response = await this._postUpstream({
          route,
          url: upstream.url,
          headers: upstream.headers,
          body: rawBody,
          currentSessionId: null,
          turnSignal,
        });
      } catch (error) {
        return sendUpstreamFailure(error, null);
      }

      if (response.status === 202 || response.status === 204) {
        await drainBody(response);
        if (!isSameGeneration()) return sendGenerationRejected();
        return sendEmpty(res, response.status);
      }
      if (!response.ok) {
        await drainBody(response);
        if (!isSameGeneration()) return sendGenerationRejected();
        return sendJson(res, response.status, {
          jsonrpc: "2.0",
          id: errorId,
          error: { code: -32000, message: `Upstream MCP HTTP ${response.status}` },
        });
      }

      let responseBody;
      try {
        responseBody = await readBoundedBuffer(response, this._maxResponseBytes);
      } catch (error) {
        return sendUpstreamFailure(error, null);
      }

      if (!isSameGeneration()) return sendGenerationRejected();
      const contentType = sanitizeContentType(response.headers?.get?.("content-type"));
      const recordToolsList = isToolsList && isSuccessfulToolsListResponse(contentType, responseBody);

      return sendBuffer(
        res,
        response.status,
        contentType,
        responseBody,
        {},
        recordToolsList ? () => {
          if (isSameGeneration()) this._recordDiscovery(route, "tools/list", requestGeneration);
        } : null,
      );
    }

    // Case 3: Non-initialize with Mcp-Session-Id (stateful session with token-rotation + 404 recovery).
    const sendUnknownSession = () => sendJson(res, 404, {
      jsonrpc: "2.0",
      id: errorId,
      error: { code: -32001, message: "Unknown MCP session" },
    });
    const session = route.sessions.get(localSid);
    if (!session || session.deleted) {
      return sendUnknownSession();
    }
    const sessionStillLive = () => !session.deleted && route.sessions.get(localSid) === session;

    const initialUpstream = snapshotRoute(route, requestGeneration);
    if (!initialUpstream) return sendGenerationRejected();

    try {
      if (session.upstreamConfigHash !== initialUpstream.configHash) {
        await this._ensureSessionFresh(route, session, { expectedGeneration: requestGeneration, turnSignal });
      } else {
        await session.sessionGate.catch(() => {});
        const afterWait = snapshotRoute(route, requestGeneration);
        if (!afterWait) return sendGenerationRejected();
        if (!sessionStillLive()) return sendUnknownSession();
        if (session.upstreamConfigHash !== afterWait.configHash) {
          await this._ensureSessionFresh(route, session, { expectedGeneration: requestGeneration, turnSignal });
        }
      }
    } catch (error) {
      if (!isSameGeneration()) return sendGenerationRejected();
      if (!sessionStillLive()) return sendUnknownSession();
      return sendUpstreamFailure(error, localSid);
    }

    let activeUpstream = snapshotRoute(route, requestGeneration);
    if (!activeUpstream) return sendGenerationRejected();
    if (!sessionStillLive()) return sendUnknownSession();
    const usedUpstreamSid = session.upstreamConfigHash === activeUpstream.configHash
      ? session.upstreamSid
      : null;

    let response;
    try {
      response = await this._postUpstream({
        route,
        url: activeUpstream.url,
        headers: activeUpstream.headers,
        body: rawBody,
        currentSessionId: usedUpstreamSid,
        turnSignal,
      });

      // Stale/expired upstream session mid-turn: ONE single-flight re-initialize + retry,
      // strictly pinned to the arrival generation so a 404 retry NEVER inherits Turn B's credentials.
      if (response.status === 404 && usedUpstreamSid !== null) {
        await drainBody(response);
        if (!isSameGeneration()) return sendGenerationRejected();
        if (!sessionStillLive()) return sendUnknownSession();
        await this._ensureSessionFresh(route, session, {
          forceForSid: usedUpstreamSid,
          expectedGeneration: requestGeneration,
          turnSignal,
        });
        activeUpstream = snapshotRoute(route, requestGeneration);
        if (!activeUpstream) return sendGenerationRejected();
        if (!sessionStillLive()) return sendUnknownSession();
        const retrySid = session.upstreamConfigHash === activeUpstream.configHash
          ? session.upstreamSid
          : null;
        response = await this._postUpstream({
          route,
          url: activeUpstream.url,
          headers: activeUpstream.headers,
          body: rawBody,
          currentSessionId: retrySid,
          turnSignal,
        });
      }
    } catch (error) {
      if (!isSameGeneration()) return sendGenerationRejected();
      if (!sessionStillLive()) return sendUnknownSession();
      return sendUpstreamFailure(error, localSid);
    }

    if (!isSameGeneration()) {
      await drainBody(response);
      return sendGenerationRejected();
    }
    if (!sessionStillLive()) {
      await drainBody(response);
      return sendUnknownSession();
    }

    const returnedUpstreamSid = response?.headers?.get?.("mcp-session-id")?.trim();
    if (returnedUpstreamSid && response.ok && isSameGeneration() && route.configHash === activeUpstream.configHash) {
      session.upstreamSid = returnedUpstreamSid;
    }

    if (response.status === 202 || response.status === 204) {
      await drainBody(response);
      if (!isSameGeneration()) return sendGenerationRejected();
      return sendEmpty(res, response.status, { "Mcp-Session-Id": localSid });
    }

    if (!response.ok) {
      await drainBody(response);
      if (!isSameGeneration()) return sendGenerationRejected();
      return sendJson(res, response.status, {
        jsonrpc: "2.0",
        id: errorId,
        error: { code: -32000, message: `Upstream MCP HTTP ${response.status}` },
      }, { "Mcp-Session-Id": localSid });
    }

    let responseBody;
    try {
      responseBody = await readBoundedBuffer(response, this._maxResponseBytes);
    } catch (error) {
      if (!sessionStillLive()) return sendUnknownSession();
      return sendUpstreamFailure(error, localSid);
    }

    if (!sessionStillLive()) return sendUnknownSession();
    if (!isSameGeneration()) return sendGenerationRejected();
    const contentType = sanitizeContentType(response.headers?.get?.("content-type"));
    const recordToolsList = isToolsList && isSuccessfulToolsListResponse(contentType, responseBody);

    return sendBuffer(
      res,
      response.status,
      contentType,
      responseBody,
      { "Mcp-Session-Id": localSid },
      recordToolsList ? () => {
        if (sessionStillLive() && isSameGeneration()) {
          this._recordDiscovery(route, "tools/list", requestGeneration);
        }
      } : null,
    );
  }
}

export function createAntigravityMcpProxy(options = {}) {
  return new AntigravityMcpProxy(options);
}
