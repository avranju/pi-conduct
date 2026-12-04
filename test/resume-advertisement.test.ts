import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import conductExtension from "../src/index.js";

// Conduct must not advertise a resume command for a run it never checkpointed. Preflight can fail
// before state.json is written — an unreadable HEAD, or a diff over Pi's capture limit — and the
// result card used to claim resumable: true either way.
const temporary: string[] = [];
let savedAgentDir: string | undefined;

beforeEach(() => {
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-conduct-agent-"));
  temporary.push(agentDir);
  process.env.PI_CODING_AGENT_DIR = agentDir;
});
afterEach(() => {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  while (temporary.length > 0) fs.rmSync(temporary.pop()!, { recursive: true, force: true });
});

function repository(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-conduct-repo-"));
  temporary.push(repo);
  for (const args of [["init", "-q"], ["config", "user.name", "Test"], ["config", "user.email", "t@e.invalid"]]) {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf-8" });
    if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  }
  fs.writeFileSync(path.join(repo, "tracked.txt"), "before\n");
  spawnSync("git", ["add", "-A"], { cwd: repo });
  spawnSync("git", ["commit", "-qm", "initial"], { cwd: repo });
  // No .pi/conduct config: nothing to consent to, so the run reaches preflight directly.
  return repo;
}

interface Fixture {
  run: (args: string) => Promise<void>;
  notices: string[];
  entries: { type: string; data: unknown }[];
  runDirectories: () => string[];
}

/**
 * Drive /conduct against a real repository whose `git diff` reports Pi's truncation: the status is
 * clean, so the clean-tree check passes and preflight is what fails.
 */
function fixture(cwd: string, options: { truncateDiff?: boolean } = {}): Fixture {
  const notices: string[] = [];
  const entries: { type: string; data: unknown }[] = [];
  let command!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  const exec = async (command_: string, args: string[]) => {
    if (options.truncateDiff && args[0] === "diff" && !args.includes("--stat") && !args.includes("--name-only")) {
      return { code: 141, stdout: "diff --git a/tracked.txt", stderr: "", killed: false, truncated: true };
    }
    const spawned = spawnSync(command_, args, { cwd, encoding: "utf-8" });
    return {
      code: spawned.status ?? 1,
      stdout: spawned.stdout ?? "",
      stderr: spawned.stderr ?? "",
      killed: false,
      truncated: false,
    };
  };
  const pi = {
    on: () => {},
    registerCommand: (_name: string, spec: { handler: typeof command }) => { command = spec.handler; },
    registerEntryRenderer: () => {}, registerMessageRenderer: () => {}, registerShortcut: () => {},
    sendMessage: () => {}, appendEntry: (type: string, data: unknown) => { entries.push({ type, data }); },
    appendUsage: () => {},
    exec,
  } as unknown as ExtensionAPI;
  const ctx = {
    mode: "tui", cwd, isIdle: () => true, hasPendingMessages: () => false,
    isProjectTrusted: () => true,
    ui: {
      notify: (message: string) => notices.push(message),
      confirm: async () => false,
      // The run registers terminal listeners and progress widgets; stubs are enough to reach
      // preflight, which is what these tests exercise.
      onTerminalInput: () => () => {},
      setStatus: () => {},
      setWidget: () => {},
      theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text },
    },
  } as unknown as ExtensionCommandContext;
  conductExtension(pi);
  return {
    run: (args) => command(args, ctx),
    notices,
    entries,
    runDirectories: () => {
      const root = path.join(cwd, ".pi", "conduct", "runs");
      return fs.existsSync(root) ? fs.readdirSync(root).map((name) => path.join(root, name)) : [];
    },
  };
}

describe("resume is advertised only with a usable checkpoint", () => {
  it("does not advertise resume when preflight failed before saving state", async () => {
    const cwd = repository();
    const f = fixture(cwd, { truncateDiff: true });
    await f.run("add a greeting").catch(() => {});

    const card = f.entries.find((entry) => JSON.stringify(entry.data).includes("resumable"))?.data as
      | { resumable?: boolean; summary?: string }
      | undefined;
    assert.ok(card, "a result card was published");
    assert.equal(card.resumable, false, "a run with no checkpoint must not claim to be resumable");
    assert.doesNotMatch(card.summary ?? "", /Resume with:/);
    assert.match(card.summary ?? "", /interrupted by an unexpected error/);

    // Confirm the checkpoint really is absent rather than merely unadvertised.
    const dirs = f.runDirectories();
    assert.ok(dirs.length > 0, "a run directory was created");
    for (const dir of dirs) {
      assert.equal(fs.existsSync(path.join(dir, "state.json")), false, `${dir} has no saved state`);
    }
  });

  it("still advertises resume when the checkpoint was saved", async () => {
    const cwd = repository();
    const f = fixture(cwd);
    // No truncation: preflight succeeds and the failure comes later, after state.json is saved.
    await f.run("add a greeting").catch(() => {});

    const card = f.entries.find((entry) => JSON.stringify(entry.data).includes("resumable"))?.data as
      | { resumable?: boolean; summary?: string }
      | undefined;
    assert.ok(card, "a result card was published");
    const dirs = f.runDirectories();
    const checkpointed = dirs.some((dir) => fs.existsSync(path.join(dir, "state.json")));
    assert.ok(checkpointed, "preflight succeeded, so a checkpoint exists");
    assert.equal(card.resumable, true);
    assert.match(card.summary ?? "", /Resume with: \/conduct resume /);
  });
});