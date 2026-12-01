import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { canonicalJsonString, utf8ByteLength } from "../src/harness-canonical.mjs";
import { TRAJECTORY_SCHEMA, buildTrajectoryFromEvents, redactText } from "../src/harness-trajectory.mjs";
import { projectThreadEvents, recordThreadEvents } from "../src/thread-events.mjs";

const THREAD_ID = "313a9a59-ff51-405c-a655-d6ef4fc46b3a";
const WHEN = "2026-12-01T08:00:00.000Z";

// ---------------------------------------------------------------------------
// 1. Real thread-events.mjs Journal Integration
// ---------------------------------------------------------------------------

test("buildTrajectoryFromEvents consumes real thread-events.mjs journal output and strips raw artifact bytes", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-traj-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const thread = {
    id: THREAD_ID,
    messages: [
      { id: "m1", role: "user", text: "Summarize invoice INV-42.\nRemember: Always check currency.", createdAt: "2026-12-01T08:00:00.000Z", turnId: "turn-1" },
      { id: "m2", role: "assistant", text: "Invoice INV-42 is missing currency.", createdAt: "2026-12-01T08:00:05.000Z", turnId: "turn-1" },
      { id: "m3", role: "user", text: "Another turn message", createdAt: "2026-12-01T08:01:00.000Z", turnId: "turn-2" },
    ],
    activities: [
      { id: "act1", kind: "tool.completed", summary: "Read invoice INV-42 metadata", createdAt: "2026-12-01T08:00:02.000Z" },
    ],
    session: { status: "ready" },
    latestTurn: { turnId: "turn-1", state: "completed", completedAt: "2026-12-01T08:00:06.000Z" },
  };

  const projected = projectThreadEvents(thread);
  const rawPdf = Buffer.from("RAW_PDF_CANARY_BYTES");
  const rawPdfSha = crypto.createHash("sha256").update(rawPdf).digest("hex");
  // Add an artifact event carrying raw contentBase64 (normalized into blob store by journal).
  projected.events.push({
    eventId: "artifact:abc",
    kind: "artifact",
    occurredAt: "2026-12-01T08:00:03.000Z",
    payload: {
      name: "invoice.pdf",
      mediaType: "application/pdf",
      sha256: rawPdfSha,
      sizeBytes: rawPdf.length,
      contentBase64: rawPdf.toString("base64"),
    },
  });

  const journal = recordThreadEvents(THREAD_ID, projected.events, { directory: dir, state: projected.state });
  // Also include a legacy inline-base64 artifact event directly to prove buildTrajectoryFromEvents strips raw bytes itself.
  const journalWithLegacyInline = [
    ...journal,
    {
      sequence: journal.length + 1,
      eventId: "artifact:legacy-inline",
      kind: "artifact",
      occurredAt: "2026-12-01T08:00:04.000Z",
      payload: {
        name: "legacy.bin",
        mediaType: "application/octet-stream",
        sha256: rawPdfSha,
        sizeBytes: rawPdf.length,
        contentBase64: Buffer.from("LEGACY_INLINE_CANARY_BYTES").toString("base64"),
      },
    },
  ];
  const trajectory = buildTrajectoryFromEvents({
    threadId: THREAD_ID,
    turnId: "turn-1",
    probeRunId: null,
    events: journalWithLegacyInline,
  });

  assert.equal(trajectory.schema, TRAJECTORY_SCHEMA);
  assert.equal(trajectory.threadId, THREAD_ID);
  assert.equal(trajectory.turnId, "turn-1");
  assert.equal(trajectory.probeRunId, null);
  assert.equal(trajectory.outcome, "completed");
  assert.deepEqual(trajectory.sequenceGaps, []);
  assert.equal(trajectory.truncated, false);
  assert.equal(trajectory.droppedSteps, 0);

  // Turn-2 message was filtered out.
  assert.ok(!JSON.stringify(trajectory).includes("Another turn message"));
  // Raw base64 artifact payload was NEVER exported (neither normalized nor legacy inline).
  assert.ok(!JSON.stringify(trajectory).includes("RAW_PDF_CANARY_BYTES"));
  assert.ok(!JSON.stringify(trajectory).includes(Buffer.from("RAW_PDF_CANARY_BYTES").toString("base64")));
  assert.ok(!JSON.stringify(trajectory).includes("LEGACY_INLINE_CANARY_BYTES"));
  assert.ok(!JSON.stringify(trajectory).includes(Buffer.from("LEGACY_INLINE_CANARY_BYTES").toString("base64")));
  // Expected step kinds present.
  assert.ok(trajectory.steps.some((s) => s.kind === "message" && s.role === "user"));
  assert.ok(trajectory.steps.some((s) => s.kind === "message" && s.role === "assistant"));
  assert.ok(trajectory.steps.some((s) => s.kind === "tool" && s.resultExcerpt.includes("INV-42")));
  assert.ok(trajectory.steps.some((s) => s.kind === "artifact" && s.name === "invoice.pdf"));
  assert.ok(trajectory.steps.some((s) => s.kind === "memory" && s.excerpt.includes("Always check currency")));
});

test("probe runs record simulated write intents and hash tool args instead of exporting raw args", () => {
  const events = [
    {
      threadId: THREAD_ID,
      eventId: "tool:1",
      sequence: 1,
      occurredAt: WHEN,
      kind: "tool_summary",
      payload: {
        name: "stripe.refund",
        toolClass: "write",
        args: { invoiceId: "inv_99", apiKey: ["sk", "live", "canarySecretDoNotExport123"].join("_") },
        summary: "Simulated refund for inv_99",
      },
    },
    {
      threadId: THREAD_ID,
      eventId: "turn:p1",
      sequence: 2,
      occurredAt: WHEN,
      kind: "turn_end",
      payload: { turnId: "p1", outcome: "succeeded" },
    },
  ];

  const trajectory = buildTrajectoryFromEvents({
    threadId: THREAD_ID,
    turnId: "p1",
    probeRunId: "probe-01",
    events,
  });

  assert.equal(trajectory.probeRunId, "probe-01");
  assert.equal(trajectory.steps.length, 1);
  assert.equal(trajectory.steps[0].simulated, true);
  assert.equal(trajectory.steps[0].toolClass, "write");
  assert.match(trajectory.steps[0].argsDigest, /^[0-9a-f]{64}$/);
  assert.equal(trajectory.writeIntents.length, 1);
  assert.equal(trajectory.writeIntents[0].name, "stripe.refund");
  assert.ok(!JSON.stringify(trajectory).includes(["sk", "live", "canarySecretDoNotExport123"].join("_")));
});

// ---------------------------------------------------------------------------
// 2. Secret Redaction Canary Suite (Gate G4)
// ---------------------------------------------------------------------------

test("redacts every secret canary (OpenAI, Anthropic, xAI, GitHub, Bearer, PEM, password, token, env, credential paths)", () => {
  const canaries = [
    "sk-proj-CanaryOpenAI998877665544332211",
    "sk-ant-api03-CanaryAnthropic1122334455",
    ["sk", "live", "CanaryStripe99887766554433"].join("_"),
    "xai-CanaryXaiSecret99887766554433",
    "ghp_CanaryGitHubToken1234567890abcd",
    "github_pat_11CANARY_9876543210abcdef",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJjYW5hcnlfdXNlciJ9.CanaryJwtSignature99",
    "MIIEowIBAAKCAQEA_CANARY_PEM_BODY_LINE_1",
    "CanarySuperSecretPass!99",
    "tok_canary_inline_887766",
    "CANARY_ENV_OPENAI_SECRET_42",
    "CanaryDbPassword77",
    "id_rsa",
    ".credentials.json",
    "auth.json",
    "login.keychain-db",
    ".env.production",
  ];

  const events = [
    {
      threadId: THREAD_ID,
      eventId: "message:s1",
      sequence: 1,
      occurredAt: WHEN,
      kind: "message",
      payload: {
        role: "user",
        turnId: "t-sec",
        text: `Keys: sk-proj-CanaryOpenAI998877665544332211 and sk-ant-api03-CanaryAnthropic1122334455 and ${["sk", "live", "CanaryStripe99887766554433"].join("_")}`,
      },
    },
    {
      threadId: THREAD_ID,
      eventId: "tool:s2",
      sequence: 2,
      occurredAt: WHEN,
      kind: "tool_summary",
      payload: {
        summary: `xai-CanaryXaiSecret99887766554433 ghp_CanaryGitHubToken1234567890abcd github_pat_11CANARY_9876543210abcdef`,
      },
    },
    {
      threadId: THREAD_ID,
      eventId: "tool:s3",
      sequence: 3,
      occurredAt: WHEN,
      kind: "tool_summary",
      payload: {
        summary: `Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJjYW5hcnlfdXNlciJ9.CanaryJwtSignature99`,
      },
    },
    {
      threadId: THREAD_ID,
      eventId: "message:s4",
      sequence: 4,
      occurredAt: WHEN,
      kind: "message",
      payload: {
        role: "assistant",
        turnId: "t-sec",
        text: [
          "Found key:",
          "-----BEGIN RSA PRIVATE KEY-----",
          "MIIEowIBAAKCAQEA_CANARY_PEM_BODY_LINE_1",
          "-----END RSA PRIVATE KEY-----",
        ].join("\n"),
      },
    },
    {
      threadId: THREAD_ID,
      eventId: "tool:s5",
      sequence: 5,
      occurredAt: WHEN,
      kind: "tool_summary",
      payload: {
        summary: `password=CanarySuperSecretPass!99 token="tok_canary_inline_887766" OPENAI_API_KEY=CANARY_ENV_OPENAI_SECRET_42 postgres://admin:CanaryDbPassword77@db.local/app`,
      },
    },
    {
      threadId: THREAD_ID,
      eventId: "tool:s6",
      sequence: 6,
      occurredAt: WHEN,
      kind: "tool_summary",
      payload: {
        summary: `Read /Users/alice/.ssh/id_rsa /Users/alice/.aws/credentials ~/.claude/.credentials.json /Users/alice/.codex/auth.json /Users/alice/Library/Keychains/login.keychain-db /srv/app/.env.production`,
      },
    },
  ];

  const trajectory = buildTrajectoryFromEvents({
    threadId: THREAD_ID,
    turnId: "t-sec",
    events,
    home: "/Users/alice",
  });

  const serialized = JSON.stringify(trajectory);
  for (const canary of canaries) {
    assert.equal(serialized.includes(canary), false, `Canary leaked into trajectory: ${canary}`);
  }
  assert.equal(serialized.includes("/Users/alice"), false, "Home directory path leaked");
  assert.ok(trajectory.redactions >= 14, `Expected >= 14 redactions, got ${trajectory.redactions}`);
});

test("redacts secrets BEFORE truncating to maxExcerptChars so boundary-straddling secrets never leak a prefix", () => {
  const prefix = "A".repeat(390);
  const text = `${prefix} sk-proj-BoundaryCanarySecret9988776655443322`;
  const trajectory = buildTrajectoryFromEvents({
    threadId: THREAD_ID,
    turnId: "t-bound",
    maxExcerptChars: 400,
    events: [
      {
        threadId: THREAD_ID,
        eventId: "message:b1",
        sequence: 1,
        occurredAt: WHEN,
        kind: "message",
        payload: { role: "user", turnId: "t-bound", text },
      },
    ],
  });

  const excerpt = trajectory.steps[0].excerpt;
  assert.ok(excerpt.length <= 400);
  assert.equal(excerpt.includes("sk-proj"), false);
  assert.equal(excerpt.includes("BoundaryCanary"), false);
  assert.equal(trajectory.redactions, 1);

  // Truncated PEM private key without END marker is still completely redacted.
  const partialPem = redactText("prefix -----BEGIN EC PRIVATE KEY-----\nMHcCAQEEI_CANARY_KEY_DATA");
  assert.equal(partialPem.text.includes("CANARY_KEY_DATA"), false);
  assert.equal(partialPem.redactions, 1);
});

// ---------------------------------------------------------------------------
// 3. Sequence Gap Detection
// ---------------------------------------------------------------------------

test("detects missing, leading, and duplicate sequence numbers while accepting resumed cursors", () => {
  const mkEvent = (sequence) => ({
    threadId: THREAD_ID,
    eventId: `tool:${sequence}`,
    sequence,
    occurredAt: WHEN,
    kind: "tool_summary",
    payload: { summary: `step ${sequence}` },
  });

  const contiguous = buildTrajectoryFromEvents({
    threadId: THREAD_ID,
    turnId: "t1",
    events: [mkEvent(1), mkEvent(2), mkEvent(3)],
  });
  assert.deepEqual(contiguous.sequenceGaps, []);

  const middleGaps = buildTrajectoryFromEvents({
    threadId: THREAD_ID,
    turnId: "t1",
    events: [mkEvent(1), mkEvent(2), mkEvent(5), mkEvent(6), mkEvent(9)],
  });
  assert.deepEqual(middleGaps.sequenceGaps, [3, 4, 7, 8]);

  const leadingGap = buildTrajectoryFromEvents({
    threadId: THREAD_ID,
    turnId: "t1",
    events: [mkEvent(3), mkEvent(4)],
  });
  assert.deepEqual(leadingGap.sequenceGaps, [1, 2]);

  const resumedOk = buildTrajectoryFromEvents({
    threadId: THREAD_ID,
    turnId: "t1",
    afterSequence: 10,
    events: [mkEvent(11), mkEvent(12), mkEvent(13)],
  });
  assert.deepEqual(resumedOk.sequenceGaps, []);

  const duplicate = buildTrajectoryFromEvents({
    threadId: THREAD_ID,
    turnId: "t1",
    events: [mkEvent(1), mkEvent(2), mkEvent(2)],
  });
  assert.deepEqual(duplicate.sequenceGaps, [3]);
});

// ---------------------------------------------------------------------------
// 4. Strict Total Size Cap (maxBytes)
// ---------------------------------------------------------------------------

test("strictly enforces maxBytes UTF-8 cap with Czech multi-byte text and reports droppedSteps", () => {
  const events = Array.from({ length: 120 }, (_, i) => ({
    threadId: THREAD_ID,
    eventId: `message:${i + 1}`,
    sequence: i + 1,
    occurredAt: WHEN,
    kind: "message",
    payload: {
      role: i % 2 === 0 ? "user" : "assistant",
      turnId: "t-cap",
      text: `Krok ${i + 1}: Příliš žluťoučký kůň úpěl ďábelské ódy — kontrola faktury č. ${i + 1000}.`,
    },
  }));

  const cap = 2048;
  const trajectory = buildTrajectoryFromEvents({
    threadId: THREAD_ID,
    turnId: "t-cap",
    events,
    maxBytes: cap,
  });

  const canonicalBytes = utf8ByteLength(canonicalJsonString(trajectory));
  const jsonBytes = utf8ByteLength(JSON.stringify(trajectory));
  assert.ok(canonicalBytes <= cap, `canonicalBytes ${canonicalBytes} exceeded ${cap}`);
  assert.ok(jsonBytes <= cap, `jsonBytes ${jsonBytes} exceeded ${cap}`);
  assert.equal(trajectory.truncated, true);
  assert.ok(trajectory.steps.length > 0);
  assert.equal(trajectory.droppedSteps, events.length - trajectory.steps.length);
  assert.ok(trajectory.droppedSteps > 0);

  // Too-small maxBytes fails closed.
  assert.throws(
    () => buildTrajectoryFromEvents({ threadId: THREAD_ID, turnId: "t-cap", events, maxBytes: 128 }),
    /exceeds maxBytes/,
  );
});
