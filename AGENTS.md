# AGENTS.md

IRA is a general-purpose, long-running, unattended agent. A planner keeps a task board filled; K parallel workers (pi SDK sessions against a local Splash model) execute tasks in isolated git worktrees; accepted work is committed to a run branch; the run ends with a verified `RUN_REPORT.md`. TypeScript, Node ESM, macOS-first (Seatbelt sandbox, `caffeinate`).

## Commands

- `npm test`: all unit tests (`node:test` via tsx). No model or network needed. Must stay green.
- `node --import tsx --test test/loop.test.ts`: one test file.
- `npm run typecheck`: `tsc --noEmit` over `src/`, `bin/`, `test/`.
- `npm run build`: compiles `src/` and `bin/` to `dist/`.
- `npm start -- "<objective>" [--repo P] [--max-time 2h] [--check "npm test"] [--foreground] [--allow-no-search]`: a real run. Needs a Splash server (`/ready`), pi configured in `~/.pi/agent`, and web search that answers (or `--allow-no-search`).
- `npm start -- stats [run...] [--json]`: per-run numbers (model busy time, net tok/s per number of requests in flight, thinking share and per-turn thinking against each role's budget (does the engine enforce the cap), tool errors by kind, web pages by outcome, the setup each daemon ran with), one column per run. `--tasks` gives one row per task attempt (start, duration, outcome and failure kind, verdict, tokens, largest write, lost saves). Reads logs only; no model needed. Use it to judge any change against a live run.
- `test/live/*.ts` (`npm run spike:session`, `spike:sandbox`, ...) are manual spikes and benchmarks against the real model. They are not part of `npm test`. Never make unit tests depend on them.

## Layout

- `bin/ira.ts`: entry point, calls `runCli`.
- `src/cli.ts`: commander CLI (start, `status`, `log -f`, `stop [--now]`, `report`, `stats`). Start makes the run, runs pre-flight in the TTY, writes the Seatbelt profile, and spawns the sandboxed `__daemon`.
- `src/daemon.ts`: the unattended process. Wires the real pi session factory into the `Orchestrator`.
- `src/loop.ts`: the `Orchestrator`. Work phase, planner scheduling, endgame, `settle()` (gate → verifier → commit → rebase/ff-merge, or retry/fail), final verification, red team, wrap-up.
- `src/board.ts`: the task board. **Pure data and rules, no I/O.** Owns scheduling (`runnable`, `touches` overlap, deps) and the attempt accounting.
- `src/workspace.ts`: all git operations (run branch, per-task worktrees, patches, serialized `integrate`).
- `src/verify.ts`: deterministic gate (files changed, check command; baseline-aware run-level check).
- `src/run.ts`: `RunMeta`, `RunStore`, run-directory paths. `src/config.ts` holds defaults, deep-merges `~/.ira/config.json`, validates, and resolves the model from pi's settings.
- `src/journal.ts` writes the event log, journal and assumptions, and renders the report. `src/evidence.ts` keeps web search/fetch counts (searches by how each query turned out, counted when it comes back) and knows when search is failing; `src/websearch.ts` checks that search works (CLI and daemon), reads query outcomes from web_search results of any age, and fingerprints the web extension. `src/traces.ts` scans the main deliverable for traces of the run (task ids, notes about the work, pointers to working files, no answer up front), shown to the final verifier and in RUN_REPORT.md. `src/preflight.ts` runs the interactive plan approval. `src/stats.ts` derives `ira stats` at read time from pi's session JSONL and `events.jsonl`; IRA records facts (each session's role in a `session` event; each daemon's thinking settings, model and server (engine, version, context window) on `daemon_start`), never computed metrics. The loop also reads it at the end of a run: `citationGaps` (cited URLs no `web_fetch` opened, shown to the final verifier) and `healthLines` (RUN_REPORT.md's run-health lines), both failing open.
- `src/sandbox.ts`: Seatbelt profile. `src/server.ts`: Splash health and waiting. `src/sleep.ts`: wake lock.
- `src/agent/`: `session.ts` builds pi sessions per role, `factory.ts` sets per-role tool allowlists, `tools.ts` defines IRA's custom tools (finish_task, planner tools, verdict, report_dod, report_findings, ask_user, propose_plan), `run-agent.ts` enforces budgets (steer, abort, finalize), `guard.ts` is the tool-call firewall (`bash.ts` reads bash commands for it, the save hold and stats: heredoc bodies, write targets), `pdf.ts` is the `read_pdf` tool (macOS PDFKit), `prompts.ts` holds the role prompts and prompt builders.
- `test/helpers/`: `FakeAgent` and `makeHarness` (scripted planner, worker, verifier, final verifier and red team against real git in a tmp dir).
- `legacy/`: the v0 wave orchestrator, kept for reference only. Excluded from tsconfig. Don't edit it or import from it.

Runtime state lives outside the repo in `$IRA_HOME` (default `~/.ira`): `config.json` and `runs/<id>/` (`ws/` is the run branch, `wt/<task>/` the task worktrees, `.ira/` holds run.json, board.json, events.jsonl, journal.md, sessions, attempt patches, `pages/` (every web page the run read, whole), and the STOP flag). `RUN_REPORT.md` sits in `runs/<id>/`.

## Invariants (don't break these)

- **All model access goes through `SessionFactory` / `AgentLike`.** The loop never imports pi directly. That's what lets the tests run on `FakeAgent`. New behavior in the loop gets a harness test, not a live test.
- **Prefix-cache stability (Splash).** Prompts are laid out as `[static role system prompt][per-run context][per-task section]`. The first two must be byte-identical for every session of a role in a run, so no timestamps, task data or counters go in `*_SYSTEM` or `renderRunContext`. (One opt-in exception: the `plannerTopupThinking` experiment gives planner top-ups their own thinking level, which the Qwen3.8 template writes into the system prompt, so top-ups share a second prefix.) The tool list of a session never changes mid-session: budget finalization blocks tools through the guard (`finalizing`) instead of removing them.
- **Tool guidance comes from the tools.** `withToolNotes` appends each enabled tool's own `promptGuidelines`. Role prompts carry only IRA policy. Don't restate tool usage there.
- **Never lose work.** Failed or stopped attempts save a patch (`savePatch`, everything since the task branch left the run branch, committed or not) and retries carry it forward. A save never overwrites an earlier one under the same attempt number (requeues, free conflict retries and resumes reuse it): the old one is kept as `<id>-a<n>.<k>.patch`. A worktree left by a crash or a dead daemon is saved before it is replaced (`saveStale`; if git cannot read it, its files are copied). Aborts are held while a `write`/`edit`, the session's result tool or one of the planner's board edits (`PLANNER_BOARD_TOOLS`) is in flight (`saveGraceMs`), in the finalize step too; for workers also a bash heredoc write (`holdBash`; a running one at most `BASH_WRITE_HOLD_MS`), and the endgame's drop of a planner waits for its board edit (`dropSignal`). A hard timeout never coincides with a budget: the budget ends first so the finalize step can collect the result (the wrap-up final verifier gets a graceful stop of `finalizeGraceMs`; `splitFinalVerify`), and its window's end waits for a `report_dod` in flight (`heldStop`), up to `finalVerifyMarginMs` but never into the last half of that margin before the deadline (`verdictHoldMs`); `ira stop --now` does not wait. Work that passes the gate without a `finish_task` is kept as `partial`. A late verifier rejection (or one of a task the endgame told to finish) keeps the work as partial instead of retrying. A session error on the last attempt still goes through the gate.
- **Infrastructure failures aren't the task's fault.** Server down or a stop → `requeue`, with no attempt consumed. The first two merge conflicts are free retries; when no retry can come any more (the run is stopping, too little time is left, or the endgame told the task to finish), the conflict is settled instead (`Workspace.integrate` with a `ConflictRule`): the task keeps its declared files if its work was accepted, the branch keeps the others, the gate runs again on what is left, and the whole attempt stays in its patch. The verifier, final verifier and red team **fail open** on errors, but a final check the server outage cut short is not a pass: the run waits for the server and checks again (up to 3 times).
- **State writes are atomic** (`atomicWriteJson`/`atomicWriteString`). Persist the board after every mutation (`persistBoard`). The daemon must be resumable from `run.json` + `board.json` (`recoverInterrupted`).
- **Git** goes only through `git()` in `workspace.ts` (fixed identity, no hooks, no prompts). Integration into the run branch is serialized by the `Mutex`. In `--repo` mode the user's checkout is never touched; IRA works on its own `ira/<slug>` branch and worktree.
- **Safety layers stay intact.** `guard.ts` (bash deny regexes, writes confined to the task worktree and temp dirs, for bash redirects and `tee` too, best effort) plus the Seatbelt profile (credential stores unreadable, no writes under `$HOME` except the run dir and tool caches). Don't loosen them without being asked. Agents must never `git push`, publish, or use `sudo`.
- Role tool allowlists live in `factory.ts`. Only workers can edit files. The final verifier and red team can run commands in a disposable checkout but can't edit.

## Conventions

- ESM with `NodeNext`: relative imports use the `.js` suffix (`import { Board } from './board.js'`). Use `node:` builtins. `strict` is on.
- Style: 2-space indent, single quotes, semicolons. Long single-line expressions are normal here. Comments explain *why*, and often cite the live run that motivated a rule. Keep that habit for behavior that came from observed failures.
- Tests: `node:test` + `node:assert/strict`, one file per module in `test/`, tmp dirs via `fs.mkdtempSync`, cleaned up in `finally`. Tests use short timeouts (`tickMs`, `finalizeGraceMs: 100`), so keep them fast and deterministic.
- Defaults go in `DEFAULT_CONFIG` with a comment saying where the number came from. New config fields need a validation in `validateConfig` when a bad value would break a run.
- Prompt text is behavior: change it deliberately, keep it terse, and expect a live run to be the real test.
- `@earendil-works/pi-coding-agent` is pinned to an exact version (1.5.2). Its API is used directly in `src/agent/session.ts` and `test/live/`. The web extension (`web_search`/`web_fetch`) lives outside this repo in `~/.pi/agent/extensions/web` (not in git: back it up before editing, never edit it while a run is live; each daemon records its fingerprint). Say so when a change depends on it.

## Commits

Imperative subject describing the behavior change. The body explains the problem (often with numbers from a live run), the fix, and the test count. Run `npm test` (and `npm run typecheck`) before committing. Don't commit untracked personal files in the working tree (e.g. `electrical-diagram/`, anything git-ignored), `dist/` or runs.
