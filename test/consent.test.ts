import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  describeProjectConfigCapabilities,
  grantProjectConsent,
  hasProjectConsent,
  projectConfigPath,
  revokeProjectConsent,
  userConfigPath,
} from "../src/consent.js";
import { tempDirectory } from "./helpers.js";

const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function temp() { const dir = tempDirectory(); directories.push(dir); return dir; }

describe("project configuration consent", () => {
  it("starts closed and records a decision only where the repository cannot write it", () => {
    const cwd = temp(); const agentDir = temp();
    // Nothing is honored before an explicit decision.
    assert.equal(hasProjectConsent(cwd, agentDir), false);

    grantProjectConsent(cwd, agentDir);
    assert.equal(hasProjectConsent(cwd, agentDir), true);
    // The decision lives under the user's agent directory, never beside the config it approves.
    assert.equal(fs.existsSync(path.join(cwd, ".pi", "conduct", "trust.json")), false);
    assert.ok(fs.existsSync(path.join(agentDir, "conduct", "trust.json")));
    assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "conduct", "trust.json"), "utf8")).version, 1);

    // A different repository does not inherit the decision.
    assert.equal(hasProjectConsent(temp(), agentDir), false);
  });

  it("revokes a decision so the next run asks again", () => {
    const cwd = temp(); const agentDir = temp();
    grantProjectConsent(cwd, agentDir);
    assert.equal(revokeProjectConsent(cwd, agentDir), true);
    assert.equal(hasProjectConsent(cwd, agentDir), false);
    // Revoking twice is not an error, it is simply already done.
    assert.equal(revokeProjectConsent(cwd, agentDir), false);
  });

  it("keys decisions on the real directory so a symlink cannot split one approval in two", () => {
    const real = temp(); const agentDir = temp();
    const link = path.join(temp(), "alias");
    fs.symlinkSync(real, link, "dir");
    grantProjectConsent(link, agentDir);
    assert.equal(hasProjectConsent(real, agentDir), true);
  });

  it("fails closed when the consent file is corrupt", () => {
    const cwd = temp(); const agentDir = temp();
    fs.mkdirSync(path.join(agentDir, "conduct"), { recursive: true });
    fs.writeFileSync(path.join(agentDir, "conduct", "trust.json"), "{ not json");
    assert.equal(hasProjectConsent(cwd, agentDir), false);
    // A corrupt file is never silently replaced, which would discard other approvals.
    assert.throws(() => grantProjectConsent(cwd, agentDir), /invalid/);
    assert.equal(fs.readFileSync(path.join(agentDir, "conduct", "trust.json"), "utf8"), "{ not json");
  });

  it("keeps user-level config separate from the repository config it must not override", () => {
    const cwd = temp(); const agentDir = temp();
    assert.equal(userConfigPath(agentDir), path.join(agentDir, "conduct", "config.json"));
    assert.equal(projectConfigPath(cwd), path.join(cwd, ".pi", "conduct", "config.json"));
  });

  it("names what approving the config enables", () => {
    const described = describeProjectConfigCapabilities();
    assert.match(described, /format, lint, and test commands/);
    assert.match(described, /MCP servers/);
    assert.match(described, /codemode/);
  });
});