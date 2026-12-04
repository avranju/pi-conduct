import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RoleSessionUsage } from "../src/usage.js";
import { toUsageRecord } from "../src/usage.js";

function sessionRow(overrides: Partial<RoleSessionUsage> = {}): RoleSessionUsage {
  return {
    role: "coder", label: "coder 2", attempt: 3, sessionId: "sess-1", sessionFile: "/sessions/sess-1.json",
    models: ["anthropic/claude-sonnet-4-5"],
    input: 100, output: 20, cacheRead: 30, cacheWrite: 40, total: 190, cost: 0.25,
    ...overrides,
  };
}

describe("parent usage reporting", () => {
  it("maps a Conduct session aggregate onto Pi's Usage fields explicitly", () => {
    const record = toUsageRecord(sessionRow());
    assert.equal(record.kind, "conduct-subagent");
    assert.equal(record.provider, "pi-conduct");
    assert.equal(record.model, "coder");
    // Conduct's total is Pi's totalTokens; its flat dollar cost is the aggregate cost.total.
    assert.deepEqual(record.usage, {
      input: 100, output: 20, cacheRead: 30, cacheWrite: 40,
      totalTokens: 190,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
    });
    // The ledger does not retain these splits or provider-reported cost provenance; do not invent them.
    assert.equal(record.usage.cacheWrite1h, undefined);
    assert.equal(record.usage.reasoning, undefined);
    assert.equal(record.usage.imageOutput, undefined);
    assert.equal(record.usage.cost.totalFromProvider, undefined);
    // Session metadata belongs in the note, never inside the usage payload.
    assert.equal("total" in (record.usage as object), false);
    assert.equal("sessionId" in (record.usage as object), false);
    assert.equal("role" in (record.usage as object), false);
  });

  it("reports one role aggregate and describes every known physical model in the note", () => {
    assert.equal(toUsageRecord(sessionRow()).note, "coder 2 (attempt 3, session sess-1); models: anthropic/claude-sonnet-4-5");
    const mixed = toUsageRecord(sessionRow({ models: ["anthropic/a", "openai/b", "conduct-test/test"] }));
    assert.equal(mixed.model, "coder");
    assert.equal(mixed.usage.totalTokens, 190);
    assert.equal(mixed.note, "coder 2 (attempt 3, session sess-1); models: anthropic/a, openai/b, conduct-test/test");
    const empty = toUsageRecord(sessionRow({ models: [] }));
    assert.equal(empty.note, "coder 2 (attempt 3, session sess-1); models: unknown");
  });

  it("attributes each role to its own bucket and keeps zero-spend sessions structurally valid", () => {
    for (const role of ["planner", "coder", "reviewer"] as const) {
      const record = toUsageRecord(sessionRow({ role }));
      assert.equal(record.model, role);
      assert.equal(record.provider, "pi-conduct");
    }
    const zero = toUsageRecord(sessionRow({
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0, models: [],
    }));
    assert.deepEqual(zero.usage, {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
  });
});