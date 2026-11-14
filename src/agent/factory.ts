import type { Board } from '../board.js';
import type { SessionFactory } from '../loop.js';
import type { RunStore } from '../run.js';
import { makeGuard } from './guard.js';
import { PLANNER_SYSTEM, WORKER_SYSTEM } from './prompts.js';
import { createRoleSession, type AgentEnv } from './session.js';
import { makeFinishTool, makePlannerTools, type FinishSink, type PlannerCtx } from './tools.js';

export const WORKER_TOOLS = ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash', 'web_search', 'web_fetch'];
export const PLANNER_TOOLS = ['read', 'grep', 'find', 'ls'];

/** The real SessionFactory: pi SDK sessions with the guard extension and IRA's result tools. */
export function piSessionFactory(env: AgentEnv, run: { board: Board; store: RunStore; persist: () => void }): SessionFactory {
  const denyBash = env.cfg.guard.denyBash;
  return {
    async worker({ task, cwd }) {
      const sink: FinishSink = { calls: 0 };
      const guard = makeGuard({ root: cwd, denyBash });
      const session = await createRoleSession(env, {
        role: 'worker',
        cwd,
        systemPrompt: WORKER_SYSTEM,
        tools: WORKER_TOOLS,
        customTools: [makeFinishTool(sink)],
        extensions: [guard.extension],
        web: true,
        name: `${task.id}-a${task.attempts}`,
      });
      return {
        agent: session,
        guard: guard.state,
        result: () => sink.result,
        sessionFile: () => session.sessionFile,
        dispose: () => session.dispose(),
      };
    },

    async planner({ cwd }) {
      const ctx: PlannerCtx = { board: run.board, store: run.store, persist: run.persist, declared: {}, actions: { count: 0 } };
      const guard = makeGuard({ root: cwd, denyBash });
      const session = await createRoleSession(env, {
        role: 'planner',
        cwd,
        systemPrompt: PLANNER_SYSTEM,
        tools: PLANNER_TOOLS,
        customTools: makePlannerTools(ctx),
        extensions: [guard.extension],
        web: false,
        name: `planner-${Date.now()}`,
      });
      return { agent: session, guard: guard.state, declared: () => ctx.declared.evidence, actions: () => ctx.actions.count, dispose: () => session.dispose() };
    },
  };
}
