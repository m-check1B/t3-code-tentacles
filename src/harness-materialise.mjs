import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { canonicalSha256, sha256Utf8, utf8ByteLength } from "./harness-canonical.mjs";
import { assertSafeHarnessPath } from "./harness-compiler.mjs";

export const MATERIALISE_RECEIPT_SCHEMA = "harnessMaterialiseReceipt/v1";
export const HARNESS_MANIFEST_SCHEMA = "harnessManifest/v1";
export const ROLLBACK_RECEIPT_SCHEMA = "harnessRollbackReceipt/v1";
export const HARNESS_MANIFEST_FILENAME = ".jack-harness-manifest.json";

const SHA256_HEX = /^[0-9a-f]{64}$/;
const TEMP_PREFIX = ".jack-tmp-";
const EXPLICIT_REFUSED_PATHS = new Set([
  ".claude/settings.local.json",
  HARNESS_MANIFEST_FILENAME.toLowerCase(),
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveRealWorkspaceDir(workspaceDir) {
  if (typeof workspaceDir !== "string" || workspaceDir.length === 0) {
    throw new Error("workspaceDir must be a non-empty string");
  }
  if (/[\u0000-\u001f\u007f]/.test(workspaceDir)) {
    throw new Error("workspaceDir contains forbidden control characters");
  }
  let stat;
  try {
    stat = fs.lstatSync(workspaceDir);
  } catch (error) {
    throw new Error(`workspaceDir does not exist or is unreadable: ${error.code ?? error.message}`);
  }
  if (stat.isSymbolicLink()) {
    throw new Error("Refused symlinked workspaceDir");
  }
  if (!stat.isDirectory()) {
    throw new Error("workspaceDir must be a real directory");
  }
  return fs.realpathSync(workspaceDir);
}

function assertMaterialisablePath(relPath, label = "materialised file") {
  const normalized = assertSafeHarnessPath(relPath, label);
  const lower = normalized.toLowerCase();
  const segments = lower.split("/");
  if (segments.includes(".git")) {
    throw new Error(`Refused .git path in ${label}: ${relPath}`);
  }
  if (EXPLICIT_REFUSED_PATHS.has(lower)) {
    throw new Error(`Refused protected path in ${label}: ${relPath}`);
  }
  for (const segment of segments) {
    if (segment === HARNESS_MANIFEST_FILENAME.toLowerCase()) {
      throw new Error(`Refused manifest path in ${label}: ${relPath}`);
    }
    if (segment.startsWith(TEMP_PREFIX)) {
      throw new Error(`Refused temporary file path in ${label}: ${relPath}`);
    }
  }
  return normalized;
}

function isStrictlyInside(realRoot, candidatePath) {
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return candidatePath !== realRoot && candidatePath.startsWith(prefix);
}

/**
 * Walks every segment of `relPath` under `realWorkspaceDir` using lstatSync.
 * Refuses symlinked parent directories, symlinked target files, non-directory
 * intermediate segments, non-regular target files, and any realpath escape.
 * Returns `{ targetPath, exists }`.
 */
function inspectTargetPath(realWorkspaceDir, relPath, { allowTargetSymlinkOrNonRegular = false } = {}) {
  const segments = relPath.split("/");
  const targetPath = path.resolve(realWorkspaceDir, ...segments);
  if (!isStrictlyInside(realWorkspaceDir, targetPath)) {
    throw new Error(`Refused path escape outside workspaceDir: ${relPath}`);
  }

  let current = realWorkspaceDir;
  for (let index = 0; index < segments.length; index += 1) {
    const isFinal = index === segments.length - 1;
    current = path.join(current, segments[index]);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error.code === "ENOENT") {
        return { targetPath, exists: false, stat: null };
      }
      throw error;
    }

    if (!isFinal) {
      if (stat.isSymbolicLink()) {
        throw new Error(`Refused symlinked parent directory in workspace: ${segments.slice(0, index + 1).join("/")}`);
      }
      if (!stat.isDirectory()) {
        throw new Error(`Parent path is not a directory: ${segments.slice(0, index + 1).join("/")}`);
      }
      const realCurrent = fs.realpathSync(current);
      if (!isStrictlyInside(realWorkspaceDir, realCurrent)) {
        throw new Error(`Refused parent directory escape outside workspaceDir: ${relPath}`);
      }
      continue;
    }

    if (stat.isSymbolicLink()) {
      if (allowTargetSymlinkOrNonRegular) {
        return { targetPath, exists: true, stat };
      }
      throw new Error(`Refused symlinked target file in workspace: ${relPath}`);
    }
    if (!stat.isFile()) {
      if (allowTargetSymlinkOrNonRegular) {
        return { targetPath, exists: true, stat };
      }
      throw new Error(`Refused non-regular target path in workspace: ${relPath}`);
    }
    const realCurrent = fs.realpathSync(current);
    if (!isStrictlyInside(realWorkspaceDir, realCurrent)) {
      throw new Error(`Refused target file escape outside workspaceDir: ${relPath}`);
    }
    return { targetPath, exists: true, stat };
  }

  return { targetPath, exists: false, stat: null };
}

function readRegularFileUtf8(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch (error) {
    if (error.code === "ELOOP") {
      throw new Error(`Refused symlinked file: ${path.basename(filePath)}`);
    }
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Expected regular file: ${path.basename(filePath)}`);
    }
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function ensureParentDirsSafe(realWorkspaceDir, relPath) {
  const segments = relPath.split("/");
  let current = realWorkspaceDir;
  for (let index = 0; index < segments.length - 1; index += 1) {
    current = path.join(current, segments[index]);
    let stat = null;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (stat === null) {
      try {
        fs.mkdirSync(current, { mode: 0o755 });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      stat = fs.lstatSync(current);
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Refused symlinked parent directory: ${segments.slice(0, index + 1).join("/")}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`Parent path is not a directory: ${segments.slice(0, index + 1).join("/")}`);
    }
    const realCurrent = fs.realpathSync(current);
    if (!isStrictlyInside(realWorkspaceDir, realCurrent)) {
      throw new Error(`Refused parent directory escape outside workspaceDir: ${relPath}`);
    }
  }
}

function writeAtomicVerified(realWorkspaceDir, targetPath, content, expectedSha256, { mode = 0o644 } = {}) {
  if (!isStrictlyInside(realWorkspaceDir, targetPath)) {
    throw new Error("Refused write outside workspaceDir");
  }
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(dir, `${TEMP_PREFIX}${process.pid}-${randomBytes(8).toString("hex")}`);
  let fd;
  try {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(tmpPath, flags, mode);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    // Re-check target just before atomic rename to catch concurrent symlink swaps.
    try {
      const targetStat = fs.lstatSync(targetPath);
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        throw new Error(`Refused atomic replace over non-regular or symlinked target: ${path.basename(targetPath)}`);
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    fs.renameSync(tmpPath, targetPath);

    // Post-write SHA-256 verification.
    const verified = readRegularFileUtf8(targetPath);
    const actualSha256 = sha256Utf8(verified);
    if (actualSha256 !== expectedSha256) {
      throw new Error(`Post-write SHA-256 verification failed for ${path.basename(targetPath)}`);
    }
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch (error) {
      if (error.code !== "ENOENT") {
        // Best-effort temp cleanup.
      }
    }
  }
}

function pruneEmptyParentDirs(realWorkspaceDir, filePath) {
  let current = path.dirname(filePath);
  while (isStrictlyInside(realWorkspaceDir, current)) {
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch {
      break;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) break;
    let entries;
    try {
      entries = fs.readdirSync(current);
    } catch {
      break;
    }
    if (entries.length > 0) break;
    try {
      fs.rmdirSync(current);
    } catch {
      break;
    }
    current = path.dirname(current);
  }
}

function validateManifestObject(parsed) {
  if (!isPlainObject(parsed)) {
    throw new Error("Harness manifest must be a JSON object");
  }
  if (parsed.schema !== HARNESS_MANIFEST_SCHEMA) {
    throw new Error(`Unsupported harness manifest schema: ${String(parsed.schema)}`);
  }
  if (parsed.compileReceiptHash !== null && parsed.compileReceiptHash !== undefined
    && (typeof parsed.compileReceiptHash !== "string" || !SHA256_HEX.test(parsed.compileReceiptHash))) {
    throw new Error("Invalid compileReceiptHash in harness manifest");
  }
  if (parsed.l0Sha !== null && parsed.l0Sha !== undefined
    && (typeof parsed.l0Sha !== "string" || !SHA256_HEX.test(parsed.l0Sha))) {
    throw new Error("Invalid l0Sha in harness manifest");
  }
  if (parsed.driver !== null && parsed.driver !== undefined && typeof parsed.driver !== "string") {
    throw new Error("Invalid driver in harness manifest");
  }
  if (!isPlainObject(parsed.files)) {
    throw new Error("Harness manifest files must be an object");
  }
  const validatedFiles = {};
  for (const [rawPath, meta] of Object.entries(parsed.files)) {
    const safePath = assertMaterialisablePath(rawPath, "manifest entry");
    if (safePath !== rawPath) {
      throw new Error(`Non-canonical path in harness manifest: ${rawPath}`);
    }
    if (!isPlainObject(meta)
      || typeof meta.sha256 !== "string" || !SHA256_HEX.test(meta.sha256)
      || !Number.isSafeInteger(meta.bytes) || meta.bytes < 0) {
      throw new Error(`Invalid manifest metadata for ${rawPath}`);
    }
    validatedFiles[safePath] = { sha256: meta.sha256, bytes: meta.bytes };
  }
  return {
    schema: parsed.schema,
    compileReceiptHash: parsed.compileReceiptHash ?? null,
    l0Sha: parsed.l0Sha ?? null,
    driver: parsed.driver ?? null,
    files: validatedFiles,
  };
}

/**
 * Reads and validates `.jack-harness-manifest.json` from `workspaceDir`.
 * Returns `null` if no manifest exists. Fails closed on symlinks or invalid data.
 */
export function readHarnessManifest(workspaceDir) {
  const realWorkspaceDir = resolveRealWorkspaceDir(workspaceDir);
  const manifestPath = path.join(realWorkspaceDir, HARNESS_MANIFEST_FILENAME);
  let stat;
  try {
    stat = fs.lstatSync(manifestPath);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refused symlinked manifest file: ${HARNESS_MANIFEST_FILENAME}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Refused non-regular manifest path: ${HARNESS_MANIFEST_FILENAME}`);
  }
  const raw = readRegularFileUtf8(manifestPath);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON in ${HARNESS_MANIFEST_FILENAME}`);
  }
  return validateManifestObject(parsed);
}

function validateCompiledBundle(compiled) {
  if (!isPlainObject(compiled)) {
    throw new Error("compiled must be an object with { files, receipt }");
  }
  if (!isPlainObject(compiled.files)) {
    throw new Error("compiled.files must be an object");
  }
  if (!isPlainObject(compiled.receipt)) {
    throw new Error("compiled.receipt must be an object");
  }
  const entries = [];
  const lowerSeen = new Set();
  for (const [rawPath, content] of Object.entries(compiled.files)) {
    if (typeof content !== "string") {
      throw new Error(`Compiled file content must be a UTF-8 string: ${rawPath}`);
    }
    const safePath = assertMaterialisablePath(rawPath, "compiled file");
    const lower = safePath.toLowerCase();
    if (lowerSeen.has(lower)) {
      throw new Error(`Case-colliding compiled file path: ${rawPath}`);
    }
    lowerSeen.add(lower);
    entries.push({
      path: safePath,
      content,
      sha256: sha256Utf8(content),
      bytes: utf8ByteLength(content),
    });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  if (compiled.receipt.compiledSha !== undefined) {
    const actualCompiledSha = canonicalSha256(compiled.files);
    if (compiled.receipt.compiledSha !== actualCompiledSha) {
      throw new Error(
        `Compiled files SHA-256 mismatch: receipt has ${String(compiled.receipt.compiledSha)}, actual is ${actualCompiledSha}`,
      );
    }
  }

  const compileReceiptHash = canonicalSha256(compiled.receipt);
  return { entries, compileReceiptHash };
}

/**
 * Atomically materialises a compiled Harness² bundle into `workspaceDir`.
 * Refuses symlinks, path escapes, protected paths, and untracked user files
 * unless `allowOverwriteUntracked === true`. Supports full-check `dryRun: true`.
 */
export function materialiseHarness({
  workspaceDir,
  compiled,
  dryRun = false,
  allowOverwriteUntracked = false,
} = {}) {
  if (typeof dryRun !== "boolean") {
    throw new TypeError("dryRun must be a boolean");
  }
  if (typeof allowOverwriteUntracked !== "boolean") {
    throw new TypeError("allowOverwriteUntracked must be a boolean");
  }

  const realWorkspaceDir = resolveRealWorkspaceDir(workspaceDir);
  const { entries, compileReceiptHash } = validateCompiledBundle(compiled);
  const existingManifest = readHarnessManifest(realWorkspaceDir);
  const trackedFiles = existingManifest?.files ?? {};

  // Phase 1: Complete fail-closed validation of all targets before touching disk.
  const planned = [];
  const nextPathSet = new Set();
  for (const entry of entries) {
    nextPathSet.add(entry.path);
    const { targetPath, exists } = inspectTargetPath(realWorkspaceDir, entry.path);
    const isTracked = Object.hasOwn(trackedFiles, entry.path);
    if (exists && !isTracked && !allowOverwriteUntracked) {
      throw new Error(
        `Refused to overwrite untracked file: ${entry.path} (set allowOverwriteUntracked: true to override)`,
      );
    }
    planned.push({
      path: entry.path,
      targetPath,
      content: entry.content,
      sha256: entry.sha256,
      bytes: entry.bytes,
      action: exists ? "update" : "create",
    });
  }

  // Inspect stale previously Jack-managed files.
  const staleTargets = [];
  const stalePreserved = [];
  const stalePaths = Object.keys(trackedFiles)
    .filter((relPath) => !nextPathSet.has(relPath))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const staleRel of stalePaths) {
    const inspected = inspectTargetPath(realWorkspaceDir, staleRel, { allowTargetSymlinkOrNonRegular: true });
    if (!inspected.exists) continue;
    if (inspected.stat.isSymbolicLink() || !inspected.stat.isFile()) {
      stalePreserved.push(staleRel);
      continue;
    }
    const diskContent = readRegularFileUtf8(inspected.targetPath);
    const diskSha = sha256Utf8(diskContent);
    if (diskSha === trackedFiles[staleRel].sha256) {
      staleTargets.push({ path: staleRel, targetPath: inspected.targetPath });
    } else {
      stalePreserved.push(staleRel);
    }
  }

  const plannedSummary = planned.map(({ path: relPath, sha256, bytes, action }) => ({
    path: relPath,
    sha256,
    bytes,
    action,
  }));

  if (dryRun) {
    return {
      schema: MATERIALISE_RECEIPT_SCHEMA,
      dryRun: true,
      workspaceDir: realWorkspaceDir,
      planned: plannedSummary,
      written: [],
      removed: [],
      preservedUserModified: stalePreserved,
      manifestSha256: null,
      compileReceiptHash,
    };
  }

  // Phase 2: Atomic per-file writes with post-write SHA-256 verification.
  const written = [];
  const manifestFiles = {};
  for (const item of planned) {
    ensureParentDirsSafe(realWorkspaceDir, item.path);
    writeAtomicVerified(realWorkspaceDir, item.targetPath, item.content, item.sha256);
    written.push({
      path: item.path,
      sha256: item.sha256,
      bytes: item.bytes,
      action: item.action,
    });
    manifestFiles[item.path] = { sha256: item.sha256, bytes: item.bytes };
  }

  // Phase 3: Remove stale previously Jack-managed files ONLY if unmodified on disk.
  const removed = [];
  for (const stale of staleTargets) {
    // Re-verify right before unlink so a concurrent edit is never lost.
    const diskContent = readRegularFileUtf8(stale.targetPath);
    if (sha256Utf8(diskContent) === trackedFiles[stale.path].sha256) {
      fs.unlinkSync(stale.targetPath);
      pruneEmptyParentDirs(realWorkspaceDir, stale.targetPath);
      removed.push(stale.path);
    } else {
      stalePreserved.push(stale.path);
    }
  }
  stalePreserved.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  // Phase 4: Atomically write `.jack-harness-manifest.json`.
  const manifest = {
    schema: HARNESS_MANIFEST_SCHEMA,
    compileReceiptHash,
    l0Sha: typeof compiled.receipt.l0Sha === "string" ? compiled.receipt.l0Sha : null,
    driver: typeof compiled.receipt.driver === "string" ? compiled.receipt.driver : null,
    files: manifestFiles,
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestSha256 = sha256Utf8(manifestText);
  const manifestPath = path.join(realWorkspaceDir, HARNESS_MANIFEST_FILENAME);
  writeAtomicVerified(realWorkspaceDir, manifestPath, manifestText, manifestSha256);

  return {
    schema: MATERIALISE_RECEIPT_SCHEMA,
    dryRun: false,
    workspaceDir: realWorkspaceDir,
    planned: plannedSummary,
    written,
    removed,
    preservedUserModified: stalePreserved,
    manifestSha256,
    compileReceiptHash,
  };
}

/**
 * Safely rolls back Jack-materialised harness files using `.jack-harness-manifest.json`.
 * Removes ONLY tracked files whose current on-disk SHA-256 matches the manifest,
 * preserving user-modified files and removing the manifest only when clean.
 */
export function rollbackMaterialisedHarness({ workspaceDir } = {}) {
  const realWorkspaceDir = resolveRealWorkspaceDir(workspaceDir);
  const manifest = readHarnessManifest(realWorkspaceDir);
  if (manifest === null) {
    return {
      schema: ROLLBACK_RECEIPT_SCHEMA,
      workspaceDir: realWorkspaceDir,
      manifestPresent: false,
      compileReceiptHash: null,
      removed: [],
      missing: [],
      preservedUserModified: [],
      manifestRemoved: false,
    };
  }

  const removed = [];
  const missing = [];
  const preservedUserModified = [];

  const trackedPaths = Object.keys(manifest.files).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const relPath of trackedPaths) {
    const expectedSha = manifest.files[relPath].sha256;
    const inspected = inspectTargetPath(realWorkspaceDir, relPath, { allowTargetSymlinkOrNonRegular: true });
    if (!inspected.exists) {
      missing.push(relPath);
      continue;
    }
    if (inspected.stat.isSymbolicLink() || !inspected.stat.isFile()) {
      preservedUserModified.push(relPath);
      continue;
    }
    const diskContent = readRegularFileUtf8(inspected.targetPath);
    if (sha256Utf8(diskContent) === expectedSha) {
      fs.unlinkSync(inspected.targetPath);
      pruneEmptyParentDirs(realWorkspaceDir, inspected.targetPath);
      removed.push(relPath);
    } else {
      preservedUserModified.push(relPath);
    }
  }

  let manifestRemoved = false;
  if (preservedUserModified.length === 0) {
    const manifestPath = path.join(realWorkspaceDir, HARNESS_MANIFEST_FILENAME);
    const stat = fs.lstatSync(manifestPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refused to remove non-regular or symlinked manifest: ${HARNESS_MANIFEST_FILENAME}`);
    }
    fs.unlinkSync(manifestPath);
    manifestRemoved = true;
  }

  return {
    schema: ROLLBACK_RECEIPT_SCHEMA,
    workspaceDir: realWorkspaceDir,
    manifestPresent: true,
    compileReceiptHash: manifest.compileReceiptHash,
    removed,
    missing,
    preservedUserModified,
    manifestRemoved,
  };
}
