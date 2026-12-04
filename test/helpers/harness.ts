import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Board, type Task, type TaskResult } from '../../src/board.js';
import { DEFAULT_CONFIG, deepMerge, type IraConfig } from '../../src/config.js';
import { Journal } from '../../src/journal.js';
import { Orchestrator, persistBoard, type FinalVerifierHandle, type LoopDeps, type PlannerHandle, type RedTeamHandle, type SessionFactory, type VerifierHandle, type WorkerHandle } from '../../src/loop.js';
import type { DodReport, Finding, Verdict } from '../../src/agent/tools.js';
import { RunStore, createRun } from '../../src/run.js';
import { Workspace } from '../../src/workspace.js';
import { FakeAgent } from './fake-agent.js';

/** `{ pending }`: finish_task sent the result back once (quotes to fix) and the session ended before the second call (with `error`: on that error). */
export type WorkerOutcome = TaskResult | { pending: TaskResult; error?: string } | 'server-error' | 'context-overflow' | 'no-result' | undefined;

export interface PlannerCtx {
  board: Board;
  store: RunStore;
  persist: () => void;
  prompt: string;
}
export type PlannerScript = (call: number, ctx: PlannerCtx) => Promise<{ declare?: string } | void> | { declare?: string } | void;
export type WorkerScript = (task: Task, cwd: string, ctx: { attempt: number; prompt: string; agent: FakeAgent }) => Promise<WorkerOutcome> | WorkerOutcome;

export type VerifierOutcome = Partial<Verdict> | 'server-error' | 'no-verdict';
export type VerifierScript = (task: Task, ctx: { call: number; prompt: string; cwd: string; agent: FakeAgent }) => Promise<VerifierOutcome> | VerifierOutcome;

/** `text` is the message the fake received (the first prompt, or with `finalVerifierHearsAll` also the steer/finalize/nudge texts). */
export type FinalVerifierScript = (ctx: { call: number; prompt: string; text: string; agent: FakeAgent; cwd: string; store: RunStore; board: Board }) => Promise<DodReport | 'no-report' | 'server-error'> | DodReport | 'no-report' | 'server-error';
export type RedTeamOutcome = Finding[] | { findings: Finding[]; notChecked: string[] } | 'no-report' | 'server-error';
export type RedTeamScript = (ctx: { call: number; prompt: string; cwd: string; agent: FakeAgent }) => Promise<RedTeamOutcome> | RedTeamOutcome;

/** A final-verifier script that passes every criterion. */
export const passAll: FinalVerifierScript = ({ store }) => ({ items: store.meta.dod.map((d) => ({ id: d.id, status: 'pass' as const, evidence: `verified ${d.id}` })) });

export interface HarnessOptions {
  /** Enables final verification of the done-criteria; omit to leave it disabled. */
  finalVerifier?: FinalVerifierScript;
  /** Call the final-verifier script for every message, not only the first prompt (e.g. one that answers only when finalized). */
  finalVerifierHearsAll?: boolean;
  /** How long creating the final verifier's session takes (a real one resolves the model, loads extensions, ...). */
  finalVerifierStartMs?: number;
  /** Enables the red-team pass; omit to leave it disabled. */
  redTeam?: RedTeamScript;
  /** Enables the verifier; called once per verification. Omit to leave the verifier disabled. */
  verifier?: VerifierScript;
  workers?: number;
  /** Milliseconds from now until the deadline (negative = already passed). Default 1h. */
  deadlineMs?: number;
  check?: string;
  repoPath?: string;
  cfg?: Record<string, unknown>;
  planner: PlannerScript;
  worker: WorkerScript;
  serverUp?: () => Promise<boolean>;
  waitServer?: LoopDeps['waitServer'];
  rankNotes?: LoopDeps['rankNotes'];
  /** Pre-populate before run() (e.g. crash-recovery tests). */
  seed?: (board: Board, store: RunStore) => void;
}

export interface Harness {
  tmp: string;
  store: RunStore;
  board: Board;
  ws: Workspace;
  journal: Journal;
  orch: Orchestrator;
  plannerCalls: number;
  plannerPrompts: string[];
  /** Each planner call's `topup` (a plan existed already). */
  plannerTopups: boolean[];
  workerPrompts: Map<string, string[]>;
  verifierPrompts: string[];
  finalPrompts: string[];
  redPrompts: string[];
  maxConcurrent: number;
  events(): any[];
  /**
   * Move the deadline to `ms` from now, in a run that counts as an hour old (so no share-of-the-run cap binds). A script
   * calls it once what the test needs is running: the order of events then never depends on how long git took. Five
   * tests with a fixed 2.4 s deadline failed whenever the CPU was starved (Dec 1), on every version.
   */
  endsIn(ms: number): void;
  cleanup(): void;
}

export const TEST_PLAN = { dod: [{ id: 'd1', text: 'The thing exists', status: 'unknown' as const }], deliverables: ['out.txt'] };

export async function makeHarness(o: HarnessOptions): Promise<Harness> {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ira-loop-test-')));
  const cfg: IraConfig = deepMerge(structuredClone(DEFAULT_CONFIG), { budgets: { finalizeGraceMs: 100 }, verifier: { enabled: !!o.verifier }, finalVerify: { enabled: !!o.finalVerifier }, redTeam: { enabled: !!o.redTeam }, ...(o.cfg ?? {}) });
  const deadline = new Date(Date.now() + (o.deadlineMs ?? 3_600_000));
  const meta0 = createRun({ home: tmp, objective: 'Test objective', deadline, workers: o.workers ?? 1, check: o.check, repoPath: o.repoPath });
  const { ws } = await Workspace.init({ runDir: meta0.runDir, slug: meta0.slug, objective: meta0.objective, repoPath: o.repoPath });
  const store = RunStore.open(meta0.runDir);
  // The deadline counts from here: creating the workspace must not come out of a short one.
  store.update({ branch: ws.branch, baseSha: ws.baseSha, ...(o.deadlineMs !== undefined ? { deadline: new Date(Date.now() + o.deadlineMs).toISOString() } : {}) });
  const board = new Board(cfg.maxAttempts);
  o.seed?.(board, store);
  const journal = new Journal(store.paths);

  const h = { plannerCalls: 0, plannerPrompts: [] as string[], plannerTopups: [] as boolean[], workerPrompts: new Map<string, string[]>(), verifierPrompts: [] as string[], finalPrompts: [] as string[], redPrompts: [] as string[], maxConcurrent: 0 };
  let live = 0;

  const factory: SessionFactory = {
    async worker({ task, cwd, prompt }): Promise<WorkerHandle> {
      const prompts = h.workerPrompts.get(task.id) ?? [];
      prompts.push(prompt);
      h.workerPrompts.set(task.id, prompts);
      let result: TaskResult | undefined;
      let pending: TaskResult | undefined;
      const guard = { finalizing: false };
      const agent = new FakeAgent(async (text, ag) => {
        if (text !== prompt) return; // nudge / finalize prompts: the fake never reacts
        live++;
        h.maxConcurrent = Math.max(h.maxConcurrent, live);
        try {
          const out = await o.worker(task, cwd, { attempt: task.attempts, prompt, agent: ag });
          ag.tool();
          if (out === 'server-error') ag.turn(5, { stopReason: 'error', errorMessage: 'fetch failed' });
          else if (out === 'context-overflow') ag.turn(0, { stopReason: 'error', errorMessage: '400: {"message":"prompt exceeds the context window","type":"invalid_request_error","code":"context_length_exceeded"}' });
          else if (out && typeof out === 'object' && 'pending' in out) {
            pending = out.pending;
            if (out.error) ag.turn(5, { stopReason: 'error', errorMessage: out.error });
            else ag.turn(50);
          } else {
            ag.turn(50);
            if (out && out !== 'no-result') result = out;
          }
        } finally {
          live--;
        }
      });
      return { agent, guard, result: () => result, pending: () => pending, sessionFile: () => `fake-${task.id}.jsonl`, dispose() {} };
    },
    async finalVerifier({ cwd, prompt }): Promise<FinalVerifierHandle> {
      h.finalPrompts.push(prompt);
      const call = h.finalPrompts.length;
      if (o.finalVerifierStartMs) await new Promise((r) => setTimeout(r, o.finalVerifierStartMs));
      let report: DodReport | undefined;
      const agent = new FakeAgent(async (text, ag) => {
        if (text !== prompt && !o.finalVerifierHearsAll) return;
        const out = await o.finalVerifier!({ call, prompt, text, agent: ag, cwd, store, board });
        ag.tool();
        if (out === 'server-error') return void ag.turn(5, { stopReason: 'error', errorMessage: 'fetch failed' });
        ag.turn(40);
        if (out !== 'no-report') report = out;
      });
      return { agent, guard: { finalizing: false }, report: () => report, sessionFile: () => `fake-final-${call}.jsonl`, dispose() {} };
    },
    async redTeam({ cwd, prompt }): Promise<RedTeamHandle> {
      h.redPrompts.push(prompt);
      const call = h.redPrompts.length;
      let findings: Finding[] | undefined;
      let notChecked: string[] | undefined;
      const agent = new FakeAgent(async (text, ag) => {
        if (text !== prompt) return;
        const out = await o.redTeam!({ call, prompt, cwd, agent: ag });
        ag.tool();
        if (out === 'server-error') return void ag.turn(5, { stopReason: 'error', errorMessage: 'fetch failed' });
        ag.turn(40);
        if (Array.isArray(out)) findings = out;
        else if (out !== 'no-report') ({ findings, notChecked } = out);
      });
      return { agent, guard: { finalizing: false }, findings: () => findings, notChecked: () => notChecked, sessionFile: () => `fake-redteam-${call}.jsonl`, dispose() {} };
    },
    async verifier({ task, cwd, prompt }): Promise<VerifierHandle> {
      h.verifierPrompts.push(prompt);
      const call = h.verifierPrompts.length;
      let verdict: Verdict | undefined;
      const agent = new FakeAgent(async (text, ag) => {
        if (text !== prompt) return;
        const out = await o.verifier!(task, { call, prompt, cwd, agent: ag });
        ag.tool();
        if (out === 'server-error') ag.turn(5, { stopReason: 'error', errorMessage: 'fetch failed' });
        else {
          ag.turn(20);
          if (out !== 'no-verdict') verdict = { pass: true, issues: [], concerns: [], evidence: 'ok', ...out };
        }
      });
      return { agent, guard: { finalizing: false }, verdict: () => verdict, sessionFile: () => `fake-${task.id}-verify-${call}.jsonl`, dispose() {} };
    },
    async planner({ prompt, topup }): Promise<PlannerHandle> {
      h.plannerPrompts.push(prompt);
      h.plannerTopups.push(topup);
      const call = ++h.plannerCalls;
      let declared: string | undefined;
      let acted = false;
      const guard = { finalizing: false };
      const fingerprint = () => JSON.stringify([board.toJSON(), store.meta.dod, store.meta.approach]);
      const agent = new FakeAgent(async (_t, ag) => {
        const before = fingerprint();
        const r = await o.planner(call, { board, store, persist: () => persistBoard(store, board), prompt });
        persistBoard(store, board);
        ag.tool();
        ag.turn(30);
        if (r && r.declare) declared = r.declare;
        acted = fingerprint() !== before || !!declared; // mirrors the real tools' action counter
      });
      return { agent, guard, declared: () => declared, actions: () => (acted ? 1 : 0), sessionFile: () => `fake-planner-${call}.jsonl`, dispose() {} };
    },
  };

  const orch = new Orchestrator({
    store,
    board,
    ws,
    journal,
    cfg,
    factory,
    promptCtx: () => ({ meta: store.meta }),
    serverUp: o.serverUp ?? (async () => true),
    rankNotes: o.rankNotes,
    waitServer: o.waitServer,
    tickMs: 5,
  });

  return {
    tmp,
    store,
    board,
    ws,
    journal,
    orch,
    get plannerCalls() { return h.plannerCalls; },
    get plannerPrompts() { return h.plannerPrompts; },
    get plannerTopups() { return h.plannerTopups; },
    get workerPrompts() { return h.workerPrompts; },
    get verifierPrompts() { return h.verifierPrompts; },
    get finalPrompts() { return h.finalPrompts; },
    get redPrompts() { return h.redPrompts; },
    get maxConcurrent() { return h.maxConcurrent; },
    events: () => {
      try {
        return fs.readFileSync(store.paths.events, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },
    endsIn: (ms) => void store.update({ startedAt: new Date(Date.now() - 3_600_000).toISOString(), deadline: new Date(Date.now() + ms).toISOString() }),
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}

export const done = (summary = 'ok', extra: Partial<TaskResult> = {}): TaskResult => ({ status: 'done', summary, assumptions: [], followups: [], ...extra });
export const write = (cwd: string, rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
  fs.writeFileSync(path.join(cwd, rel), content);
};
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
