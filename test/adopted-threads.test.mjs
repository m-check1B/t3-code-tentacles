import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isAdoptedThread, readAdoptedThreads } from "../src/adopted-threads.mjs";
import { LoopbackRuntimeAdapter } from "../src/outbound-pairer.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tentacles-adopted-"));
}

test("readAdoptedThreads fails closed on missing, symlinked, or world-readable grant files", () => {
  const dir = makeTempDir();
  try {
    assert.equal(readAdoptedThreads(path.join(dir, "missing.json")).size, 0);

    const insecure = path.join(dir, "insecure.json");
    fs.writeFileSync(
      insecure,
      JSON.stringify({ version: 1, threads: { "t-1": { workspace: dir } } }),
      { mode: 0o644 },
    );
    fs.chmodSync(insecure, 0o644);
    assert.equal(readAdoptedThreads(insecure).size, 0);

    const target = path.join(dir, "real.json");
    fs.writeFileSync(
      target,
      JSON.stringify({ version: 1, threads: { "t-1": { workspace: dir } } }),
      { mode: 0o600 },
    );
    const link = path.join(dir, "link.json");
    fs.symlinkSync(target, link);
    assert.equal(readAdoptedThreads(link).size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("isAdoptedThread admits only exact adopted threadId + matching workspace", () => {
  const dir = makeTempDir();
  const repoA = path.join(dir, "repo-a");
  const repoB = path.join(dir, "repo-b");
  fs.mkdirSync(repoA);
  fs.mkdirSync(repoB);
  const file = path.join(dir, "adopted-threads.json");
  try {
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        threads: {
          "thread-adopted-1": { workspace: repoA },
        },
      }),
      { mode: 0o600 },
    );
    assert.equal(isAdoptedThread("thread-adopted-1", repoA, { file }), true);
    assert.equal(isAdoptedThread("thread-adopted-1", repoB, { file }), false);
    assert.equal(isAdoptedThread("thread-other-2", repoA, { file }), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LoopbackRuntimeAdapter readScopedThread & seats admit adopted external thread without admitting sibling threads", async () => {
  const dir = makeTempDir();
  const userRepo = path.join(dir, "my-app");
  fs.mkdirSync(userRepo);
  const adoptedFile = path.join(dir, "adopted-threads.json");
  try {
    const adoptedId = "11111111-1111-4111-8111-111111111111";
    const siblingId = "22222222-2222-4222-8222-222222222222";
    fs.writeFileSync(
      adoptedFile,
      JSON.stringify({
        version: 1,
        threads: { [adoptedId]: { workspace: userRepo } },
      }),
      { mode: 0o600 },
    );
    const threads = {
      [adoptedId]: { id: adoptedId, projectId: "proj-1", worktreePath: userRepo, title: "External T3" },
      [siblingId]: { id: siblingId, projectId: "proj-1", worktreePath: userRepo, title: "Private sibling" },
    };
    const fakeClient = {
      thread: async (id) => ({ thread: threads[id] }),
      snapshot: async () => ({ projects: [{ id: "proj-1", workspaceRoot: userRepo }], threads: Object.values(threads) }),
    };
    const adapter = new LoopbackRuntimeAdapter({
      client: fakeClient,
      allowedWorkspaces: [],
      adoptedThreadsFile: adoptedFile,
      observeImpl: async () => ({
        projects: [{ id: "proj-1", workspaceRoot: userRepo }],
        threads: Object.values(threads),
        activeTurns: [],
      }),
    });

    const scoped = await adapter.readScopedThread(adoptedId);
    assert.equal(scoped.thread.id, adoptedId);

    await assert.rejects(() => adapter.readScopedThread(siblingId), /outside the Bot workspace root/);

    const seats = await adapter.seats();
    assert.equal(seats.threads.length, 1);
    assert.equal(seats.threads[0].id, adoptedId);

    // Revoking the grant immediately blocks the next RPC.
    fs.writeFileSync(adoptedFile, JSON.stringify({ version: 1, threads: {} }), { mode: 0o600 });
    await assert.rejects(() => adapter.readScopedThread(adoptedId), /outside the Bot workspace root/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
