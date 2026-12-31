import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { it } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { runCoder, runReviewer } from "../src/agents.js";
import { mergeConfig, roleConfigErrors } from "../src/config.js";
import { runExternalCommand, EXTERNAL_OUTPUT_LIMIT, MAX_EXTERNAL_ARGV_PROMPT_BYTES } from "../src/external.js";
import { extractExternalHandoff } from "../src/handoffs.js";
import { createWorkflowAgentServices } from "../src/runtime.js";
import type { ConductConfig, ExternalCommandConfig } from "../src/schemas.js";
import { tempDirectory, testConfig } from "./helpers.js";

export const fixtureCli = fileURLToPath(new URL("./fixtures/external-agent.mjs", import.meta.url));
function command(mode: string, ...args: string[]): ExternalCommandConfig {
  return { command: [process.execPath, fixtureCli, mode, ...args] };
}

it("validates explicit backend choices, and layers replacements without inheriting conflicting fields", async () => {
  const base = testConfig();
  const parsed = (coder: unknown) => mergeConfig(base, { models: { ...base.models, coder } } as ConductConfig);
  for (const invalid of [{}, null, { command: [] }, { command: ["tool"], provider: "x", model: "y" }, { provider: "", model: "" }, { command: ["tool"], timeoutMs: 0 }, { command: ["tool"], env: { INVALID: null } }]) {
    assert.match(roleConfigErrors(parsed(invalid))[0]!, /Invalid models.coder/);
  }
  const external = parsed(command("echo"));
  assert.deepEqual(roleConfigErrors(external), []);
  assert.deepEqual(external.models.coder, command("echo"));
  assert.deepEqual(mergeConfig(external, { models: base.models }).models.coder, base.models.coder);
  const missing = parsed({ command: ["conduct-test-nonexistent-executable"] });
  await assert.rejects(createWorkflowAgentServices(missing, { cwd: process.cwd() } as ExtensionCommandContext,
    {} as ExtensionAPI, "unused"), /External coder executable not found.*conduct-test-nonexistent/);
});

it("delivers the prompt via closed stdin or verbatim argv and validates stdout handoffs", async () => {
  const config: ConductConfig = testConfig();
  const ctx = { cwd: process.cwd() } as ExtensionCommandContext;
  for (const argv of [false, true]) {
    config.models.coder = { ...command("echo", ...(argv ? ["--prompt={prompt}"] : [])), env: { CONDUCT_FIXTURE: "overridden" } };
    const prompt = "Literal $&; quotes ' \" and newlines\nsecond line";
    const result = await runCoder(prompt, config, ctx);
    assert.equal(result.valid, true);
    assert.ok(result.compliance?.summary.startsWith((argv ? "--prompt=" : "") + prompt));
    assert.match(result.compliance!.summary, /JSON Schema/);
    const transcript = JSON.parse(result.transcript);
    assert.deepEqual(transcript.argv, config.models.coder.command);
    assert.equal(transcript.promptDelivery, argv ? "argv" : "stdin");
    assert.equal(transcript.exitCode, 0);
    assert.match(transcript.stderr, /fixture stderr overridden/);
    assert.equal(transcript.stdout, result.rawResponse);
  }
});

it("reports nonzero, timeout and malformed handoffs without retrying or approving", async () => {
  const config: ConductConfig = testConfig();
  config.retry.enabled = true;
  const ctx = { cwd: process.cwd() } as ExtensionCommandContext;
  for (const [mode, reason] of [["fail", /Exited with code 4[\s\S]*ECONNREFUSED/], ["hang", /Timed out/], ["invalid", /fixture diagnostic/]] as const) {
    config.models.reviewer = { ...command(mode), timeoutMs: mode === "hang" ? 100 : 10_000 };
    let launches = 0;
    const result = await runReviewer("test", config, ctx, undefined, { observeAgent: () => () => {}, observeExternal: () => launches++ });
    assert.equal(launches, 1);
    assert.equal(result.valid, false);
    assert.equal(result.review.status, "blocked");
    assert.match(result.review.summary, reason);
  }
});

it("caps both streams while retaining their head and tail", async () => {
  const result = await runExternalCommand(command("large"), process.cwd(), "");
  for (const [text, head, tail] of [[result.stdout, "head", "tail"], [result.stderr, "err-head", "err-tail"]] as const) {
    assert.ok(text.startsWith(head + "\n") && text.endsWith(tail + "\n"));
    assert.match(text, /\[Output truncated: \d+ bytes omitted\]/);
    assert.ok(Buffer.byteLength(text) < EXTERNAL_OUTPUT_LIMIT + 100);
  }
});

it("cancels a process group even when the grandchild ignores TERM and has no output pipes", { skip: process.platform === "win32" }, async () => {
  const cwd = tempDirectory();
  const heartbeat = path.join(cwd, "heartbeat");
  const controller = new AbortController();
  const running = runExternalCommand({ ...command("hang", heartbeat), timeoutMs: 5_000 }, cwd, "", controller.signal);
  try {
    for (let i = 0; i < 150 && !fs.existsSync(heartbeat); i++) await sleep(20);
    assert.ok(fs.existsSync(heartbeat));
    controller.abort();
    const result = await running;
    assert.equal(result.cancelled, true);
    const size = fs.statSync(heartbeat).size;
    await sleep(150);
    assert.equal(fs.statSync(heartbeat).size, size);
  } finally {
    controller.abort();
    await running;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it("extracts the last valid handoff JSON from noisy external stdout", async () => {
  const config: ConductConfig = testConfig();
  const ctx = { cwd: process.cwd() } as ExtensionCommandContext;
  for (const mode of ["noisy-log", "noisy-fence"] as const) {
    config.models.reviewer = command(mode);
    const result = await runReviewer("review this", config, ctx);
    assert.equal(result.valid, true, result.errors?.join("; "));
    assert.equal(result.review.status, "approved");
  }

  // When an earlier valid fenced JSON is followed by a newer bare valid JSON, the last valid object wins.
  const earlier = JSON.stringify({ status: "needs_changes", summary: "draft", findings: [], testsToRun: [], riskNotes: [] });
  const final = JSON.stringify({ status: "approved", summary: "final", findings: [], testsToRun: [], riskNotes: [] });
  const extracted = extractExternalHandoff("reviewer", `\`\`\`json\n${earlier}\n\`\`\`\nUpdated:\n${final}`);
  assert.equal(extracted.valid, true);
  assert.equal(extracted.output?.status, "approved");
  assert.equal(extracted.output?.summary, "final");

  // If the last parsed JSON object fails validation, never fall back to an earlier valid object
  // (e.g. an echoed prompt or earlier review report).
  const malformedFinal = `{"status":"approved","summary":"x"}`;
  const rejectedBare = extractExternalHandoff("reviewer", `${earlier}\n...work...\n${malformedFinal}`);
  assert.equal(rejectedBare.valid, false);
  assert.ok(rejectedBare.errors.length > 0);
  const rejectedFenced = extractExternalHandoff("reviewer", `\`\`\`json\n${earlier}\n\`\`\`\n\`\`\`json\n${malformedFinal}\n\`\`\``);
  assert.equal(rejectedFenced.valid, false);
  const rejectedMixed = extractExternalHandoff("reviewer", `\`\`\`json\n${earlier}\n\`\`\`\n${malformedFinal}`);
  assert.equal(rejectedMixed.valid, false);

  // Pathological trailing `}` characters after a valid object should still parse quickly.
  const pathological = extractExternalHandoff("reviewer", `${final}\n${"}".repeat(200_000)}`);
  assert.equal(pathological.valid, true);
  assert.equal(pathological.output?.status, "approved");
});

it("kills leftover background processes on normal exit, including ones holding stdout open", { skip: process.platform === "win32" }, async () => {
  for (const mode of ["bg-stdout", "bg-ignore"] as const) {
    const cwd = tempDirectory();
    const heartbeat = path.join(cwd, "heartbeat");
    try {
      const started = Date.now();
      const result = await runExternalCommand({ ...command(mode, heartbeat), timeoutMs: 15_000 }, cwd, "");
      assert.equal(result.exitCode, 0);
      assert.equal(result.failure, undefined);
      assert.ok(Date.now() - started < 10_000, `${mode} should not wait for full timeout`);
      const parsed = extractExternalHandoff("coder", result.stdout);
      assert.equal(parsed.valid, true);
      assert.equal(parsed.output?.summary, "Done with background child");
      if (fs.existsSync(heartbeat)) {
        const size = fs.statSync(heartbeat).size;
        await sleep(150);
        assert.equal(fs.statSync(heartbeat).size, size, `${mode} background child should be dead`);
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }
});

it("kills active external process groups when the parent Node process exits", { skip: process.platform === "win32" }, async () => {
  const cwd = tempDirectory();
  const heartbeat = path.join(cwd, "heartbeat");
  const externalModule = new URL("../src/external.ts", import.meta.url).href;
  const driver = `
    import fs from "node:fs";
    import { setTimeout as sleep } from "node:timers/promises";
    import { runExternalCommand } from ${JSON.stringify(externalModule)};
    void runExternalCommand({ command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(fixtureCli)}, "hang", ${JSON.stringify(heartbeat)}], timeoutMs: 30000 }, ${JSON.stringify(cwd)}, "");
    for (let i = 0; i < 150 && !fs.existsSync(${JSON.stringify(heartbeat)}); i++) await sleep(20);
    process.exit(1);
  `;
  try {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", driver], { cwd: process.cwd(), stdio: "pipe" });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", () => resolve());
    });
    assert.ok(fs.existsSync(heartbeat), `heartbeat should have been created before parent exit (stderr: ${stderr})`);
    await sleep(60);
    const size = fs.statSync(heartbeat).size;
    await sleep(150);
    assert.equal(fs.statSync(heartbeat).size, size, "exit hook should have killed the external process group");
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it("kills active external process groups when the parent Node process receives SIGTERM", { skip: process.platform === "win32" }, async () => {
  const cwd = tempDirectory();
  const heartbeat = path.join(cwd, "heartbeat");
  const externalModule = new URL("../src/external.ts", import.meta.url).href;
  const driver = `
    import { runExternalCommand } from ${JSON.stringify(externalModule)};
    await runExternalCommand({ command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(fixtureCli)}, "hang", ${JSON.stringify(heartbeat)}], timeoutMs: 30000 }, ${JSON.stringify(cwd)}, "");
  `;
  try {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", driver], { cwd: process.cwd(), stdio: "pipe" });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    for (let i = 0; i < 150 && !fs.existsSync(heartbeat); i++) await sleep(20);
    assert.ok(fs.existsSync(heartbeat), `heartbeat should have been created before SIGTERM (stderr: ${stderr})`);
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    child.kill("SIGTERM");
    const result = await exit;
    assert.equal(result.signal, "SIGTERM");
    await sleep(60);
    const size = fs.statSync(heartbeat).size;
    await sleep(150);
    assert.equal(fs.statSync(heartbeat).size, size, "signal handler should have killed the external process group");
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it("rejects oversized argv prompts with an actionable error while allowing large stdin prompts", async () => {
  const oversized = "a".repeat(MAX_EXTERNAL_ARGV_PROMPT_BYTES + 1024);
  const argvResult = await runExternalCommand(command("echo", "--prompt={prompt}"), process.cwd(), oversized);
  assert.match(argvResult.failure ?? "", /too large for argv/i);
  assert.match(argvResult.failure ?? "", /stdin/i);
  assert.equal(argvResult.exitCode, null);

  const stdinResult = await runExternalCommand(command("echo"), process.cwd(), oversized);
  assert.equal(stdinResult.exitCode, 0);
  assert.equal(stdinResult.failure, undefined);
});
