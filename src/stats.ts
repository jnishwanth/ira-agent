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
import { RunStore, runPaths } from './run.js';

export const ERROR_KINDS = ['validation', 'blocked', 'aborted', 'no-match', 'exit', 'other'] as const;
/** validation/blocked/aborted/no-match are tool-use problems; `exit` (bash non-zero) is often the model doing its job (a failing test). */
export type ErrorKind = (typeof ERROR_KINDS)[number];

export const PAGE_OUTCOMES = ['ok', 'thin', 'not-found', 'blocked', 'server', 'no-response', 'other', 'unknown'] as const;
/** Why a fetched page failed. `unknown`: saved before the web extension recorded HTTP codes. */
export type PageOutcome = (typeof PAGE_OUTCOMES)[number];

export type StatsRole = Role | 'unknown';
export const ROLE_ORDER: StatsRole[] = ['preflight', 'planner', 'worker', 'verifier', 'finalverify', 'redteam', 'unknown'];

/** [start, end] in epoch ms. */
export type Interval = [number, number];

export interface SessionStats {
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  /** Thinking tokens (counted inside `output`). Undefined when the provider never reported them: shown as n/a, not 0%. */
  reasoning?: number;
  thinkingLevel?: string;
  intervals: Interval[];
  toolCalls: number;
  errors: Record<ErrorKind, number>;
  /** Same tool, same arguments AND same result as an earlier call in the session: nothing new was learned. */
  wastedRepeats: number;
  pages: Record<PageOutcome, number>;
}

export interface RoleStats extends Omit<SessionStats, 'intervals' | 'thinkingLevel'> {
  sessions: number;
  thinkingLevels: string[];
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
}

const zeros = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
const emptySession = (): SessionStats => ({ turns: 0, input: 0, output: 0, cacheRead: 0, intervals: [], toolCalls: 0, errors: zeros(ERROR_KINDS), wastedRepeats: 0, pages: zeros(PAGE_OUTCOMES) });
const emptyRole = (): RoleStats => ({ sessions: 0, turns: 0, input: 0, output: 0, cacheRead: 0, toolCalls: 0, errors: zeros(ERROR_KINDS), wastedRepeats: 0, pages: zeros(PAGE_OUTCOMES), thinkingLevels: [] });

/** JSON with object keys sorted, so `{a,b}` and `{b,a}` arguments count as the same call. */
const stable = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));

export function classifyError(tool: string, text: string): ErrorKind {
  const t = text.trimStart();
  if (t.startsWith('Validation failed for tool')) return 'validation'; // pi's argument validation
  if (Object.values(BLOCK_REASONS).some((p) => t.startsWith(p))) return 'blocked';
  if (t.startsWith('Operation aborted')) return 'aborted'; // IRA's budget / wrap-up abort
  if (tool === 'edit' && t.startsWith('Could not find')) return 'no-match';
  if (tool === 'bash' && /Command exited with code \d+\s*$/.test(t)) return 'exit';
  return 'other';
}

/** One web_fetch page from its saved `details.pages` entry. */
export function pageOutcome(p: { status?: string; code?: number | null; notFound?: boolean }): PageOutcome {
  if (p.status === 'ok') return 'ok';
  if (p.status === 'thin') return 'thin';
  if (!('code' in p)) return 'unknown'; // saved before the extension wrote `code` (it writes null for "no response")
  if (p.notFound) return 'not-found'; // includes soft 404s, which answer 200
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
 * Total time covered by at least one interval. Overlapping intervals count once: with K sessions sharing one serial
 * model, a turn's duration includes time spent queued behind other sessions, so summing them overcounts.
 */
export function busyMs(intervals: Interval[]): number {
  if (intervals.length === 0) {
    return 0;
  }
  const sortedIntervals = [...intervals].sort((a, b) => a[0] - b[0]);
  let ms = 0;
  // Plain numbers, not a reference to an interval: merging must not write into the caller's tuples.
  let [start, end] = sortedIntervals[0];
  for (const i of sortedIntervals) {
    if (end < i[0]) {
      ms += end - start;
      [start, end] = i;
    } else {
      end = Math.max(i[1], end);
    }
  }
  return ms + end - start;
}

/** Parse one pi session file (JSONL lines). Unparsable lines are skipped: a live run's last line may be half-written. */
export function readSession(lines: string[]): SessionStats {
  const s = emptySession();
  const calls = new Map<string, string>();
  const seen = new Set<string>();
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
      if (typeof u.reasoning === 'number') s.reasoning = (s.reasoning ?? 0) + u.reasoning;
      // message.timestamp is when the request started; the entry's timestamp is when the message was written (its end).
      const start = Number(m.timestamp);
      const end = Date.parse(e.timestamp);
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) s.intervals.push([start, end]);
      for (const c of m.content ?? []) {
        if (c?.type !== 'toolCall') continue;
        s.toolCalls++;
        calls.set(c.id, `${c.name}\0${stable(c.arguments)}`);
      }
    } else if (m.role === 'toolResult') {
      const text = (m.content ?? []).filter((c: any) => c?.type === 'text').map((c: any) => c.text).join('');
      if (m.isError) s.errors[classifyError(m.toolName, text)]++;
      const call = calls.get(m.toolCallId);
      if (call !== undefined) {
        const key = `${call}\0${text}`;
        if (seen.has(key)) s.wastedRepeats++;
        else seen.add(key);
      }
      if (m.toolName === 'web_fetch') for (const p of m.details?.pages ?? []) s.pages[pageOutcome(p)]++;
    }
  }
  return s;
}

function addTo(r: RoleStats, s: SessionStats): void {
  r.sessions++;
  r.turns += s.turns;
  r.input += s.input;
  r.output += s.output;
  r.cacheRead += s.cacheRead;
  if (s.reasoning !== undefined) r.reasoning = (r.reasoning ?? 0) + s.reasoning;
  r.toolCalls += s.toolCalls;
  r.wastedRepeats += s.wastedRepeats;
  for (const k of ERROR_KINDS) r.errors[k] += s.errors[k];
  for (const k of PAGE_OUTCOMES) r.pages[k] += s.pages[k];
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
  const intervals: Interval[] = [];
  for (const folder of entries(p.sessions, true)) {
    const role = roleOf.get(folder) ?? roleFromFolder(folder);
    for (const file of entries(path.join(p.sessions, folder), false)) {
      const s = readSession(lines(path.join(p.sessions, folder, file)));
      intervals.push(...s.intervals);
      addTo((roles[role] ??= emptyRole()), s);
      addTo(total, s);
    }
  }

  const tasks = { done: 0, retry: 0, failed: 0, requeued: 0 };
  for (const e of events) if (e.type === 'task_end' && e.outcome in tasks) tasks[e.outcome as keyof typeof tasks]++;

  const start = Date.parse(events.find((e) => e.type === 'daemon_start')?.ts ?? '');
  const runEnd = events.findLast((e) => e.type === 'run_end')?.ts;
  const running = meta.status === 'running' || meta.status === 'paused';
  const end = runEnd ? Date.parse(runEnd) : running ? now : Date.parse(events.at(-1)?.ts ?? '');
  const wallMs = Number.isFinite(start) && Number.isFinite(end) ? end - start : undefined;
  // Busy time is measured over the wall-clock window, so busy ≤ wall. Preflight runs before daemon_start: counting it
  // made the Nov 16 run (1h54m wall) look 2h00m busy, though only 110.6 of its 121 busy minutes were inside the run.
  const inWindow = (i: Interval): Interval => (wallMs === undefined ? [i[0], i[1]] : [Math.max(i[0], start), Math.min(i[1], end)]);
  const busy = busyMs(intervals.map(inWindow).filter(([a, b]) => b > a));

  return { id: meta.id, objective: meta.objective, status: meta.status, wallMs, busyMs: busy, tasks, total, roles };
}

// ------------------------------------------------------------------------------------------- rendering

const tok = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const pct = (a: number | undefined, b: number) => (a === undefined || b === 0 ? 'n/a' : `${Math.round((100 * a) / b)}%`);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const failed = (pages: Record<PageOutcome, number>) => PAGE_OUTCOMES.filter((k) => k !== 'ok' && k !== 'thin').reduce((a, k) => a + pages[k], 0);

type Row = [label: string, ...values: string[]];

/** One column per run. Error kinds and failure reasons get a row only if some run has one; a role missing from a run shows "—". */
export function renderStats(runs: RunStats[]): string {
  const rows: Row[] = [];
  const row = (label: string, f: (r: RunStats) => string) => rows.push([label, ...runs.map(f)]);

  row('', (r) => clip(r.id, 30));
  row('objective', (r) => clip(r.objective.replace(/\s+/g, ' '), 30));
  row('status', (r) => r.status);
  row('wall clock', (r) => (r.wallMs === undefined ? 'n/a' : formatDuration(r.wallMs)));
  row('model busy', (r) => `${formatDuration(r.busyMs)}${r.wallMs ? ` (${pct(r.busyMs, r.wallMs)} of wall)` : ''}`);
  row('output tok/s while busy', (r) => (r.busyMs > 0 ? (r.total.output / (r.busyMs / 1000)).toFixed(1) : 'n/a'));
  row('tasks done/retry/failed', (r) => `${r.tasks.done}/${r.tasks.retry}/${r.tasks.failed}${r.tasks.requeued ? ` +${r.tasks.requeued} requeued` : ''}`);
  row('output tokens', (r) => tok(r.total.output));
  row('thinking share', (r) => pct(r.total.reasoning, r.total.output));
  row('prompt cache hit', (r) => pct(r.total.cacheRead, r.total.cacheRead + r.total.input));
  row('web pages ok/thin/failed', (r) => `${r.total.pages.ok}/${r.total.pages.thin}/${failed(r.total.pages)}`);
  for (const k of PAGE_OUTCOMES.filter((k) => k !== 'ok' && k !== 'thin' && runs.some((r) => r.total.pages[k] > 0))) {
    row(`  failed: ${k === 'unknown' ? 'reason n/a' : k}`, (r) => String(r.total.pages[k]));
  }

  for (const role of ROLE_ORDER.filter((role) => runs.some((r) => r.roles[role]))) {
    const of = (f: (s: RoleStats) => string) => (r: RunStats) => (r.roles[role] ? f(r.roles[role]!) : '—');
    rows.push([`── ${role}`, ...runs.map(() => '')]);
    row('sessions / turns', of((s) => `${s.sessions} / ${s.turns}`));
    row('output tokens', of((s) => tok(s.output)));
    row('thinking', of((s) => `${pct(s.reasoning, s.output)}${s.thinkingLevels.length ? ` (${s.thinkingLevels.join('/')})` : ''}`));
    row('tool calls', of((s) => String(s.toolCalls)));
    for (const k of ERROR_KINDS.filter((k) => runs.some((r) => (r.roles[role]?.errors[k] ?? 0) > 0))) row(`errors: ${k}`, of((s) => String(s.errors[k])));
    if (runs.some((r) => (r.roles[role]?.wastedRepeats ?? 0) > 0)) row('wasted repeats', of((s) => String(s.wastedRepeats)));
  }

  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}
