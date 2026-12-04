import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, isPidDead, readJson, runTimestamp, slugify } from './fsutil.js';

export type RunStatus = 'running' | 'paused' | 'completed' | 'stopped' | 'failed';
export type Phase = 'preflight' | 'work' | 'final-verify' | 'red-team' | 'wrap-up' | 'done';

export interface DodItem {
  id: string;
  text: string;
  status: 'unknown' | 'pass' | 'fail';
  evidence?: string;
}

export interface RunMeta {
  id: string;
  slug: string;
  objective: string;
  runDir: string;
  repoPath?: string;
  branch: string;
  baseSha?: string;
  status: RunStatus;
  phase: Phase;
  startedAt: string;
  endedAt?: string;
  /** Absolute ISO deadline (`--until` / `--max-time`). */
  deadline: string;
  pid?: number;
  workers: number;
  /** Run-level check command (e.g. `npm test`). */
  check?: string;
  /** Date, machine, model and tools (facts.ts), collected when the run was made and never changed. Absent in older runs. */
  facts?: string[];
  approach?: string;
  deliverables: string[];
  dod: DodItem[];
  /**
   * `stopped`: the user stopped the run before the red team reported, so `findings` is not a clean bill. `late`: its
   * material findings came too late to fix, and their fix tasks never started. `reported`: it delivered its findings, so
   * none means it found none. `skipped`: why it did not run. `fixes`: the fix task of each finding, if it got one.
   */
  redTeam: { ran?: boolean; reported?: boolean; skipped?: string; stopped?: boolean; late?: boolean; findings: string[]; taskIds: string[]; fixes?: Array<string | null>; notChecked?: string[] };
  /** The branch head the done-criteria verdicts are about: kept here, so a resumed run still knows when they are out of date. */
  verdictHead?: string;
  /** The last final verification's leftovers: checks it meant to do but did not get to before it had to stop. */
  finalVerify?: { notChecked: string[] };
  /** At the last final verification: URLs cited in the deliverables, how many no web_fetch in the run opened, and the first 30. */
  citations?: { cited: number; unopenedCount: number; unopened: string[]; primary?: { path: string; cited: number; unopenedCount: number; unopened: string[] } };
  /** Traces of IRA's process in the main deliverable at final verification (src/traces.ts); lists keep the first 10. */
  traces?: { path: string; processCount: number; process: string[]; files: string[]; noAnswerFirst?: { later?: { heading: string; atPct: number } } };
  /**
   * Quotes in the main deliverable that are on nothing the run read, at final verification (src/quotes.ts): on no page,
   * fetch, PDF or curl result, or only in search snippets. Lists keep the first 10.
   */
  quotes?: { path: string; checked: number; notFoundCount: number; notFound: string[]; snippetCount: number; snippetOnly: string[] };
  /** How much the result depends on a choice each worker note made (rank.ts), for ordering the report's notes. */
  noteScores?: Array<{ text: string; score: number }>;
  tokens: { input: number; output: number };
  consecutiveFailures: number;
  stopReason?: string;
}

export interface RunPaths {
  runDir: string;
  state: string; // .ira dir
  meta: string;
  plan: string;
  board: string;
  journal: string;
  assumptions: string;
  events: string;
  sessions: string;
  attempts: string;
  seatbelt: string;
  agentDir: string;
  daemonLog: string;
  ws: string;
  wt: string;
  report: string;
  stopFlag: string;
  /** Every web page the run read, whole (the web extension writes them, WEB_PAGES_DIR). */
  pages: string;
  /** One line per saved page (file, status, url, title), written for the final verifier (quotes.ts pagesIndex). */
  pagesIndex: string;
}

export function runPaths(runDir: string): RunPaths {
  const state = path.join(runDir, '.ira');
  return {
    runDir,
    state,
    meta: path.join(state, 'run.json'),
    plan: path.join(state, 'plan.md'),
    board: path.join(state, 'board.json'),
    journal: path.join(state, 'journal.md'),
    assumptions: path.join(state, 'assumptions.md'),
    events: path.join(state, 'events.jsonl'),
    sessions: path.join(state, 'sessions'),
    attempts: path.join(state, 'attempts'),
    seatbelt: path.join(state, 'seatbelt.sb'),
    agentDir: path.join(state, 'agent'),
    daemonLog: path.join(state, 'daemon.log'),
    ws: path.join(runDir, 'ws'),
    wt: path.join(runDir, 'wt'),
    report: path.join(runDir, 'RUN_REPORT.md'),
    stopFlag: path.join(state, 'STOP'),
    pages: path.join(state, 'pages'),
    pagesIndex: path.join(state, 'pages-index.tsv'),
  };
}

export interface NewRun {
  home: string;
  objective: string;
  deadline: Date;
  workers: number;
  repoPath?: string;
  check?: string;
  now?: Date;
}

/** Create the run directory + run.json. The workspace (git) is initialised separately. */
export function createRun(n: NewRun): RunMeta {
  const now = n.now ?? new Date();
  const slug = slugify(n.objective);
  let id = `${runTimestamp(now)}-${slug}`;
  for (let i = 2; fs.existsSync(path.join(n.home, 'runs', id)); i++) id = `${runTimestamp(now)}-${slug}-${i}`;
  const runDir = path.join(n.home, 'runs', id);
  const p = runPaths(runDir);
  for (const d of [p.state, p.sessions, p.attempts]) fs.mkdirSync(d, { recursive: true });
  const meta: RunMeta = {
    id,
    slug,
    objective: n.objective.trim(),
    runDir,
    repoPath: n.repoPath,
    branch: '',
    status: 'running',
    phase: 'preflight',
    startedAt: now.toISOString(),
    deadline: n.deadline.toISOString(),
    workers: n.workers,
    check: n.check,
    deliverables: [],
    dod: [],
    redTeam: { findings: [], taskIds: [] },
    tokens: { input: 0, output: 0 },
    consecutiveFailures: 0,
  };
  atomicWriteJson(p.meta, meta);
  return meta;
}

export class RunStore {
  readonly paths: RunPaths;
  private _meta: RunMeta;

  private constructor(meta: RunMeta) {
    this._meta = meta;
    this.paths = runPaths(meta.runDir);
  }

  static open(runDir: string): RunStore {
    const meta = readJson<RunMeta>(runPaths(runDir).meta);
    if (!meta) throw new Error(`Not an IRA run directory (no .ira/run.json): ${runDir}`);
    return new RunStore(meta);
  }

  static from(meta: RunMeta): RunStore {
    return new RunStore(meta);
  }

  get meta(): Readonly<RunMeta> {
    return this._meta;
  }

  update(patch: Partial<RunMeta> | ((m: RunMeta) => void)): RunMeta {
    if (typeof patch === 'function') patch(this._meta);
    else Object.assign(this._meta, patch);
    atomicWriteJson(this.paths.meta, this._meta);
    return this._meta;
  }

  addTokens(input: number, output: number): void {
    this.update((m) => {
      m.tokens.input += input;
      m.tokens.output += output;
    });
  }

  msUntilDeadline(now = Date.now()): number {
    return Date.parse(this._meta.deadline) - now;
  }

  /** `ira stop` drops this flag; the daemon polls it. */
  stopRequested(): boolean {
    return fs.existsSync(this.paths.stopFlag);
  }
}

/** A run's daemon is alive: running, or paused while the model server is down (it waits), and its process exists. */
export function isRunAlive(meta: Pick<RunMeta, 'status' | 'pid'>): boolean {
  return (meta.status === 'running' || meta.status === 'paused') && !!meta.pid && !isPidDead(meta.pid);
}

export interface RunSummary {
  meta: RunMeta;
  alive: boolean;
}

/**
 * All runs, newest first. A run marked running whose daemon is dead is reported as not alive. `runDir` is the folder
 * the run was found in, not the one saved in run.json: a run folder that was moved or renamed is read where it is now.
 */
export function listRuns(home: string): RunSummary[] {
  const root = path.join(home, 'runs');
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root)
    .map((d): RunMeta | undefined => {
      const meta = readJson<RunMeta>(runPaths(path.join(root, d)).meta);
      return meta && { ...meta, runDir: path.join(root, d) };
    })
    .filter((m): m is RunMeta => !!m)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .map((meta) => ({ meta, alive: isRunAlive(meta) }));
}

/** Resolve a user-supplied run reference: absolute path, exact id, unique id fragment, or latest if omitted. */
export function resolveRun(home: string, ref?: string): RunMeta {
  if (ref && fs.existsSync(path.join(ref, '.ira', 'run.json'))) return { ...RunStore.open(path.resolve(ref)).meta, runDir: path.resolve(ref) };
  const runs = listRuns(home);
  if (runs.length === 0) throw new Error(`No runs found in ${path.join(home, 'runs')}`);
  if (!ref) return runs[0].meta;
  const exact = runs.find((r) => r.meta.id === ref);
  if (exact) return exact.meta;
  const hits = runs.filter((r) => r.meta.id.includes(ref));
  if (hits.length === 1) return hits[0].meta;
  if (hits.length === 0) throw new Error(`No run matches "${ref}"`);
  throw new Error(`"${ref}" is ambiguous: ${hits.slice(0, 5).map((r) => r.meta.id).join(', ')}`);
}
