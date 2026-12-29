import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import type { ExternalCommandConfig } from "./schemas.js";

export const EXTERNAL_OUTPUT_LIMIT = 256 * 1024; // Bytes per stream, excluding the marker.
export const DEFAULT_EXTERNAL_TIMEOUT_MS = 60 * 60 * 1000;
const KILL_GRACE_MS = 1_000;
const PROMPT = "{prompt}";
const windows = process.platform === "win32";

function commandEnv(overrides: ExternalCommandConfig["env"]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.assign(Object.create(null), process.env);
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (windows) {
      for (const inherited of Object.keys(env)) if (inherited.toUpperCase() === key.toUpperCase()) delete env[inherited];
    }
    env[key] = value;
  }
  return env;
}

/** Check the same cwd and PATH that will be used at execution; never start the CLI for preflight. */
export function resolveExecutable(program: string, cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const explicitPath = program.includes("/") || (windows && (program.includes("\\") || path.isAbsolute(program)));
  const searchPath = windows ? Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] : env.PATH;
  const locations = explicitPath ? [cwd] : [
    ...(windows ? [cwd] : []),
    ...(searchPath ?? (windows ? "" : "/usr/bin:/bin")).split(path.delimiter),
  ];
  for (const directory of locations) {
    const base = explicitPath ? path.resolve(cwd, program) : path.resolve(cwd, directory, program);
    const candidates = windows && !path.extname(base) ? [`${base}.exe`, `${base}.com`] : [base];
    for (const candidate of candidates) {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch { /* Try the next PATH entry. */ }
    }
  }
}

export function checkExternalExecutable(config: ExternalCommandConfig, cwd: string): boolean {
  return !!resolveExecutable(config.command[0], cwd, commandEnv(config.env));
}

/** Retain a byte-bounded head and rolling tail, regardless of chunk size or output duration. */
class CapturedOutput {
  private readonly head = Buffer.allocUnsafe(EXTERNAL_OUTPUT_LIMIT / 2);
  private readonly tail = Buffer.allocUnsafe(EXTERNAL_OUTPUT_LIMIT / 2);
  private size = 0;

  push(chunk: Buffer): void {
    const headBytes = Math.min(chunk.length, Math.max(0, this.head.length - this.size));
    if (headBytes > 0) chunk.copy(this.head, this.size, 0, headBytes);
    const tailBytes = Math.min(chunk.length - headBytes, this.tail.length);
    const end = (this.size + chunk.length - this.head.length) % this.tail.length;
    if (tailBytes > 0) {
      const start = (end - tailBytes + this.tail.length) % this.tail.length;
      const first = Math.min(this.tail.length - start, tailBytes);
      chunk.copy(this.tail, start, chunk.length - tailBytes, chunk.length - tailBytes + first);
      if (first < tailBytes) chunk.copy(this.tail, 0, chunk.length - tailBytes + first);
    }
    this.size += chunk.length;
  }

  text(): string {
    const head = this.head.subarray(0, Math.min(this.head.length, this.size));
    if (this.size <= EXTERNAL_OUTPUT_LIMIT) {
      return Buffer.concat([head, this.tail.subarray(0, Math.max(0, this.size - this.head.length))]).toString("utf8");
    }
    const start = (this.size - this.head.length) % this.tail.length;
    return `${head.toString("utf8")}\n[Output truncated: ${this.size - EXTERNAL_OUTPUT_LIMIT} bytes omitted]\n`
      + Buffer.concat([this.tail.subarray(start), this.tail.subarray(0, start)]).toString("utf8");
  }
}

export interface ExternalTranscript {
  backend: "external";
  argv: string[];
  promptDelivery: "argv" | "stdin";
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  failure?: string;
  cancelled?: boolean;
}

export async function runExternalCommand(
  config: ExternalCommandConfig, cwd: string, prompt: string, signal?: AbortSignal,
): Promise<ExternalTranscript> {
  const [program, ...args] = config.command;
  const started = performance.now();
  const argvPrompt = args.some((arg) => arg.includes(PROMPT));
  const record: ExternalTranscript = {
    backend: "external", argv: config.command, promptDelivery: argvPrompt ? "argv" : "stdin",
    exitCode: null, signal: null, durationMs: 0, stdout: "", stderr: "",
  };
  if (signal?.aborted) return { ...record, cancelled: true, failure: "Workflow cancelled" };
  const env = commandEnv(config.env);
  const executable = resolveExecutable(program, cwd, env);
  if (!executable) return { ...record, failure: `Executable not found or not executable: ${program}` };

  const stdout = new CapturedOutput();
  const stderr = new CapturedOutput();
  const timeoutMs = config.timeoutMs ?? DEFAULT_EXTERNAL_TIMEOUT_MS;
  try {
    const child = spawn(executable, argvPrompt ? args.map((arg) => arg.replaceAll(PROMPT, () => prompt)) : args,
      { cwd, env, shell: false, detached: !windows, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    await new Promise<void>((resolve) => {
      let closed = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const sendSignal = (kind: NodeJS.Signals | 0): boolean => {
        if (!child.pid) return false;
        try {
          if (!windows) return process.kill(-child.pid, kind);
          return !closed && child.kill(kind);
        } catch { return false; }
      };
      const finish = () => {
        clearTimeout(timeout);
        clearTimeout(killTimer);
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const stop = () => {
        if (killTimer) return;
        sendSignal("SIGTERM");
        killTimer = setTimeout(() => {
          sendSignal("SIGKILL");
          killTimer = undefined;
          // A descendant that started a new process group can retain pipes, even after the group dies.
          child.stdout.destroy();
          child.stderr.destroy();
          if (closed) finish();
        }, KILL_GRACE_MS);
      };
      const abort = () => {
        record.cancelled = true;
        record.failure = "Workflow cancelled";
        stop();
      };
      const timeout = setTimeout(() => {
        record.failure = `Timed out after ${timeoutMs}ms`;
        stop();
      }, timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.stdin.on("error", () => { /* The child may exit or not read stdin. Use its exit status. */ });
      child.once("error", (error) => { record.failure ??= error.message; });
      child.once("close", (code, exitSignal) => {
        closed = true;
        record.exitCode = code;
        record.signal = exitSignal;
        // The leader can exit on TERM while a grandchild (even one without pipes) ignores it.
        if (!killTimer || !sendSignal(0)) finish();
      });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      child.stdin.end(argvPrompt ? undefined : prompt);
    });
  } catch (error) {
    record.failure = error instanceof Error ? error.message : String(error);
  }
  if (record.exitCode !== 0 && !record.failure) {
    record.failure = record.signal ? `Terminated by ${record.signal}` : `Exited with code ${record.exitCode}`;
  }
  return { ...record, durationMs: Math.round(performance.now() - started), stdout: stdout.text(), stderr: stderr.text() };
}
