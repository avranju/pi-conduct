import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { it } from "node:test";
import type { Exec } from "../src/git.js";
import { cleanupReviewObjects, collectReviewDiff } from "../src/review-diff.js";
import { tempDirectory } from "./helpers.js";

it("compares the actual successive worktrees, including untracked files and reversions, without touching the index", async () => {
  const cwd = tempDirectory();
  const root = path.join(cwd, ".pi", "run with spaces");
  const exec: Exec = async (command, args) => {
    const result = spawnSync(command, args, { cwd, encoding: "utf8" });
    return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "", killed: false, truncated: false };
  };
  const git = async (...args: string[]) => {
    const result = await exec("git", args);
    assert.equal(result.code, 0, result.stderr);
    return result.stdout;
  };
  const write = (name: string, body: string) => fs.writeFileSync(path.join(cwd, name), body);
  try {
    await git("init", "-q");
    write("restore.txt", "base\n");
    write("constant.txt", "old\n");
    await git("add", ".");
    await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
    await git("config", "core.splitIndex", "true");
    write("restore.txt", "first\n");
    write("constant.txt", "unchanged since review 1\n");
    write("untracked space.txt", "untracked old\n");
    await git("add", "restore.txt");
    fs.mkdirSync(root, { recursive: true });
    write(".pi/run with spaces/prompt.md", "not workspace content\n");
    const index = fs.readFileSync(path.join(cwd, ".git/index"));
    const first = await collectReviewDiff(exec, root, "original full patch");
    assert.equal(first.kind, "base");
    assert.equal(first.text, "original full patch");
    assert.ok(first.tree, first.note);
    write("restore.txt", "base\n");
    write("untracked space.txt", "untracked new\n");
    fs.appendFileSync(path.join(cwd, ".git/info/exclude"), "\n.pi/\n");
    write(".pi/run with spaces/prompt.md", "still not workspace content\n");
    const second = await collectReviewDiff(exec, root, "wrong patch", first.tree);
    assert.equal(second.kind, "incremental", second.note);
    assert.match(second.text, /-first\n\+base/);
    assert.match(second.text, /-untracked old\n\+untracked new/);
    assert.doesNotMatch(second.text, /constant.txt|prompt.md|wrong patch/);
    assert.deepEqual(fs.readFileSync(path.join(cwd, ".git/index")), index);
    assert.equal((await collectReviewDiff(exec, root, "unused", second.tree)).text, "");
    assert.equal((await collectReviewDiff(exec, root, "fallback", "invalid tree")).text, "fallback");

    // Advancing to a third snapshot prunes the first snapshot so at most baseline + current remain.
    write("untracked space.txt", "untracked third\n");
    const third = await collectReviewDiff(exec, root, "unused", second.tree);
    assert.equal(third.kind, "incremental", third.note);
    const snapshotDirs = fs.readdirSync(path.join(root, "review-objects")).filter((name) => name.startsWith("tree-"));
    assert.ok(snapshotDirs.length <= 2, `expected <= 2 snapshot dirs, got ${snapshotDirs.length}`);
    assert.ok(!snapshotDirs.includes(`tree-${first.tree}`));

    // Oversized modified/untracked files skip snapshotting and fall back cleanly.
    write("big.bin", "z".repeat(2048));
    const skipped = await collectReviewDiff(exec, root, "base fallback", third.tree, undefined, 1024);
    assert.equal(skipped.kind, "base");
    assert.equal(skipped.text, "base fallback");
    assert.match(skipped.note ?? "", /snapshot size limit/);

    // Terminal cleanup removes review-objects completely.
    await cleanupReviewObjects(root);
    assert.equal(fs.existsSync(path.join(root, "review-objects")), false);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});
