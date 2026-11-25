/**
 * Run one agent session to completion under token / tool-call / wall-clock budgets.
 *
 * Replaces v0's kill-and-salvage: instead of SIGKILLing a subprocess and re-spawning with pasted
 * evidence, we steer at 75% of any budget, and at 100% abort, forbid every tool except finish_task
 * (via the guard, so the tool list and therefore Splash's prefix cache stay untouched) and ask for a result.
 */

export interface AgentLike {
  prompt(text: string): Promise<void>;
  steer(text: string): Promise<unknown>;
  abort(): Promise<void>;
  subscribe(listener: (event: any) => void): () => void;
  dispose(): void;
}

export interface RunBudgets {
  outputTokens: number;
  toolCalls: number;
  wallClockMs: number;
  /** Fraction of any budget at which the agent is told to wrap up. */
  steerAt: number;
  /** How long the post-abort "call finish_task now" prompt may take. */
  finalizeGraceMs: number;
}

export type EndReason =
  | 'finished' // finish_task was called
  | 'no-finish' // the agent stopped without finish_task, even after a nudge
  | 'budget' // budget exhausted and the finalize prompt produced no result
  | 'wallclock'
  | 'wrapup' // the run is ending (deadline reserve / user stop): steered, then finalized after the grace period
  | 'stopped' // external hard stop
  | 'server' // model server down: not the task's fault
  | 'error'; // provider/runtime error with the server up

export interface AgentRunResult {
  reason: EndReason;
  usage: { input: number; output: number; toolCalls: number; turns: number };
  steered: boolean;
  /** True if finish_task came only after the budget-exhausted finalize prompt. */
  finalized: boolean;
  error?: string;
  /**
   * The text of the assistant messages after its last tool call, joined: what it said at the end instead of acting (a
   * write that came back as text, findings it never saved). Not an early plan, and not just a short closing line.
   */
  closingText?: string;
}

export interface RunOptions {
  prompt: string;
  budgets: RunBudgets;
  /** True once finish_task has been recorded. */
  isDone: () => boolean;
  /** Shared with the guard extension: flipping `finalizing` blocks all but finish_task. `stopping` is set once the agent is told to stop. */
  guard: { finalizing: boolean; stopping?: boolean };
  signal?: AbortSignal;
  /**
   * Graceful stop (the run is entering wrap-up). When it fires the agent is told to finish now; if it has not
   * delivered a result `softGraceMs` later it is aborted and asked for one through the normal finalize path.
   */
  softStop?: AbortSignal;
  /**
   * How long a budget or wrap-up abort may be held back while a write/edit call, or the session's result tool, is being
   * generated or executed (default 10 min). Aborting then throws the work away: three tasks of one live run lost their
   * whole output that way, and a final verifier lost its verdict while writing it. The hard stop (`signal`) never waits.
   */
  saveGraceMs?: number;
  softGraceMs?: number;
  /** Asked only after an error, to tell "server down" from a task-level failure. */
  serverUp?: () => Promise<boolean>;
  /** How long a running bash call that writes a file holds an abort (default BASH_WRITE_HOLD_MS). */
  bashWriteHoldMs?: number;
  /** Name of the tool that ends the session with a result. Default `finish_task`. */
  resultTool?: string;
  /** More tools whose call holds a budget abort while it is being generated or executed, like write/edit (the planner's board edits). */
  saveTools?: string[];
  /** Wrap-up texts for a session that has no result tool (the planner); defaults follow `resultTool`. */
  texts?: Partial<ReturnType<typeof wrapUpTexts>>;
  /** For roles without a result tool (the planner): a normal end of the run counts as finished, no nudge. */
  completeOnIdle?: boolean;
  /** How often wall-clock budgets are checked while the agent is quiet (e.g. inside a long tool). */
  tickMs?: number;
  onEvent?: (event: any) => void;
}

export const STEER_TEXT =
  'You are close to your budget for this task. Stop exploring now. If any findings or changes are not in your files yet, write them now (that comes first), then call finish_task. Report anything unfinished as followups.';

/** Tools that save work to disk. Aborting while one of these (or the session's result tool) is generated or executed loses that work. */
const SAVE_TOOLS = new Set(['write', 'edit']);

/** A heredoc start on a command line: `<<EOF`, `<<-'EOF'`, `<<\EOF` (a word delimiter, so not `<<<` or a shift). */
const HEREDOC = /<<-?\s*\\?(['"]?)([A-Za-z_]\w*)\1/;

/** How long a bash call that writes a file is held while it runs: a write takes milliseconds; anything chained after it
 * (a test, a benchmark) has the file written by then and must not hold an abort for minutes. */
export const BASH_WRITE_HOLD_MS = 60_000;

/**
 * The file writes a bash command carries in heredocs: on any command line (not inside a heredoc body), a heredoc fed to a
 * redirect or `tee` ('file': cat > notes/a.md << 'EOF', cat >> "REPORT.md" <<EOF, mkdir -p d && cat > d/x <<EOF), or to
 * python/node whose body opens a file for writing ('script'). Inkling-2-mini writes every file this way (the Nov 25
 * comparison: 11-17k-char notes, REPORT.md in ~10k sections with `cat >>`), so for the save hold and ira stats such a call
 * is a save like write/edit. A redirect-looking `>` inside a body (`if n > 3:`), `2>&1` and `/dev/null` are not writes.
 */
export function bashWrites(command: unknown): Array<{ kind: 'file' | 'script'; body: string }> {
  const lines = (typeof command === 'string' ? command : '').split('\n');
  const out: Array<{ kind: 'file' | 'script'; body: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = HEREDOC.exec(line);
    if (!m || line[m.index - 1] === '<') continue;
    let end = lines.findIndex((l, j) => j > i && l.replace(/^\t+/, '').trim() === m[2]);
    if (end < 0) end = lines.length;
    const body = lines.slice(i + 1, end).join('\n');
    const rest = (line.slice(0, m.index) + ' ' + line.slice(m.index + m[0].length)).replace(/\d?>&\d/g, ' ');
    const target = `(?!/dev/null)["'$\\w./~-]`;
    const redirect = new RegExp(`(^|[\\s;&|(])>>?\\s*${target}`).test(rest);
    const tee = new RegExp(`(^|[\\s;&|(])tee\\s+(-a\\s+)?${target}`).test(rest);
    const script = /(^|[\s;&|(])(python3?|node)(\s+-)?\s*($|[;&|)])/.test(rest.trimEnd() + ' ') && /,\s*['"][wa]b?\+?['"]|write_(text|bytes)\(|(write|append)File(Sync)?\(/.test(body);
    if (redirect || tee) out.push({ kind: 'file', body });
    else if (script) out.push({ kind: 'script', body });
    i = end;
  }
  return out;
}

/** The text a bash command's heredoc writes put in files (for ira stats), or undefined if it has none. */
export function heredocBody(command: unknown): string | undefined {
  const files = bashWrites(command).filter((w) => w.kind === 'file');
  return files.length ? files.map((w) => w.body).join('\n') : undefined;
}

/** What the wrap-up messages add for result tools that can record leftovers (finish_task already asks for followups). */
const LEFTOVERS: Record<string, string> = {
  report_dod: ' Mark each criterion you did not get to as unchecked, and list the checks you meant to do under notChecked.',
  report_findings: ' List what you meant to try but did not get to under notChecked.',
};

/** Wrap-up prompts that name the session's result tool (finish_task for workers, verdict for the verifier). */
export function wrapUpTexts(resultTool: string) {
  return {
    steer: resultTool === 'finish_task' ? STEER_TEXT : `You are close to your budget. Stop exploring and call ${resultTool} now with your best judgment.${LEFTOVERS[resultTool] ?? ''}`,
    deadline:
      resultTool === 'finish_task'
        ? 'The run is ending soon, so this task must wrap up now. Do not start anything new. If findings or changes are not in your files yet, write them now, then call finish_task (status "partial" if unfinished, with the remaining work as followups).'
        : `The run is ending soon. Stop exploring and call ${resultTool} now with your best judgment.${LEFTOVERS[resultTool] ?? ''}`,
    finalize:
      resultTool === 'finish_task'
        ? 'Your budget for this task is exhausted. Do not call any tool except finish_task. Call finish_task NOW with status "partial" (or "done" if the done-criterion is actually met) and a short summary of what exists on disk.'
        : `Your budget is exhausted. Do not call any tool except ${resultTool}. Call ${resultTool} NOW with your best judgment so far.${LEFTOVERS[resultTool] ?? ''}`,
    nudge:
      resultTool === 'finish_task'
        ? 'You stopped without calling finish_task. Do not do more work unless the task is clearly unfinished; call finish_task now with the real status, a short summary, and any assumptions you made.'
        : `You stopped without calling ${resultTool}. Call it now with your judgment.`,
  };
}
/**
 * The planner's board edits: its output, the way files are a worker's. A budget abort waits while one is being written, and
 * they stay allowed while it is finalizing. add_tasks first: the guard names it in its finalize message. (Here, not in
 * tools.ts, because the loop must not import pi.)
 */
export const PLANNER_BOARD_TOOLS = ['add_tasks', 'update_task', 'cancel_task', 'set_plan', 'declare_objective_complete'];

/**
 * The planner has no result tool: its output is its board edits. It used to get finish_task's texts, for a tool it does
 * not have (run 2026-11-24-0443).
 */
const PLANNER_STOP = 'make the board changes you have already decided on now (set_plan if there is no plan yet, then add_tasks, update_task, cancel_task or declare_objective_complete), then stop.';
export const PLANNER_TEXTS: ReturnType<typeof wrapUpTexts> = {
  steer: `You are close to your budget. Stop reading: ${PLANNER_STOP}`,
  deadline: `The run is ending soon. Stop reading: ${PLANNER_STOP}`,
  finalize: 'Your budget is exhausted. Do not read anything more. Make only the board changes you have already decided on, now, then stop.',
  nudge: 'You stopped without changing the board. If there is work left to plan, make those board changes now; otherwise stop.',
};
/** What the guard tells a finalizing planner that tries any other tool. */
export const PLANNER_FINALIZE_HINT = 'make only the board changes you have already decided on, or stop.';
export const FINALIZE_TEXT = wrapUpTexts('finish_task').finalize;
export const NUDGE_TEXT = wrapUpTexts('finish_task').nudge;

const withTimeout = async <T,>(p: Promise<T>, ms: number): Promise<{ timedOut: boolean; value?: T }> => {
  let t: NodeJS.Timeout | undefined;
  const timeout = new Promise<{ timedOut: boolean }>((r) => (t = setTimeout(() => r({ timedOut: true }), ms)));
  try {
    const v = await Promise.race([p.then((value) => ({ timedOut: false, value })), timeout]);
    return v as { timedOut: boolean; value?: T };
  } finally {
    if (t) clearTimeout(t);
  }
};

export async function runAgent(agent: AgentLike, o: RunOptions): Promise<AgentRunResult> {
  const b = o.budgets;
  const resultTool = o.resultTool ?? 'finish_task';
  const texts = { ...wrapUpTexts(resultTool), ...Object.fromEntries(Object.entries(o.texts ?? {}).filter(([, v]) => v !== undefined)) };
  // A result is work too: while the result tool is being written, a budget/wrap-up abort waits like it does for write/edit.
  const saves = (name: string) => SAVE_TOOLS.has(name) || name === resultTool || !!o.saveTools?.includes(name);
  // What a call being generated may hold the abort for: a save, or any bash (a heredoc write is known only once streamed).
  // While finalizing, only what the guard still lets run (the result tool, the planner's board edits): waiting for a
  // write or a bash heredoc it will block saves nothing.
  const holdable = (name: string) => (o.guard.finalizing ? name === resultTool || !!o.saveTools?.includes(name) : saves(name) || name === 'bash');
  const generating = new Set<number>(); // content indexes of held calls still streaming
  const started = Date.now();
  const usage = { input: 0, output: 0, toolCalls: 0, turns: 0 };
  let steered = false;
  let pending: 'budget' | 'wallclock' | 'wrapup' | undefined; // finalize requested by check()
  let softAt: number | undefined;
  let hardStopped = false;
  let lastError: string | undefined;
  let closingText: string | undefined; // see AgentRunResult.closingText
  // Set while a save (write/edit, the result tool, a board edit, a bash heredoc write) is being generated (seen in the
  // stream) or executed: until each of those calls ends, not until the whole turn does, so a long bash in the same message
  // is not held (review, Nov 24). Any bash is held while it streams, until its command shows whether it writes (Nov 25).
  let savingSince: number | undefined;
  let savesRunning = new Set<string>();
  const bashWritesRunning = new Map<string, number>(); // bash calls that write a file -> when they were ready to run
  const saving = () => {
    const now = Date.now();
    if (savingSince !== undefined && now - savingSince < (o.saveGraceMs ?? 10 * 60_000)) return true;
    for (const t of bashWritesRunning.values()) if (now - t < (o.bashWriteHoldMs ?? BASH_WRITE_HOLD_MS)) return true;
    return false;
  };

  const fraction = () =>
    Math.max(usage.output / b.outputTokens, usage.toolCalls / b.toolCalls, (Date.now() - started) / b.wallClockMs);

  const check = () => {
    if (o.guard.finalizing || pending || hardStopped || o.isDone()) return;
    if (o.softStop?.aborted) {
      if (softAt === undefined) {
        softAt = Date.now();
        o.guard.stopping = true;
        void agent.steer(texts.deadline).catch(() => {});
      } else if (Date.now() - softAt >= (o.softGraceMs ?? 0) && !saving()) {
        pending = 'wrapup';
        void agent.abort().catch(() => {});
        return;
      }
    }
    const f = fraction();
    if (f >= 1) {
      if (saving()) return; // let the file land first; re-checked when the turn ends

      pending = (Date.now() - started) / b.wallClockMs >= 1 ? 'wallclock' : 'budget';
      void agent.abort().catch(() => {});
    } else if (f >= b.steerAt && !steered) {
      steered = true;
      o.guard.stopping = true;
      void agent.steer(texts.steer).catch(() => {});
    }
  };

  const unsub = agent.subscribe((e) => {
    o.onEvent?.(e);
    if (e.type === 'message_update') {
      const ev = e.assistantMessageEvent;
      if (savingSince === undefined && (ev?.type === 'toolcall_start' || ev?.type === 'toolcall_delta')) {
        const block = ev.partial?.content?.[ev.contentIndex];
        if (block?.type === 'toolCall' && holdable(block.name)) {
          generating.add(ev.contentIndex);
          savingSince = Date.now();
        }
      } else if (ev?.type === 'toolcall_end' && generating.has(ev.contentIndex)) {
        // A bash call is held while it streams (its command is not known until then); once it is, one that writes no file
        // no longer holds anything.
        // A long one stays held whatever it does: it is expensive to generate again, and the parser may miss a form.
        const cmd = ev.toolCall?.arguments?.command;
        if (ev.toolCall?.name === 'bash' && bashWrites(cmd).length === 0 && String(cmd ?? '').length < 4000) {
          generating.delete(ev.contentIndex);
          if (generating.size === 0) savingSince = undefined;
        }
      }
    } else if (e.type === 'message_end' && e.message?.role === 'assistant') {
      const m = e.message;
      usage.turns++;
      const text = Array.isArray(m.content) ? m.content.filter((c: any) => c?.type === 'text' && typeof c.text === 'string').map((c: any) => c.text).join('') : '';
      const acted = Array.isArray(m.content) && m.content.some((c: any) => c?.type === 'toolCall');
      if (acted) closingText = undefined;
      else if (text.trim()) closingText = closingText ? `${closingText}\n\n${text}` : text;
      usage.input += m.usage?.input ?? 0;
      usage.output += m.usage?.output ?? 0;
      if (m.stopReason === 'error') lastError = m.errorMessage ?? 'provider error';
      else if (m.stopReason !== 'aborted') lastError = undefined;
      const ok = m.stopReason !== 'aborted' && m.stopReason !== 'error';
      // Only calls the guard will run (holdable: not a write while finalizing). A bash call that writes is held for at most
      // BASH_WRITE_HOLD_MS of its run: the write is done in milliseconds, whatever is chained after it is not a save.
      const calls = ok ? (m.content ?? []).filter((c: any) => c?.type === 'toolCall' && holdable(c.name)) : [];
      savesRunning = new Set(calls.filter((c: any) => c.name !== 'bash' && saves(c.name)).map((c: any) => String(c.id)));
      bashWritesRunning.clear();
      for (const c of calls) if (c.name === 'bash' && bashWrites(c.arguments?.command).length) bashWritesRunning.set(String(c.id), Date.now());
      generating.clear();
      // Fully generated: the calls run next and take milliseconds, so the hold restarts here instead of counting from the
      // start of generation. Counted from the start, a long write had used up saveGraceMs by the time it was written, and
      // the budget abort landed between generation and execution: run 2026-11-24-1045 lost an 88k-char REPORT.md twice
      // (17.6 and 13.5 min of generation, 29k tokens each). saveGraceMs still bounds the generation itself.
      if (savesRunning.size) savingSince = Date.now();
      else savingSince = undefined;
    } else if (e.type === 'turn_end') {
      savingSince = undefined;
      savesRunning.clear();
      bashWritesRunning.clear();
    } else if (e.type === 'tool_execution_end') {
      bashWritesRunning.delete(String(e.toolCallId));
      if (savesRunning.delete(String(e.toolCallId)) && savesRunning.size === 0) savingSince = undefined;
    } else if (e.type === 'tool_execution_start') {
      usage.toolCalls++;
    } else if (e.type === 'auto_retry_end' && e.success === false) {
      lastError = e.finalError ?? lastError ?? 'request failed after retries';
    }
    check();
  });
  const tick = setInterval(check, o.tickMs ?? 2000);
  const onAbort = () => {
    hardStopped = true;
    void agent.abort().catch(() => {});
  };
  o.signal?.addEventListener('abort', onAbort);
  if (o.signal?.aborted) onAbort();

  // One prompt, tolerating rejection (abort and provider failures surface as lastError, not as exceptions).
  const prompt = async (text: string) => {
    try {
      await agent.prompt(text);
    } catch (err: any) {
      lastError = err?.message ?? String(err);
    }
  };
  const result = (reason: EndReason, extra: Partial<AgentRunResult> = {}): AgentRunResult => ({ reason, usage, steered, finalized: false, ...(closingText ? { closingText } : {}), ...extra });

  try {
    await prompt(o.prompt);
    if (o.completeOnIdle && !pending && !hardStopped && !lastError) return result('finished');

    let nudged = false;
    for (;;) {
      if (o.isDone()) return result('finished');
      if (hardStopped) return result('stopped');

      if (pending) {
        const reason = pending;
        o.guard.finalizing = true;
        o.guard.stopping = true;
        const answer = prompt(texts.finalize);
        let fin = await withTimeout(answer, b.finalizeGraceMs);
        // A save still being written when the grace ends (a file, the result, the planner's tasks: often what the finalize
        // prompt asked for) gets the rest of saveGraceMs to land. The hard stop aborts the agent itself and ends this wait.
        while (fin.timedOut && saving() && !hardStopped) fin = await withTimeout(answer, o.tickMs ?? 2000);
        if (fin.timedOut) await agent.abort().catch(() => {});
        return o.isDone() ? result('finished', { finalized: true }) : result(reason);
      }

      if (lastError) {
        const up = o.serverUp ? await o.serverUp() : true;
        return result(up ? 'error' : 'server', { error: lastError });
      }

      if (!nudged) {
        nudged = true;
        await prompt(texts.nudge);
        continue;
      }
      return result('no-finish');
    }
  } finally {
    clearInterval(tick);
    o.signal?.removeEventListener('abort', onAbort);
    unsub();
  }
}
