import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { SessionManager, ModelRegistry, type AgentSession, type ExtensionAPI, type ExtensionCommandContext, type UsageRecord } from "@earendil-works/pi-coding-agent";
import { createRoleSession, disposeRoleSession, runPlanner } from "../src/agents.js";
import { createWorkflowAgentServices, createRoleRouter, inheritProviders, roleExtensions, roleMcpConfig, selectRoleSettings } from "../src/runtime.js";
import { loadConfig, validateConfig, mergeConfig } from "../src/config.js";
import { DEFAULT_CONFIG } from "../src/schemas.js";
import { createHandoff } from "../src/handoffs.js";
import { toUsageRecord } from "../src/usage.js";
import { plan, tempDirectory, testRuntime, testConfig, toolCall } from "./helpers.js";

const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function temp() { const dir = tempDirectory(); directories.push(dir); return dir; }
function invoke(session: AgentSession, name: string, args: unknown) {
  return session.extensionRunner.createToolContext("test-parent", undefined).executeTool(name, args);
}

async function roleSession(role: "planner" | "coder" | "reviewer", codemode = false, script: Parameters<typeof testRuntime>[1] = () => []) {
  const cwd = temp(); const agentDir = temp(); const config = testConfig();
  config.capabilities.codemode.enabled = codemode;
  const provider = await testRuntime(agentDir, script);
  const session = await createRoleSession(cwd, config.models[role], [], config.safety, {
    agentDir, role, config, modelRuntime: provider.runtime, sessionManager: SessionManager.inMemory(cwd),
    customTools: [createHandoff(role).tool],
  });
  await session.prompt("Initialize the synthetic tool-test context");
  return { session, config, cwd, provider };
}

describe("role runtime isolation", () => {
  for (const role of ["planner", "coder", "reviewer"] as const) {
    it(`restricts ${role}'s registered tool set and uses guarded bash`, async () => {
      const { session, cwd } = await roleSession(role);
      try {
        const names = session.getAllTools().map((tool) => tool.name);
        assert.equal(names.includes("edit"), role === "coder");
        assert.equal(names.includes("write"), role === "coder");
        assert.equal(names.includes("submit_plan"), role === "planner");
        assert.equal(names.includes("submit_compliance"), role === "coder");
        assert.equal(names.includes("submit_review"), role === "reviewer");
        assert.equal(names.includes("codemode"), false);
        assert.equal(names.some((name) => name.startsWith("mcp__")), false);
        const blocked = await invoke(session, "bash", { command: "sudo echo must-not-execute" });
        assert.match(JSON.stringify(blocked), /Blocked dangerous command/);
        const network = await invoke(session, "bash", { command: "curl https://example.invalid" });
        assert.match(JSON.stringify(network), /Network\/package install disabled/);
        const working = await invoke(session, "bash", { command: "printf conduct" });
        assert.match(JSON.stringify(working), /conduct/);
        assert.equal(fs.existsSync(`${cwd}/must-not-execute`), false);
      } finally { await disposeRoleSession(session); }
    });
  }

  it("selectively copies host settings without resource paths or tool defaults", () => {
    const host = { transport: "sse" as const, shellPath: "/bin/bash", compaction: { enabled: false }, retry: { maxRetries: 7 }, notices: { cacheMisses: true, reasoningDrops: false }, extensions: ["unsafe"], defaultTools: ["write"], sessionDirectory: "unsafe", packages: ["unsafe"], skills: ["unsafe"] };
    const selected = selectRoleSettings(host);
    assert.equal(selected.transport, "sse");
    assert.equal(selected.shellPath, "/bin/bash");
    assert.equal(selected.compaction?.enabled, false);
    assert.equal(selected.retry?.maxRetries, 7);
    // Pi 1.6.1 replaced showCacheMissNotices with one setting per transcript notice.
    assert.deepEqual(selected.notices, { cacheMisses: true, reasoningDrops: false });
    assert.equal("showCacheMissNotices" in selected, false);
    assert.equal(selected.defaultTools, undefined);
    assert.equal(selected.extensions, undefined);
    assert.equal(selected.packages, undefined);
    assert.equal("sessionDirectory" in selected, false);
    selected.retry!.maxRetries = 1;
    assert.equal(host.retry.maxRetries, 7);
    selected.notices!.cacheMisses = false;
    assert.equal(host.notices.cacheMisses, true);
  });

  it("inherits provider registrations and runtime key overrides without host extensions", async () => {
    const host = await testRuntime(temp(), () => []);
    const target = await testRuntime(temp(), () => []);
    await host.runtime.setRuntimeApiKey("conduct-test", "runtime-override");
    target.runtime.unregisterProvider("conduct-test");
    await inheritProviders(target.runtime, new ModelRegistry(host.runtime), ["conduct-test", "conduct-test"]);
    assert.ok(target.runtime.getPhysicalModel("conduct-test", "test"));
    assert.equal(await new ModelRegistry(target.runtime).getApiKeyForProvider("conduct-test"), "runtime-override");
    assert.equal(target.runtime.getRegisteredProviderConfig("conduct-test")?.streamSimple, host.runtime.getRegisteredProviderConfig("conduct-test")?.streamSimple);
  });

  it("creates real shared workflow services and archives raw messages plus complete session entries", async () => {
    const cwd = temp(); const agentDir = temp(); const root = temp(); const config = testConfig();
    const host = await testRuntime(agentDir, () => [toolCall("submit_plan", plan)]);
    const ctx = { cwd, modelRegistry: new ModelRegistry(host.runtime), isProjectTrusted: () => false } as ExtensionCommandContext;
    const appended: UsageRecord[] = [];
    const pi = {
      getSettings: () => ({ transport: "sse", retry: { enabled: false }, extensions: ["not-inherited"] }),
      appendUsage: (record: UsageRecord) => { appended.push(record); },
    } as unknown as ExtensionAPI;
    const services = await createWorkflowAgentServices(config, ctx, pi, root, undefined, agentDir);
    assert.equal(services.settings.extensions, undefined); assert.equal(services.settings.transport, "sse");
    assert.notEqual(services.modelRuntime, host.runtime); assert.equal(services.projectTrusted, false);
    services.createSessionManager = () => SessionManager.create(cwd, path.join(agentDir, "sessions"));
    const result = await runPlanner("Plan", config, ctx, undefined, undefined, services);
    assert.equal(result.valid, true);
    const session = services.usage.snapshot().sessions[0]!;
    // One finished session reports exactly one aggregate record to the parent.
    assert.equal(appended.length, 1);
    assert.deepEqual(appended[0], toUsageRecord(session));
    const messages = JSON.parse(fs.readFileSync(path.join(root, "sessions", `${session.sessionId}.json`), "utf8"));
    const entries = JSON.parse(fs.readFileSync(path.join(root, "sessions", `${session.sessionId}.entries.json`), "utf8"));
    assert.ok(messages.some((message: { role: string }) => message.role === "assistant"));
    assert.ok(entries.some((entry: { type: string }) => entry.type === "message"));
    assert.ok(fs.existsSync(path.join(root, "usage.json")));
  });

  it("applies inherited shell prefix through guarded bash", async () => {
    const { session, config, cwd, provider } = await roleSession("planner");
    await disposeRoleSession(session);
    const prefixed = await createRoleSession(cwd, config.models.planner, [], config.safety, {
      role: "planner", config, agentDir: temp(), modelRuntime: provider.runtime,
      sessionManager: SessionManager.inMemory(cwd), settings: { shellCommandPrefix: "export CONDUCT_PREFIX_TEST=success;" },
    });
    try {
      await prefixed.prompt("Initialize the synthetic tool-test context");
      assert.match(JSON.stringify(await invoke(prefixed, "bash", { command: "printf \"$CONDUCT_PREFIX_TEST\"" })), /success/);
    } finally { await disposeRoleSession(prefixed); }
  });
});

describe("optional capabilities", () => {
  it("rejects wildcards, bad thinking levels, and invalid routing while accepting max", () => {
    const config = testConfig();
    config.models.planner.thinkingLevel = "max";
    config.models.coder.routing = { fallback: { provider: "", model: "none", thinkingLevel: "off" } };
    config.capabilities.mcp.tools.planner = ["mcp__docs__*"];
    const warnings = validateConfig(config);
    assert.equal(config.models.planner.thinkingLevel, "max");
    assert.equal(config.models.coder.routing.fallback, undefined);
    assert.deepEqual(config.capabilities.mcp.tools.planner, []);
    assert.match(warnings.join("\n"), /allowlist/);
  });

  it("ignores project capabilities and executable checks without trust or Conduct consent", () => {
    const cwd = temp(); const agentDir = temp();
    fs.mkdirSync(path.join(cwd, ".pi", "conduct"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".pi", "conduct", "config.json"), JSON.stringify({
      capabilities: { codemode: { enabled: true } }, commands: { test: ["must-not-run"] },
    }));
    // The default is off, so a caller that passes nothing cannot pick up repository commands.
    const defaulted = loadConfig(cwd, agentDir);
    assert.deepEqual(defaulted.config.commands.test, []);
    assert.deepEqual(defaulted.configPaths, []);

    // Pi's project trust alone is not enough: .pi/conduct/ is not a resource Pi protects, so a
    // repository can be trusted while holding nothing but this config.
    const trusted = loadConfig(cwd, agentDir, { projectTrusted: true, projectConsent: false });
    assert.equal(trusted.config.capabilities.codemode.enabled, false);
    assert.deepEqual(trusted.config.commands.test, []);
    assert.match(trusted.warnings.join("\n"), /explicit Conduct consent/);

    // Saved Conduct consent alone is not enough either: it must not outlive a Pi trust denial.
    const untrusted = loadConfig(cwd, agentDir, { projectTrusted: false, projectConsent: true });
    assert.equal(untrusted.config.capabilities.codemode.enabled, false);
    assert.deepEqual(untrusted.config.commands.test, []);
    assert.match(untrusted.warnings.join("\n"), /not trusted by Pi/);

    // Both decisions together unlock the executable parts.
    const granted = loadConfig(cwd, agentDir, { projectTrusted: true, projectConsent: true });
    assert.equal(granted.config.capabilities.codemode.enabled, true);
    assert.deepEqual(granted.config.commands.test, ["must-not-run"]);
    assert.deepEqual(granted.configPaths, [path.join(cwd, ".pi", "conduct", "config.json")]);
  });

  it("merges old saved configurations with safe, disabled capability defaults", () => {
    const config = mergeConfig(structuredClone(DEFAULT_CONFIG), { loop: { ...DEFAULT_CONFIG.loop, maxIterations: 2 } });
    assert.equal(config.capabilities.codemode.enabled, false);
    assert.equal(config.capabilities.mcp.enabled, false);
    assert.deepEqual(config.capabilities.mcp.tools, { planner: [], coder: [], reviewer: [] });
    assert.equal(config.sessions.inheritProviders, true);
  });

  it("loads only servers selected by exact per-role allowlists", () => {
    const config = testConfig(); config.capabilities.mcp.enabled = true;
    config.capabilities.mcp.servers = { docs: { command: "unused" }, other: { command: "unused" } };
    config.capabilities.mcp.tools.planner = ["mcp__docs__read"];
    const loaded = roleMcpConfig("planner", config);
    assert.deepEqual(loaded.servers.map((entry) => entry.name), ["docs"]);
    assert.equal(loaded.autoEnableCodemode, false);
    assert.equal(loaded.servers[0]?.config.exposure, "direct");
    assert.equal(roleMcpConfig("coder", config).servers.length, 0);
    assert.equal(roleExtensions("coder", config).tools.some((name) => name.includes("docs")), false);
    config.capabilities.mcp.tools.coder = ["mcp__absent__read"];
    assert.throws(() => roleMcpConfig("coder", config), /no enabled connection/);
  });

  it("refuses HTTP MCP without explicit network permission and namespace collisions", () => {
    const config = testConfig(); config.capabilities.mcp.enabled = true;
    config.capabilities.mcp.servers = { docs: { url: "https://example.invalid/mcp" } };
    config.capabilities.mcp.tools.planner = ["mcp__docs__read"];
    assert.throws(() => roleMcpConfig("planner", config), /allowNetwork/);
    config.safety.allowNetwork = true;
    assert.equal(roleMcpConfig("planner", config).servers.length, 1);
    config.capabilities.mcp.servers = { "my-docs": { command: "unused" }, my_docs: { command: "unused" } };
    assert.throws(() => roleMcpConfig("planner", config), /collide/);
  });

  it("supports codemode without expanding a planner's registered capabilities", async () => {
    const { session, cwd } = await roleSession("planner", true, (_ctx, request) => {
      if (request === 1) return [toolCall("codemode", { code: 'await tools.write({path:"bad.txt",content:"bad"});' }, "code-write")];
      if (request === 2) return [toolCall("codemode", { code: 'return await tools.bash({command:"sudo echo bad"});' }, "code-bash")];
      return [];
    });
    try {
      assert.ok(session.getAllTools().some((tool) => tool.name === "codemode"));
      assert.equal(session.getToolDefinition("write"), undefined);
      assert.equal(session.getToolDefinition("edit"), undefined);
      const results = session.messages.filter((message) => message.role === "toolResult");
      assert.equal(results.length, 2);
      assert.match(JSON.stringify(results[0]), /write|Unknown|not|undefined/i);
      assert.match(JSON.stringify(results[1]), /Blocked dangerous command/);
      assert.equal(fs.existsSync(`${cwd}/bad.txt`), false);
    } finally { await disposeRoleSession(session); }
  });
});

describe("Conduct role routing", () => {
  it("uses primary first, sticky continuation, and sticky fallback only for transient failures", async () => {
    const { runtime } = await testRuntime(temp(), () => []);
    const model = runtime.getPhysicalModel("conduct-test", "test")!;
    const config = testConfig().models.planner;
    config.routing = {
      continuation: { provider: "conduct-test", model: "test", thinkingLevel: "low" },
      fallback: { provider: "conduct-test", model: "test", thinkingLevel: "high" },
    };
    const route = createRoleRouter(runtime, config);
    const request = { reason: "user" as const, model, thinkingLevel: "off" as const, messages: [] };
    assert.equal(route(request).thinkingLevel, "off");
    const continuation = route({ ...request, reason: "continuation" });
    assert.equal(continuation.thinkingLevel, "low");
    assert.equal(route({ ...request, state: continuation.state }).thinkingLevel, "low");
    const failed = { model, message: { errorMessage: "HTTP 503" }, thinkingLevel: "low" } as never;
    const fallback = route({ ...request, reason: "retry", failed });
    assert.equal(fallback.thinkingLevel, "high");
    assert.equal(route({ ...request, reason: "continuation", state: fallback.state }).thinkingLevel, "high");
    const auth = route({ ...request, reason: "retry", failed: { model, message: { errorMessage: "Invalid API key" }, thinkingLevel: "low" } as never });
    assert.equal(auth.thinkingLevel, "low");
    assert.equal(auth.state, undefined);
    const usageLimit = route({
      ...request,
      reason: "retry",
      failed: {
        model,
        message: {
          errorMessage:
            "429 The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.",
        },
        thinkingLevel: "low",
      } as never,
    });
    assert.equal(usageLimit.thinkingLevel, "low");
    assert.equal(usageLimit.state, undefined);
  });
});

describe("parent usage accounting", () => {
  /** A real parent AgentSession driven by the production callback, so assertions use Pi's own totals. */
  async function accountingFixture(options: { keepTranscripts?: boolean; appendUsage?: (record: UsageRecord) => void } = {}) {
    const root = temp(); const cwd = temp(); const agentDir = temp(); const config = testConfig();
    if (options.keepTranscripts === false) config.artifacts.keepTranscripts = false;
    const host = await testRuntime(agentDir, () => []);
    const ctx = { cwd, modelRegistry: new ModelRegistry(host.runtime), isProjectTrusted: () => false } as ExtensionCommandContext;
    const parentCwd = temp(); const parentAgentDir = temp();
    const parentProvider = await testRuntime(parentAgentDir, () => [{ type: "text", text: "Synthetic parent reply" }]);
    const parent = await createRoleSession(parentCwd, config.models.coder, [], config.safety, {
      modelRuntime: parentProvider.runtime, agentDir: parentAgentDir,
      sessionManager: SessionManager.create(parentCwd, path.join(parentCwd, "sessions")),
    });
    await parent.prompt("Synthetic parent prompt");
    const baseline = parent.getSessionStats();
    const appended: UsageRecord[] = [];
    const pi = {
      getSettings: () => ({}),
      appendUsage: (record: UsageRecord) => {
        appended.push(record);
        options.appendUsage?.(record);
        parent.sessionManager.appendUsage(record.kind, record.provider, record.model, record.usage, record.note);
      },
    } as unknown as ExtensionAPI;
    // Recreating services from the same run directory is what a resume does.
    const createServices = () => createWorkflowAgentServices(config, ctx, pi, root, undefined, agentDir);
    const services = await createServices();
    const children: AgentSession[] = [];
    return {
      root, parent, baseline, appended, services, createServices,
      async child() {
        const created = await roleSession("coder");
        children.push(created.session);
        return created;
      },
      async cleanup() {
        for (const session of children.splice(0)) await disposeRoleSession(session);
        await disposeRoleSession(parent);
      },
    };
  }

  it("charges each new child session to the parent once, keyed by session ID", async () => {
    const f = await accountingFixture({ keepTranscripts: false });
    try {
      const child = await f.child();
      const contextBefore = f.parent.sessionManager.buildSessionContext().messages;
      f.services.onSessionFinished("coder", "coder 1", 1, child.session);
      assert.equal(f.appended.length, 1);
      const row = f.services.usage.snapshot().sessions[0]!;
      assert.equal(f.appended[0]?.kind, "conduct-subagent");
      assert.equal(f.appended[0]?.model, "coder");
      assert.deepEqual(f.appended[0], toUsageRecord(row));
      // Usage entries are accounting, not conversation: the parent's LLM context is unchanged.
      assert.deepEqual(f.parent.sessionManager.buildSessionContext().messages, contextBefore);
      assert.ok(f.baseline.tokens.total > 0, "the parent already carries its own spend");
      const after = f.parent.getSessionStats();
      assert.equal(after.tokens.input - f.baseline.tokens.input, row.input);
      assert.equal(after.tokens.output - f.baseline.tokens.output, row.output);
      assert.equal(after.tokens.cacheRead - f.baseline.tokens.cacheRead, row.cacheRead);
      assert.equal(after.tokens.cacheWrite - f.baseline.tokens.cacheWrite, row.cacheWrite);
      assert.equal(after.tokens.total - f.baseline.tokens.total, row.total);
      assert.ok(Math.abs((after.cost - f.baseline.cost) - row.cost) < 1e-9);
      // Reporting is independent of transcript retention.
      assert.equal(fs.existsSync(path.join(f.root, "sessions")), false);

      // Repeating the callback for one session must not charge the parent twice.
      f.services.onSessionFinished("coder", "coder 1", 1, child.session);
      assert.equal(f.appended.length, 1);
      const repeated = f.parent.getSessionStats();
      assert.deepEqual(repeated.tokens, after.tokens);
      assert.equal(repeated.cost, after.cost);

      // A resumed run restores the ledger from usage.json and must not replay that session.
      const resumed = await f.createServices();
      const before = f.services.usage.snapshot();
      const restored = resumed.usage.snapshot();
      assert.deepEqual(restored.sessions.map((entry) => [entry.sessionId, entry.total, entry.cost]), before.sessions.map((entry) => [entry.sessionId, entry.total, entry.cost]));
      assert.deepEqual(restored.totals, before.totals);
      resumed.onSessionFinished("coder", "coder 1", 1, child.session);
      assert.equal(f.appended.length, 1);

      // Deduplication is by session ID, so a distinct session with the same label/attempt is new.
      const second = await f.child();
      assert.notEqual(second.session.sessionId, child.session.sessionId);
      resumed.onSessionFinished("coder", "coder 1", 1, second.session);
      assert.equal(f.appended.length, 2);
      assert.ok(f.appended[1]?.note?.includes(second.session.sessionId));
      const combined = resumed.usage.snapshot().totals;
      const finalStats = f.parent.getSessionStats();
      assert.equal(finalStats.tokens.total - f.baseline.tokens.total, combined.total);
      assert.ok(Math.abs((finalStats.cost - f.baseline.cost) - combined.cost) < 1e-9);
    } finally { await f.cleanup(); }
  });

  it("keeps usage.json authoritative when parent reporting fails and never replays it", async () => {
    const f = await accountingFixture({ keepTranscripts: true, appendUsage: () => { throw new Error("parent unavailable"); } });
    try {
      const child = await f.child();
      assert.throws(() => f.services.onSessionFinished("coder", "coder 1", 1, child.session), /parent unavailable/);
      // A failed parent append must not cost the run its configured transcript copies: production resume
      // never re-finalizes an already disposed session, so the copies have to exist right now.
      const directory = path.join(f.root, "sessions");
      const messages = JSON.parse(fs.readFileSync(path.join(directory, `${child.session.sessionId}.json`), "utf8")) as Array<{ role: string }>;
      const entries: unknown[] = JSON.parse(fs.readFileSync(path.join(directory, `${child.session.sessionId}.entries.json`), "utf8"));
      assert.ok(messages.some((message) => message.role === "assistant"));
      assert.ok(entries.length > 0);
      const saved = JSON.parse(fs.readFileSync(path.join(f.root, "usage.json"), "utf8")) as { sessions: Array<{ sessionId: string }> };
      assert.deepEqual(saved.sessions.map((entry) => entry.sessionId), [child.session.sessionId]);
      const resumed = await f.createServices();
      assert.deepEqual(resumed.usage.snapshot().sessions.map((entry) => entry.sessionId), [child.session.sessionId]);
      resumed.onSessionFinished("coder", "coder 1", 1, child.session);
      assert.equal(f.appended.length, 1, "the failed session is not retried or replayed");
      assert.equal(f.parent.getSessionStats().tokens.total, f.baseline.tokens.total);
    } finally { await f.cleanup(); }
  });

  it("surfaces a parent append failure instead of retrying the role as a transient model error", async () => {
    const cwd = temp(); const agentDir = temp(); const root = temp(); const config = testConfig();
    // Role retries are on and the hook fails with a message the transient classifier accepts.
    config.retry.enabled = true; config.retry.maxRetries = 2; config.retry.baseDelayMs = 1; config.retry.maxDelayMs = 2;
    const host = await testRuntime(agentDir, () => [toolCall("submit_plan", plan)]);
    const ctx = { cwd, modelRegistry: new ModelRegistry(host.runtime), isProjectTrusted: () => false } as ExtensionCommandContext;
    const appended: UsageRecord[] = [];
    const pi = {
      getSettings: () => ({}),
      appendUsage: (record: UsageRecord) => { appended.push(record); throw new Error("write EPIPE"); },
    } as unknown as ExtensionAPI;
    const services = await createWorkflowAgentServices(config, ctx, pi, root, undefined, agentDir);
    services.createSessionManager = () => SessionManager.create(cwd, path.join(agentDir, "sessions"));
    await assert.rejects(runPlanner("Plan", config, ctx, undefined, undefined, services), /EPIPE/);
    // The accounting failure is not a model failure: the attempt is not re-run, so it neither creates a
    // second session nor charges the parent a second time.
    assert.equal(host.requests, 1);
    assert.equal(appended.length, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(root, "usage.json"), "utf8")) as { sessions: Array<{ sessionId: string }> };
    assert.equal(saved.sessions.length, 1);
  });
});
