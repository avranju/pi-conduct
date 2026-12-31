# Pi Conduct Extension

A Pi extension that adds a custom `/conduct` slash command for orchestrated multi-agent coding workflows.

## Overview

The `/conduct` command starts an orchestrated multi-agent coding workflow inside Pi while preserving the existing Pi UX. The visible Pi session remains the cockpit for user interaction and progress updates. The extension acts as a supervisor that creates internal SDK-backed agent sessions for planning, coding, reviewing, fixing, and summarizing.

### Core Workflow

```
User prompt
  -> Supervisor extension
  -> Planner agent using frontier model
  -> Structured implementation plan
  -> Coder agent using configured coding model
  -> Supervisor runs tests/lint/format checks
  -> Reviewer agent using frontier model
  -> Coder agent addresses feedback
  -> Repeat until approved or max iterations reached
  -> Final user summary
```

## Installation

Requires **Pi 1.12.0 or newer** and **Node.js 22.19.0 or newer**. Pi libraries and
TypeBox are host-provided peer dependencies, not bundled runtime copies.

Install as a Pi package (local path, npm, or git):

```bash
# From a local checkout
pi install ./path/to/pi-conduct

# From npm
pi install npm:pi-conduct

# From git
pi install git:github.com/avranju/pi-conduct

# Try without installing (current run only)
pi -e ./path/to/pi-conduct
```

User installs go to `~/.pi/agent/`; add `-l` to install project-locally
into `.pi/` (shared with your team via `.pi/settings.json`, loaded after
project trust).

For development with hot-reload, symlink the package into Pi's global
auto-discovery directory so `/reload` picks up edits:

```bash
ln -s "$PWD" ~/.pi/agent/extensions/pi-conduct
```

## Usage

```
/conduct <task prompt>
```

Example:
```
/conduct Add a new REST endpoint for user registration with email validation
```

Resume an interrupted run with its artifact-directory name:

```
/conduct resume 2026-06-23-143012-add-rest-endpoint
```

If you intentionally want to accept a changed working tree, use:

```
/conduct force-resume 2026-06-23-143012-add-rest-endpoint
```

`force-resume` rebases the run's workspace checkpoint to the current tree and
is recorded in `state.json`. It still refuses a changed Git `HEAD`; use it only
when all current changes are intentionally part of the recovery baseline.

Because Pi does not normally render extension slash commands in the chat, the
task text is persisted and rendered as a normal user message before Conduct
starts showing progress. It remains available when scrolling back or reopening
the session and does not trigger a separate parent-agent turn.

The parent session must be idle, with no queued messages, before Conduct starts.
Only one Conduct workflow may own a working tree at a time, including across Pi
instances. Parent input, tool calls, and session-tree navigation are blocked
while it runs. Quitting, switching sessions, or reloading Pi aborts Conduct and
waits for its checkpoints, role-session shutdown hooks, and lock cleanup.

While a run is active, Conduct shows a fixed progress widget above the editor.
The last six steps remain visible; the full history is retained in the final
result. Each row includes elapsed time and the agent's provider, model, and
thinking level. With routing enabled, the model updates to the physical model
that actually answered. Colors are resolved at render time for theme changes.

Press the configured live-output keybinding to open the active sub-agent's live
output. The default is `F12` on macOS and `Ctrl+Alt+D` elsewhere. The detail view
continues updating while the agent works. It uses Pi's native scroll view and
fullscreen layout, with follow-end behavior, mouse scrolling, scrollbars, and
terminal-size-aware clipping. Use Pi's configured selection/page keys to scroll,
`Home`/`End` to jump to the start/follow the latest output, and the configured
selection-cancel key (normally `Esc`) or live-output shortcut to close it. The
header shows current-session and aggregate run token/cost statistics.

Outside the detail view, press Pi's interrupt key (normally `Esc`) to request cancellation of the complete
Conduct workflow. Confirm the prompt to cancel; declining or dismissing it
leaves the workflow running. Confirmed cancellation propagates to the active
planner/coder/reviewer session and to any configured check command that is
currently running. File changes already made are retained.
Cancelled runs and runs interrupted by provider, quota, billing, authentication,
or unexpected runtime errors retain a resumable checkpoint. If Pi quits or
crashes, `/conduct resume <run-id>` also detects the abandoned `running` state
from the stale run lock and persisted artifacts. Conduct restarts the interrupted
stage from persisted structured artifacts; it does not attempt to continue a
partial token stream or tool call. Partial workspace changes from an abandoned,
in-flight coder are retained and reconciled by the restarted coder, provided
`HEAD` has not changed; changes while any non-writing or pending stage was
active are still rejected.

### Pause at a review boundary

While Conduct is working, press the configured pause shortcut (default `Ctrl+Alt+P`, configurable via `keybindings.pause`) to request a pause (press it again to cancel the request). While a pause is pending, the progress widget and footer status display `⏸ pause requested`. Conduct waits for the next valid review; it doesn't interrupt a coder or start the next fix while you're deciding. The pause shows the review with numbered findings. Type freeform instructions and press Enter to talk to the reviewer. For example: “Fix findings 2 and 5, file the others in our tracker, and defer those until later.”

The SDK reviewer uses its normal tool allowlist and safe-bash settings. An external reviewer uses the same configured CLI for each discussion turn and for finalization, with the current report and prior conversation included in the prompt; its own tool policy still applies. It may use an installed tracker CLI when you ask, but Conduct doesn't parse dispositions, file issues itself, or grant more shell access. The reviewer reports tool failures in the conversation. It owns the updated report; deferred findings are kept separate from actionable feedback and remain visible to later reviewers.

Press **Ctrl+R** to continue the workflow: if you haven't sent any instructions, Conduct continues immediately without spending another model turn; otherwise the reviewer finalizes the updated report first. Saying “resume” in conversation doesn't do it. You can ask to stop and accept the current implementation; an approved updated report ends the workflow if required checks pass. When paused at `loop.maxIterations` or `loop.minorFindingIterationCutoff`, **Ctrl+R** still applies the configured stop rules (so asking a clarifying question doesn't accidentally extend the run); press **Ctrl+N** instead to explicitly allow one additional fix iteration (overriding the minor-finding cutoff or granting one extra iteration past `maxIterations`). While a reviewer turn is running, press **Esc** (or `app.interrupt`) to cancel that turn (recording `error: "cancelled"`) and return the dialog to idle. When idle, **Esc** or **Ctrl+D** always saves and leaves the run paused (use **Ctrl+R** to continue untouched). Quitting Pi while paused also preserves the review and conversation in `iteration-N/pause.json`; `/conduct resume <run-id>` reopens the pause without repeating checks or the review. Interrupted instructions are not automatically replayed (they may already have had side effects).

When the workflow ends, Conduct persists a rendered **result card** in the parent
session and removes the live widget. The card survives session reopening and
contains the outcome, modified files, checks, review, artifacts, resume command,
progress history, and usage. Expand it with Pi's entry-expansion binding for the
full summary and per-session details. A separate compact, hidden custom message
provides the parent agent with the outcome **without starting an agent turn**.

## Configuration

Configuration is loaded from these locations, with the repository configuration
overriding matching global settings:

- `~/.pi/agent/conduct/config.json`
- `<repo>/.pi/conduct/config.json` (only with Conduct consent for that repository)

The user-level file is always read; it is written by you, not by the repository
under review.

### Repository configuration consent

Pi's project trust does **not** cover Conduct's own configuration. `.pi/conduct/`
is not among the resources Pi protects, and Pi documents that a bare `.pi`
directory requires no trust — so a repository containing nothing but
`.pi/conduct/config.json` is reported as trusted, with no prompt and no saved
decision. Because that file can name check commands to run, MCP servers to start,
and codemode to enable, `ctx.isProjectTrusted()` is necessary but not sufficient.

Neither decision is sufficient on its own, so the config-loading boundary requires
**both**:

| Pi trust | Conduct consent | Repository config |
|---|---|---|
| denied | any | ignored |
| granted | not recorded | ignored (asks once) |
| granted | approved | honored |

Conduct's saved consent must not outlive a Pi trust denial. Trust can be withdrawn
later with `--no-approve`, `defaultProjectTrust: "never"`, or a trust edit, and an
earlier approval — or an approval granted for a different checkout — must not
resurrect the repository's check commands. When Pi denies trust there is nothing to
ask and nothing to load, and the warning names the missing trust.

Conduct keeps its own decision, asked for once per repository:

```
/trust this repository's Conduct configuration?   # on first /conduct in the repo
```

- **Approve** records the decision and the repository config is honored.
- **Decline** runs with your user-level config and safe defaults.

The decision is stored in `~/.pi/agent/conduct/trust.json`, keyed by canonical
directory, never in the repository — a repository cannot grant itself consent by
writing a marker file. Manage it directly with:

```bash
/conduct trust [dir]     # show usage, or approve a directory
/conduct untrust <dir>   # ask again next time
```

Only a path-like argument (`.`, `./repo`, `/abs/path`, `~/dir`) is read as one of
these subcommands, so `/conduct untrust the vendor module` still runs as a task.

Resuming a saved run needs consent even when the repository has no
`.pi/conduct/config.json`: the run re-reads the configuration stored inside its
artifact directory, so a repository can ship a prepared run whose saved config
names its own commands. An untrusted or unconsented repository falls back to
global configuration and safe defaults, and says so in a warning.

The prompt is abortable. Shutting pi down while the dialog is open aborts the run
signal, which closes the dialog and ends the command instead of leaving shutdown
waiting on a decision nobody is going to make; an abort is never recorded as a
decline.

### Git paths that are not plain text

Git quotes filenames containing non-ASCII bytes, quotes, or control characters
unless told otherwise (`core.quotePath` is on by default), so `café.txt` arrives
as `"caf\303\251.txt"`. Conduct reads every filename list with `-z`, which is
NUL-delimited and unquoted, and uses the bytes verbatim. Splitting on newlines
instead would have left quoted text in the resume fingerprint — an edited untracked
file would not change the fingerprint, and its patch would fail to resolve.

### One path base for the workspace snapshot

Every Git snapshot command runs from the **repository root**, even when a run starts
in a subdirectory. The three sources of workspace state disagree about the base they
report:

| Command | Path base |
|---|---|
| `git diff`, `git status --porcelain` | repository root |
| `git ls-files --others` | the command's working directory |
| `git diff -- .` | limited to the current directory |

Conduct resolves every listed path against the root, so a run started in `repo/pkg`
used to fingerprint `repo/café.txt` for a file that is really
`repo/pkg/café.txt` — a missing path, which left the resume fingerprint unchanged
after the edit — and, once an exclusion was configured, dropped changes made
outside `pkg` from the diff entirely. Pinning the working directory gives the
listings, the artifact exclusions, and the file reads one base.

`git status --porcelain` is always root-relative, so the clean-tree check was
unaffected.

Path-valued Git output is read with only its line terminator stripped, never
`trim()`: a directory name may legally end in a space, and trimming it produced a
working directory that does not exist, so every snapshot command failed to spawn.

### Truncated command output

Pi caps `pi.exec()` output. When a command exceeds the cap, Pi returns
`truncated: true` with incomplete `stdout`/`stderr` and a nonzero exit code. Git
output feeds review artifacts and the resume workspace fingerprint, so Conduct
fails closed rather than treating a partial diff as complete: an incomplete status
is reported as *not clean*, and a truncated diff or `HEAD` aborts the step instead
of being hashed into a checkpoint. Check-command artifacts that hit the cap are
labeled partial in the artifact file, the run summary, and the model-facing
summary.

`keybindings.liveOutput` may be a single key string or an array of key strings.
The global shortcut registered at extension load reads only your user-level config:
load happens before any session context exists, so neither decision above is
available there and none is assumed. An active run listens for its resolved config's
keys regardless.
If you change it while pi is already running, run `/reload` to refresh the
registered global shortcut. Active Conduct runs also listen for the configured
shortcut from the run's resolved config.

### Example Config

```json
{
  "models": {
    "planner": {
      "provider": "openai",
      "model": "gpt-5.2",
      "thinkingLevel": "high"
    },
    "coder": {
      "provider": "openai",
      "model": "gpt-4o",
      "thinkingLevel": "off"
    },
    "reviewer": {
      "provider": "openai",
      "model": "gpt-5.2",
      "thinkingLevel": "high"
    }
  },
  "loop": {
    "maxIterations": 5,
    "requireCleanGit": true,
    "requireApproval": true,
    "requirePassingChecks": true,
    "continueAfterCheckFailure": true,
    "minorFindingIterationCutoff": 3
  },
  "safety": {
    "allowNetwork": false,
    "blockedCommandPatterns": []
  },
  "retry": {
    "enabled": true,
    "maxRetries": 4,
    "baseDelayMs": 2000,
    "maxDelayMs": 30000,
    "timeoutMs": 180000,
    "retryableErrorPatterns": []
  },
  "sessions": {
    "inheritSettings": true,
    "inheritProviders": true
  },
  "capabilities": {
    "codemode": { "enabled": false, "mode": "on", "inlineBudget": 3000 },
    "mcp": {
      "enabled": false,
      "servers": {},
      "tools": { "planner": [], "coder": [], "reviewer": [] }
    }
  },
  "commands": {
    "format": ["cargo fmt --check"],
    "lint": ["cargo clippy --all-targets -- -D warnings"],
    "test": ["cargo test"]
  },
  "artifacts": {
    "root": ".pi/conduct/runs",
    "keepTranscripts": true,
    "keepDiffs": true
  },
  "keybindings": {
    "liveOutput": ["f12"],
    "pause": ["ctrl+alt+p"]
  }
}
```

### Config Options

| Option | Description | Default |
|--------|-------------|---------|
| `models.planner.provider` | Model provider for planning | `openai` |
| `models.planner.model` | Model name for planning | `gpt-5.2` |
| `models.planner.thinkingLevel` | Thinking level for planning | `high` |
| `models.coder.provider` | Model provider for coding | `openai` |
| `models.coder.model` | Model name for coding | `gpt-4o` |
| `models.coder.thinkingLevel` | Thinking level for coding | `off` |
| `models.reviewer.provider` | Model provider for reviewing | `openai` |
| `models.reviewer.model` | Model name for reviewing | `gpt-5.2` |
| `models.reviewer.thinkingLevel` | Thinking level for reviewing | `high` |
| `loop.maxIterations` | Max coder/reviewer loop iterations | `5` |
| `loop.requireCleanGit` | Require clean git working tree | `true` |
| `loop.requireApproval` | Require reviewer approval | `true` |
| `loop.requirePassingChecks` | Require all configured checks to pass | `false` |
| `loop.continueAfterCheckFailure` | Continue to reviewer even if checks fail | `true` |
| `loop.minorFindingIterationCutoff` | Stop when only minor findings remain past this iteration | `3` |
| `safety.allowNetwork` | Allow network/package-install commands in agent bash | `false` |
| `safety.blockedCommandPatterns` | Extra regex patterns to block in agent bash | `[]` |
| `retry.enabled` | Retry transient model/transport failures (e.g. a crashed local inference server) before giving up on an agent turn | `true` |
| `retry.maxRetries` | Max retry attempts after the initial failure (0 disables) | `4` |
| `retry.baseDelayMs` | Base delay before the first retry; doubles each attempt up to `maxDelayMs` | `2000` |
| `retry.maxDelayMs` | Cap on the delay between retries | `30000` |
| `retry.timeoutMs` | Wall-clock budget across all retries for a turn (0 = no budget) | `180000` |
| `retry.retryableErrorPatterns` | Extra case-insensitive regex patterns classifying an error as transient | `[]` |
| `models.<role>.routing.continuation` | Physical provider/model/thinking selection for continuations and direct summary requests | unset |
| `models.<role>.routing.fallback` | Sticky physical fallback for transient request failures, including outer retries | unset |
| `sessions.inheritSettings` | Copy selected host transport, shell, compaction, retry, rendering and cache settings | `true` |
| `sessions.inheritProviders` | Copy selected provider registrations and runtime API-key overrides | `true` |
| `capabilities.codemode.enabled` | Enable JavaScript tool batching within each role's allowlist | `false` |
| `capabilities.codemode.mode` | `on` preserves direct tools; `only` exposes non-model-only tools through codemode | `on` |
| `capabilities.codemode.inlineBudget` | Estimated token budget for inline tool declarations | `3000` |
| `capabilities.mcp.enabled` | Enable explicitly configured MCP servers | `false` |
| `capabilities.mcp.servers` | Named Pi MCP connection configs (`command`/`args` or `url`, optional env/headers/auth) | `{}` |
| `capabilities.mcp.tools.<role>` | Exact fully qualified MCP tool names permitted for that role; no wildcards | `[]` |
| `commands.format` | Format check commands | `[]` |
| `commands.lint` | Lint check commands | `[]` |
| `commands.test` | Test check commands | `[]` |
| `artifacts.root` | Root directory for run artifacts | `.pi/conduct/runs` |
| `keybindings.liveOutput` | Key(s) to open/close live sub-agent output | macOS: `["f12"]`; other platforms: `["ctrl+alt+d"]` |
| `keybindings.pause` | Key(s) to toggle a pause request for the next review boundary | `["ctrl+alt+p"]` |

### External CLI roles

Each of `models.planner`, `models.coder`, and `models.reviewer` can instead run an external agent. Replace that role's model entry (don't combine the two):

```json
{
  "models": {
    "coder": {
      "command": ["some-agent-cli", "-p", "{prompt}", "--model", "some-model"],
      "timeoutMs": 3600000,
      "env": { "EXAMPLE": "value" }
    }
  }
}
```

Conduct starts the argv directly in the project directory, without a shell. Each literal `{prompt}` in the arguments is replaced with the role prompt as part of that argument. If no argument contains it, Conduct writes the prompt to stdin and closes it; use e.g. `["some-agent-cli", "--read-stdin"]` with whatever stdin flag the CLI actually supports. Stdin is preferable for large prompts because operating systems limit the size of argv: Conduct rejects any expanded `{prompt}` argument larger than 100 KiB with an error recommending stdin delivery rather than failing with `E2BIG`. The CLI owns its model, tools, and agent loop. It must emit a handoff JSON object to stdout; send diagnostics to stderr. Conduct locates the last JSON object that parses in stdout (using fenced JSON blocks or balanced objects) and validates that object, so preceding commentary or code snippets do not break parsing and a malformed final result never silently falls back to an earlier echoed report. The timeout defaults to one hour. `env` overrides the inherited environment; Conduct doesn't inject provider credentials.

When layering a repository config over your user-level config, an external role entry is replaced as a whole rather than merged field-by-field. A partial override such as `{ "timeoutMs": 60000 }` without `command` fails role validation; repeat the complete external role entry when overriding it in `.pi/conduct/config.json`.

**External agents run with your full privileges, under their own tool policies. Conduct's safe-bash restrictions do not apply.** Repo-supplied commands require Pi project trust and Conduct consent, just like other executable config. Check the command, arguments and environment before approving it (note that Conduct consent is recorded per directory, so approving a repo covers future edits to its `.pi/conduct/config.json`; use `/conduct untrust <dir>` to revoke). Saved config includes `env` verbatim; don't put secrets there.

The progress widget shows the executable and elapsed time, not live token output. Compact external run diagnostics (`*-external-run.json`, containing unexpanded argv, prompt delivery mode, exit status, duration, and stderr) are always saved even when `artifacts.keepTranscripts` is `false`. The full transcript file (when `keepTranscripts` is enabled) additionally retains stdout, with stdout/stderr each capped at 256 KiB of head and tail plus a truncation marker. The handoff must be intact in retained stdout. `usage.json` marks external usage unknown and excludes it from measured token/cost totals. Failed external runs are not automatically retried: the program may already have made changes. On timeout, cancellation, normal exit with leftover background descendants, or Pi process exit / termination signals (`SIGINT`, `SIGTERM`, `SIGHUP`), Conduct stops the external process group on POSIX (direct child only on Windows); descendants that start a new process group are outside that boundary.

### Context across iterations

The first review gets the diff vs base and the plan inline (with size caps). Later reviews get the diff against the workspace the previous reviewer saw, plus the diff stat vs base. Conduct stores comparison trees under `review-objects/` in the run directory using a temporary Git index; it never stages changes in your index. To keep storage bounded, Conduct keeps at most the previous and current snapshots, skips snapshotting when changed/untracked files exceed 20 MiB, and deletes `review-objects/` once a run finishes in a terminal state. This baseline is kept even with `artifacts.keepDiffs: false` and works across resume. If a baseline is unavailable, Conduct falls back to the diff vs base.

Later coder and reviewer prompts include the plan's goal and acceptance criteria and point to `plan.json` for details. Long task text is excerpted with a link to `user-prompt.md`. `loop.reviewHistoryWindow` controls the number of recent reports shown in detail (1–5, default 3). Up to 32 older reviews get one-line status and severity counts; the rest are left in their artifacts. Findings in inline review history are labeled with stable IDs (`R<review>-F<finding>`); if a later reviewer explicitly verifies a fix in `resolvedFindings` (by finding ID or issue text), Conduct omits that finding from the earlier inline reports without changing the saved reports. The role prompt files record what Conduct sent; repair and model retry prompts have their own files. The latest human-deferred register is carried separately from the history window; if it is too large to inline, the prompt points to the full register in the previous report.

### Provider integration and optional model routing

One dedicated `ModelRuntime` is reused for a workflow's role sessions and retries.
Built-in providers and `models.json` work as before. By default, Conduct also
copies the public native/extension registrations of configured providers from
the parent, including runtime API-key overrides. OAuth stays on Pi's request-time
credential path. It does **not** inherit arbitrary host extension factories,
tools, commands, or opaque virtual routers.

Selected host settings are inherited; resource/package paths, tool defaults,
session paths, and trust decisions are not. Host SDK retry settings and Conduct's
outer `retry.*` policy remain separate. Set either inheritance flag to `false`
for a more independent runtime.

Optional routing uses physical catalog targets. For example:

```json
{
  "models": {
    "planner": {
      "provider": "openai",
      "model": "gpt-5.2",
      "thinkingLevel": "high",
      "routing": {
        "continuation": { "provider": "openai", "model": "gpt-4o", "thinkingLevel": "off" },
        "fallback": { "provider": "anthropic", "model": "claude-sonnet-4-5", "thinkingLevel": "medium" }
      }
    }
  }
}
```

Choose model IDs available in your catalog and authenticate all targets before
starting. Every routing target is validated up front. Continuation/fallback
choices are sticky within a session. Fallback only applies to classified
transient failures, not authentication, billing, or context errors. Replacement
sessions also start on the fallback after transient outer retries. Thinking levels
use Pi's exported type, including `max`; Pi clamps them to model capabilities.

### Opt-in codemode and MCP

Both capabilities default to **disabled**, including for older saved runs.
Codemode runs tool-batching JavaScript in Pi's QuickJS sandbox; it cannot make a
planner/reviewer access `edit` or `write`, bypass guarded bash, or call a
non-allowlisted MCP tool. Conduct disables codemode's model catalog/classifier/
image-model API to avoid another route around role boundaries. Handoff tools
remain direct, model-only tools even in `mode: "only"`.

MCP configuration is explicit, never discovered from host `mcp.json` or host
extensions. For example:

```json
{
  "capabilities": {
    "codemode": { "enabled": true, "mode": "on" },
    "mcp": {
      "enabled": true,
      "servers": {
        "docs": { "command": "node", "args": ["/absolute/path/to/docs-mcp-server.js"] }
      },
      "tools": {
        "planner": ["mcp__docs__search"],
        "coder": ["mcp__docs__search"],
        "reviewer": ["mcp__docs__search"]
      }
    }
  }
}
```

Use the server's actual Pi-normalized fully qualified tool names. Server names
must use letters, digits, underscores or hyphens; normalization collisions are
rejected. Only servers needed by a role are started. Planner/reviewer calls must
also declare MCP `readOnlyHint: true` and must not declare
`destructiveHint: true`; missing metadata denies the call. These checks apply to
direct calls **and** indirect codemode calls. Shared MCP resource tools are
excluded, so they cannot sidestep the exact allowlist. HTTP servers additionally
require `safety.allowNetwork: true`.

Allowlisting is not a sandbox: MCP servers are trusted processes/services, and
safety hints are claims by the server. A stdio server may itself use the network
or modify files regardless of `safety.allowNetwork`. Use servers you trust, with
their own isolation and least-privilege credentials. Conduct awaits MCP shutdown
hooks before disposing each role session.

## Architecture

```
src/
  index.ts        - Entry point, registers /conduct command
  config.ts       - Config loading and validation
  consent.ts      - Per-repository consent for executable project config
  supervisor.ts   - Main workflow orchestrator (state machine + loop)
  agents.ts       - Isolated role sessions, retries, cancellation and disposal
  runtime.ts      - Shared providers/settings, routing and codemode/MCP allowlists
  handoffs.ts     - Schema-backed terminal handoff tools
  lifecycle.ts    - Active-workflow ownership and awaited shutdown
  results.ts      - Durable parent-session result cards and compact agent context
  usage.ts        - Token/cost ledger persisted across retries and resumes
  prompts.ts      - Prompt templates for each agent role
  schemas.ts      - TypeScript type definitions and config defaults
  validation.ts   - Strict schema validation for agent JSON outputs
  safe-bash.ts    - Guarded "bash" tool that enforces the safety policy
  git.ts          - Git utility functions
  checks.ts       - Check execution (format, lint, test)
  artifacts.ts    - Artifact storage and run-state persistence
  ui.ts           - Persistent progress widget and live-output viewer
  utils.ts        - Utility functions (JSON extraction, safety patterns)
```

The package is declared via the `pi` manifest in `package.json`
(`pi.extensions: ["./src/index.ts"]`).

Each role runs in its **own isolated Pi SDK `AgentSession`** with a
role-specific tool set: the planner inspects the repo (`read`/`grep`/`find`/
`ls`/`bash`), the coder edits files (`read`/`edit`/`write`/`bash`/`grep`/
`find`/`ls`), and the reviewer exposes no `edit`/`write`, but ordinary shell commands
are not an OS-level read-only sandbox. Sub-sessions load no host
extensions/skills/prompts (so they cannot recurse into `/conduct`) but do load
project context files (`AGENTS.md`) and Conduct-owned capability extensions.

Planner/coder/reviewer submit results through `submit_plan`, `submit_compliance`,
and `submit_review`. These tools validate their JSON Schema and semantic rules,
then terminate the role turn. They must be called alone, after other tools have
finished; mixed batches are rejected. Invalid submissions can be corrected,
with up to two additional repair prompts. Strict prose/fenced JSON parsing is
retained as a compatibility fallback for older prompts/providers. Existing
structured artifacts and the version-1 workflow checkpoint format are preserved.

### Handoff arguments are not coerced

Since Pi 1.5.0, tool arguments are validated by `@earendil-works/pi-schema`, which
*coerces* loosely typed input before the tool sees it: a bare string for an array
property arrives as a one-item array, `"42"` becomes `42`. A handoff validates the
arguments **as the model sent them**, read back from the transcript, so the strict
schema is the same contract on every path — the tool, the fenced-JSON fallback, and
the validators that re-check saved artifacts on resume. A submission Pi would have
normalized is rejected, with a note naming the normalization so the model sends
exact JSON types instead. Pi 1.0.4 rejected `"acceptanceCriteria": "..."`; Pi 1.8.0
would have accepted it as `["..."]`; Conduct rejects it on both.

The same strict check runs on the way *in*. `validateRoleOutput(role, value)` applies
the semantic validator **and** the strict JSON Schema, and is the single entry point
for live handoffs, the fenced-JSON fallback, and the validators that re-check saved
plan/review/compliance artifacts on resume. Running only the semantic validator on
saved artifacts left a weaker contract than the live path: a numeric `fieldsOrSignature`
on a planned type passed on resume and failed live.

### Resume is advertised only with a checkpoint

A failed run reports `resumable` based on whether `state.json` was actually written.
Preflight can fail before the checkpoint exists — an unreadable `HEAD`, or a diff over
Pi's capture limit — and the summary then omits the `/conduct resume` line rather than
pointing at a run directory that cannot be resumed.

## Artifact Storage

Every `/conduct` run gets a unique run directory:

```
.pi/conduct/runs/<timestamp>-<slug>/
  user-prompt.md
  config.resolved.json
  state.json
  usage.json
  sessions/
    <session-id>.json           # full raw messages, including retry errors
    <session-id>.entries.json   # complete entries, compaction and usage metadata
  planner-prompt.md
  planner-transcript.json
  plan.raw.md
  plan.json
  plan.validation.json
  iteration-1/
    coder-prompt.md
    coder-response.md
    coder-compliance.json
    coder-transcript.json
    git-diff.patch
    git-diff-stat.txt
    checks/
      format.txt
      lint.txt
      test.txt
      results.json
    review-prompt.md
    review-response.md
    review.json
    reviewer-transcript.json
    attempt-2/
      ... artifacts produced by a resumed attempt ...
  iteration-2/
    ...
  final-summary.md
```

`state.json` persists workflow status separately from the active work stage,
the next resumable action, attempt number, repository identity, and a workspace
fingerprint. JSON checkpoints are written with an atomic replace. Resume is
rejected if the repository or working tree changed after interruption, except
for partial changes made while an abandoned, in-flight coder was active; the
original Git `HEAD` must still match in every case. A per-run lock prevents concurrent
resumes, and `pi-conduct.lock` in the worktree's Git directory prevents different
Conduct runs from sharing the working tree. Stale PID locks are recoverable;
fresh incomplete locks require a brief retry. These locks do not control other
editors or non-Conduct processes. Completed artifacts are reused; an interrupted coder is restarted
with explicit recovery context so it inspects and reconciles any partial file
changes already present.

`usage.json` records reported tokens/cache usage, estimated cost, physical models,
and session references for every finished attempt, including failed/retried ones.
It is deduplicated by session ID and atomically replaced. Resume carries prior
usage forward. Full transcript messages preserve model, usage, errors, tool
results, and nested-call metadata. Per-session entry snapshots also retain
compaction/context-edit boundaries and usage entries. `artifacts.keepTranscripts: false` disables
run-directory transcript copies, not Pi's underlying role-session files. Treat
all artifacts as sensitive; tool outputs can contain source or credentials.

### Subagent spend reaches the parent session

Every newly finished attempt is also reported to the parent Pi session with
`pi.appendUsage()`, so the footer's cost and `/session` include Conduct subagent
spend that the parent's own messages never carried. These records are accounting
only: they are not conversation messages and are never sent to the LLM. Reporting
is independent of `artifacts.keepTranscripts`.

A role session can mix physical models across retries, continuations, and
compaction, and `usage.json` keeps only session-aggregate amounts (`models[]` is a
list of identities, not per-model amounts). Parent accounting therefore reports one
aggregate per session in `pi-conduct` buckets named for the role —
`pi-conduct/planner`, `pi-conduct/coder`, `pi-conduct/reviewer` — with the label,
attempt, session ID, and every known physical model in the record note, rather than
charging one physical model the whole session or repeating full totals per model.
No per-model amounts are retained, so a per-model split cannot be recovered later:
`usage.json` and the record notes name the models a session touched, not what each
one cost.

Reporting is at-most-once and run-scoped: sessions already in `usage.json` are
carried forward into Conduct's totals without being charged to the parent again,
even when the run resumes in a different parent Pi session, and a new session is
reported once even if it reuses a previous role, label, or attempt number.
`usage.json` remains the authoritative artifact — this is additive reporting, not a
transactional replacement for it. A session ID in `usage.json` marks that session
ineligible for reporting; it is not proof the parent received it, so sessions saved
before this feature or after a failed append are not backfilled, and the saved ID
only prevents a replay that would double-count. A failed parent append still leaves
the configured transcript copies in place, and it is reported as a Conduct
bookkeeping failure rather than retried as a transient model error, so a hook that
fails with a network-shaped message cannot silently re-run a completed attempt.

## Safety Policy

- **Repository configuration requires both Pi trust and Conduct consent** before
  it can add executable checks, MCP servers, or codemode (§4). Saved Conduct
  consent never overrides a Pi trust denial; see [Repository configuration
  consent](#repository-configuration-consent).
- **Clean git tree required** by default before a run starts (§8). A status
  Conduct cannot read completely is treated as *not clean*, so an unanswerable
  question never passes the check.
- **Incomplete Git output fails closed** (§8): a truncated or failed diff, status,
  or `HEAD` aborts rather than being recorded as complete, so review artifacts and
  resume checkpoints cannot silently miss changes.
- **One path base for the workspace snapshot** (§8): Git commands run from the
  repository root, so a run started in a subdirectory still fingerprints and diffs
  the whole workspace; see
  [One path base](#one-path-base-for-the-workspace-snapshot).
- **Dangerous shell commands are always blocked** in agent `bash` calls
  (`rm -rf /`, `rm -rf ~`, `chmod -R 777`, `curl|sh`, `sudo`, fork bombs,
  `dd of=/dev/`, `mkfs`, …). Implemented as a guarded `bash` tool
  (`src/safe-bash.ts`) that overrides the built-in for every role.
- **Network / package installs blocked** when `safety.allowNetwork` is `false`
  (default): `curl`, `wget`, `npm/pnpm/yarn/cargo/pip/uv/go/brew/apt/dnf/
  pacman/gem/composer install`, `git clone`.
- Additional block patterns can be added via `safety.blockedCommandPatterns`
  (regex strings).
- **No auto-commits** — all tracked, staged, and untracked file changes are captured in Conduct diff artifacts.

This is a guardrail, not a sandbox (§15). Real isolation should later use
containers.

## Transient Error Retries

When a locally hosted model server (e.g. llama.cpp) crashes or restarts
mid-inference, the request fails with a transient transport error (connection
refused, socket hang up, 5xx, fetch failed, …). By default such failures used
to end the Conduct run, leaving it to be resumed manually with
`/conduct resume`.

Conduct now retries these transient failures before giving up. Two layers
cooperate:

- **In-turn retry (Pi SDK).** Each role session inherits the SDK's own
  auto-retry, which absorbs quick blips within a single agent turn and
  preserves completed tool work.
- **Outer retry (Conduct, §16.5).** When the SDK gives up on a retryable
  error, Conduct recreates the role session and re-issues the prompt with
  exponential backoff capped by `retry.maxDelayMs` and bounded by a
  `retry.timeoutMs` retry-loop budget. The budget gates subsequent attempts and
  bounds backoff; it is not an absolute timeout for an in-flight model request.
  Replacement coders inspect and reconcile partial edits instead of blindly
  repeating mutations.

Non-transient failures (authentication errors, quota/billing exhaustion,
context overflow, malformed agent output) are never retried — retrying would
not help and only delays surfacing the real problem. When retries are
exhausted the run is still left in the resumable `interrupted` state, so
`/conduct resume` remains available for outages longer than the budget.

Retries surface in the progress widget ("*Coder hit a transient error
(2/5); retrying in 2.0s…*") and in the live sub-agent output view as
`[transient-retry]` entries. Tune the behaviour with the `retry.*` config
options; add provider-specific strings to `retry.retryableErrorPatterns` if
your local server reports a transient error Conduct does not already
recognise.

## Development and verification

```bash
npm ci --ignore-scripts
npm run check
npm test
```

Development dependencies pin Pi 1.12.0. CI checks Node 22/24 with the pinned SDK
and the latest published SDK. Tests exercise actual isolated SDK sessions with a
synthetic streaming provider, real edits/checks and workflow resume, a local
stdio MCP server, codemode guardrails, structured handoffs, routing, durable
session results, usage, lifecycle ownership, and native TUI sizing. They require
no model credentials and make no billed provider requests. A live provider and
terminal smoke test is still useful before release.

## State Machine

```
status=running:
  Planning -> ValidatingPlan -> Implementing -> RunningChecks -> Reviewing
    -> (loop: Fixing -> RunningChecks -> Reviewing)

terminal status:
  Completed / Failed / NeedsUserIntervention

resumable status:
  Interrupted (retains the active stage and next action)
```
