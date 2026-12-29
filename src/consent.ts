import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

// ============================================================================
// Project configuration consent (§4)
//
// Pi's project trust does not cover Conduct's own configuration. `.pi/conduct/` is not one of the
// resources Pi protects, and a repository holding nothing but that config is reported as trusted
// with no saved decision and no prompt. Trust is therefore necessary but not sufficient here: a
// repository config can name check commands to run, MCP servers to start, and codemode to enable,
// so honoring it needs its own explicit decision.
//
// The decision lives in the user's agent directory, never in the repository, so a repository cannot
// grant itself consent by writing a marker file. This mirrors where Pi keeps its own trust state.
// ============================================================================

const CONSENT_FILE = "trust.json";
const CONSENT_VERSION = 1;

interface ConsentFile {
  version: number;
  /** Canonical directory paths the user approved for project-level Conduct configuration. */
  projects: string[];
}

function consentPath(agentDir = getAgentDir()): string {
  return path.join(agentDir, "conduct", CONSENT_FILE);
}

/** Canonical directory key, so a symlinked or differently-cased path cannot split one decision in two. */
function consentKey(directory: string): string {
  try {
    return fs.realpathSync.native(path.resolve(directory));
  } catch {
    // An unreadable directory cannot hold a config we would honor; key on the resolved path.
    return path.resolve(directory);
  }
}

/**
 * The recorded decisions. A missing file means nobody has decided yet; a file that exists but does
 * not parse is a different case and throws, so a corrupt file is never silently reset to "nothing
 * approved" or overwritten.
 */
function readConsentFile(agentDir: string): ConsentFile {
  const file = consentPath(agentDir);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: CONSENT_VERSION, projects: [] };
    }
    throw new Error(`Conduct consent file is unreadable: ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (
    typeof parsed !== "object" || parsed === null || Array.isArray(parsed) ||
    (parsed as ConsentFile).version !== CONSENT_VERSION ||
    !Array.isArray((parsed as ConsentFile).projects) ||
    (parsed as ConsentFile).projects.some((entry) => typeof entry !== "string")
  ) {
    throw new Error(`Conduct consent file is invalid: ${file}`);
  }
  return parsed as ConsentFile;
}

/** Whether the user has approved project-level Conduct configuration for this directory. */
export function hasProjectConsent(directory: string, agentDir = getAgentDir()): boolean {
  try {
    return readConsentFile(agentDir).projects.includes(consentKey(directory));
  } catch {
    // Fail closed: an unreadable or corrupt consent file must never be read as consent.
    return false;
  }
}

/** Record consent for this directory. Returns the file it was written to. */
export function grantProjectConsent(directory: string, agentDir = getAgentDir()): string {
  const file = consentPath(agentDir);
  let consent: ConsentFile;
  try {
    consent = readConsentFile(agentDir);
  } catch {
    // Refuse to overwrite a corrupt consent file rather than silently discarding other decisions.
    throw new Error(`Conduct consent file is invalid and was left untouched: ${file}`);
  }
  const key = consentKey(directory);
  if (!consent.projects.includes(key)) consent.projects.push(key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Write-then-rename keeps a concurrent reader from seeing a half-written decision list.
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ ...consent, projects: [...consent.projects].sort() }, null, 2), { mode: 0o600 });
  fs.renameSync(temp, file);
  return file;
}

/** Drop a recorded decision, so the next run asks again. Returns whether one was recorded. */
export function revokeProjectConsent(directory: string, agentDir = getAgentDir()): boolean {
  const file = consentPath(agentDir);
  // Let a corrupt file surface rather than reporting "nothing recorded" for a decision that exists.
  const consent = readConsentFile(agentDir);
  const key = consentKey(directory);
  const remaining = consent.projects.filter((entry) => entry !== key);
  if (remaining.length === consent.projects.length) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ ...consent, projects: remaining.sort() }, null, 2), { mode: 0o600 });
  fs.renameSync(temp, file);
  return true;
}

/**
 * The user's own config. Always read: it is written by the user, not by the repository under review.
 */
export function userConfigPath(agentDir = getAgentDir()): string {
  return path.join(agentDir, "conduct", "config.json");
}

/** The repository config, which needs a per-directory consent decision before it is honored. */
export function projectConfigPath(cwd: string): string {
  return path.join(cwd, ".pi", "conduct", "config.json");
}

/**
 * The executable surface a project configuration can unlock, named in the consent prompt so the
 * user approves something specific rather than "this file".
 */
export const PROJECT_CONFIG_CAPABILITIES = [
  "run the configured format, lint, and test commands",
  "launch external role commands with your full privileges, outside Conduct's safe-bash policy",
  "start its configured MCP servers",
  "enable codemode for its sub-agents",
] as const;

/** A one-line description of what honoring a project config would enable, for notices. */
export function describeProjectConfigCapabilities(): string {
  return PROJECT_CONFIG_CAPABILITIES.join(", ");
}