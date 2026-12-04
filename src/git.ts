import type { ExecOptions, ExecResult } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";

// ============================================================================
// Git Utilities (§8)
// ============================================================================

/** Shell executor shape (matches ExtensionAPI.exec). */
export type Exec = (command: string, args: string[], options?: ExecOptions) => Promise<ExecResult>;

/**
 * Raised when Git output cannot be treated as complete, so callers must not present a
 * partial diff as the workspace state or hash it as a resume checkpoint.
 *
 * Pi caps `pi.exec()` output at `maxBuffer`: it reports `truncated: true` with an incomplete
 * `stdout`/`stderr` and a nonzero `code`. A large change therefore produces a partial diff that
 * is indistinguishable from a complete one unless the flag is checked.
 */
export class IncompleteGitOutput extends Error {
  constructor(readonly command: readonly string[], reason: string) {
    super(`Incomplete Git output for "git ${command.join(" ")}": ${reason}`);
    this.name = "IncompleteGitOutput";
  }
}

/**
 * Reject results whose stdout cannot be trusted as the whole answer: a non-zero exit, a signal
 * kill, a timeout, or output over `maxBuffer`. Git data feeds review artifacts and the workspace
 * fingerprint, so an incomplete result must fail closed instead of looking like a clean tree.
 */
function requireComplete(result: ExecResult, command: readonly string[], context: string): void {
  if (result.truncated) {
    throw new IncompleteGitOutput(command, `output exceeded Pi's maxBuffer, so ${context} is incomplete`);
  }
  if (result.killed) {
    throw new IncompleteGitOutput(command, `the command was terminated before it finished (${context} is incomplete)`);
  }
  if (result.code !== 0) {
    throw new IncompleteGitOutput(command, `"git ${command.join(" ")}" exited with code ${result.code}: ${result.stderr.trim() || "no stderr"}`);
  }
}

/**
 * Read a single-value Git answer, dropping only the line terminator Git appends.
 *
 * Do not `trim()` these. A path may legally end in a space, and stripping it yielded a working
 * directory that does not exist, so every snapshot command failed to spawn; the line ending is the
 * only part of the output that is not the answer.
 */
function gitLine(text: string): string {
  return text.replace(/\r?\n$/, "");
}

/**
 * A single-value Git path answer, or null when Git gave nothing usable.
 *
 * Whitespace-only output means "no answer" — callers treat a falsy root as "not a repository" —
 * but a value that does carry meaning is returned exactly as Git sent it, trailing space included.
 */
function gitPath(exec: Exec, args: string[]): Promise<string | null> {
  return (async () => {
    try {
      const result = await exec("git", args, { timeout: 5_000 });
      if (result.code !== 0) return null;
      const value = gitLine(result.stdout);
      return value.trim() === "" ? null : value;
    } catch {
      return null;
    }
  })();
}

/** Porcelain status lines, or a throw when status is unavailable, killed, or truncated. */
/**
 * The absolute `.git` directory, where Conduct keeps its cross-instance repository lock.
 */
export async function getGitDir(exec: Exec): Promise<string | null> {
  return gitPath(exec, ["rev-parse", "--absolute-git-dir"]);
}

export async function getGitStatus(porcelain: boolean, exec: Exec): Promise<string> {
  const args = porcelain ? ["status", "--porcelain"] : ["status"];
  const result = await exec("git", args, { timeout: 10_000 });
  requireComplete(result, args, "the working tree status");
  return result.stdout;
}

export async function isGitRepo(exec: Exec): Promise<boolean> {
  try {
    const result = await exec("git", ["rev-parse", "--show-toplevel"], { timeout: 5_000 });
    return result.code === 0;
  } catch {
    return false;
  }
}

/**
 * Whether the working tree is clean. Fails closed: an unavailable, killed, or truncated status is
 * reported as not clean, because Conduct must not treat an unanswerable question as permission.
 */
export async function validateCleanGit(exec: Exec): Promise<{
  clean: boolean;
  status: string;
  /** Why cleanliness could not be determined; `undefined` when Git answered. */
  error?: string;
}> {
  try {
    const status = await getGitStatus(true, exec);
    return { clean: status.trim() === "", status };
  } catch (error) {
    return {
      clean: false,
      status: "",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Run every Git snapshot command from the repository root.
 *
 * A run can start in a subdirectory, and the three sources of workspace state disagree about which
 * path base they use: `git diff` and `git status` report repo-root-relative paths, `git ls-files`
 * reports paths relative to its working directory, and `git diff -- .` limits the diff to the
 * current directory. Conduct reads all of them together and resolves the result against the root,
 * so a run started in `repo/pkg` would fingerprint `repo/café.txt` for a file that is really
 * `repo/pkg/café.txt` — silently hashing a missing path — while changes anywhere outside `pkg`
 * dropped out of the diff entirely. Pinning the working directory makes the listings, the
 * exclusions, and the file reads share one base.
 */
function atRoot(exec: Exec, root: string): Exec {
  return (command, args, options) => exec(command, args, { ...options, cwd: root });
}

/**
 * The full implementation diff and its stat summary. Throws `IncompleteGitOutput` when any part
 * is unavailable, killed, or truncated, so a partial diff is never saved as the review artifact
 * nor hashed as a resume checkpoint.
 */
export async function collectGitDiff(
  exec: Exec,
  excludePaths: string[] = [],
): Promise<{ diff: string; stat: string }> {
  // Outside a repository every command fails anyway; keep the caller's directory in that case.
  const root = await getGitRoot(exec);
  const git = root ? atRoot(exec, root) : exec;
  const pathspec = await buildExcludePathspec(git, excludePaths);
  const pathArgs = pathspec.length > 0 ? ["--", ".", ...pathspec] : [];
  const [unstagedDiff, stagedDiff, unstagedStat, stagedStat, untracked] = await Promise.all([
    git("git", ["diff", ...pathArgs], { timeout: 15_000 }),
    git("git", ["diff", "--cached", ...pathArgs], { timeout: 15_000 }),
    git("git", ["diff", "--stat", ...pathArgs], { timeout: 10_000 }),
    git("git", ["diff", "--cached", "--stat", ...pathArgs], { timeout: 10_000 }),
    collectUntrackedFiles(git, excludePaths),
  ]);
  for (const [result, args, context] of [
    [unstagedDiff, ["diff", ...pathArgs], "the unstaged diff"],
    [stagedDiff, ["diff", "--cached", ...pathArgs], "the staged diff"],
    [unstagedStat, ["diff", "--stat", ...pathArgs], "the unstaged diff stat"],
    [stagedStat, ["diff", "--cached", "--stat", ...pathArgs], "the staged diff stat"],
  ] as const) {
    requireComplete(result, args, context);
  }

  const untrackedDiff = buildUntrackedDiff(root ?? "", untracked);
  const untrackedStat = await buildUntrackedStat(root, untracked);

  return {
    diff: joinNonEmpty([
      unstagedDiff.stdout,
      stagedDiff.stdout,
      untrackedDiff,
    ]),
    stat: joinNonEmpty([
      unstagedStat.stdout,
      stagedStat.stdout ? `# Staged changes\n${stagedStat.stdout}` : "",
      untrackedStat,
    ]),
  };
}

/**
 * Best-effort stat summary for display only. Unlike `collectGitDiff`, an incomplete result yields
 * "" so a presentation path cannot fail a run; callers that need the workspace state must use
 * `collectGitDiff` or `fingerprintWorkspace`, which fail closed.
 */
export async function collectGitDiffStat(
  exec: Exec,
  excludePaths: string[] = [],
): Promise<string> {
  try {
    const diff = await collectGitDiff(exec, excludePaths);
    return diff.stat;
  } catch {
    return "";
  }
}

/**
 * Modified, staged, and untracked file paths. Throws `IncompleteGitOutput` when the listing is
 * unavailable, killed, or truncated; `collectModifiedFiles` downgrades that to "" for display.
 */
export async function collectModifiedFilesStrict(
  exec: Exec,
  excludePaths: string[] = [],
): Promise<string[]> {
  const root = await getGitRoot(exec);
  // Same path base as the diff: a subdirectory listing would name `café.txt` for `pkg/café.txt`.
  const git = root ? atRoot(exec, root) : exec;
  const pathspec = await buildExcludePathspec(git, excludePaths);
  const pathArgs = pathspec.length > 0 ? ["--", ".", ...pathspec] : [];
  const unstagedArgs = ["diff", "--name-only", "-z", ...pathArgs];
  const stagedArgs = ["diff", "--cached", "--name-only", "-z", ...pathArgs];
  const [unstaged, staged, untracked] = await Promise.all([
    git("git", unstagedArgs, { timeout: 10_000 }),
    git("git", stagedArgs, { timeout: 10_000 }),
    collectUntrackedFiles(git, excludePaths),
  ]);
  requireComplete(unstaged, unstagedArgs, "the modified file list");
  requireComplete(staged, stagedArgs, "the staged file list");
  const files = [
    ...splitPaths(unstaged.stdout),
    ...splitPaths(staged.stdout),
    ...untracked,
  ];
  return [...new Set(files)].sort();
}

/** Best-effort modified file list for display; "" when Git cannot answer completely. */
export async function collectModifiedFiles(
  exec: Exec,
  excludePaths: string[] = [],
): Promise<string[]> {
  try {
    return await collectModifiedFilesStrict(exec, excludePaths);
  } catch {
    return [];
  }
}

export async function getGitRoot(exec: Exec): Promise<string | null> {
  return gitPath(exec, ["rev-parse", "--show-toplevel"]);
}

/**
 * The current HEAD commit, or "" while the repository has no commits yet.
 *
 * Throws instead of returning "" when HEAD cannot be read, because an empty HEAD would compare
 * equal to another empty HEAD and pass the resume safety check vacuously. `--verify -q` keeps the
 * two apart: an unborn branch exits 1 with no output, while a broken repository exits 128 with a
 * message on stderr.
 */
export async function getGitHead(exec: Exec): Promise<string> {
  const args = ["rev-parse", "--verify", "-q", "HEAD"];
  const result = await exec("git", args, { timeout: 5_000 });
  if (result.truncated || result.killed) {
    throw new IncompleteGitOutput(args, "the repository HEAD could not be read completely");
  }
  if (result.code === 0) {
    const head = gitLine(result.stdout);
    if (!head) throw new IncompleteGitOutput(args, "git reported an empty HEAD");
    return head;
  }
  // Exit 1 with nothing on stderr is git's quiet "no commits yet", a real state rather than a fault.
  if (result.code === 1 && !result.stderr.trim()) return "";
  throw new IncompleteGitOutput(
    args,
    `"git ${args.join(" ")}" exited with code ${result.code}: ${result.stderr.trim() || "no stderr"}`,
  );
}

export async function fingerprintWorkspace(
  exec: Exec,
  excludePaths: string[] = [],
): Promise<string> {
  const root = await getGitRoot(exec);
  if (!root) throw new Error("Cannot fingerprint a non-git workspace");
  // Every part must be complete: this hash is the resume checkpoint, and a partial diff or an
  // empty file list would let a changed workspace hash to the saved value and resume unsafely.
  const [head, diff, files] = await Promise.all([
    getGitHead(exec),
    collectGitDiff(exec, excludePaths),
    collectModifiedFilesStrict(exec, excludePaths),
  ]);
  const hash = createHash("sha256");
  hash.update(`HEAD\0${head}\0DIFF\0${diff.diff}\0`);
  for (const file of files) {
    hash.update(`PATH\0${file}\0`);
    const fullPath = path.join(root, file);
    try {
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) hash.update(`LINK\0${fs.readlinkSync(fullPath)}\0`);
      else if (stat.isFile()) hash.update(fs.readFileSync(fullPath));
      else hash.update(`TYPE\0${stat.mode}\0`);
    } catch {
      hash.update("MISSING\0");
    }
  }
  return hash.digest("hex");
}

/**
 * Split NUL-delimited Git path output (`-z`), preserving each path exactly.
 *
 * Git's default output quotes any path with non-ASCII bytes, spaces, or control characters
 * (`core.quotePath`), so `café.txt` arrives as `"caf\303\251.txt"`. Reading that literally points
 * at a file that does not exist, which made `fingerprintWorkspace` hash a missing path and report
 * an unchanged workspace after an untracked file changed. `-z` emits raw bytes instead.
 */
function splitPaths(text: string): string[] {
  return text.split("\0").filter(Boolean);
}

function joinNonEmpty(parts: string[]): string {
  return parts.map((p) => p.trim()).filter(Boolean).join("\n\n");
}

async function buildExcludePathspec(exec: Exec, excludePaths: string[]): Promise<string[]> {
  if (excludePaths.length === 0) return [];
  const root = await getGitRoot(exec);
  if (!root) return [];

  const specs: string[] = [];
  for (const excludePath of excludePaths) {
    const relative = path.isAbsolute(excludePath)
      ? path.relative(root, excludePath)
      : excludePath;
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) continue;
    const normalized = relative.split(path.sep).join("/").replace(/\/+$/, "");
    if (normalized) specs.push(`:(exclude)${normalized}/**`);
  }
  return specs;
}

/** Untracked file paths, relative to the repository root. Throws when the listing is incomplete. */
async function collectUntrackedFiles(
  exec: Exec,
  excludePaths: string[] = [],
): Promise<string[]> {
  const pathspec = await buildExcludePathspec(exec, excludePaths);
  const pathArgs = pathspec.length > 0 ? ["--", ".", ...pathspec] : [];
  const args = ["ls-files", "-z", "--others", "--exclude-standard", ...pathArgs];
  const result = await exec("git", args, { timeout: 10_000 });
  requireComplete(result, args, "the untracked file list");
  return splitPaths(result.stdout);
}

/**
 * Synthesize a patch for each untracked file. `files` are repository-root-relative, so `root` is
 * the only base they need.
 */
function buildUntrackedDiff(root: string, files: string[]): string {
  if (files.length === 0) return "";
  return joinNonEmpty(files.map((file) => buildNewFilePatch(root, file)));
}

async function buildUntrackedStat(
  root: string | null,
  files: string[],
): Promise<string> {
  if (files.length === 0) return "";
  if (!root) return `# Untracked files\n${files.map((f) => ` ${f}`).join("\n")}`;

  const lines = ["# Untracked files"];
  let totalLines = 0;
  for (const file of files) {
    const fullPath = path.join(root, file);
    const lineCount = countTextLines(fullPath);
    totalLines += Math.max(lineCount, 0);
    lines.push(` ${file} | ${lineCount >= 0 ? lineCount : "binary/large"}`);
  }
  if (totalLines > 0) {
    lines.push(` ${files.length} file${files.length === 1 ? "" : "s"} changed, ${totalLines} insertion${totalLines === 1 ? "" : "s"}(+)`);
  }
  return lines.join("\n");
}

function buildNewFilePatch(repoRoot: string, relativeFile: string): string {
  const fullPath = path.join(repoRoot, relativeFile);
  if (!isSafeRepoPath(repoRoot, fullPath)) {
    return `diff --git a/${relativeFile} b/${relativeFile}\n# Skipped unsafe untracked path`;
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(fullPath);
  } catch {
    return `diff --git a/${relativeFile} b/${relativeFile}\n# Could not stat untracked file`;
  }
  if (!stat.isFile()) {
    return `diff --git a/${relativeFile} b/${relativeFile}\n# Untracked path is not a regular file`;
  }
  if (stat.size > 200_000) {
    return [
      `diff --git a/${relativeFile} b/${relativeFile}`,
      `new file mode 100644`,
      `--- /dev/null`,
      `+++ b/${relativeFile}`,
      `# Large untracked file omitted from inline diff (${stat.size} bytes)`,
    ].join("\n");
  }

  const buffer = fs.readFileSync(fullPath);
  if (buffer.includes(0)) {
    return `diff --git a/${relativeFile} b/${relativeFile}\nBinary files /dev/null and b/${relativeFile} differ`;
  }

  const text = buffer.toString("utf8");
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return [
    `diff --git a/${relativeFile} b/${relativeFile}`,
    `new file mode 100644`,
    `--- /dev/null`,
    `+++ b/${relativeFile}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
  ].join("\n");
}

function countTextLines(filePath: string): number {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 200_000) return -1;
    const buffer = fs.readFileSync(filePath);
    if (buffer.includes(0)) return -1;
    if (buffer.length === 0) return 0;
    const text = buffer.toString("utf8");
    return text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;
  } catch {
    return -1;
  }
}

function isSafeRepoPath(repoRoot: string, fullPath: string): boolean {
  const relative = path.relative(repoRoot, fullPath);
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}
