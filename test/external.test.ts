import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { it } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { runCoder, runReviewer } from "../src/agents.js";
import { mergeConfig, roleConfigErrors } from "../src/config.js";
import { runExternalCommand, EXTERNAL_OUTPUT_LIMIT } from "../src/external.js";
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
