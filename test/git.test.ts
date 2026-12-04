import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { afterEach, describe, it } from "node:test";
import type { ExecResult } from "@earendil-works/pi-coding-agent";
import {
  IncompleteGitOutput,
  collectGitDiff,
  collectModifiedFiles,
  collectModifiedFilesStrict,
  fingerprintWorkspace,
  getGitDir,
  getGitHead,
  getGitRoot,
  getGitStatus,
  validateCleanGit,
  type Exec,
} from "../src/git.js";
import { runCheckCommand } from "../src/checks.js";

const temporaryRepos: string[] = [];
afterEach(() => {
  while (temporaryRepos.length > 0) fs.rmSync(temporaryRepos.pop()!, { recursive: true, force: true });
});

function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-conduct-git-"));
  temporaryRepos.push(dir);
  return dir;
}

function git(repo: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf-8" });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
}

function result(stdout: string, code = 0, extra: Partial<ExecResult> = {}): ExecResult {
  return { stdout, stderr: "", code, killed: false, truncated: false, ...extra };
}

/** A repository with one commit, so diff and status have something to report. */
function repository(): string {
  const repo = temp();
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.name", "Test"]);
  git(repo, ["config", "user.email", "test@example.invalid"]);
  fs.writeFileSync(path.join(repo, "tracked.txt"), "before\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "initial"]);
  return repo;
}

/**
 * A real Git executor. Honors the `cwd` option the way `pi.exec` does, because Conduct pins the
 * Git snapshot commands to the repository root and a stub that ignores it would test a different
 * program than ships.
 */
function realExec(repo: string): Exec {
  return async (command, args, options) => {
    const spawned = spawnSync(command, args, {
      cwd: options?.cwd ?? repo,
      encoding: "utf-8",
    });
    return {
      code: spawned.status ?? 1,
      stdout: spawned.stdout ?? "",
      stderr: spawned.stderr ?? "",
      killed: false,
      truncated: false,
    };
  };
}

describe("incomplete Git output", () => {
  it("refuses a truncated diff instead of returning a partial one", async () => {
    const repo = repository();
    fs.writeFileSync(path.join(repo, "tracked.txt"), "after\n");
    // Pi caps pi.exec() output: truncated stdout with a nonzero code and no error thrown.
    const capped: Exec = async (command, args) => {
      const real = await realExec(repo)(command, args);
      if (args[0] === "diff" && !args.includes("--stat") && !args.includes("--name-only")) {
        return result(`${real.stdout.slice(0, 40)}\n...cut off...`, 1, { truncated: true });
      }
      return real;
    };
    await assert.rejects(() => collectGitDiff(capped), IncompleteGitOutput);
    // The complete repository still yields a diff, so the guard is about the cap, not the setup.
    const diff = await collectGitDiff(realExec(repo));
    assert.match(diff.diff, /after/);
  });

  it("does not fingerprint a workspace whose diff was truncated", async () => {
    const repo = repository();
    fs.writeFileSync(path.join(repo, "tracked.txt"), "after\n");
    const capped: Exec = async (command, args) => {
      const real = await realExec(repo)(command, args);
      return args[0] === "diff" && !args.includes("--stat") && !args.includes("--name-only")
        ? result("diff --git a/tracked.txt", 1, { truncated: true })
        : real;
    };
    // A partial diff hashed as a checkpoint would let a changed tree resume as unchanged.
    await assert.rejects(() => fingerprintWorkspace(capped, []), IncompleteGitOutput);
    assert.equal(typeof await fingerprintWorkspace(realExec(repo), []), "string");
  });

  it("reports a clean tree as unknown rather than clean when status fails", async () => {
    const repo = repository();
    // An empty stdout from a failed status used to read as "nothing to report", i.e. clean.
    for (const failure of [
      result("", 128, { stderr: "fatal: not a git repository" }),
      result(" M tracked.txt\n", 1, { truncated: true }),
      result("", 0, { killed: true }),
    ]) {
      const exec: Exec = async () => failure;
      const checked = await validateCleanGit(exec);
      assert.equal(checked.clean, false, `expected fail-closed for code ${failure.code}`);
      assert.match(checked.error ?? "", /IncompleteGitOutput|exited with code|terminated|Incomplete Git output|maxBuffer/i);
    }
    const clean = await validateCleanGit(realExec(repo));
    assert.equal(clean.clean, true);
    assert.equal(clean.error, undefined);
  });

  it("fails closed on a dirty tree that Pi truncated", async () => {
    const repo = repository();
    fs.writeFileSync(path.join(repo, "tracked.txt"), "after\n");
    const exec: Exec = async () => result(" M tracked.txt", 1, { truncated: true });
    assert.equal((await validateCleanGit(exec)).clean, false);
  });

  it("refuses an unreadable HEAD instead of comparing two empty strings", async () => {
    const repo = repository();
    const broken: Exec = async () => result("", 128, { stderr: "fatal: not a git repository" });
    await assert.rejects(() => getGitHead(broken), IncompleteGitOutput);
    const capped: Exec = async () => result("", 0, { truncated: true });
    await assert.rejects(() => getGitHead(capped), IncompleteGitOutput);
    assert.match(await getGitHead(realExec(repo)), /^[0-9a-f]{40}$/);
  });

  it("treats a repository with no commits as empty rather than broken", async () => {
    // `rev-parse --verify -q` exits 1 with no output for an unborn branch; a run must still start.
    const repo = temp();
    git(repo, ["init", "-q"]);
    assert.equal(await getGitHead(realExec(repo)), "");
  });

  it("still returns an empty list for display when the file list cannot be read", async () => {
    const repo = repository();
    const capped: Exec = async (command, args) => {
      const real = await realExec(repo)(command, args);
      return args.includes("--name-only") ? result("", 1, { truncated: true }) : real;
    };
    // Display paths degrade quietly; the strict callers above do not.
    assert.deepEqual(await collectModifiedFiles(capped, []), []);
  });

  it("surfaces status text when git answers", async () => {
    const repo = repository();
    fs.writeFileSync(path.join(repo, "tracked.txt"), "after\n");
    assert.match(await getGitStatus(true, realExec(repo)), /tracked\.txt/);
  });
});

describe("Git filenames that are not line-oriented", () => {
  // Git quotes any non-ASCII or unusual name by default (core.quotePath), so "café.txt" arrives as
  // "caf\303\251.txt". Splitting on newlines kept that text verbatim: the fingerprint never changed
  // and the patch said "Could not stat untracked file". Only -z output carries the real bytes.
  const names = ["café.txt", "spaced name.txt", "quote'd.txt"];

  it("lists untracked names with their real bytes", async () => {
    const repo = repository();
    for (const name of names) fs.writeFileSync(path.join(repo, name), "new\n");
    const listed = await collectModifiedFilesStrict(realExec(repo), []);
    for (const name of names) assert.ok(listed.includes(name), `${name} was listed`);
    assert.equal(listed.length, names.length, `no quoting artifacts leaked in: ${JSON.stringify(listed)}`);
  });

  it("changes the workspace fingerprint when such a file is edited", async () => {
    const repo = repository();
    for (const name of names) fs.writeFileSync(path.join(repo, name), "new\n");
    const exec = realExec(repo);
    const before = await fingerprintWorkspace(exec, []);
    for (const name of names) fs.appendFileSync(path.join(repo, name), "more\n");
    const after = await fingerprintWorkspace(exec, []);
    assert.notEqual(before, after, "editing an untracked file must change the fingerprint");
  });

  it("patches untracked files with the real path and content", async () => {
    const repo = repository();
    fs.writeFileSync(path.join(repo, "café.txt"), "un texte\nseconde ligne\n");

    // Assert on the generated patch itself: an untracked file has no Git diff, so this is the only
    // place its content reaches the review artifact.
    const { diff } = await collectGitDiff(realExec(repo), []);
    assert.match(diff, /diff --git a\/café\.txt b\/café\.txt/, "patch names the real file");
    assert.match(diff, /\+un texte/, "patch carries the first line");
    assert.match(diff, /\+seconde ligne/, "patch carries every line");
    assert.doesNotMatch(diff, /Could not stat|unsafe untracked path|not a regular file/, "path resolved");
    assert.doesNotMatch(diff, /\\3/, "no octal quoting leaked into the patch");
  });
});

describe("runs started in a Git subdirectory", () => {
  // `git ls-files` reports paths relative to its working directory while `git diff` and `git status`
  // report repo-root-relative paths, and `-- .` limits the diff to the current directory. Conduct
  // resolves every listed path against the root, so a run started in `repo/pkg` hashed
  // `repo/café.txt` for a file at `repo/pkg/café.txt` — a missing path, which made the fingerprint
  // blind to the edit — and dropped changes made outside `pkg` from the diff entirely.
  function nestedRepository(): string {
    const repo = repository();
    fs.mkdirSync(path.join(repo, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(repo, "pkg", "mod.txt"), "module\n");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "before\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-qm", "add pkg"]);
    return repo;
  }

  it("fingerprints an untracked file edited inside the subdirectory", async () => {
    const repo = nestedRepository();
    const from = path.join(repo, "pkg");
    const exec = realExec(from);
    const file = path.join(from, "café.txt");

    fs.writeFileSync(file, "first\n");
    const before = await fingerprintWorkspace(exec, []);
    fs.appendFileSync(file, "second line\n");
    const after = await fingerprintWorkspace(exec, []);

    assert.notEqual(before, after, "editing an untracked nested file must change the fingerprint");
  });

  it("patches a nested untracked file under its repository-relative path", async () => {
    const repo = nestedRepository();
    const from = path.join(repo, "pkg");
    fs.writeFileSync(path.join(from, "café.txt"), "nested content\n");

    const { diff } = await collectGitDiff(realExec(from), []);
    assert.match(diff, /diff --git a\/pkg\/café\.txt b\/pkg\/café\.txt/, "path is repo-root-relative");
    assert.match(diff, /\+nested content/, "patch carries the file content");
    assert.doesNotMatch(diff, /Could not stat/, "the synthesized patch resolved the file");
  });

  it("sees changes made outside the subdirectory", async () => {
    const repo = nestedRepository();
    const exec = realExec(path.join(repo, "pkg"));
    // Real runs exclude the artifact directory, which is what makes the `-- .` pathspec appear.
    // Without an exclusion there is no pathspec and the diff covers the whole repository by
    // accident, so this test would pass against the bug.
    const runDir = path.join(repo, ".pi", "conduct", "runs", "run-1");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, "state.json"), "{}\n");

    fs.appendFileSync(path.join(repo, "tracked.txt"), "edited outside pkg\n");

    const { diff } = await collectGitDiff(exec, [runDir]);
    assert.match(diff, /\+edited outside pkg/, "a change outside the run directory is not dropped");
    assert.doesNotMatch(diff, /state\.json/, "the run directory is still excluded");
    assert.ok(
      (await collectModifiedFilesStrict(exec, [runDir])).includes("tracked.txt"),
      "the listing is root-relative too",
    );
  });

  it("excludes the run directory using repository-relative paths", async () => {
    const repo = nestedRepository();
    const from = path.join(repo, "pkg");
    const runDir = path.join(repo, ".pi", "conduct", "runs", "run-1");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, "state.json"), "{}\n");
    fs.writeFileSync(path.join(from, "pkg.txt"), "keep me\n");

    const exec = realExec(from);
    const { diff } = await collectGitDiff(exec, [runDir]);
    assert.doesNotMatch(diff, /state\.json/, "the run directory stays out of the diff");
    assert.match(diff, /keep me/, "the nested change outside the run directory is kept");
  });
});

describe("repository paths with trailing whitespace", () => {
  // `getGitRoot` used to `trim()` its answer, so a directory whose name ends in a space resolved to
  // a path that does not exist and every snapshot command failed to spawn. Only Git's line ending
  // may be stripped from a path.
  function spaceSuffixedRepository(): string {
    // \u0020 is a real trailing space. A plain literal would be invisible and easy to lose, and the
    // whole point of the test is that this character survives.
    const repo = `${temp()}/repo\u0020`;
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.name", "Test"]);
    git(repo, ["config", "user.email", "test@example.invalid"]);
    fs.writeFileSync(path.join(repo, "t.txt"), "before\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-qm", "initial"]);
    return repo;
  }

  it("keeps the trailing space in the repository root and git dir", async () => {
    const repo = spaceSuffixedRepository();
    const exec = realExec(repo);
    assert.equal(await getGitRoot(exec), repo);
    assert.equal(await getGitDir(exec), path.join(repo, ".git"));
  });

  it("fingerprints and diffs a repository whose name ends in a space", async () => {
    const repo = spaceSuffixedRepository();
    const exec = realExec(repo);

    fs.writeFileSync(path.join(repo, "new.txt"), "content\n");
    const before = await fingerprintWorkspace(exec, []);
    fs.appendFileSync(path.join(repo, "new.txt"), "more\n");
    const after = await fingerprintWorkspace(exec, []);

    assert.notEqual(before, after, "the snapshot ran and saw the change");
    const { diff } = await collectGitDiff(exec, []);
    assert.match(diff, /\+more/, "the patch carries the new content");
    assert.doesNotMatch(diff, /Could not stat/, "the synthesized patch resolved the file");
  });

  it("still treats a blank answer as not a repository", async () => {
    for (const stdout of ["\n", "  \n", ""]){
      const blank: Exec = async () => result(stdout);
      assert.equal(await getGitRoot(blank), null, JSON.stringify(stdout));
      assert.equal(await getGitDir(blank), null, JSON.stringify(stdout));
    }
  });
});

describe("truncated check output", () => {
  it("marks a capped check so the artifact is not presented as full output", async () => {
    const exec: Exec = async () => result("partial line", 1, { truncated: true });
    const check = await runCheckCommand("noisy-test", exec);
    assert.equal(check.outputTruncated, true);
    assert.equal(check.exitCode, 1);

    const ok: Exec = async () => result("all good", 0);
    assert.equal((await runCheckCommand("quiet-test", ok)).outputTruncated, undefined);
  });
});