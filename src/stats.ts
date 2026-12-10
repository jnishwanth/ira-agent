/**
 * `ira stats`: numbers for one or more runs, derived at read time from the raw logs (pi's session JSONL and IRA's
 * events.jsonl). IRA records facts as they happen (which session has which role); it never stores computed metrics,
 * so a metric added here works on every run ever made.
 *
 * Why it exists: summing turn times across parallel sessions reported 3.5 h of "model time" for a run that lasted
 * 1.9 h, and counting web_fetch `isError` hid 10 of 64 failed pages. Pure functions + one I/O edge (collectRunStats).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Role } from './config.js';
import { formatDuration } from './fsutil.js';
import { BLOCK_REASONS } from './agent/guard.js';
import { bashWrites, fetchedUrls, heredocBody } from './agent/bash.js';
import { deliverablePath, mainDeliverable, mayTouch } from './board.js';
import type { KeptFailing, LateConflict } from './journal.js';
import { DOC_FILE, QUOTE_REPLY } from './quotes.js';
import { RunStore, isRunAlive, runPaths } from './run.js';
import { SEARCH_STATES, queryOutcomes, searchAnswered, searchTotal, type SearchCounts } from './websearch.js';

export const ERROR_KINDS = ['validation', 'blocked', 'aborted', 'no-match', 'timeout', 'exit', 'other'] as const;
/**
 * validation/blocked/no-match/timeout are tool-use problems; `aborted` is IRA stopping a call (budget, wrap-up); `exit`
 * (bash non-zero) is often the model doing its job (a failing test).
 */
export type ErrorKind = (typeof ERROR_KINDS)[number];

export const PAGE_OUTCOMES = ['ok', 'thin', 'not-found', 'blocked', 'server', 'no-response', 'other', 'unknown'] as const;
/** How a fetched page turned out. `unknown`: not ok, but the reason was not recorded (older web extension versions). */
export type PageOutcome = (typeof PAGE_OUTCOMES)[number];

export type StatsRole = Role | 'unknown';
/** Why a task attempt did not succeed (task_end with outcome retry/failed), from IRA's own reason prefixes. */
export const FAIL_KINDS = ['no-changes', 'check', 'verifier', 'merge-conflict', 'context-overflow', 'agent-error', 'other'] as const;
export type FailKind = (typeof FAIL_KINDS)[number];
/** Why the loop called the planner (planner_start's reason), in the order planReason checks them; then the endgame's call for a writer. */
export const PLAN_REASONS = ['first-plan', 'empty-board', 'failures', 'blocked', 'idle-slot', 'plan-ahead', 'endgame', 'other'] as const;
export type PlanReason = (typeof PLAN_REASONS)[number];
/**
 * How each of loop.ts's reason sentences starts (a failure streak's after its count). Anything else, such as a reason
 * added later, is `other`, so a new sentence never breaks stats; the tests check these against loop.ts.
 */
export const PLAN_REASON_STARTS: ReadonlyArray<readonly [PlanReason, string]> = [
  ['first-plan', 'No plan exists yet.'],
  ['empty-board', 'The board has no open tasks.'],
  ['failures', ' tasks in a row have failed.'],
  ['blocked', 'Tasks are blocked by failed dependencies:'],
  ['idle-slot', 'A worker slot is idle and little work is queued.'],
  ['plan-ahead', 'No queued task can start yet'],
  ['plan-ahead', 'Nothing is queued behind the running tasks:'],
  ['endgame', 'ENDGAME:'],
];
/** A tool call whose result is the session's work: aborting it loses that work (run-agent's save hold covers these). */
const SAVE_LIKE = new Set(['write', 'edit', 'finish_task', 'verdict', 'report_dod', 'report_findings', 'add_tasks', 'update_task', 'cancel_task', 'set_plan', 'declare_objective_complete']);
/** One write/edit call bigger than this outlasts a steer (the worker rule says "under about 10,000 characters"). */
export const BIG_WRITE_CHARS = 10_000;
/**
 * Above pi's 50 KB cap on its own tools' results (read/grep/bash land at 45-50k when cut), so only a result nothing cut
 * counts: an extension's, like run D's 3.2 MB web_fetch that overflowed the context window twice.
 */
export const BIG_RESULT_CHARS = 52_000;

export const ROLE_ORDER: StatsRole[] = ['preflight', 'planner', 'worker', 'verifier', 'finalverify', 'redteam', 'unknown'];

/** [start, end] in epoch ms. */
export type Interval = [number, number];
/** One assistant turn: when it ran (epoch ms) and how many tokens it generated. */
export interface Span {
  start: number;
  end: number;
  output: number;
}
/** One concurrency level: time with `k` requests in flight, and the output tokens produced meanwhile. */
export interface Level {
  k: number;
  ms: number;
  tokens: number;
}

/** What a daemon ran with, from its `daemon_start` event. Runs from before this was recorded have none. */
export interface RunSetup {
  thinking?: Partial<Record<Role, { level: string; budget: number }>>;
  /** Experiment switches that were on (config planAhead, plannerTopupThinking). */
  experiments?: { planAhead?: boolean; plannerTopupThinking?: { level: string; budget: number } };
  model?: { provider: string; id: string };
  /** Fingerprint of the web extension's code (websearch.webExtensionHash). */
  webExtension?: string;
  server?: { engine?: string; version?: string; contextLength?: number; efforts?: string[]; defaultEffort?: string };
  /** pi's thinkingLevelMap for the model, from the run's own agent/models.json (rewritten from pi's at each daemon start): the
   * effort each level was sent as. Absent when the file or the model's entry has none. */
  effortMap?: Record<string, string>;
}

/** The run's thinkingLevelMap for `model` (see RunSetup.effortMap). Fails open: stats never stop on a missing or bad file. */
export function effortMap(agentDir: string, model?: { provider: string; id: string }): Record<string, string> | undefined {
  if (!model) return undefined;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(agentDir, 'models.json'), 'utf8'));
    const map = cfg?.providers?.[model.provider]?.models?.find((m: any) => m?.id === model.id)?.thinkingLevelMap;
    return map && typeof map === 'object' && !Array.isArray(map) ? map : undefined;
  } catch {
    return undefined;
  }
}

export interface SessionStats {
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  /** Thinking tokens (counted inside `output`). Undefined when the provider never reported them: shown as n/a, not 0%. */
  reasoning?: number;
  thinkingLevel?: string;
  spans: Span[];
  toolCalls: number;
  errors: Record<ErrorKind, number>;
  /** Same tool, same arguments AND same result as an earlier call in the session: nothing new was learned. */
  wastedRepeats: number;
  pages: Record<PageOutcome, number>;
  /** web_search queries by how they turned out. */
  searches: SearchCounts;
  /** Why queries failed (error text → how many). */
  searchErrors: Record<string, number>;
  /** Pages read whose tables and formulas may be damaged: the web extension could not convert them and kept the scraper's text. */
  damagedPages: number;
  /** Time spent generating (sum of turn durations): output / genMs is the role's speed per turn. */
  genMs: number;
  /** Save-like calls (write/edit, result tools, board edits) whose result was "Operation aborted": work thrown away. */
  lostSaves: number;
  /** Output tokens of the messages that generated those calls. */
  lostTokens: number;
  /** Characters in the largest single write/edit call (all of an edit's newText). */
  largestWrite: number;
  /** write/edit calls over BIG_WRITE_CHARS. */
  bigWrites: number;
  /** Tool results over BIG_RESULT_CHARS. */
  bigResults: number;
  /** Requests the server refused because the prompt exceeded the context window. */
  contextOverflows: number;
  /** Pages opened successfully, by web_fetch or by curl/wget in bash (normalized URLs): what a citation can rest on. */
  openedUrls: string[];
  /** Of those, pages read with curl/wget in bash (bash.ts fetchedUrls). */
  curlPages: number;
  /** Tasks this session's add_tasks calls created (from their "Added: …" replies). */
  tasksAdded: number;
  /** Sources this session's add_tasks and update_task calls named from memory (leads.ts), from their replies. */
  memorySources: number;
  /** finish_task calls sent back once to fix quotes on no page the run read (quotes.ts), from their replies. */
  quoteReplies: number;
  /** Reasoning tokens of each assistant turn that reported them (the thinking budget applies per request). */
  turnThinking: number[];
}

export interface RoleStats extends Omit<
  SessionStats,
  'spans' | 'thinkingLevel' | 'openedUrls' | 'turnThinking'
> {
  sessions: number;
  thinkingLevels: string[];
  /** Most reasoning tokens in one turn. */
  maxTurnThinking: number;
  /**
   * Turns whose thinking reached the role's budget (≥ 95%) and turns well past it (> 110%: the engine did not enforce it),
   * out of the turns that reported reasoning. Set when the run recorded the budget.
   */
  thinkingCap?: { turns: number; atCap: number; overCap: number };
}

/**
 * How far the final verifier went, for the line under the report's headline. "6/6 verified" is the same model's word, and
 * over 16 research runs (Nov 23-26) it re-opened a median of 8.5 of the 61.5 pages the report cites.
 */
export interface CheckFacts {
  /** Pages the main deliverable cites, and how many of them a final check opened itself. */
  pages?: { path: string; cited: number; reopened: number };
  /** The run-level check command, the last time a final check ran it, and whether work merged since. */
  checkOk?: boolean;
  checkStale?: boolean;
  /** Work merged after the last verdict. */
  stale: boolean;
}

export interface RunStats {
  id: string;
  objective: string;
  status: string;
  /** daemon_start → run_end (now while running). Preflight is excluded: its waits are the user's time. */
  wallMs?: number;
  /** Time at least one model request was outstanding (union of turn intervals across all sessions). */
  busyMs: number;
  tasks: { done: number; retry: number; failed: number; requeued: number };
  total: RoleStats;
  roles: Partial<Record<StatsRole, RoleStats>>;
  /** Time and output per number of requests in flight (k = 1, 2, …): does more concurrency add throughput? */
  concurrency: Level[];
  /** Distinct pages opened, by web_fetch or curl: a page read in several parts, or by several sessions, is one. */
  pagesRead: number;
  /** The first daemon's setup. `setupChanged`: a resumed daemon ran with a different one. */
  setup?: RunSetup;
  setupChanged: boolean;
  /** First daemon start → first task start: how long planning kept the workers idle (run D: 18.3 min). */
  firstTaskMs?: number;
  /** Planner calls, their total time, how many ended on a budget instead of finishing, and the tasks it planned. */
  planner: { calls: number; ms: number; budgetEnded: number; tasks: number };
  /**
   * The same calls by why the loop made them, and how many of each changed nothing on the board (no set_plan, add,
   * update, cancel or declare went through). A run declares only from an empty-board call: the Dec 9 coding runs had
   * 13 and 15 idle-slot calls, 1 and 0 of them changed nothing, so the board never drained and they ran to the deadline.
   * Undefined when the run has no planner call (or no events).
   */
  plannerReasons?: Record<PlanReason, { calls: number; changedNothing: number }>;
  /** First daemon start → the first objective_declared; undefined if the run never declared. */
  declaredMs?: number;
  /** Failed task attempts (retry or failed) by reason. */
  failures: Record<FailKind, number>;
  /** Done-criteria as the run ended. */
  dod: { pass: number; fail: number; unknown: number };
  /** Final verification rounds, how many delivered a verdict, and how many were skipped for lack of time. */
  finalVerify: { rounds: number; verdicts: number; skipped: number };
  /** How far the final checks went (absent in a RunStats from before it was counted, a saved --json). */
  checked?: CheckFacts;
  conflicts?: LateConflict[];
  keptFailing?: KeptFailing[];
  /**
   * URLs cited in the deliverables, and how many of them web_fetch actually opened during the run (A: 43/44, B: 49/51,
   * C: 62/62). Undefined when the deliverables cite nothing (not a research run, or not written).
   */
  citations?: { cited: number; opened: number; primary?: { path: string; cited: number; opened: number } };
  /**
   * Quotes on no page the run read (quotes.ts): in the tasks' documents as each task last settled, and in the main
   * deliverable at final verification. `unanswered`: workers sent back for quotes that never called finish_task again.
   */
  quotes?: { tasks: QuoteCounts; final?: QuoteCounts & { path: string }; unanswered: number };
  /**
   * The first declared deliverable (usually the report): when the first task that writes it started, and when one first
   * landed (done), from the first daemon start; `runMs` is the planned run length. E's synthesis started at 61% of it.
   */
  primary?: { path: string; runMs: number; writerStartMs?: number; landedMs?: number };
  /**
   * Worker capacity left unused in the work phase (daemon windows, before wrap-up): slot-time with no task running, out of
   * workers × work time, and how much of it fell while the planner ran. Runs D and E: 22-29% idle, mostly while planning.
   */
  slots: { workers: number; workMs: number; idleMs: number; idleWhilePlanningMs: number };
  /** Things the loop recovered from (or noted) that a reader of the run should know about, from its events. */
  incidents: Incidents;
}

/**
 * Idle worker slot-time before `to`, inside the daemon windows, from task and planner start/end events. A task ends with
 * task_end or task_crash, a planner call with planner_end or planner_error; a daemon start resets both (a daemon that
 * died left its starts open). From objective_declared to the next task_start the run is checking its work, not working.
 */
export function slotIdle(events: any[], workers: number, windows: Interval[], to: number): { workMs: number; idleMs: number; idleWhilePlanningMs: number } {
  const delta: Record<string, [task: number, plan: number]> = { task_start: [1, 0], task_end: [-1, 0], task_crash: [-1, 0], planner_start: [0, 1], planner_end: [0, -1], planner_error: [0, -1] };
  const marks = events
    .filter((e) => e.type in delta || e.type === 'daemon_start' || e.type === 'objective_declared')
    .map((e) => ({ t: Date.parse(e.ts), type: e.type as string }))
    .filter((m) => Number.isFinite(m.t))
    .sort((a, b) => a.t - b.t);
  let running = 0;
  let planning = 0;
  let checking = false;
  let workMs = 0;
  let idleMs = 0;
  let idleWhilePlanningMs = 0;
  const account = (a: number, b: number) => {
    if (checking) return;
    for (const [wa, wb] of windows) {
      const ms = Math.min(b, wb, to) - Math.max(a, wa);
      if (ms <= 0) continue;
      const free = Math.max(0, workers - running) * ms;
      workMs += ms;
      idleMs += free;
      if (planning > 0) idleWhilePlanningMs += free;
    }
  };
  let prev = -Infinity;
  for (const m of marks) {
    account(prev, m.t);
    if (m.type === 'daemon_start') {
      // A resumed daemon starts in the work phase (the declaration is not persisted): it is working again, not checking.
      running = planning = 0;
      checking = false;
    }
    else if (m.type === 'objective_declared') checking = true;
    else {
      const [d, p] = delta[m.type];
      running = Math.max(0, running + d);
      planning = Math.max(0, planning + p);
      if (m.type === 'task_start') checking = false;
    }
    prev = m.t;
  }
  account(prev, Infinity);
  return { workMs, idleMs, idleWhilePlanningMs };
}

/** Which failure an attempt's reason describes. The prefixes are IRA's own (verify.ts, loop.ts). */
export function failKind(reason: string): FailKind {
  const r = reason.trimStart();
  if (r.startsWith('No files were changed')) return 'no-changes';
  if (r.startsWith('Check command')) return 'check';
  if (r.startsWith('verifier rejected')) return 'verifier';
  if (r.startsWith('merge conflict')) return 'merge-conflict';
  if (r.startsWith('agent error')) return /context window|context_length_exceeded/i.test(r) ? 'context-overflow' : 'agent-error';
  return 'other';
}

/** Which planReason sentence (loop.ts) a planner_start's reason is. */
export function planReasonKind(reason: string): PlanReason {
  const r = reason.trimStart().replace(/^\d+(?= )/, ''); // "3 tasks in a row have failed."
  return PLAN_REASON_STARTS.find(([, start]) => r.startsWith(start))?.[0] ?? 'other';
}

const zeros = <K extends string>(keys: readonly K[]) =>
  Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
const noSearches = (): SearchCounts => zeros(SEARCH_STATES);
const emptySession = (): SessionStats => ({
  turns: 0,
  input: 0,
  output: 0,
  cacheRead: 0,
  spans: [],
  toolCalls: 0,
  errors: zeros(ERROR_KINDS),
  wastedRepeats: 0,
  pages: zeros(PAGE_OUTCOMES),
  searches: noSearches(),
  searchErrors: {},
  damagedPages: 0,
  genMs: 0,
  lostSaves: 0,
  lostTokens: 0,
  largestWrite: 0,
  bigWrites: 0,
  bigResults: 0,
  contextOverflows: 0,
  openedUrls: [],
  curlPages: 0,
  tasksAdded: 0,
  memorySources: 0,
  quoteReplies: 0,
  turnThinking: [],
});
const emptyRole = (): RoleStats => ({
  sessions: 0,
  turns: 0,
  input: 0,
  output: 0,
  cacheRead: 0,
  toolCalls: 0,
  errors: zeros(ERROR_KINDS),
  wastedRepeats: 0,
  pages: zeros(PAGE_OUTCOMES),
  searches: noSearches(),
  searchErrors: {},
  damagedPages: 0,
  genMs: 0,
  lostSaves: 0,
  lostTokens: 0,
  largestWrite: 0,
  bigWrites: 0,
  bigResults: 0,
  curlPages: 0,
  contextOverflows: 0,
  tasksAdded: 0,
  memorySources: 0,
  quoteReplies: 0,
  thinkingLevels: [],
  maxTurnThinking: 0,
});

/** JSON with object keys sorted, so `{a,b}` and `{b,a}` arguments count as the same call. */
const stable = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));

export function classifyError(tool: string, text: string): ErrorKind {
  const t = text.trimStart();
  if (t.startsWith('Validation failed for tool')) return 'validation'; // pi's argument validation
  if (Object.values(BLOCK_REASONS).some((p) => t.startsWith(p))) return 'blocked';
  if (t.startsWith('Operation aborted')) return 'aborted'; // IRA's budget / wrap-up abort
  if (tool === 'edit' && t.startsWith('Could not find')) return 'no-match';
  // pi's bash tool appends its status to the output, so these end the text.
  if (tool === 'bash' && /Command aborted\s*$/.test(t)) return 'aborted';
  if (tool === 'bash' && /Command timed out after \d+ seconds\s*$/.test(t)) return 'timeout';
  if (tool === 'bash' && /Command exited with code \d+\s*$/.test(t)) return 'exit';
  return 'other';
}

/** One web_fetch page from its saved `details.pages` entry. */
export function pageOutcome(p: { status?: string; code?: number | null; notFound?: boolean; wall?: boolean }): PageOutcome {
  if (p.status === 'ok') return 'ok';
  if (p.status === 'thin') return 'thin';
  if (!('code' in p)) return 'unknown'; // saved before the extension wrote `code` (it writes null for "no response")
  if (p.notFound) return 'not-found'; // includes soft 404s, which answer 200
  if (p.wall) return 'blocked'; // a login page that answered 200 (the web extension, from Dec 2)
  if (p.code == null) return 'no-response';
  if (p.code === 401 || p.code === 403 || p.code === 429) return 'blocked';
  if (p.code >= 500) return 'server';
  return 'other';
}

/**
 * Role from a session folder name, for sessions IRA did not record (runs from before every session was recorded).
 * These formats are frozen history: new runs record the role, so renaming folders later cannot break this.
 * Anything unrecognized is `unknown`, never guessed.
 */
export function roleFromFolder(name: string): StatsRole {
  if (name === 'preflight') return 'preflight';
  if (/^planner-\d+$/.test(name)) return 'planner';
  if (/^final-verify-\d+$/.test(name)) return 'finalverify';
  if (/^red-team-\d+$/.test(name)) return 'redteam';
  if (/^t\d+-a\d+-verify$/.test(name)) return 'verifier';
  if (/^t\d+-a\d+$/.test(name)) return 'worker';
  return 'unknown';
}

/**
 * Total time covered by at least one interval. Overlapping intervals count once: K sessions share one model server,
 * so summing their turns counts the shared time K times (3.5 h for a 1.9 h run). Empty, reversed and NaN intervals are ignored.
 */
export function busyMs(intervals: Interval[]): number {
  // !(b > a) also drops NaN, which `b <= a` would let through. filter() returns a new array, so sorting it leaves
  // the caller's order alone, and the tuples themselves are only read.
  const valid = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let total = 0;
  let covered = -Infinity; // everything before this is already counted
  for (const [a, b] of valid) {
    const from = Math.max(a, covered); // only the part past what is already covered is new
    if (b > from) {
      total += b - from;
      covered = b;
    }
  }
  return total;
}

/**
 * Time spent with k = 1, 2, 3, … requests in flight (across all sessions), and the output tokens produced meanwhile;
 * tokens / ms at a level is the net output rate at that concurrency. On the Splash used Nov 15-16 a turn decoded at
 * ~33 tok/s alone and ~22 while another overlapped it, so it serves requests concurrently; this measures how much
 * that adds, without thresholds. The logs give each turn's start, end and token count but not when its tokens arrived,
 * so a turn's tokens are spread evenly over its duration (its prefill and any queueing really come first).
 * Sorted by k; idle time (k = 0) is left out, and so are zero-length spans. Σ ms equals busyMs of the same spans.
 */
export function concurrency(spans: Span[]): Level[] {
  // Each span adds its rate while in flight: +1 request and +rate at its start, -1 and -rate at its end.
  const events: Array<{ time: number; dk: 1 | -1; rate: number }> = [];
  for (const s of spans) {
    if (!(s.end > s.start)) continue; // zero-length, reversed or NaN: no duration to spread tokens over
    const rate = s.output / (s.end - s.start);
    events.push({ time: s.start, dk: 1, rate }, { time: s.end, dk: -1, rate: -rate });
  }
  events.sort((a, b) => a.time - b.time); // our own array: sort in place

  const levels = new Map<number, Level>();
  let k = 0;
  let rate = 0;
  let prev = -Infinity; // nothing is in flight before the first event, so that stretch is never booked
  for (const e of events) {
    // Everything since the previous event ran at the current k and rate: book it before this event changes them.
    const ms = e.time - prev;
    if (k > 0 && ms > 0) {
      const level = levels.get(k) ?? { k, ms: 0, tokens: 0 };
      level.ms += ms;
      level.tokens += rate * ms;
      levels.set(k, level);
    }
    k += e.dk;
    // Adding and subtracting float rates leaves residue; idle moments reset it so it cannot build up over a run.
    rate = k === 0 ? 0 : rate + e.rate;
    prev = e.time;
  }
  return [...levels.values()].sort((a, b) => a.k - b.k);
}

/** The part of a turn inside [from, to], keeping the same share of its tokens (they are spread evenly, see concurrency). */
function clipSpan(t: Span, from: number, to: number): Span {
  const start = Math.max(t.start, from);
  const end = Math.min(t.end, to);
  const len = t.end - t.start;
  return {
    start,
    end,
    output: len > 0 && end > start ? (t.output * (end - start)) / len : 0,
  };
}

/** Parse one pi session file (JSONL lines). Unparsable lines are skipped: a live run's last line may be half-written. */
export function readSession(lines: string[]): SessionStats {
  const s = emptySession();
  const calls = new Map<string, string>();
  const seen = new Set<string>();
  const callTurn = new Map<string, { output: number; counted: boolean }>(); // call id -> the message that generated it
  const writesByCall = new Set<string>(); // bash calls that write files from heredocs (bashWrites): saves, like write/edit
  const fetchesByCall = new Map<string, { urls: string[]; toFile: boolean }>(); // bash calls that curl/wget pages
  for (const line of lines) {
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e?.type === 'thinking_level_change') s.thinkingLevel = e.thinkingLevel;
    if (e?.type !== 'message') continue;
    const m = e.message ?? {};
    if (m.role === 'assistant') {
      s.turns++;
      const u = m.usage ?? {};
      s.input += u.input ?? 0;
      s.output += u.output ?? 0;
      s.cacheRead += u.cacheRead ?? 0;
      if (typeof u.reasoning === 'number') {
        s.reasoning = (s.reasoning ?? 0) + u.reasoning;
        s.turnThinking.push(u.reasoning);
      }
      // message.timestamp is when the request started; the entry's timestamp is when the message was written (its end).
      const start = Number(m.timestamp);
      const end = Date.parse(e.timestamp);
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        s.spans.push({ start, end, output: u.output ?? 0 });
        s.genMs += end - start;
      }
      if (m.stopReason === 'error' && /context window|context_length_exceeded/i.test(String(m.errorMessage ?? ''))) s.contextOverflows++;
      const turn = { output: u.output ?? 0, counted: false };
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (c?.type !== 'toolCall') continue;
        s.toolCalls++;
        calls.set(c.id, `${c.name}\0${stable(c.arguments)}`);
        callTurn.set(c.id, turn);
        if (c.name === 'bash' && bashWrites(c.arguments?.command).length) writesByCall.add(c.id);
        if (c.name === 'bash') {
          const f = fetchedUrls(c.arguments?.command);
          if (f.urls.length) fetchesByCall.set(c.id, f);
        }
        const body = c.name === 'bash' ? heredocBody(c.arguments?.command) : undefined;
        if (c.name === 'write' || c.name === 'edit' || body !== undefined) {
          const n = body !== undefined ? body.length : writtenChars(c.arguments);
          s.largestWrite = Math.max(s.largestWrite, n);
          if (n > BIG_WRITE_CHARS) s.bigWrites++;
        }
      }
    } else if (m.role === 'toolResult') {
      const text = (Array.isArray(m.content) ? m.content : []).filter((c: any) => c?.type === 'text').map((c: any) => c.text).join('');
      if (text.length > BIG_RESULT_CHARS) s.bigResults++;
      if (m.toolName === 'add_tasks' && !m.isError) {
        // "Added: t1, t2." or "Added: tasks[0]→t1, tasks[1]→not added, …": each task id that was created.
        const added = /^Added: (.*)$/m.exec(text)?.[1] ?? '';
        s.tasksAdded += (added.match(/\bt\d+\b/g) ?? []).length;
      }
      if (m.toolName === 'add_tasks' || m.toolName === 'update_task') s.memorySources += Number(/^FROM MEMORY \((\d+)/m.exec(text)?.[1] ?? 0);
      if (m.toolName === 'finish_task' && text.startsWith(QUOTE_REPLY)) s.quoteReplies++;
      const kind = m.isError ? classifyError(m.toolName, text) : undefined;
      if (kind) s.errors[kind]++;
      if (kind === 'aborted' && (SAVE_LIKE.has(m.toolName) || writesByCall.has(m.toolCallId))) {
        s.lostSaves++;
        const turn = callTurn.get(m.toolCallId);
        if (turn && !turn.counted) {
          turn.counted = true; // two aborted saves from one message lost that message's tokens once
          s.lostTokens += turn.output;
        }
      }
      const call = calls.get(m.toolCallId);
      if (call !== undefined) {
        const key = `${call}\0${text}`;
        if (seen.has(key)) s.wastedRepeats++;
        else seen.add(key);
      }
      // A curl/wget read counts as opened when it succeeded with a page's worth of output, or saved the page to a file.
      const fetched = fetchesByCall.get(m.toolCallId);
      if (fetched && !m.isError && (fetched.toFile || text.trim().length >= 200)) {
        for (const u of fetched.urls) s.openedUrls.push(citationKey(u));
        s.curlPages += fetched.urls.length;
      }
      if (m.toolName === 'web_search')
        for (const q of queryOutcomes(m.details, text)) {
          s.searches[q.state]++;
          if (q.error) s.searchErrors[q.error] = (s.searchErrors[q.error] ?? 0) + 1;
        }
      if (m.toolName === 'web_fetch') {
        const d = m.details ?? {};
        // The web extension lives outside this repo: an entry that is not an object counts as unknown instead of crashing.
        if (Array.isArray(d.pages))
          for (const p of d.pages) {
            const outcome = p && typeof p === 'object' ? pageOutcome(p) : 'unknown';
            s.pages[outcome]++;
            if (outcome === 'ok' && typeof p.url === 'string') s.openedUrls.push(citationKey(p.url));
            if (p?.converter === 'crw') s.damagedPages++;
          }
        else if (typeof d.total === 'number') {
          // Before per-page statuses (Nov 15 13:55 and earlier) only the counts were saved: ok, and not ok for an unrecorded reason.
          const ok = typeof d.ok === 'number' ? d.ok : 0;
          s.pages.ok += ok;
          s.pages.unknown += Math.max(0, d.total - ok);
        }
      }
    }
  }
  return s;
}

/**
 * The key a citation and a fetch log are matched on: no scheme, www, fragment, trailing slash or punctuation, lowercased.
 * Looser than evidence.ts's normUrl on purpose (that one dedupes fetches; this one matches what a report cites).
 */
export function citationKey(u: string): string {
  const key = u
    .trim()
    .replace(/[.,;:)\]>*_`'"]+$/, '')
    .split('#')[0]
    .replace(/^https?:\/\/(www\.)?/i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
  // A Reddit thread is its id: runs cite /r/<sub>/comments/<id>/ and open it as /comments/<id>/<slug>/ or <id>.json. Run
  // 2026-12-09-1133 listed 9 such threads among its 19 "never opened" citations, all opened under their slug.
  const thread = /^(?:old\.|new\.|np\.)?reddit\.com\/r\/([^/?]+)\/comments\/([a-z0-9]+)/.exec(key);
  return thread ? `reddit.com/r/${thread[1]}/comments/${thread[2]}` : key;
}

/**
 * URLs cited in a run's deliverables (files, or the text files in a deliverable directory), normalized. A deliverable
 * line may describe the file ("REPORT.md — the final report"): the path is taken from it the way the endgame does.
 */
const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|c|cc|cpp|h|hpp|cs|rb|php|swift|sh|zsh|bash|sql|lua|scala)$/i;

export function citedUrls(wsDir: string, deliverables: string[]): string[] {
  return [...citedLinks(wsDir, deliverables).keys()];
}

/** Like citedUrls, keeping the first way each URL was written (for showing it): citation key → URL as cited. */
export function citedLinks(wsDir: string, deliverables: string[]): Map<string, string> {
  const files: string[] = [];
  for (const line of deliverables) {
    const d = deliverablePath(line);
    if (!d) continue;
    const p = path.join(wsDir, d);
    // Documents only: a URL in a code deliverable (an API endpoint in src/client.ts) is not a citation.
    const walk = (q: string, depth: number) => {
      try {
        const st = fs.statSync(q);
        if (st.isFile()) {
          // A declared file is read unless it is code; inside a declared directory, documents only.
          if (depth === 0 ? !CODE_FILE.test(q) : DOC_FILE.test(q)) files.push(q);
        } else if (st.isDirectory() && depth < 4)
          for (const f of fs.readdirSync(q)) if (!f.startsWith('.') && f !== 'node_modules') walk(path.join(q, f), depth + 1);
      } catch {
        // a declared deliverable that was never written: nothing cited
      }
    };
    walk(p, 0);
  }
  const urls = new Map<string, string>();
  for (const f of files) {
    try {
      if (fs.statSync(f).size > 5_000_000) continue;
      for (const m of fs.readFileSync(f, 'utf8').matchAll(/https?:\/\/[^\s)\]>"'`{}<|]+/g)) { // stops at LaTeX braces (\url{…}) and table bars too
        const key = citationKey(m[0]);
        if (!urls.has(key)) urls.set(key, m[0].replace(/[.,;:)\]>*_`'"]+$/, ''));
      }
    } catch {
      // unreadable: skip
    }
  }
  return urls;
}

/** Every page web_fetch opened in a run (citation keys), from the session logs: they survive a daemon restart. */
export function openedPages(runDir: string): Set<string> {
  const p = runPaths(runDir);
  const opened = new Set<string>();
  for (const folder of entries(p.sessions, true))
    for (const file of entries(path.join(p.sessions, folder), false)) for (const u of readSession(lines(path.join(p.sessions, folder, file))).openedUrls) opened.add(u);
  return opened;
}

/**
 * The URLs a run's deliverables cite that web_fetch never opened during the run: what a research objective's "cited to a
 * page that was actually opened" criterion turns on. D and E cited 13 and 16 such URLs, and nothing told the final verifier.
 */
export interface CitationGaps {
  cited: number;
  unopened: string[];
  /**
   * The same for the main deliverable (mainDeliverable) alone: what its claims rest on. Notes cite many more URLs
   * (search results kept for later), and nearly every unopened URL is one of those: runs D, the Nov 25 confirm run and
   * splash-qwen had 13, 28 and 15 across the deliverables, but 1, 5 and 6 in REPORT.md.
   */
  primary?: { path: string; cited: number; unopened: string[] };
}

export function citationGaps(runDir: string, wsDir: string, deliverables: string[]): CitationGaps {
  const opened = openedPages(runDir);
  const gaps = (files: string[]) => {
    const links = citedLinks(wsDir, files);
    return { cited: links.size, unopened: [...links].filter(([k]) => !opened.has(k)).map(([, url]) => url) };
  };
  const all = gaps(deliverables);
  const path = mainDeliverable(deliverables);
  const main = path && deliverables.length > 1 ? gaps([path]) : undefined;
  return main?.cited ? { ...all, primary: { path: path!, ...main } } : all;
}

/** Characters a write/edit call puts in the file: write's content, or every newText of an edit. */
function writtenChars(args: any): number {
  if (!args || typeof args !== 'object') return 0;
  if (typeof args.content === 'string') return args.content.length;
  // As pi's prepareEditArguments reads them: `edits` may come as a JSON string or a single object, and a legacy
  // top-level oldText/newText pair may sit next to it.
  let edits: any = args.edits;
  if (typeof edits === 'string') {
    try {
      edits = JSON.parse(edits);
    } catch {
      edits = undefined;
    }
  }
  const list: any[] = Array.isArray(edits) ? edits : edits && typeof edits === 'object' ? [edits] : [];
  if (typeof args.newText === 'string') list.push({ newText: args.newText });
  return list.reduce((a: number, e: any) => a + (typeof e?.newText === 'string' ? e.newText.length : 0), 0);
}

function addTo(r: RoleStats, s: SessionStats): void {
  r.sessions++;
  r.genMs += s.genMs;
  r.lostSaves += s.lostSaves;
  r.lostTokens += s.lostTokens;
  r.largestWrite = Math.max(r.largestWrite, s.largestWrite);
  r.bigWrites += s.bigWrites;
  r.bigResults += s.bigResults;
  r.curlPages += s.curlPages;
  r.contextOverflows += s.contextOverflows;
  r.tasksAdded += s.tasksAdded;
  r.memorySources += s.memorySources;
  r.quoteReplies += s.quoteReplies;
  for (const t of s.turnThinking) r.maxTurnThinking = Math.max(r.maxTurnThinking, t);
  r.turns += s.turns;
  r.input += s.input;
  r.output += s.output;
  r.cacheRead += s.cacheRead;
  if (s.reasoning !== undefined) r.reasoning = (r.reasoning ?? 0) + s.reasoning;
  r.toolCalls += s.toolCalls;
  r.wastedRepeats += s.wastedRepeats;
  for (const k of ERROR_KINDS) r.errors[k] += s.errors[k];
  for (const k of PAGE_OUTCOMES) r.pages[k] += s.pages[k];
  r.damagedPages += s.damagedPages;
  for (const k of SEARCH_STATES) r.searches[k] += s.searches[k];
  for (const [e, n] of Object.entries(s.searchErrors)) r.searchErrors[e] = (r.searchErrors[e] ?? 0) + n;
  if (s.thinkingLevel && !r.thinkingLevels.includes(s.thinkingLevel)) r.thinkingLevels.push(s.thinkingLevel);
}

const lines = (file: string): string[] => {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
};
const entries = (dir: string, dirs: boolean): string[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => (dirs ? d.isDirectory() : d.isFile() && d.name.endsWith('.jsonl'))).map((d) => d.name).sort();
  } catch {
    return [];
  }
};

/**
 * When each daemon was in charge: from its daemon_start to its run_end, to the next daemon_start (it died), or for the
 * last daemon to now while it is alive and to its last event otherwise. Time between daemons is not wall time, and a
 * run left "running" by a dead daemon does not keep growing.
 */
function daemonWindows(events: any[], alive: boolean, now: number): Interval[] {
  const windows: Interval[] = [];
  let from: number | undefined;
  let last = NaN;
  const close = (to: number) => {
    if (from !== undefined && Number.isFinite(to) && to > from) windows.push([from, to]);
    from = undefined;
  };
  for (const e of events) {
    const ts = Date.parse(e.ts ?? '');
    if (!Number.isFinite(ts)) continue;
    if (e.type === 'daemon_start') {
      close(last);
      from = ts;
    } else if (e.type === 'run_end') {
      close(ts);
    }
    last = ts;
  }
  close(alive ? now : last);
  return windows;
}

/**
 * Two daemons ran with the same setup if their thinking and model match, and every server fact BOTH recorded matches.
 * A daemon that started while Splash was still loading records no efforts; that is not a change.
 */
function sameSetup(a: RunSetup, b: RunSetup): boolean {
  if (a.webExtension !== undefined && b.webExtension !== undefined && a.webExtension !== b.webExtension) return false;
  if (stable(a.thinking) !== stable(b.thinking) || stable(a.model) !== stable(b.model) || stable(a.experiments ?? {}) !== stable(b.experiments ?? {})) return false;
  for (const key of ['engine', 'version', 'contextLength', 'efforts', 'defaultEffort'] as const) {
    const x = a.server?.[key];
    const y = b.server?.[key];
    if (x !== undefined && y !== undefined && stable(x) !== stable(y)) return false;
  }
  return true;
}

/** Read one run directory. Session files are found by scanning `.ira/sessions/` (the absolute paths in events break if a run folder moves). */
export function collectRunStats(runDir: string, now = Date.now()): RunStats {
  const meta = RunStore.open(runDir).meta;
  const p = runPaths(runDir);
  const events = lines(p.events).flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });

  // Before every session was recorded, only workers emitted `session` events (without a role), so 'worker' is a fact there, not a guess.
  const roleOf = new Map<string, StatsRole>();
  for (const e of events) if (e.type === 'session' && typeof e.file === 'string') roleOf.set(path.basename(path.dirname(e.file)), e.role ?? 'worker');

  const total = emptyRole();
  const roles: Partial<Record<StatsRole, RoleStats>> = {};
  const spans: Array<Span & { role: StatsRole }> = [];
  const opened = new Set<string>();
  const reopened = new Set<string>(); // by a final verifier
  const turnThinking: Partial<Record<StatsRole, number[]>> = {};
  for (const folder of entries(p.sessions, true)) {
    const role = roleOf.get(folder) ?? roleFromFolder(folder);
    for (const file of entries(path.join(p.sessions, folder), false)) {
      const s = readSession(lines(path.join(p.sessions, folder, file)));
      spans.push(...s.spans.map((t) => ({ ...t, role })));
      for (const u of s.openedUrls) opened.add(u);
      if (role === 'finalverify') for (const u of s.openedUrls) reopened.add(u);
      (turnThinking[role] ??= []).push(...s.turnThinking);
      addTo((roles[role] ??= emptyRole()), s);
      addTo(total, s);
    }
  }

  const tasks = { done: 0, retry: 0, failed: 0, requeued: 0 };
  for (const e of events) if (e.type === 'task_end' && e.outcome in tasks) tasks[e.outcome as keyof typeof tasks]++;
  const failures = zeros(FAIL_KINDS);
  for (const e of events) if (e.type === 'task_end' && (e.outcome === 'retry' || e.outcome === 'failed')) failures[failKind(String(e.reason ?? ''))]++;

  const ts = (e: any) => Date.parse(e?.ts);
  const firstStart = events.find((e) => e.type === 'daemon_start');
  const firstTask = events.find((e) => e.type === 'task_start');
  const firstTaskMs = firstStart && firstTask && ts(firstTask) >= ts(firstStart) ? ts(firstTask) - ts(firstStart) : undefined;
  const planner = { calls: 0, ms: 0, budgetEnded: 0, tasks: 0 };
  const reasons = Object.fromEntries(PLAN_REASONS.map((k) => [k, { calls: 0, changedNothing: 0 }])) as Record<PlanReason, { calls: number; changedNothing: number }>;
  let plannerFrom: number | undefined;
  let plannerWhy: PlanReason | undefined;
  for (const e of events) {
    if (e.type === 'planner_start') {
      plannerFrom = ts(e);
      plannerWhy = planReasonKind(String(e.reason ?? ''));
    } else if (e.type === 'daemon_start') {
      plannerFrom = undefined; // the daemon died mid-call: no end to measure to
      plannerWhy = undefined;
    } else if (e.type === 'planner_end' || e.type === 'planner_error') {
      planner.calls++;
      if (plannerFrom !== undefined && ts(e) >= plannerFrom) planner.ms += ts(e) - plannerFrom;
      if (e.reason === 'budget' || e.reason === 'wallclock') planner.budgetEnded++;
      // Counted at the end, like planner.calls, so the reasons add up to it.
      const why = reasons[plannerWhy ?? 'other'];
      why.calls++;
      if (e.type === 'planner_end' && e.actions === 0) why.changedNothing++;
      plannerFrom = undefined;
      plannerWhy = undefined;
    }
  }
  const declared = events.find((e) => e.type === 'objective_declared');
  const declaredMs = firstStart && declared && ts(declared) >= ts(firstStart) ? ts(declared) - ts(firstStart) : undefined;
  const finalVerify = { rounds: 0, verdicts: 0, skipped: 0 };
  for (const e of events) {
    if (e.type === 'final_verify') {
      finalVerify.rounds++;
      if (Array.isArray(e.items) && e.items.length) finalVerify.verdicts++;
    } else if (e.type === 'final_verify_error') finalVerify.rounds++;
    else if (e.type === 'final_verify_skipped') finalVerify.skipped++;
  }
  // Tasks the planner itself created, from its add_tasks replies (not pre-flight's plan, not the red team's fix tasks).
  planner.tasks = roles.planner?.tasksAdded ?? 0;
  const primaryPath = mainDeliverable(meta.deliverables);
  let primary: RunStats['primary'];
  if (primaryPath && firstStart) {
    const raw = (() => {
      try {
        return JSON.parse(fs.readFileSync(p.board, 'utf8'));
      } catch {
        return undefined;
      }
    })();
    const list: any[] = raw?.tasks ? (Array.isArray(raw.tasks) ? raw.tasks : Object.values(raw.tasks)) : [];
    // Only tasks that name the deliverable: a task with no touches "may touch" anything, which is not the same as writing it.
    const writes = new Set(list.filter((t) => Array.isArray(t?.touches) && t.touches.length > 0 && mayTouch({ kind: t.kind, touches: t.touches }, [primaryPath])).map((t) => t.id));
    const since = (e: any) => ts(e) - ts(firstStart);
    const started = events.find((e) => e.type === 'task_start' && writes.has(e.id));
    const landed = events.find((e) => e.type === 'task_end' && e.outcome === 'done' && writes.has(e.id));
    // The base is the run the daemon had (first start → deadline): startedAt is before pre-flight, and --max-time sets the
    // deadline after it.
    primary = { path: primaryPath, runMs: Date.parse(meta.deadline) - ts(firstStart), writerStartMs: started ? since(started) : undefined, landedMs: landed ? since(landed) : undefined };
  }
  const cited = citedUrls(p.ws, meta.deliverables ?? []);
  const mainCited = primaryPath && (meta.deliverables?.length ?? 0) > 1 ? citedUrls(p.ws, [primaryPath]) : [];
  const citations = cited.length
    ? { cited: cited.length, opened: cited.filter((u) => opened.has(u)).length, ...(mainCited.length ? { primary: { path: primaryPath!, cited: mainCited.length, opened: mainCited.filter((u) => opened.has(u)).length } } : {}) }
    : undefined;
  // What the main deliverable cites: its claims are what the headline vouches for, not the notes' search results.
  const checkedUrls = mainCited.length ? mainCited : primaryPath && (meta.deliverables?.length ?? 0) === 1 ? cited : [];
  const lastAt = (type: string) => events.findLastIndex((e) => e.type === type);
  // Runs from before `final_check` recorded the result only with the verdict.
  const checkAt = Math.max(lastAt('final_check'), events.findLastIndex((e) => e.type === 'final_verify' && typeof e.checkOk === 'boolean'));
  const check = events[checkAt];
  const checked: CheckFacts = {
    ...(checkedUrls.length ? { pages: { path: primaryPath!, cited: checkedUrls.length, reopened: checkedUrls.filter((u) => reopened.has(u)).length } } : {}),
    ...(check ? { checkOk: !!(check.ok ?? check.checkOk), checkStale: events.slice(checkAt).some((e) => e.type === 'task_end' && e.outcome === 'done' && e.commit) } : {}),
    stale: lastAt('verdicts_stale') > lastAt('final_verify'),
  };
  const dod = { pass: 0, fail: 0, unknown: 0 };
  for (const d of meta.dod ?? []) dod[d.status === 'pass' || d.status === 'fail' ? d.status : 'unknown']++;

  // Busy time is measured inside the daemons' windows, so busy ≤ wall. Preflight runs before daemon_start: counting it
  // made the Nov 16 run (1h54m wall) look 2h00m busy, though only 110.6 of its 121 busy minutes were inside the run.
  const windows = daemonWindows(events, isRunAlive(meta), now);
  const wallMs = windows.length ? windows.reduce((a, [from, to]) => a + (to - from), 0) : undefined;
  // Without a daemon window (preflight quit, or the daemon died before logging) there is no run time; preflight's turns are
  // the user's interactive time, so they never count as busy.
  const inWindow = windows.length
    ? windows.flatMap(([from, to]) => spans.map((t) => clipSpan(t, from, to))).filter((t) => t.end > t.start)
    : spans.filter((t) => t.end > t.start && t.role !== 'preflight');
  const busy = busyMs(inWindow.map((t): Interval => [t.start, t.end]));
  const wrapAt = events.find((e) => e.type === 'wrap_up_started');
  const slots = { workers: meta.workers, ...slotIdle(events, meta.workers, windows, wrapAt ? ts(wrapAt) : Infinity) };

  // Recorded on every daemon start (a resumed daemon reloads config.json and reconnects to the server).
  const setups = events
    .filter((e) => e.type === 'daemon_start' && e.thinking)
    .map((e): RunSetup => ({
      thinking: e.thinking,
      experiments: e.experiments,
      model: e.model,
      server: e.server,
      ...(typeof e.webExtension === 'string' ? { webExtension: e.webExtension } : {}),
    }));
  const setupChanged = setups.some((x) => !sameSetup(x, setups[0]));
  const efforts = effortMap(p.agentDir, setups[0]?.model);
  // Does the engine enforce the thinking budget? Splash caps through thinking_token_budget, Kapitsa through
  // thinking_control.hard_cap; a turn far past the budget means this setup's cap did not hold.
  for (const [role, list] of Object.entries(turnThinking) as Array<[StatsRole, number[]]>) {
    const budget = setups[0]?.thinking?.[role as Role]?.budget;
    if (!budget || !list.length || !roles[role]) continue;
    // Top-ups with their own budget (plannerTopupThinking): the turns are not told apart here, so no cap check.
    const topup = setups[0]?.experiments?.plannerTopupThinking;
    if (role === 'planner' && topup && topup.budget !== budget) continue;
    roles[role]!.thinkingCap = { turns: list.length, atCap: list.filter((t) => t >= 0.95 * budget && t <= 1.1 * budget).length, overCap: list.filter((t) => t > 1.1 * budget).length };
  }

  return {
    id: meta.id,
    objective: meta.objective,
    status: meta.status,
    wallMs,
    busyMs: busy,
    tasks,
    total,
    roles,
    concurrency: concurrency(inWindow),
    setup: setups[0] && efforts ? { ...setups[0], effortMap: efforts } : setups[0],
    setupChanged,
    pagesRead: opened.size,
    firstTaskMs,
    planner,
    plannerReasons: planner.calls ? reasons : undefined,
    declaredMs,
    failures,
    incidents: incidents(events, ts(events.at(-1) ?? {})),
    dod,
    finalVerify,
    checked,
    keptFailing: events.filter((e) => e.type === 'kept_failing_check').map((e) => ({ id: e.id, check: e.check, why: e.why })),
    quotes: quoteStats(events),
    conflicts: events.filter((e) => e.type === 'late_conflict').map((e) => ({ id: e.id, kept: e.kept ?? [], dropped: e.dropped ?? [], patch: e.patch })),
    slots,
    citations,
    primary,
  };
}

export interface QuoteCounts {
  checked: number;
  notFound: number;
  snippetOnly: number;
}

/** From quote_check events (the last of each task: its last attempt) and quote_check_final (the last round). */
export function quoteStats(events: any[]): RunStats['quotes'] {
  const counts = (e: any): QuoteCounts => ({ checked: Number(e.checked) || 0, notFound: Number(e.notFound) || 0, snippetOnly: Number(e.snippetOnly) || 0 });
  const last = new Map<string, QuoteCounts>();
  for (const e of events) if (e.type === 'quote_check') last.set(String(e.id), counts(e));
  const fin = events.filter((e) => e.type === 'quote_check_final').at(-1);
  const unanswered = events.filter((e) => e.type === 'result_from_pending').length;
  if (!last.size && !fin && !unanswered) return undefined;
  const tasks = [...last.values()].reduce((a, c) => ({ checked: a.checked + c.checked, notFound: a.notFound + c.notFound, snippetOnly: a.snippetOnly + c.snippetOnly }), { checked: 0, notFound: 0, snippetOnly: 0 });
  return { tasks, ...(fin ? { final: { path: String(fin.path), ...counts(fin) } } : {}), unanswered };
}

// ------------------------------------------------------------------------------------------- rendering

const tok = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const pct = (a: number | undefined, b: number) => (a === undefined || b === 0 ? 'n/a' : `${Math.round((100 * a) / b)}%`);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const notOk = (pages: Record<PageOutcome, number>) => PAGE_OUTCOMES.filter((k) => k !== 'ok').reduce((a, k) => a + pages[k], 0);

const PLAN_LABEL: Record<PlanReason, string> = { 'first-plan': 'first plan', 'empty-board': 'empty board', failures: 'failures in a row', blocked: 'blocked tasks', 'idle-slot': 'idle slot', 'plan-ahead': 'plan ahead', endgame: 'endgame', other: 'other' };
const SEARCH_LABEL = { empty: 'answered, no results', limited: 'not answered: rate-limited', 'not-sent': 'not answered: cooling down', failed: 'not answered: search down' } as const;

type Row = [label: string, ...values: string[]];

/** One column per run. Error kinds and failure reasons get a row only if some run has one; a role missing from a run shows "—". */
export function renderStats(runs: RunStats[]): string {
  const rows: Row[] = [];
  const row = (label: string, f: (r: RunStats) => string) => rows.push([label, ...runs.map(f)]);

  row('', (r) => clip(r.id, 30));
  row('objective', (r) => clip(r.objective.replace(/\s+/g, ' '), 30));
  row('status', (r) => r.status);
  row('server', (r) => r.setup?.server?.version ?? r.setup?.server?.engine ?? 'n/a');
  row('model', (r) => (r.setup?.model?.id ? clip(r.setup.model.id.replace(/^.*\//, ''), 30) : 'n/a'));
  row('context window', (r) => (r.setup?.server?.contextLength ? `${Math.round(r.setup.server.contextLength / 1024)}k` : 'n/a'));
  if (runs.some((r) => r.setup?.webExtension)) row('web extension', (r) => r.setup?.webExtension ?? 'n/a');
  if (runs.some((r) => r.setup?.experiments))
    row('experiments', (r) => {
      const x = r.setup?.experiments;
      const on = [x?.planAhead ? 'planAhead' : '', x?.plannerTopupThinking ? `top-up ${x.plannerTopupThinking.level}/${x.plannerTopupThinking.budget}` : ''].filter(Boolean);
      return on.length ? on.join(', ') : 'none';
    });
  if (runs.some((r) => r.setupChanged))
    row('setup changed on resume', (r) => (r.setupChanged ? 'yes' : 'no'));
  row('wall clock', (r) =>
    r.wallMs === undefined ? 'n/a' : formatDuration(r.wallMs),
  );
  row(
    'model busy',
    (r) =>
      `${formatDuration(r.busyMs)}${r.wallMs ? ` (${pct(r.busyMs, r.wallMs)} of wall)` : ''}`,
  );
  // Tokens and time from the same window: total.output also counts preflight, whose time is outside busyMs.
  row('output tok/s while busy', (r) => (r.busyMs > 0 ? (r.concurrency.reduce((a, l) => a + l.tokens, 0) / (r.busyMs / 1000)).toFixed(1) : 'n/a'));
  const ks = [
    ...new Set(runs.flatMap((r) => r.concurrency.map((l) => l.k))),
  ].sort((a, b) => a - b);
  for (const k of ks) {
    row(`${k} in flight`, (r) => {
      const l = r.concurrency.find((x) => x.k === k);
      return l && l.ms > 0
        ? `${(l.tokens / (l.ms / 1000)).toFixed(1)} tok/s · ${formatDuration(l.ms)}`
        : '—';
    });
  }
  row('mean in flight', (r) => {
    const ms = r.concurrency.reduce((a, l) => a + l.ms, 0);
    return ms > 0
      ? (r.concurrency.reduce((a, l) => a + l.k * l.ms, 0) / ms).toFixed(2)
      : 'n/a';
  });
  row('tasks done/retry/failed', (r) => `${r.tasks.done}/${r.tasks.retry}/${r.tasks.failed}${r.tasks.requeued ? ` +${r.tasks.requeued} requeued` : ''}`);
  for (const k of FAIL_KINDS.filter((k) => runs.some((r) => r.failures[k] > 0))) row(`  failed attempt: ${k}`, (r) => String(r.failures[k]));
  row('first task after', (r) => (r.firstTaskMs === undefined ? 'n/a' : formatDuration(r.firstTaskMs)));
  row('worker slots idle', (r) => (r.slots.workMs > 0 ? `${pct(r.slots.idleMs, r.slots.workers * r.slots.workMs)} (${formatDuration(r.slots.idleWhilePlanningMs)} while planning)` : 'n/a'));
  row('planner share of output', (r) => pct(r.roles.planner?.output, r.total.output));
  if (runs.some((r) => r.roles.planner?.memorySources)) row('planner sources from memory', (r) => String(r.roles.planner?.memorySources ?? 0));
  row('planner output per task', (r) => (r.planner.tasks && r.roles.planner ? `${tok(Math.round(r.roles.planner.output / r.planner.tasks))} (${r.planner.tasks} tasks)` : 'n/a'));
  row('planner calls / time', (r) => `${r.planner.calls} / ${formatDuration(r.planner.ms)}${r.planner.budgetEnded ? ` (${r.planner.budgetEnded} hit budget)` : ''}`);
  // Empty board and idle slot always: a run declares only from an empty-board call, and one whose idle-slot calls all
  // add work never gets one (Dec 9's coding runs: 13 and 15 idle-slot calls, no empty-board call, no declaration).
  for (const k of PLAN_REASONS.filter((k) => k === 'empty-board' || k === 'idle-slot' || runs.some((r) => (r.plannerReasons?.[k].calls ?? 0) > 0)))
    row(`  reason: ${PLAN_LABEL[k]}`, (r) => {
      const c = r.plannerReasons?.[k];
      if (!c) return '—';
      return `${c.calls}${c.changedNothing || (k === 'idle-slot' && c.calls) ? ` (${c.changedNothing} changed nothing)` : ''}`;
    });
  row('objective declared', (r) => (!r.plannerReasons ? '—' : r.declaredMs === undefined ? 'never' : `+${formatDuration(r.declaredMs)}`));
  row('done-criteria pass/fail/?', (r) => `${r.dod.pass}/${r.dod.fail}/${r.dod.unknown}`);
  // When the deliverable got written decides whether there was time to verify and fix it.
  const at = (r: RunStats, ms?: number) => (ms === undefined || !r.primary ? 'never' : `+${formatDuration(ms)} (${pct(ms, r.primary.runMs)})`);
  if (runs.some((r) => r.primary)) {
    row('deliverable writer started', (r) => (r.primary ? `${r.primary.path} ${at(r, r.primary.writerStartMs)}` : '—'));
    row('deliverable landed', (r) => (r.primary ? at(r, r.primary.landedMs) : '—'));
  }
  row('cited URLs opened', (r) => (r.citations ? `${r.citations.opened}/${r.citations.cited} (${pct(r.citations.opened, r.citations.cited)})` : '—'));
  if (runs.some((r) => r.citations?.primary)) {
    row('  in the main deliverable', (r) => {
      const m = r.citations?.primary;
      return m ? `${m.opened}/${m.cited} (${pct(m.opened, m.cited)})` : '—';
    });
  }
  if (runs.some((r) => r.quotes)) {
    const q = (c?: QuoteCounts) => (c?.checked ? `${c.notFound}/${c.checked}${c.snippetOnly ? ` +${c.snippetOnly} snippet-only` : ''}` : '—');
    row('quotes on no page read', (r) => q(r.quotes?.tasks));
    row('  in the main deliverable', (r) => (r.quotes?.final ? q(r.quotes.final) : '—'));
    row('  finish_task sent back', (r) => `${r.roles.worker?.quoteReplies ?? 0}${r.quotes?.unanswered ? ` (${r.quotes.unanswered} never answered)` : ''}`);
  }
  row('final verify verdicts', (r) => `${r.finalVerify.verdicts}/${r.finalVerify.rounds}${r.finalVerify.skipped ? ` +${r.finalVerify.skipped} skipped` : ''}`);
  // Work safety: each of these lost a deliverable or a task in a live run (E's report, D's context overflow).
  row('lost saves (tokens)', (r) => (r.total.lostSaves ? `${r.total.lostSaves} (${tok(r.total.lostTokens)})` : '0'));
  row('largest write', (r) => (r.total.largestWrite ? `${tok(r.total.largestWrite)} chars` : '—'));
  row(`writes > ${tok(BIG_WRITE_CHARS)} chars`, (r) => String(r.total.bigWrites));
  row(`tool results > ${tok(BIG_RESULT_CHARS)} chars`, (r) => String(r.total.bigResults));
  row('context overflows', (r) => String(r.total.contextOverflows));
  row('server outages (time)', (r) => (r.incidents.serverDowns ? `${r.incidents.serverDowns} (${formatDuration(r.incidents.serverDownMs)})` : '0'));
  row('findings saved from chat', (r) => String(r.incidents.chatSalvaged));
  row('leftover worktrees saved', (r) => String(r.incidents.staleWorktrees));
  row('final checks lost to server', (r) => String(r.incidents.checksLost));
  row('output tokens', (r) => tok(r.total.output));
  row('thinking share', (r) => pct(r.total.reasoning, r.total.output));
  row('prompt cache hit', (r) => pct(r.total.cacheRead, r.total.cacheRead + r.total.input));
  if (runs.some((r) => searchTotal(r.total.searches))) {
    row('web searches answered', (r) => (searchTotal(r.total.searches) ? `${searchAnswered(r.total.searches)}/${searchTotal(r.total.searches)} (${pct(searchAnswered(r.total.searches), searchTotal(r.total.searches))})` : '—'));
    for (const k of ['empty', 'limited', 'not-sent', 'failed'] as const)
      if (runs.some((r) => r.total.searches[k] > 0)) row(`  ${SEARCH_LABEL[k]}`, (r) => String(r.total.searches[k]));
  }
  // ok / not ok is the one split every run can make: older runs recorded only how many pages were ok.
  row('web pages ok / not ok', (r) => `${r.total.pages.ok} / ${notOk(r.total.pages)}`);
  if (runs.some((r) => r.total.damagedPages)) row('pages with damaged tables', (r) => String(r.total.damagedPages));
  if (runs.some((r) => r.total.curlPages)) row('pages read with curl/wget', (r) => String(r.total.curlPages));
  for (const k of PAGE_OUTCOMES.filter((k) => k !== 'ok' && runs.some((r) => r.total.pages[k] > 0))) {
    row(`  not ok: ${k === 'unknown' ? 'reason n/a' : k}`, (r) => String(r.total.pages[k]));
  }

  for (const role of ROLE_ORDER.filter((role) =>
    runs.some((r) => r.roles[role]),
  )) {
    const of = (f: (s: RoleStats) => string) => (r: RunStats) =>
      r.roles[role] ? f(r.roles[role]!) : '—';
    rows.push([`── ${role}`, ...runs.map(() => '')]);
    row(
      'sessions / turns',
      of((s) => `${s.sessions} / ${s.turns}`),
    );
    row(
      'output tokens',
      of((s) => tok(s.output)),
    );
    // Output per second of a turn, request start to message end: prompt processing + decode, as the role experiences it.
    // With requests in flight it shares the server, so compare runs at similar 'mean in flight'.
    row('tok/s per turn', of((s) => (s.genMs > 0 ? (s.output / (s.genMs / 1000)).toFixed(1) : 'n/a')));
    // Per role, because engines differ in what they keep: Splash's persistent cache serves every session's shared prefix,
    // Kapitsa keeps a conversation per slot, and sessions on 2 slots evict each other (a worker's first turn re-prefills).
    row('prompt cache hit', of((s) => (s.cacheRead + s.input > 0 ? pct(s.cacheRead, s.cacheRead + s.input) : 'n/a')));
    // The level as pi names it, and the effort it was sent as when the model's map renames it. Dec 10: Qwen4 planners showed
    // "(high)" on Dec 5 and Dec 9, but the Dec 9 one was sent as xhigh (map changed Dec 5 19:1x): 3.8x the planner tokens a call.
    const sent = (r: RunStats, l: string) => (r.setup?.effortMap?.[l] && r.setup.effortMap[l] !== l ? `${l}→${r.setup.effortMap[l]}` : l);
    row('thinking', (r) => {
      const s = r.roles[role];
      if (!s) return '—';
      return `${pct(s.reasoning, s.output)}${s.thinkingLevels.length ? ` (${s.thinkingLevels.map((l) => sent(r, l)).join('/')})` : ''}`;
    });
    // '—' like every other row when the run never had this role; 'n/a' when it had the role but no recorded setup.
    if (role !== 'unknown' && runs.some((r) => r.setup?.thinking?.[role]))
      row('thinking budget', (r) => (r.roles[role] ? String(r.setup?.thinking?.[role as Role]?.budget ?? 'n/a') : '—'));
    if (runs.some((r) => r.roles[role]?.thinkingCap)) {
      row('thinking per turn, max', (r) => (r.roles[role]?.maxTurnThinking ? tok(r.roles[role]!.maxTurnThinking) : '—'));
      row('turns at / over the cap', (r) => {
        const c = r.roles[role]?.thinkingCap;
        return c ? `${pct(c.atCap, c.turns)} / ${pct(c.overCap, c.turns)}` : '—';
      });
    }
    row(
      'tool calls',
      of((s) => String(s.toolCalls)),
    );
    for (const k of ERROR_KINDS.filter((k) =>
      runs.some((r) => (r.roles[role]?.errors[k] ?? 0) > 0),
    ))
      row(
        `errors: ${k}`,
        of((s) => String(s.errors[k])),
      );
    if (runs.some((r) => (r.roles[role]?.lostSaves ?? 0) > 0)) row('lost saves', of((s) => String(s.lostSaves)));
    if (runs.some((r) => (r.roles[role]?.wastedRepeats ?? 0) > 0))
      row(
        'wasted repeats',
        of((s) => String(s.wastedRepeats)),
      );
  }

  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}

// ------------------------------------------------------------------------------------------- per task

/** One task attempt: when it ran, how it ended, and what its worker session did. */
export interface TaskAttempt {
  id: string;
  attempt: number;
  title: string;
  /** From the first daemon start. */
  startMs?: number;
  durationMs?: number;
  /** done / retry / failed / requeued, or running if no task_end yet. */
  outcome: string;
  failKind?: FailKind;
  /** The task verifier's verdict for this attempt, if one ran. */
  verified?: 'pass' | 'fail';
  output: number;
  toolCalls: number;
  largestWrite: number;
  lostSaves: number;
}

/** Every task attempt of a run, in start order. Where a run's time and work went, task by task (`ira stats --tasks`). */
export function collectTaskStats(runDir: string): TaskAttempt[] {
  const p = runPaths(runDir);
  const events = lines(p.events).flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });
  const ts = (e: any) => Date.parse(e?.ts);
  const t0 = ts(events.find((e) => e.type === 'daemon_start'));
  const out: TaskAttempt[] = [];
  const open = new Map<string, TaskAttempt>();
  const read = (a: TaskAttempt, files: string[]) => {
    for (const file of files) {
      const s = readSession(lines(file));
      a.output += s.output;
      a.toolCalls += s.toolCalls;
      a.largestWrite = Math.max(a.largestWrite, s.largestWrite);
      a.lostSaves += s.lostSaves;
    }
  };
  // Each attempt's own session file comes from its `session` event: a requeued or recovered attempt keeps its number, so
  // the `<id>-a<n>` folder can hold several sessions, and reading the folder counted them all twice.
  const ownSession = new Set<TaskAttempt>();
  const eventTokens = new Map<TaskAttempt, number>();
  const close = (a: TaskAttempt, outcome: string, e: any) => {
    a.outcome = outcome;
    if (a.startMs !== undefined && Number.isFinite(t0)) a.durationMs = ts(e) - t0 - a.startMs;
    open.delete(a.id);
  };
  for (const e of events) {
    if (e.type === 'task_start' && typeof e.id === 'string') {
      const a: TaskAttempt = { id: e.id, attempt: Number(e.attempt) || 1, title: String(e.title ?? ''), startMs: Number.isFinite(t0) ? ts(e) - t0 : undefined, outcome: 'running', output: 0, toolCalls: 0, largestWrite: 0, lostSaves: 0 };
      open.set(a.id, a);
      out.push(a);
    } else if (e.type === 'session' && open.has(e.id) && (e.role ?? 'worker') === 'worker' && typeof e.file === 'string') {
      const a = open.get(e.id)!;
      read(a, [path.join(p.sessions, path.basename(path.dirname(e.file)), path.basename(e.file))]);
      ownSession.add(a);
    } else if (e.type === 'verify' && open.has(e.id) && typeof e.pass === 'boolean') {
      open.get(e.id)!.verified = e.pass ? 'pass' : 'fail';
    } else if (e.type === 'task_end' && open.has(e.id)) {
      const a = open.get(e.id)!;
      close(a, String(e.outcome ?? 'ended'), e);
      if (a.outcome === 'retry' || a.outcome === 'failed') a.failKind = failKind(String(e.reason ?? ''));
      if (typeof e.tokens === 'number') eventTokens.set(a, e.tokens);
    } else if (e.type === 'task_crash' && open.has(e.id)) {
      close(open.get(e.id)!, 'crashed', e);
    } else if (e.type === 'daemon_start' && ts(e) > t0) {
      for (const a of [...open.values()]) close(a, 'interrupted', e); // the daemon died with it running; a new one recovers it
    }
  }
  // Older runs recorded no session event per attempt: fall back to the attempt's folder.
  for (const a of out) {
    if (!ownSession.has(a)) {
      const folder = path.join(p.sessions, `${a.id}-a${a.attempt}`);
      read(a, entries(folder, false).map((f) => path.join(folder, f)));
    }
    if (!a.output && eventTokens.has(a)) a.output = eventTokens.get(a)!; // no session file (moved or pruned): the event's count
  }
  return out;
}

export function renderTasks(runId: string, attempts: TaskAttempt[]): string {
  const rows: Row[] = [[clip(runId, 40), 'start', 'took', 'outcome', 'verified', 'out tok', 'tools', 'largest write', 'lost', 'title']];
  for (const a of attempts)
    rows.push([
      `${a.id}${a.attempt > 1 ? ` (a${a.attempt})` : ''}`,
      a.startMs === undefined ? 'n/a' : `+${formatDuration(a.startMs)}`,
      a.durationMs === undefined ? '…' : formatDuration(a.durationMs),
      a.failKind ? `${a.outcome}: ${a.failKind}` : a.outcome,
      a.verified ?? '—',
      tok(a.output),
      String(a.toolCalls),
      a.largestWrite ? `${tok(a.largestWrite)} chars` : '—',
      String(a.lostSaves),
      clip(a.title, 50),
    ]);
  if (attempts.length === 0) rows.push(['(no tasks)', '', '', '', '', '', '', '', '', '']);
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}

// ------------------------------------------------------------------------------------------- for RUN_REPORT.md

/**
 * A few lines of run health for RUN_REPORT.md, the file the user reads first: where the model's time went, whether the
 * citations rest on opened pages, and whether any work was lost. The full numbers are in `ira stats`.
 */
export function healthLines(s: RunStats): string[] {
  const out: string[] = [];
  const parts: string[] = [];
  if (s.wallMs) parts.push(`model busy ${formatDuration(s.busyMs)} of ${formatDuration(s.wallMs)}`);
  if (s.firstTaskMs !== undefined) parts.push(`first task after ${formatDuration(s.firstTaskMs)}`);
  if (s.roles.planner) parts.push(`planner ${pct(s.roles.planner.output, s.total.output)} of output (${s.planner.calls} call${s.planner.calls === 1 ? '' : 's'})`);
  if (parts.length) out.push(`Time: ${parts.join('; ')}`);
  if (s.primary?.writerStartMs !== undefined) {
    const of = (ms?: number) => (ms === undefined ? 'never' : pct(ms, s.primary!.runMs));
    out.push(`${s.primary.path}: writer started at ${of(s.primary.writerStartMs)} of the run, landed at ${of(s.primary.landedMs)}`);
  }
  const scaling = parallelScaling(s.concurrency ?? []);
  if (scaling && scaling.gain < 1.1)
    out.push(`Parallel requests did not pay: ${scaling.one.toFixed(1)} tok/s with 1 in flight, ${scaling.two.toFixed(1)} with 2 (this server may do better with --workers 1)`);
  if (s.citations) {
    const m = s.citations.primary;
    const all = `${s.citations.opened}/${s.citations.cited} (${pct(s.citations.opened, s.citations.cited)})`;
    out.push(m ? `Cited URLs opened during the run: ${m.path} ${m.opened}/${m.cited} (${pct(m.opened, m.cited)}); all deliverables ${all}` : `Cited URLs opened during the run: ${all}`);
  }
  const lost: string[] = [];
  if (s.total.lostSaves) lost.push(`${s.total.lostSaves} save${s.total.lostSaves === 1 ? '' : 's'} aborted (${tok(s.total.lostTokens)} tokens)`);
  if (s.total.contextOverflows) lost.push(`${s.total.contextOverflows} context overflow${s.total.contextOverflows === 1 ? '' : 's'}`);
  const q = s.total.searches ?? noSearches(); // absent in a RunStats from before searches were counted (a saved --json)
  if (q.failed) lost.push(`web search down for ${q.failed} of ${searchTotal(q)} queries${searchReason(s)}`);
  if (q.limited + q['not-sent']) lost.push(`${q.limited + q['not-sent']} of ${searchTotal(q)} search queries rate-limited`);
  if (s.total.damagedPages) lost.push(`${s.total.damagedPages} page${s.total.damagedPages === 1 ? '' : 's'} read with possibly damaged tables (not converted)`);
  const failed = FAIL_KINDS.filter((k) => s.failures[k] > 0).map((k) => `${s.failures[k]} ${k}`);
  if (failed.length) lost.push(`failed attempts: ${failed.join(', ')}`);
  const i = s.incidents ?? incidents([], NaN); // a RunStats from before incidents were counted (a saved --json)
  if (i.serverDowns) lost.push(`model server unreachable ${i.serverDowns} time${i.serverDowns === 1 ? '' : 's'} (${formatDuration(i.serverDownMs)} in all)`);
  if (i.chatSalvaged) lost.push(`${i.chatSalvaged} attempt${i.chatSalvaged === 1 ? '' : 's'} left findings in chat instead of files (saved for the retry)`);
  if (i.checksLost) lost.push(`${i.checksLost} final check${i.checksLost === 1 ? '' : 's'} lost to the server`);
  if (i.verdictsStale) lost.push('work merged after the last final check: its verdicts are shown as unknown');
  out.push(lost.length ? `Trouble: ${lost.join('; ')}` : 'Trouble: none (no lost saves, context overflows or failed attempts)');
  out.push(`More: \`ira stats ${s.id}\` and \`ira stats ${s.id} --tasks\``);
  return out;
}

/**
 * What RUN_REPORT.md takes from the logs: its health lines, the header's web line, the warning on top and how far the final
 * checks went. Fails open: whatever is
 * wrong with the logs, the report itself is written.
 */
export function reportNumbers(runDir: string): { health?: string[]; web?: string; alert?: string; checked?: CheckFacts; conflicts?: LateConflict[]; keptFailing?: KeptFailing[] } {
  try {
    const s = collectRunStats(runDir);
    return { health: healthLines(s), web: webLine(s), alert: searchAlert(s), checked: s.checked, conflicts: s.conflicts, keptFailing: s.keptFailing };
  } catch {
    return {};
  }
}

/** The most common error of the queries that failed, in brackets; empty when none was recorded. */
function searchReason(s: RunStats): string {
  const top = Object.entries(s.total.searchErrors ?? {}).sort((a, b) => b[1] - a[1])[0];
  return top ? ` (${top[0]})` : '';
}

/** One line for the report's header: how much of the web the run actually got. Undefined when it never tried. */
export function webLine(s: RunStats): string | undefined {
  const q = s.total.searches ?? noSearches();
  const n = searchTotal(q);
  const pages = s.pagesRead; // distinct: a page read in several parts is one page (Dec 1: 39 pages, shown as 61 "read")
  if (n === 0 && pages === 0) return undefined;
  return `Web: ${n ? `${searchAnswered(q)} of ${n} search queries answered` : 'no searches'}, ${pages} page${pages === 1 ? '' : 's'} read`;
}

/** For the top of the report: most of the run's searches got no answer, so its findings rest on pages it already knew of. */
export function searchAlert(s: RunStats): string | undefined {
  const q = s.total.searches ?? noSearches();
  const n = searchTotal(q);
  const answered = searchAnswered(q);
  if (n === 0 || answered * 2 >= n) return undefined;
  const why = q.failed ? searchReason(s) : ' (rate-limited)';
  return `**Web search answered ${answered === 0 ? 'none' : `only ${answered}`} of ${n} queries**${why}: findings rest on pages the agents already knew of or reached by links, so newer or lesser-known sources may be missing.`;
}

export interface Incidents {
  serverDowns: number;
  serverDownMs: number;
  chatSalvaged: number;
  staleWorktrees: number;
  checksLost: number;
  verdictsStale: boolean;
}

/** Counts the recoveries the loop logs: server pauses (and how long), salvaged chat, saved leftover worktrees, lost checks. */
export function incidents(events: any[], endMs: number): Incidents {
  const ts = (e: any) => Date.parse(e?.ts);
  const out: Incidents = { serverDowns: 0, serverDownMs: 0, chatSalvaged: 0, staleWorktrees: 0, checksLost: 0, verdictsStale: false };
  let downAt: number | undefined;
  for (const e of events) {
    if (e.type === 'server_down') {
      out.serverDowns++;
      downAt = ts(e);
    } else if ((e.type === 'server_up' || e.type === 'server_gave_up' || e.type === 'daemon_start') && downAt !== undefined) {
      out.serverDownMs += Math.max(0, ts(e) - downAt);
      downAt = undefined;
    } else if (e.type === 'chat_salvaged') out.chatSalvaged++;
    else if (e.type === 'stale_worktree_saved') out.staleWorktrees++;
    else if (e.type === 'final_verify_lost_to_server') out.checksLost++;
    else if (e.type === 'verdicts_stale') out.verdictsStale = true;
  }
  if (downAt !== undefined && Number.isFinite(endMs)) out.serverDownMs += Math.max(0, endMs - downAt);
  return out;
}

/**
 * Output throughput with 2 requests in flight against 1, when both were seen for at least 5 min: whether running workers
 * in parallel paid on this server. Coarse: each request's tokens are spread over its whole span, prefill included, so a
 * server that time-slices (Kapitsa: no batching, ~13.7 tok/s each while two share) can still show 1.28× here because its
 * single-request stretches are prefill-heavy. It does catch a server that gets slower with concurrency (Kapitsa Inkling
 * 25.4 → 12.2 tok/s, Nov 25); Splash Qwen batches (1.3–1.6×).
 */
export function parallelScaling(levels: Level[]): { one: number; two: number; gain: number } | undefined {
  const rate = (k: number) => {
    const l = levels.find((x) => x.k === k);
    return l && l.ms >= 5 * 60_000 ? l.tokens / (l.ms / 1000) : undefined;
  };
  const one = rate(1);
  const two = rate(2);
  return one && two ? { one, two, gain: two / one } : undefined;
}
