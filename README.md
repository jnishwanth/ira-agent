# IRA

A long-running, unattended agent for macOS. Give it an objective and a time budget: a planner keeps a task board filled, parallel workers (pi SDK sessions against a local model served by Splash) carry out the tasks in isolated git worktrees, accepted work is committed to a run branch, and the run ends with a verified `RUN_REPORT.md`.

## Requirements

- macOS (the daemon runs in a Seatbelt sandbox and holds a wake lock with `caffeinate`)
- Node.js 22 or later
- A local Splash server, and pi configured in `~/.pi/agent`
- A pi web extension providing `web_search` and `web_fetch`, or start runs with `--allow-no-search`

## Usage

```sh
npm install
npm test                                   # unit tests: no model or network needed

npm start -- "<objective>" --max-time 2h   # start a run in the background
npm start -- status                        # progress of the latest run
npm start -- log -f                        # follow its events
npm start -- stop                          # finish gracefully (--now to abort)
npm start -- report                        # print RUN_REPORT.md
npm start -- stats                         # per-run numbers from the logs
```

Useful options for a run: `--repo <path>` works on its own branch and worktree of an existing repo (your checkout is never touched), `--check "npm test"` must pass before work is accepted, `--workers <n>` sets parallelism, `--foreground` stays attached to the terminal.

Runtime state lives outside the repo in `$IRA_HOME` (default `~/.ira`).

## Layout

`src/` is the orchestrator, `test/` the unit tests (with `test/live/` holding manual spikes against the real model), and `legacy/` the v0 orchestrator, kept for reference. [AGENTS.md](AGENTS.md) has the module map, the invariants and the conventions.
