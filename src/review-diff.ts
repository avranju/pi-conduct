import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { getGitRoot, type Exec } from "./git.js";

const git = promisify(execFile);
const TREE_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
/** Cap total modified/untracked bytes copied into a review snapshot so large untracked files cannot bloat runs. */
export const MAX_REVIEW_SNAPSHOT_BYTES = 20 * 1024 * 1024;

export interface ReviewDiff {
  kind: "base" | "incremental";
  text: string;
  tree?: string;
  note?: string;
}

/** Remove private review snapshot objects once a run reaches a terminal state. */
export async function cleanupReviewObjects(artifactRoot: string | undefined): Promise<void> {
  if (!artifactRoot) return;
  await fs.rm(path.resolve(artifactRoot, "review-objects"), { recursive: true, force: true }).catch(() => {});
}

async function pruneOldSnapshots(localObjectsRoot: string, keepDirs: Set<string>): Promise<void> {
  try {
    const entries = await fs.readdir(localObjectsRoot, { withFileTypes: true });
    await Promise.all(entries.map(async (entry) => {
      if (entry.isDirectory() && entry.name.startsWith("tree-") && !keepDirs.has(entry.name)) {
        await fs.rm(path.join(localObjectsRoot, entry.name), { recursive: true, force: true }).catch(() => {});
      }
    }));
  } catch {
    // Best-effort cleanup.
  }
}

/** Capture what the reviewer can read, without staging anything in the user's real index.
 * The private object directory persists the baseline across Conduct resumes and Git GC,
 * while pruning older per-iteration snapshots and enforcing a size cap.
 */
export async function collectReviewDiff(
  exec: Exec,
  artifactRoot: string | undefined,
  baseDiff: string,
  baseline?: string,
  signal?: AbortSignal,
  maxSnapshotBytes = MAX_REVIEW_SNAPSHOT_BYTES,
): Promise<ReviewDiff> {
  if (!artifactRoot) return { kind: "base", text: baseDiff };
  const fallback = { kind: "base", text: baseDiff } as const;
  let temporary: string | undefined;
  let pendingObjects: string | undefined;
  let tree: string | undefined;
  try {
    const cwd = await getGitRoot(exec);
    if (!cwd) return fallback;
    const relative = path.relative(cwd, artifactRoot).split(path.sep).join("/");
    if (!relative || relative.startsWith("../") || relative === ".." || path.isAbsolute(relative)) return fallback;
    temporary = await fs.mkdtemp(path.join(os.tmpdir(), "conduct-review-index-"));
    const localObjectsRoot = path.resolve(artifactRoot, "review-objects");
    const index = path.join(temporary, "index");
    const gitPaths = async (name: string) => (await git("git", ["rev-parse", "--path-format=absolute", "--git-path", name], { cwd, timeout: 5_000, signal })).stdout.replace(/\r?\n$/, "");
    const [sourceIndex, sourceObjects] = await Promise.all([gitPaths("index"), gitPaths("objects")]);
    // Preserve existing index entries, including force-added ignored files and intent-to-add paths.
    await fs.copyFile(sourceIndex, index).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    const runWithEnv = (args: string[], env: NodeJS.ProcessEnv) => git(
      "git",
      ["-c", "core.fsmonitor=false", "-c", "core.splitIndex=false", ...args],
      { cwd, env, timeout: 15_000, maxBuffer: 256 * 1024, signal },
    );
    const exclude = `:(top,literal,exclude)${relative}`;
    // In an ignored parent (commonly .pi/), passing an artifact exclusion to `git add .`
    // can make Git report the ignored directory as an explicit matching path and fail.
    // Enumerate modified and nonignored untracked entries, then add just those literal paths.
    const listEnv = { ...process.env, GIT_INDEX_FILE: index };
    const { stdout: files } = await runWithEnv(["ls-files", "-z", "--modified", "--others", "--exclude-standard", "--", ".", exclude], listEnv);
    const paths = [...new Set(files.split("\0").filter(Boolean))];
    let totalBytes = 0;
    for (const file of paths) {
      try {
        const stat = await fs.lstat(path.join(cwd, file));
        if (stat.isFile()) {
          totalBytes += stat.size;
          if (totalBytes > maxSnapshotBytes) {
            return {
              ...fallback,
              note: `Incremental diff skipped because changed/untracked files exceed the snapshot size limit (${maxSnapshotBytes} bytes); showing the diff vs base instead.`,
            };
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }

    await fs.mkdir(localObjectsRoot, { recursive: true, mode: 0o700 });
    pendingObjects = await fs.mkdtemp(path.join(localObjectsRoot, "pending-"));
    const writeEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_INDEX_FILE: index,
      GIT_OBJECT_DIRECTORY: pendingObjects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: [JSON.stringify(sourceObjects), process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES].filter(Boolean).join(path.delimiter),
    };
    if (paths.length) {
      const pathspecFile = path.join(temporary, "paths");
      await fs.writeFile(pathspecFile, paths.map((file) => `:(top,literal)${file}\0`).join(""));
      await runWithEnv(["add", "-A", `--pathspec-from-file=${pathspecFile}`, "--pathspec-file-nul"], writeEnv);
    }
    tree = (await runWithEnv(["write-tree"], writeEnv)).stdout.trim();
    if (!TREE_ID.test(tree)) throw new Error("Invalid Git tree");

    const treeDirName = `tree-${tree}`;
    const treeObjects = path.join(localObjectsRoot, treeDirName);
    try {
      await fs.access(treeObjects);
      // Identical snapshot already exists; drop the redundant pending copy.
      await fs.rm(pendingObjects, { recursive: true, force: true });
    } catch {
      await fs.rename(pendingObjects, treeObjects);
    }
    pendingObjects = undefined;

    const keepDirs = new Set([treeDirName]);
    if (baseline && TREE_ID.test(baseline)) keepDirs.add(`tree-${baseline}`);
    await pruneOldSnapshots(localObjectsRoot, keepDirs);

    if (!baseline) return { ...fallback, tree };
    if (!TREE_ID.test(baseline)) throw new Error("Invalid previous review tree");

    const baselineObjects = path.join(localObjectsRoot, `tree-${baseline}`);
    const alternates: string[] = [JSON.stringify(sourceObjects)];
    try {
      await fs.access(baselineObjects);
      alternates.push(JSON.stringify(baselineObjects));
    } catch {
      // May live in legacy flat review-objects/ from a run started before per-tree snapshots.
    }
    alternates.push(JSON.stringify(localObjectsRoot));
    if (process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES) alternates.push(process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES);
    const diffEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_INDEX_FILE: index,
      GIT_OBJECT_DIRECTORY: treeObjects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates.join(path.delimiter),
    };
    try {
      const { stdout } = await runWithEnv(["diff", "--no-ext-diff", "--no-textconv", baseline, tree, "--", ".", exclude], diffEnv);
      return { kind: "incremental", text: stdout, tree };
    } catch (error) {
      const failure = error as { code?: string; stdout?: string };
      if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && failure.stdout) {
        return { kind: "incremental", text: failure.stdout, tree,
          note: "Incremental diff exceeded the Git capture limit; the inline patch is partial." };
      }
      throw error;
    }
  } catch {
    return { ...fallback, tree, note: "Incremental diff unavailable; showing the diff vs base instead." };
  } finally {
    if (temporary) await fs.rm(temporary, { recursive: true, force: true });
    if (pendingObjects) await fs.rm(pendingObjects, { recursive: true, force: true }).catch(() => {});
  }
}
