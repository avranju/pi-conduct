import assert from "node:assert/strict";
import { it } from "node:test";
import { buildCoderPrompt, buildReviewerPrompt } from "../src/prompts.js";
import type { ReviewResult } from "../src/schemas.js";
import { compliance, plan, review } from "./helpers.js";

const pending = (issue: string): ReviewResult => ({
  ...review, status: "needs_changes", summary: `Summary of ${issue}`, approvalRationale: undefined,
  findings: [{ severity: "important", issue, expectedFix: "fix this", rationale: "requires attention" }],
});
const render = (history: ReviewResult[], historyWindow?: number) => buildReviewerPrompt(
  "the task", { ...plan, assumptions: ["full plan detail"], acceptanceCriteria: ["must pass"] },
  compliance, "base stat", "delta-only patch", [], history, undefined, undefined,
  { planPath: "/runs/sample/plan.json", runPath: "/runs/sample", historyWindow, diffKind: history.length ? "incremental" : "base" },
);

it("digests older reviews, keeps recent detail, and elides explicitly verified findings by text or finding ID", () => {
  const prompt = render([
    pending("old-issue"),
    {
      ...pending("verified-issue"),
      summary: "old summary",
      findings: [
        { severity: "important", issue: "verified-issue", expectedFix: "fix", rationale: "r" },
        { severity: "minor", issue: "id-verified-issue", expectedFix: "fix", rationale: "r" },
        { severity: "minor", issue: "still-open-issue", expectedFix: "fix", rationale: "r" },
      ],
    },
    { ...pending("open-issue"), resolvedFindings: ["verified-issue", "r2-f2"] },
  ], 2);
  assert.match(prompt, /Review 1: needs_changes \(0 blocking, 1 important, 0 minor\)/);
  assert.doesNotMatch(prompt, /old-issue|verified-issue|id-verified-issue/);
  assert.match(prompt, /--- Review 2 ---[\s\S]*old summary/);
  assert.match(prompt, /"id": "R2-F3"[\s\S]*"issue": "still-open-issue"/);
  assert.match(prompt, /"id": "R3-F1"[\s\S]*"issue": "open-issue"/);
  assert.match(prompt, /Git diff since the previous review:[\s\S]*delta-only patch/);
  assert.match(prompt, /Git diff stat vs base:[\s\S]*base stat/);
});

it("shows the plan by reference after iteration one for both roles", () => {
  assert.match(render([]), /full plan detail/);
  const later = render([pending("check")]);
  assert.match(later, /Full plan at \/runs\/sample\/plan.json/);
  assert.match(later, /must pass/);
  assert.doesNotMatch(later, /full plan detail/);
  const coder = buildCoderPrompt("x".repeat(10_000), plan, 2, "", "", undefined, { planPath: "plan.json", taskPath: "task.md" });
  assert.match(coder, /Full original task at task.md/);
  assert.match(coder, /Full plan at plan.json/);
});

it("carries the deferred register separately, even when the originating review was digested", () => {
  const deferredFindings = [{ issue: "Originated in review 1", reason: "Already triaged", reference: "TRACKER-1" }];
  const history = Array.from({ length: 50 }, () => ({ ...pending("Other concern"), deferredFindings }));
  const prompt = buildReviewerPrompt("task", plan, compliance, "stat", "patch", [], history, undefined, undefined,
    { deferredFindings, historyWindow: 1, previousReviewPath: "/run/iteration-50/review.json" });
  assert.match(prompt, /Human-deferred findings[\s\S]*TRACKER-1/);
  assert.equal(prompt.match(/TRACKER-1/g)?.length, 1);
  const large = [{ ...deferredFindings[0]!, reason: "long ".repeat(3_000) }];
  const coder = buildCoderPrompt("task", plan, 51, "", "", undefined,
    { deferredFindings: large, previousReviewPath: "/run/iteration-50/review.json" });
  assert.match(coder, /Read the full deferred register at \/run\/iteration-50\/review.json/);
  assert.ok(coder.length < 8_000);
});

it("keeps prompt size roughly flat with growing, large review history", () => {
  const longHistory = Array.from({ length: 1_000 }, (_, i) => pending(`Finding ${i}: ${"wide ".repeat(1_000)}`));
  const ten = render(longHistory.slice(0, 10));
  const fifty = render(longHistory.slice(0, 50));
  const thousand = render(longHistory);
  assert.ok(fifty.length - ten.length < 3_000);
  assert.ok(thousand.length - fifty.length < 500);
  assert.ok(thousand.length < 20_000);
  assert.match(fifty, /Reviews 1–15: older digests omitted/);
});
