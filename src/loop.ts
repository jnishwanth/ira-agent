/**
 * The orchestration loop: keeps K worker sessions in flight on the task board, runs one planner at a
 * time to (re)fill it, turns every accepted task into a commit on the run branch, and wraps up with a
 * deterministic RUN_REPORT.md. All model access goes through the injected SessionFactory (fakes in tests).
 */
import fs from 'node:fs';
import path from 'node:path';
import { mainAnswer } from './answer.js';
import { Board, mainDeliverable, mayTouch, type Task, type TaskResult } from './board.js';
import type { IraConfig, Role } from './config.js';
import { atomicWriteJson, atomicWriteString } from './fsutil.js';
import { conflictLines, Journal, journalEntryForTask, keptLine, missingDeliverables, renderReport, workerNotes } from './journal.js';
import type { RunStore } from './run.js';
import { gateTask, runCheck, underTouches } from './verify.js';
import { Workspace } from './workspace.js';
import { PLANNER_BOARD_TOOLS, PLANNER_TEXTS, runAgent, type AgentLike, type AgentRunResult, type RunBudgets } from './agent/run-agent.js';
import { buildFinalVerifierPrompt, buildPlannerPrompt, buildRedTeamPrompt, buildVerifierPrompt, buildWorkerPrompt, type PromptContext } from './agent/prompts.js';
import type { DodReport, Finding, Verdict } from './agent/tools.js';
import { waitForServer } from './server.js';
import { Evidence } from './evidence.js';
import { citationGaps, reportNumbers, type CitationGaps } from './stats.js';
import { processTraces, traceCount, type ProcessTraces } from './traces.js';
import { pagesIndex, quoteFacts, QuoteChecker, quoteWarnings, taskTexts, type QuoteFindings } from './quotes.js';
import { formatDuration } from './fsutil.js';

export interface WorkerHandle {
  agent: AgentLike;
  guard: { finalizing: boolean };
  result(): TaskResult | undefined;
  /** A result finish_task sent back once (quotes to fix) and never recorded: the result if the session ends first. */
  pending?(): TaskResult | undefined;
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
  sessionFile?(): string | undefined;
  dispose(): void;
}
export interface VerifierHandle {
  agent: AgentLike;
  guard: { finalizing: boolean };
  verdict(): Verdict | undefined;
  sessionFile?(): string | undefined;
  dispose(): void;
}
export interface FinalVerifierHandle {
  agent: AgentLike;
  guard: { finalizing: boolean };
  report(): DodReport | undefined;
  sessionFile?(): string | undefined;
  dispose(): void;
}
export interface RedTeamHandle {
  agent: AgentLike;
  guard: { finalizing: boolean };
  findings(): Finding[] | undefined;
  /** What it meant to try but did not get to (time ran out or it was told to stop). */
  notChecked?(): string[] | undefined;
  sessionFile?(): string | undefined;
  dispose(): void;
}
export interface SessionFactory {
  finalVerifier(input: { cwd: string; prompt: string }): Promise<FinalVerifierHandle>;
  redTeam(input: { cwd: string; prompt: string }): Promise<RedTeamHandle>;
  verifier(input: { task: Task; cwd: string; prompt: string }): Promise<VerifierHandle>;
  worker(input: { task: Task; cwd: string; prompt: string }): Promise<WorkerHandle>;
  /** `topup`: a plan exists already (not the first planning call). */
  planner(input: { prompt: string; cwd: string; topup: boolean }): Promise<PlannerHandle>;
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
  /** Web evidence tracker (counts searches/pages actually opened). Optional: created in memory if absent. */
  evidence?: Evidence;
  /** A score per note, by how much the result depends on a choice it made (rank.ts). Absent: notes stay in worker order. */
  rankNotes?: (notes: string[], signal: AbortSignal) => Promise<number[]>;
  /** What the run read, for checking quotes (src/quotes.ts). Shared with the workers' finish_task; created here if absent. */
  quotes?: QuoteChecker;
}

/** The longest the report's notes may take to rank: ~0.5 s a note on Splash, and the largest run so far left 42. */
const RANK_NOTES_MS = 30_000;

export type RunEnd = 'completed' | 'stopped' | 'failed';

/** The wrap-up final verification's window (checking + graceful stop): clamp(fraction × run, min, max), so it scales with the run. */
export function finalVerifyWindowMs(cfg: IraConfig, totalMs: number): number {
  const w = cfg.wrapUp;
  return Math.min(Math.max(w.finalVerifyFraction * totalMs, w.finalVerifyMinMs), w.finalVerifyMaxMs);
}

/**
 * Time held back before the deadline: enough to drain the last tasks (workers' grace + finalize, then their verifiers'
 * grace + finalize), the final-verify window (when final verification is on) and the margin. Never over 25% of the run.
 * Sized for the whole drain because a long one came out of the final verifier's checking time (run B drained 8.8 min).
 */
export function wrapUpReserveMs(cfg: IraConfig, totalMs: number): number {
  const w = cfg.wrapUp;
  const fin = cfg.budgets.finalizeGraceMs;
  const drain = w.workerGraceMs + fin + (cfg.verifier.enabled ? w.verifierGraceMs + fin : 0);
  const fits = drain + (cfg.finalVerify.enabled ? finalVerifyWindowMs(cfg, totalMs) : 0) + w.finalVerifyMarginMs;
  return Math.min(Math.max(w.reserveMinMs, w.reserveFraction * totalMs, fits), totalMs * 0.25);
}

/**
 * How much work time before the reserve the endgame starts: the configured window (a share of the run, at least its min),
 * but at least `endgameTaskFactor` × the median duration of the work tasks done so far (two or more), so a slow setup
 * starts its synthesis in time; never more than `endgameMaxMs` or 30% of the run. It can grow during a run: the endgame
 * then starts on that tick, which is the point (the run is slower than the window assumed).
 */
export function endgameWindowMs(w: IraConfig['wrapUp'], totalMs: number, doneDurationsMs: number[]): number {
  const base = Math.max(w.endgameMinMs, w.endgameFraction * totalMs);
  const d = doneDurationsMs.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  const typical = d.length >= 2 ? w.endgameTaskFactor * d[Math.floor(d.length / 2)] : 0;
  return Math.min(Math.max(base, typical), w.endgameMaxMs, 0.3 * totalMs);
}

/** How many more work tasks fit in `workLeftMs` at the pace so far. Undefined until two are done: one is no measure. */
export function tasksThatFit(doneDurationsMs: number[], workers: number, workLeftMs: number): { typicalMs: number; of: number; more: number } | undefined {
  if (doneDurationsMs.length < 2) return undefined;
  const d = [...doneDurationsMs].sort((a, b) => a - b);
  const typicalMs = d[Math.floor(d.length / 2)];
  return { typicalMs, of: d.length, more: Math.max(0, Math.floor((workers * workLeftMs) / typicalMs)) };
}

/**
 * How the final verifier spends a window of `windowMs`: checking until `budgetMs` (runAgent steers at 75% of it, then
 * finalizes: only report_dod is allowed), and the hard timeout at `hardMs`. `stopMs` is the graceful stop it needs to
 * deliver a verdict (one capped thinking turn + the call). undefined = not enough time to verify at all: skip it.
 * The hard timeout must come after the budget: when both fell at the same instant, 2 of 8 runs lost their verdict.
 */
export function splitFinalVerify(windowMs: number, stopMs: number): { budgetMs: number; hardMs: number } | undefined {
  // The graceful stop is never shrunk: one cut short is how run A lost its verdict. Checking gets whatever is left; even a
  // few seconds are worth it, because the verifier can still mark criteria unchecked and list what is left (notChecked).
  if (!(windowMs > stopMs)) return undefined; // no room to check anything and still stop gracefully
  return { budgetMs: windowMs - stopMs, hardMs: windowMs };
}

/**
 * How long the end of the wrap-up window may wait for a verdict being written: up to `marginMs`, but never into the last half
 * of the margin before the deadline. Stopping the verifier, the commit and RUN_REPORT.md come after it, and a drain that ran
 * long can leave the margin as all the time there is (review, Dec 1: the hold used all of it, and the rest ran past the
 * deadline).
 */
export function verdictHoldMs(msUntilDeadline: number, hardMs: number, marginMs: number): number {
  return Math.max(0, Math.min(marginMs, msUntilDeadline - hardMs - marginMs / 2));
}

export class Orchestrator {
  private readonly running = new Map<string, Promise<void>>();
  private planner?: Promise<void>;
  private plannerNotes: string[] = [];
  private plannerDirty = true;
  private emptyPlans = 0;
  /** Tasks that finished (done or failed for good; not a retry or requeue) since the planner last started: planAhead
   * asks at most once per one. Counted at the board change, which comes before the task_end event. */
  private finishedSincePlan = 0;
  private replannedForFailures = false;
  private declared?: string;
  private stopping?: string;
  private serverDown = false;
  private verifyRounds = 0;
  /**
   * The run-branch head the last final verification looked at (even if it produced no report). Wrap-up verifies again only
   * if work merged since: after a reopen whose fixes landed, but not after a late red team that changed nothing.
   */
  private verifiedHead?: string;
  /** Final checks cut short because the model server went away; after a few, they fail open as before. */
  private checksLostToServer = 0;
  /** The last final verification after a declaration that produced a report, by branch head. */
  private lastVerify?: { head: string; ok: boolean; problems: string[] };
  /** The red team lost the server: on the way back, reuse lastVerify if nothing merged instead of checking again. */
  private reuseVerdict = false;
  private readonly hardStop = new AbortController();
  /** Fires on `ira stop --now`, wherever the run is: also ends wrap-up's final verification, which has its own timeout. */
  private readonly userStop = new AbortController();
  /** Fires when the run starts winding down: in-flight workers are steered to finish, the planner is dropped. */
  private readonly softStop = new AbortController();
  /** Per-task wrap-up signal: the endgame tells individual workers to save and finish. */
  private readonly taskSoft = new Map<string, AbortController>();
  /** Lets the endgame drop a planner that would only compete with the deliverable for the decode queue. */
  private plannerStop?: AbortController;
  /** The endgame's drop of a running planner: it stops at once unless a board edit is in flight (runAgent dropSignal). */
  private plannerDrop?: AbortController;
  private endgameLogged = false;
  private endgamePlans = 0;
  private endgameWindow = 0;
  /** The running planner was started by the endgame (asked for a writer), not by planReason. */
  private plannerForEndgame = false;
  private readonly evidence: Evidence;
  private readonly quotes: QuoteChecker;

  constructor(private d: LoopDeps) {
    this.evidence = d.evidence ?? new Evidence(`${d.store.paths.state}/evidence.json`);
    this.quotes = d.quotes ?? new QuoteChecker({ pagesDir: d.store.paths.pages, sessionsDir: d.store.paths.sessions, texts: () => [d.store.meta.objective] });
  }

  private persist() {
    persistBoard(this.d.store, this.d.board);
  }
  private event(type: string, data: Record<string, unknown> = {}) {
    this.d.journal.event(type, data);
  }

  /** Every session is recorded with its role when it is created, so `ira stats` never has to infer a role from a folder name. */
  private recordSession(role: Role, handle: { sessionFile?(): string | undefined }, task?: Task) {
    this.event('session', { role, id: task?.id, attempt: task?.attempts, file: handle.sessionFile?.() });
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
    // The work loop checks the STOP flag every tick, but final verification and the red team (up to ~40 min together)
    // run outside it: `ira stop --now` must work there too.
    const watch = setInterval(() => {
      if (!store.stopRequested()) return;
      // A plain stop lets the current check finish and then wraps up (finishChecks looks at `stopping`); --now ends it.
      // In wrap-up the outcome is already decided: only --now matters there.
      if (store.meta.phase !== 'wrap-up') this.stopping ??= 'stopped by user';
      if (this.stopNow() && !this.userStop.signal.aborted) {
        this.userStop.abort();
        this.hardStop.abort();
      }
    }, this.d.tickMs ?? 1000);
    try {
      try {
        for (;;) {
          await this.workPhase();
          if (!this.declared || this.stopping) break;
          if ((await this.finishChecks()) === 'done') break;
        }
      } catch (err: any) {
        this.event('run_error', { error: String(err?.stack ?? err) });
        return await this.wrapUp('failed', `internal error: ${err?.message ?? err}`);
      }
      if (this.declared && !this.stopping) return await this.wrapUp('completed');
      return await this.wrapUp('stopped', this.stopping ?? 'ended without completing the objective');
    } finally {
      clearInterval(watch);
    }
  }

  // ------------------------------------------------------------------------------ work phase
  private async workPhase(): Promise<void> {
    const { store, board, cfg } = this.d;
    const tick = this.d.tickMs ?? 1000;
    const reserve = this.reserveMs();

    for (;;) {
      this.checkStopConditions(reserve);

      // Not once the run is stopping: there is nothing left to wait for, and the reason would blame an outage.
      if (this.serverDown && this.running.size === 0 && !this.planner && !this.stopping) {
        await this.awaitServer();
      }

      const active = !this.stopping && !this.declared && !this.serverDown;
      if (active) {
        const eg = this.endgame();
        for (const t of board.runnable(store.meta.workers - this.running.size, eg?.only)) this.startWorker(t);
        if (!this.planner) {
          const reason = eg ? eg.planReason : this.planReason();
          if (reason) {
            if (eg) this.endgamePlans++;
            this.startPlanner(reason, !!eg);
          }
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
    if (this.stopping && !this.softStop.signal.aborted) {
      this.softStop.abort();
      this.event('wrap_up_started', { reason: this.stopping, running: [...this.running.keys()] });
    }
    if (this.stopping && store.stopRequested() && this.stopNow()) this.hardStop.abort();
    if (store.msUntilDeadline() <= cfg.wrapUp.hardStopMs) this.hardStop.abort();
  }

  /** `ira stop --now` writes "now" into the STOP flag. */
  private stopNow(): boolean {
    try {
      return fs.readFileSync(this.d.store.paths.stopFlag, 'utf8').trim() === 'now';
    } catch {
      return false;
    }
  }

  /**
   * Pause until the model server answers again, for up to `pauseMaxMs`. STOP and the deadline are checked while waiting
   * (the work loop is not ticking), so `ira stop` works and the report still lands on time. Sets `stopping` when it gives up.
   */
  private async awaitServer(): Promise<boolean> {
    const { cfg, store } = this.d;
    store.update({ status: 'paused' });
    this.event('server_down');
    this.d.journal.entry('Model server unreachable: paused, polling until it returns.');
    const since = Date.now();
    const quit = new AbortController();
    const watch = setInterval(() => {
      this.checkStopConditions(this.reserveMs());
      if (this.stopping) quit.abort();
    }, this.d.tickMs ?? 1000);
    const signal = AbortSignal.any([this.hardStop.signal, quit.signal]);
    let ok: boolean;
    try {
      ok = this.d.waitServer
        ? await this.d.waitServer(signal)
        : await waitForServer('', { maxMs: cfg.server.pauseMaxMs, pollMs: cfg.server.pollMs, signal, check: this.d.serverUp });
    } finally {
      clearInterval(watch);
    }
    this.serverDown = !ok;
    store.update({ status: ok ? 'running' : 'paused' });
    if (!ok) {
      this.stopping ??= `model server unreachable for ${formatDuration(Date.now() - since)}`;
      // The deadline came first: say why nothing happened meanwhile.
      if (this.stopping === 'deadline reached') this.stopping = `deadline reached while the model server was unreachable (for ${formatDuration(Date.now() - since)})`;
    }
    this.event(ok ? 'server_up' : 'server_gave_up', ok ? {} : { reason: this.stopping });
    return ok;
  }

  /**
   * Time/token/evidence picture for the planner, so it can scale ambition to what is left. Measured things only: "the model
   * decodes one request at a time (~30 tokens/s)" stood here, was wrong (29 → 46 tok/s with 2 in flight), and ended up in 7 of
   * 12 research reports as a fact about the user's machine.
   */
  private budgetLine(): string {
    const { store } = this.d;
    const elapsed = Date.now() - Date.parse(store.meta.startedAt);
    const left = store.msUntilDeadline();
    const reserve = this.reserveMs();
    const fit = tasksThatFit(this.workDurations(), store.meta.workers, left - reserve);
    const pace = fit ? ` A work task took about ${formatDuration(fit.typicalMs)} (median of ${fit.of} done), so about ${fit.more} more fit before wrap-up.` : '';
    const lines = [
      `${formatDuration(elapsed)} elapsed, ${formatDuration(Math.max(0, left))} left until the deadline (the last ${formatDuration(reserve)} are reserved for wrap-up). ${store.meta.workers} workers run in parallel and share one model server.${pace}`,
      `Output tokens used so far: ${store.meta.tokens.output.toLocaleString('en-US')}.`,
    ];
    const web = this.evidence.line();
    if (web) lines.push(web);
    const trouble = this.evidence.searchTrouble();
    if (trouble) lines.push(`${trouble} Plan for it: name the sites and pages to start from in task instructions instead of open-ended searches.`);
    const missing = this.missingDeliverables();
    if (missing.length) lines.push(`Deliverables not written yet: ${missing.join(', ')}.`);
    return lines.join('\n');
  }

  /** How long the work tasks done so far took. Not reviews: they are no measure of how long work takes. */
  private workDurations(): number[] {
    return this.d.board.byStatus('done').filter((t) => t.kind === 'work').map((t) => Date.parse(t.endedAt ?? '') - Date.parse(t.startedAt ?? '')).filter((ms) => Number.isFinite(ms) && ms > 0);
  }

  /** The last stretch of work time before the wrap-up reserve (see `endgame`). */
  private endgameMs(): number {
    const { cfg, store } = this.d;
    const total = Date.parse(store.meta.deadline) - Date.parse(store.meta.startedAt);
    // Never shrinks: a fast task finishing must not end an endgame that has started.
    this.endgameWindow = Math.max(this.endgameWindow, endgameWindowMs(cfg.wrapUp, total, this.workDurations()));
    return this.endgameWindow;
  }

  /** Declared deliverable files that do not exist on the run branch yet. */
  private missingDeliverables(): string[] {
    return missingDeliverables(this.d.store.meta.deliverables, this.d.ws.wsDir);
  }

  /**
   * Endgame: little work time is left and a declared deliverable file still does not exist. Plans tend to put the
   * deliverable last, behind every other task; a live run lost its whole report that way. So tasks that write a missing
   * deliverable stop waiting for unfinished tasks, nothing else starts, other running workers are told to save and
   * finish (their files still merge, so the writer can use them), and the planner is called only if no task writes it.
   * Returns undefined outside the endgame; otherwise a filter for which tasks may start, or a reason to plan.
   */
  private endgame(): { only?: (t: Task) => boolean; planReason?: string } | undefined {
    const { store, board } = this.d;
    const workLeft = store.msUntilDeadline() - this.reserveMs();
    if (workLeft > this.endgameMs()) return undefined;
    const missingAll = this.missingDeliverables();
    if (missingAll.length === 0) return undefined;
    // The main deliverable (the first declared that is not a notes file; mainDeliverable) first. A research plan declares its notes files as deliverables too, and
    // then every research task counted as "a writer": in kapitsa-qwen (2026-11-25-0856) the synthesis kept waiting on
    // them, the slot that came free went to another research task, and the run ended with no report (0/5 criteria).
    // Once it exists, the endgame is over: the declared notes still missing are not worth holding every slot for, and the
    // planner must be free to declare completion.
    const primary = mainDeliverable(store.meta.deliverables);
    if (primary && !missingAll.includes(primary)) return undefined;
    const missing = primary ? [primary] : missingAll;
    // A review only inspects: it cannot create a missing deliverable, even if it may fix one (both Nov 24 research runs
    // had a QA review touching REPORT.md, which counted as "a writer" and kept the planner from being asked).
    const writes = (t: Task) => t.kind !== 'review' && mayTouch(t, missing);
    // Pending writers stop waiting for unfinished tasks that don't write a missing deliverable (failed ones included).
    for (const t of board.byStatus('pending').filter(writes)) {
      const dropped = t.deps.filter((id) => {
        const dep = board.get(id);
        return dep && dep.status !== 'done' && !writes(dep);
      });
      if (dropped.length === 0) continue;
      board.update(t.id, {
        deps: t.deps.filter((id) => !dropped.includes(id)),
        instructions: `${t.instructions}\n\nNote from IRA: the run is nearly out of time, so this task starts without waiting for ${dropped.join(', ')}. Work from what is in the workspace now and list anything missing as followups.`,
      });
      this.event('endgame_relaxed', { id: t.id, dropped });
      this.persist();
    }
    // Only then: a writer still behind a failed task (a failed WRITER, which the step above keeps) can never start, so it
    // doesn't count. Run 2026-11-24-1045's synthesis failed and its QA task (which also touched REPORT.md) waited on it
    // forever, so the planner was never asked for a new writer and the run "stalled" with 12 min left and no report.
    const doomed = new Set(board.cannotStart().map((t) => t.id));
    const writers = [...board.byStatus('pending').filter((t) => !doomed.has(t.id)), ...board.running()].filter(writes);
    if (writers.length === 0) {
      if (this.endgamePlans >= 2) return undefined; // the planner had its chance; carry on normally
      // Starts are held below until a writer exists, so a planner started just before the endgame (up to its 20-min
      // budget) would idle every slot: drop it, and the endgame planner is asked on the next tick.
      if (this.planner && !this.plannerForEndgame && this.plannerDrop && !this.plannerDrop.signal.aborted) {
        this.plannerDrop.abort();
        this.event('endgame_planner_dropped', { reason: 'no task writes the missing deliverables' });
      }
      return {
        // Nothing new starts until the writer exists: a non-writer that took the free slot first would hold it while the
        // writer waits (it is steered to finish, but its finalize step and verification still take minutes).
        only: () => false,
        planReason: `ENDGAME: about ${formatDuration(Math.max(0, workLeft))} of work time is left and these deliverables do not exist yet: ${missing.join(', ')}. Add ONE task now that writes them from what is already in the workspace. Its touches must name those files and it must not depend on unfinished tasks. Do not add research or verification tasks; cancel pending tasks that cannot finish in time.`,
      };
    }
    for (const [id, ctl] of this.taskSoft) {
      const t = board.get(id);
      if (t && !writes(t) && !ctl.signal.aborted) {
        ctl.abort();
        this.event('endgame_steer', { id });
      }
    }
    if (this.planner && this.plannerDrop && !this.plannerDrop.signal.aborted) {
      this.plannerDrop.abort();
      this.event('endgame_planner_dropped');
    }
    if (!this.endgameLogged) {
      this.endgameLogged = true;
      this.event('endgame', { workLeftMs: Math.round(workLeft), missing, alsoMissing: missingAll.filter((m) => !missing.includes(m)), writers: writers.map((t) => t.id) });
      this.d.journal.entry(`Endgame: ${formatDuration(Math.max(0, workLeft))} of work time left and ${missing.join(', ')} not written yet. Only ${writers.map((t) => t.id).join(', ')} may start now.`);
    }
    return { only: writes };
  }

  /**
   * Verdicts written for another branch state than the one the run ends on are not verdicts about it: they become unknown,
   * with the old verdict kept as a note, so the report never claims "Objective met" for a branch nobody checked (wrap-up's
   * check skipped, cut short, errored or out of time after work merged).
   */
  private async staleVerdicts(): Promise<void> {
    const head = await this.d.ws.head().catch(() => undefined);
    const at = this.d.store.meta.verdictHead;
    if (!at || !head || head === at) return;
    this.event('verdicts_stale', { verifiedAt: at.slice(0, 8), head: head.slice(0, 8) });
    this.d.store.update((m) => {
      for (const d of m.dod) {
        if (d.status === 'unknown') continue;
        d.evidence = `Earlier round: ${d.status}: ${(d.evidence ?? '').slice(0, 200)}. Not re-checked since work merged after it.`;
        d.status = 'unknown';
      }
    });
  }

  /** Every event of a worker session: what it read on the web, and whether search still answers. */
  private observeWeb(taskId: string, e: any): void {
    const change = this.evidence.observe(taskId, e);
    if (!change) return;
    const error = this.evidence.snapshot.search?.error;
    this.event(change === 'down' ? 'search_down' : 'search_up', change === 'down' ? { id: taskId, error } : { id: taskId });
    this.d.journal.entry(change === 'down' ? `Web search stopped answering: ${error ?? 'no answer'}. The run goes on; planner and workers are told.` : 'Web search answers again.');
  }

  private reserveMs(): number {
    const { store, cfg } = this.d;
    return wrapUpReserveMs(cfg, Date.parse(store.meta.deadline) - Date.parse(store.meta.startedAt));
  }

  /** Enough time left to act on a failed verification or a red-team finding (fix + re-verify)? */
  private timeForFixes(): boolean {
    return this.d.store.msUntilDeadline() > this.reserveMs() + 10 * 60_000;
  }

  private reopen(note: string) {
    this.declared = undefined;
    this.reuseVerdict = false;
    this.plannerDirty = true;
    this.emptyPlans = 0;
    this.plannerNotes.push(note);
    this.d.store.update({ phase: 'work' });
  }

  // ----------------------------------------------------------------- final verification, red team
  /** After the planner declares completion: verify every done-criterion, then red-team once. */
  private async finishChecks(): Promise<'done' | 'reopened'> {
    const { store, cfg } = this.d;
    if (cfg.finalVerify.enabled) {
      store.update({ phase: 'final-verify' });
      // Back here with nothing merged since the last check (a red team that lost the server): the verdict stands, and
      // checking again would spend the time the red team needs.
      // Only on that path: after a failed round's fixes all failed (same head), a new declaration is checked again.
      const head = await this.d.ws.head().catch(() => undefined);
      const reuse = this.reuseVerdict && this.lastVerify && head === this.lastVerify.head ? this.lastVerify : undefined;
      this.reuseVerdict = false;
      if (reuse) this.event('final_verify_reused', { head: head?.slice(0, 8) });
      const r: { ok: boolean; problems: string[]; server?: boolean; verified?: boolean } = reuse ?? (await this.finalVerify(this.declared, { signal: this.hardStop.signal }));
      // A verification that failed open (no report) is not a verdict to reuse.
      if (!reuse && !r.server) this.lastVerify = r.verified && head ? { head, ok: r.ok, problems: r.problems } : undefined;
      // Stopped while checking: an aborted verification has no verdicts, which must not read as a pass, and neither the
      // red team nor a reopen should follow. run() then wraps up as stopped.
      if (this.stopping) return 'done';
      // Not reopened: the claim stands, workPhase waits for the server (declared, nothing to run), then checks again.
      if (r.server) return 'reopened';
      if (!r.ok && this.verifyRounds < cfg.finalVerify.maxFixRounds && this.timeForFixes()) {
        this.verifyRounds++;
        this.reopen(`FINAL VERIFICATION FAILED (round ${this.verifyRounds}). Fix these, then declare completion again:\n${r.problems.map((p) => `  - ${p}`).join('\n')}`);
        return 'reopened';
      }
    }
    if (cfg.redTeam.enabled && !store.meta.redTeam.ran && !this.stopping && this.timeForFixes()) {
      store.update({ phase: 'red-team' });
      const added = await this.redTeam();
      if (added === 'server') {
        this.reuseVerdict = true;
        return 'reopened';
      }
      // Too late to fix: a reopen now ends at the reserve as "deadline reached" with nothing merged, and turns a verified
      // run into a stopped one. The findings and their (unstarted) fix tasks stay in the report instead.
      if (added > 0 && !this.timeForFixes()) {
        store.update((m) => void (m.redTeam.late = true));
        this.d.journal.entry(`The red team's ${added} fix task(s) were queued too late to run before the deadline; they are left for review.`);
        return 'done';
      }
      if (added > 0) {
        this.reopen(`The red team found material problems; ${added} fix task(s) were queued (${store.meta.redTeam.taskIds.join(', ')}). When they are done, declare completion again.`);
        return 'reopened';
      }
    }
    return 'done';
  }

  /** Verify every done-criterion against a disposable checkout of the run branch. Fail-open on infrastructure trouble. */
  /**
   * `signal`: the hard stop (the run's own, after the planner declares completion). `endsAt` (wrap-up): a window fixed in
   * time; the worktree and the run-level check use part of it, and only the rest is split into checking + the graceful stop.
   */
  private async finalVerify(evidence: string | undefined, o: { signal?: AbortSignal; endsAt?: number }): Promise<{ ok: boolean; problems: string[]; server?: boolean; verified?: boolean }> {
    const { ws, store, board, cfg, factory } = this.d;
    this.verifiedHead = (await ws.head().catch(() => undefined)) ?? 'unknown';
    let serverLost = false;
    let verified = false;
    store.update((m) => {
      // Leftovers and citation gaps belong to the round that wrote them, not to a later branch state.
      delete m.finalVerify;
      delete m.citations;
    });
    const problems: string[] = [];
    let handle: FinalVerifierHandle | undefined;
    let created = false;
    try {
      const cwd = await ws.createTaskWorktree('final');
      created = true;
      let check: { cmd: string; ok: boolean; output: string } | undefined;
      if (store.meta.check) {
        const r = await (this.d.check ?? runCheck)(store.meta.check, cwd);
        check = { cmd: store.meta.check, ok: r.ok, output: r.output };
        this.event('final_check', { ok: r.ok }); // its own event: the session after it may be skipped or fail
        if (!r.ok) problems.push(`The run-level check \`${store.meta.check}\` fails on the final branch: ${r.output.split('\n').slice(-3).join(' | ')}`);
      }
      // Deterministic, and the same for every model: which cited URLs no web_fetch in this run ever opened. Before the
      // window is split: the scan reads every session log, and its time must not come out of the graceful stop.
      // It fails open: a malformed log line must not cost the run its verification.
      let citations: CitationGaps | undefined;
      try {
        citations = citationGaps(store.paths.runDir, ws.wsDir, store.meta.deliverables);
        const c = citations;
        const keep = (g: { cited: number; unopened: string[] }) => ({ cited: g.cited, unopenedCount: g.unopened.length, unopened: g.unopened.slice(0, 30) });
        store.update((m) => void (m.citations = { ...keep(c), ...(c.primary ? { primary: { path: c.primary.path, ...keep(c.primary) } } : {}) }));
      } catch (err: any) {
        this.event('citation_scan_error', { error: String(err?.message ?? err) });
      }
      // The same idea for the reader: task ids, notes about the work, pointers to working files, an answer that comes last.
      let traces: ProcessTraces | undefined;
      store.update((m) => void (m.traces = undefined)); // a failed scan must not leave an earlier check's traces in the report
      try {
        traces = processTraces(ws.wsDir, mainDeliverable(store.meta.deliverables), board.all().map((t) => t.id), await ws.filesAddedSinceBase(), await ws.trackedFiles());
        const t = traces;
        store.update((m) => void (m.traces = t && traceCount(t) ? { path: t.path, processCount: t.process.length, process: t.process.slice(0, 10), files: t.files.slice(0, 10), ...(t.noAnswerFirst ? { noAnswerFirst: t.noAnswerFirst } : {}) } : undefined));
      } catch (err: any) {
        this.event('trace_scan_error', { error: String(err?.message ?? err) });
      }
      // Quotes in the main deliverable on nothing the run read, and an index of the saved pages: both baseline AC runs
      // (Dec 3) stopped with checks left, reopening pages the run had already saved whole.
      const { quotes, pages } = await this.finalEvidence();
      const prompt = buildFinalVerifierPrompt(this.d.promptCtx(), board, evidence, check, this.evidence.line() || undefined, citations, cfg.finalVerify.enforceTraces ? traces : undefined, { quotes, pages });
      handle = await factory.finalVerifier({ cwd, prompt });
      this.recordSession('finalverify', handle);
      let signal = o.signal;
      let heldStop: { signal: AbortSignal; holdMs: number } | undefined;
      let wallClockMs: number | undefined;
      if (o.endsAt !== undefined) {
        // Timed from here, once the session exists, not from the start of the window: a 3-min check timed from the start
        // would eat the whole stop, and the session's creation would come out of it too (review, Nov 26).
        const times = splitFinalVerify(o.endsAt - Date.now(), cfg.budgets.finalizeGraceMs);
        if (!times) {
          this.event('final_verify_skipped', { reason: 'the run-level check used up the window', leftMs: o.endsAt - Date.now() });
          return { ok: problems.length === 0, problems };
        }
        // The window's end may wait for a report_dod in flight (verdictHoldMs); the user's `ira stop --now` does not wait.
        signal = this.userStop.signal;
        heldStop = { signal: AbortSignal.timeout(times.hardMs), holdMs: verdictHoldMs(store.msUntilDeadline(), times.hardMs, cfg.wrapUp.finalVerifyMarginMs) };
        wallClockMs = times.budgetMs;
      }
      const b = cfg.finalVerify.budgets;
      const run = await runAgent(handle.agent, {
        prompt,
        budgets: { outputTokens: b.outputTokens, toolCalls: b.toolCalls, wallClockMs: wallClockMs ?? b.wallClockMs, steerAt: cfg.budgets.steerAt, finalizeGraceMs: cfg.budgets.finalizeGraceMs },
        isDone: () => !!handle!.report(),
        resultTool: 'report_dod',
        guard: handle.guard,
        signal,
        heldStop,
        serverUp: this.d.serverUp,
        tickMs: this.d.tickMs,
      });
      store.addTokens(run.usage.input, run.usage.output);
      const report = handle.report();
      this.event('final_verify', { reason: run.reason, items: report?.items.map((i) => `${i.id}:${i.status}`), notChecked: report?.notChecked?.length, checkOk: check?.ok, tokens: run.usage.output });
      // The server went away mid-check: nothing was verified, so it must not read as a pass (fail-open is for a verifier
      // that errs, not for one that never ran). The caller waits for the server and checks again.
      if (run.reason === 'server' && !report) {
        this.event('final_verify_lost_to_server', { wrapUp: o.endsAt !== undefined });
        // Only where a retry follows (after a declaration): wrap-up has no second window, so the report says so instead.
        // Nothing was checked, so this head is not verified (wrap-up may check it; staleVerdicts marks what is left).
        this.verifiedHead = undefined;
        if (o.endsAt === undefined && this.checksLostToServer < 3) {
          this.checksLostToServer++;
          serverLost = true;
          this.serverDown = true;
        } else store.update((m) => void (m.finalVerify = { notChecked: ['every done-criterion: the model server went away during this check'] }));
      }
      if (report) {
        verified = true;
        const verdictHead = this.verifiedHead; // before the reset below
        // A report that checked nothing (every criterion "unchecked": the verifier was stopped first) verified nothing on
        // this head, like a check the server cut short: wrap-up checks again instead of trusting it (it read as a pass,
        // review Nov 26). A round that checked some keeps the rest as unknown with the earlier verdict as a note.
        if (report.items.length > 0 && report.items.every((i) => i.status === 'unchecked')) this.verifiedHead = undefined;
        store.update((m) => {
          for (const it of report.items) {
            const d = m.dod.find((x) => x.id === it.id);
            if (!d) continue;
            if (it.status === 'unchecked') {
              // Not looked at this round (time ran out): not a failure, so it does not reopen the run. Fix tasks may have run
              // since an earlier verdict, so the status is unknown now, and the earlier verdict is kept as a note.
              const earlier = d.status !== 'unknown' ? `Earlier round: ${d.status}: ${(d.evidence ?? '').slice(0, 200)}. ` : '';
              d.status = 'unknown';
              d.evidence = `${earlier}Not ${earlier ? 're-' : ''}checked: ${it.evidence}`;
            } else {
              d.status = it.status;
              d.evidence = it.evidence;
            }
          }
          m.finalVerify = { notChecked: report.notChecked ?? [] };
          m.verdictHead = verdictHead;
        });
        for (const it of report.items) if (it.status === 'fail') problems.push(`${it.id}: ${it.evidence}`);
      }
    } catch (err: any) {
      this.event('final_verify_error', { error: String(err?.message ?? err) });
    } finally {
      handle?.dispose();
      if (created) await ws.removeTaskWorktree('final').catch(() => {});
    }
    return { ok: problems.length === 0, problems, server: serverLost, verified };
  }

  /** One adversarial pass. Material findings (up to maxFixTasks) become fix tasks. Returns how many were queued. */
  private async redTeam(): Promise<number | 'server'> {
    const { ws, store, board, cfg, factory } = this.d;
    store.update((m) => void Object.assign(m.redTeam, { ran: true, reported: false })); // set first: a crash must not trigger a second pass
    let handle: RedTeamHandle | undefined;
    let created = false;
    try {
      const cwd = await ws.createTaskWorktree('redteam');
      created = true;
      const prompt = buildRedTeamPrompt(this.d.promptCtx(), board);
      handle = await factory.redTeam({ cwd, prompt });
      this.recordSession('redteam', handle);
      const b = cfg.redTeam.budgets;
      const run = await runAgent(handle.agent, {
        prompt,
        budgets: { outputTokens: b.outputTokens, toolCalls: b.toolCalls, wallClockMs: b.wallClockMs, steerAt: cfg.budgets.steerAt, finalizeGraceMs: cfg.budgets.finalizeGraceMs },
        isDone: () => !!handle!.findings(),
        resultTool: 'report_findings',
        guard: handle.guard,
        signal: this.hardStop.signal,
        serverUp: this.d.serverUp,
        tickMs: this.d.tickMs,
      });
      store.addTokens(run.usage.input, run.usage.output);
      const findings = handle.findings() ?? [];
      this.event('red_team', { reason: run.reason, findings: findings.map((f) => `${f.severity}:${f.title}`), tokens: run.usage.output });
      // Stopped by the user before it reported: its (missing) findings are not a clean bill.
      if (this.stopping && run.reason === 'stopped' && !handle.findings()) store.update((m) => void (m.redTeam.stopped = true));
      // The server went away before it reported: it did not run; run it again once the server is back.
      if (run.reason === 'server' && !handle.findings() && this.checksLostToServer < 3) {
        this.checksLostToServer++;
        this.serverDown = true;
        store.update((m) => void (m.redTeam.ran = false));
        return 'server';
      }
      const material = findings.filter((f) => f.severity !== 'low').slice(0, cfg.redTeam.maxFixTasks);
      // One at a time: the report has to know which finding each task fixes, and a title can be shared or edited.
      const fixes = new Map(
        material.map((f) => [
          f,
          board.add([
            {
              title: `Fix: ${f.title}`.slice(0, 90),
              instructions: `A red-team review of the finished work found this problem:\n\n${f.title}\n\nEvidence:\n${f.evidence}\n\nSuggested fix: ${f.fix}\n\nReproduce it first, fix the root cause, and make sure existing behaviour and checks still pass.`,
              doneWhen: `The problem no longer reproduces: ${f.title}`,
            },
          ]).added[0],
        ]),
      );
      const added = [...fixes.values()].filter((t) => t !== undefined);
      store.update((m) => {
        m.redTeam.findings = findings.map((f) => `[${f.severity}] ${f.title}: ${f.evidence.replace(/\s+/g, ' ').slice(0, 300)}`);
        m.redTeam.reported = !!handle!.findings();
        m.redTeam.notChecked = handle!.notChecked?.() ?? [];
        m.redTeam.taskIds = added.map((t) => t.id);
        m.redTeam.fixes = findings.map((f) => fixes.get(f)?.id ?? null);
      });
      this.persist();
      return added.length;
    } catch (err: any) {
      this.event('red_team_error', { error: String(err?.message ?? err) });
      return 0;
    } finally {
      handle?.dispose();
      if (created) await ws.removeTaskWorktree('redteam').catch(() => {});
    }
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
    // Queued = ready to start once conflicts clear. A slot idle only because a task runs alone is not a reason to
    // plan (that run called the planner 8 times with 9 tasks queued, and its follow-ups pushed the deliverable back).
    if (this.plannerDirty && board.ready().length < idle && idle > 0) return `A worker slot is idle and little work is queued.${notes}`;
    // planAhead: plan while the last startable tasks still run, so the next free worker does not wait for the planner.
    // Nothing READY, not nothing pending: a synthesis waiting on its research is pending nearly all run, so the first
    // version never fired (A/B run 2026-11-26-1326: 0 of 5 planner calls). Running on the board: a finished task stays in
    // this.running through its cleanup, and then nothing runs.
    if (cfg.planAhead && this.finishedSincePlan > 0 && board.ready().length === 0 && board.byStatus('running').length > 0) {
      // Say which it is: A/B run 2026-11-26-1608 was told nothing was queued while its synthesis was, and added research.
      const waiting = board.byStatus('pending').map((t) => t.id);
      return waiting.length > 0
        ? `No queued task can start yet (waiting on other tasks: ${waiting.join(', ')}) and a worker will soon be free. Add only tasks that can start now and are worth doing before those; if there are none, leave the board as it is.${notes}`
        : `Nothing is queued behind the running tasks: add the next tasks now, so the next free worker has one.${notes}`;
    }
    return undefined;
  }

  private startPlanner(reason: string, forEndgame = false) {
    const { board, store, ws, factory } = this.d;
    this.plannerDirty = false;
    this.finishedSincePlan = 0;
    this.plannerNotes = [];
    const liveBefore = board.byStatus('pending').length + this.running.size;
    const stop = (this.plannerStop = new AbortController());
    const drop = (this.plannerDrop = new AbortController());
    this.plannerForEndgame = forEndgame;
    this.event('planner_start', { reason: reason.split('\n')[0] });
    this.planner = (async () => {
      let handle: PlannerHandle | undefined;
      let run: AgentRunResult | undefined;
      try {
        const snapshot = await ws.snapshot().catch(() => undefined);
        const prompt = buildPlannerPrompt(this.d.promptCtx(), board, reason, snapshot, this.budgetLine());
        handle = await factory.planner({ prompt, cwd: ws.wsDir, topup: store.meta.dod.length > 0 });
        this.recordSession('planner', handle);
        run = await runAgent(handle.agent, { prompt, budgets: this.plannerBudgets, isDone: () => false, completeOnIdle: true, saveTools: PLANNER_BOARD_TOOLS, texts: PLANNER_TEXTS, guard: handle.guard, signal: AbortSignal.any([this.hardStop.signal, this.softStop.signal, stop.signal]), dropSignal: drop.signal, serverUp: this.d.serverUp, tickMs: this.d.tickMs });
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
        // Stalled = the planner did nothing at all (no add/update/cancel/set_plan/declare) AND nothing else can move.
        // Replacing a task is not a stall, and neither is a planner that rightly leaves a busy board alone: a live run
        // was stopped as "stalled" with one task running and nine queued.
        const acted = handle.actions() > 0;
        const canProgress = this.running.size > 0 || board.canStartAny();
        if (!acted && !canProgress && run.reason !== 'server' && run.reason !== 'stopped') this.emptyPlans++;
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
        this.plannerForEndgame = false;
      }
    })();
  }

  // ---------------------------------------------------------------------------------- workers
  private startWorker(task: Task) {
    const p: Promise<void> = this.runTask(task)
      .catch(async (err: any) => {
        this.event('task_crash', { id: task.id, error: String(err?.stack ?? err) });
        // A crash after the attempt settled (pending again, or already running as a new attempt) must leave the task
        // alone: the worktree may be the new attempt's.
        if (this.running.get(task.id) !== p || this.d.board.get(task.id)?.status !== 'running') return void this.persist();
        // Keep the attempt's work before anything else: the next attempt carries the patch forward.
        const saved = await this.d.ws.saveStale(task.id, task.attempts).catch(() => undefined);
        if (saved) this.event('stale_worktree_saved', { id: task.id, patch: path.basename(saved) });
        // Saved: the next attempt must not find it and save the same work again under its own number (review, Nov 26).
        if (saved) await this.d.ws.removeTaskWorktree(task.id).catch(() => {});
        try {
          this.d.board.fail(task.id, `internal error: ${err?.message ?? err}`);
        } catch { /* task already settled */ }
        this.persist();
      })
      .finally(() => {
        if (this.running.get(task.id) === p) this.running.delete(task.id);
      });
    this.running.set(task.id, p);
  }

  private async runTask(task: Task): Promise<void> {
    const { board, ws, store, factory } = this.d;
    board.start(task.id);
    this.persist();
    this.event('task_start', { id: task.id, title: task.title, attempt: task.attempts });

    // A worktree left by a crash or a dead daemon (resumed: the interrupted attempt keeps its number) still holds that
    // attempt's work: save it, so carryForward applies it instead of createTaskWorktree deleting it.
    const stale = await ws.saveStale(task.id, task.attempts);
    if (stale) this.event('stale_worktree_saved', { id: task.id, patch: path.basename(stale) });
    const cwd = await ws.createTaskWorktree(task.id);
    // A retry continues from the previous attempt's work instead of redoing it (a rejected research note is usually
    // one gap away from done). If the patch no longer applies to the moved branch, the worker is pointed at it.
    const previous = await this.carryForward(task);
    const prompt = buildWorkerPrompt(this.d.promptCtx(), task, { outputTokens: this.workerBudgets.outputTokens, toolCalls: this.workerBudgets.toolCalls }, previous, this.evidence.searchTrouble());
    const soft = new AbortController();
    this.taskSoft.set(task.id, soft);
    let handle: WorkerHandle | undefined;
    let run: AgentRunResult;
    try {
      handle = await factory.worker({ task, cwd, prompt });
      this.recordSession('worker', handle, task);
      run = await runAgent(handle.agent, { prompt, budgets: this.workerBudgets, isDone: () => !!handle!.result(), guard: handle.guard, signal: this.hardStop.signal, softStop: AbortSignal.any([this.softStop.signal, soft.signal]), softGraceMs: this.d.cfg.wrapUp.workerGraceMs, holdBash: true, serverUp: this.d.serverUp, tickMs: this.d.tickMs, onEvent: (e) => this.observeWeb(task.id, e) });
    } catch (err: any) {
      run = { reason: 'error', error: String(err?.message ?? err), usage: { input: 0, output: 0, toolCalls: 0, turns: 0 }, steered: false, finalized: false };
    }
    // The task's soft stop stays registered through settle: an endgame steer must also reach its verifier, which otherwise
    // ran a full review (up to its 8-min budget) of a non-writer while the writer waited for the slot.
    try {
      // A worker sent back to fix its quotes that never called finish_task again (out of time) still reported. Not after a
      // session error: that attempt is retried with the error's feedback, as one that never reported (its work is saved).
      const pending = handle?.result() || run.reason === 'error' ? undefined : handle?.pending?.();
      if (pending) this.event('result_from_pending', { id: task.id, reason: run.reason });
      const result = handle?.result() ?? pending;
      handle?.dispose();
      store.addTokens(run.usage.input, run.usage.output);
      await this.settle(task, cwd, run, result, soft.signal, previous?.applied ? previous.attempt : undefined);
    } finally {
      this.taskSoft.delete(task.id);
    }
  }

  /**
   * For the final verifier: the main deliverable's quotes that are on nothing the run read (kept in run.json for the
   * report), and the saved pages with an index to grep instead of reopening them. Each fails open on its own.
   */
  private async finalEvidence(): Promise<{ quotes?: { path: string; findings: QuoteFindings }; pages?: { dir: string; index: string; count: number } }> {
    const { store, board, ws } = this.d;
    const out: { quotes?: { path: string; findings: QuoteFindings }; pages?: { dir: string; index: string; count: number } } = {};
    store.update((m) => void (m.quotes = undefined)); // a failed check must not leave an earlier one's quotes in the report
    const main = mainDeliverable(store.meta.deliverables);
    try {
      const f = main ? await this.quotes.checkFiles(ws.wsDir, [main], board.all().flatMap(taskTexts)) : undefined;
      if (main && f) this.event('quote_check_final', { path: main, ...quoteFacts(f) }); // every round: the last one is what `ira stats` shows
      if (main && f?.checked) {
        out.quotes = { path: main, findings: f };
        const first = (ms: QuoteFindings['notFound']) => ms.slice(0, 10).map((m) => m.quote);
        store.update((m) => void (m.quotes = { path: main, checked: f.checked, notFoundCount: f.notFound.length, notFound: first(f.notFound), snippetCount: f.snippetOnly.length, snippetOnly: first(f.snippetOnly) }));
      }
    } catch (err: any) {
      this.event('quote_check_error', { error: String(err?.message ?? err) });
    }
    try {
      const index = pagesIndex(store.paths.pages);
      if (index) {
        atomicWriteString(store.paths.pagesIndex, index);
        out.pages = { dir: store.paths.pages, index: store.paths.pagesIndex, count: index.trimEnd().split('\n').length - 1 };
      }
    } catch {
      // no index: the final verifier opens pages as before
    }
    return out;
  }

  /**
   * Quotes in the task's documents that are on nothing the run read (src/quotes.ts): what finish_task's one reply left.
   * They go to the verifier as notes and to `ira stats`. Fails open: a check that breaks costs the task nothing.
   */
  private async checkQuotes(task: Task, cwd: string, changed: string[]): Promise<string[]> {
    try {
      const f = await this.quotes.checkFiles(cwd, changed, taskTexts(task));
      if (!f.checked) return [];
      this.event('quote_check', { id: task.id, attempt: task.attempts, ...quoteFacts(f) });
      return quoteWarnings(f);
    } catch {
      return [];
    }
  }

  /**
   * An attempt that changed no files but ended with a long message put its work in chat: keep it, and point the retry at
   * it. Kapitsa run 2026-11-25-0856's t2 spent 22 min and 27 page fetches, then its notes came back as 6k chars of text
   * (its server's tool-call parser broke on a literal "<tool_call>" in the notes, a topic about tool calls), and the
   * retry started the research over.
   */
  private salvageChat(task: Task, run: AgentRunResult): string[] {
    const text = run.closingText?.trim() ?? '';
    if (text.length < 1000) return [];
    const file = this.d.ws.chatPath(task.id, task.attempts);
    try {
      atomicWriteString(file, text + '\n');
    } catch {
      return [];
    }
    this.event('chat_salvaged', { id: task.id, chars: text.length, file: path.basename(file) });
    return [`Your previous attempt put its findings in its closing messages instead of a file (${text.length} chars, saved at ${file}). Read that file and write what is useful into your files first, instead of researching it again.`];
  }

  /** Apply the newest saved patch of an earlier attempt to a retry's fresh worktree. */
  private async carryForward(task: Task): Promise<{ applied: boolean; patch: string; attempt: number; files?: boolean; displaced?: string[] } | undefined> {
    const { ws } = this.d;
    const found = await this.findCarry(task);
    const displaced = found ? ws.displacedPatches(task.id) : [];
    return found && displaced.length ? { ...found, displaced } : found;
  }

  private async findCarry(task: Task): Promise<{ applied: boolean; patch: string; attempt: number; files?: boolean } | undefined> {
    const { ws } = this.d;
    for (let a = task.attempts; a >= 1; a--) {
      const patch = ws.patchPath(task.id, a);
      if (fs.existsSync(patch)) {
        const applied = await ws.applyPatch(task.id, patch);
        this.event('carry_forward', { id: task.id, patch: path.basename(patch), applied });
        return { applied, patch, attempt: a };
      }
      // saveStale's fallback when git could not diff a leftover worktree: the files themselves, for the worker to reuse.
      const files = ws.filesCopyPath(task.id, a);
      if (fs.existsSync(files)) {
        this.event('carry_forward', { id: task.id, patch: path.basename(files), applied: false });
        return { applied: false, patch: files, attempt: a, files: true };
      }
    }
    return undefined;
  }

  /** Turn a finished agent run into: committed+merged work, a retry, or a permanent failure. */
  private async settle(task: Task, cwd: string, run: AgentRunResult, result: TaskResult | undefined, soft?: AbortSignal, carriedAttempt?: number): Promise<void> {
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
    let errorFail: (() => Promise<void>) | undefined;
    if (finalResult?.status === 'failed') return this.failTask(task, `worker reported failure: ${finalResult.summary}`, [`The worker reported failure: ${finalResult.summary}`], end);
    if (noResult && run.reason === 'error') {
      // "Try again" made run 2026-11-24-0443's t14 repeat the 3.2 MB fetch that had filled its context: say what to avoid.
      const overflow = /context window|context_length_exceeded/i.test(run.error ?? '');
      const feedback = overflow
        ? [`Your previous attempt ended when its conversation outgrew the model's context window (${run.error}). A tool result was too big: do not fetch raw data files (JSON, CSV) or whole long pages (use web_fetch with find, or a narrower URL), read large files in line ranges, and keep findings in files as you go.`]
        : [`The session failed with an error: ${run.error}. Try again.`];
      errorFail = async () => this.failTask(task, `agent error: ${run.error}`, [...feedback, ...((await ws.changedFiles(task.id).catch(() => ['?'])).length === 0 ? this.salvageChat(task, run) : [])], end);
      // Before the last attempt, retry (its patch carries forward). On the last one, keep whatever passes the gate, like
      // any session that ends without a result: run 2026-11-24-0443's t14 errored on its last attempt with 15k chars of
      // REPORT.md fixes in its worktree, and they never landed.
      if (task.attempts < task.maxAttempts) return errorFail();
    }

    const changed = await ws.changedFiles(task.id);
    const gate = await gateTask(task, changed, cwd, store.meta.check, this.d.check, ws.wsDir);
    for (const w of gate.warnings) journal.event('warning', { id: task.id, warning: w });
    // A failed check means another attempt, unless none can come: then work whose only problem is its own check is kept
    // as partial and the report says so first. Run 2026-12-02-0321 lost a finished 2,422-word REPORT.md this way: the
    // planner's check counted URLs with `[^ )>"\]]+`, which macOS grep reads otherwise (0 of 25), 3 min before the end.
    const noRetry = this.stopping || !this.timeForFixes() || !!soft?.aborted || task.attempts >= task.maxAttempts;
    const keep = !gate.ok && gate.ownCheck && noRetry ? gate.ownCheck : undefined;
    if (!gate.ok && !keep) return errorFail ? errorFail() : this.failTask(task, gate.feedback[0].split('\n')[0], [...gate.feedback, ...(changed.length === 0 ? this.salvageChat(task, run) : [])], end);
    if (keep) {
      this.event('kept_failing_check', { id: task.id, check: keep.cmd, why: keep.why });
      journal.entry(`${task.id} ${task.title}: its own check \`${keep.cmd}\` ${keep.why}, and no retry could run: the work is kept as partial.`);
    }

    if (noResult) {
      // Ran out of budget (or stopped without finish_task) but the work passes the gate: keep it, never lose work.
      if (changed.length === 0) return errorFail ? errorFail() : this.failTask(task, `ended without a result (${run.reason}) and no files changed`, [`You ran out of budget (${run.reason}) before changing any files or reporting. Be more direct: make the change first.`, ...this.salvageChat(task, run)], end);
      // Carried-forward work keeps what a reviewer said about it (the issues live only in feedback otherwise): the latest
      // failure's issues, if its work was carried into this checkout (a rejection always saves the rejected work).
      const last = (task.lastFeedback ?? []).filter((f) => f.startsWith('Reviewer: '));
      const reviewer = carriedAttempt !== undefined ? last.slice(-5).map((f) => `Unresolved reviewer issue: ${f.slice('Reviewer: '.length)}`) : [];
      finalResult = { status: 'partial', summary: `Stopped (${run.reason}) before reporting; the ${changed.length} changed file(s) pass the checks and were kept: ${changed.slice(0, 6).join(', ')}.`, assumptions: [], followups: [`Review and finish "${task.title}" (it ended early)`, ...reviewer] };
    }

    let res = finalResult!;
    if (keep) res = { ...res, status: 'partial', followups: [...res.followups, keptLine({ id: task.id, check: keep.cmd, why: keep.why })] };
    const quoteNotes = await this.checkQuotes(task, cwd, changed);

    // Independent review of "done" work. Fail-open on verifier trouble; on the LAST attempt a rejection
    // keeps the (check-passing) work as partial with the issues recorded, so nothing is lost.
    if (this.d.cfg.verifier.enabled && task.kind === 'work' && res.status === 'done' && !noResult) {
      const v = await this.verify(task, cwd, res, [...gate.warnings, ...quoteNotes], soft);
      if (v.outcome === 'server') {
        await ws.savePatch(task.id, task.attempts);
        await ws.removeTaskWorktree(task.id);
        board.requeue(task.id);
        this.serverDown = true;
        this.persist();
        return end('requeued', { error: 'model server down during verification' });
      }
      if (v.outcome === 'fail') {
        // A retry only helps if there is time for it; late in the run, keep the work and record the issues.
        // Nor for a task the endgame told to finish: its retry would never start (only writers may), and the writer can
        // use its files.
        if (task.attempts < task.maxAttempts && this.timeForFixes() && !soft?.aborted) {
          return this.failTask(task, `verifier rejected the work: ${v.issues[0]}`, v.issues.map((i) => `Reviewer: ${i}`), end);
        }
        res = { ...res, status: 'partial', followups: [...res.followups, ...v.issues.map((i) => `Unresolved reviewer issue: ${i}`)] };
      }
    }

    const trailers = res.assumptions.map((a) => `Assumption: ${a.replace(/\s+/g, ' ')}`).join('\n');
    const sha = await ws.commitTask(task.id, `ira(${task.id}): ${task.title}${trailers ? `\n\n${trailers}` : ''}`);
    let merged: string | undefined;
    if (sha) {
      let ir = await ws.integrate(task.id);
      // No time for a retry (the run is stopping, as for a late verifier rejection, or the endgame told this task to finish):
      // run 2026-12-01-2114's writer lost a finished, verified REPORT.md to a conflict in a note outside its touches, and its
      // "retry" came after the deadline. So the task keeps its declared files, and the branch the others it conflicts in.
      if (!ir.ok && (this.stopping || !this.timeForFixes() || soft?.aborted)) {
        const patch = await ws.savePatch(task.id, task.attempts); // first: what is dropped below is then only there
        ir = await ws.integrate(task.id, {
          declared: (f) => task.touches.length === 0 || underTouches(f, task.touches),
          replaceDeclared: res.status === 'done', // unfinished or rejected work does not replace what another task merged
          accept: async (files) => {
            const g = await gateTask(task, files, cwd, store.meta.check, this.d.check, ws.wsDir);
            return g.ok || (!!keep && !!g.ownCheck); // kept with its failing check: the same test as above
          },
        });
        if (ir.settled) {
          const { kept, dropped } = ir.settled;
          const at = patch ? path.basename(patch) : 'no patch';
          this.event('late_conflict', { id: task.id, kept, dropped, patch });
          journal.entry(`${task.id} conflicted with work already on the branch and there was no time for a retry: ${[kept.length ? `took its version of ${kept.join(', ')}` : '', dropped.length ? `left out its edits to ${dropped.join(', ')}` : ''].filter(Boolean).join('; ')}. All of it is in attempts/${at}.`);
          res = {
            ...res,
            followups: [...res.followups, ...conflictLines({ id: task.id, kept, dropped, patch })],
          };
        }
      }
      if (!ir.ok) {
        const files = ir.conflict?.files.join(', ') ?? '?';
        // A conflict mostly reflects planning (overlapping tasks), not worker quality: the first two don't use up an attempt.
        const priorConflicts = task.feedback.filter((f) => f.includes('conflicted with work merged')).length;
        return this.failTask(task, `merge conflict with work already on the branch (${files})`, [`Your change conflicted with work merged in the meantime (files: ${files}). Your next attempt starts from the latest branch state: re-apply your change on top of it, reusing what is already there instead of recreating it.`], end, priorConflicts < 2);
      }
      merged = ir.sha;
    }
    board.complete(task.id, res, merged);
    this.finishedSincePlan++; // here, not at task_end: the next task may start (and planAhead ask) before that is logged
    this.persist(); // merged: a crash from here on must not run it again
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

  private async verify(task: Task, cwd: string, res: TaskResult, warnings: string[], soft?: AbortSignal): Promise<{ outcome: 'pass' | 'fail' | 'skipped' | 'server'; issues: string[] }> {
    const { ws, store, cfg } = this.d;
    let handle: VerifierHandle | undefined;
    try {
      const diff = await ws.diff(task.id);
      const prompt = buildVerifierPrompt(this.d.promptCtx(), task, res, diff, warnings);
      handle = await this.d.factory.verifier({ task, cwd, prompt });
      this.recordSession('verifier', handle, task);
      const vb = cfg.verifier.budgets;
      const run = await runAgent(handle.agent, {
        prompt,
        budgets: { outputTokens: vb.outputTokens, toolCalls: vb.toolCalls, wallClockMs: vb.wallClockMs, steerAt: cfg.budgets.steerAt, finalizeGraceMs: cfg.budgets.finalizeGraceMs },
        isDone: () => !!handle!.verdict(),
        resultTool: 'verdict',
        guard: handle.guard,
        signal: this.hardStop.signal,
        softStop: soft ? AbortSignal.any([this.softStop.signal, soft]) : this.softStop.signal,
        softGraceMs: cfg.wrapUp.verifierGraceMs,
        serverUp: this.d.serverUp,
        tickMs: this.d.tickMs,
      });
      store.addTokens(run.usage.input, run.usage.output);
      const v = handle.verdict();
      this.event('verify', { id: task.id, reason: run.reason, pass: v?.pass, issues: v?.issues, concerns: v?.concerns, tokens: run.usage.output });
      if (run.reason === 'server' || run.reason === 'stopped') return { outcome: 'server', issues: [] };
      if (!v) return { outcome: 'skipped', issues: [] }; // fail-open: a flaky reviewer must not block good work
      return { outcome: v.pass ? 'pass' : 'fail', issues: v.issues };
    } catch (err: any) {
      this.event('verify_error', { id: task.id, error: String(err?.message ?? err) });
      return { outcome: 'skipped', issues: [] };
    } finally {
      handle?.dispose();
    }
  }

  private async failTask(task: Task, reason: string, feedback: string[], end: (o: string, e?: Record<string, unknown>) => void, free = false): Promise<void> {
    const { board, ws, store, journal } = this.d;
    const patch = await ws.savePatch(task.id, task.attempts);
    await ws.removeTaskWorktree(task.id);
    const t = board.fail(task.id, reason, { feedback, consumeAttempt: !free });
    if (t.status === 'failed') this.finishedSincePlan++; // a retry goes back to pending: nothing new to plan around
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
  /** Scores the workers' notes for the report's order. Fails open: false leaves the report as it is. */
  private async rankNotes(): Promise<boolean> {
    const { store, board, rankNotes } = this.d;
    const notes = workerNotes(board.all()).map((n) => n.text);
    if (!rankNotes || notes.length < 2 || this.userStop.signal.aborted) return false;
    const left = store.msUntilDeadline();
    if (left < 2 * RANK_NOTES_MS) {
      this.event('notes_rank_skipped', { leftMs: left });
      return false;
    }
    const t0 = Date.now();
    try {
      const scores = await rankNotes(notes, AbortSignal.any([this.userStop.signal, AbortSignal.timeout(RANK_NOTES_MS)]));
      store.update((m) => void (m.noteScores = notes.map((text, i) => ({ text, score: Math.round(scores[i] * 1000) / 1000 }))));
      this.event('notes_ranked', { notes: notes.length, ms: Date.now() - t0 });
      return true;
    } catch (err: any) {
      this.event('notes_rank_error', { error: String(err?.message ?? err), ms: Date.now() - t0 });
      return false;
    }
  }

  private async wrapUp(status: RunEnd, reason?: string): Promise<RunEnd> {
    const { store, board, ws, journal } = this.d;
    store.update({ phase: 'wrap-up' });
    this.hardStop.abort();
    await Promise.allSettled([...this.running.values(), ...(this.planner ? [this.planner] : [])]);
    // The reserve exists for this: a run that ended without verifying (deadline, stall) still gets its done-criteria
    // checked so the report states what is true. Skipped on user stop, crash, or when time is nearly gone.
    const left = store.msUntilDeadline();
    const { finalVerifyMarginMs } = this.d.cfg.wrapUp;
    const head = await ws.head().catch(() => undefined);
    const unverified = this.verifiedHead === undefined || head !== this.verifiedHead;
    const wouldVerify = unverified && this.d.cfg.finalVerify.enabled && status !== 'failed' && !store.stopRequested() && board.byStatus('done').length > 0 && left > 2 * finalVerifyMarginMs;
    if (wouldVerify && this.serverDown && !(await this.d.serverUp().catch(() => false))) this.event('final_verify_skipped', { reason: 'the model server is unreachable' });
    else if (wouldVerify) {
      const runMs = Date.parse(store.meta.deadline) - Date.parse(store.meta.startedAt);
      const windowMs = Math.min(finalVerifyWindowMs(this.d.cfg, runMs), left - finalVerifyMarginMs);
      if (splitFinalVerify(windowMs, this.d.cfg.budgets.finalizeGraceMs)) {
        store.update({ phase: 'final-verify' });
        await this.finalVerify(undefined, { endsAt: Date.now() + windowMs });
      } else this.event('final_verify_skipped', { reason: 'too little time left for a graceful stop', leftMs: left, windowMs });
    }
    store.update({ phase: 'wrap-up' });
    await this.staleVerdicts();
    try {
      await ws.commitWorkspace('ira: wrap-up');
    } catch (e: any) {
      this.event('warning', { warning: `wrap-up commit failed: ${e.message}` });
    }
    if (!store.meta.redTeam.ran) {
      const why = !this.d.cfg.redTeam.enabled ? 'turned off' : status === 'completed' || reason === 'deadline reached' ? 'no time left' : 'the run ended before it';
      store.update((m) => void (m.redTeam.skipped = why));
    }
    const meta = store.update({ status: status === 'completed' ? 'completed' : status === 'stopped' ? 'stopped' : 'failed', phase: 'done', endedAt: new Date().toISOString(), stopReason: reason });
    let commits: string[] = [];
    try {
      commits = await ws.commitsSinceBase();
    } catch { /* workspace unreadable: report without it */ }
    const write = () => atomicWriteString(store.paths.report, renderReport({ meta: store.meta, tasks: board.all(), commits, evidence: this.evidence.line() || undefined, missingDeliverables: this.missingDeliverables(), answer: mainAnswer(ws.wsDir, meta.deliverables), ...reportNumbers(store.paths.runDir) }));
    write();
    this.persist();
    // A nicety after the report exists, so it can cost neither the report nor the deadline.
    try {
      if (await this.rankNotes()) write();
    } catch (err: any) {
      this.event('notes_rank_error', { error: String(err?.message ?? err) });
    }
    journal.event('run_end', { status, reason });
    return status;
  }
}

