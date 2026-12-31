import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
  IMPLEMENTATION_PLAN_JSON_SCHEMA,
  CODER_COMPLIANCE_JSON_SCHEMA,
  REVIEW_RESULT_JSON_SCHEMA,
  type AgentRole,
  type ImplementationPlan,
  type CoderCompliance,
  type ReviewResult,
} from "./schemas.js";
import { parseJson } from "./utils.js";
import {
  validateRoleOutput,
  type ValidationResult,
} from "./validation.js";

export interface RoleOutputs {
  planner: ImplementationPlan;
  coder: CoderCompliance;
  reviewer: ReviewResult;
}

export const HANDOFF_NAMES = {
  planner: "submit_plan",
  coder: "submit_compliance",
  reviewer: "submit_review",
} as const;

const SCHEMAS = {
  planner: IMPLEMENTATION_PLAN_JSON_SCHEMA,
  coder: CODER_COMPLIANCE_JSON_SCHEMA,
  reviewer: REVIEW_RESULT_JSON_SCHEMA,
};
export function stdoutHandoffPrompt(role: AgentRole, prompt: string): string {
  return `${prompt}\n\nHandoff protocol: after completing all work, print the finished result as a single JSON object on stdout. Send diagnostics to stderr. Do not call a Conduct handoff tool. Follow this JSON Schema:\n${JSON.stringify(SCHEMAS[role], null, 2)}`;
}

export function extractHandoff<R extends AgentRole>(role: R, text: string, submitted?: RoleOutputs[R]) {
  const output = submitted ?? parseJson<RoleOutputs[R]>(text);
  const validation = output
    ? validateRoleOutput(role, output)
    : { valid: false, errors: ["No structured handoff was submitted"] };
  return { output, ...validation };
}

/**
 * External CLI agents often emit commentary, logs, or code snippets to stdout before (or after)
 * the final handoff JSON. Locate the last JSON object that parses in stdout (using fenced JSON
 * blocks or balanced `{ ... }` objects) and validate that object. Never fall back to an earlier
 * valid object when a later JSON object fails validation, since echoed prompts or prior reports
 * can contain older valid handoffs.
 */
export function extractExternalHandoff<R extends AgentRole>(
  role: R,
  text: string,
): { output: RoleOutputs[R] | null; valid: boolean; errors: string[] } {
  if (!text) return { output: null, valid: false, errors: ["No structured handoff was submitted"] };

  const parseObject = (raw: string): Record<string, unknown> | undefined => {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Not valid JSON.
    }
    return undefined;
  };

  // 1. Locate the last fenced json/untagged block whose body parses as a JSON object.
  let lastFenced: { parsed: Record<string, unknown>; end: number } | undefined;
  const fenceRegex = /^[ \t]*```([^\n`]*)\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*$/gm;
  const fences: Array<{ tag: string; body: string; end: number }> = [];
  for (const match of text.matchAll(fenceRegex)) {
    const tag = (match[1] ?? "").trim().toLowerCase();
    const body = match[2] ?? "";
    const end = (match.index ?? 0) + match[0].length;
    fences.push({ tag, body, end });
  }
  for (let i = fences.length - 1; i >= 0; i--) {
    const fence = fences[i]!;
    if (fence.tag !== "" && fence.tag !== "json") continue;
    const parsed = parseObject(fence.body.trim());
    if (parsed) {
      lastFenced = { parsed, end: fence.end };
      break;
    }
  }

  // 2. Scan backwards for the last balanced JSON object after `lastFenced` (or across all text).
  // Stop at the first balanced object that parses as JSON and validate only that object.
  const minStart = lastFenced ? lastFenced.end : 0;
  let totalOpens = 0;
  let lastOpen = -1;
  let lastQuote = -1;
  for (let i = minStart; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "{") {
      totalOpens++;
      lastOpen = i;
    } else if (ch === '"') {
      lastQuote = i;
    }
  }

  let candidate: Record<string, unknown> | undefined;
  if (totalOpens > 0) {
    // Past the last `{` and `"`, no string can open and no `{` can decrement depth, so at most
    // `totalOpens` closing braces past `boundary` can ever form a balanced object.
    const boundary = Math.max(lastOpen, lastQuote);
    let scanEnd = text.length - 1;
    let trailingCloses = 0;
    for (let i = boundary + 1; i < text.length; i++) {
      if (text[i] === "}") {
        trailingCloses++;
        if (trailingCloses === totalOpens) {
          scanEnd = i;
          break;
        }
      }
    }

    const maxSteps = Math.max(text.length * 8, 1_000_000);
    let steps = 0;
    for (let end = scanEnd; end >= minStart && steps < maxSteps; end--) {
      if (text[end] !== "}") continue;
      let depth = 0;
      let inString = false;
      for (let i = end; i >= minStart && steps < maxSteps; i--, steps++) {
        const ch = text[i]!;
        if (inString) {
          if (ch === '"') {
            let backslashes = 0;
            for (let j = i - 1; j >= minStart && text[j] === "\\"; j--) backslashes++;
            if (backslashes % 2 === 0) inString = false;
          }
          continue;
        }
        if (ch === '"') {
          inString = true;
        } else if (ch === "}") {
          depth++;
          if (depth > totalOpens) break;
        } else if (ch === "{") {
          depth--;
          if (depth === 0) {
            const parsed = parseObject(text.slice(i, end + 1));
            if (parsed) candidate = parsed;
            break;
          }
        }
      }
      if (candidate) break;
    }
  }

  const finalObject = candidate ?? lastFenced?.parsed;
  if (!finalObject) {
    return { output: null, valid: false, errors: ["No structured handoff was submitted"] };
  }
  const validation = validateRoleOutput(role, finalObject);
  return { output: finalObject as unknown as RoleOutputs[R], ...validation };
}

/** One handoff channel per role session. It is intentionally unreachable from codemode. */
export function createHandoff<R extends AgentRole>(role: R) {
  const { $schema: _draft, ...jsonSchema } = SCHEMAS[role];
  const schema = Type.Unsafe<RoleOutputs[R]>(jsonSchema);
  let value: RoleOutputs[R] | undefined;
  // The same strict validator the resume path uses, so a saved artifact is held to exactly the
  // contract this tool enforces on a live submission.
  const validate = (candidate: unknown): ValidationResult => validateRoleOutput(role, candidate);
  const tool: ToolDefinition<typeof schema, { accepted: boolean; errors?: string[] }> = {
    name: HANDOFF_NAMES[role],
    label: `Submit ${role} result`,
    description: "Submit the completed structured handoff. Call this tool ALONE, after all other work and tool calls have finished. A valid submission ends this agent run.",
    parameters: schema,
    exposure: "model-only",
    executionMode: "sequential",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async execute(_id, candidate, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      const lastAssistant = ctx?.sessionManager.getBranch()
        .findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
      const assistant = lastAssistant?.type === "message" && lastAssistant.message.role === "assistant"
        ? lastAssistant.message
        : undefined;
      const calls = assistant?.content.filter((part) => part.type === "toolCall") ?? [];
      if (assistant && (calls.length !== 1 || calls[0]?.name !== HANDOFF_NAMES[role])) {
        throw new Error("A handoff must be called alone, after all other tools have finished");
      }
      // Pi coerces tool arguments against the schema before `execute()` runs, so `candidate` is
      // already normalized: a bare string for an array property arrives as a one-item array. The
      // strict JSON schema is the handoff contract on every other path (the fenced-JSON fallback
      // and the validators that re-check saved artifacts), so validate the arguments as the model
      // sent them and keep the transcript's copy as the accepted value. Fall back to `candidate`
      // when no transcript call carries this id, which is how direct SDK invocation looks.
      const submitted = calls.find((part) => part.id === _id && part.name === HANDOFF_NAMES[role]);
      const raw: unknown = submitted?.type === "toolCall" ? submitted.arguments : undefined;
      const validation = validate(raw ?? candidate);
      if (!validation.valid) {
        const errors = [...validation.errors];
        // Name the normalization only when the coerced value would have passed: that distinguishes
        // "Pi rewrote your types" from "these values are wrong", so the model corrects the right thing.
        if (raw !== undefined && validate(candidate).valid) {
          errors.push(
            "Pi normalized these arguments towards the schema before validating them, so Conduct rejected what the model sent. "
            + "Send exact JSON types: arrays as arrays, numbers as numbers, and no null for an omitted optional field.",
          );
        }
        return {
          content: [{ type: "text", text: errors.join("\n") }],
          details: { accepted: false, errors },
          isError: true,
        };
      }
      // Accept a detached value so later argument/result mutations cannot alter the handoff. A value
      // that just passed `validate` is the role output.
      value = structuredClone((raw ?? candidate) as RoleOutputs[R]);
      return {
        content: [{ type: "text", text: "Handoff accepted." }],
        details: { accepted: true },
        terminate: true,
      };
    },
    renderCall: (_args, theme) => new Text(theme.fg("toolTitle", `Submit ${role} result`), 0, 0),
    renderResult: (result, _options, theme) => new Text(
      theme.fg(result.details?.accepted ? "success" : "error", result.details?.accepted ? "✓ Handoff accepted" : "Handoff rejected; correcting output…"), 0, 0,
    ),
  };
  return { tool: defineTool(tool), validate, clear() { value = undefined; }, get value() { return value; } };
}
