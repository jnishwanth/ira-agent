/**
 * The orchestration loop: keeps K worker sessions in flight on the task board, runs one planner at a
 * time to (re)fill it, turns every accepted task into a commit on the run branch, and wraps up with a
 * deterministic MORNING.md. All model access goes through the injected SessionFactory (fakes in tests).
 */
import fs from 'node:fs';
import { Board, type Task, type TaskResult } from './board.js';
import type { IraConfig } from './config.js';
import { atomicWriteJson, atomicWriteString } from './fsutil.js';
import { Journal, journalEntryForTask, renderMorning } from './journal.js';
import type { RunStore } from './run.js';
import { gateTask, runCheck } from './verify.js';
import { Workspace } from './workspace.js';
import { runAgent, type AgentLike, type AgentRunResult, type RunBudgets } from './agent/run-agent.js';
import { buildPlannerPrompt, buildWorkerPrompt, type PromptContext } from './agent/prompts.js';
import { waitForServer } from './server.js';

export interface WorkerHandle {
  agent: AgentLike;
  guard: { finalizing: boolean };
  result(): TaskResult | undefined;
  sessionFile?(): string | undefined;
  dispose(): void;
}
export interface PlannerHandle {
  agent: AgentLike;
  guard: { finalizing: boolean };
  /** Evidence string if the planner called declare_objective_complete. */
  declared(): string | undefined;
  /** Number of successful planning actions taken (tools that changed the plan or board). */
  actions(): number;
  dispose(): void;
}
export interface SessionFactory {
  worker(input: { task: Task; cwd: string; prompt: string }): Promise<WorkerHandle>;
  planner(input: { prompt: string; cwd: string }): Promise<PlannerHandle>;
}

export function persistBoard(store: RunStore, board: Board): void {
  atomicWriteJson(store.paths.board, board.toJSON());
}

export interface LoopDeps {
  store: RunStore;
  board: Board;
  ws: Workspace;
  journal: Journal;
  cfg: IraConfig;
  factory: SessionFactory;
  promptCtx: () => PromptContext;
  serverUp: () => Promise<boolean>;
  /** Block until the model server is back; false if it never returned. Defaults to polling serverUp. */
  waitServer?: (signal: AbortSignal) => Promise<boolean>;
  check?: typeof runCheck;
  tickMs?: number;
  /** Hook for the final-verification / red-team phases (M4). Runs after the planner declares completion. */
  finalize?: () => Promise<void>;
}

export type RunEnd = 'completed' | 'stopped' | 'failed';

const HARD_STOP_BEFORE_DEADLINE_MS = 3 * 60_000;

export function wrapUpReserveMs(cfg: IraConfig, totalMs: number): number {
  return Math.min(Math.max(cfg.wrapUp.reserveMinMs, cfg.wrapUp.reserveFraction * totalMs), totalMs * 0.25);
}

export class Orchestrator {
  private readonly running = new Map<string, Promise<void>>();
  private planner?: Promise<void>;
  private plannerNotes: string[] = [];
  private plannerDirty = true;
  private emptyPlans = 0;
  private replannedForFailures = false;
  private declared?: string;
  private stopping?: string;
  private serverDown = false;
  private readonly hardStop = new AbortController();

  constructor(private d: LoopDeps) {}

  private persist() {
    persistBoard(this.d.store, this.d.board);
  }
  private event(type: string, data: Record<string, unknown> = {}) {
    this.d.journal.event(type, data);
  }

  private get workerBudgets(): RunBudgets {
    const b = this.d.cfg.budgets;
    return { outputTokens: b.taskOutputTokens, toolCalls: b.taskToolCalls, wallClockMs: b.taskWallClockMs, steerAt: b.steerAt, finalizeGraceMs: b.finalizeGraceMs };
  }
  private get plannerBudgets(): RunBudgets {
    const b = this.d.cfg.budgets;
    return { outputTokens: b.taskOutputTokens, toolCalls: 30, wallClockMs: 20 * 60_000, steerAt: b.steerAt, finalizeGraceMs: b.finalizeGraceMs };
  }

  // ------------------------------------------------------------------------------------ run
  async run(): Promise<RunEnd> {
    const { store, board } = this.d;
    const recovered = board.recoverInterrupted();
    this.persist();
    store.update({ status: 'running', phase: 'work', pid: process.pid });
    this.event('run_start', { recovered: recovered.map((t) => t.id), deadline: store.meta.deadline, workers: store.meta.workers });
    try {
      await this.workPhase();
      if (this.declared && !this.stopping && this.d.finalize) {
        store.update({ phase: 'final-verify' });
        await this.d.finalize();
      }
    } catch (err: any) {
      this.event('run_error', { error: String(err?.stack ?? err) });
      return this.wrapUp('failed', `internal error: ${err?.message ?? err}`);
    }
    if (this.declared && !this.stopping) return this.wrapUp('completed');
    return this.wrapUp('stopped', this.stopping ?? 'ended without completing the objective');
  }

  // ------------------------------------------------------------------------------ work phase
  private async workPhase(): Promise<void> {
    const { store, board, cfg } = this.d;
    const tick = this.d.tickMs ?? 1000;
    const total = Date.parse(store.meta.deadline) - Date.parse(store.meta.startedAt);
    const reserve = wrapUpReserveMs(cfg, total);

    for (;;) {
      this.checkStopConditions(reserve);

      if (this.serverDown && this.running.size === 0 && !this.planner) {
        const back = await this.awaitServer();
        if (!back) this.stopping ??= `model server unreachable for ${Math.round(cfg.server.pauseMaxMs / 60_000)}m`;
      }

      const active = !this.stopping && !this.declared && !this.serverDown;
      if (active) {
        for (const t of board.runnable(store.meta.workers - this.running.size)) this.startWorker(t);
        if (!this.planner) {
          const reason = this.planReason();
          if (reason) this.startPlanner(reason);
        }
      }

      if (this.running.size === 0 && !this.planner) {
        if (this.stopping || this.declared) return;
        if (!this.serverDown) {
          // Nothing running, nothing runnable, planner had its chance: stuck.
          this.stopping = 'stalled: no runnable tasks and the planner added none';
          return;
        }
      }
      let timer: NodeJS.Timeout | undefined;
      const tickP = new Promise<void>((r) => (timer = setTimeout(r, tick)));
      await Promise.race([...this.running.values(), ...(this.planner ? [this.planner] : []), tickP]);
      clearTimeout(timer);
    }
  }

  private checkStopConditions(reserve: number) {
    const { store, cfg } = this.d;
    if (!this.stopping) {
      const flag = store.stopRequested();
      if (flag) this.stopping = 'stopped by user';
      else if (store.msUntilDeadline() <= reserve) this.stopping = 'deadline reached';
      else if (store.meta.consecutiveFailures >= cfg.failurePolicy.wrapUpAfter) this.stopping = `${store.meta.consecutiveFailures} consecutive failed tasks`;
    }
    if (this.stopping && store.stopRequested() && this.stopNow()) this.hardStop.abort();
    if (store.msUntilDeadline() <= HARD_STOP_BEFORE_DEADLINE_MS) this.hardStop.abort();
  }

  /** `ira stop --now` writes "now" into the STOP flag. */
  private stopNow(): boolean {
    try {
      return fs.readFileSync(this.d.store.paths.stopFlag, 'utf8').trim() === 'now';
    } catch {
      return false;
    }
  }

  private async awaitServer(): Promise<boolean> {
    const { cfg, store } = this.d;
    store.update({ status: 'paused' });
    this.event('server_down');
    this.d.journal.entry('Model server unreachable: paused, polling until it returns.');
    const ok = this.d.waitServer
      ? await this.d.waitServer(this.hardStop.signal)
      : await waitForServer('', { maxMs: cfg.server.pauseMaxMs, pollMs: cfg.server.pollMs, signal: this.hardStop.signal, check: this.d.serverUp });
    this.serverDown = !ok;
    store.update({ status: ok ? 'running' : 'paused' });
    this.event(ok ? 'server_up' : 'server_gave_up');
    return ok;
  }

  // --------------------------------------------------------------------------------- planner
  private planReason(): string | undefined {
    const { board, store, cfg } = this.d;
    const idle = store.meta.workers - this.running.size;
    const open = board.byStatus('pending').length + this.running.size;
    const notes = this.plannerNotes.length ? `\nSince you last planned:\n${this.plannerNotes.map((n) => `- ${n}`).join('\n')}` : '';

    if (store.meta.dod.length === 0) return 'No plan exists yet. Call set_plan, then add the first tasks.' + notes;
    if (open === 0) return `The board has no open tasks. If every done-criterion is met, call declare_objective_complete; otherwise add the next tasks.${notes}`;
    if (store.meta.consecutiveFailures >= cfg.failurePolicy.replanAfter && !this.replannedForFailures) {
      this.replannedForFailures = true;
      return `${store.meta.consecutiveFailures} tasks in a row have failed. Re-plan: change approach, split or cancel tasks.${notes}`;
    }
    const blocked = board.blocked();
    if (blocked.length && this.running.size === 0) return `Tasks are blocked by failed dependencies: ${blocked.map((t) => t.id).join(', ')}. Cancel or replace them.${notes}`;
    if (this.plannerDirty && board.runnable(idle).length < idle && idle > 0) return `A worker slot is idle and little work is queued.${notes}`;
    return undefined;
  }

  private startPlanner(reason: string) {
    const { board, store, ws, factory } = this.d;
    this.plannerDirty = false;
    this.plannerNotes = [];
    const liveBefore = board.byStatus('pending').length + this.running.size;
    this.event('planner_start', { reason: reason.split('\n')[0] });
    this.planner = (async () => {
      let handle: PlannerHandle | undefined;
      let run: AgentRunResult | undefined;
      try {
        const snapshot = await ws.snapshot().catch(() => undefined);
        const prompt = buildPlannerPrompt(this.d.promptCtx(), board, reason, snapshot);
        handle = await factory.planner({ prompt, cwd: ws.wsDir });
        run = await runAgent(handle.agent, { prompt, budgets: this.plannerBudgets, isDone: () => false, completeOnIdle: true, guard: handle.guard, signal: this.hardStop.signal, serverUp: this.d.serverUp, tickMs: this.d.tickMs });
        store.addTokens(run.usage.input, run.usage.output);
        this.persist();
        const evidence = handle.declared();
        if (evidence) {
          this.declared = evidence;
          this.event('objective_declared', { evidence });
          this.d.journal.entry(`Planner declared the objective complete.\n${evidence}`);
        }
        if (run.reason === 'server') this.serverDown = true;
        const liveAfter = board.byStatus('pending').length + this.running.size;
        // Stalled = the planner did nothing at all (no add/update/cancel/set_plan/declare). Replacing a task is not a stall.
        const acted = handle.actions() > 0;
        if (!acted && run.reason !== 'server' && run.reason !== 'stopped') this.emptyPlans++;
        else this.emptyPlans = 0;
        if (this.emptyPlans >= 2) this.stopping ??= 'stalled: the planner twice took no action and did not declare completion';
        this.event('planner_end', { reason: run.reason, actions: handle.actions(), open: liveAfter, tokens: run.usage.output });
      } catch (err: any) {
        this.emptyPlans++;
        this.event('planner_error', { error: String(err?.message ?? err) });
        if (this.emptyPlans >= 2) this.stopping ??= `planner failing: ${err?.message ?? err}`;
      } finally {
        handle?.dispose();
        this.planner = undefined;
      }
    })();
  }

  // ---------------------------------------------------------------------------------- workers
  private startWorker(task: Task) {
    const p = this.runTask(task)
      .catch((err: any) => {
        this.event('task_crash', { id: task.id, error: String(err?.stack ?? err) });
        try {
          this.d.board.fail(task.id, `internal error: ${err?.message ?? err}`);
        } catch { /* task already settled */ }
        this.persist();
      })
      .finally(() => this.running.delete(task.id));
    this.running.set(task.id, p);
  }

  private async runTask(task: Task): Promise<void> {
    const { board, ws, store, factory } = this.d;
    board.start(task.id);
    this.persist();
    this.event('task_start', { id: task.id, title: task.title, attempt: task.attempts });

    const cwd = await ws.createTaskWorktree(task.id);
    const prompt = buildWorkerPrompt(this.d.promptCtx(), task, { outputTokens: this.workerBudgets.outputTokens, toolCalls: this.workerBudgets.toolCalls });
    let handle: WorkerHandle | undefined;
    let run: AgentRunResult;
    try {
      handle = await factory.worker({ task, cwd, prompt });
      this.event('session', { id: task.id, file: handle.sessionFile?.() });
      run = await runAgent(handle.agent, { prompt, budgets: this.workerBudgets, isDone: () => !!handle!.result(), guard: handle.guard, signal: this.hardStop.signal, serverUp: this.d.serverUp, tickMs: this.d.tickMs });
    } catch (err: any) {
      run = { reason: 'error', error: String(err?.message ?? err), usage: { input: 0, output: 0, toolCalls: 0, turns: 0 }, steered: false, finalized: false };
    }
    const result = handle?.result();
    handle?.dispose();
    store.addTokens(run.usage.input, run.usage.output);
    await this.settle(task, cwd, run, result);
  }

  /** Turn a finished agent run into: committed+merged work, a retry, or a permanent failure. */
  private async settle(task: Task, cwd: string, run: AgentRunResult, result: TaskResult | undefined): Promise<void> {
    const { board, ws, store, journal } = this.d;
    const end = (outcome: string, extra: Record<string, unknown> = {}) => this.event('task_end', { id: task.id, outcome, reason: run.reason, tokens: run.usage.output, toolCalls: run.usage.toolCalls, ...extra });

    if (run.reason === 'server' || run.reason === 'stopped') {
      await ws.savePatch(task.id, task.attempts);
      await ws.removeTaskWorktree(task.id);
      board.requeue(task.id);
      if (run.reason === 'server') this.serverDown = true;
      this.persist();
      end('requeued', { error: run.error });
      return;
    }

    let finalResult = result;
    const noResult = !finalResult;
    if (finalResult?.status === 'failed') return this.failTask(task, `worker reported failure: ${finalResult.summary}`, [`The worker reported failure: ${finalResult.summary}`], end);
    if (noResult && run.reason === 'error') return this.failTask(task, `agent error: ${run.error}`, [`The session failed with an error: ${run.error}. Try again.`], end);

    const changed = await ws.changedFiles(task.id);
    const gate = await gateTask(task, changed, cwd, store.meta.check, this.d.check, ws.wsDir);
    for (const w of gate.warnings) journal.event('warning', { id: task.id, warning: w });
    if (!gate.ok) return this.failTask(task, gate.feedback[0].split('\n')[0], gate.feedback, end);

    if (noResult) {
      // Ran out of budget (or stopped without finish_task) but the work passes the gate: keep it, never lose work.
      if (changed.length === 0) return this.failTask(task, `ended without a result (${run.reason}) and no files changed`, [`You ran out of budget (${run.reason}) before changing any files or reporting. Be more direct: make the change first.`], end);
      finalResult = { status: 'partial', summary: `Stopped (${run.reason}) before reporting; the ${changed.length} changed file(s) pass the checks and were kept: ${changed.slice(0, 6).join(', ')}.`, assumptions: [], followups: [`Review and finish "${task.title}" (it ended early)`] };
    }

    const res = finalResult!;
    const trailers = res.assumptions.map((a) => `Assumption: ${a.replace(/\s+/g, ' ')}`).join('\n');
    const sha = await ws.commitTask(task.id, `ira(${task.id}): ${task.title}${trailers ? `\n\n${trailers}` : ''}`);
    let merged: string | undefined;
    if (sha) {
      const ir = await ws.integrate(task.id);
      if (!ir.ok) {
        const files = ir.conflict?.files.join(', ') ?? '?';
        // A conflict mostly reflects planning (overlapping tasks), not worker quality: the first two don't use up an attempt.
        const priorConflicts = task.feedback.filter((f) => f.includes('conflicted with work merged')).length;
        return this.failTask(task, `merge conflict with work already on the branch (${files})`, [`Your change conflicted with work merged in the meantime (files: ${files}). Your next attempt starts from the latest branch state: re-apply your change on top of it, reusing what is already there instead of recreating it.`], end, priorConflicts < 2);
      }
      merged = ir.sha;
    }
    board.complete(task.id, res, merged);
    await ws.removeTaskWorktree(task.id);
    store.update({ consecutiveFailures: 0 });
    this.replannedForFailures = false;
    if (res.followups.length || res.status === 'partial') {
      this.plannerDirty = true;
      this.plannerNotes.push(`${task.id} "${task.title}" finished (${res.status})${res.followups.length ? ` with followups: ${res.followups.join('; ')}` : ''}`);
    }
    this.persist();
    journal.entry(journalEntryForTask(board.get(task.id)!, 'done'));
    journal.assumptions(task, res.assumptions);
    end('done', { commit: merged?.slice(0, 8), status: res.status, changed: changed.length, finalized: run.finalized });
  }

  private async failTask(task: Task, reason: string, feedback: string[], end: (o: string, e?: Record<string, unknown>) => void, free = false): Promise<void> {
    const { board, ws, store, journal } = this.d;
    const patch = await ws.savePatch(task.id, task.attempts);
    await ws.removeTaskWorktree(task.id);
    const t = board.fail(task.id, reason, { feedback, consumeAttempt: !free });
    if (t.status === 'failed') {
      store.update((m) => void (m.consecutiveFailures += 1));
      this.plannerDirty = true;
      this.plannerNotes.push(`${task.id} "${task.title}" FAILED permanently: ${reason}`);
    }
    this.persist();
    journal.entry(journalEntryForTask(t, t.status === 'failed' ? 'failed' : 'retry', `${reason}${patch ? `\nsaved partial work: ${patch}` : ''}`));
    end(t.status === 'failed' ? 'failed' : 'retry', { reason, patch });
  }

  // ---------------------------------------------------------------------------------- wrap up
  private async wrapUp(status: RunEnd, reason?: string): Promise<RunEnd> {
    const { store, board, ws, journal } = this.d;
    store.update({ phase: 'wrap-up' });
    this.hardStop.abort();
    await Promise.allSettled([...this.running.values(), ...(this.planner ? [this.planner] : [])]);
    try {
      await ws.commitWorkspace('ira: wrap-up');
    } catch (e: any) {
      this.event('warning', { warning: `wrap-up commit failed: ${e.message}` });
    }
    const meta = store.update({ status: status === 'completed' ? 'completed' : status === 'stopped' ? 'stopped' : 'failed', phase: 'done', endedAt: new Date().toISOString(), stopReason: reason });
    let commits: string[] = [];
    try {
      commits = await ws.commitsSinceBase();
    } catch { /* workspace unreadable: report without it */ }
    atomicWriteString(store.paths.morning, renderMorning({ meta, tasks: board.all(), commits }));
    this.persist();
    journal.event('run_end', { status, reason });
    return status;
  }
}

