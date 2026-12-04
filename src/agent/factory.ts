import type { Board, Task } from '../board.js';
import type { QuoteFindings } from '../quotes.js';
import type { SessionFactory } from '../loop.js';
import type { RunStore } from '../run.js';
import type { Role } from '../config.js';
import { makeGuard, type GuardOptions } from './guard.js';
import { pdfTools } from './pdf.js';
import { PLANNER_BOARD_TOOLS, PLANNER_FINALIZE_HINT } from './run-agent.js';
import type { PreflightFactory } from '../preflight.js';
import { FINAL_VERIFIER_SYSTEM, PLANNER_SYSTEM, PREFLIGHT_SYSTEM, REDTEAM_SYSTEM, VERIFIER_SYSTEM, workerSystem } from './prompts.js';
import { createRoleSession, type AgentEnv } from './session.js';
import { makeDodTool, makeFinishTool, makeFindingsTool, makePlannerTools, makeVerdictTool, type DodSink, type FindingsSink, type FinishSink, type PlannerCtx, type VerdictSink } from './tools.js';

export const WORKER_TOOLS = ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash', 'web_search', 'web_fetch'];
export const PLANNER_TOOLS = ['read', 'grep', 'find', 'ls'];
export const VERIFIER_TOOLS = ['read', 'grep', 'find', 'ls'];
/** Final verification and red team may RUN things (in a disposable checkout) but not edit files. */
export const INSPECTOR_TOOLS = ['read', 'grep', 'find', 'ls', 'bash', 'web_search', 'web_fetch'];

/** The real SessionFactory: pi SDK sessions with the guard extension and IRA's result tools. */
/**
 * Each role's guard. The finalize tools are the ones its budget wrap-up asks for: a role left on the default (finish_task)
 * that has no such tool can deliver nothing once it is finalizing (the planner until Nov 24, preflight until Nov 26).
 */
const GUARDS: Record<Role, Pick<GuardOptions, 'finalizeTools' | 'finalizeHint'>> = {
  worker: {},
  verifier: { finalizeTools: ['verdict'] },
  finalverify: { finalizeTools: ['report_dod'] },
  redteam: { finalizeTools: ['report_findings'] },
  planner: { finalizeTools: PLANNER_BOARD_TOOLS, finalizeHint: PLANNER_FINALIZE_HINT },
  preflight: { finalizeTools: ['propose_plan'] },
};
export const roleGuard = (role: Role, root: string, denyBash: string[]) => makeGuard({ root, denyBash, ...GUARDS[role] });

/** `quotes`: the quotes in a task's documents against what the run read, for finish_task's one reply (src/quotes.ts). */
export function piSessionFactory(env: AgentEnv, run: { board: Board; store: RunStore; persist: () => void; quotes?: (task: Task, cwd: string) => Promise<QuoteFindings> }): SessionFactory {
  const denyBash = env.cfg.guard.denyBash;
  return {
    async worker({ task, cwd }) {
      const sink: FinishSink = { calls: 0 };
      const guard = roleGuard('worker', cwd, denyBash);
      const session = await createRoleSession(env, {
        role: 'worker',
        cwd,
        systemPrompt: workerSystem(env.cfg.finalVerify.enforceTraces),
        tools: WORKER_TOOLS,
        customTools: [makeFinishTool(sink, run.quotes ? { quotes: () => run.quotes!(task, cwd), guard: guard.state } : undefined), ...pdfTools(cwd)],
        extensions: [guard.extension],
        web: true,
        name: `${task.id}-a${task.attempts}`,
      });
      return {
        agent: session,
        guard: guard.state,
        result: () => sink.result,
        pending: () => sink.pending,
        sessionFile: () => session.sessionFile,
        dispose: () => session.dispose(),
      };
    },

    async verifier({ task, cwd }) {
      const sink: VerdictSink = { calls: 0 };
      const guard = roleGuard('verifier', cwd, denyBash);
      const session = await createRoleSession(env, {
        role: 'verifier',
        cwd,
        systemPrompt: VERIFIER_SYSTEM,
        tools: VERIFIER_TOOLS,
        customTools: [makeVerdictTool(sink), ...pdfTools(cwd)],
        extensions: [guard.extension],
        web: false,
        name: `${task.id}-a${task.attempts}-verify`,
      });
      return { agent: session, guard: guard.state, verdict: () => sink.verdict, sessionFile: () => session.sessionFile, dispose: () => session.dispose() };
    },

    async finalVerifier({ cwd }) {
      const sink: DodSink = { calls: 0 };
      const guard = roleGuard('finalverify', cwd, denyBash);
      const session = await createRoleSession(env, {
        role: 'finalverify',
        cwd,
        systemPrompt: FINAL_VERIFIER_SYSTEM,
        tools: INSPECTOR_TOOLS,
        customTools: [makeDodTool(sink, guard.state), ...pdfTools(cwd)],
        extensions: [guard.extension],
        web: true,
        name: `final-verify-${Date.now()}`,
      });
      return { agent: session, guard: guard.state, report: () => sink.report, sessionFile: () => session.sessionFile, dispose: () => session.dispose() };
    },

    async redTeam({ cwd }) {
      const sink: FindingsSink = { calls: 0 };
      const guard = roleGuard('redteam', cwd, denyBash);
      const session = await createRoleSession(env, {
        role: 'redteam',
        cwd,
        systemPrompt: REDTEAM_SYSTEM,
        tools: INSPECTOR_TOOLS,
        customTools: [makeFindingsTool(sink), ...pdfTools(cwd)],
        extensions: [guard.extension],
        web: true,
        name: `red-team-${Date.now()}`,
      });
      return { agent: session, guard: guard.state, findings: () => sink.findings, notChecked: () => sink.notChecked, sessionFile: () => session.sessionFile, dispose: () => session.dispose() };
    },

    async planner({ cwd, topup }) {
      const ctx: PlannerCtx = { board: run.board, store: run.store, persist: run.persist, declared: {}, actions: { count: 0 } };
      // While finalizing, the planner may still make its board edits: with the default (finish_task) it could add nothing.
      const guard = roleGuard('planner', cwd, denyBash);
      const session = await createRoleSession(env, {
        role: 'planner',
        cwd,
        systemPrompt: PLANNER_SYSTEM,
        tools: PLANNER_TOOLS,
        customTools: [...makePlannerTools(ctx), ...pdfTools(cwd)],
        extensions: [guard.extension],
        web: false,
        name: `planner-${Date.now()}`,
        thinking: topup ? env.cfg.plannerTopupThinking : undefined,
      });
      return { agent: session, guard: guard.state, declared: () => ctx.declared.evidence, actions: () => ctx.actions.count, sessionFile: () => session.sessionFile, dispose: () => session.dispose() };
    },
  };
}

/** Pre-flight session (runs in the user's terminal process, before the daemon exists). Read-only tools + ask_user/propose_plan. */
export function piPreflightFactory(env: AgentEnv): PreflightFactory {
  return async ({ cwd, tools }) => {
    const guard = roleGuard('preflight', cwd, env.cfg.guard.denyBash);
    const session = await createRoleSession(env, {
      role: 'preflight',
      cwd,
      systemPrompt: PREFLIGHT_SYSTEM,
      tools: PLANNER_TOOLS,
      customTools: [...tools, ...pdfTools(cwd)],
      extensions: [guard.extension],
      web: false,
      name: 'preflight',
    });
    return { agent: session, guard: guard.state, sessionFile: () => session.sessionFile, dispose: () => session.dispose() };
  };
}
