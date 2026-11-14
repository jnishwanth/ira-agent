# IRA: Autonomous Parallel Wave Orchestrator — Full Implementation Specification

Build **IRA**, a TypeScript/Node.js CLI tool in `~/agent/ira` that orchestrates parallel waves of local LLM agents (`pi` CLI backed by a local Splash server) to execute deep research, complex reasoning, problem-solving, and task preparation around a single continuously updated deliverable (`output.md`).

---

## 1. Core Architectural Principles

1. **Deterministic Orchestrator, Bounded Stateless Agents:** Node.js owns the event loop, wall-clock budgets, concurrency, process lifecycles, macOS sleep locks, kernel sandboxing, and file persistence. Every `pi` invocation runs with `--mode json --no-session` as a stateless subprocess.
2. **Parallel Wave Execution (`Lead` -> `Worker Wave` -> `Lead`):**
   - There is no blind upfront DAG planning or separate Evaluator LLM call.
   - Each cycle (Wave) starts with a single **Lead turn** (`thinking: high`, no external tools) that reads the user objective, the current `output.md`, and the findings from the latest wave of Workers.
   - In a single turn, the Lead updates `output.md` and emits a JSON control block specifying either `status: "done"` or the next wave of independent **Worker tasks** (`nextWave: [...]`).
   - All Worker tasks in a wave are spawned **concurrently** (`Promise.all`, optionally bounded by `--concurrency`) to maximize Splash continuous batching and overlap network/disk I/O.
3. **Always-Live Single Deliverable (`output.md`):**
   - `output.md` at the root of the run directory is the **only human-facing file**.
   - It is written after Wave 0 (initial problem framing) and updated atomically after every wave. If the user interrupts the run (`Ctrl+C`) after 2 minutes or 6 hours, a coherent, up-to-date `output.md` is already on disk.
4. **Deterministically Captured Worker Output:**
   - Workers do not need to call the `write` tool to record their findings. Node captures each Worker's final assistant markdown text from the `pi --mode json` stdout stream and writes it directly to `.state/waves/wave-NN/<task-id>.md`.
5. **macOS Kernel Sandboxing (`sandbox-exec`) & Wake Lock (`caffeinate`):**
   - All Worker `pi` processes run inside `/usr/bin/sandbox-exec` to prevent indirect prompt injection (from scraped web pages or untrusted files) from mutating the host filesystem or reading sensitive credentials.
   - `caffeinate -i -s -w <process.pid>` ties the system wake lock directly to the Node.js PID so the lock is released automatically by the macOS kernel even if Node is `SIGKILL`ed.

---

## 2. System Flow

```text
                       ┌────────────────────────────────────┐
                       │ ira "<objective>" [-c ./docs]      │
                       └─────────────────┬──────────────────┘
                                         │
                                         ▼
                       ┌────────────────────────────────────┐
                       │ 1. Init Run Dir & .state/          │
                       │ 2. Build .state/context-index.json │
                       │ 3. Generate .state/seatbelt.sb     │
                       │ 4. Spawn caffeinate -i -s -w <pid> │
                       └─────────────────┬──────────────────┘
                                         │
              ┌──────────────────────────┴──────────────────────────┐
              ▼                                                     │
   ┌────────────────────────────────────┐                           │
   │ LEAD TURN (thinking: high)         │◄──────────────────────┐   │
   │ Input via stdin:                   │                       │   │
   │  - Objective & Context Index       │                       │   │
   │  - Current `output.md`             │                       │   │
   │  - Latest Wave findings (*.md)     │                       │   │
   │  - Visited URL / Query Ledger      │                       │   │
   │ Output:                            │                       │   │
   │  - <control> JSON (nextWave|done)  │                       │   │
   │  - <document> Markdown -> output.md│                       │   │
   └──────────────────┬─────────────────┘                       │   │
                      │                                         │   │
                      ▼                                         │   │
   ┌────────────────────────────────────┐  Yes                  │   │
   │ status == "done" OR wave/time cap? ├───────────────────────┼───┼──┐
   └──────────────────┬─────────────────┘                       │   │  │
                      │ No (Dispatch Wave N concurrently)       │   │  │
                      ▼                                         │   │  │
   ┌─────────────────────────────────────────────────────────┐  │   │  │
   │ PARALLEL WORKER WAVE (`Promise.all` via `sandbox-exec`) │  │   │  │
   │ ┌───────────────┐  ┌───────────────┐  ┌───────────────┐ │  │   │  │
   │ │ Worker 1      │  │ Worker 2      │  │ Worker K      │ │  │   │  │
   │ │ (think: med)  │  │ (think: med)  │  │ (think: med)  │ │  │   │  │
   │ └───────┬───────┘  └───────┬───────┘  └───────┬───────┘ │  │   │  │
   └─────────┼──────────────────┼──────────────────┼─────────┘  │   │  │
             └──────────────────┼──────────────────┘            │   │  │
                                │ Node captures JSONL stream,   │   │  │
                                │ updates URL/query ledger, &   │   │  │
                                │ writes .state/waves/wave-N/   │   │  │
                                └───────────────────────────────┘   │  │
                                                                    ▼  ▼
                                                       ┌────────────────────┐
                                                       │ Print `output.md`  │
                                                       │ path & exit 0      │
                                                       └────────────────────┘
```

---

## 3. Repository & Run Directory Structure

### 3.1 Project Layout (`~/agent/ira`)
```text
~/agent/ira/
├── package.json
├── tsconfig.json
├── bin/
│   └── ira.ts                # CLI entrypoint (#!/usr/bin/env node)
└── src/
    ├── cli.ts                # Argument parsing (Commander), signal hooks, live terminal UI
    ├── types.ts              # Shared TypeScript interfaces
    ├── orchestrator.ts       # Main wave loop, deadline math, concurrency runner
    ├── pi-runner.ts          # Subprocess spawner for `pi --mode json --no-session`
    ├── sandbox.ts            # macOS `sandbox-exec` profile generator & wrapper
    ├── sleep.ts              # `caffeinate -i -s -w <pid>` manager
    ├── context.ts            # Indexer for `-c / --context` files and directories
    ├── state.ts              # Atomic file persistence, snapshots, ledger, & `--resume`
    └── prompts/
        ├── lead.ts           # Lead prompt builder + `<control>` / `<document>` parser
        └── worker.ts         # Scoped Worker prompt builder
```

### 3.2 Run Workspace Layout (`./runs/<YYYY-MM-DD-HHmm>-<slug>/`)
```text
runs/2026-11-11-0415-topic-slug/
├── output.md                 # THE ONLY HUMAN FILE (Atomically updated every wave)
└── .state/
    ├── state.json            # Run metadata, current wave, status, token usage, config
    ├── context-index.json    # Indexed file paths, sizes, and Markdown headers from `-c`
    ├── ledger.json           # Deduplicated list of all executed search queries & fetched URLs
    ├── seatbelt.sb           # Generated macOS sandbox profile for this run
    ├── scratch/              # Writable scratch directory for workers when `--allow-bash` is set
    ├── snapshots/            # Backup of `output.md` after each wave (`output-wave-01.md`, etc.)
    ├── waves/
    │   ├── wave-01/
    │   │   ├── w1-t1.md      # Captured markdown output from Worker w1-t1
    │   │   └── w1-t2.md
    │   └── wave-02/
    └── ira.log               # Structured JSONL event log (timestamps, PIDs, tool calls, errors)
```

---

## 4. CLI Specification (`src/cli.ts`)

```bash
ira "<objective>" [options]
```

| Flag | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `<objective>` | `string` | *(Required unless `--resume`)* | Objective, research question, engineering decision, or agenda task |
| `-c, --context <paths...>` | `string[]` | `[]` | Local files or directories to index for worker reading (repeatable) |
| `--max-waves <n>` | `number` | `10` | Maximum number of Lead-Worker waves |
| `--max-time <duration>` | `string` | `4h` | Total wall-clock limit (`15m`, `2h`, `8h`). Reserves time for a final Lead synthesis pass before exiting |
| `--worker-timeout <dur>`| `string` | `10m` | Hard timeout per individual Worker subprocess |
| `--concurrency <n>` | `number` | `0` | Max concurrent Workers per wave (`0` = uncapped, run entire wave in parallel) |
| `--allow-bash` | `boolean` | `false` | Grant workers `bash,write,edit` inside the `sandbox-exec` seatbelt profile |
| `--resume <run-dir>` | `string` | *(none)* | Resume an interrupted or failed run directory from the last completed state |
| `--dir <path>` | `string` | `./runs/...` | Custom output directory path |
| `--model <name>` | `string` | *(default)* | Optional `--model` override passed through to `pi` |
| `--no-sleep-lock` | `boolean` | `false` | Disable `caffeinate` wake lock |

---

## 5. Detailed Component Specifications

### 5.1 Core Types (`src/types.ts`)

```typescript
export interface RunConfig {
  objective: string;
  contextPaths: string[];
  maxWaves: number;
  maxTimeMs: number;
  workerTimeoutMs: number;
  concurrency: number; // 0 = unlimited
  allowBash: boolean;
  runDir: string;
  model?: string;
  preventSleep: boolean;
}

export interface WorkerTask {
  id: string;          // e.g., "w1-t1"
  title: string;
  prompt: string;      // Self-contained instructions, search angles, or files/lines to inspect
}

export interface WorkerResult {
  taskId: string;
  title: string;
  status: 'completed' | 'timeout' | 'failed';
  markdown: string;
  queriesExecuted: string[];
  urlsFetched: string[];
  durationMs: number;
  tokens: { input: number; output: number };
  error?: string;
}

export interface LeadTurnOutput {
  status: 'continue' | 'done';
  waveSummary: string;
  nextWave: WorkerTask[];
  documentMarkdown: string;
}

export interface RunState {
  objective: string;
  status: 'running' | 'completed' | 'interrupted' | 'failed';
  startedAt: string;
  updatedAt: string;
  elapsedMs: number;
  currentWave: number;
  pendingWaveTasks: WorkerTask[];
  completedWaves: number;
  totalTokens: { input: number; output: number };
  config: RunConfig;
}

export interface Ledger {
  queries: string[];
  urls: string[];
}

export interface ContextEntry {
  path: string;
  sizeBytes: number;
  lineCount: number;
  headings: Array<{ line: number; text: string }>;
}
```

### 5.2 Sleep Lock Manager (`src/sleep.ts`)
- When `preventSleep` is true on macOS (`process.platform === 'darwin'`), spawn:
  ```typescript
  spawn('/usr/bin/caffeinate', ['-i', '-s', '-w', String(process.pid)], {
    stdio: 'ignore',
    detached: true,
  }).unref();
  ```
- Do **not** pass `-d` (which keeps the display screen illuminated).
- Because `-w <process.pid>` is used, `caffeinate` automatically exits the moment the Node process terminates for any reason (including `SIGKILL`). Also provide an explicit `stopSleepLock()` method for clean exits.

### 5.3 macOS Kernel Sandbox (`src/sandbox.ts`)
Generate `.state/seatbelt.sb` at run initialization using absolute resolved paths (`fs.realpathSync`):

```scheme
(version 1)
(allow default)

;; Block reading sensitive credential directories
(deny file-read*
  (subpath "<HOME>/.ssh")
  (subpath "<HOME>/.aws")
  (subpath "<HOME>/.gnupg")
  (subpath "<HOME>/.kube"))

;; Block writing to the user's home directory by default
(deny file-write*
  (subpath "<HOME>"))

;; Allow writing to scratch workspace, pi runtime state (if needed), and system temp dirs
(allow file-write*
  (subpath "<REALPATH_RUN_DIR>/.state/scratch")
  (subpath "<HOME>/.pi")
  (subpath "/tmp")
  (subpath "/private/tmp")
  (subpath "/private/var/folders")
  (literal "/dev/null")
  (literal "/dev/zero")
  (literal "/dev/tty"))
```
- Note: Do **not** block reading `<HOME>/.config` or `<HOME>/.pi` so `pi` can load its Splash model configuration.
- Expose a helper `buildPiCommand(args: string[], seatbeltPath: string, useSandbox: boolean)` that wraps `pi` in `/usr/bin/sandbox-exec -f <seatbeltPath> pi ...` on macOS.

### 5.4 Context Indexer (`src/context.ts`)
- Accepts `-c / --context` paths (files or directories).
- Recursively walks directories (ignoring `.git`, `node_modules`, `.state`, `dist`, binary files, and files `> 2MB`).
- For each text/code/markdown file, records absolute path, byte size, total line count, and extracts up to 40 structural headers (Markdown `#` lines or top-level function/class signatures with their line numbers).
- Writes `.state/context-index.json` and formats a compact text manifest (`< 1,500 tokens`) for inclusion in Lead and Worker prompts so Workers can use `read` with targeted paths/offsets instead of stuffing entire files into prompts.

### 5.5 Subprocess Driver (`src/pi-runner.ts`)
Spawns `pi` in non-interactive JSON streaming mode and feeds the prompt via **stdin** (to avoid CLI argument length and shell escaping bugs on large prompts):

```bash
pi --mode json --no-session --thinking <low|medium|high> --tools <tools_csv> [--model <model>]
```
- **Tool sets:**
  - **Lead Turn:** `--thinking high` and `--tools ""` (or no tools flag / read-only disabled so the Lead focuses purely on synthesis and wave planning from provided context).
  - **Worker Turn (default):** `--thinking medium --tools web_search,web_fetch,read`
  - **Worker Turn (`--allow-bash`):** `--thinking medium --tools web_search,web_fetch,read,write,edit,bash` with `cwd` set to `<run-dir>/.state/scratch`.
- **Process Group Management & Timeouts:**
  - Spawn with `detached: true` so each `pi` instance is the leader of its own process group.
  - Maintain a `Set<ChildProcess>` of active children. On `SIGINT`/`SIGTERM` or per-worker timeout, kill the entire process group via `process.kill(-child.pid, 'SIGKILL')`.
- **JSONL Stream Parsing (`readline` over `child.stdout`):**
  - Parse each line as JSON (ignoring non-JSON diagnostic lines).
  - Accumulate the assistant's text response from `message_update` / `turn_end` / `agent_end` events (handle both incremental text deltas and full assistant message snapshots emitted by `pi --mode json`).
  - Inspect tool invocation events (`tool_execution_start` / `tool_use` / `message_update` tool call blocks):
    - If tool name is `web_search`, extract the query string and append to `queriesExecuted`.
    - If tool name is `web_fetch`, extract the URL string and append to `urlsFetched`.
    - Emit live callback `onStatusUpdate(taskId, phaseOrToolName)` for the terminal UI.
  - Extract token usage stats when provided in `turn_end` or `agent_end`.
- **Fail-Fast on Splash Daemon Failure:**
  - If `pi` exits non-zero and `stderr` or JSONL error event indicates `ECONNREFUSED`, `fetch failed`, `Splash`, or `502/503` connection error from the local model server, throw a `FatalModelServerError`. The orchestrator must immediately abort all active workers, persist current state to `.state/state.json`, and exit non-zero with a clear diagnostic message.

### 5.6 Lead Prompt & Two-Block Parser (`src/prompts/lead.ts`)
To prevent JSON-escaping failures on long Markdown documents, the Lead outputs two XML-delimited top-level blocks: `<control>` and `<document>`.

#### Lead Prompt Contract:
Provide the Lead with:
1. `<objective>`: The user's goal.
2. `<context_index>`: Compact index of local `-c` files.
3. `<ledger>`: Queries already searched and URLs already fetched (instruct Lead not to repeat them).
4. `<current_document>`: The current content of `output.md` (or `(Empty — Wave 0 initialization)`).
5. `<latest_wave_findings>`: The full markdown reports from the just-completed wave (`.state/waves/wave-NN/*.md`).
6. `<budget_status>`: Current wave `W / maxWaves`, elapsed time vs. `maxTime`, and whether `forceFinalSynthesis` is true.

Instruct the Lead to respond in **strictly** this format:

```xml
<control>
{
  "status": "continue",
  "waveSummary": "Brief summary of what was integrated and what gaps remain",
  "nextWave": [
    {
      "id": "w2-t1",
      "title": "Short task title",
      "prompt": "Detailed, self-contained instructions for this worker: exact questions to answer, search queries or local file paths/line ranges to inspect, and what to verify."
    }
  ]
}
</control>

<document>
# Complete Updated Deliverable (`output.md`)
Write the full, self-contained Markdown document here.
</document>
```

#### Rules Enforced in the Lead System Prompt & Parser:
- **Wave 0 Behavior:** On Wave 0, write the initial structural draft of `<document>` framing the problem, hypotheses, and sections to be populated, and dispatch 2–6 parallel tasks in `nextWave` to gather evidence, inspect `-c` files, or stress-test competing approaches.
- **Dialectical & Investigative Depth:** For engineering, architectural, or reasoning problems, spawn parallel workers with opposing mandates (e.g., Worker A steelmans/benchmarks Option X; Worker B hunts for failure modes, hidden costs, and edge cases of Option X). For research, require primary sources, benchmarks, and exact citations.
- **Anti-Truncation Rule:** The Lead must **never** use placeholders like `[rest of document unchanged]` or `... omitted ...` inside `<document>`. `<document>` replaces `output.md` in full.
- **Parser Resilience (`parseLeadOutput`):**
  - Extract `<control>([\s\S]*?)<\/control>` and strip any optional ` ```json ` fences before `JSON.parse()`.
  - Extract `<document>([\s\S]*?)<\/document>` (if the closing `</document>` tag is missing due to token ceiling, capture to end-of-string and log a warning).
  - **Shrinkage Guard:** If `current_document` had `> 1,000` characters and the newly extracted `<document>` is `< 50%` of its character length or matches `/\[(unchanged|omitted|rest of document)/i`, keep the previous `output.md` safe in `.state/snapshots/` and append the new output as a section rather than destructively wiping prior work.
  - **Atomic Write:** Always write `output.md.tmp` first and `fs.renameSync` to `output.md` so `output.md` is never corrupted or half-written if `Ctrl+C` happens mid-write.

### 5.7 Worker Prompt Contract (`src/prompts/worker.ts`)
Keep Worker input prompts small (`< 4,000 tokens`) so the model has maximum headroom for tool calls (`web_search`, `web_fetch`, `read`):
- Include:
  1. Overall run objective (for context).
  2. The Worker's specific `task.title` and `task.prompt`.
  3. The compact `<context_index>` (so it knows what local files exist).
  4. The `<ledger>` of already-fetched URLs and queries (so it avoids redundant fetches).
  5. Explicit tool-budget rules:
     - Prefer targeted `read` calls with line ranges on large local files.
     - Do not fetch more than 4–5 full web pages in a single worker turn to keep total context under 16k tokens.
     - Output a comprehensive, densely cited Markdown report directly in the final response. Do **not** wrap the final response in JSON.

### 5.8 Orchestration Loop & `--resume` (`src/orchestrator.ts`)
1. **Initialization / Resume:**
   - If `--resume <run-dir>` is provided, load `.state/state.json`, `.state/ledger.json`, `.state/context-index.json`, and existing `output.md`.
   - If `state.pendingWaveTasks` is non-empty (meaning the previous run was interrupted mid-wave), check `.state/waves/wave-NN/` for already-completed task `.md` files in that wave, and only re-run the unfinished tasks in that wave before advancing to the next Lead turn.
2. **Deadline & Budget Math:**
   - Reserve **2 minutes** prior to `--max-time` for the final Lead synthesis turn.
   - Calculate `remainingTimeMs` before launching a Worker Wave. Set the wave's timeout to `Math.min(config.workerTimeoutMs, remainingTimeMs - 120_000)`.
   - When `currentWave >= config.maxWaves` or `remainingTimeMs <= 120_000`, run the Lead turn with `forceFinalSynthesis = true` (instructing the Lead to set `"status": "done"`, `nextWave: []`, and produce the final polished `output.md`).
3. **Parallel Wave Execution:**
   - If `config.concurrency === 0`, run all tasks in `nextWave` simultaneously via `Promise.all`.
   - If `config.concurrency > 0`, use a lightweight promise pool limiting active `pi` subprocesses to `config.concurrency`.
   - As each Worker completes:
     - Save `.state/waves/wave-NN/<task.id>.md`.
     - Merge `queriesExecuted` and `urlsFetched` into `.state/ledger.json`.
     - Update `.state/state.json`.
   - If an individual Worker times out or fails (with a non-fatal error), record a failure stub in `.state/waves/wave-NN/<task.id>.md` (`Status: TIMEOUT/FAILED`) so the Lead knows that branch failed and can either work around it or re-dispatch a narrower query.

---

## 6. Implementation Milestones & Verification Plan

Execute these milestones in order, verifying each step before moving to the next:

### Milestone 1: Project Setup, Process Driver, Sandbox & Live Splash Smoke Test
1. Initialize `~/agent/ira` with `package.json` (`type: "module"`, TypeScript, `commander`, `tsx`, `@types/node`), `tsconfig.json`, and build scripts.
2. Implement `src/types.ts`, `src/sleep.ts`, `src/sandbox.ts`, and `src/pi-runner.ts`.
3. **Live Verification:**
   - Inspect `pi --help` to confirm exact CLI flag syntax for `--mode json`, `--no-session`, `--thinking`, and `--tools`.
   - Run a live smoke test script that spawns **2 parallel `pi` workers** under `sandbox-exec` against the local Splash model, verifies JSONL stream parsing, extracts assistant markdown text and tool call metadata, and confirms that attempting to write outside `.state/scratch` is blocked by the sandbox while `pi` startup succeeds cleanly.

### Milestone 2: State Engine, Context Indexer & Prompts
1. Implement `src/context.ts` (`buildContextIndex` and manifest formatter).
2. Implement `src/state.ts` (run directory creation, atomic `output.md` writes with `.state/snapshots/`, `state.json`, `ledger.json`, and `ira.log` JSONL logger).
3. Implement `src/prompts/lead.ts` (including `parseLeadOutput` with code-fence stripping and shrinkage guard) and `src/prompts/worker.ts`.
4. **Verification:** Unit-test `parseLeadOutput` against malformed `<control>` JSON, markdown code fences inside `<control>`, and truncated `<document>` outputs.

### Milestone 3: Wave Orchestrator & CLI Interface
1. Implement `src/orchestrator.ts` (Wave 0 -> Parallel Worker Wave -> Lead loop, concurrency limiter, deadline math, and `--resume` recovery).
2. Implement `src/cli.ts` and `bin/ira.ts` with clean live terminal progress output showing current wave, per-worker status (`[w1-t1: web_search] [w1-t2: done]`), elapsed time, cumulative tokens, and clean `SIGINT`/`SIGTERM` process-group teardown.
3. Link the binary (`npm run build && npm link` or wrapper script) so `ira` is runnable from the terminal.

### Milestone 4: End-to-End Integration Test
1. Run an end-to-end 2-wave test (`ira "Compare speculative decoding vs medusa heads for local GGUF inference on Apple Silicon" --max-waves 2 -c ./package.json`).
2. Verify that:
   - `caffeinate` is active during the run and exits immediately when the run ends.
   - Wave 0 creates the initial `output.md` and dispatches parallel Wave 1 workers.
   - All Wave 1 workers run concurrently and save their markdown findings to `.state/waves/wave-01/`.
   - The final Lead turn updates `output.md` with synthesized findings and exits `0`.