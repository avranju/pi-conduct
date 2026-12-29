import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { getGitRoot, type Exec } from "./git.js";

const git = promisify(execFile);
const TREE_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export interface ReviewDiff {
  kind: "base" | "incremental";
  text: string;
  tree?: string;
  note?: string;
}

/** Capture what the reviewer can read, without staging anything in the user's real index.
 * The private object directory persists the baseline across Conduct resumes and Git GC.
 */
export async function collectReviewDiff(
  exec: Exec, artifactRoot: string | undefined, baseDiff: string, baseline?: string, signal?: AbortSignal,
): Promise<ReviewDiff> {
  if (!artifactRoot) return { kind: "base", text: baseDiff };
  const fallback = { kind: "base", text: baseDiff } as const;
  let temporary: string | undefined;
  let tree: string | undefined;
  try {
    const cwd = await getGitRoot(exec);
    if (!cwd) return fallback;
    const relative = path.relative(cwd, artifactRoot).split(path.sep).join("/");
    if (!relative || relative.startsWith("../") || relative === ".." || path.isAbsolute(relative)) return fallback;
    temporary = await fs.mkdtemp(path.join(os.tmpdir(), "conduct-review-index-"));
    const localObjects = path.resolve(artifactRoot, "review-objects");
    const index = path.join(temporary, "index");
    const gitPaths = async (name: string) => (await git("git", ["rev-parse", "--path-format=absolute", "--git-path", name], { cwd, timeout: 5_000, signal })).stdout.replace(/\r?\n$/, "");
    const [sourceIndex, sourceObjects] = await Promise.all([gitPaths("index"), gitPaths("objects")]);
    await fs.mkdir(localObjects, { recursive: true, mode: 0o700 });
    // Preserve existing index entries, including force-added ignored files and intent-to-add paths.
    await fs.copyFile(sourceIndex, index).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    const env = {
      ...process.env, GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: localObjects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: [JSON.stringify(sourceObjects), process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES].filter(Boolean).join(path.delimiter),
    };
    const run = (args: string[]) => git("git", ["-c", "core.fsmonitor=false", "-c", "core.splitIndex=false", ...args],
      { cwd, env, timeout: 15_000, maxBuffer: 256 * 1024, signal });
    const exclude = `:(top,literal,exclude)${relative}`;
    // In an ignored parent (commonly .pi/), passing an artifact exclusion to `git add .`
    // can make Git report the ignored directory as an explicit matching path and fail.
    // Enumerate modified and nonignored untracked entries, then add just those literal paths.
    const { stdout: files } = await run(["ls-files", "-z", "--modified", "--others", "--exclude-standard", "--", ".", exclude]);
    const paths = [...new Set(files.split("\0").filter(Boolean))];
    if (paths.length) {
      const pathspecFile = path.join(temporary, "paths");
      await fs.writeFile(pathspecFile, paths.map((file) => `:(top,literal)${file}\0`).join(""));
      await run(["add", "-A", `--pathspec-from-file=${pathspecFile}`, "--pathspec-file-nul"]);
    }
    tree = (await run(["write-tree"])).stdout.trim();
    if (!TREE_ID.test(tree)) throw new Error("Invalid Git tree");
    if (!baseline) return { ...fallback, tree };
    if (!TREE_ID.test(baseline)) throw new Error("Invalid previous review tree");
    try {
      const { stdout } = await run(["diff", "--no-ext-diff", "--no-textconv", baseline, tree, "--", ".", exclude]);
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
  }
}
