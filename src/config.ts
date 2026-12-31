import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ConductConfig, RoleConfig } from "./schemas.js";
import { AGENT_ROLES, DEFAULT_CONFIG, DEFAULT_LIVE_OUTPUT_KEYBINDING, DEFAULT_PAUSE_KEYBINDING, isExternalRole } from "./schemas.js";
import { normalizeKeybindingList } from "./keybindings.js";
import { projectConfigPath, userConfigPath } from "./consent.js";

// --- Config Loading (§4) ---

/**
 * The two decisions that gate repository configuration, kept together so the boundary can require
 * both rather than trusting a caller to combine them.
 *
 * Neither alone is enough. Pi's project trust does not cover `.pi/conduct/config.json`, so a
 * repository can be reported as trusted while holding nothing but that file. Conversely, Conduct's
 * own saved consent outlives a Pi trust denial: the user may have approved the repository earlier,
 * or approved a different checkout, and a later `--no-approve` or `defaultProjectTrust: "never"`
 * must still win.
 */
export interface ProjectConfigAccess {
  /** Pi's project trust for this repository. */
  projectTrusted: boolean;
  /** The user approved this repository's Conduct configuration. */
  projectConsent: boolean;
}

/** Whether repository configuration may be read: both decisions, or neither path is taken. */
export function allowsProjectConfig(access: ProjectConfigAccess): boolean {
  return access.projectTrusted && access.projectConsent;
}

/**
 * Config files to read, in precedence order.
 *
 * The repository config is opt-in through `access`, which requires both Pi trust and Conduct
 * consent. The default denies it, so a caller that passes nothing fails closed.
 */
export function findConfigFiles(
  cwd: string,
  agentDir = getAgentDir(),
  access: ProjectConfigAccess = { projectTrusted: false, projectConsent: false },
): string[] {
  return [
    userConfigPath(agentDir),
    ...(allowsProjectConfig(access) ? [projectConfigPath(cwd)] : []),
  ].filter((candidate) => fs.existsSync(candidate));
}

export interface LoadConfigResult {
  config: ConductConfig;
  warnings: string[];
  /** Files actually read, in precedence order. The repository config appears only when allowed. */
  configPaths: string[];
}

export function loadConfig(
  cwd: string,
  agentDir = getAgentDir(),
  access: ProjectConfigAccess = { projectTrusted: false, projectConsent: false },
): LoadConfigResult {
  const configPaths = findConfigFiles(cwd, agentDir, access);
  const warnings: string[] = [];
  const hasProjectConfig = fs.existsSync(projectConfigPath(cwd));
  if (hasProjectConfig && !allowsProjectConfig(access)) {
    // Name every missing decision: saved Conduct consent must not quietly override a Pi denial.
    const missing = [
      ...(access.projectTrusted ? [] : ["the repository is not trusted by Pi"]),
      ...(access.projectConsent ? [] : ["it lacks explicit Conduct consent for this repository"]),
    ];
    warnings.push(`Ignoring ${projectConfigPath(cwd)}: ${missing.join("; ")}`);
  }
  let config = structuredClone(DEFAULT_CONFIG);

  if (configPaths.length === 0) {
    warnings.push("No config file found. Using safe defaults.");
    warnings.push(`  See ${userConfigPath(agentDir)}`);
    warnings.push("  Or <repo>/.pi/conduct/config.json");
    return { config, warnings: [...warnings, ...validateConfig(config)], configPaths };
  }

  // Apply the global config first, then layer the repository config over it.
  for (const configPath of configPaths) {
    try {
      const raw = fs.readFileSync(configPath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<ConductConfig>;
      config = mergeConfig(config, parsed);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      warnings.push(`Failed to parse config at ${configPath}: ${message}`);
    }
  }

  return { config, warnings: [...warnings, ...validateConfig(config)], configPaths };
}

export function mergeConfig(base: ConductConfig, override: Partial<ConductConfig>): ConductConfig {
  return {
    models: {
      planner: mergeRole(base.models.planner, override.models?.planner),
      coder: mergeRole(base.models.coder, override.models?.coder),
      reviewer: mergeRole(base.models.reviewer, override.models?.reviewer),
    },
    loop: { ...base.loop, ...(override.loop ?? {}) },
    safety: { ...base.safety, ...(override.safety ?? {}) },
    retry: { ...base.retry, ...(override.retry ?? {}) },
    sessions: { ...base.sessions, ...(override.sessions ?? {}) },
    capabilities: {
      codemode: { ...base.capabilities.codemode, ...(override.capabilities?.codemode ?? {}) },
      mcp: {
        ...base.capabilities.mcp,
        ...(override.capabilities?.mcp ?? {}),
        servers: {
          ...base.capabilities.mcp.servers,
          ...(override.capabilities?.mcp?.servers ?? {}),
        },
        tools: {
          ...base.capabilities.mcp.tools,
          ...(override.capabilities?.mcp?.tools ?? {}),
        },
      },
    },
    commands: {
      format: override.commands?.format ?? base.commands.format,
      lint: override.commands?.lint ?? base.commands.lint,
      test: override.commands?.test ?? base.commands.test,
    },
    artifacts: { ...base.artifacts, ...(override.artifacts ?? {}) },
    keybindings: { ...base.keybindings, ...(override.keybindings ?? {}) },
  };
}

/**
 * Validate config (§4.2). Rejects by clamping/fixing where possible and warns.
 * Returns warnings; the caller decides whether to proceed.
 */
export function validateConfig(config: ConductConfig): string[] {
  const warnings: string[] = [];

  warnings.push(...roleConfigErrors(config));
  for (const role of AGENT_ROLES) {
    const model = config.models[role];
    if (model && !isExternalRole(model) && typeof model === "object") {
      if (!THINKING_LEVELS.has(model.thinkingLevel)) {
        warnings.push(`WARNING: Invalid ${role} thinking level, using medium`);
        model.thinkingLevel = "medium";
      }
      for (const target of ["continuation", "fallback"] as const) {
        const selection = model.routing?.[target];
        if (selection && (!selection.provider || !selection.model || !THINKING_LEVELS.has(selection.thinkingLevel))) {
          warnings.push(`WARNING: Invalid ${role} routing.${target}, disabling it`);
          delete model.routing![target];
        }
      }
    }
    const allowed = config.capabilities.mcp.tools[role];
    if (!Array.isArray(allowed) || allowed.some((name) => typeof name !== "string" || !/^mcp__[A-Za-z0-9_]+__[A-Za-z0-9_]+$/.test(name))) {
      warnings.push(`WARNING: Invalid MCP tool allowlist for ${role}, disabling its MCP access`);
      config.capabilities.mcp.tools[role] = [];
    }
  }
  const codemode = config.capabilities.codemode;
  codemode.enabled = codemode.enabled === true;
  if (codemode.mode !== "on" && codemode.mode !== "only") codemode.mode = "on";
  if (!Number.isSafeInteger(codemode.inlineBudget) || codemode.inlineBudget < 0) codemode.inlineBudget = 3000;
  config.capabilities.mcp.enabled = config.capabilities.mcp.enabled === true;
  if (!config.capabilities.mcp.servers || typeof config.capabilities.mcp.servers !== "object" || Array.isArray(config.capabilities.mcp.servers)) {
    warnings.push("WARNING: Invalid MCP servers, disabling MCP access");
    config.capabilities.mcp.servers = {};
    config.capabilities.mcp.enabled = false;
  }
  config.sessions.inheritSettings = config.sessions.inheritSettings === true;
  config.sessions.inheritProviders = config.sessions.inheritProviders === true;

  // §4.2.2: maxIterations < 1 — clamp to 1
  if (config.loop.maxIterations < 1) {
    warnings.push(`WARNING: maxIterations ${config.loop.maxIterations} < 1, clamping to 1`);
    config.loop.maxIterations = 1;
  }

  const historyWindow = config.loop.reviewHistoryWindow;
  if (!Number.isInteger(historyWindow) || historyWindow < 1 || historyWindow > 5) {
    warnings.push("WARNING: loop.reviewHistoryWindow must be an integer from 1 to 5; using 3");
    config.loop.reviewHistoryWindow = DEFAULT_CONFIG.loop.reviewHistoryWindow;
  }

  // §4.2.3: Empty test/lint/format commands when requirePassingChecks is true
  if (config.loop.requirePassingChecks) {
    if (config.commands.format.length === 0) {
      warnings.push("WARNING: requirePassingChecks is true but no format commands configured");
    }
    if (config.commands.lint.length === 0) {
      warnings.push("WARNING: requirePassingChecks is true but no lint commands configured");
    }
    if (config.commands.test.length === 0) {
      warnings.push("WARNING: requirePassingChecks is true but no test commands configured");
    }
  }

  const rawKeybindings = (config as { keybindings?: { liveOutput?: unknown; pause?: unknown } }).keybindings;
  if (!rawKeybindings || typeof rawKeybindings !== "object") {
    warnings.push("WARNING: Missing keybindings config, using platform default shortcuts");
    config.keybindings = {
      liveOutput: [DEFAULT_LIVE_OUTPUT_KEYBINDING],
      pause: [DEFAULT_PAUSE_KEYBINDING],
    };
  } else {
    const liveOutput = normalizeKeybindingList(rawKeybindings.liveOutput);
    if (liveOutput.length === 0) {
      warnings.push(
        `WARNING: keybindings.liveOutput is empty or invalid, using ${DEFAULT_LIVE_OUTPUT_KEYBINDING}`,
      );
      config.keybindings.liveOutput = [DEFAULT_LIVE_OUTPUT_KEYBINDING];
    } else {
      config.keybindings.liveOutput = liveOutput;
    }
    if (rawKeybindings.pause !== undefined) {
      const pauseKeys = normalizeKeybindingList(rawKeybindings.pause);
      if (pauseKeys.length === 0) {
        warnings.push(
          `WARNING: keybindings.pause is empty or invalid, using ${DEFAULT_PAUSE_KEYBINDING}`,
        );
        config.keybindings.pause = [DEFAULT_PAUSE_KEYBINDING];
      } else {
        config.keybindings.pause = pauseKeys;
      }
    } else {
      config.keybindings.pause = [DEFAULT_PAUSE_KEYBINDING];
    }
  }

  // §4.2.4: Invalid artifact root. Keep MVP artifacts inside the repo.
  if (
    !config.artifacts.root ||
    config.artifacts.root.trim() === "" ||
    path.isAbsolute(config.artifacts.root) ||
    config.artifacts.root.split(/[\\/]+/).includes("..")
  ) {
    warnings.push("WARNING: Invalid artifact root, using default .pi/conduct/runs");
    config.artifacts.root = ".pi/conduct/runs";
  }

  // Transient retry config (§16.5): clamp obviously bad values.
  const retry = config.retry;
  if (retry.maxRetries < 0) {
    warnings.push(`WARNING: retry.maxRetries ${retry.maxRetries} < 0, clamping to 0`);
    retry.maxRetries = 0;
  }
  if (retry.baseDelayMs < 0) {
    warnings.push(`WARNING: retry.baseDelayMs ${retry.baseDelayMs} < 0, clamping to 0`);
    retry.baseDelayMs = 0;
  }
  if (retry.maxDelayMs < 0) {
    warnings.push(`WARNING: retry.maxDelayMs ${retry.maxDelayMs} < 0, clamping to 0`);
    retry.maxDelayMs = 0;
  }
  if (retry.maxDelayMs < retry.baseDelayMs && retry.maxDelayMs > 0) {
    warnings.push(
      `WARNING: retry.maxDelayMs ${retry.maxDelayMs} < retry.baseDelayMs ${retry.baseDelayMs}, raising maxDelayMs`,
    );
    retry.maxDelayMs = retry.baseDelayMs;
  }
  if (retry.timeoutMs < 0) {
    warnings.push(`WARNING: retry.timeoutMs ${retry.timeoutMs} < 0, clamping to 0`);
    retry.timeoutMs = 0;
  }
  // Drop user patterns that are not valid regex; keep the rest.
  const validPatterns: string[] = [];
  for (const pattern of retry.retryableErrorPatterns) {
    try {
      new RegExp(pattern, "i");
      validPatterns.push(pattern);
    } catch {
      warnings.push(`WARNING: retry.retryableErrorPatterns entry is not valid regex and was dropped: ${pattern}`);
    }
  }
  retry.retryableErrorPatterns = validPatterns;

  return warnings;
}

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function mergeRole(base: RoleConfig, override?: RoleConfig): RoleConfig {
  if (override === undefined) return base;
  // An explicit backend switch replaces the role. Never inherit a model into an argv config.
  if (!override || typeof override !== "object" || Array.isArray(override) ||
      Object.keys(override).length === 0 || isExternalRole(override)) return override;
  if (!base || typeof base !== "object" || isExternalRole(base)) return override;
  return {
    ...base, ...override,
    routing: override.routing === undefined ? base.routing : { ...base.routing, ...override.routing },
  };
}

export function roleConfigErrors(config: ConductConfig): string[] {
  const errors: string[] = [];
  for (const role of AGENT_ROLES) {
    const value: unknown = config.models[role];
    const error = roleBackendError(value);
    if (error) errors.push(`Invalid models.${role}: ${error}`);
  }
  return errors;
}

function roleBackendError(value: unknown): string | undefined {
  const exactlyOne = "configure exactly one backend: provider/model or command";
  if (!value || typeof value !== "object" || Array.isArray(value)) return exactlyOne;
  const { provider, model, command, timeoutMs, env } = value as Record<string, unknown>;
  if (!Object.hasOwn(value, "command")) {
    if (env !== undefined || timeoutMs !== undefined || typeof provider !== "string" || !provider.trim() ||
        typeof model !== "string" || !model.trim()) return exactlyOne;
    return;
  }
  if (["provider", "model", "thinkingLevel", "routing"].some((key) => Object.hasOwn(value, key))) return exactlyOne;
  if (!Array.isArray(command) || typeof command[0] !== "string" || !command[0].trim() ||
      command[0].includes("{prompt}") || command.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
    return "command must be a nonempty argv array of strings with a literal executable as argv[0]";
  }
  if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647)) {
    return "timeoutMs must be a positive integer no greater than 2147483647";
  }
  if (env !== undefined && (!env || typeof env !== "object" || Array.isArray(env) ||
      Object.entries(env).some(([key, val]) => !key || /[=\0]/.test(key) || typeof val !== "string" || val.includes("\0")))) {
    return "env must contain valid environment names and string values";
  }
}

export { DEFAULT_CONFIG };
