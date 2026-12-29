import * as fs from "node:fs";
import * as path from "node:path";
import type {
  CheckGroup,
  CoderCompliance,
  ConductConfig,
  ImplementationPlan,
  ReviewResult,
  RunState,
} from "./schemas.js";
import { DEFAULT_CONFIG } from "./schemas.js";
import { mergeConfig, validateConfig } from "./config.js";
import { loadPausedReview, type PausedReview } from "./pause.js";
import {
  findLatestIterationFile,
  getActiveRunPid,
  openRunDirectory,
  readJson,
  readText,
  saveState,
  type RunDirectory,
} from "./artifacts.js";
import { fingerprintWorkspace, getGitHead, getGitRoot, type Exec } from "./git.js";
import {
  validateRoleOutput,
} from "./validation.js";

export interface ResumeWorkflowData {
  state: RunState;
  plan?: ImplementationPlan;
  reviewHistory: ReviewResult[];
  lastChecks: CheckGroup[];
  lastCoderCompliance: CoderCompliance | null;
  pausedReview?: PausedReview;
}

export interface LoadedResumeRun {
  dir: RunDirectory;
  userPrompt: string;
  config: ConductConfig;
  resume: ResumeWorkflowData;
}

export interface LoadResumeOptions {
  /** Accept the current working tree as the new recovery checkpoint. */
  forceWorkspace?: boolean;
}

export async function loadResumeRun(
  artifactRoot: string,
  runId: string,
  repoRoot: string,
  exec: Exec,
  options: LoadResumeOptions = {},
): Promise<LoadedResumeRun> {
  if (!runId || path.basename(runId) !== runId || runId === "." || runId === "..") {
    throw new Error("Invalid Conduct run id");
  }
  const root = path.join(artifactRoot, runId);
  const dir = openRunDirectory(root);
  for (const required of [dir.userPromptPath, dir.configPath, dir.statePath]) {
    if (!fs.existsSync(required)) throw new Error(`Run is missing ${path.basename(required)}`);
  }

  const state = readJson<RunState>(dir.statePath);
  const resumeActions = ["planning", "coder", "checks", "reviewer", "reviewBoundary"];
  const runStages = [
    "planning",
    "validatingPlan",
    "implementing",
    "runningChecks",
    "reviewing",
    "paused",
    "fixing",
  ];
  if (
    state.version !== 1 ||
    !["running", "paused", "interrupted", "completed", "failed", "needsUserIntervention"].includes(state.status) ||
    !runStages.includes(state.stage) ||
    !resumeActions.includes(state.resumeAction) ||
    !Number.isInteger(state.iteration) ||
    state.iteration < 0 ||
    !Number.isInteger(state.attempt) ||
    state.attempt < 1 ||
    typeof state.baseHead !== "string"
  ) {
    throw new Error("Run predates resumable state format and cannot be resumed safely");
  }
  const activePid = getActiveRunPid(dir);
  const abandoned = state.status === "running" && !activePid;
  const paused = state.status === "paused" && !activePid && state.resumeAction === "reviewBoundary";
  if (state.status !== "interrupted" && !abandoned && !paused) {
    throw new Error(`Run status is ${state.status}; only interrupted or inactive paused runs can be resumed`);
  }
  if (state.repoRoot && path.resolve(state.repoRoot) !== path.resolve(repoRoot)) {
    throw new Error(`Run belongs to a different repository: ${state.repoRoot}`);
  }
  if (!state.workspaceFingerprint) {
    throw new Error("Run has no workspace checkpoint and cannot be resumed safely");
  }
  const currentHead = await getGitHead(exec);
  if (currentHead !== state.baseHead) {
    throw new Error("The repository HEAD changed since Conduct started and cannot be resumed safely");
  }
  const currentFingerprint = await fingerprintWorkspace(exec, [dir.root]);
  // A parent-process crash can occur while an in-flight coder is writing. Its
  // next checkpoint has not yet been saved, so those partial changes are
  // expected to differ from the pre-coder fingerprint. The other roles do not
  // write to the workspace, so a mismatch there remains unsafe and is rejected.
  const hasRecoverableCoderChanges =
    abandoned &&
    state.resumeAction === "coder" &&
    state.inFlightRole === "coder" &&
    currentFingerprint !== state.workspaceFingerprint;
  const workspaceWasForced =
    options.forceWorkspace === true && currentFingerprint !== state.workspaceFingerprint;
  if (
    currentFingerprint !== state.workspaceFingerprint &&
    !hasRecoverableCoderChanges &&
    !workspaceWasForced
  ) {
    throw new Error(
      "The working tree has changed since Conduct was interrupted. Restore the checkpointed workspace before resuming.",
    );
  }

  let plan: ImplementationPlan | undefined;
  if (fs.existsSync(dir.planJsonPath)) {
    const candidate = readJson<ImplementationPlan>(dir.planJsonPath);
    // The strict role validator, not just the semantic one: a saved artifact must satisfy the same
    // schema the planner's live handoff tool enforces.
    const validation = validateRoleOutput("planner", candidate);
    if (!validation.valid) throw new Error(`Saved plan is invalid: ${validation.errors.join(", ")}`);
    plan = candidate;
  }
  if (state.resumeAction !== "planning" && !plan) {
    throw new Error("Run has no valid saved plan");
  }

  const reviewHistory: ReviewResult[] = [];
  for (let iteration = 1; iteration < Math.max(state.iteration, 1); iteration++) {
    const reviewPath = findLatestIterationFile(dir, iteration, "review.json");
    if (reviewPath) {
      const review = readJson<ReviewResult>(reviewPath);
      const validation = validateRoleOutput("reviewer", review);
      if (!validation.valid) throw new Error(`Saved review is invalid: ${validation.errors.join(", ")}`);
      reviewHistory.push(review);
    }
  }

  let lastChecks: CheckGroup[] = [];
  let lastCoderCompliance: CoderCompliance | null = null;
  const handoffIteration = state.resumeAction === "coder" ? state.iteration - 1 : state.iteration;
  if (handoffIteration > 0) {
    const checksPath = findLatestIterationFile(dir, handoffIteration, path.join("checks", "results.json"));
    if (checksPath) {
      const savedChecks = readJson<unknown>(checksPath);
      if (!isCheckGroups(savedChecks)) throw new Error("Saved check results are invalid");
      lastChecks = savedChecks;
    }
    const compliancePath = findLatestIterationFile(dir, handoffIteration, "coder-compliance.json");
    if (compliancePath) {
      const compliance = readJson<CoderCompliance>(compliancePath);
      const validation = validateRoleOutput("coder", compliance);
      if (!validation.valid) {
        throw new Error(`Saved coder compliance is invalid: ${validation.errors.join(", ")}`);
      }
      lastCoderCompliance = compliance;
    }
  }
  if ((state.resumeAction === "checks" || state.resumeAction === "reviewer" || state.resumeAction === "reviewBoundary") && !lastCoderCompliance) {
    throw new Error("Run is missing the coder checkpoint required for resume");
  }
  const savedConfig = readJson<ConductConfig>(dir.configPath);
  // Merge with defaults so runs saved before a config schema change (e.g. the
  // addition of the `retry` section) still load and run with safe defaults for
  // any newly introduced fields.
  const config = mergeConfig(structuredClone(DEFAULT_CONFIG), savedConfig);
  validateConfig(config);
  if ((state.resumeAction === "reviewer" || state.resumeAction === "reviewBoundary") && lastChecks.length === 0) {
    const hasConfiguredChecks = [
      ...config.commands.format,
      ...config.commands.lint,
      ...config.commands.test,
    ].length > 0;
    if (hasConfiguredChecks) throw new Error("Run is missing the check checkpoint required for resume");
  }

  const pausedReview = state.resumeAction === "reviewBoundary" ? loadPausedReview(dir, state.iteration) : undefined;

  if (abandoned || workspaceWasForced) {
    state.status = "interrupted";
    state.interruptionKind = "unexpected";
    state.error = workspaceWasForced
      ? "Workspace fingerprint was rebased by /conduct force-resume"
      : hasRecoverableCoderChanges
        ? "Previous Conduct process exited while the coder may have made partial changes"
        : "Previous Conduct process exited without a terminal checkpoint";
    state.workspaceFingerprint = currentFingerprint;
    state.updatedAt = new Date().toISOString();
    saveState(dir, state);
  }

  return {
    dir,
    userPrompt: readText(dir.userPromptPath),
    config,
    resume: { state, plan, reviewHistory, lastChecks, lastCoderCompliance, pausedReview },
  };
}

function isCheckGroups(value: unknown): value is CheckGroup[] {
  return Array.isArray(value) && value.every((group) => {
    if (!group || typeof group !== "object") return false;
    const candidate = group as { groupName?: unknown; results?: unknown };
    return typeof candidate.groupName === "string" &&
      Array.isArray(candidate.results) &&
      candidate.results.every((result) => {
        if (!result || typeof result !== "object") return false;
        const check = result as Record<string, unknown>;
        return typeof check.command === "string" &&
          typeof check.exitCode === "number" &&
          typeof check.stdout === "string" &&
          typeof check.stderr === "string" &&
          typeof check.durationMs === "number" &&
          (check.outputTruncated === undefined || typeof check.outputTruncated === "boolean");
      });
  });
}

export async function markRunInterrupted(
  dir: RunDirectory,
  exec: Exec,
  reason: string,
  kind: "cancelled" | "agent" | "unexpected",
): Promise<void> {
  let state: RunState;
  try {
    state = readJson<RunState>(dir.statePath);
  } catch {
    return;
  }
  state.status = "interrupted";
  state.error = reason;
  state.interruptionKind = kind;
  // Keep the last good checkpoint when the workspace cannot be fingerprinted now (a large diff can
  // exceed the capture limit). Dropping the interruption record would be worse, and a stale
  // fingerprint only ever makes resume stricter: it must still match to resume.
  try {
    state.workspaceFingerprint = await fingerprintWorkspace(exec, [dir.root]);
  } catch {
    // Leave state.workspaceFingerprint as the last successful checkpoint.
  }
  state.updatedAt = new Date().toISOString();
  saveState(dir, state);
}

export async function initializeRunIdentity(
  state: RunState,
  dir: RunDirectory | undefined,
  exec: Exec,
): Promise<void> {
  if (!dir) return;
  state.repoRoot = path.resolve((await getGitRoot(exec)) ?? "");
  state.baseHead = await getGitHead(exec);
  state.workspaceFingerprint = await fingerprintWorkspace(exec, [dir.root]);
}
