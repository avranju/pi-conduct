import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentSession, UsageRecord } from "@earendil-works/pi-coding-agent";
import type { AgentRole } from "./schemas.js";

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  cost: number;
}
export interface RoleSessionUsage extends UsageTotals {
  role: AgentRole;
  label: string;
  attempt: number;
  sessionId: string;
  sessionFile?: string;
  models: string[];
  usageUnknown?: true;
}
export interface RunUsage {
  version: 1;
  sessions: RoleSessionUsage[];
  totals: UsageTotals;
}
export function totalUsage(sessions: readonly UsageTotals[]): UsageTotals {
  const total: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
  for (const session of sessions) {
    for (const key of Object.keys(total) as Array<keyof UsageTotals>) total[key] += session[key];
  }
  return total;
}

/** Raw persisted messages retain auto-retry errors and compacted history omitted by session.messages. */
export function getSessionMessages(session: AgentSession) {
  return session.sessionManager.getEntries().flatMap((entry) => entry.type === "message" ? [entry.message] : []);
}

/** A recorded artifact row plus whether its session ID was new to this ledger. */
export interface RecordedSessionUsage { session: RoleSessionUsage; isNew: boolean; }

/** Persist each finished session, including failed/retried sessions, across workflow resumes. */
export class RunUsageLedger {
  private readonly sessions = new Map<string, RoleSessionUsage>();
  constructor(private readonly root?: string) {
    const file = root && path.join(root, "usage.json");
    if (file && fs.existsSync(file)) {
      const saved = JSON.parse(fs.readFileSync(file, "utf8")) as RunUsage;
      if (saved.version !== 1 || !Array.isArray(saved.sessions)) throw new Error("Invalid Conduct usage checkpoint");
      for (const session of saved.sessions) {
        if (!session || typeof session.sessionId !== "string" || typeof session.label !== "string" ||
            !["planner", "coder", "reviewer"].includes(session.role) || !Number.isSafeInteger(session.attempt) || session.attempt < 1 ||
            !Array.isArray(session.models) || session.models.some((model) => typeof model !== "string") ||
            Object.keys(totalUsage([])).some((key) => !Number.isFinite(session[key as keyof UsageTotals]) || session[key as keyof UsageTotals] < 0)) {
          throw new Error("Invalid Conduct session usage");
        }
        this.sessions.set(session.sessionId, session);
      }
    }
  }
  record(role: AgentRole, label: string, attempt: number, session: AgentSession): RecordedSessionUsage {
    const stats = session.getSessionStats();
    const models = [...new Set(getSessionMessages(session).flatMap((message) =>
      message.role === "assistant" ? [`${message.provider}/${message.model}`] : [],
    ))];
    const recorded: RoleSessionUsage = {
      role, label, attempt, sessionId: stats.sessionId, sessionFile: stats.sessionFile,
      models, ...stats.tokens, cost: stats.cost,
    };
    return this.store(recorded);
  }
  recordExternal(role: AgentRole, label: string): void {
    this.store({ role, label, attempt: 1, sessionId: randomUUID(), models: [], usageUnknown: true, ...totalUsage([]) });
  }
  private store(recorded: RoleSessionUsage): RecordedSessionUsage {
    // Saved session IDs are the boundary for parent reporting: a session already in usage.json is
    // ineligible to be appended again, so a resumed run cannot charge the parent twice. The saved ID
    // marks a session replay-ineligible; it does not prove the parent accepted a record for it.
    const isNew = !this.sessions.has(recorded.sessionId);
    this.sessions.set(recorded.sessionId, recorded);
    if (this.root) {
      const file = path.join(this.root, "usage.json");
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(this.snapshot(), null, 2), { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
    }
    // Report only after the artifact is durable: a persistence failure must not leave a session
    // eligible for a later replay that would charge the parent twice.
    return { session: structuredClone(recorded), isNew };
  }
  snapshot(): RunUsage {
    const sessions = [...this.sessions.values()].map((value) => structuredClone(value));
    return { version: 1, sessions, totals: totalUsage(sessions) };
  }
}

/**
 * Map one finished Conduct session onto a parent-Pi usage record.
 *
 * A role session can mix physical models across retries, continuations, and compaction, while the
 * ledger keeps only session-aggregate amounts (models[] carries identities, not per-model amounts).
 * Reporting one aggregate per session therefore attributes it to the synthetic
 * `pi-conduct/<role>` bucket and lists the known physical models in the note, instead of charging a
 * single physical model the whole session or repeating full totals once per model.
 *
 * Pi's `Usage` is built field by field: Conduct's `total` is `totalTokens`, and its flat dollar
 * `cost` is the aggregate `cost.total`. The per-category costs and the optional token splits
 * (cacheWrite1h, reasoning, imageOutput) and `totalFromProvider` are not retained by the ledger, so
 * they stay zero/absent rather than invented; those splits are subsets of the reported totals.
 */
export function toUsageRecord(session: RoleSessionUsage): UsageRecord {
  return {
    kind: "conduct-subagent",
    provider: "pi-conduct",
    model: session.role,
    usage: {
      input: session.input,
      output: session.output,
      cacheRead: session.cacheRead,
      cacheWrite: session.cacheWrite,
      totalTokens: session.total,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: session.cost },
    },
    note: `${session.label} (attempt ${session.attempt}, session ${session.sessionId}); models: ${session.models.length > 0 ? session.models.join(", ") : "unknown"}`,
  };
}

export function formatUsage(usage: UsageTotals): string {
  return `Tokens: ↑${usage.input} ↓${usage.output} · cache read ${usage.cacheRead}, write ${usage.cacheWrite} · Cost: $${usage.cost.toFixed(4)}`;
}
