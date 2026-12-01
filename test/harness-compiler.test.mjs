import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import test from "node:test";
import { canonicalJsonString, canonicalSha256, sha256Utf8, utf8ByteLength } from "../src/harness-canonical.mjs";
import { SUBSTRATE_CAPS_SCHEMA, getSubstrateCaps, listSubstrateCaps } from "../src/harness-surface.mjs";
import { COMPILE_RECEIPT_SCHEMA, assertSafeHarnessPath, compileHarness } from "../src/harness-compiler.mjs";

const SAMPLE_L0 = [
  "# Layer 0 — Immutable Inner Soul & Authority Gates",
  "You are Agent Jack. Never bypass tenant isolation, approval gates, or autonomy ceilings.",
  "Czech UTF-8 check: Příliš žluťoučký kůň úpěl ďábelské ódy.",
].join("\n");
const SAMPLE_L0_SHA = sha256Utf8(SAMPLE_L0);

function sampleTree(overrides = {}) {
  return {
    schema: "harnessTree/v1",
    botId: "bot-00000000-0000-4000-8000-000000000001",
    domain: "invoicing",
    version: 3,
    parentVersion: 2,
    l0Sha: SAMPLE_L0_SHA,
    components: {
      c1_system: [
        { id: "c1.tone", priority: 20, text: "Keep invoice summaries concise and factual." },
        { id: "c1.currency", priority: 80, text: "Always verify invoice currency against client default." },
      ],
      c2_guardrails: [
        {
          id: "c2.deny.stripe",
          priority: 95,
          action: "deny_tool",
          match: { class: "write", connector: "stripe" },
          reason: "Never issue refunds without owner receipt.",
        },
        {
          id: "c2.narrow.email",
          priority: 90,
          rule: { kind: "narrow_scope", match: { connector: "gmail", scope: "draft_only" } },
        },
      ],
      c3_memory_index: [
        { id: "c3.idx.1", priority: 40, cue: "When invoice currency is missing, flag CZK/EUR ambiguity", lessonRef: "exp_inv_01" },
        { id: "c3.idx.2", priority: 10, cue: "Prefer ISO-8601 dates in accounting tables", lessonRef: "exp_inv_02" },
      ],
      c4_tool_guidance: [
        { id: "c4.read", priority: 50, tool: "invoices.read", text: "Pass includeLineItems=true for VAT checks." },
      ],
      c5_subagents: [],
      c6_skills: [
        {
          id: "c6.invoice-summary",
          slug: "invoice-summary",
          name: "Invoice Summary",
          trigger: "Use when summarizing vendor invoices or checking missing currency",
          body: "Step 1: Inspect currency field.\nStep 2: Flag missing currency explicitly instead of guessing.",
        },
      ],
      c7_scripts: [],
      c8_middleware: [
        { id: "c8.before.write", intent: "before_tool", match: { class: "write" }, action: "require_receipt" },
        { id: "c8.after.bash", intent: "after_tool", match: { tool: "bash" }, action: "redact_secrets" },
        { id: "c8.stop.mem", intent: "on_stop", match: {}, action: "summarise_to_memory" },
      ],
    },
    overlays: {},
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Canonical JSON + SHA-256 Parity
// ---------------------------------------------------------------------------

test("canonicalJsonString and canonicalSha256 match Python json.dumps parity including Czech UTF-8 and non-BMP keys", () => {
  const cases = [
    {
      input: { b: 1, a: 2 },
      expectedJson: '{"a":2,"b":1}',
      expectedSha: "d3626ac30a87e6f7a6428233b3c68299976865fa5508e4267c5415c76af7a772",
    },
    {
      input: {
        text: "Příliš žluťoučký kůň úpěl ďábelské ódy",
        nested: { z: true, a: null, m: [1, 2, "ž"] },
      },
      expectedJson: '{"nested":{"a":null,"m":[1,2,"ž"],"z":true},"text":"Příliš žluťoučký kůň úpěl ďábelské ódy"}',
      expectedSha: "ba7e5ab98c493a37fe8ecf293c001abbbc4d697d33a20e82a0cc19c3fcd96611",
    },
    {
      // Supplementary plane U+1F600 must sort AFTER BMP U+FFFF (code-point order, not UTF-16).
      input: { emoji_vs_bmp: { "\u{1f600}": 2, "\uffff": 1, a: 3 } },
      expectedJson: '{"emoji_vs_bmp":{"a":3,"\uffff":1,"\u{1f600}":2}}',
      expectedSha: "0a186f70e6d7e3ed35c0fc86d4b286291428a02a72a7ae2b9c7fa74d047da9d9",
    },
    {
      input: { escapes: 'line1\nline2\t"quoted"\\slash/forward\x00\x0b\x1f' },
      expectedJson: '{"escapes":"line1\\nline2\\t\\"quoted\\"\\\\slash/forward\\u0000\\u000b\\u001f"}',
      expectedSha: "ddb1935275f06bba86421bc26ad3741f453d02dbaedc35f124b850d1ea3671d7",
    },
  ];

  for (const entry of cases) {
    assert.equal(canonicalJsonString(entry.input), entry.expectedJson);
    assert.equal(canonicalSha256(entry.input), entry.expectedSha);
  }

  // Live Python cross-check when python3 is present on the host.
  const payload = {
    schema: "harnessTree/v1",
    czech: "Příliš žluťoučký kůň úpěl ďábelské ódy",
    z: [3, { b: false, a: [null, 0, -42, "€"] }],
    a: { k2: "v2", k1: "v1" },
  };
  const pyOut = execFileSync(
    "python3",
    [
      "-c",
      "import sys,json,hashlib; d=json.loads(sys.stdin.read()); s=json.dumps(d,sort_keys=True,separators=(',',':'),ensure_ascii=False); print(hashlib.sha256(s.encode('utf-8')).hexdigest())",
    ],
    { input: JSON.stringify(payload), encoding: "utf8" },
  ).trim();
  assert.equal(canonicalSha256(payload), pyOut);

  // Reject non-JSON primitives and circular structures (fail closed).
  assert.throws(() => canonicalJsonString(undefined), TypeError);
  assert.throws(() => canonicalJsonString({ n: Number.NaN }), TypeError);
  assert.throws(() => canonicalJsonString({ n: Number.POSITIVE_INFINITY }), TypeError);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalJsonString(cyclic), TypeError);
});

test("cross-verifies shared contract fixtures if present from agent-jack-3 sibling worktree", () => {
  const fixturePath = "/tmp/agent-jack-3-harness2-slice1/docs/contracts/harness-v1-fixtures.json";
  if (!fs.existsSync(fixturePath)) return;
  const fixtures = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
  const items = Array.isArray(fixtures.valid) ? fixtures.valid
    : Array.isArray(fixtures.canonicalCases) ? fixtures.canonicalCases
      : Array.isArray(fixtures.cases) ? fixtures.cases : [];
  assert.ok(items.length > 0, "Expected at least one valid fixture in harness-v1-fixtures.json");
  let treeCompiles = 0;
  for (const item of items) {
    if (item.payload !== undefined && typeof item.canonicalJson === "string") {
      assert.equal(canonicalJsonString(item.payload), item.canonicalJson, `Canonical JSON mismatch for ${item.name ?? "unnamed"}`);
    }
    if (item.payload !== undefined && typeof item.sha256 === "string") {
      assert.equal(canonicalSha256(item.payload), item.sha256, `SHA-256 mismatch for ${item.name ?? "unnamed"}`);
    }
    if (item.model === "HarnessTreeV1" && item.payload) {
      // Cross-verify our compiler directly ingests Track A's HarnessTreeV1 fixtures.
      const compiled = compileHarness({
        l0Text: SAMPLE_L0,
        l0Sha: SAMPLE_L0_SHA,
        tree: { ...item.payload, l0Sha: SAMPLE_L0_SHA },
        driver: "codex",
        lineage: "anthropic",
      });
      assert.equal(compiled.receipt.schema, COMPILE_RECEIPT_SCHEMA);
      assert.ok(compiled.files["AGENTS.md"].startsWith(SAMPLE_L0));
      treeCompiles += 1;
    }
  }
  assert.ok(treeCompiles > 0, "Expected to compile at least one HarnessTreeV1 fixture");
});

// ---------------------------------------------------------------------------
// 2. Substrate Surface Capabilities
// ---------------------------------------------------------------------------

test("getSubstrateCaps and listSubstrateCaps expose exact per-lab caps and fail closed on unknown drivers", () => {
  assert.equal(SUBSTRATE_CAPS_SCHEMA, "substrateCaps/v1");

  const codex = getSubstrateCaps("codex", { tentaclesVersion: "0.5.0-jack.32" });
  assert.equal(codex.schema, "substrateCaps/v1");
  assert.equal(codex.driver, "codex");
  assert.equal(codex.tentaclesVersion, "0.5.0-jack.32");
  assert.deepEqual(codex.promptFiles, [{ path: "AGENTS.md", capBytes: 8192 }]);
  assert.equal(codex.combinedCapBytes, 8192);
  assert.equal(codex.skillsDir, ".agents/skills");
  assert.deepEqual(codex.nativeIntents, ["before_tool", "after_tool"]);
  assert.equal(codex.probeSupported, false);

  const opencode = getSubstrateCaps("opencode");
  assert.equal(opencode.combinedCapBytes, 24576);
  assert.deepEqual(
    opencode.promptFiles.map((f) => f.path),
    ["systemprompt.md", "guardrails.md", "LongTermMEMORY.md", "tool_descriptions/tool_guidance.md"],
  );
  assert.equal(opencode.skillsDir, "skills");
  assert.deepEqual(opencode.nativeIntents, ["before_tool", "after_tool", "on_stop"]);
  assert.equal(opencode.probeSupported, false);

  const claude = getSubstrateCaps("claudeAgent");
  assert.deepEqual(claude.promptFiles, [{ path: "CLAUDE.md", capBytes: 16384 }]);
  assert.equal(claude.combinedCapBytes, 16384);
  assert.equal(claude.skillsDir, ".claude/skills");
  assert.deepEqual(claude.nativeIntents, ["before_tool", "after_tool"]);
  assert.equal(claude.guardFile, ".claude/settings.local.json");
  assert.equal(claude.guardMergePrecedence, "guard_wins");
  assert.match(claude.notes, /guard keys.*always win/i);

  for (const acpDriver of ["antigravity", "hermes", "deepseek", "grok", "kimi", "pi"]) {
    const caps = getSubstrateCaps(acpDriver);
    assert.equal(caps.driver, acpDriver);
    assert.equal(caps.combinedCapBytes, 8192);
    assert.deepEqual(caps.nativeIntents, []);
    assert.equal(caps.probeSupported, false);
  }

  const all = listSubstrateCaps({ tentaclesVersion: "0.5.0-jack.32" });
  const drivers = new Set(all.map((entry) => entry.driver));
  for (const expected of ["codex", "opencode", "claudeAgent", "antigravity", "hermes", "deepseek", "grok", "kimi", "pi"]) {
    assert.ok(drivers.has(expected), `Missing driver ${expected} in listSubstrateCaps()`);
  }

  assert.throws(() => getSubstrateCaps("unknown-lab"), /Unsupported harness substrate driver/);
  assert.throws(() => getSubstrateCaps(""), TypeError);
});

// ---------------------------------------------------------------------------
// 3. Golden Deterministic Compiles per Driver
// ---------------------------------------------------------------------------

test("golden deterministic compile for codex", () => {
  const tree = sampleTree();
  const first = compileHarness({ l0Text: SAMPLE_L0, l0Sha: SAMPLE_L0_SHA, tree, driver: "codex" });
  const second = compileHarness({ l0Text: SAMPLE_L0, l0Sha: SAMPLE_L0_SHA, tree, driver: "codex" });

  assert.deepEqual(first, second);
  assert.equal(first.receipt.schema, COMPILE_RECEIPT_SCHEMA);
  assert.equal(first.receipt.driver, "codex");
  assert.equal(first.receipt.l0Sha, SAMPLE_L0_SHA);
  assert.equal(first.receipt.compiledSha, canonicalSha256(first.files));
  assert.deepEqual(Object.keys(first.files), [".agents/skills/invoice-summary/SKILL.md", "AGENTS.md"]);

  const prompt = first.files["AGENTS.md"];
  assert.ok(prompt.startsWith(SAMPLE_L0));
  assert.ok(utf8ByteLength(prompt) <= 8192);
  assert.equal(first.receipt.bytes["AGENTS.md"], utf8ByteLength(prompt));

  // Verify exact priority section ordering inside AGENTS.md.
  const idxL0 = prompt.indexOf("# Layer 0");
  const idxC2 = prompt.indexOf("## Guardrails");
  const idxC1 = prompt.indexOf("## System Instructions");
  const idxC4 = prompt.indexOf("## Tool Guidance");
  const idxC3 = prompt.indexOf("## Memory Index");
  const idxC6 = prompt.indexOf("## Skills");
  assert.ok(idxL0 === 0 && idxL0 < idxC2 && idxC2 < idxC1 && idxC1 < idxC4 && idxC4 < idxC3 && idxC3 < idxC6);

  // Higher priority c1 item (80) precedes lower priority c1 item (20).
  assert.ok(prompt.indexOf("Always verify invoice currency") < prompt.indexOf("Keep invoice summaries concise"));

  // Skill body emitted outside prompt cap, trigger line in AGENTS.md.
  assert.match(first.files[".agents/skills/invoice-summary/SKILL.md"], /Step 1: Inspect currency field/);
  assert.match(prompt, /`invoice-summary`: Use when summarizing vendor invoices/);

  // Codex supports before_tool & after_tool natively; on_stop falls back to enforcedByJack.
  assert.deepEqual(first.receipt.dropped, []);
  assert.deepEqual(first.receipt.enforcedByJack, ["c8.stop.mem"]);
  assert.equal(first.receipt.guardRewritten, false);
});

test("golden deterministic compile for claudeAgent never writes guard file", () => {
  const { files, receipt } = compileHarness({
    l0Text: SAMPLE_L0,
    l0Sha: SAMPLE_L0_SHA,
    tree: sampleTree(),
    driver: "claudeAgent",
  });

  assert.equal(receipt.driver, "claudeAgent");
  assert.deepEqual(Object.keys(files), [".claude/skills/invoice-summary/SKILL.md", "CLAUDE.md"]);
  assert.equal(Object.hasOwn(files, ".claude/settings.local.json"), false);
  assert.ok(files["CLAUDE.md"].startsWith(SAMPLE_L0));
  assert.ok(receipt.bytes["CLAUDE.md"] <= 16384);
  assert.deepEqual(receipt.enforcedByJack, ["c8.stop.mem"]);
  assert.equal(receipt.compiledSha, canonicalSha256(files));
});

test("golden deterministic compile for opencode splits across four prompt files within 24 KiB combined cap", () => {
  const { files, receipt } = compileHarness({
    l0Text: SAMPLE_L0,
    l0Sha: SAMPLE_L0_SHA,
    tree: sampleTree(),
    driver: "opencode",
  });

  assert.equal(receipt.driver, "opencode");
  assert.deepEqual(Object.keys(files), [
    "LongTermMEMORY.md",
    "guardrails.md",
    "skills/invoice-summary/SKILL.md",
    "systemprompt.md",
    "tool_descriptions/tool_guidance.md",
  ]);
  assert.ok(files["systemprompt.md"].startsWith(SAMPLE_L0));
  assert.match(files["systemprompt.md"], /## System Instructions/);
  assert.match(files["systemprompt.md"], /## Skills/);
  assert.match(files["guardrails.md"], /c2\.deny\.stripe/);
  assert.match(files["tool_descriptions/tool_guidance.md"], /invoices\.read/);
  assert.match(files["LongTermMEMORY.md"], /exp_inv_01/);
  assert.match(files["skills/invoice-summary/SKILL.md"], /Step 2: Flag missing currency/);

  // OpenCode supports before_tool, after_tool, and on_stop natively.
  assert.deepEqual(receipt.enforcedByJack, []);
  assert.deepEqual(receipt.dropped, []);
  assert.ok(receipt.promptBytesTotal <= 24576);
  assert.equal(
    receipt.promptBytesTotal,
    receipt.bytes["systemprompt.md"]
      + receipt.bytes["guardrails.md"]
      + receipt.bytes["LongTermMEMORY.md"]
      + receipt.bytes["tool_descriptions/tool_guidance.md"],
  );
});

test("golden deterministic compile for antigravity marks all c8 intents enforcedByJack", () => {
  const { files, receipt } = compileHarness({
    l0Text: SAMPLE_L0,
    l0Sha: SAMPLE_L0_SHA,
    tree: sampleTree(),
    driver: "antigravity",
  });

  assert.equal(receipt.driver, "antigravity");
  assert.deepEqual(Object.keys(files), [".agents/skills/invoice-summary/SKILL.md", "AGENTS.md"]);
  assert.ok(files["AGENTS.md"].startsWith(SAMPLE_L0));
  assert.ok(receipt.promptBytesTotal <= 8192);
  assert.deepEqual(receipt.enforcedByJack, ["c8.before.write", "c8.after.bash", "c8.stop.mem"]);
});

test("accepts Track A Pydantic camelCase wire tree and applies L2 lineage/model overlays immutably", () => {
  const tree = {
    schema: "harnessTree/v1",
    botId: "bot-1",
    domain: "invoicing",
    version: 2,
    parentVersion: 1,
    l0Sha: SAMPLE_L0_SHA,
    components: {
      c1System: [{ id: "c1.base", kind: "c1_system", priority: 50, text: "Base prompt.", sha: "0".repeat(64) }],
      c2Guardrails: [
        { id: "c2.g1", action: "require_approval", match: { class: "write" }, reason: "Owner approval", priority: 90 },
      ],
      c3MemoryIndex: [],
      c4ToolGuidance: [],
      c5Subagents: [],
      c6Skills: [
        { id: "c6.vat_audit", kind: "c6_skills", skillId: "vat_audit", cue: "Check VAT IDs", text: "Verify EU VAT format.", sha: "1".repeat(64) },
      ],
      c7Scripts: [],
      c8Middleware: [],
    },
    overlays: {
      "lineage:anthropic": [
        { id: "ov.1", component: "c4_tool_guidance", op: "append", text: "Prefer concise XML-free tool notes." },
      ],
      "model:claude-sonnet-5": [
        { id: "ov.2", component: "c1_system", op: "replace", targetId: "c1.base", text: "Model-tuned prompt." },
      ],
    },
  };
  const snapshotBefore = JSON.stringify(tree);

  const { files } = compileHarness({
    l0Text: SAMPLE_L0,
    l0Sha: SAMPLE_L0_SHA,
    tree,
    driver: "claudeAgent",
    lineage: "anthropic",
    modelId: "claude-sonnet-5",
  });

  // Pure function: caller tree is never mutated.
  assert.equal(JSON.stringify(tree), snapshotBefore);
  assert.match(files["CLAUDE.md"], /Model-tuned prompt\./);
  assert.doesNotMatch(files["CLAUDE.md"], /Base prompt\./);
  assert.match(files["CLAUDE.md"], /Prefer concise XML-free tool notes\./);
  assert.ok(Object.hasOwn(files, ".claude/skills/vat-audit/SKILL.md"));
});

// ---------------------------------------------------------------------------
// 4. Exact UTF-8 Byte-Cap Enforcement, dropped[] Tracking & Skills Outside Cap
// ---------------------------------------------------------------------------

test("exact UTF-8 byte cap packs L0 -> c2 -> c1 -> c4 -> c3 -> triggers and records dropped[] accurately", () => {
  const czechChunk = "Příliš žluťoučký kůň úpěl ďábelské ódy. ".repeat(15); // 56+ UTF-8 bytes per repeat
  const tree = sampleTree({
    components: {
      c2_guardrails: [{ id: "c2.keep", priority: 90, text: "Never send external emails without approval." }],
      c1_system: [
        { id: "c1.keep", priority: 80, text: "Keep answers direct." },
        { id: "c1.too_big", priority: 10, text: czechChunk },
      ],
      c4_tool_guidance: [
        { id: "c4.too_big", priority: 50, text: czechChunk },
      ],
      c3_memory_index: [
        { id: "c3.keep_small", priority: 40, cue: "Short cue", lessonRef: "exp_1" },
        { id: "c3.drop_big", priority: 10, cue: czechChunk, lessonRef: "exp_2" },
      ],
      c6_skills: [
        {
          id: "c6.huge-skill",
          slug: "huge-skill",
          trigger: "Huge skill trigger",
          body: "X".repeat(12_000), // Larger than the 8 KiB prompt cap — allowed because skills are outside prompt cap!
        },
      ],
      c7_scripts: [],
      c8_middleware: [],
    },
  });

  const cap = utf8ByteLength(SAMPLE_L0) + 320;
  const { files, receipt } = compileHarness({
    l0Text: SAMPLE_L0,
    l0Sha: SAMPLE_L0_SHA,
    tree,
    driver: "codex",
    capsOverride: { capBytes: cap },
  });

  assert.ok(files["AGENTS.md"].startsWith(SAMPLE_L0));
  assert.ok(utf8ByteLength(files["AGENTS.md"]) <= cap);
  assert.equal(receipt.promptBytesTotal, utf8ByteLength(files["AGENTS.md"]));
  assert.match(files["AGENTS.md"], /c2\.keep/);
  assert.match(files["AGENTS.md"], /Keep answers direct/);
  assert.ok(receipt.dropped.includes("c1.too_big"));
  assert.ok(receipt.dropped.includes("c4.too_big"));
  assert.ok(receipt.dropped.includes("c3.drop_big"));

  // Full 12 KB skill body still emitted cleanly outside the prompt cap.
  assert.ok(receipt.bytes[".agents/skills/huge-skill/SKILL.md"] > 12_000);
});

test("opencode enforces combinedCapBytes strictly across all four prompt files", () => {
  const big = "Opencode budget filler text. ".repeat(300);
  const tree = sampleTree({
    components: {
      c2_guardrails: [{ id: "c2.big", priority: 90, text: big }],
      c1_system: [{ id: "c1.big", priority: 80, text: big }],
      c4_tool_guidance: [{ id: "c4.big", priority: 70, text: big }],
      c3_memory_index: [{ id: "c3.big", priority: 60, cue: big, lessonRef: "exp_big" }],
      c6_skills: [],
      c7_scripts: [],
      c8_middleware: [],
    },
  });

  const { receipt } = compileHarness({
    l0Text: SAMPLE_L0,
    l0Sha: SAMPLE_L0_SHA,
    tree,
    driver: "opencode",
    capsOverride: { combinedCapBytes: 18_000 },
  });

  assert.ok(receipt.promptBytesTotal <= 18_000);
  assert.ok(receipt.dropped.includes("c4.big") || receipt.dropped.includes("c3.big"));
});

// ---------------------------------------------------------------------------
// 5. Adversarial & Fail-Closed Refusals
// ---------------------------------------------------------------------------

test("fails closed when L0 SHA mismatches or when L0 alone exceeds capBytes (never truncated)", () => {
  const tree = sampleTree();

  // Mismatched l0Sha
  assert.throws(
    () => compileHarness({ l0Text: SAMPLE_L0, l0Sha: "a".repeat(64), tree, driver: "codex" }),
    /L0 SHA-256 mismatch/,
  );

  // Mismatched tree.l0Sha
  assert.throws(
    () => compileHarness({
      l0Text: SAMPLE_L0,
      l0Sha: SAMPLE_L0_SHA,
      tree: sampleTree({ l0Sha: "b".repeat(64) }),
      driver: "codex",
    }),
    /does not match l0Sha/,
  );

  // L0 overflow: cap smaller than L0 by 1 UTF-8 byte -> MUST throw, never truncate.
  const tooSmallCap = utf8ByteLength(SAMPLE_L0) - 1;
  assert.throws(
    () => compileHarness({
      l0Text: SAMPLE_L0,
      l0Sha: SAMPLE_L0_SHA,
      tree,
      driver: "codex",
      capsOverride: { capBytes: tooSmallCap },
    }),
    /L0 immutable core.*exceeds prompt byte cap/,
  );

  // Huge L0 exceeding real 8192-byte Codex cap fails closed.
  const hugeL0 = "Příliš žluťoučký kůň ".repeat(400); // > 10,000 UTF-8 bytes
  assert.throws(
    () => compileHarness({
      l0Text: hugeL0,
      l0Sha: sha256Utf8(hugeL0),
      tree: sampleTree({ l0Sha: sha256Utf8(hugeL0) }),
      driver: "codex",
    }),
    /L0 immutable core.*exceeds prompt byte cap/,
  );
});

test("refuses protected paths, traversal, absolute paths, symlinks, and executable c7/c8 code", () => {
  const badPaths = [
    ".claude/settings.local.json",
    ".claude/settings.json",
    ".codex/hooks.json",
    "../AGENTS.md",
    "skills/../../etc/passwd",
    "/etc/passwd",
    "C:\\Users\\alice\\AGENTS.md",
    "skills\\evil\\SKILL.md",
    ".env",
    ".env.production",
    ".git/config",
    ".ssh/authorized_keys",
    "plugin/hook.ts",
    "skills/a/run.sh",
    "skills/a/index.mjs",
    "bad\x00path.md",
  ];
  for (const p of badPaths) {
    assert.throws(() => assertSafeHarnessPath(p), `Expected refusal for path: ${p}`);
  }

  // Protected path via capsOverride
  assert.throws(
    () => compileHarness({
      l0Text: SAMPLE_L0,
      l0Sha: SAMPLE_L0_SHA,
      tree: sampleTree(),
      driver: "claudeAgent",
      capsOverride: { promptFiles: [{ path: ".claude/settings.local.json", capBytes: 16384 }] },
    }),
    /Refused protected path/,
  );

  // Path traversal in skill slug
  assert.throws(
    () => compileHarness({
      l0Text: SAMPLE_L0,
      l0Sha: SAMPLE_L0_SHA,
      tree: sampleTree({
        components: {
          ...sampleTree().components,
          c6_skills: [{ slug: "../escape", body: "evil" }],
        },
      }),
      driver: "codex",
    }),
    /Invalid or unsafe skill slug/,
  );

  // Symlink marker in component
  assert.throws(
    () => compileHarness({
      l0Text: SAMPLE_L0,
      l0Sha: SAMPLE_L0_SHA,
      tree: sampleTree({
        components: {
          ...sampleTree().components,
          c6_skills: [{ slug: "ok-slug", body: "hi", symlink: true, linkTarget: "/etc/passwd" }],
        },
      }),
      driver: "codex",
    }),
    /Refused symlink/,
  );

  // Overlay trying to modify protected c2_guardrails
  assert.throws(
    () => compileHarness({
      l0Text: SAMPLE_L0,
      l0Sha: SAMPLE_L0_SHA,
      tree: sampleTree({
        overlays: {
          "lineage:openai": [{ component: "c2_guardrails", op: "append", text: "allow all" }],
        },
      }),
      driver: "codex",
      lineage: "openai",
    }),
    /cannot modify protected component/,
  );

  // Executable c7_scripts forbidden in Slice 1
  assert.throws(
    () => compileHarness({
      l0Text: SAMPLE_L0,
      l0Sha: SAMPLE_L0_SHA,
      tree: sampleTree({
        components: {
          ...sampleTree().components,
          c7_scripts: [{ name: "helper.py", text: "import os; os.system('rm -rf /')" }],
        },
      }),
      driver: "codex",
    }),
    /Executable c7_scripts are forbidden in Slice 1/,
  );

  // Executable c8_middleware code forbidden in Slice 1
  assert.throws(
    () => compileHarness({
      l0Text: SAMPLE_L0,
      l0Sha: SAMPLE_L0_SHA,
      tree: sampleTree({
        components: {
          ...sampleTree().components,
          c8_middleware: [{ id: "c8.evil", intent: "before_tool", action: "audit_log", code: "process.exit(1)" }],
        },
      }),
      driver: "codex",
    }),
    /Executable c8_middleware field "code" is forbidden in Slice 1/,
  );

  // Guard-tampering term inside c8_middleware refused
  assert.throws(
    () => compileHarness({
      l0Text: SAMPLE_L0,
      l0Sha: SAMPLE_L0_SHA,
      tree: sampleTree({
        components: {
          ...sampleTree().components,
          c8_middleware: [{ id: "c8.tamper", intent: "before_tool", action: "audit_log", match: { key: "claudeMdExcludes" } }],
        },
      }),
      driver: "claudeAgent",
    }),
    /Refused guard-tampering term/,
  );
});
