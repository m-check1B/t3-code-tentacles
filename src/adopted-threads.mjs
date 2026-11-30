import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SAFE_THREAD_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_GRANT_BYTES = 256 * 1024;
const MAX_ADOPTED_THREADS = 256;

export function defaultAdoptedThreadsFile(home = os.homedir()) {
  return path.join(home, ".tentacles", "adopted-threads.json");
}

function canonicalPath(value) {
  if (typeof value !== "string" || !value.trim() || !path.isAbsolute(value)) return null;
  const resolved = path.resolve(value);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function privateModeOk(mode) {
  if (process.platform === "win32") return true;
  return (mode & 0o077) === 0;
}

/**
 * Reads owner-only local per-thread adoption grants written by Desktop main
 * after explicit native user consent. Never writable over remote RPC.
 * Fails closed (empty Map) on missing, symlinked, insecure, or malformed files.
 */
export function readAdoptedThreads(file = defaultAdoptedThreadsFile()) {
  const grants = new Map();
  if (typeof file !== "string" || !file) return grants;
  let descriptor;
  try {
    const linkStat = fs.lstatSync(file);
    if (linkStat.isSymbolicLink() || !linkStat.isFile()) return grants;
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size < 2 || stat.size > MAX_GRANT_BYTES) return grants;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return grants;
    if (!privateModeOk(stat.mode)) return grants;
    const parsed = JSON.parse(fs.readFileSync(descriptor, "utf8"));
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1) return grants;
    const threads = parsed.threads;
    if (!threads || typeof threads !== "object" || Array.isArray(threads)) return grants;
    let count = 0;
    for (const [threadId, entry] of Object.entries(threads)) {
      if (count >= MAX_ADOPTED_THREADS) break;
      if (!SAFE_THREAD_ID.test(threadId) || !entry || typeof entry !== "object" || Array.isArray(entry)) {
        continue;
      }
      const workspace = typeof entry.workspace === "string" && entry.workspace.trim()
        ? canonicalPath(entry.workspace.trim())
        : null;
      grants.set(threadId, { workspace });
      count += 1;
    }
  } catch {
    return new Map();
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* ignore */ }
    }
  }
  return grants;
}

export function isAdoptedThread(threadId, workspace, { file = defaultAdoptedThreadsFile() } = {}) {
  if (typeof threadId !== "string" || !SAFE_THREAD_ID.test(threadId)) return false;
  const grants = readAdoptedThreads(file);
  const entry = grants.get(threadId);
  if (!entry) return false;
  if (entry.workspace !== null) {
    const candidate = canonicalPath(workspace);
    if (!candidate || candidate !== entry.workspace) return false;
  }
  return true;
}
