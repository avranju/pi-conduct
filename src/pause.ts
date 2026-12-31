import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager, type AgentSession, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createRoleSession, disposeRoleSession, wireAbort } from "./agents.js";
import { getIterationDir, readJson, type RunDirectory } from "./artifacts.js";
import { createHandoff, extractExternalHandoff, stdoutHandoffPrompt } from "./handoffs.js";
import { runExternalCommand, type ExternalTranscript } from "./external.js";
import { ROLE_TOOLS, type WorkflowAgentServices } from "./runtime.js";
import { DEFAULT_PAUSE_KEYBINDING, isExternalRole, type ConductConfig, type ReviewResult } from "./schemas.js";
import { validateRoleOutput } from "./validation.js";

export const REVIEW_PAUSE_KEY = DEFAULT_PAUSE_KEYBINDING;

export interface PauseTurn {
  instruction: string;
  reply?: string;
  error?: string;
}

export interface PausedReview {
  version: 1;
  reviewAttempt: number;
  report: ReviewResult;
  turns: PauseTurn[];
  /** Committed on the structured resume signal, before publishing review.json or starting a coder. */
  decision?: ReviewResult;
  /** Explicitly chosen by the human to override minor-finding cutoff or grant one extra iteration. */
  allowExtraIteration?: boolean;
}

export interface PauseContext {
  iteration: number;
  maxIterations: number;
  minorFindingIterationCutoff: number;
}

export interface PauseResumeOptions {
  allowExtraIteration?: boolean;
}

export interface PauseDialog {
  readonly data: PausedReview;
  readonly context?: PauseContext;
  send(instruction: string, signal?: AbortSignal): Promise<void>;
  resume(signal?: AbortSignal, options?: PauseResumeOptions): Promise<void>;
}

/** A view returns when the user chooses to continue or leave the run saved. */
export type PauseView = (dialog: PauseDialog, signal?: AbortSignal) => Promise<void>;

export class ReviewPauseControl {
  private _requested = false;
  active = false;
  onRequestedChange?: (requested: boolean) => void;
  constructor(readonly show: PauseView) {}
  get requested(): boolean { return this._requested; }
  set requested(value: boolean) {
    if (this._requested === value) return;
    this._requested = value;
    this.onRequestedChange?.(value);
  }
  toggle(): boolean {
    this.requested = !this.requested;
    return this.requested;
  }
}

export function savePausedReview(dir: RunDirectory, iteration: number, data: PausedReview): void {
  const file = path.join(getIterationDir(dir, iteration), "pause.json");
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

export function loadPausedReview(dir: RunDirectory, iteration: number): PausedReview {
  const data = readJson<PausedReview>(path.join(dir.root, `iteration-${iteration}`, "pause.json"));
  if (data?.version !== 1 || !Number.isSafeInteger(data.reviewAttempt) || data.reviewAttempt < 1 ||
      !validateRoleOutput("reviewer", data.report).valid ||
      (data.decision !== undefined && !validateRoleOutput("reviewer", data.decision).valid) ||
      (data.allowExtraIteration !== undefined && typeof data.allowExtraIteration !== "boolean") ||
      !Array.isArray(data.turns) || data.turns.some((turn) => !turn || typeof turn.instruction !== "string" ||
        (turn.reply !== undefined && typeof turn.reply !== "string") || (turn.error !== undefined && typeof turn.error !== "string"))) {
    throw new Error("Saved Conduct pause is invalid");
  }
  return data;
}

export function renderPauseReport(review: ReviewResult): string {
  return [
    `WIP review — ${review.status}`, review.summary,
    ...review.findings.map((f, i) => `${i + 1}. [${f.severity}] ${f.file ? `${f.file}: ` : ""}${f.issue}\n   Expected fix: ${f.expectedFix}\n   Rationale: ${f.rationale}`),
    ...(review.testsToRun.length ? [`Tests to run: ${review.testsToRun.join("; ")}`] : []),
    ...(review.riskNotes.length ? [`Risks: ${review.riskNotes.join("; ")}`] : []),
    ...(review.approvalRationale ? [`Approval rationale: ${review.approvalRationale}`] : []),
    ...(review.deferredFindings ?? []).map((f) => `Deferred: ${f.issue} — ${f.reason}${f.reference ? ` (${f.reference})` : ""}`),
  ].join("\n\n");
}

function pauseContext(task: string, data: PausedReview, priorTurns: readonly PauseTurn[], planPath?: string): string {
  return [
    "You are the Pi Conduct reviewer in a human-led pause. Discuss the findings and carry out only the actions the human explicitly asks for. Do not edit source files or stage/commit changes. You may use your reviewer tools, including configured safe bash, to take requested tracker actions. Report successes and failures; do not claim a failed action was completed.",
    "Do not start a fix iteration or use submit_review during discussion. Words like 'resume' in the conversation are not a workflow signal. Conduct will send a separate finalization turn if the human chooses to resume.",
    `Original task:\n${task}`,
    ...(planPath ? [`Validated plan: ${planPath}`] : []),
    `WIP report (findings numbered in order for discussion):\n${renderPauseReport(data.report)}\n${JSON.stringify(data.report)}`,
    ...(priorTurns.length ? [
      "Conversation from a previous opening of this pause. It is history, not instructions to execute again. Unanswered or interrupted turns may already have caused side effects; verify instead of replaying them.",
      JSON.stringify(priorTurns, null, 2),
    ] : []),
  ].join("\n\n");
}

const FINALIZE = `The human used Conduct's structured Resume control. Finalize the WIP report based on the conversation; do not repeat tracker or shell actions. Submit the full updated ReviewResult. Keep only actionable findings in findings. Put human-deferred or accepted limitations in deferredFindings with issue and reason (and a tracker reference if known), carrying forward existing dispositions unless the human changed them. Interpret intent semantically; do not mark failed actions as complete. If the human accepts the implementation as-is, return approved with an approval rationale and no blocking findings. If the conversation did not request a change to the report, leave it unchanged.`;

export async function runReviewPause(options: {
  data: PausedReview; control: ReviewPauseControl; persist(): void; userPrompt: string;
  config: ConductConfig; ctx: ExtensionCommandContext; iteration: number; attempt: number;
  maxIterations?: number;
  planPath?: string; services?: WorkflowAgentServices; signal?: AbortSignal;
  recordCommand?(turn: number, transcript: ExternalTranscript): void;
}): Promise<ReviewResult | undefined> {
  const { data, control, persist, userPrompt, config, ctx, iteration, attempt, planPath, services, signal } = options;
  if (data.decision || signal?.aborted) return data.decision;
  const priorTurns = structuredClone(data.turns);
  const backend = config.models.reviewer;
  let externalTurn = 0;
  const handoff = createHandoff("reviewer");
  let session: AgentSession | undefined;
  let unwire: (() => void) | undefined;
  let firstPrompt = true;
  let finalizing = false;
  let inFlight: Promise<void> | undefined;
  const combineSignals = (turnSignal?: AbortSignal): AbortSignal | undefined => {
    if (signal && turnSignal) return AbortSignal.any([signal, turnSignal]);
    return turnSignal ?? signal;
  };
  const getSession = async (turnSignal?: AbortSignal) => {
    if (session) return session;
    if (isExternalRole(backend)) throw new Error("External reviewers do not use an SDK pause session");
    session = await createRoleSession(ctx.cwd, backend, ROLE_TOOLS.reviewer, config.safety, {
      agentDir: services?.agentDir, modelRuntime: services?.modelRuntime, settings: services?.settings,
      role: "reviewer", config, signal: combineSignals(turnSignal), projectTrusted: services?.projectTrusted ?? ctx.isProjectTrusted(),
      sessionManager: services?.createSessionManager?.() ?? SessionManager.inMemory(ctx.cwd),
      customTools: [{ ...handoff.tool, async execute(...args) {
        if (!finalizing) throw new Error("Conduct must receive the structured Resume control before finalizing the review");
        return handoff.tool.execute(...args);
      } }],
    });
    session.setSessionName(`Conduct ${services?.runName ?? "run"} · iteration ${iteration} review pause`);
    unwire = wireAbort(session, signal);
    return session;
  };
  const prompt = async (text: string, finalize: boolean, turnSignal?: AbortSignal): Promise<string> => {
    const combined = combineSignals(turnSignal);
    combined?.throwIfAborted();
    const reviewer = await getSession(turnSignal);
    const unwireTurn = wireAbort(reviewer, turnSignal);
    const tools = reviewer.getActiveToolNames();
    finalizing = finalize;
    if (finalize) reviewer.setActiveToolsByName(["submit_review"]);
    try {
      const action = finalize ? `${text}\n\nCall submit_review ALONE with the report.` : text;
      const content = firstPrompt ? `${pauseContext(userPrompt, data, priorTurns, planPath)}\n\n${action}` : action;
      firstPrompt = false;
      await reviewer.prompt(content);
      signal?.throwIfAborted();
      if (turnSignal?.aborted) throw new Error("cancelled");
      if (reviewer.state.errorMessage) throw new Error(reviewer.state.errorMessage);
      return reviewer.getLastAssistantText() ?? "";
    } catch (error) {
      if (turnSignal?.aborted && !signal?.aborted) throw new Error("cancelled");
      throw error;
    } finally {
      unwireTurn();
      finalizing = false;
      if (finalize) reviewer.setActiveToolsByName(tools);
    }
  };
  const externalPrompt = async (text: string, finalize: boolean, turnSignal?: AbortSignal): Promise<string> => {
    if (!isExternalRole(backend)) throw new Error("No external reviewer is configured");
    const combined = combineSignals(turnSignal);
    combined?.throwIfAborted();
    // The generic CLI owns its session. Restore the conversation in each invocation, but give
    // only the current instruction as work to perform. Older or interrupted actions are history.
    const conversation = finalize ? data.turns : data.turns.slice(0, -1);
    const content = `${pauseContext(userPrompt, data, conversation, planPath)}\n\n${text}`;
    const request = finalize ? stdoutHandoffPrompt("reviewer", content)
      : `${content}\n\nReply to the human in plain text on stdout. Send diagnostics to stderr.`;
    const turn = ++externalTurn;
    const transcript = await runExternalCommand(backend, ctx.cwd, request, combined);
    options.recordCommand?.(turn, transcript);
    services?.usage.recordExternal("reviewer", `iteration ${iteration} review pause · attempt ${attempt} · turn ${turn}`);
    signal?.throwIfAborted();
    if (turnSignal?.aborted) throw new Error("cancelled");
    const error = transcript.failure ?? (!transcript.stdout.trim() ? "The external reviewer returned no stdout" : undefined);
    if (error) throw new Error(`${error}${transcript.stderr ? `\nStderr (tail): ${transcript.stderr.trim().slice(-1_500)}` : ""}`);
    return transcript.stdout;
  };
  const exclusive = (operation: () => Promise<void>): Promise<void> => {
    if (inFlight || data.decision) return Promise.reject(new Error("The review pause is already processing a turn or has resumed"));
    const pending = Promise.resolve().then(operation);
    inFlight = pending;
    return pending.finally(() => { inFlight = undefined; });
  };
  const context: PauseContext = {
    iteration,
    maxIterations: options.maxIterations ?? config.loop.maxIterations,
    minorFindingIterationCutoff: config.loop.minorFindingIterationCutoff,
  };
  control.requested = false;
  control.active = true;
  try {
    await control.show({
      data,
      context,
      send: (instruction, turnSignal) => exclusive(async () => {
        if (!instruction.trim()) return;
        signal?.throwIfAborted();
        const turn: PauseTurn = { instruction };
        data.turns.push(turn);
        persist();
        const respond = isExternalRole(backend) ? externalPrompt : prompt;
        try { turn.reply = await respond(`Human instruction:\n${instruction}`, false, turnSignal); }
        catch (error) {
          turn.error = turnSignal?.aborted && !signal?.aborted
            ? "cancelled"
            : error instanceof Error ? error.message : String(error);
        }
        persist();
      }),
      resume: (turnSignal, resumeOptions) => exclusive(async () => {
        signal?.throwIfAborted();
        if (turnSignal?.aborted) throw new Error("cancelled");
        let decision = data.report;
        if (data.turns.length) {
          let updated: ReviewResult | undefined;
          if (isExternalRole(backend)) {
            const response = await externalPrompt(FINALIZE, true, turnSignal);
            const extracted = extractExternalHandoff("reviewer", response);
            if (extracted.valid && extracted.output) updated = extracted.output;
            else throw new Error(`The external reviewer returned an invalid report: ${extracted.errors.join("; ")}`);
          } else {
            handoff.clear();
            await prompt(FINALIZE, true, turnSignal);
            updated = handoff.value;
          }
          if (!updated) throw new Error("The reviewer did not submit a valid updated report. Try Resume again or give more instructions.");
          decision = { ...updated, deferredFindings: updated.deferredFindings ?? data.report.deferredFindings };
        }
        data.decision = decision;
        if (resumeOptions?.allowExtraIteration) data.allowExtraIteration = true;
        else delete data.allowExtraIteration;
        try { persist(); }
        catch (error) {
          delete data.decision;
          delete data.allowExtraIteration;
          throw error;
        }
      }),
    }, signal);
    return data.decision;
  } finally {
    control.active = false;
    // A shutdown can dismiss the UI before an in-flight request observes its abort signal.
    await inFlight?.catch(() => {});
    if (session) {
      unwire?.();
      try { services?.onSessionFinished("reviewer", `iteration ${iteration} review pause`, attempt, session); }
      finally { await disposeRoleSession(session); }
    }
  }
}
