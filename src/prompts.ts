import {
  type ImplementationPlan,
  type CoderCompliance,
  type ReviewResult,
  type CheckResult,
  type DeferredFinding,
} from "./schemas.js";
import { countFindings } from "./utils.js";

export interface PromptArtifacts {
  taskPath?: string;
  planPath?: string;
  runPath?: string;
  previousReviewPath?: string;
  deferredFindings?: DeferredFinding[];
}

// ============================================================================
// Planner Prompt
// ============================================================================

export function buildPlannerPrompt(
  userPrompt: string,
  repoContext: string,
): string {
  return [
    `You are the planner agent for Pi Conduct.`,
    ``,
    `Your job is to design a detailed implementation plan for the user's coding task. Do not modify files. Inspect the repository as needed.`,
    ``,
    `User task:`,
    `---`,
    `${userPrompt}`,
    `---`,
    ``,
    repoContext ? `Repository context:\n${repoContext}\n` : "",
    `Produce a structured ImplementationPlan using the handoff protocol below.`,
    ``,
    `The plan must be specific enough that a smaller coding model can implement it without re-designing the solution.`,
    ``,
    `Include:`,
    `- Files to inspect`,
    `- Files to modify`,
    `- Files to create`,
    `- Types/functions to create or change`,
    `- Control flow`,
    `- Error handling`,
    `- Tests`,
    `- Acceptance criteria`,
    `- Implementation order`,
    ``,
    `Do not include vague instructions like "update as needed". Be concrete.`,
    ``,
    `Submit the plan only after all repository inspection tools have finished.`,
  ].join("\n");
}

// ============================================================================
// Coder Prompt
// ============================================================================

export function buildCoderPrompt(
  userPrompt: string,
  plan: ImplementationPlan,
  iteration: number,
  previousReviewerFeedback: string,
  checkOutput: string,
  recoveryNote?: string,
  artifacts: PromptArtifacts = {},
): string {
  const parts: string[] = [
    `You are the coder agent for Pi Conduct.`,
    ``,
    `Your job is to implement the validated plan. Follow the plan closely. Do not redesign unless necessary. If the plan is impossible or unsafe, explain why in the compliance report.`,
    ``,
    `Original user task:`,
    `---`,
    formatTask(userPrompt, artifacts.taskPath),
    `---`,
    ``,
    `Implementation plan:`,
    `---`,
    formatPlan(plan, iteration, artifacts.planPath),
    `---`,
    ``,
    `Current iteration: ${iteration}`,
  ];

  if (recoveryNote) {
    parts.push(
      `Recovery context:`,
      `---`,
      recoveryNote,
      `---`,
      `Inspect the current working tree before editing. Preserve correct partial work and complete or repair it; do not assume the workspace is clean.`,
    );
  }

  if (previousReviewerFeedback) {
    parts.push(
      `Previous reviewer feedback:${artifacts.previousReviewPath ? ` Full report at ${artifacts.previousReviewPath}.` : ""}`,
      `---`,
      truncate(previousReviewerFeedback, 8_000),
      `---`,
    );
  } else {
    parts.push(`Previous reviewer feedback: (none - first iteration)`);
  }

  if (artifacts.deferredFindings?.length) parts.push(formatDeferredFindings(artifacts.deferredFindings, artifacts.previousReviewPath));

  if (checkOutput) {
    parts.push(
      `Relevant check output:`,
      `---`,
      truncate(checkOutput, 6_000),
      `---`,
    );
  } else {
    parts.push(`Relevant check output: (none)`);
  }

  parts.push(
    ``,
    `Use the handoff protocol below to submit a CoderCompliance report.`,
    ``,
    `Rules:`,
    `- Modify only files needed for the task.`,
    `- Keep changes minimal and focused.`,
    `- Prefer idiomatic existing project style.`,
    `- Add or update tests when the plan calls for it.`,
    `- Do not perform destructive shell actions.`,
    `- Do not install packages unless explicitly allowed by config.`,
    `- At the end, submit a concise summary and the complete CoderCompliance report.`,
    ``,
    `Submit the report only after all edits and other tools have finished.`,
  );

  return parts.join("\n");
}

// ============================================================================
// Reviewer Prompt
// ============================================================================

export function buildReviewerPrompt(
  userPrompt: string,
  plan: ImplementationPlan,
  coderCompliance: CoderCompliance,
  gitDiffStat: string,
  gitDiff: string,
  checkOutputs: CheckResult[],
  reviewHistory: ReviewResult[],
  notes?: string,
  checkArtifactDir?: string,
  context: PromptArtifacts & { iteration?: number; historyWindow?: number; diffKind?: "base" | "incremental" } = {},
): string {
  const checkOutputText = formatCheckOutputs(checkOutputs, checkArtifactDir);
  const reviewHistoryText = formatReviewHistory(reviewHistory, context.historyWindow, context.runPath);

  return [
    `You are the reviewer agent for Pi Conduct.`,
    ``,
    `Your job is to review the implementation against the user's original task, the validated implementation plan, the current git diff, the coder compliance report, and check outputs.`,
    ``,
    `Original user task:`,
    `---`,
    formatTask(userPrompt, context.taskPath),
    `---`,
    ``,
    `Implementation plan:`,
    `---`,
    formatPlan(plan, context.iteration ?? reviewHistory.length + 1, context.planPath),
    `---`,
    ``,
    `Coder compliance report:`,
    `---`,
    truncate(JSON.stringify(coderCompliance, null, 2), 6_000),
    `---`,
    ``,
    `Git diff stat vs base:`,
    `---`,
    truncate(gitDiffStat, 3_000) || "(empty - no changes)",
    `---`,
    ``,
    context.diffKind === "incremental" ? `Git diff since the previous review:` : `Git diff vs base:`,
    `Use the workspace and Git tools for context outside this excerpt.`,
    `---`,
    truncate(gitDiff, 40_000) || "(empty - no changes)",
    `---`,
    ``,
    `Check outputs:`,
    `---`,
    truncate(checkOutputText, 6_000) || "(no checks configured)",
    `---`,
    ``,
    `Previous review history:`,
    `---`,
    reviewHistoryText,
    `---`,
    formatDeferredFindings(context.deferredFindings ?? [], context.previousReviewPath),
    ``,
    notes ? `Supervisor notes:\n---\n${truncate(notes, 2_000)}\n---\n` : "",
    ``,
    `Submit a structured ReviewResult using the handoff protocol below.`,
    ``,
    `Rules:`,
    `- Be specific.`,
    `- Distinguish blocking issues from minor polish.`,
    `- Do not ask for unnecessary changes.`,
    `- Include verified fixes in resolvedFindings using earlier finding IDs (e.g. "R1-F2") or exact issue strings from earlier reports. Do not mark a finding resolved just because it was not checked this time. A regression must be reported as a new finding.`,
    `- Carry human-deferred findings as context only. Do not reopen them as active findings or change the disposition register in an ordinary review.`,
    `- Do not approve if configured required checks are failing, unless the failures are clearly unrelated and explain why.`,
    `- If approved, include approvalRationale.`,
    `- If needs_changes, include actionable expectedFix values.`,
    `- If blocked, explain exactly what user decision or missing dependency is required.`,
    ``,
    `Submit the review only after all inspection tools have finished.`,
  ].join("\n");
}

// ============================================================================
// Repair Prompts (for retrying malformed JSON)
// ============================================================================

export function buildPlannerRepairPrompt(errors?: string[]): string {
  const errorList = errors && errors.length > 0
    ? `\nValidation errors:\n${errors.map((e) => `- ${e}`).join("\n")}\n`
    : "";
  return [
    `Your previous response did not contain valid JSON matching the required ImplementationPlan schema.${errorList}`,
    `Call submit_plan ALONE with the corrected result.`,
    `Ensure all required fields are present, arrays are arrays, and enum values match the schema exactly.`,
  ].join("\n");
}

export function buildReviewerRepairPrompt(errors?: string[]): string {
  const errorList = errors && errors.length > 0
    ? `\nValidation errors:\n${errors.map((e) => `- ${e}`).join("\n")}\n`
    : "";
  return [
    `Your previous response did not contain valid JSON matching the required ReviewResult schema.${errorList}`,
    `Call submit_review ALONE with the corrected result.`,
    `Ensure status is one of "approved", "needs_changes", "blocked" and all required fields are present.`,
  ].join("\n");
}

// ============================================================================
// Helpers
// ============================================================================

function formatTask(task: string, artifact?: string): string {
  if (task.length <= 8_000) return task;
  return `${artifact ? `Full original task at ${artifact}\n` : ""}${truncate(task, 8_000)}`;
}

function formatPlan(plan: ImplementationPlan, iteration: number, artifact?: string): string {
  if (iteration === 1 || !artifact) {
    const text = JSON.stringify(plan, null, 2);
    return `${text.length > 12_000 && artifact ? `Full plan at ${artifact}\n` : ""}${truncate(text, 12_000)}`;
  }
  return [
    `Summary of the validated plan. Full plan at ${artifact}; read it for details before making decisions.`,
    truncate(`Goal: ${plan.goal}\nAcceptance criteria:\n${plan.acceptanceCriteria.map((item) => `- ${item}`).join("\n")}`, 2_500),
  ].join("\n");
}

function normalizeFindingText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function formatReviewHistory(history: ReviewResult[], window = 3, runPath?: string): string {
  if (!history.length) return "(none - first review)";
  const firstRecent = Math.max(0, history.length - Math.min(5, Math.max(1, window)));
  const firstDigest = Math.max(0, firstRecent - 32);
  const recent: string[] = [];
  const resolvedIds = new Set<string>();
  const resolvedIssues = new Set<string>();
  for (let i = history.length - 1; i >= firstRecent; i--) {
    const review = history[i]!;
    const findings = review.findings
      .map((finding, idx) => ({ id: `R${i + 1}-F${idx + 1}`, ...finding }))
      .filter((finding) => !resolvedIds.has(finding.id) && !resolvedIssues.has(normalizeFindingText(finding.issue)));
    recent.push(`--- Review ${i + 1} ---\n${truncate(JSON.stringify({ ...review, findings, resolvedFindings: undefined, deferredFindings: undefined }, null, 2), 4_000)}`);
    for (const entry of review.resolvedFindings ?? []) {
      const normalized = normalizeFindingText(entry);
      if (!normalized) continue;
      resolvedIssues.add(normalized);
      const idMatch = /^R(\d+)-F(\d+)(?:\b|$)/i.exec(normalized);
      if (idMatch) resolvedIds.add(`R${idMatch[1]}-F${idMatch[2]}`);
    }
  }
  const digests = history.slice(firstDigest, firstRecent).map((review, i) => {
    const { blocking, important, minor } = countFindings(review);
    return `Review ${firstDigest + i + 1}: ${review.status} (${blocking} blocking, ${important} important, ${minor} minor)`;
  });
  return [
    ...(runPath ? [`Full review reports are in ${runPath}/iteration-*/review.json and resume attempt subdirectories.`] : []),
    ...(firstDigest ? [`Reviews 1–${firstDigest}: older digests omitted from the inline window.`] : []),
    ...digests,
    ...recent.reverse(),
  ].join("\n");
}

function formatDeferredFindings(findings: DeferredFinding[], previousReviewPath?: string): string {
  if (!findings.length) return "";
  const record = JSON.stringify(findings, null, 2);
  const reference = record.length > 6_000 && previousReviewPath
    ? ` Read the full deferred register at ${previousReviewPath}.` : "";
  return `Human-deferred findings (not work items; honor these dispositions semantically and do not reopen or fix them):${reference}\n${previousReviewPath ? truncate(record, 6_000) : record}\n`;
}

function formatCheckOutputs(checks: CheckResult[], checkArtifactDir?: string): string {
  if (checks.length === 0) return "(no checks configured)";
  const header = checkArtifactDir ? `Full check artifacts: ${checkArtifactDir}\n\n` : "";
  return header + checks.slice(0, 16)
    .map((c) => {
      const status = c.exitCode === 0 ? "PASS" : "FAIL";
      const parts = [
        `[${status}] ${c.command} (exit ${c.exitCode}, ${c.durationMs}ms)`,
      ];
      if (c.outputTruncated) {
        parts.push(
          "NOTE: This command's output exceeded the capture limit. The log below is PARTIAL and the "
          + "exit code may reflect the capture limit rather than the command alone. Re-run a narrower "
          + "command if you need the rest of the output.",
        );
      }
      if (c.artifactPath) {
        parts.push(`${c.outputTruncated ? "Partial" : "Full"} output: ${c.artifactPath}`);
      }
      parts.push(`stdout:\n${truncate(c.stdout, 1500) || "(empty)"}`);
      parts.push(`stderr:\n${truncate(c.stderr, 1500) || "(empty)"}`);
      return parts.join("\n");
    })
    .join("\n\n") + (checks.length > 16 ? "\n[Additional check results omitted; see check artifacts.]" : "");
}

function truncate(text: string, maxBytes: number): string {
  if (!text) return "";
  if (text.length <= maxBytes) return text;
  return text.slice(0, maxBytes) + `\n\n[Output truncated: ${text.length - maxBytes} characters omitted]`;
}
