/**
 * The task board: the single source of truth for what is planned, running, and finished.
 * Pure data + rules (no I/O, no model); the loop persists it via toJSON()/fromJSON().
 */

export type TaskKind = 'work' | 'integrate' | 'review';
export type TaskStatus = 'pending' | 'running' | 'done' | 'failed' | 'cancelled';

export interface TaskResult {
  status: 'done' | 'partial' | 'failed';
  summary: string;
  assumptions: string[];
  followups: string[];
}

export interface Task {
  id: string;
  title: string;
  kind: TaskKind;
  instructions: string;
  /** Observable acceptance criterion the verifier checks. */
  doneWhen: string;
  /** Sources the planner named from memory (leads.ts): the worker is told they are unverified. */
  fromMemory?: string[];
  /** Optional shell command that must exit 0 (run sandboxed in the task worktree). */
  check?: string;
  /** Path prefixes this task will modify. Tasks with overlapping prefixes never run concurrently. */
  touches: string[];
  deps: string[];
  status: TaskStatus;
  attempts: number;
  maxAttempts: number;
  /** Verifier / check feedback from earlier attempts, fed back to the next attempt. */
  feedback: string[];
  /** The feedback of the latest failed attempt alone (`feedback` runs all attempts together). */
  lastFeedback?: string[];
  result?: TaskResult;
  commit?: string;
  error?: string;
  startedAt?: string;
  endedAt?: string;
}

export interface NewTask {
  title: string;
  instructions: string;
  doneWhen: string;
  kind?: TaskKind;
  check?: string;
  touches?: string[];
  deps?: string[];
  maxAttempts?: number;
}

export interface AddResult {
  added: Task[];
  errors: string[];
}

/** `./docs/` -> `docs`; `.` and `./` -> `` (the whole tree, which overlaps everything). */
const norm = (p: string) => {
  const n = p.trim().replace(/^\.\//, '').replace(/\/+$/, '');
  return n === '.' ? '' : n;
};

/** Blank entries are dropped first: a stray "" next to real paths must not turn into "the whole tree". */
const normTouches = (touches: string[] | undefined) => (touches ?? []).filter((p) => String(p).trim()).map(norm);

/** Two path prefixes conflict if they are equal or one contains the other. */
export function touchesOverlap(a: string[], b: string[]): boolean {
  for (const x of a.map(norm)) {
    for (const y of b.map(norm)) {
      if (x === y || x === '' || y === '' || x.startsWith(y + '/') || y.startsWith(x + '/')) return true;
    }
  }
  return false;
}

/** Whether a task may change any of `paths` (a work task with no touches may change anything). */
export function mayTouch(t: Pick<Task, 'kind' | 'touches'>, paths: string[]): boolean {
  if (t.touches.length === 0) return t.kind !== 'review';
  return touchesOverlap(t.touches, paths);
}

/**
 * The file a deliverable line names, if it starts with one ("REPORT.md — the final report", "`src/cli.ts`: ...").
 * Only relative, path-like tokens count, so free-text deliverables are simply not tracked.
 */
export function deliverablePath(text: string): string | undefined {
  const first = text.trim().split(/\s+/)[0] ?? '';
  const raw = first.replace(/^[`'"*]+/, '').replace(/[`'"*:,;]+$/, '');
  if (!/^[\w.\-/]+$/.test(raw) || !/[./]/.test(raw) || raw.startsWith('/') || raw.split('/').includes('..')) return undefined;
  const p = norm(raw);
  return p && p !== '.' ? p : undefined;
}

// Lowercase `sources` only: Swift packages keep their code in Sources/.
const NOTES_FOLDER = /^([Nn]otes?|[Rr]esearch|[Ss]cratch|sources)$/;

/** Working notes by name: a notes-like folder, or a document or data file inside one (research/train.py is code). */
function isNotes(p: string): boolean {
  const parts = p.split('/');
  const folders = /\.\w+$/.test(p) ? parts.slice(0, -1) : parts;
  return folders.some((f) => NOTES_FOLDER.test(f)) && (folders.length === parts.length || /\.(md|markdown|txt|json|csv)$/i.test(p));
}

/**
 * The run's main deliverable: the first declared deliverable that names a file (a line of free text before it is skipped)
 * and is not working notes; if all are, the first. The planner usually lists the report first (set_plan asks for it), but
 * A/B run 2026-11-26-1608 listed five notes files before REPORT.md: the endgame took the first, which existed from minute
 * 25, as the deliverable and never protected REPORT.md. Notes go by name: a first rule that took any two documents in one
 * folder for notes skipped docs/REPORT.md beside docs/appendix.md, and missed notes/a.md alone (review, Dec 1).
 */
export function mainDeliverable(deliverables: string[] | undefined): string | undefined {
  const paths = (deliverables ?? []).map(deliverablePath).filter((p): p is string => p !== undefined);
  return paths.find((p) => !isNotes(p)) ?? paths[0];
}

/** A review task with no touches only inspects: it changes nothing and conflicts with nothing. */
export function isInert(t: Pick<Task, 'kind' | 'touches'>): boolean {
  return t.kind === 'review' && t.touches.length === 0;
}

/** A task that may change anything (no touches on a file-changing task, or the whole tree): it runs alone. */
export function isExclusive(t: Pick<Task, 'kind' | 'touches'>): boolean {
  return (t.touches.length === 0 && t.kind !== 'review') || t.touches.some((p) => norm(p) === '');
}

/** Whether two tasks may not run at the same time (see `Board.runnable`). */
export function tasksConflict(a: Pick<Task, 'kind' | 'touches'>, b: Pick<Task, 'kind' | 'touches'>): boolean {
  if (isInert(a) || isInert(b)) return false;
  if (a.touches.length === 0 || b.touches.length === 0) return true; // may change anything
  return touchesOverlap(a.touches, b.touches);
}

export class Board {
  private tasks = new Map<string, Task>();
  private seq = 0;

  constructor(private defaultMaxAttempts = 2) {}

  // ---------- persistence ----------
  toJSON(): { seq: number; tasks: Task[] } {
    return { seq: this.seq, tasks: [...this.tasks.values()] };
  }

  static fromJSON(data: { seq: number; tasks: Task[] }, defaultMaxAttempts = 2): Board {
    const b = new Board(defaultMaxAttempts);
    b.seq = data.seq;
    for (const t of data.tasks) b.tasks.set(t.id, t);
    return b;
  }

  /** After a crash: anything marked running was interrupted; make it pending again (attempt not consumed). */
  recoverInterrupted(): Task[] {
    const out: Task[] = [];
    for (const t of this.tasks.values()) {
      if (t.status === 'running') {
        t.status = 'pending';
        t.attempts = Math.max(0, t.attempts - 1);
        out.push(t);
      }
    }
    return out;
  }

  // ---------- queries ----------
  get(id: string): Task | undefined {
    return this.tasks.get(id);
  }
  all(): Task[] {
    return [...this.tasks.values()];
  }
  byStatus(s: TaskStatus): Task[] {
    return this.all().filter((t) => t.status === s);
  }
  running(): Task[] {
    return this.byStatus('running');
  }
  counts(): Record<TaskStatus, number> {
    const c: Record<TaskStatus, number> = { pending: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
    for (const t of this.tasks.values()) c[t.status]++;
    return c;
  }
  /** Pending tasks whose dependencies can never be satisfied (a dep failed or was cancelled). */
  blocked(): Task[] {
    return this.byStatus('pending').filter((t) => t.deps.some((d) => ['failed', 'cancelled'].includes(this.tasks.get(d)?.status ?? 'cancelled')));
  }
  /** Pending tasks that can never start: a dependency failed or was cancelled, directly or further up the chain. */
  cannotStart(): Task[] {
    const doomed = new Set<string>();
    for (let grew = true; grew; ) {
      grew = false;
      for (const t of this.byStatus('pending')) {
        if (doomed.has(t.id)) continue;
        const bad = t.deps.some((d) => doomed.has(d) || ['failed', 'cancelled'].includes(this.tasks.get(d)?.status ?? 'cancelled'));
        if (bad) {
          doomed.add(t.id);
          grew = true;
        }
      }
    }
    return this.byStatus('pending').filter((t) => doomed.has(t.id));
  }
  isIdle(): boolean {
    return this.byStatus('running').length === 0 && !this.canStartAny();
  }

  /** Could any task start right now? */
  canStartAny(): boolean {
    return this.runnable(1).length > 0;
  }

  /** Pending tasks whose deps are all done: queued work, whether or not a conflict holds it back right now. */
  ready(): Task[] {
    return this.byStatus('pending').filter((t) => t.deps.every((d) => this.tasks.get(d)?.status === 'done'));
  }

  /**
   * Up to `max` tasks that can start now: pending, all deps done, and compatible with every running task and
   * with each other. Order is creation order, so earlier tasks win ties.
   *
   * Compatible = their `touches` are disjoint. A task that changes files (anything but `review`) and declares no
   * touches is unknown territory, so it runs alone: a merge conflict costs a whole re-run, while serializing costs
   * little because the model server decodes one request at a time anyway.
   *
   * Running alone must not mean waiting forever. Picking greedily, younger tasks with touches kept filling every
   * freed slot, so an exclusive task only started once the whole board drained: in a live run, three research
   * tasks waited 1.5h behind follow-ups and the deliverable that depended on them was never written.
   */
  runnable(max: number, only?: (t: Task) => boolean): Task[] {
    const picked: Task[] = [];
    const busy: Task[] = this.running();
    const solo: Task[] = [];
    for (const t of this.tasks.values()) {
      if (picked.length >= max) break;
      if (t.status !== 'pending') continue;
      if (only && !only(t)) continue;
      if (!t.deps.every((d) => this.tasks.get(d)?.status === 'done')) continue;
      if (solo.length > 0 && !isInert(t)) continue;
      if (busy.some((b) => tasksConflict(t, b))) {
        if (isExclusive(t)) solo.push(t);
        continue;
      }
      picked.push(t);
      busy.push(t);
    }
    return picked;
  }

  // ---------- mutations ----------
  add(inputs: NewTask[]): AddResult {
    const added: Task[] = [];
    const errors: string[] = [];
    for (const [i, n] of inputs.entries()) {
      const label = `task[${i}] "${n.title ?? ''}"`;
      if (!n.title?.trim() || !n.instructions?.trim() || !n.doneWhen?.trim()) {
        errors.push(`${label}: title, instructions and doneWhen are required`);
        continue;
      }
      // Models sometimes re-issue an identical add_tasks call. A task with the same title as one that is
      // pending, running or done is a duplicate; failed/cancelled ones may legitimately be re-planned.
      const key = n.title.trim().toLowerCase().replace(/\s+/g, ' ');
      const dup = [...this.tasks.values()].find((t) => ['pending', 'running', 'done'].includes(t.status) && t.title.trim().toLowerCase().replace(/\s+/g, ' ') === key);
      if (dup) {
        errors.push(`${label}: duplicate of ${dup.id} (${dup.status}, same title); not added. Use update_task to change it, or give a new task a different title.`);
        continue;
      }
      const deps = n.deps ?? [];
      const unknown = deps.filter((d) => !this.tasks.has(d));
      if (unknown.length) {
        errors.push(`${label}: unknown dependency id(s) ${unknown.join(', ')}`);
        continue;
      }
      const t: Task = {
        id: `t${++this.seq}`,
        title: n.title.trim(),
        kind: n.kind ?? 'work',
        instructions: n.instructions.trim(),
        doneWhen: n.doneWhen.trim(),
        check: n.check?.trim() || undefined,
        touches: normTouches(n.touches),
        deps,
        status: 'pending',
        attempts: 0,
        maxAttempts: n.maxAttempts ?? this.defaultMaxAttempts,
        feedback: [],
      };
      this.tasks.set(t.id, t);
      added.push(t);
    }
    return { added, errors };
  }

  start(id: string, now = new Date()): Task {
    const t = this.must(id);
    if (t.status !== 'pending') throw new Error(`cannot start ${id}: status is ${t.status}`);
    t.status = 'running';
    t.attempts++;
    t.startedAt = now.toISOString();
    return t;
  }

  complete(id: string, result: TaskResult, commit?: string, now = new Date()): Task {
    const t = this.must(id);
    t.status = 'done';
    t.result = result;
    t.commit = commit;
    t.error = undefined;
    t.endedAt = now.toISOString();
    return t;
  }

  /**
   * An attempt failed (check/verifier rejected it, worker gave up, no finish_task...).
   * Requeues with feedback while attempts remain; otherwise marks the task failed.
   * `consumeAttempt: false` is for infrastructure failures (model server down) that aren't the task's fault.
   */
  fail(id: string, reason: string, opts: { feedback?: string[]; consumeAttempt?: boolean } = {}, now = new Date()): Task {
    const t = this.must(id);
    // Only an attempt in progress can fail: a crash after complete() must not turn merged work back into a retry.
    if (t.status !== 'running') throw new Error(`cannot fail ${id}: status is ${t.status}`);
    if (opts.consumeAttempt === false) t.attempts = Math.max(0, t.attempts - 1);
    t.feedback.push(...(opts.feedback ?? [reason]));
    t.lastFeedback = opts.feedback ?? [reason];
    t.error = reason;
    if (t.attempts >= t.maxAttempts) {
      t.status = 'failed';
      t.endedAt = now.toISOString();
    } else {
      t.status = 'pending';
    }
    return t;
  }

  /** Put a running task back in the queue without blaming it (hard stop, server outage, shutdown). */
  requeue(id: string): Task {
    const t = this.must(id);
    if (t.status !== 'running') throw new Error(`cannot requeue ${id}: status is ${t.status}`);
    t.status = 'pending';
    t.attempts = Math.max(0, t.attempts - 1);
    return t;
  }

  cancel(id: string): Task {
    const t = this.must(id);
    if (t.status === 'running') throw new Error(`cannot cancel running task ${id}; abort it first`);
    if (t.status === 'pending') t.status = 'cancelled';
    return t;
  }

  /** Planner edits: only pending tasks, only these fields. */
  update(id: string, patch: Partial<Pick<Task, 'title' | 'instructions' | 'doneWhen' | 'check' | 'touches' | 'deps' | 'fromMemory'>>): Task {
    const t = this.must(id);
    if (t.status !== 'pending') throw new Error(`cannot update ${id}: status is ${t.status}`);
    if (patch.deps) {
      const unknown = patch.deps.filter((d) => !this.tasks.has(d) || d === id);
      if (unknown.length) throw new Error(`invalid dependency id(s) ${unknown.join(', ')}`);
      // A cycle never shows as blocked or doomed: its tasks just never start, and with nothing else to run the run
      // "stalls" with time left. Only update can close one (add takes deps on existing tasks only).
      for (const d of patch.deps) {
        const loop = this.pathTo(d, id);
        if (loop) throw new Error(`dependency ${d} would create a cycle: ${id} → ${loop.join(' → ')}`);
      }
    }
    Object.assign(t, patch, patch.touches ? { touches: normTouches(patch.touches) } : {});
    return t;
  }

  /** A dependency path from `from` to `to` (inclusive), or undefined if `from` does not (transitively) depend on `to`. */
  private pathTo(from: string, to: string, seen = new Set<string>()): string[] | undefined {
    if (from === to) return [to];
    if (seen.has(from)) return undefined;
    seen.add(from);
    for (const d of this.tasks.get(from)?.deps ?? []) {
      const rest = this.pathTo(d, to, seen);
      if (rest) return [from, ...rest];
    }
    return undefined;
  }

  private must(id: string): Task {
    const t = this.tasks.get(id);
    if (!t) throw new Error(`unknown task ${id}`);
    return t;
  }
}
