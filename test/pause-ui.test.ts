import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, TuiAltScreen, type Terminal } from "@earendil-works/pi-tui";
import { createPauseDialogComponent } from "../src/pause-ui.js";
import { ReviewPauseControl, runReviewPause, type PauseDialog, type PausedReview } from "../src/pause.js";
import type { ConductConfig } from "../src/schemas.js";
import { review, testConfig } from "./helpers.js";

const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme;
const fixtureCli = fileURLToPath(new URL("./fixtures/external-agent.mjs", import.meta.url));

function makeTerminal(): Terminal & { columns: number; rows: number } {
  return {
    columns: 100, rows: 30, kittyProtocolActive: false,
    start() {}, stop() {}, async drainInput() {}, write() {}, moveBy() {}, hideCursor() {},
    showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {},
    setProgramStatus() {},
  };
}

function makeKeys() {
  return new KeybindingsManager(
    { ...TUI_KEYBINDINGS, "app.interrupt": { defaultKeys: "escape", description: "Interrupt" } } as typeof TUI_KEYBINDINGS,
    {},
  );
}

describe("review pause dialog controls and cancellation", () => {
  it("always saves and leaves paused on Esc even before sending instructions, and continues only on Ctrl+R", async () => {
    const data: PausedReview = { version: 1, reviewAttempt: 1, report: review, turns: [] };
    let resumed = 0;
    let closed = 0;
    const dialog: PauseDialog = {
      data,
      context: { iteration: 1, maxIterations: 5, minorFindingIterationCutoff: 3 },
      async send() {},
      async resume() { resumed++; data.decision = review; },
    };
    const tui = new TuiAltScreen(makeTerminal());
    const component = createPauseDialogComponent(dialog, tui, theme, makeKeys(), () => { closed++; });
    // Idle with 0 turns: Esc closes (saves pause) without calling resume().
    component.handleInput("\x1b");
    assert.equal(closed, 1);
    assert.equal(resumed, 0);
    assert.equal(data.decision, undefined);

    // Idle with 0 turns: Ctrl+R calls resume() without extending stop rules, and closes on success.
    let closed2 = 0;
    let lastResumeOpts: { allowExtraIteration?: boolean } | undefined;
    const dialog2: PauseDialog = {
      data: { version: 1, reviewAttempt: 1, report: review, turns: [] },
      context: { iteration: 5, maxIterations: 5, minorFindingIterationCutoff: 3 },
      async send() {},
      async resume(_signal, opts) { resumed++; lastResumeOpts = opts; dialog2.data.decision = review; },
    };
    const component2 = createPauseDialogComponent(dialog2, tui, theme, makeKeys(), () => { closed2++; });
    component2.handleInput("\x12"); // Ctrl+R
    await sleep(10);
    assert.equal(resumed, 1);
    assert.equal(closed2, 1);
    assert.equal(lastResumeOpts?.allowExtraIteration, undefined);

    // At final iteration, Ctrl+N explicitly opts into allowing 1 extra iteration.
    let closed3 = 0;
    const dialog3: PauseDialog = {
      data: { version: 1, reviewAttempt: 1, report: review, turns: [] },
      context: { iteration: 5, maxIterations: 5, minorFindingIterationCutoff: 3 },
      async send() {},
      async resume(_signal, opts) { resumed++; lastResumeOpts = opts; dialog3.data.decision = review; },
    };
    const component3 = createPauseDialogComponent(dialog3, tui, theme, makeKeys(), () => { closed3++; });
    assert.match(component3.render(120).join("\n"), /Ctrl\+N/);
    component3.handleInput("\x0e"); // Ctrl+N
    await sleep(10);
    assert.equal(resumed, 2);
    assert.equal(closed3, 1);
    assert.equal(lastResumeOpts?.allowExtraIteration, true);
  });

  it("cancels an in-flight pause turn on Esc and returns the dialog to idle", async () => {
    const data: PausedReview = { version: 1, reviewAttempt: 1, report: review, turns: [] };
    let closed = 0;
    let turnAborted = false;
    const dialog: PauseDialog = {
      data,
      context: { iteration: 5, maxIterations: 5, minorFindingIterationCutoff: 3 },
      async send(instruction, turnSignal) {
        const turn = { instruction } as PausedReview["turns"][number];
        data.turns.push(turn);
        await new Promise<void>((resolve) => {
          turnSignal?.addEventListener("abort", () => {
            turnAborted = true;
            turn.error = "cancelled";
            resolve();
          }, { once: true });
        });
      },
      async resume() { data.decision = review; },
    };
    const tui = new TuiAltScreen(makeTerminal());
    const component = createPauseDialogComponent(dialog, tui, theme, makeKeys(), () => { closed++; });
    // Final-iteration hint is shown in the dialog.
    assert.match(component.render(100).join("\n"), /Final iteration/);

    // Type an instruction and press Enter.
    for (const ch of "please check") component.handleInput(ch);
    component.handleInput("\r");
    await sleep(10);
    assert.match(component.render(100).join("\n"), /Esc to cancel/);

    // Press Esc while busy: cancels the turn, does NOT close the dialog.
    component.handleInput("\x1b");
    await sleep(10);
    assert.equal(turnAborted, true);
    assert.equal(closed, 0);
    assert.equal(data.turns[0]?.error, "cancelled");
    assert.match(component.render(100).join("\n"), /Error: cancelled/);

    // Dialog is idle again: Esc now closes and leaves paused.
    component.handleInput("\x1b");
    assert.equal(closed, 1);
  });

  it("cancels a hanging external reviewer turn during pause without aborting the workflow", { skip: process.platform === "win32" }, async () => {
    const config: ConductConfig = testConfig();
    config.models.reviewer = { command: [process.execPath, fixtureCli, "hang"], timeoutMs: 30_000 };
    const ctx = { cwd: process.cwd(), isProjectTrusted: () => true } as unknown as ExtensionCommandContext;
    const data: PausedReview = { version: 1, reviewAttempt: 1, report: review, turns: [] };
    const control = new ReviewPauseControl(async (dialog) => {
      const turnController = new AbortController();
      const pending = dialog.send("check issue 1", turnController.signal);
      await sleep(80);
      turnController.abort();
      await pending;
      assert.equal(dialog.data.turns.length, 1);
      assert.equal(dialog.data.turns[0]?.error, "cancelled");
      assert.equal(dialog.data.decision, undefined);
    });
    const decision = await runReviewPause({
      data, control, persist() {}, userPrompt: "task", config, ctx, iteration: 1, attempt: 1,
    });
    assert.equal(decision, undefined);
    assert.equal(data.turns[0]?.error, "cancelled");
  });
});
