import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createRunDirectory, saveConfig, saveUserPrompt } from "../src/artifacts.js";
import { ConductProgress } from "../src/ui.js";
import { runConductWorkflow } from "../src/supervisor.js";
import { loadResumeRun } from "../src/resume.js";
import type { Exec } from "../src/git.js";
import { fileURLToPath } from "node:url";
import { ReviewPauseControl } from "../src/pause.js";
import type { ConductConfig, ReviewFinding, ReviewResult } from "../src/schemas.js";
import { plan, compliance, review, servicesFor, tempDirectory, testConfig, testRuntime, toolCall } from "./helpers.js";

async function fixture(interrupt: boolean, script?: Parameters<typeof testRuntime>[1], external = false) {
  const cwd = tempDirectory(); const agentDir = tempDirectory(); const config: ConductConfig = testConfig();
  if (external) config.models.coder = { command: [process.execPath, fileURLToPath(new URL("./fixtures/external-agent.mjs", import.meta.url)), "edit"] };
  const exec: Exec = async (command, args) => {
    const result = spawnSync(command, args, { cwd, encoding: "utf8" });
    return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "", killed: false, truncated: false };
  };
  for (const args of [["init", "-q"], ["config", "user.name", "Test"], ["config", "user.email", "test@example.invalid"]]) await exec("git", args);
  fs.writeFileSync(path.join(cwd, ".gitignore"), ".pi/\n"); fs.writeFileSync(path.join(cwd, "work.txt"), "before");
  await exec("git", ["add", "."]); await exec("git", ["commit", "-qm", "initial"]);
  const ctx = { cwd, isProjectTrusted: () => true, ui: {
    setWidget() {}, setStatus() {}, notify() {},
    theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text },
  } } as unknown as ExtensionCommandContext;
  config.loop.requirePassingChecks = true;
  config.commands.test = ["test \"$(cat work.txt)\" = after"];
  const root = path.join(cwd, config.artifacts.root);
  const { dir } = createRunDirectory(root, "synthetic-run");
  saveUserPrompt(dir, "Update work.txt"); saveConfig(dir, config);
  const provider = await testRuntime(agentDir, script ?? ((_ctx, request) => {
    if (request === 1) return [toolCall("submit_plan", plan)];
    if (external) return [toolCall("submit_review", review)];
    if (request === 2) return [toolCall("write", { path: "work.txt", content: "after" })];
    if (interrupt && request === 3) throw new Error("ECONNREFUSED");
    if (request === (interrupt ? 5 : 4)) return [toolCall("submit_review", review)];
    return [toolCall("submit_compliance", compliance)];
  }));
  const progress = new ConductProgress(ctx, ["f12"]);
  const services = servicesFor(cwd, agentDir, config, provider.runtime, dir.root);
  return { cwd, agentDir, config, exec, ctx, dir, root, provider, services, progress,
    cleanup() { progress.clear(); fs.rmSync(cwd, { recursive: true, force: true }); fs.rmSync(agentDir, { recursive: true, force: true }); } };
}

describe("synthetic model-backed workflows", () => {
  it("runs planning, file edits, real checks, review and artifacts end to end", async () => {
    const f = await fixture(false);
    try {
      const result = await runConductWorkflow("Update work.txt", f.config, f.ctx, f.exec, "", f.dir, undefined, f.progress, undefined, f.services);
      assert.equal(result.success, true); assert.equal(result.iterations, 1);
      assert.deepEqual(result.modifiedFiles, ["work.txt"]);
      assert.equal(f.provider.requests, 4);
      assert.equal(f.services.usage.snapshot().sessions.length, 3);
      assert.equal(JSON.parse(fs.readFileSync(f.dir.statePath, "utf8")).status, "completed");
      assert.ok(fs.existsSync(path.join(f.dir.root, "final-summary.md")));
      const transcript = JSON.parse(fs.readFileSync(path.join(f.dir.root, "iteration-1", "coder-transcript.json"), "utf8"));
      assert.ok(transcript.some((message: { role: string; model?: string }) => message.role === "assistant" && message.model === "test"));
      const savedPrompt = fs.readFileSync(path.join(f.dir.root, "iteration-1", "coder-prompt.md"), "utf8");
      const userContent = transcript.find((message: { role: string }) => message.role === "user").content;
      assert.equal(typeof userContent === "string" ? userContent : userContent[0].text, savedPrompt);
      assert.match(savedPrompt, /Handoff protocol: submit the finished result with submit_compliance/);
    } finally { f.cleanup(); }
  });

  it("runs an external coder between model-backed planning and review", async () => {
    const f = await fixture(false, undefined, true);
    try {
      const result = await runConductWorkflow("Update work.txt", f.config, f.ctx, f.exec, "", f.dir, undefined, f.progress, undefined, f.services);
      assert.equal(result.success, true);
      assert.deepEqual(result.modifiedFiles, ["work.txt"]);
      assert.equal(f.provider.requests, 2);
      const usage = JSON.parse(fs.readFileSync(path.join(f.dir.root, "usage.json"), "utf8"));
      assert.equal(usage.sessions.find((session: { role: string }) => session.role === "coder").usageUnknown, true);
      assert.equal(usage.totals.total, 40);
      const iteration = path.join(f.dir.root, "iteration-1");
      const transcript = JSON.parse(fs.readFileSync(path.join(iteration, "coder-transcript.json"), "utf8"));
      assert.equal(transcript.exitCode, 0);
      assert.equal(transcript.backend, "external");
      assert.match(transcript.stderr, /fixture stderr/);
      const prompt = fs.readFileSync(path.join(iteration, "coder-prompt.md"), "utf8");
      assert.match(prompt, /JSON object on stdout/);
      assert.match(transcript.stdout, /Update work.txt/);
    } finally { f.cleanup(); }
  });

  it("pauses after review, saves the dialogue, and resumes with the updated report without repeating roles", async () => {
    const finding = (issue: string): ReviewFinding => ({ issue, severity: "important", expectedFix: "Change the implementation", rationale: "Review context" });
    const draft: ReviewResult = { ...review, status: "needs_changes", findings: [finding("Open item"), finding("Defer this item")] };
    const dispositions = [{ issue: "Defer this item", reason: "Outside task", reference: "TRACKER-5" }];
    const controller = new AbortController();
    let lastText = "";
    const pause = new ReviewPauseControl(async (dialog) => {
      assert.equal(f.provider.requests, 4);
      assert.deepEqual(dialog.data.report.findings, draft.findings);
      assert.equal(JSON.parse(fs.readFileSync(f.dir.statePath, "utf8")).status, "paused");
      await dialog.send("Please file the second finding and defer it; we can discuss resume later.");
      assert.equal(dialog.data.turns[0]?.reply, "Filed TRACKER-5.");
      assert.equal(dialog.data.decision, undefined);
      controller.abort();
    });
    const f = await fixture(false, (context, request) => {
      const user = context.messages.findLast((m) => m.role === "user");
      lastText = typeof user?.content === "string" ? user.content : user?.content.map((c) => c.type === "text" ? c.text : "").join("") ?? "";
      switch (request) {
        case 1: return [toolCall("submit_plan", plan)];
        case 2: return [toolCall("write", { path: "work.txt", content: "after" })];
        case 3: { pause.toggle(); return [toolCall("submit_compliance", compliance)]; }
        case 4: return [toolCall("submit_review", draft)];
        case 5: return [toolCall("bash", { command: "printf 'TRACKER-5'" })];
        case 6: return [{ type: "text", text: "Filed TRACKER-5." }];
        case 7: return [toolCall("submit_review", { ...draft, findings: draft.findings.slice(0, 1), deferredFindings: dispositions })];
        case 8: return [toolCall("submit_compliance", compliance)];
        default: return [toolCall("submit_review", review)];
      }
    });
    try {
      const first = await runConductWorkflow("Update work.txt", f.config, f.ctx, f.exec, "", f.dir, controller.signal, f.progress, undefined, f.services, pause);
      assert.equal(first.resumable, true);
      const checkpoint = JSON.parse(fs.readFileSync(f.dir.statePath, "utf8"));
      assert.equal(checkpoint.resumeAction, "reviewBoundary");
      // Simulate the persisted state from a process that exited without running shutdown handlers.
      fs.writeFileSync(f.dir.statePath, JSON.stringify({ ...checkpoint, status: "paused" }));
      fs.appendFileSync(path.join(f.dir.root, "iteration-1", "pause.json"), "\n");
      const loaded = await loadResumeRun(f.root, "synthetic-run", f.cwd, f.exec);
      const continuePause = new ReviewPauseControl(async (dialog) => {
        assert.equal(f.provider.requests, 6);
        assert.match(dialog.data.turns[0]!.instruction, /discuss resume later/);
        await dialog.resume();
        assert.match(lastText, /Filed TRACKER-5\./);
        assert.match(lastText, /structured Resume control/);
      });
      const resumed = await runConductWorkflow("Update work.txt", loaded.config, f.ctx, f.exec, "", loaded.dir, undefined, f.progress, loaded.resume, f.services, continuePause);
      assert.equal(resumed.success, true);
      assert.equal(resumed.iterations, 2);
      assert.equal(f.provider.requests, 9);
      assert.deepEqual(resumed.lastReview?.deferredFindings, dispositions);
      const pauseArtifact = JSON.parse(fs.readFileSync(path.join(f.dir.root, "iteration-1", "pause.json"), "utf8"));
      assert.deepEqual(pauseArtifact.decision.deferredFindings, dispositions);
      const coderPrompt = fs.readFileSync(path.join(f.dir.root, "iteration-2", "attempt-2", "coder-prompt.md"), "utf8");
      assert.match(coderPrompt.split("Human-deferred findings")[0]!, /Open item/);
      assert.doesNotMatch(coderPrompt.split("Human-deferred findings")[0]!, /Defer this item/);
      assert.match(lastText, /Human-deferred findings[\s\S]*TRACKER-5/);
      assert.match(lastText, /Git diff since the previous review:[\s\S]*\(empty - no changes\)/);
    } finally { f.cleanup(); }
  });

  it("uses the same external reviewer for discussion and structured finalization", async () => {
    const f = await fixture(false);
    f.config.models.reviewer = { command: [process.execPath, fileURLToPath(new URL("./fixtures/external-agent.mjs", import.meta.url)), "review-pause"] };
    const pause = new ReviewPauseControl(async (dialog) => {
      assert.match(dialog.data.report.findings[0]!.issue, /Optional concern/);
      await dialog.send("Defer the concern and accept as is.");
      assert.match(dialog.data.turns[0]!.reply!, /We can defer that concern/);
      assert.equal(dialog.data.decision, undefined);
      await dialog.resume();
    });
    pause.toggle();
    try {
      const result = await runConductWorkflow("Update work.txt", f.config, f.ctx, f.exec, "", f.dir, undefined, f.progress, undefined, f.services, pause);
      assert.equal(result.success, true);
      assert.equal(result.iterations, 1);
      assert.equal(f.provider.requests, 3);
      assert.deepEqual(result.lastReview?.deferredFindings, [{ issue: "Optional concern", reason: "Human deferred this" }]);
      assert.equal(f.services.usage.snapshot().sessions.filter((s) => s.usageUnknown).length, 3);
      const iteration = path.join(f.dir.root, "iteration-1");
      assert.match(fs.readFileSync(path.join(iteration, "review-pause-command-1.json"), "utf8"), /We can defer that concern/);
      assert.match(fs.readFileSync(path.join(iteration, "review-pause-command-2.json"), "utf8"), /Human accepted/);
    } finally { f.cleanup(); }
  });

  it("dismisses an untouched pause without spending another model turn", async () => {
    const f = await fixture(false);
    const pause = new ReviewPauseControl(async (dialog) => { await dialog.resume(); });
    assert.equal(pause.toggle(), true);
    assert.equal(pause.toggle(), false);
    assert.equal(pause.toggle(), true);
    try {
      const result = await runConductWorkflow("Update work.txt", f.config, f.ctx, f.exec, "", f.dir, undefined, f.progress, undefined, f.services, pause);
      assert.equal(result.success, true);
      assert.equal(f.provider.requests, 4);
      assert.equal(pause.requested, false);
    } finally { f.cleanup(); }
  });

  it("retains partial edits, resumes without replanning, and carries usage forward", async () => {
    const f = await fixture(true);
    try {
      const first = await runConductWorkflow("Update work.txt", f.config, f.ctx, f.exec, "", f.dir, undefined, f.progress, undefined, f.services);
      assert.equal(first.resumable, true); assert.equal(first.success, false);
      assert.equal(fs.readFileSync(path.join(f.cwd, "work.txt"), "utf8"), "after");
      const loaded = await loadResumeRun(f.root, "synthetic-run", f.cwd, f.exec);
      assert.equal(loaded.resume.state.resumeAction, "coder");
      const resumedServices = servicesFor(f.cwd, f.agentDir, loaded.config, f.provider.runtime, f.dir.root);
      const result = await runConductWorkflow("Update work.txt", loaded.config, f.ctx, f.exec, "", loaded.dir, undefined, f.progress, loaded.resume, resumedServices);
      assert.equal(result.success, true); assert.equal(f.provider.requests, 5);
      assert.equal(resumedServices.usage.snapshot().sessions.length, 4);
      assert.equal(resumedServices.usage.snapshot().totals.cost, 0.01);
      assert.ok(fs.existsSync(path.join(f.dir.root, "iteration-1", "attempt-2", "coder-transcript.json")));
    } finally { f.cleanup(); }
  });

  it("only overrides minor cutoff and maxIterations when the human explicitly requests an extra iteration", async () => {
    const minorFinding: ReviewFinding = { issue: "Minor wording", severity: "minor", expectedFix: "Polish wording", rationale: "Clarity" };
    const draft: ReviewResult = { ...review, status: "needs_changes", approvalRationale: undefined, findings: [minorFinding] };

    // 1. Just asking a question and pressing normal Ctrl+R does NOT override stop rules.
    const questionPause = new ReviewPauseControl(async (dialog) => {
      await dialog.send("What does finding 1 mean?");
      await dialog.resume();
    });
    questionPause.toggle();
    const q = await fixture(false, (_ctx, request) => {
      switch (request) {
        case 1: return [toolCall("submit_plan", plan)];
        case 2: return [toolCall("write", { path: "work.txt", content: "after" })];
        case 3: return [toolCall("submit_compliance", compliance)];
        case 4: return [toolCall("submit_review", draft)];
        case 5: return [{ type: "text", text: "It is just a minor style note." }];
        default: return [toolCall("submit_review", draft)];
      }
    });
    q.config.loop.maxIterations = 1;
    q.config.loop.minorFindingIterationCutoff = 1;
    try {
      const result = await runConductWorkflow("Update work.txt", q.config, q.ctx, q.exec, "", q.dir, undefined, q.progress, undefined, q.services, questionPause);
      assert.equal(result.success, false);
      assert.equal(result.iterations, 1);
      assert.match(result.reason, /minorFindingIterationCutoff/);
    } finally { q.cleanup(); }

    // 2. Explicitly opting into +1 iteration (Ctrl+N) overrides minor cutoff and grants 1 extra iteration.
    const extendPause = new ReviewPauseControl(async (dialog) => {
      assert.equal(dialog.context?.iteration, 1);
      assert.equal(dialog.context?.maxIterations, 1);
      await dialog.send("Please have the coder fix finding 1 anyway.");
      await dialog.resume(undefined, { allowExtraIteration: true });
    });
    extendPause.toggle();
    const f = await fixture(false, (_ctx, request) => {
      switch (request) {
        case 1: return [toolCall("submit_plan", plan)];
        case 2: return [toolCall("write", { path: "work.txt", content: "after" })];
        case 3: return [toolCall("submit_compliance", compliance)];
        case 4: return [toolCall("submit_review", draft)];
        case 5: return [{ type: "text", text: "Understood, I will keep finding 1 for the coder." }];
        case 6: return [toolCall("submit_review", draft)];
        case 7: return [toolCall("submit_compliance", compliance)];
        default: return [toolCall("submit_review", review)];
      }
    });
    f.config.loop.maxIterations = 1;
    f.config.loop.minorFindingIterationCutoff = 1;
    try {
      const result = await runConductWorkflow("Update work.txt", f.config, f.ctx, f.exec, "", f.dir, undefined, f.progress, undefined, f.services, extendPause);
      assert.equal(result.success, true);
      assert.equal(result.iterations, 2);
      assert.equal(fs.existsSync(path.join(f.dir.root, "review-objects")), false);
    } finally { f.cleanup(); }
  });

  it("saves external run diagnostics even when keepTranscripts is false", async () => {
    const f = await fixture(false, undefined, true);
    f.config.artifacts.keepTranscripts = false;
    try {
      const result = await runConductWorkflow("Update work.txt", f.config, f.ctx, f.exec, "", f.dir, undefined, f.progress, undefined, f.services);
      assert.equal(result.success, true);
      const iteration = path.join(f.dir.root, "iteration-1");
      assert.equal(fs.existsSync(path.join(iteration, "coder-transcript.json")), false);
      const diag = JSON.parse(fs.readFileSync(path.join(iteration, "coder-external-run.json"), "utf8"));
      assert.equal(diag.backend, "external");
      assert.equal(diag.exitCode, 0);
      assert.equal(typeof diag.durationMs, "number");
      assert.match(diag.stderr, /fixture stderr/);
      assert.equal("stdout" in diag, false);
    } finally { f.cleanup(); }
  });
});
