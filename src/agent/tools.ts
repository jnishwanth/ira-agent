import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { StringEnum } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { Board, type NewTask, type TaskKind, type TaskResult } from '../board.js';
import { atomicWriteString } from '../fsutil.js';
import { markMemory } from '../leads.js';
import type { RunStore } from '../run.js';
import { quoteReply, type QuoteFindings } from '../quotes.js';

const text = (t: string, extra: { terminate?: boolean } = {}) => ({ content: [{ type: 'text' as const, text: t }], details: {}, ...extra });

// ---------------------------------------------------------------------------------------------
// Worker: finish_task — the only way a result leaves a session (schema-validated, no parsing).
// ---------------------------------------------------------------------------------------------

export interface FinishSink {
  result?: TaskResult;
  calls: number;
  /**
   * A result finish_task sent back once (quotes to fix) and has not recorded yet. If the session ends before the second
   * call, this is the result: the worker did report, and its work must not be lost.
   */
  pending?: TaskResult;
}

/** What finish_task checks before it records: the quotes in the task's documents (src/quotes.ts). */
export interface FinishCheck {
  quotes: () => Promise<QuoteFindings>;
  /** The session's guard: a worker out of budget (finalizing) or told to finish now (wrappingUp) is never sent back. */
  guard: { finalizing: boolean; wrappingUp?: boolean };
}

/** Models sometimes put a whole JSON array inside one string element; flatten that, trim, drop empties. */
export function normalizeList(items: string[] | undefined): string[] {
  const out: string[] = [];
  for (const raw of items ?? []) {
    const t = String(raw).trim();
    if (t.startsWith('[') && t.endsWith(']')) {
      try {
        const arr = JSON.parse(t);
        if (Array.isArray(arr) && arr.every((x) => typeof x === 'string')) {
          out.push(...arr.map((x: string) => x.trim()).filter(Boolean));
          continue;
        }
      } catch { /* not JSON: keep as text */ }
    }
    // A stray leading `["` / trailing `"]` from a half-serialised array.
    const hadLead = /^\[\s*"/.test(t);
    const cleaned = (hadLead ? t.replace(/^\[\s*"/, '').replace(/"\s*\]?$/, '') : t.replace(/"\s*\]$/, '')).trim();
    if (cleaned) out.push(cleaned);
  }
  return out;
}

export function makeFinishTool(sink: FinishSink, check?: FinishCheck): ToolDefinition {
  return defineTool({
    name: 'finish_task',
    label: 'Finish task',
    description: 'Report the outcome of your task. Call exactly once, when you are done or when told to wrap up. Ends your session.',
    promptGuidelines: ['Quotation marks in your files mean word for word: quote only what you read in this run, copied exactly. finish_task checks the quotes against the pages the run read.'],
    parameters: Type.Object({
      status: StringEnum(['done', 'partial', 'failed'] as const, { description: 'done = the done-criterion is met; partial = useful work exists but it is not met; failed = no useful progress.' }),
      summary: Type.String({ description: '2-5 sentences: what you did and which files hold the results.' }),
      assumptions: Type.Optional(Type.Array(Type.String(), { description: 'Guesses you made instead of asking. One short sentence each.' })),
      followups: Type.Optional(Type.Array(Type.String(), { description: 'Valuable work you noticed but left out of scope.' })),
    }),
    async execute(_id, p) {
      sink.calls++;
      if (sink.result) return text('A result was already recorded; ignoring this call.', { terminate: true });
      const result: TaskResult = { status: p.status as TaskResult['status'], summary: p.summary.trim(), assumptions: normalizeList(p.assumptions), followups: normalizeList(p.followups) };
      // Once per session, and never for a worker out of budget or told to finish now: it could not act on the reply. The
      // near-budget steer still leaves a turn: it had reached 6 of 16 and 9 of 14 workers in the AC baselines, and run
      // 2026-12-04-1938's t2 finished after it with 5 of 7 quotes on no page, unchecked, while this skipped all steered.
      if (check && sink.pending === undefined && !check.guard.finalizing && !check.guard.wrappingUp && result.status !== 'failed') {
        const f = await check.quotes().catch(() => undefined);
        if (f && (f.notFound.length || f.snippetOnly.length) && !check.guard.finalizing && !check.guard.wrappingUp) {
          sink.pending = result;
          return text(quoteReply(f));
        }
      }
      sink.result = result;
      return text('Recorded. Your task is complete.', { terminate: true });
    },
  }) as unknown as ToolDefinition;
}

// ---------------------------------------------------------------------------------------------
// Planner tools: set_plan, add_tasks, update_task, cancel_task, declare_objective_complete
// ---------------------------------------------------------------------------------------------

export interface PlannerCtx {
  board: Board;
  store: RunStore;
  /** Persist board.json after any mutation. */
  persist: () => void;
  /** Set by declare_objective_complete. */
  declared: { evidence?: string };
  /** Successful planning actions (set_plan/add/update/cancel/declare): the loop's stall detector counts these. */
  actions: { count: number };
}

export function renderPlanFile(store: RunStore): string {
  const m = store.meta;
  return [
    `# Plan: ${m.objective.split('\n')[0]}`,
    '',
    m.approach ? `## Approach\n${m.approach}\n` : '',
    '## Definition of done',
    ...m.dod.map((d) => `- [${d.status === 'pass' ? 'x' : ' '}] ${d.id}: ${d.text}`),
    '',
    '## Deliverables',
    ...(m.deliverables.length ? m.deliverables.map((d) => `- ${d}`) : ['- (none declared)']),
    m.check ? `\n## Check command\n\`${m.check}\`` : '',
    '',
  ].join('\n');
}

/** A task as the model writes it: `deps` are existing ids, `after` are 0-based indexes of earlier tasks in the same batch. */
export interface BatchTask {
  title: string;
  instructions: string;
  doneWhen: string;
  kind?: string;
  check?: string;
  touches?: string[];
  deps?: string[];
  after?: number[];
}

export const TOUCHES_DESCRIPTION = 'Path prefixes this task may modify. Required for every work task. Overlapping tasks never run concurrently; ["."] means it may change anything, so it runs alone.';

/**
 * A file-changing task without touches runs alone. In a live run the planner left them off three research tasks (each
 * title named its notes file) and they waited 1.5h, so planner-facing tools (add_tasks, update_task, propose_plan and
 * hand-edited plans) make the planner say it explicitly. Red-team fix tasks are added by IRA itself and may omit them.
 */
export function touchesError(kind: string | undefined, touches: string[] | undefined): string | undefined {
  if (touches !== undefined && !(Array.isArray(touches) && touches.every((p) => typeof p === 'string'))) return '"touches" must be a list of file or directory paths (strings), e.g. ["notes/topic.md"].';
  if ((kind ?? 'work') === 'review' || (touches ?? []).some((p) => String(p).trim())) return undefined;
  return 'a work task must name the files or directories it writes in "touches" (e.g. ["notes/topic.md"]). Use ["."] only if it may change anything: it then runs alone, with no other file-changing task beside it.';
}

/** Add tasks one by one so later ones can depend (via `after`) on ones created in the same call. */
export function addTaskBatch(board: Board, tasks: BatchTask[]): { created: Array<{ id: string } | undefined>; errors: string[] } {
  const created: Array<{ id: string } | undefined> = [];
  const errors: string[] = [];
  for (const [i, t] of tasks.entries()) {
    const fromAfter: string[] = [];
    let bad = false;
    for (const idx of t.after ?? []) {
      const dep = created[idx];
      if (idx >= i || !dep) {
        errors.push(`tasks[${i}] "${t.title}": "after" index ${idx} does not refer to an earlier, successfully created task`);
        bad = true;
      } else fromAfter.push(dep.id);
    }
    const missing = touchesError(t.kind, t.touches);
    if (missing) {
      errors.push(`tasks[${i}] "${t.title}": ${missing}`);
      bad = true;
    }
    if (bad) {
      created.push(undefined);
      continue;
    }
    const n: NewTask = { title: t.title, instructions: t.instructions, doneWhen: t.doneWhen, kind: t.kind as TaskKind | undefined, check: t.check, touches: t.touches, deps: [...(t.deps ?? []), ...fromAfter] };
    const r = board.add([n]);
    errors.push(...r.errors);
    created.push(r.added[0]);
  }
  return { created, errors };
}

const LIVE_CAP = 20;
/** Tasks one add_tasks call adds; the rest of a bigger call are named in the reply, not rejected with it. */
const TASKS_PER_CALL = 8;


export function makePlannerTools(ctx: PlannerCtx): ToolDefinition[] {
  const { board, store } = ctx;
  const live = () => board.byStatus('pending').length + board.byStatus('running').length;

  const setPlan = defineTool({
    name: 'set_plan',
    label: 'Set plan',
    description: 'Record the definition of done, deliverables and approach for this run. Only allowed before any task has completed.',
    // approach first: in 5 of 13 runs the first set_plan wrote the two long arrays and closed the object before reaching
    // approach (then third), costing a validation round trip on the way to the first task.
    parameters: Type.Object({
      approach: Type.String({ description: 'The plan in a few sentences (write this first).' }),
      definitionOfDone: Type.Array(Type.String(), { minItems: 1, maxItems: 8, description: 'Concrete, independently checkable criteria. Each states how it can be verified.' }),
      deliverables: Type.Array(Type.String(), { description: 'Files/directories that hold the result, the main one first: the file the user reads (e.g. REPORT.md, src/ratelimit.ts), then any notes files.' }),
      check: Type.Optional(Type.String({ description: 'A shell command that must exit 0 for work to be accepted (e.g. "npm test"). Omit if there is none.' })),
    }),
    async execute(_id, p) {
      if (board.byStatus('done').length > 0) return text('Refused: the plan is frozen once work has completed. Use add_tasks for new work.');
      store.update({
        approach: p.approach.trim(),
        deliverables: p.deliverables.map((d) => d.trim()).filter(Boolean),
        check: p.check?.trim() || store.meta.check,
        dod: p.definitionOfDone.map((t, i) => ({ id: `d${i + 1}`, text: t.trim(), status: 'unknown' as const })),
      });
      atomicWriteString(store.paths.plan, renderPlanFile(store));
      ctx.actions.count++;
      return text(`Plan recorded with ${p.definitionOfDone.length} done-criteria. Now add tasks with add_tasks.`);
    },
  });

  const addTasks = defineTool({
    name: 'add_tasks',
    label: 'Add tasks',
    description: `Add tasks to the board, up to ${TASKS_PER_CALL} per call (the reply names any that were not added). Each must be small enough for one worker to finish in ~10-15 minutes. Workers run in isolated checkouts: a task that needs another task\'s files must depend on it (deps/after). A task whose title matches a pending, running or done task is rejected as a duplicate.`,
    parameters: Type.Object({
      tasks: Type.Array(
        Type.Object({
          title: Type.String({ description: 'Short imperative title.' }),
          instructions: Type.String({ description: 'Self-contained instructions: what to do, where, how, and what to read first.' }),
          doneWhen: Type.String({ description: 'Concrete, observable acceptance criterion.' }),
          kind: Type.Optional(StringEnum(['work', 'review'] as const, { description: 'work (default) changes files; review only inspects and reports.' })),
          check: Type.Optional(Type.String({ description: 'Shell command that must exit 0 for this task.' })),
          touches: Type.Optional(Type.Array(Type.String(), { description: TOUCHES_DESCRIPTION })),
          deps: Type.Optional(Type.Array(Type.String(), { description: 'Ids of EXISTING tasks that must finish first.' })),
          after: Type.Optional(Type.Array(Type.Integer(), { description: '0-based indexes of EARLIER tasks in this same call that must finish first.' })),
        }),
        { minItems: 1 }, // the per-call limit is applied in execute, so a bigger call is not wasted
      ),
    }),
    async execute(_id, p) {
      const room = LIVE_CAP - live();
      if (room <= 0) return text(`Refused: ${live()} tasks are already pending/running (cap ${LIVE_CAP}). Wait for some to finish.`);
      // A bigger call adds what fits and names the rest, instead of being rejected whole: a 3 h run's first add_tasks
      // (30k chars) was refused by the schema's limit, and its retry was then lost to the budget (run 2026-11-24-0443).
      // `after` points only at earlier tasks of the call, so the first ones stand on their own.
      const take = Math.min(TASKS_PER_CALL, room);
      const rest = p.tasks.slice(take);
      const { created, errors } = addTaskBatch(board, p.tasks.slice(0, take) as BatchTask[]);
      const ok = created.filter((c): c is { id: string } => !!c);
      const memory = markMemory(store, board, ok.map((c) => c.id)); // before anything can start one
      ctx.persist();
      if (ok.length) ctx.actions.count++;
      if (rest.length === 0) return text([ok.length ? `Added: ${ok.map((c) => c.id).join(', ')}.` : 'Nothing was added.', ...errors.map((e) => `ERROR ${e}`), ...memory].join('\n'));
      // The skipped tasks are re-sent in a new call, where `after` can no longer point at these: give each position its id.
      const left = LIVE_CAP - live();
      const why = left <= 0 ? `the board is full (${LIVE_CAP} pending/running); add them once some finish` : `at most ${TASKS_PER_CALL} per call; add them in another call now (room for ${left} more)`;
      const ids = created.map((c, i) => `tasks[${i}]→${c ? c.id : 'not added'}`).join(', ');
      return text([
        ok.length ? `Added: ${ids}.` : 'Nothing was added.',
        ...errors.map((e) => `ERROR ${e}`),
        `NOT ADDED (${rest.length}; ${why}): ${rest.map((t, i) => `tasks[${take + i}] "${t.title}"`).join('; ')}. When you re-send them, point at the tasks above with deps (their ids), and number "after" within the new call.`,
        ...memory,
      ].join('\n'));
    },
  });

  const updateTask = defineTool({
    name: 'update_task',
    label: 'Update task',
    description: 'Edit a PENDING task (not running or finished).',
    parameters: Type.Object({
      id: Type.String(),
      title: Type.Optional(Type.String()),
      instructions: Type.Optional(Type.String()),
      doneWhen: Type.Optional(Type.String()),
      check: Type.Optional(Type.String()),
      touches: Type.Optional(Type.Array(Type.String(), { description: TOUCHES_DESCRIPTION })),
      deps: Type.Optional(Type.Array(Type.String())),
    }),
    async execute(_id, p) {
      const { id, ...patch } = p;
      const cur = board.get(id);
      const missing = cur && patch.touches ? touchesError(cur.kind, patch.touches) : undefined;
      if (missing) return text(`ERROR ${id}: ${missing}`);
      try {
        board.update(id, patch);
        const memory = markMemory(store, board, [id]);
        ctx.persist();
        ctx.actions.count++;
        return text([`Updated ${id}.`, ...memory].join('\n'));
      } catch (e: any) {
        return text(`ERROR ${e.message}`);
      }
    },
  });

  const cancelTask = defineTool({
    name: 'cancel_task',
    label: 'Cancel task',
    description: 'Cancel a PENDING task that is no longer needed.',
    parameters: Type.Object({ id: Type.String(), reason: Type.String() }),
    async execute(_id, p) {
      try {
        board.cancel(p.id);
        ctx.persist();
        ctx.actions.count++;
        return text(`Cancelled ${p.id}.`);
      } catch (e: any) {
        return text(`ERROR ${e.message}`);
      }
    },
  });

  const declare = defineTool({
    name: 'declare_objective_complete',
    label: 'Declare complete',
    description: 'Declare that every definition-of-done criterion is satisfied by completed work. Refused while tasks are pending or running.',
    parameters: Type.Object({ evidence: Type.String({ description: 'Why each criterion is met: files, commit ids, test output.' }) }),
    async execute(_id, p) {
      if (store.meta.dod.length === 0) return text('Refused: no plan exists yet. Call set_plan first.');
      const open = [...board.byStatus('pending'), ...board.byStatus('running')];
      if (open.length) return text(`Refused: ${open.length} task(s) are still open (${open.map((t) => t.id).join(', ')}). Cancel them or wait; then declare completion.`);
      if (board.byStatus('done').length === 0) return text('Refused: no task has completed yet.');
      ctx.declared.evidence = p.evidence.trim();
      ctx.actions.count++;
      return text('Recorded. The run will now be verified and finished.', { terminate: true });
    },
  });

  return [setPlan, addTasks, updateTask, cancelTask, declare] as unknown as ToolDefinition[];
}

// ---------------------------------------------------------------------------------------------
// Verifier: verdict
// ---------------------------------------------------------------------------------------------

export interface Verdict {
  pass: boolean;
  issues: string[];
  concerns: string[];
  evidence: string;
}
export interface VerdictSink {
  verdict?: Verdict;
  calls: number;
}

export function makeVerdictTool(sink: VerdictSink): ToolDefinition {
  return defineTool({
    name: 'verdict',
    label: 'Verdict',
    description: 'Give your final judgment of the worker\'s task. Call exactly once. Ends your session.',
    parameters: Type.Object({
      pass: Type.Boolean({ description: 'true if the done-criterion is met and nothing material is broken; false only for a concrete, material defect.' }),
      issues: Type.Array(Type.String(), { description: 'Blocking problems, each specific and actionable (what is wrong, where). Empty if pass.' }),
      concerns: Type.Optional(Type.Array(Type.String(), { description: 'Non-blocking observations.' })),
      evidence: Type.String({ description: 'One or two sentences on what you checked.' }),
    }),
    async execute(_id, p) {
      sink.calls++;
      if (sink.verdict) return text('A verdict was already recorded.', { terminate: true });
      const issues = normalizeList(p.issues);
      sink.verdict = { pass: p.pass, issues, concerns: normalizeList(p.concerns), evidence: p.evidence.trim() };
      // A "fail" with no stated issue is not actionable: treat it as a pass with a concern, never as a silent rejection.
      if (!sink.verdict.pass && issues.length === 0) sink.verdict = { ...sink.verdict, pass: true, concerns: [...sink.verdict.concerns, 'Verifier answered fail but gave no concrete issue; treated as pass.'] };
      return text('Recorded.', { terminate: true });
    },
  }) as unknown as ToolDefinition;
}

// ---------------------------------------------------------------------------------------------
// Final verifier: report_dod. Red team: report_findings.
// ---------------------------------------------------------------------------------------------

export interface DodReport {
  items: Array<{ id: string; status: 'pass' | 'fail' | 'unchecked'; evidence: string }>;
  /** Checks it meant to do but did not get to (time ran out or it was told to stop). Shown in RUN_REPORT.md. */
  notChecked?: string[];
}
export interface DodSink {
  report?: DodReport;
  calls: number;
}

/**
 * `when` is the session's guard state: `unchecked` is accepted only once the session has been told to stop, so a
 * verifier with time left cannot skip the work by marking everything unchecked (review, Nov 24).
 */
export function makeDodTool(sink: DodSink, when: { stopping?: boolean; finalizing?: boolean }): ToolDefinition {
  return defineTool({
    name: 'report_dod',
    label: 'Report done-criteria',
    description: 'Report, for EVERY definition-of-done criterion, whether it is satisfied. Call exactly once. Ends your session.',
    parameters: Type.Object({
      items: Type.Array(
        Type.Object({
          id: Type.String({ description: 'The criterion id, e.g. d1.' }),
          status: StringEnum(['pass', 'fail', 'unchecked'] as const, {
            description: 'pass only with concrete evidence you observed yourself. unchecked if you did not get to check it before you had to stop: never guess pass or fail.',
          }),
          evidence: Type.String({ description: 'What you ran or read, and what you saw. For a fail, say precisely what is wrong. For unchecked, what is left to check.' }),
        }),
        { minItems: 1 },
      ),
      notChecked: Type.Optional(
        Type.Array(Type.String(), { description: 'Checks you meant to do but did not get to (time ran out or you were told to stop), each specific: what to check and where (e.g. a cited URL and the claim it should support).' }),
      ),
    }),
    async execute(_id, p) {
      sink.calls++;
      if (sink.report) return text('A report was already recorded.', { terminate: true });
      const unchecked = p.items.filter((i) => i.status === 'unchecked').map((i) => i.id.trim());
      if (unchecked.length && !when.stopping && !when.finalizing)
        return text(`Not recorded: you still have time, and unchecked is only for criteria you could not get to before being told to stop. Check ${unchecked.join(', ')} now, then call report_dod again with pass or fail for each.`);
      sink.report = { items: p.items.map((i) => ({ id: i.id.trim(), status: i.status as DodReport['items'][number]['status'], evidence: i.evidence.trim() })), notChecked: normalizeList(p.notChecked) };
      return text('Recorded.', { terminate: true });
    },
  }) as unknown as ToolDefinition;
}

export interface Finding {
  title: string;
  severity: 'high' | 'medium' | 'low';
  evidence: string;
  fix: string;
}
export interface FindingsSink {
  findings?: Finding[];
  /** What it meant to try but did not get to (time ran out or it was told to stop). Shown in RUN_REPORT.md. */
  notChecked?: string[];
  calls: number;
}

export function makeFindingsTool(sink: FindingsSink): ToolDefinition {
  return defineTool({
    name: 'report_findings',
    label: 'Report findings',
    description: 'Report the real, reproducible problems you found (an empty list if none). Call exactly once. Ends your session.',
    parameters: Type.Object({
      findings: Type.Array(
        Type.Object({
          title: Type.String(),
          severity: StringEnum(['high', 'medium', 'low'] as const, { description: 'high = the deliverable is wrong/broken for its stated purpose; medium = a real defect or missing requirement; low = minor.' }),
          evidence: Type.String({ description: 'How you reproduced it: the command and its output, or file and line.' }),
          fix: Type.String({ description: 'What should change.' }),
        }),
        { maxItems: 8 },
      ),
      notChecked: Type.Optional(
        Type.Array(Type.String(), { description: 'What you meant to try but did not get to (time ran out or you were told to stop), each specific: what to try and where.' }),
      ),
    }),
    async execute(_id, p) {
      sink.calls++;
      if (sink.findings) return text('Findings were already recorded.', { terminate: true });
      sink.findings = p.findings.map((f) => ({ title: f.title.trim(), severity: f.severity as Finding['severity'], evidence: f.evidence.trim(), fix: f.fix.trim() }));
      sink.notChecked = normalizeList(p.notChecked);
      return text('Recorded.', { terminate: true });
    },
  }) as unknown as ToolDefinition;
}

// ---------------------------------------------------------------------------------------------
// Pre-flight: ask_user, propose_plan
// ---------------------------------------------------------------------------------------------

export interface Question {
  question: string;
  default?: string;
}
export interface ProposedPlan {
  definitionOfDone: string[];
  deliverables: string[];
  approach: string;
  check?: string;
  assumptions?: string[];
  tasks: BatchTask[];
}
export type PlanReview = { action: 'approve'; plan: ProposedPlan } | { action: 'revise'; feedback: string } | { action: 'quit' };

/** Everything the pre-flight needs from a human. A terminal implementation lives in preflight.ts. */
export interface PreflightIO {
  ask(questions: Question[]): Promise<string[]>;
  review(plan: ProposedPlan): Promise<PlanReview>;
  note(message: string): void;
}
export interface PreflightState {
  plan?: ProposedPlan;
  quit?: boolean;
  questionsAsked: number;
}

export function makePreflightTools(io: PreflightIO, state: PreflightState): ToolDefinition[] {
  const ask = defineTool({
    name: 'ask_user',
    label: 'Ask the user',
    description: 'Ask the user up to 5 clarifying questions BEFORE the unattended run starts. Only ask what would materially change the result and cannot be reasonably guessed; give a default for each so the user can just press Enter. Returns their answers.',
    parameters: Type.Object({
      questions: Type.Array(Type.Object({ question: Type.String(), default: Type.Optional(Type.String({ description: 'What you will assume if they have no preference.' })) }), { minItems: 1, maxItems: 5 }),
    }),
    async execute(_id, p) {
      if (state.questionsAsked >= 5) return text('No more questions: you have already asked 5. Decide and call propose_plan.');
      const qs = p.questions.slice(0, 5 - state.questionsAsked) as Question[];
      state.questionsAsked += qs.length;
      const answers = await io.ask(qs);
      return text(qs.map((q, i) => `Q: ${q.question}
A: ${answers[i]?.trim() || (q.default ? `(no preference) use the default: ${q.default}` : '(no preference) use your best judgment')}`).join('\n\n'));
    },
  });

  const propose = defineTool({
    name: 'propose_plan',
    label: 'Propose plan',
    description: 'Present the plan to the user for approval. They may approve, ask for changes (you will get their feedback; revise and call again) or cancel.',
    parameters: Type.Object({
      definitionOfDone: Type.Array(Type.String(), { minItems: 1, maxItems: 8, description: 'Concrete, independently checkable criteria.' }),
      deliverables: Type.Array(Type.String(), { description: 'Files/directories that hold the result, the main one first: the file the user reads (e.g. REPORT.md, src/ratelimit.ts), then any notes files.' }),
      approach: Type.String({ description: 'The plan in a few sentences.' }),
      check: Type.Optional(Type.String({ description: 'Shell command that must pass for the finished work (e.g. "npm test").' })),
      assumptions: Type.Optional(Type.Array(Type.String(), { description: 'Assumptions this plan rests on, so the user can correct them now.' })),
      tasks: Type.Array(
        Type.Object({
          title: Type.String(),
          instructions: Type.String(),
          doneWhen: Type.String(),
          kind: Type.Optional(StringEnum(['work', 'review'] as const)),
          check: Type.Optional(Type.String()),
          touches: Type.Optional(Type.Array(Type.String(), { description: TOUCHES_DESCRIPTION })),
          deps: Type.Optional(Type.Array(Type.String())),
          after: Type.Optional(Type.Array(Type.Integer())),
        }),
        { minItems: 1, maxItems: 8, description: 'The first tasks. Tasks that use another task\'s output must list it in "after" (0-based index).' },
      ),
    }),
    async execute(_id, p) {
      const plan: ProposedPlan = { ...(p as unknown as ProposedPlan), definitionOfDone: normalizeList(p.definitionOfDone), deliverables: normalizeList(p.deliverables), assumptions: normalizeList(p.assumptions) };
      // Validate before bothering the human.
      const probe = new Board();
      const { errors } = addTaskBatch(probe, plan.tasks);
      if (errors.length) return text(`The plan has errors; fix them and call propose_plan again:\n${errors.map((e) => `- ${e}`).join('\n')}`);
      const r = await io.review(plan);
      if (r.action === 'approve') {
        state.plan = r.plan;
        return text('The user approved the plan.', { terminate: true });
      }
      if (r.action === 'quit') {
        state.quit = true;
        return text('The user cancelled.', { terminate: true });
      }
      return text(`The user asked for changes:\n${r.feedback}\n\nRevise the plan accordingly and call propose_plan again.`);
    },
  });

  return [ask, propose] as unknown as ToolDefinition[];
}
