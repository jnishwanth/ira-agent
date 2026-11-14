import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { StringEnum } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import type { Board, NewTask, TaskKind, TaskResult } from '../board.js';
import { atomicWriteString } from '../fsutil.js';
import type { RunStore } from '../run.js';

const text = (t: string, extra: { terminate?: boolean } = {}) => ({ content: [{ type: 'text' as const, text: t }], details: {}, ...extra });

// ---------------------------------------------------------------------------------------------
// Worker: finish_task — the only way a result leaves a session (schema-validated, no parsing).
// ---------------------------------------------------------------------------------------------

export interface FinishSink {
  result?: TaskResult;
  calls: number;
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

export function makeFinishTool(sink: FinishSink): ToolDefinition {
  return defineTool({
    name: 'finish_task',
    label: 'Finish task',
    description: 'Report the outcome of your task. Call exactly once, when you are done or when told to wrap up. Ends your session.',
    parameters: Type.Object({
      status: StringEnum(['done', 'partial', 'failed'] as const, { description: 'done = the done-criterion is met; partial = useful work exists but it is not met; failed = no useful progress.' }),
      summary: Type.String({ description: '2-5 sentences: what you did and which files hold the results.' }),
      assumptions: Type.Optional(Type.Array(Type.String(), { description: 'Guesses you made instead of asking. One short sentence each.' })),
      followups: Type.Optional(Type.Array(Type.String(), { description: 'Valuable work you noticed but left out of scope.' })),
    }),
    async execute(_id, p) {
      sink.calls++;
      if (sink.result) return text('A result was already recorded; ignoring this call.', { terminate: true });
      sink.result = { status: p.status as TaskResult['status'], summary: p.summary.trim(), assumptions: normalizeList(p.assumptions), followups: normalizeList(p.followups) };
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

const LIVE_CAP = 20;

export function makePlannerTools(ctx: PlannerCtx): ToolDefinition[] {
  const { board, store } = ctx;
  const live = () => board.byStatus('pending').length + board.byStatus('running').length;

  const setPlan = defineTool({
    name: 'set_plan',
    label: 'Set plan',
    description: 'Record the definition of done, deliverables and approach for this run. Only allowed before any task has completed.',
    parameters: Type.Object({
      definitionOfDone: Type.Array(Type.String(), { minItems: 1, maxItems: 8, description: 'Concrete, independently checkable criteria. Each states how it can be verified.' }),
      deliverables: Type.Array(Type.String(), { description: 'Files/directories that hold the result (e.g. REPORT.md, src/ratelimit.ts).' }),
      approach: Type.String({ description: 'The plan in a few sentences.' }),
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
    description: 'Add tasks to the board. Each must be small enough for one worker to finish in ~10-15 minutes. Workers run in isolated checkouts: a task that needs another task\'s files must depend on it (deps/after).',
    parameters: Type.Object({
      tasks: Type.Array(
        Type.Object({
          title: Type.String({ description: 'Short imperative title.' }),
          instructions: Type.String({ description: 'Self-contained instructions: what to do, where, how, and what to read first.' }),
          doneWhen: Type.String({ description: 'Concrete, observable acceptance criterion.' }),
          kind: Type.Optional(StringEnum(['work', 'review'] as const, { description: 'work (default) changes files; review only inspects and reports.' })),
          check: Type.Optional(Type.String({ description: 'Shell command that must exit 0 for this task.' })),
          touches: Type.Optional(Type.Array(Type.String(), { description: 'Path prefixes this task will modify. Overlapping tasks never run concurrently.' })),
          deps: Type.Optional(Type.Array(Type.String(), { description: 'Ids of EXISTING tasks that must finish first.' })),
          after: Type.Optional(Type.Array(Type.Integer(), { description: '0-based indexes of EARLIER tasks in this same call that must finish first.' })),
        }),
        { minItems: 1, maxItems: 8 },
      ),
    }),
    async execute(_id, p) {
      if (live() + p.tasks.length > LIVE_CAP) return text(`Refused: ${live()} tasks are already pending/running (cap ${LIVE_CAP}). Wait for some to finish.`);
      const created: Array<{ id: string } | undefined> = [];
      const errors: string[] = [];
      for (const [i, t] of p.tasks.entries()) {
        const fromAfter: string[] = [];
        for (const idx of t.after ?? []) {
          const dep = created[idx];
          if (idx >= i || !dep) errors.push(`tasks[${i}] "${t.title}": "after" index ${idx} does not refer to an earlier, successfully created task`);
          else fromAfter.push(dep.id);
        }
        if (errors.length && errors.at(-1)?.startsWith(`tasks[${i}]`)) {
          created.push(undefined);
          continue;
        }
        const n: NewTask = { title: t.title, instructions: t.instructions, doneWhen: t.doneWhen, kind: t.kind as TaskKind | undefined, check: t.check, touches: t.touches, deps: [...(t.deps ?? []), ...fromAfter] };
        const r = board.add([n]);
        errors.push(...r.errors);
        created.push(r.added[0]);
      }
      ctx.persist();
      const ok = created.filter((c): c is { id: string } => !!c);
      if (ok.length) ctx.actions.count++;
      return text([ok.length ? `Added: ${ok.map((c) => c.id).join(', ')}.` : 'Nothing was added.', ...errors.map((e) => `ERROR ${e}`)].join('\n'));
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
      touches: Type.Optional(Type.Array(Type.String())),
      deps: Type.Optional(Type.Array(Type.String())),
    }),
    async execute(_id, p) {
      const { id, ...patch } = p;
      try {
        board.update(id, patch);
        ctx.persist();
        ctx.actions.count++;
        return text(`Updated ${id}.`);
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
