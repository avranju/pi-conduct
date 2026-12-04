import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ImplementationPlan, PlanTypeToCreate } from "../src/schemas.js";
import { validateImplementationPlan, validateRoleOutput } from "../src/validation.js";

// A saved handoff and a live handoff must be judged by one rule. The resume path used to run only
// the semantic validator, so a plan the live tool would reject could be restored from an artifact
// directory — a numeric fieldsOrSignature was the reported divergence.
const plan: ImplementationPlan = {
  goal: "Ship the change",
  assumptions: [],
  risks: [],
  filesToInspect: [],
  filesToModify: [],
  filesToCreate: [],
  typesToCreate: [],
  controlFlow: [],
  errorHandling: [],
  tests: [],
  acceptanceCriteria: [],
  implementationOrder: [],
};

const typeToCreate: PlanTypeToCreate = {
  name: "RunState",
  kind: "interface",
  location: "src/resume.ts",
  purpose: "Tracks an interrupted run.",
};

describe("one validation rule for live and saved handoffs", () => {
  it("rejects a wrong-typed optional field on both paths", () => {
    // The reported divergence: a numeric fieldsOrSignature on a planned type.
    const divergent = {
      ...plan,
      typesToCreate: [{ ...typeToCreate, fieldsOrSignature: 42 }],
    };

    // The semantic validator alone would accept this: the field is optional and it does not check
    // the declared type. That is exactly the gap the resume path left open.
    assert.equal(validateImplementationPlan(divergent).valid, true, "semantic-only baseline");

    const strict = validateRoleOutput("planner", divergent);
    assert.equal(strict.valid, false);
    assert.match(strict.errors.join("\n"), /strict JSON schema/);
  });

  it("rejects unknown properties on both paths", () => {
    const extra = { ...plan, "surprise": "field" } as unknown as ImplementationPlan;
    assert.equal(validateImplementationPlan(extra).valid, true, "semantic-only baseline");
    assert.equal(validateRoleOutput("planner", extra).valid, false);
  });

  it("accepts a well-formed plan on both paths", () => {
    assert.equal(validateRoleOutput("planner", plan).valid, true);
  });

  it("accepts an optional string field when the type matches", () => {
    const wellTyped = { ...plan, typesToCreate: [{ ...typeToCreate, fieldsOrSignature: "run(): void" }] };
    assert.equal(validateRoleOutput("planner", wellTyped).valid, true);
  });

  it("accepts a planned type that omits the optional field", () => {
    assert.equal(validateRoleOutput("planner", { ...plan, typesToCreate: [typeToCreate] }).valid, true);
  });
});