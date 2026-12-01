/**
 * Pre-flight: the few minutes before bed when the user is still present. A planner session may ask up to
 * five clarifying questions, then proposes a plan (definition of done, deliverables, first tasks) that the
 * user approves, edits, revises or cancels. The approved plan seeds the run; the daemon then detaches.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { Board } from './board.js';
import { atomicWriteString } from './fsutil.js';
import { markMemory } from './leads.js';
import type { RunStore } from './run.js';
import { runAgent, type AgentLike } from './agent/run-agent.js';
import { addTaskBatch, makePreflightTools, renderPlanFile, type PlanReview, type PreflightIO, type PreflightState, type ProposedPlan, type Question } from './agent/tools.js';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';

export interface PreflightSession {
  agent: AgentLike;
  guard: { finalizing: boolean };
  sessionFile?(): string | undefined;
  dispose(): void;
}
export type PreflightFactory = (input: { cwd: string; tools: ToolDefinition[] }) => Promise<PreflightSession>;

export interface PreflightResult {
  status: 'approved' | 'quit' | 'no-plan';
  plan?: ProposedPlan;
  error?: string;
  questionsAsked: number;
}

export async function runPreflight(o: {
  objective: string;
  cwd: string;
  io: PreflightIO;
  factory: PreflightFactory;
  serverUp?: () => Promise<boolean>;
  /** Extra context lines for the model (e.g. "repo mode: working on branch X"). */
  notes?: string[];
  /** Called once the session exists, so the caller can record it (the daemon's journal does not exist yet). */
  onSession?: (file: string | undefined) => void;
}): Promise<PreflightResult> {
  const state: PreflightState = { questionsAsked: 0 };
  const session = await o.factory({ cwd: o.cwd, tools: makePreflightTools(o.io, state) });
  o.onSession?.(session.sessionFile?.());
  try {
    const prompt = [`# Objective\n${o.objective}`, ...(o.notes ?? []), '\nThe user is present and waiting. Begin.'].join('\n');
    const run = await runAgent(session.agent, {
      prompt,
      // The wall clock includes the time the human spends answering, so it is deliberately generous; tokens bound the model.
      budgets: { outputTokens: 25_000, toolCalls: 40, wallClockMs: 2 * 60 * 60_000, steerAt: 0.8, finalizeGraceMs: 2 * 60_000 },
      isDone: () => !!state.plan || !!state.quit,
      resultTool: 'propose_plan',
      guard: session.guard,
      serverUp: o.serverUp,
    });
    if (state.quit) return { status: 'quit', questionsAsked: state.questionsAsked };
    if (state.plan) return { status: 'approved', plan: state.plan, questionsAsked: state.questionsAsked };
    return { status: 'no-plan', error: run.error ?? `the planner ended without proposing a plan (${run.reason})`, questionsAsked: state.questionsAsked };
  } finally {
    session.dispose();
  }
}

/** Make an approved plan the run's plan: meta (done-criteria, deliverables, check), plan.md, and the first tasks. */
export function applyPlan(store: RunStore, board: Board, plan: ProposedPlan): { added: string[]; errors: string[] } {
  store.update({
    approach: plan.approach.trim(),
    deliverables: plan.deliverables.map((d) => d.trim()).filter(Boolean),
    check: plan.check?.trim() || store.meta.check,
    dod: plan.definitionOfDone.map((t, i) => ({ id: `d${i + 1}`, text: t.trim(), status: 'unknown' as const })),
  });
  atomicWriteString(store.paths.plan, renderPlanFile(store));
  const { created, errors } = addTaskBatch(board, plan.tasks);
  const added = created.filter((c): c is { id: string } => !!c).map((c) => c.id);
  markMemory(store, board, added); // approved is not verified: the workers are told
  return { added, errors };
}

// ------------------------------------------------------------------------------------------- display
export function formatPlan(plan: ProposedPlan): string {
  const out: string[] = ['', '━━ Proposed plan ━━', '', `Approach: ${plan.approach.trim()}`, '', 'Definition of done:'];
  plan.definitionOfDone.forEach((d, i) => out.push(`  d${i + 1}. ${d}`));
  out.push('', `Deliverables: ${plan.deliverables.join(', ') || '(none)'}`);
  if (plan.check) out.push(`Check command: ${plan.check}`);
  if (plan.assumptions?.length) {
    out.push('', "Assumptions I'm making (tell me if any is wrong):");
    for (const a of plan.assumptions) out.push(`  - ${a}`);
  }
  out.push('', 'First tasks:');
  plan.tasks.forEach((t, i) => {
    const after = t.after?.length ? `  [after ${t.after.map((n) => n + 1).join(', ')}]` : '';
    out.push(`  ${i + 1}. ${t.title}${after}`, `     done when: ${t.doneWhen}`);
  });
  out.push('');
  return out.join('\n');
}

/** Parse + validate a hand-edited plan (JSON). */
export function parsePlanJson(raw: string): { plan?: ProposedPlan; error?: string } {
  let j: any;
  try {
    j = JSON.parse(raw);
  } catch (e: any) {
    return { error: `not valid JSON: ${e.message}` };
  }
  const strs = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string');
  if (typeof j.approach !== 'string' || !j.approach.trim()) return { error: '"approach" must be a non-empty string' };
  if (!strs(j.definitionOfDone) || j.definitionOfDone.length === 0) return { error: '"definitionOfDone" must be a non-empty array of strings' };
  if (!strs(j.deliverables)) return { error: '"deliverables" must be an array of strings' };
  if (!Array.isArray(j.tasks) || j.tasks.length === 0) return { error: '"tasks" must be a non-empty array' };
  for (const [i, t] of j.tasks.entries()) {
    if (!t || typeof t.title !== 'string' || typeof t.instructions !== 'string' || typeof t.doneWhen !== 'string') return { error: `tasks[${i}] needs string title, instructions and doneWhen` };
    // A hand-edited plan is not schema-checked like a tool call: a string for touches, or a non-list after, crashed here.
    if (t.touches !== undefined && !strs(t.touches)) return { error: `tasks[${i}].touches must be an array of strings (file or directory paths)` };
    if (t.after !== undefined && !(Array.isArray(t.after) && t.after.every((n: unknown) => Number.isInteger(n) && (n as number) >= 0))) return { error: `tasks[${i}].after must be an array of earlier task positions (0-based integers)` };
  }
  // The same check propose_plan runs: otherwise a task the board refuses (and everything "after" it) is dropped
  // only after the user approved the plan.
  const { errors } = addTaskBatch(new Board(), j.tasks);
  if (errors.length) return { error: errors.join('; ') };
  return { plan: j as ProposedPlan };
}

// ------------------------------------------------------------------------------------------- terminal
export interface TerminalIO extends PreflightIO {
  close(): void;
}

export function terminalIO(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout, editor = process.env.EDITOR || process.env.VISUAL || 'vi'): TerminalIO {
  const rl = readline.createInterface({ input, output });
  const say = (s: string) => void output.write(s + '\n');

  const editInEditor = (plan: ProposedPlan): ProposedPlan | undefined => {
    const file = path.join(os.tmpdir(), `ira-plan-${process.pid}.json`);
    fs.writeFileSync(file, JSON.stringify(plan, null, 2));
    rl.pause();
    try {
      const r = spawnSync(editor, [file], { stdio: 'inherit', shell: true });
      if (r.status !== 0) return undefined;
      const parsed = parsePlanJson(fs.readFileSync(file, 'utf8'));
      if (parsed.error) {
        say(`Could not use the edited plan: ${parsed.error}`);
        return undefined;
      }
      return parsed.plan;
    } finally {
      rl.resume();
      fs.rmSync(file, { force: true });
    }
  };

  return {
    note: say,
    async ask(questions: Question[]) {
      const answers: string[] = [];
      for (const [i, q] of questions.entries()) {
        say(`\n? (${i + 1}/${questions.length}) ${q.question}${q.default ? `\n  default: ${q.default}` : ''}`);
        answers.push((await rl.question('> ')).trim());
      }
      return answers;
    },
    async review(plan: ProposedPlan): Promise<PlanReview> {
      let current = plan;
      for (;;) {
        say(formatPlan(current));
        const a = (await rl.question('[a]pprove and start   [e]dit as JSON   [r]evise (tell me what to change)   [q]uit  > ')).trim().toLowerCase();
        if (a === 'a' || a === 'approve' || a === 'y') return { action: 'approve', plan: current };
        if (a === 'q' || a === 'quit') return { action: 'quit' };
        if (a === 'r' || a === 'revise') {
          const feedback = (await rl.question('What should change? > ')).trim();
          if (feedback) return { action: 'revise', feedback };
        }
        if (a === 'e' || a === 'edit') {
          const edited = editInEditor(current);
          if (edited) current = edited;
        }
      }
    },
    close: () => rl.close(),
  };
}
