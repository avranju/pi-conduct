import {
  type ImplementationPlan,
  type CoderCompliance,
  type ReviewResult,
  type CheckResult,
  type DeferredFinding,
} from "./schemas.js";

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
    `Produce a structured ImplementationPlan using the submit_plan tool. Its parameter schema defines the required handoff.`,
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
    `Call submit_plan ALONE, only after all repository inspection tools have finished. A valid submission ends your run.`,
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
  deferredFindings: DeferredFinding[] = [],
): string {
  const parts: string[] = [
    `You are the coder agent for Pi Conduct.`,
    ``,
    `Your job is to implement the validated plan. Follow the plan closely. Do not redesign unless necessary. If the plan is impossible or unsafe, explain why in the compliance report.`,
    ``,
    `Original user task:`,
    `---`,
    `${userPrompt}`,
    `---`,
    ``,
    `Implementation plan:`,
    `---`,
    JSON.stringify(plan, null, 2),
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
      `Previous reviewer feedback:`,
      `---`,
      previousReviewerFeedback,
      `---`,
    );
  } else {
    parts.push(`Previous reviewer feedback: (none - first iteration)`);
  }

  if (deferredFindings.length) parts.push(formatDeferredFindings(deferredFindings));

  if (checkOutput) {
    parts.push(
      `Relevant check output:`,
      `---`,
      checkOutput,
      `---`,
    );
  } else {
    parts.push(`Relevant check output: (none)`);
  }

  parts.push(
    ``,
    `The submit_compliance tool defines the required CoderCompliance handoff schema.`,
    ``,
    `Rules:`,
    `- Modify only files needed for the task.`,
    `- Keep changes minimal and focused.`,
    `- Prefer idiomatic existing project style.`,
    `- Add or update tests when the plan calls for it.`,
    `- Do not perform destructive shell actions.`,
    `- Do not install packages unless explicitly allowed by config.`,
    `- At the end, submit a concise summary and the complete CoderCompliance report with submit_compliance.`,
    ``,
    `Call submit_compliance ALONE, only after all edits and other tools have finished. A valid submission ends your run.`,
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
  deferredFindings: DeferredFinding[] = [],
): string {
  const checkOutputText = formatCheckOutputs(checkOutputs, checkArtifactDir);
  const reviewHistoryText =
    reviewHistory.length > 0
      ? reviewHistory
          .map(
            (r, i) =>
              `--- Review ${i + 1} ---\nStatus: ${r.status}\nSummary: ${r.summary}\nFindings: ${JSON.stringify(r.findings, null, 2)}`,
          )
          .join("\n")
      : "(none - first review)";

  return [
    `You are the reviewer agent for Pi Conduct.`,
    ``,
    `Your job is to review the implementation against the user's original task, the validated implementation plan, the current git diff, the coder compliance report, and check outputs.`,
    ``,
    `Original user task:`,
    `---`,
    `${userPrompt}`,
    `---`,
    ``,
    `Implementation plan:`,
    `---`,
    JSON.stringify(plan, null, 2),
    `---`,
    ``,
    `Coder compliance report:`,
    `---`,
    JSON.stringify(coderCompliance, null, 2),
    `---`,
    ``,
    `Git diff stat:`,
    `---`,
    gitDiffStat || "(empty - no changes)",
    `---`,
    ``,
    `Git diff:`,
    `---`,
    truncate(gitDiff, 40_000) || "(empty - no changes)",
    `---`,
    ``,
    `Check outputs:`,
    `---`,
    checkOutputText || "(no checks configured)",
    `---`,
    ``,
    `Previous review history:`,
    `---`,
    reviewHistoryText,
    `---`,
    formatDeferredFindings(deferredFindings),
    ``,
    notes ? `Supervisor notes:\n---\n${notes}\n---\n` : "",
    ``,
    `Submit a structured ReviewResult using submit_review. Its parameter schema defines the required handoff.`,
    ``,
    `Rules:`,
    `- Be specific.`,
    `- Distinguish blocking issues from minor polish.`,
    `- Do not ask for unnecessary changes.`,
    `- Carry human-deferred findings as context only. Do not reopen them as active findings or change the disposition register in an ordinary review.`,
    `- Do not approve if configured required checks are failing, unless the failures are clearly unrelated and explain why.`,
    `- If approved, include approvalRationale.`,
    `- If needs_changes, include actionable expectedFix values.`,
    `- If blocked, explain exactly what user decision or missing dependency is required.`,
    ``,
    `Call submit_review ALONE, only after all inspection tools have finished. A valid submission ends your run.`,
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

export function formatDeferredFindings(findings: DeferredFinding[]): string {
  return findings.length
    ? `Human-deferred findings (not work items; honor these dispositions semantically and do not reopen or fix them):\n${JSON.stringify(findings, null, 2)}\n`
    : "";
}

function formatCheckOutputs(checks: CheckResult[], checkArtifactDir?: string): string {
  if (checks.length === 0) return "(no checks configured)";
  const header = checkArtifactDir ? `Full check artifacts: ${checkArtifactDir}\n\n` : "";
  return header + checks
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
    .join("\n\n");
}

function truncate(text: string, maxBytes: number): string {
  if (!text) return "";
  if (text.length <= maxBytes) return text;
  return text.slice(0, maxBytes) + `\n\n[Output truncated: ${text.length - maxBytes} characters omitted]`;
}
