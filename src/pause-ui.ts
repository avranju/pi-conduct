import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, Editor, isKeyRelease, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { renderPauseReport, type PauseView } from "./pause.js";

function plain(text: string): string {
  // Reports and tool/assistant replies are not trusted terminal markup.
  return text.replace(/\t/g, "    ").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, " ");
}

export function createPauseView(ctx: ExtensionCommandContext): PauseView {
  return async (dialog, signal) => {
    if (signal?.aborted) return;
    await ctx.ui.custom<void>((tui, theme, keys, done) => {
      let busy: string | undefined;
      let error: string | undefined;
      let closed = false;
      let offset = 0;
      let page = 1;
      let wrapped: { width: number; lines: string[] } | undefined;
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
        signal?.removeEventListener("abort", close);
        done();
      };
      const run = (label: string, operation: () => Promise<void>, leaveOnSuccess = false) => {
        if (busy || closed) return;
        error = undefined;
        busy = label;
        tui.requestRender();
        void operation().then(() => {
          if (leaveOnSuccess) close();
        }, (cause: unknown) => {
          error = cause instanceof Error ? cause.message : String(cause);
        }).finally(() => {
          busy = undefined;
          wrapped = undefined;
          offset = Number.MAX_SAFE_INTEGER;
          if (!closed) tui.requestRender();
        });
      };
      editor.onSubmit = (value) => {
        if (value.trim()) run("Reviewer working…", () => dialog.send(value));
      };
      signal?.addEventListener("abort", close, { once: true });
      if (signal?.aborted) queueMicrotask(close);
      return {
        get focused() { return editor.focused; },
        set focused(focused: boolean) { editor.focused = focused; },
        invalidate() { wrapped = undefined; editor.invalidate(); },
        dispose() { closed = true; signal?.removeEventListener("abort", close); },
        render(width: number) {
          const height = Math.max(3, Math.floor(tui.terminal.rows * 0.8));
          const maxDraft = Math.max(1, Math.min(6, height - 4));
          const draft = busy ? [] : editor.render(width);
          const cursor = draft.findIndex((line) => line.includes(CURSOR_MARKER));
          const start = Math.min(Math.max(0, cursor - maxDraft + 1), Math.max(0, draft.length - maxDraft));
          const input = draft.slice(start, start + maxDraft);
          const header = truncateToWidth(theme.fg("accent", "Conduct · Review paused"), width);
          const controls = truncateToWidth(theme.fg("dim", "Enter send · Ctrl+R resume · PgUp/PgDn scroll · Esc close"), width);
          const status = busy ? theme.fg("accent", busy) : error ? theme.fg("error", plain(error).replaceAll("\n", " ")) :
            theme.fg("muted", dialog.data.turns.length ? "Esc leaves this run paused" : "Esc dismisses without changes · Ctrl+D saves the pause");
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
          else if (busy) return;
          else if (matchesKey(data, "ctrl+d")) close();
          else if (keys.matches(data, "tui.select.cancel")) {
            if (dialog.data.turns.length) close();
            else run("Continuing…", dialog.resume, true);
          } else if (matchesKey(data, "ctrl+r")) {
            if (editor.getText().trim()) error = "Send or clear the draft before resuming.";
            else run("Preparing the updated review…", dialog.resume, true);
          } else editor.handleInput(data);
          tui.requestRender();
        },
      };
    }, { overlay: true, overlayOptions: { width: "90%", maxHeight: "85%", anchor: "center" },
      blocked: { kind: "question", message: "Conduct review pause" } });
  };
}
