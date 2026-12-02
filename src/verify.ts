import { spawn } from 'node:child_process';
import type { Task } from './board.js';

export interface CheckResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  /** Tail of combined stdout+stderr, capped. */
  output: string;
}

const OUTPUT_CAP = 6000;

/** Run a shell command in `cwd` (process group, hard timeout). Inherits the daemon's sandbox. */
export function runCheck(command: string, cwd: string, timeoutMs = 10 * 60_000): Promise<CheckResult> {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1', TERM: 'dumb', NO_COLOR: '1' } });
    let out = '';
    const take = (b: Buffer) => {
      out += b.toString();
      if (out.length > OUTPUT_CAP * 4) out = out.slice(-OUTPUT_CAP * 2);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch { /* already gone */ }
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      const tail = out.length > OUTPUT_CAP ? '…' + out.slice(-OUTPUT_CAP) : out;
      resolve({ ok: code === 0 && !timedOut, exitCode: code, timedOut, output: tail.trim() });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, exitCode: null, timedOut: false, output: `failed to start: ${err.message}` });
    });
  });
}

export interface Gate {
  ok: boolean;
  /** Feedback for the next attempt when not ok. */
  feedback: string[];
  /** Non-fatal observations for the journal. */
  warnings: string[];
  /** Set when the task's own check is all that failed (files changed, nothing else wrong): what ran and how it ended. */
  ownCheck?: { cmd: string; why: string };
}

/** Does `file` fall under one of the task's declared `touches` prefixes? */
export function underTouches(file: string, touches: string[]): boolean {
  return touches.some((t) => {
    const p = t.replace(/\/+$/, '');
    return p === '' || p === '.' || file === p || file.startsWith(p + '/'); // '' / '.' = the whole tree
  });
}

/**
 * Deterministic acceptance gate run before a task's work is committed: something changed (for work tasks),
 * and the check command (task-level, else run-level) exits 0. Scope creep only warns; the rebase handles conflicts.
 */
export async function gateTask(
  task: Task,
  changedFiles: string[],
  cwd: string,
  runCheckCmd: string | undefined,
  run: (cmd: string, cwd: string) => Promise<CheckResult> = runCheck,
  /** Run branch checkout. Used to tell "this task broke the run-level check" from "it was already failing". */
  baselineCwd?: string,
): Promise<Gate> {
  const feedback: string[] = [];
  const warnings: string[] = [];

  if (task.kind === 'work' && changedFiles.length === 0) {
    feedback.push('No files were changed. A work task must leave its result in files in the workspace (not only in chat).');
  }
  if (task.touches.length > 0) {
    const stray = changedFiles.filter((f) => !underTouches(f, task.touches));
    if (stray.length) warnings.push(`changed files outside declared touches (${task.touches.join(', ')}): ${stray.slice(0, 5).join(', ')}${stray.length > 5 ? '…' : ''}`);
  }

  const cmd = task.check ?? runCheckCmd;
  if (cmd) {
    const r = await run(cmd, cwd);
    if (!r.ok) {
      // A task-level check is the task's own acceptance test: always binding. The run-level check is a
      // REGRESSION gate: it binds only while it passes on the untouched branch head. If it is already red
      // there (e.g. "no tests yet" while another task writes them), it cannot judge this task; final
      // verification enforces the whole suite, and tasks that must turn it green carry their own `check`.
      const baseline = !task.check && baselineCwd ? await run(cmd, baselineCwd) : undefined;
      if (baseline && !baseline.ok) {
        warnings.push(`run-level check \`${cmd}\` is already failing on the branch (exit ${baseline.exitCode}); not enforced per task`);
      } else {
        const why = r.timedOut ? 'timed out' : `exited ${r.exitCode}`;
        feedback.push(`Check command \`${cmd}\` ${why}. Fix the problem so it passes. Output (tail):\n${r.output || '(no output)'}`);
        if (task.check && feedback.length === 1) return { ok: false, feedback, warnings, ownCheck: { cmd, why } };
      }
    }
  }
  return { ok: feedback.length === 0, feedback, warnings };
}
