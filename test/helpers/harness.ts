import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Board, type Task, type TaskResult } from '../../src/board.js';
import { DEFAULT_CONFIG, deepMerge, type IraConfig } from '../../src/config.js';
import { Journal } from '../../src/journal.js';
import { Orchestrator, persistBoard, type LoopDeps, type PlannerHandle, type SessionFactory, type WorkerHandle } from '../../src/loop.js';
import { RunStore, createRun } from '../../src/run.js';
import { Workspace } from '../../src/workspace.js';
import { FakeAgent } from './fake-agent.js';

export type WorkerOutcome = TaskResult | 'server-error' | 'no-result' | undefined;

export interface PlannerCtx {
  board: Board;
  store: RunStore;
  persist: () => void;
  prompt: string;
}
export type PlannerScript = (call: number, ctx: PlannerCtx) => Promise<{ declare?: string } | void> | { declare?: string } | void;
export type WorkerScript = (task: Task, cwd: string, ctx: { attempt: number; prompt: string; agent: FakeAgent }) => Promise<WorkerOutcome> | WorkerOutcome;

export interface HarnessOptions {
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
  workerPrompts: Map<string, string[]>;
  maxConcurrent: number;
  events(): any[];
  cleanup(): void;
}

export const TEST_PLAN = { dod: [{ id: 'd1', text: 'The thing exists', status: 'unknown' as const }], deliverables: ['out.txt'] };

export async function makeHarness(o: HarnessOptions): Promise<Harness> {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ira-loop-test-')));
  const cfg: IraConfig = deepMerge(structuredClone(DEFAULT_CONFIG), { budgets: { finalizeGraceMs: 100 }, ...(o.cfg ?? {}) });
  const deadline = new Date(Date.now() + (o.deadlineMs ?? 3_600_000));
  const meta0 = createRun({ home: tmp, objective: 'Test objective', deadline, workers: o.workers ?? 1, check: o.check, repoPath: o.repoPath });
  const { ws } = await Workspace.init({ runDir: meta0.runDir, slug: meta0.slug, objective: meta0.objective, repoPath: o.repoPath });
  const store = RunStore.open(meta0.runDir);
  store.update({ branch: ws.branch, baseSha: ws.baseSha });
  const board = new Board(cfg.maxAttempts);
  o.seed?.(board, store);
  const journal = new Journal(store.paths);

  const h = { plannerCalls: 0, plannerPrompts: [] as string[], workerPrompts: new Map<string, string[]>(), maxConcurrent: 0 };
  let live = 0;

  const factory: SessionFactory = {
    async worker({ task, cwd, prompt }): Promise<WorkerHandle> {
      const prompts = h.workerPrompts.get(task.id) ?? [];
      prompts.push(prompt);
      h.workerPrompts.set(task.id, prompts);
      let result: TaskResult | undefined;
      const guard = { finalizing: false };
      const agent = new FakeAgent(async (text, ag) => {
        if (text !== prompt) return; // nudge / finalize prompts: the fake never reacts
        live++;
        h.maxConcurrent = Math.max(h.maxConcurrent, live);
        try {
          const out = await o.worker(task, cwd, { attempt: task.attempts, prompt, agent: ag });
          ag.tool();
          if (out === 'server-error') ag.turn(5, { stopReason: 'error', errorMessage: 'fetch failed' });
          else {
            ag.turn(50);
            if (out && out !== 'no-result') result = out;
          }
        } finally {
          live--;
        }
      });
      return { agent, guard, result: () => result, sessionFile: () => `fake-${task.id}.jsonl`, dispose() {} };
    },
    async planner({ prompt }): Promise<PlannerHandle> {
      h.plannerPrompts.push(prompt);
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
      return { agent, guard, declared: () => declared, actions: () => (acted ? 1 : 0), dispose() {} };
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
    get workerPrompts() { return h.workerPrompts; },
    get maxConcurrent() { return h.maxConcurrent; },
    events: () => {
      try {
        return fs.readFileSync(store.paths.events, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}

export const done = (summary = 'ok', extra: Partial<TaskResult> = {}): TaskResult => ({ status: 'done', summary, assumptions: [], followups: [], ...extra });
export const write = (cwd: string, rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
  fs.writeFileSync(path.join(cwd, rel), content);
};
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
