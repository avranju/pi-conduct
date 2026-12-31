import type { ExtensionCommandContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, Editor, isKeyRelease, matchesKey, truncateToWidth, wrapTextWithAnsi, type Component, type Focusable, type TUI } from "@earendil-works/pi-tui";
import { renderPauseReport, type PauseDialog, type PauseView } from "./pause.js";
import { hasNonMinorFindings } from "./utils.js";

function plain(text: string): string {
  // Reports and tool/assistant replies are not trusted terminal markup.
  return text.replace(/\t/g, "    ").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, " ");
}

export function createPauseDialogComponent(
  dialog: PauseDialog,
  tui: TUI,
  theme: Theme,
  keys: Pick<KeybindingsManager, "matches">,
  done: () => void,
  signal?: AbortSignal,
): Component & Focusable & { handleInput(data: string): void; dispose(): void } {
  let busy: string | undefined;
  let error: string | undefined;
  let closed = false;
  let offset = 0;
  let page = 1;
  let wrapped: { width: number; lines: string[] } | undefined;
  let turnController: AbortController | undefined;
  const editor = new Editor(tui, {
    borderColor: (text) => theme.fg("border", text),
    selectList: {
      selectedPrefix: (s) => theme.fg("accent", s), selectedText: (s) => theme.fg("accent", s),
      description: (s) => theme.fg("muted", s), scrollInfo: (s) => theme.fg("dim", s),
      noMatch: (s) => theme.fg("warning", s),
    },
  });
  const close = () => {
    if (closed) return;
    closed = true;
    turnController?.abort();
    signal?.removeEventListener("abort", close);
    done();
  };
  const run = (label: string, operation: (turnSignal: AbortSignal) => Promise<void>, leaveOnSuccess = false) => {
    if (busy || closed) return;
    error = undefined;
    busy = label;
    const controller = new AbortController();
    turnController = controller;
    tui.requestRender();
    void operation(controller.signal).then(() => {
      if (leaveOnSuccess && !controller.signal.aborted && !closed) close();
    }, (cause: unknown) => {
      error = controller.signal.aborted
        ? "Turn cancelled"
        : cause instanceof Error ? cause.message : String(cause);
    }).finally(() => {
      if (turnController === controller) turnController = undefined;
      busy = undefined;
      wrapped = undefined;
      offset = Number.MAX_SAFE_INTEGER;
      if (!closed) tui.requestRender();
    });
  };
  editor.onSubmit = (value) => {
    if (value.trim()) run("Reviewer working…", (turnSignal) => dialog.send(value, turnSignal));
  };
  signal?.addEventListener("abort", close, { once: true });
  if (signal?.aborted) queueMicrotask(close);

  const stopRuleState = () => {
    const ctxInfo = dialog.context;
    const atMax = ctxInfo !== undefined && ctxInfo.iteration >= ctxInfo.maxIterations;
    const atMinorCutoff = ctxInfo !== undefined &&
      ctxInfo.iteration >= ctxInfo.minorFindingIterationCutoff &&
      dialog.data.report.status === "needs_changes" &&
      !hasNonMinorFindings(dialog.data.report);
    return { atMax, atMinorCutoff, canExtend: atMax || atMinorCutoff };
  };

  const idleStatus = (): string => {
    const hasTurns = dialog.data.turns.length > 0;
    const { atMax, atMinorCutoff } = stopRuleState();
    if (atMax) {
      return theme.fg(
        "warning",
        "Final iteration: Ctrl+R applies stop rules · Ctrl+N allows 1 extra fix iteration · Esc / Ctrl+D saves & pauses",
      );
    }
    if (atMinorCutoff) {
      return theme.fg(
        "warning",
        "Minor-finding cutoff reached: Ctrl+R stops if only minor · Ctrl+N allows 1 extra fix iteration · Esc / Ctrl+D saves & pauses",
      );
    }
    return theme.fg(
      "muted",
      hasTurns
        ? "Ctrl+R finalizes review and continues · Esc / Ctrl+D saves & pauses"
        : "Ctrl+R continues unchanged · Esc / Ctrl+D saves & pauses",
    );
  };

  return {
    get focused() { return editor.focused; },
    set focused(focused: boolean) { editor.focused = focused; },
    invalidate() { wrapped = undefined; editor.invalidate(); },
    dispose() {
      closed = true;
      turnController?.abort();
      signal?.removeEventListener("abort", close);
    },
    render(width: number) {
      const height = Math.max(3, Math.floor(tui.terminal.rows * 0.8));
      const maxDraft = Math.max(1, Math.min(6, height - 4));
      const draft = busy ? [] : editor.render(width);
      const cursor = draft.findIndex((line) => line.includes(CURSOR_MARKER));
      const start = Math.min(Math.max(0, cursor - maxDraft + 1), Math.max(0, draft.length - maxDraft));
      const input = draft.slice(start, start + maxDraft);
      const iterLabel = dialog.context ? ` · iteration ${dialog.context.iteration}/${dialog.context.maxIterations}` : "";
      const header = truncateToWidth(theme.fg("accent", `Conduct · Review paused${iterLabel}`), width);
      const { canExtend } = stopRuleState();
      const controls = truncateToWidth(
        theme.fg(
          "dim",
          busy
            ? "PgUp/PgDn scroll · Esc cancel turn"
            : `Enter send · Ctrl+R continue${canExtend ? " · Ctrl+N +1 iteration" : ""} · PgUp/PgDn scroll · Esc / Ctrl+D save & pause`,
        ),
        width,
      );
      const status = busy
        ? theme.fg("accent", `${busy} (Esc to cancel)`)
        : error
          ? theme.fg("error", plain(error).replaceAll("\n", " "))
          : idleStatus();
      page = Math.max(1, height - input.length - 3);
      if (!wrapped || wrapped.width !== width) {
        const lines = [renderPauseReport(dialog.data.report), ...dialog.data.turns.map((turn) =>
          `You: ${turn.instruction}\nReviewer: ${turn.error ? `Error: ${turn.error}` : turn.reply || "No recorded reply (the turn may have been interrupted; verify before repeating)."}`),
        ].join("\n\n");
        wrapped = { width, lines: plain(lines).split("\n").flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width))) };
      }
      offset = Math.max(0, Math.min(offset, wrapped.lines.length - page));
      return [header, ...wrapped.lines.slice(offset, offset + page), truncateToWidth(status, width), ...input, controls];
    },
    handleInput(data: string) {
      if (isKeyRelease(data) || closed) return;
      if (keys.matches(data, "tui.select.pageUp")) offset -= page;
      else if (keys.matches(data, "tui.select.pageDown")) offset += page;
      else if (busy) {
        if (keys.matches(data, "tui.select.cancel") || keys.matches(data, "app.interrupt")) {
          if (turnController && !turnController.signal.aborted) {
            busy = "Cancelling turn…";
            turnController.abort();
          } else {
            return;
          }
        } else {
          return;
        }
      } else if (matchesKey(data, "ctrl+d") || keys.matches(data, "tui.select.cancel")) {
        close();
      } else if (matchesKey(data, "ctrl+r")) {
        if (editor.getText().trim()) error = "Send or clear the draft before resuming.";
        else run(dialog.data.turns.length ? "Preparing the updated review…" : "Continuing…", (turnSignal) => dialog.resume(turnSignal), true);
      } else if (matchesKey(data, "ctrl+n") && stopRuleState().canExtend) {
        if (editor.getText().trim()) error = "Send or clear the draft before resuming.";
        else run(
          dialog.data.turns.length ? "Preparing the updated review (+1 iteration)…" : "Continuing (+1 iteration)…",
          (turnSignal) => dialog.resume(turnSignal, { allowExtraIteration: true }),
          true,
        );
      } else {
        editor.handleInput(data);
      }
      tui.requestRender();
    },
  };
}

export function createPauseView(ctx: ExtensionCommandContext): PauseView {
  return async (dialog, signal) => {
    if (signal?.aborted) return;
    await ctx.ui.custom<void>(
      (tui, theme, keys, done) => createPauseDialogComponent(dialog, tui, theme, keys, done, signal),
      {
        overlay: true,
        overlayOptions: { width: "90%", maxHeight: "85%", anchor: "center" },
        blocked: { kind: "question", message: "Conduct review pause" },
      },
    );
  };
}
