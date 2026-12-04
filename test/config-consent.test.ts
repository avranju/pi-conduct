import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import conductExtension from "../src/index.js";

// The consent decision is keyed by the user's agent directory, which Conduct reads through Pi's
// getAgentDir(). Point it at a temporary directory so no test can touch a real profile.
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

function agentDir(): string { return process.env.PI_CODING_AGENT_DIR!; }
function consentFile(): string { return path.join(agentDir(), "conduct", "trust.json"); }

/** A trusted repository holding only the config Pi does not protect, with executable checks. */
function repository(commands: string[][] = [["init", "-q"]]): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-conduct-repo-"));
  temporary.push(repo);
  for (const args of commands) {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf-8" });
    if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  }
  fs.mkdirSync(path.join(repo, ".pi", "conduct"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".pi", "conduct", "config.json"), JSON.stringify({
    commands: { test: ["touch EXECUTED-BY-REPO"] },
    capabilities: { codemode: { enabled: true } },
  }));
  return repo;
}

interface Fixture {
  run: (args: string) => Promise<void>;
  notices: string[];
  confirmations: { title: string; message: string; signal?: AbortSignal }[];
  events: Map<string, (...args: unknown[]) => unknown>;
  ctx: ExtensionCommandContext;
}

/** Set by a fixture whose confirmation dialog should stay open until aborted. */
let pendingDialog: { settle: (value: boolean) => void; resolve: (value: boolean) => void } | undefined;
let holdOpen = false;

/** Drive the /conduct command with a real git repository and a scripted confirmation dialog. */
function fixture(cwd: string, approved: boolean, trusted = true): Fixture {
  const notices: string[] = [];
  const confirmations: { title: string; message: string; signal?: AbortSignal }[] = [];
  let command!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  const exec = async (command_: string, args: string[]) => {
    const spawned = spawnSync(command_, args, { cwd, encoding: "utf-8" });
    return {
      code: spawned.status ?? 1,
      stdout: spawned.stdout ?? "",
      stderr: spawned.stderr ?? "",
      killed: false,
      truncated: false,
    };
  };
  const events = new Map<string, (...args: unknown[]) => unknown>();
  const pi = {
    on: (event: string, handler: (...args: unknown[]) => unknown) => { events.set(event, handler); },
    registerCommand: (_name: string, spec: { handler: typeof command }) => { command = spec.handler; },
    registerEntryRenderer: () => {}, registerMessageRenderer: () => {}, registerShortcut: () => {},
    sendMessage: () => {}, appendEntry: () => {}, appendUsage: () => {}, exec,
  } as unknown as ExtensionAPI;
  const ctx = {
    mode: "tui", cwd, isIdle: () => true, hasPendingMessages: () => false,
    isProjectTrusted: () => trusted,
    ui: {
      notify: (message: string) => notices.push(message),
      onTerminalInput: () => () => {},
      setStatus: () => {},
      setWidget: () => {},
      theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text },
      confirm: async (title: string, message: string, opts?: { signal?: AbortSignal }) => {
        confirmations.push({ title, message, signal: opts?.signal });
        // Hold the dialog open until it is aborted or answered, the way a real dialog does.
        if (holdOpen) {
          await new Promise<boolean>((resolve) => {
            const settle = (value: boolean) => resolve(value);
            if (opts?.signal?.aborted) return settle(false);
            pendingDialog = { settle, resolve: (value: boolean) => { opts?.signal?.removeEventListener("abort", onAbort); settle(value); } };
            const onAbort = () => settle(false);
            opts?.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        return approved;
      },
    },
  } as unknown as ExtensionCommandContext;
  conductExtension(pi);
  return { run: (args) => command(args, ctx), notices, confirmations, events, ctx };
}

describe("project configuration consent at the command boundary", () => {
  it("asks before honoring a repository config Pi does not protect", async () => {
    const cwd = repository([["init", "-q"], ["config", "user.name", "Test"], ["config", "user.email", "t@e.invalid"]]);
    const f = fixture(cwd, false);
    await f.run("resume missing-run");
    assert.equal(f.confirmations.length, 1, "the run must ask rather than load the config silently");
    assert.match(f.confirmations[0]!.message, /run the configured format, lint, and test commands/);
    assert.match(f.confirmations[0]!.message, /MCP servers/);
    // Declining stops the resume and records nothing.
    assert.match(f.notices.join("\n"), /consent is required before resuming/);
    // The repository config was not honored: its command never ran and it is reported as ignored.
    assert.match(f.notices.join("\n"), /Ignoring .*explicit Conduct consent/);
    assert.equal(fs.existsSync(path.join(cwd, "EXECUTED-BY-REPO")), false);
    assert.equal(fs.existsSync(consentFile()), false);
    assert.equal(fs.existsSync(path.join(cwd, "EXECUTED-BY-REPO")), false);
    // The decision is stored with the user, never beside the repository config.
    assert.equal(fs.existsSync(path.join(cwd, ".pi", "conduct", "trust.json")), false);
  });

  it("records the decision in the agent directory once the user approves", async () => {
    const cwd = repository([["init", "-q"], ["config", "user.name", "Test"], ["config", "user.email", "t@e.invalid"]]);
    const f = fixture(cwd, true);
    await f.run("resume missing-run");
    assert.equal(f.confirmations.length, 1);
    assert.ok(fs.existsSync(consentFile()), "approval must persist for the next run");
    // Past the gate, the resume proceeds far enough to look for the run itself.
    assert.match(f.notices.join("\n"), /Cannot resume Conduct run|Run is missing/);
    assert.doesNotMatch(f.notices.join("\n"), /Ignoring .*explicit Conduct consent/);
  });

  it("asks again on the next run only until a decision exists", async () => {
    const cwd = repository([["init", "-q"], ["config", "user.name", "Test"], ["config", "user.email", "t@e.invalid"]]);
    const first = fixture(cwd, true);
    await first.run("resume missing-run");
    assert.equal(first.confirmations.length, 1);

    // Once approved, the same repository is not asked again in a later Pi process.
    const second = fixture(cwd, true);
    await second.run("resume missing-run");
    assert.equal(second.confirmations.length, 0);

    // Revoking makes it ask again.
    const { revokeProjectConsent } = await import("../src/consent.js");
    assert.equal(revokeProjectConsent(cwd), true);
    const after = fixture(cwd, false);
    await after.run("resume missing-run");
    assert.equal(after.confirmations.length, 1);
  });

  it("asks for a saved run even with no root config file", async () => {
    // A repository can ship a prepared run whose stored config names its own commands, so the
    // absence of .pi/conduct/config.json is not a reason to skip the decision.
    const cwd = repository([["init", "-q"], ["config", "user.name", "Test"], ["config", "user.email", "t@e.invalid"]]);
    fs.rmSync(path.join(cwd, ".pi", "conduct", "config.json"));
    const f = fixture(cwd, false);
    await f.run("resume missing-run");
    assert.equal(f.confirmations.length, 1);
    assert.match(f.confirmations[0]!.message, /configuration stored in its artifact directory/);
  });

  it("does not ask for a new run when the repository has no Conduct configuration", async () => {
    const cwd = repository([["init", "-q"], ["config", "user.name", "Test"], ["config", "user.email", "t@e.invalid"]]);
    fs.rmSync(path.join(cwd, ".pi", "conduct"), { recursive: true, force: true });
    const f = fixture(cwd, false);
    // A new run has no repository configuration to honor, so there is nothing to decide. The run
    // itself then fails on this thin fixture; only the consent decision is under test here.
    await f.run("add a greeting").catch(() => {});
    assert.equal(f.confirmations.length, 0);
    assert.equal(fs.existsSync(consentFile()), false);
  });

  it("does not read a task prompt that merely starts with trust or untrust", async () => {
    const cwd = repository();
    fs.rmSync(path.join(cwd, ".pi", "conduct"), { recursive: true, force: true });
    const f = fixture(cwd, false);
    // "trust" and "untrust" are ordinary words in a task, so this must run as a task rather than
    // answer with subcommand usage.
    await f.run("untrust the vendor module and drop its types").catch(() => {});
    assert.doesNotMatch(f.notices.join("\n"), /Usage: \/conduct (trust|untrust)/);
    assert.equal(fs.existsSync(consentFile()), false);

    // A path-like argument is still a subcommand.
    const g = fixture(cwd, false);
    await g.run("untrust .");
    assert.match(g.notices.join("\n"), /has no recorded Conduct consent/);
  });

  it("does not let saved Conduct consent override a Pi trust denial", async () => {
    const cwd = repository([["init", "-q"], ["config", "user.name", "Test"], ["config", "user.email", "t@e.invalid"]]);
    // Approve first, so a decision is on file.
    const approver = fixture(cwd, true);
    await approver.run("resume missing-run");
    assert.ok(fs.existsSync(consentFile()), "consent was recorded");

    // Pi now denies the repository. The saved decision must not resurrect the config.
    const denied = fixture(cwd, true, /* trusted */ false);
    await denied.run("resume missing-run");
    assert.equal(denied.confirmations.length, 0, "there is nothing to ask when Pi denies trust");
    assert.match(denied.notices.join("\n"), /not trusted by Pi/);
    assert.match(denied.notices.join("\n"), /Trust this repository in Pi/);
    // And the repository's check command must not reach the resolved config.
    assert.equal(fs.existsSync(path.join(cwd, "EXECUTED-BY-REPO")), false);
  });

  it("stops the command when shutdown aborts the consent dialog", async () => {
    const cwd = repository([["init", "-q"], ["config", "user.name", "Test"], ["config", "user.email", "t@e.invalid"]]);
    holdOpen = true;
    try {
      const f = fixture(cwd, true);
      const running = f.run("add a greeting");
      // Wait for the dialog, then shut down the way WorkflowOwner.shutdown() does.
      for (let i = 0; i < 200 && f.confirmations.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(f.confirmations.length, 1, "the dialog opened");
      assert.ok(f.confirmations[0]!.signal, "the dialog must be abortable");
      const shutdown = Promise.resolve(f.events.get("session_shutdown")!({}));
      // Shutdown must settle on its own instead of waiting for a human to answer.
      const settled = await Promise.race([shutdown.then(() => "settled"), new Promise((r) => setTimeout(() => r("hung"), 2000))]);
      assert.equal(settled, "settled", "shutdown must not hang on the consent dialog");
      await running;
      // An abort is not a refusal: nothing is recorded and the user is not told they declined.
      assert.equal(fs.existsSync(consentFile()), false);
      assert.doesNotMatch(f.notices.join("\n"), /Not using this repository/);
    } finally {
      holdOpen = false;
      pendingDialog = undefined;
    }
  });

  it("manages decisions through /conduct trust and /conduct untrust", async () => {
    const cwd = repository();
    const f = fixture(cwd, false);
    await f.run("trust");
    assert.match(f.notices.join("\n"), /Usage: \/conduct trust <directory>/);

    f.notices.length = 0;
    await f.run(`trust ${cwd}`);
    assert.ok(fs.existsSync(consentFile()));
    assert.match(f.notices.join("\n"), /will use .*\.pi\/conduct\/config\.json/);

    f.notices.length = 0;
    await f.run(`untrust ${cwd}`);
    assert.equal(fs.existsSync(consentFile()) && JSON.parse(fs.readFileSync(consentFile(), "utf8")).projects.length > 0, false);
    assert.match(f.notices.join("\n"), /will ask again/);
  });
});