# IRA: Project Milestones & Execution Tracking

Source of Truth: [ira_architectural_specification.md](./ira_architectural_specification.md)

---

## Milestone Summary Status

| Milestone | Title | Status | Completion Date |
| :--- | :--- | :--- | :--- |
| **Milestone 1** | Project Setup, Process Driver, Sandbox & Live Splash Smoke Test | **Completed** | 2026-11-11 |
| **Milestone 2** | State Engine, Context Indexer & Prompts | **Completed** | 2026-11-11 |
| **Milestone 3** | Wave Orchestrator & CLI Interface | **Completed** | 2026-11-11 |
| **Milestone 4** | End-to-End Live Integration Test & Global CLI Linking | **Completed** | 2026-11-11 |
| **Milestone 5** | Detachable Background Mode, Interactive TUI, Telemetry Engine & Wave Speed Optimizations | **Completed** | 2026-11-12 |

---

## Detailed Milestones

### Milestone 1: Project Setup, Process Driver, Sandbox & Live Splash Smoke Test
- [x] Initialize `~/agent/ira` with `package.json` (`type: "module"`, TypeScript, `commander`, `tsx`, `@types/node`), `tsconfig.json`, and build scripts.
- [x] Implement `src/types.ts`: Core data structures (`RunConfig`, `WorkerTask`, `WorkerResult`, `LeadTurnOutput`, `RunState`, `Ledger`, `ContextEntry`, `PiRunOptions`, `PiOutput`, `FatalModelServerError`).
- [x] Implement `src/sleep.ts`: `caffeinate -i -s -w <pid>` wake-lock management with clean process lifecycle.
- [x] Implement `src/sandbox.ts`: Pre-create `.state/scratch` before `fs.realpathSync`, generate macOS Seatbelt `.state/seatbelt.sb`, and wrap `pi` with `/usr/bin/sandbox-exec`.
- [x] Implement `src/pi-runner.ts`:
  - Spawn `pi --mode json --no-session -p` with prompt delivered via stdin.
  - Process group management with `detached: true` and `process.kill(-pid, 'SIGKILL')`.
  - JSONL stream parsing tracking message turns without mixing deltas with snapshots.
  - Deduplicate consecutive identical `onStatusUpdate` emissions.
  - Extract strictly the final assistant turn's markdown (stripping raw `<think>...</think>` tags).
  - Track `web_search` and `web_fetch` queries/URLs into ledger metadata.
  - Fail-fast `FatalModelServerError` handling on Splash daemon disconnect.
- [x] Live Verification (`test/smoke.ts`):
  - Worker 1: reasoning prompt (`--thinking low --tools ""`).
  - Worker 2: multi-turn prompt (`--tools read`) reading `package.json` and reporting dependencies.
  - Parallel execution via `Promise.all` under macOS `sandbox-exec` against local Splash model.
  - Verified Seatbelt write restrictions (`Operation not permitted` outside allowed dirs).
  - Sleep lock lifecycle verification.

---

### Milestone 2: State Engine, Context Indexer & Prompts
- [x] Implement `src/context.ts`:
  - Recursive directory walking (ignoring `.git`, `node_modules`, `.state`, `dist`, binary, `>2MB`).
  - Extract line counts, byte sizes, and up to 40 structural headings/signatures with line numbers per file.
  - Build `.state/context-index.json` and compact token-capped manifest (`~1,500` tokens).
- [x] Implement `src/state.ts` (`StateManager`):
  - Run directory creation (`./runs/<YYYY-MM-DD-HHmm>-<slug>/`) with subdirectories (`waves/`, `snapshots/`, `scratch/`).
  - Atomic `output.md` updates (`.tmp` write + `fs.renameSync`) with `.state/snapshots/output-wave-NN.md` backups.
  - Persistent `.state/state.json` and `.state/ledger.json` management.
  - Compute `elapsedMs = priorElapsedMs + (Date.now() - currentSessionStartMs)` for `--resume` across hours/days.
  - Ledger deduplication: case-insensitive queries; URL normalization preserving query params while stripping hashes and trailing slashes.
  - Structured JSONL event logging to `.state/ira.log`.
- [x] Implement `src/prompts/lead.ts`:
  - Lead prompt builder injecting objective, context index, capped ledger, current doc, wave findings, budget.
  - Resilient `parseLeadOutput` extracting `<control>` and `<document>`:
    - Code fence stripping (` ```json `) inside `<control>`.
    - Fallback sanitization for missing worker task IDs and titles.
    - Search for `<document>` after `</control>` and slice to last `</document>` index or EOF.
    - Fallback to extracting markdown after `</control>` if model omits opening `<document>` tag.
    - Anti-shrinkage guard (`< 50%` preservation fallback) and laziness guard (`[rest of document unchanged]`).
- [x] Implement `src/prompts/worker.ts`:
  - Scoped worker prompt builder (< 4,000 tokens) with task details, context manifest, capped ledger, and tool budget rules.
- [x] Comprehensive Automated Verification (`test/milestone2.test.ts`):
  - Unit tests for context indexing and manifest capping.
  - State manager atomic writes, snapshots, and resume loading.
  - All prompt and parser edge cases (code fences, missing tags, shrinkage/laziness guards).

---

### Milestone 3: Wave Orchestrator & CLI Interface
- [x] Implement `src/orchestrator.ts`:
  - Unified state machine loop for Wave 0, Wave 1..N, and mid-wave/mid-Lead `--resume` recovery.
  - Proportional synthesis reserve: `reserveMs = Math.min(120_000, Math.floor(config.maxTimeMs * 0.25))` with minimum 30s worker timeout bounds.
  - Empty-wave auto-completion on `nextWave: []` with `status: "continue"`.
  - Lead turn retry guard (max 1 retry on parser/execution failures).
  - Minimum 180s timeout guarantee for Lead turns so high-thinking synthesis is never starved.
  - Hard budget override enforcing `status = 'done'` and `nextWave = []` when deadline or max waves reached.
  - Mid-wave `--resume` recovery skipping completed tasks while re-running `Status: TIMEOUT/FAILED` failure stubs.
  - Bounded concurrency pool (`--concurrency > 0`) or unbounded (`concurrency <= 0`).
  - Worker failure isolation writing markdown failure stubs, halting only on `FatalModelServerError`.
- [x] Implement `src/cli.ts` & `bin/ira.ts`:
  - Commander CLI parser with optional `[objective]` allowing `ira --resume <run-dir>`.
  - Human-friendly duration parser (`30s`, `15m`, `4h`, `1d`, numeric).
  - Live progress terminal UI showing wave badges, elapsed time, tokens, and active worker statuses.
  - Graceful signal handling (`SIGINT`/`SIGTERM`) cleaning up process groups, stopping wake locks, saving state as `interrupted`, printing resume command, and exiting `130`.
  - Executable permissions on `bin/ira.ts` and `dist/bin/ira.js` with shebang.
- [x] Comprehensive Automated Verification (`test/milestone3.test.ts`):
  - Verified duration parsing and formatting.
  - Verified proportional reserve math.
  - Verified bounded concurrency execution.
  - Verified empty-wave auto-completion and Lead retry guard.
  - Verified hard budget override.
  - Verified exact mid-wave `--resume` re-running failure stubs while skipping completed tasks.
  - Verified CLI help contract (`dist/bin/ira.js --help`).

---

### Milestone 4: End-to-End Integration Test & Global CLI Linking
- [x] Pre-flight model hardening:
  - Model tagless document fallback in `src/prompts/lead.ts`.
  - Lead turn subprocess timeout guarantee in `src/orchestrator.ts`.
  - Build script safeguard: `"build": "tsc && chmod +x dist/bin/ira.js"`.
- [x] Run full live multi-wave integration test against local Splash server (`npm run test:e2e`):
  ```bash
  ira "Compare speculative decoding vs Medusa heads for local GGUF inference on Apple Silicon, and inspect this project's package.json and src/types.ts to summarize how IRA orchestrates waves" --max-waves 1 -c ./package.json ./src/types.ts
  ```
  - **Results**:
    - Exit code: 0
    - Total elapsed time: 1585.1s
    - Total tokens: Input: 61,162, Output: 38,842
    - Verified `output.md` generated with **44,137 characters** of synthesized research.
    - Verified all 3 Wave 1 worker findings captured in `.state/waves/wave-01/`.
    - Verified snapshots `output-wave-00.md` and `output-wave-01.md`.
    - Verified `context-index.json` indexed `package.json` and `src/types.ts`.
    - Verified no orphan `caffeinate` processes remained.
- [x] Global CLI linking:
  - Executed `npm link` creating symlink at `/opt/homebrew/bin/ira`.
  - Verified `ira --version` (0.1.0) and `ira --help` functional from any terminal directory.

---

### Milestone 5: Detachable Background Mode, Interactive TUI, Telemetry Engine & Wave Speed Optimizations
- [x] Implement Granular Step & Tool Telemetry (`src/types.ts`, `src/pi-runner.ts`, `src/state.ts`):
  - Added `StepTelemetry`, `RunTelemetry`, and `ToolCallRecord` types with optional telemetry fields in `PiOutput`.
  - Added tool execution duration tracking (`toolIoMs`), payload bytes, `llmComputeMs = Math.max(1, durationMs - toolIoMs)`.
  - Added Time-To-First-Token (`timeToFirstTokenMs`), visible output character estimation (`visibleOutputEst`), thinking ratio (`thinkRatio`), and generation speed (`tokPerSec`).
  - Added real-time telemetry streaming callback `onTelemetryUpdate` to `PiRunOptions`.
  - Added atomic `.state/telemetry.json` persistence and append-only `.state/events.jsonl` streaming in `StateManager`.
- [x] Wave Speed & KV-Cache Optimizations (`src/prompts/lead.ts`, `src/prompts/worker.ts`, `src/orchestrator.ts`):
  - KV-Cache prefix alignment: placed `<objective>` and `<context_index>` at the exact byte-for-byte beginning of both Lead and Worker prompts.
  - Granular task effort: added `effort?: 'low' | 'medium' | 'high'` to `WorkerTask`, parsing in `parseLeadOutput`, mapping to thinking levels in `orchestrator.ts`.
  - Compaction & length budgets: Worker reports capped at < 1,000 words; Lead instructed on draft compaction (< 1,500 words on continue, preserving > 50% prior length) and early exit rule.
  - Parallelism cap: Lead prompt tuned to dispatch at most 3 workers per wave.
- [x] Zero-Dependency Interactive ANSI TUI (`src/tui.ts`):
  - Alternate screen buffer (`\x1b[?1049h`), raw mode keypress handling, and terminal cleanup on exit.
  - 4-Quadrant layout:
    - Top header: Run status, wave progress, elapsed time, input/output tokens, live speed (tok/s), overall think ratio.
    - Left column (Wave Pipeline): List of past and current steps (`lead-w0`, `w1-t1`, etc.) with status indicators and `↑`/`↓` selection.
    - Right column (Live Telemetry & Diagnostics): Selected step duration, compute vs tool I/O split, TTFT, think %, and tool call breakdown.
    - Bottom pane (Inspector): Live tool activity preview, recent tool events, and `[o]` toggle to inspect the live `output.md` draft.
  - Hotkeys: `q` / `Esc` (detach cleanly), `↑` / `k` (prev step), `↓` / `j` (next step), `o` (toggle doc preview), `Shift+K` (kill run).
  - Dynamic Terminal Resize Handling (`SIGWINCH`): listens to `process.stdout.on('resize')`, clears alternate screen buffer (`\x1b[2J\x1b[H`), and dynamically switches to a compact single-column layout when `columns < 95` to prevent pane resize corruption in tmux/zellij.
- [x] Detachable Background Mode & CLI Subcommands (`src/cli.ts`):
  - Pre-initialization of `.state/state.json`, `.state/telemetry.json`, `.state/context-index.json` before spawning daemon.
  - Background execution flags: `-d, --detach` and `--internal-daemon`.
  - True detachable foreground TTY mode: spawns detached daemon child and attaches foreground TUI client so pressing `q` returns cleanly to shell prompt.
  - Global Runs Directory Resolution: defaults base runs directory to `process.env.IRA_RUNS_DIR || '~/agent/ira/runs'` so `ira status`, `ira attach`, and `ira stop` operate seamlessly from any working directory on the system.
  - Subcommands:
    - `ira status` (aliases: `ps`, `list`) with `--dir` support and formatted table view.
    - `ira attach [run-dir]` (alias: `watch`) attaching TUI to active or completed run.
    - `ira stop [run-dir]` sending SIGTERM and reconciling status to `interrupted`.
  - Stale PID reconciliation: marks runs whose PID is dead (`ESRCH`) as `interrupted`.
  - Subcommand collision guard: prevents subcommands from being treated as objective argument.
- [x] Max-Accuracy / Uncapped Thinking Mode (`--yolo`):
  - Added `yolo: boolean` to `RunConfig`, `RunTelemetry`, and `RunSummary`.
  - Added CLI flag `--yolo` with auto-scaled defaults: `maxWaves = 5` (if not passed), `workerTimeoutMs = 25m` (if not passed), `allowBash = true`, and Lead synthesis timeout floor `Math.max(1_800_000, workerTimeoutMs * 2)`.
  - Forced `--thinking high` on Wave 0 Lead, all Worker turns (overriding `task.effort` to `'high'`), and all Wave 1+ Lead turns.
  - Deterministic 2-wave adversarial minimum code enforcement in `src/orchestrator.ts`: prevents premature exit on Wave 0 or 1 in `--yolo` mode, auto-populating an adversarial audit worker task (`w2-t1`) if `nextWave: []`.
  - Prompt injections strictly preserving KV-cache prefix:
    - `buildLeadPrompt`: intermediate draft cap raised to 4,000 words, final synthesis cap raised to 45,000 chars (~6,500 words), 4 workers per wave, and Adversarial Verification Mandate.
    - `buildWorkerPrompt`: report cap raised to 2,500 words, 8–10 web page fetch limit, and scratch/bash empirical verification instructions.
  - TUI top header badge `[⚡ YOLO: HIGH THINKING]` and `ira status` table badge `[⚡ YOLO]`.
  - Persisted `--yolo` and auto-scaled config in `.state/state.json` and forwarded to `--internal-daemon`.
- [x] Comprehensive Automated Verification (`test/milestone5.test.ts` & `npm run test:m5`):
  - Verified telemetry math (TTFT, compute vs I/O ms, think ratio, tok/s).
  - Verified telemetry and events persistence (`telemetry.json`, `events.jsonl`).
  - Verified 100% byte-for-byte KV-cache prompt prefix alignment across normal and `--yolo` modes.
  - Verified stale PID reconciliation (`ESRCH` -> `interrupted`).
  - Verified Commander subcommand routing and aliases (`status`, `ps`, `list`, `attach`, `stop`).
  - Verified detached daemon spawn and stop subcommand.
  - Verified TUI module integrity, resize event subscription, and ANSI-safe truncation.
  - Verified global runs directory resolution from arbitrary working directories (`/tmp`).
  - Verified `--yolo` auto-scaled defaults, prompt rules, and status badge display.
  - Verified deterministic 2-wave adversarial minimum enforcement and worker effort override to `'high'`.
  - Regression verified: `test:m2` and `test:m3` passed 100%.
