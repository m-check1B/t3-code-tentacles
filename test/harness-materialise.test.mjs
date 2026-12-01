import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { canonicalSha256, sha256Utf8 } from "../src/harness-canonical.mjs";
import { compileHarness } from "../src/harness-compiler.mjs";
import {
  HARNESS_MANIFEST_FILENAME,
  HARNESS_MANIFEST_SCHEMA,
  MATERIALISE_RECEIPT_SCHEMA,
  ROLLBACK_RECEIPT_SCHEMA,
  materialiseHarness,
  readHarnessManifest,
  rollbackMaterialisedHarness,
} from "../src/harness-materialise.mjs";

const L0_TEXT = "# L0 Immutable Core\n\nNever bypass safety checks.\n";
const L0_SHA = sha256Utf8(L0_TEXT);

function makeTempDir(t, prefix = "harness-mat-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeCompiled({ driver = "codex", skills = [], extraC1 = [] } = {}) {
  return compileHarness({
    l0Text: L0_TEXT,
    l0Sha: L0_SHA,
    driver,
    tree: {
      schema: "harnessTree/v1",
      l0Sha: L0_SHA,
      components: {
        c1_system: [
          { id: "c1.core", priority: 10, text: "Follow repository conventions." },
          ...extraC1,
        ],
        c2_guardrails: [
          { id: "c2.no-secrets", priority: 100, text: "Never print credentials." },
        ],
        c6_skills: skills,
      },
    },
  });
}

test("materialiseHarness writes files atomically, verifies SHA-256, and writes readable manifest", (t) => {
  const ws = makeTempDir(t);
  const compiled = makeCompiled({
    driver: "codex",
    skills: [
      { slug: "invoice-audit", trigger: "Audit invoice totals", body: "Check currency and VAT." },
    ],
  });

  const receipt = materialiseHarness({ workspaceDir: ws, compiled });

  assert.equal(receipt.schema, MATERIALISE_RECEIPT_SCHEMA);
  assert.equal(receipt.dryRun, false);
  assert.equal(receipt.workspaceDir, fs.realpathSync(ws));
  assert.equal(receipt.compileReceiptHash, canonicalSha256(compiled.receipt));
  assert.match(receipt.manifestSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(receipt.removed, []);
  assert.deepEqual(receipt.preservedUserModified, []);
  assert.equal(receipt.written.length, 2);
  assert.deepEqual(
    receipt.written.map((entry) => entry.path),
    [".agents/skills/invoice-audit/SKILL.md", "AGENTS.md"],
  );

  // Verify exact disk contents and hashes.
  for (const [relPath, expectedContent] of Object.entries(compiled.files)) {
    const onDisk = fs.readFileSync(path.join(ws, relPath), "utf8");
    assert.equal(onDisk, expectedContent);
  }

  // Verify no leftover temp files.
  const rootEntries = fs.readdirSync(ws);
  assert.equal(rootEntries.some((name) => name.startsWith(".jack-tmp-")), false);
  assert.equal(rootEntries.includes(HARNESS_MANIFEST_FILENAME), true);

  // Verify manifest contents via readHarnessManifest.
  const manifest = readHarnessManifest(ws);
  assert.equal(manifest.schema, HARNESS_MANIFEST_SCHEMA);
  assert.equal(manifest.compileReceiptHash, receipt.compileReceiptHash);
  assert.equal(manifest.l0Sha, L0_SHA);
  assert.equal(manifest.driver, "codex");
  assert.equal(manifest.files["AGENTS.md"].sha256, sha256Utf8(compiled.files["AGENTS.md"]));
  assert.equal(
    manifest.files[".agents/skills/invoice-audit/SKILL.md"].sha256,
    sha256Utf8(compiled.files[".agents/skills/invoice-audit/SKILL.md"]),
  );
});

test("materialiseHarness dryRun: true validates everything and leaves disk completely untouched", (t) => {
  const ws = makeTempDir(t);
  const compiled = makeCompiled({
    driver: "opencode",
    skills: [{ slug: "sql-check", trigger: "Review SQL", body: "Avoid full table scans." }],
  });

  const receipt = materialiseHarness({ workspaceDir: ws, compiled, dryRun: true });

  assert.equal(receipt.schema, MATERIALISE_RECEIPT_SCHEMA);
  assert.equal(receipt.dryRun, true);
  assert.equal(receipt.manifestSha256, null);
  assert.deepEqual(receipt.written, []);
  assert.ok(receipt.planned.length >= 2);
  assert.equal(receipt.compileReceiptHash, canonicalSha256(compiled.receipt));

  // Disk must remain completely empty — no files, no subdirectories, no manifest.
  assert.deepEqual(fs.readdirSync(ws), []);
  assert.equal(readHarnessManifest(ws), null);
});

test("materialiseHarness refuses symlinked parent directory and symlinked target file (dryRun and real)", (t) => {
  const ws = makeTempDir(t, "harness-mat-ws-");
  const outside = makeTempDir(t, "harness-mat-out-");
  const compiled = makeCompiled({
    driver: "codex",
    skills: [{ slug: "escape-skill", trigger: "Trigger", body: "Body" }],
  });

  // 1. Symlinked parent directory (.agents -> outside).
  fs.symlinkSync(outside, path.join(ws, ".agents"));
  assert.throws(
    () => materialiseHarness({ workspaceDir: ws, compiled, dryRun: true }),
    /symlink/i,
  );
  assert.throws(
    () => materialiseHarness({ workspaceDir: ws, compiled, dryRun: false }),
    /symlink/i,
  );
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(path.join(ws, ".agents"));

  // 2. Symlinked target file (AGENTS.md -> outside/victim.md).
  const victim = path.join(outside, "victim.md");
  fs.writeFileSync(victim, "DO NOT OVERWRITE", "utf8");
  fs.symlinkSync(victim, path.join(ws, "AGENTS.md"));
  assert.throws(
    () => materialiseHarness({ workspaceDir: ws, compiled, dryRun: true, allowOverwriteUntracked: true }),
    /symlink/i,
  );
  assert.throws(
    () => materialiseHarness({ workspaceDir: ws, compiled, dryRun: false, allowOverwriteUntracked: true }),
    /symlink/i,
  );
  assert.equal(fs.readFileSync(victim, "utf8"), "DO NOT OVERWRITE");

  // 3. Symlinked workspaceDir itself.
  const wsLink = path.join(outside, "ws-link");
  fs.symlinkSync(ws, wsLink);
  assert.throws(
    () => materialiseHarness({ workspaceDir: wsLink, compiled, dryRun: true }),
    /symlink/i,
  );
});

test("materialiseHarness explicitly refuses .claude/settings.local.json, .git/config, and manifest paths", (t) => {
  const ws = makeTempDir(t);
  const badPaths = [
    ".claude/settings.local.json",
    ".git/config",
    ".git",
    HARNESS_MANIFEST_FILENAME,
    "../outside.md",
    "nested/.jack-harness-manifest.json",
  ];

  for (const badPath of badPaths) {
    const files = { [badPath]: "malicious content" };
    const compiled = {
      files,
      receipt: {
        schema: "compileReceipt/v1",
        l0Sha: L0_SHA,
        driver: "codex",
        compiledSha: canonicalSha256(files),
      },
    };
    assert.throws(
      () => materialiseHarness({ workspaceDir: ws, compiled, dryRun: false }),
      /Refused|Invalid/i,
      `Expected refusal for ${badPath}`,
    );
  }
  assert.deepEqual(fs.readdirSync(ws), []);
});

test("materialiseHarness refuses tampered files whose SHA mismatches receipt.compiledSha", (t) => {
  const ws = makeTempDir(t);
  const compiled = makeCompiled({ driver: "codex" });
  const tampered = {
    files: { ...compiled.files, "AGENTS.md": "TAMPERED CONTENT" },
    receipt: compiled.receipt,
  };
  assert.throws(
    () => materialiseHarness({ workspaceDir: ws, compiled: tampered }),
    /SHA-256 mismatch/i,
  );
});

test("materialiseHarness refuses to clobber untracked user AGENTS.md / CLAUDE.md unless explicitly allowed", (t) => {
  const ws = makeTempDir(t);
  const userContent = "# My handwritten CLAUDE.md\nDo not clobber me!\n";
  fs.writeFileSync(path.join(ws, "CLAUDE.md"), userContent, "utf8");

  const compiled = makeCompiled({ driver: "claudeAgent" });

  // Fails closed on dryRun AND real run by default.
  assert.throws(
    () => materialiseHarness({ workspaceDir: ws, compiled, dryRun: true }),
    /untracked file.*CLAUDE\.md/i,
  );
  assert.throws(
    () => materialiseHarness({ workspaceDir: ws, compiled, dryRun: false }),
    /untracked file.*CLAUDE\.md/i,
  );
  assert.equal(fs.readFileSync(path.join(ws, "CLAUDE.md"), "utf8"), userContent);

  // Succeeds when allowOverwriteUntracked: true is passed explicitly.
  const receipt = materialiseHarness({
    workspaceDir: ws,
    compiled,
    dryRun: false,
    allowOverwriteUntracked: true,
  });
  assert.equal(receipt.written.length, 1);
  assert.equal(receipt.written[0].action, "update");
  assert.equal(fs.readFileSync(path.join(ws, "CLAUDE.md"), "utf8"), compiled.files["CLAUDE.md"]);
});

test("re-materialisation prunes unmodified stale files but preserves user-edited stale files", (t) => {
  const ws = makeTempDir(t);

  // Initial materialisation with two skills.
  const v1 = makeCompiled({
    driver: "codex",
    skills: [
      { slug: "skill-clean", trigger: "Clean skill", body: "Clean body." },
      { slug: "skill-edited", trigger: "Edited skill", body: "Original body." },
    ],
  });
  materialiseHarness({ workspaceDir: ws, compiled: v1 });

  // User edits skill-edited on disk.
  const editedRel = ".agents/skills/skill-edited/SKILL.md";
  const cleanRel = ".agents/skills/skill-clean/SKILL.md";
  fs.writeFileSync(path.join(ws, editedRel), "# User custom skill edits\n", "utf8");

  // Re-materialise with neither skill (only AGENTS.md remains).
  const v2 = makeCompiled({
    driver: "codex",
    extraC1: [{ id: "c1.v2", priority: 5, text: "Updated instructions v2." }],
  });
  const receipt = materialiseHarness({ workspaceDir: ws, compiled: v2 });

  assert.deepEqual(receipt.removed, [cleanRel]);
  assert.deepEqual(receipt.preservedUserModified, [editedRel]);
  assert.equal(fs.existsSync(path.join(ws, cleanRel)), false);
  assert.equal(fs.existsSync(path.join(ws, ".agents/skills/skill-clean")), false);
  assert.equal(fs.readFileSync(path.join(ws, editedRel), "utf8"), "# User custom skill edits\n");
  assert.equal(fs.readFileSync(path.join(ws, "AGENTS.md"), "utf8"), v2.files["AGENTS.md"]);
});

test("rollbackMaterialisedHarness removes clean files and manifest, preserves user-edited files", (t) => {
  // 1. Clean rollback removes everything + manifest.
  const wsClean = makeTempDir(t, "harness-rb-clean-");
  const compiled = makeCompiled({
    driver: "codex",
    skills: [{ slug: "audit-skill", trigger: "Audit", body: "Audit body." }],
  });
  materialiseHarness({ workspaceDir: wsClean, compiled });

  const rbClean = rollbackMaterialisedHarness({ workspaceDir: wsClean });
  assert.equal(rbClean.schema, ROLLBACK_RECEIPT_SCHEMA);
  assert.equal(rbClean.manifestPresent, true);
  assert.deepEqual(rbClean.removed, [".agents/skills/audit-skill/SKILL.md", "AGENTS.md"]);
  assert.deepEqual(rbClean.preservedUserModified, []);
  assert.deepEqual(rbClean.missing, []);
  assert.equal(rbClean.manifestRemoved, true);
  assert.deepEqual(fs.readdirSync(wsClean), []);

  // Second rollback with no manifest is clean no-op.
  const rbEmpty = rollbackMaterialisedHarness({ workspaceDir: wsClean });
  assert.equal(rbEmpty.manifestPresent, false);
  assert.equal(rbEmpty.manifestRemoved, false);
  assert.deepEqual(rbEmpty.removed, []);

  // 2. Rollback with user-edited file preserves that file and leaves manifest intact.
  const wsDirty = makeTempDir(t, "harness-rb-dirty-");
  materialiseHarness({ workspaceDir: wsDirty, compiled });
  fs.writeFileSync(path.join(wsDirty, "AGENTS.md"), "# User edited AGENTS.md\n", "utf8");

  const rbDirty = rollbackMaterialisedHarness({ workspaceDir: wsDirty });
  assert.equal(rbDirty.manifestPresent, true);
  assert.deepEqual(rbDirty.removed, [".agents/skills/audit-skill/SKILL.md"]);
  assert.deepEqual(rbDirty.preservedUserModified, ["AGENTS.md"]);
  assert.equal(rbDirty.manifestRemoved, false);
  assert.equal(fs.existsSync(path.join(wsDirty, ".agents/skills/audit-skill/SKILL.md")), false);
  assert.equal(fs.readFileSync(path.join(wsDirty, "AGENTS.md"), "utf8"), "# User edited AGENTS.md\n");
  assert.equal(fs.existsSync(path.join(wsDirty, HARNESS_MANIFEST_FILENAME)), true);
});

test("readHarnessManifest refuses symlinked manifest file", (t) => {
  const ws = makeTempDir(t);
  const outside = makeTempDir(t);
  const fakeManifest = path.join(outside, "fake.json");
  fs.writeFileSync(fakeManifest, "{}", "utf8");
  fs.symlinkSync(fakeManifest, path.join(ws, HARNESS_MANIFEST_FILENAME));

  assert.throws(() => readHarnessManifest(ws), /symlink/i);
  assert.throws(() => rollbackMaterialisedHarness({ workspaceDir: ws }), /symlink/i);
});
