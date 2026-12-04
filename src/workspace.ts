import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { atomicWriteString } from './fsutil.js';

const execFileAsync = promisify(execFile);

const IDENT = ['-c', 'user.name=IRA', '-c', 'user.email=ira@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_PAGER: 'cat' };

export class GitError extends Error {
  constructor(public args: string[], public stderr: string, public code?: number | string) {
    super(`git ${args.join(' ')} failed${code !== undefined ? ` (${code})` : ''}: ${stderr.trim().split('\n').slice(-3).join(' | ')}`);
    this.name = 'GitError';
  }
}

export async function git(cwd: string, args: string[], opts: { allowFail?: boolean } = {}): Promise<{ stdout: string; ok: boolean; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', [...IDENT, ...args], { cwd, env: GIT_ENV, maxBuffer: 256 * 1024 * 1024 });
    return { stdout, stderr, ok: true };
  } catch (e: any) {
    if (opts.allowFail) return { stdout: e.stdout ?? '', stderr: e.stderr ?? String(e), ok: false };
    throw new GitError(args, e.stderr ?? String(e), e.code);
  }
}

/** Serializes async critical sections (merges into the run branch). */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

const DEFAULT_GITIGNORE = `node_modules/
__pycache__/
*.pyc
.venv/
venv/
.DS_Store
*.log
.env
.env.*
`;

export interface WorkspaceInit {
  runDir: string;
  slug: string;
  objective: string;
  /** Existing repo to work on (adds a worktree on a new branch). Omit to build from scratch. */
  repoPath?: string;
}

export interface IntegrateResult {
  ok: boolean;
  /** Rebase conflict: the task worktree is left clean (rebase aborted) so the worker can be resumed. */
  conflict?: { files: string[] };
  sha?: string;
  /** The conflict was settled by a ConflictRule: conflicting files that took the task's version, and those that kept the branch's. */
  settled?: { kept: string[]; dropped: string[] };
}

/** How to settle a conflict when no retry can come: the alternative is that nothing of the work reaches the branch. */
export interface ConflictRule {
  /** Files the task declared it writes: its version wins, whole (mixed hunks would be a text nobody wrote or checked). */
  declared: (file: string) => boolean;
  /** May a declared file replace what the branch has? If not, a conflict in one stays a conflict. */
  replaceDeclared: boolean;
  /** What is left is not what was checked: is it still good? `files`: what it changes on the run branch. */
  accept: (files: string[]) => Promise<boolean>;
}

export class Workspace {
  readonly wsDir: string;
  readonly wtRoot: string;
  readonly attemptsDir: string;
  private readonly mergeLock = new Mutex();

  private constructor(
    readonly runDir: string,
    readonly slug: string,
    /** The run branch that task branches rebase onto and merge into. */
    readonly branch: string,
    readonly repoPath?: string,
    /** Commit the run started from (repo mode) — used for the final diff and review commands. */
    readonly baseSha?: string,
  ) {
    this.wsDir = path.join(runDir, 'ws');
    this.wtRoot = path.join(runDir, 'wt');
    this.attemptsDir = path.join(runDir, '.ira', 'attempts');
  }

  /** Rehydrate for resume. */
  static open(runDir: string, slug: string, branch: string, repoPath?: string, baseSha?: string): Workspace {
    return new Workspace(runDir, slug, branch, repoPath, baseSha);
  }

  static async init(o: WorkspaceInit): Promise<{ ws: Workspace; warnings: string[] }> {
    const warnings: string[] = [];
    const wsDir = path.join(o.runDir, 'ws');
    fs.mkdirSync(o.runDir, { recursive: true });

    if (o.repoPath) {
      const repo = fs.realpathSync(o.repoPath);
      if (!(await git(repo, ['rev-parse', '--git-dir'], { allowFail: true })).ok) throw new Error(`${repo} is not a git repository`);
      const dirty = (await git(repo, ['status', '--porcelain'])).stdout.trim();
      if (dirty) warnings.push(`${repo} has uncommitted changes; they are NOT included in the run's workspace (it starts from HEAD).`);
      const baseSha = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim();
      const branch = await uniqueBranch(repo, `ira/${o.slug}`);
      await git(repo, ['worktree', 'add', '-q', '-b', branch, wsDir, baseSha]);
      return { ws: new Workspace(o.runDir, o.slug, branch, repo, baseSha), warnings };
    }

    fs.mkdirSync(wsDir, { recursive: true });
    await git(wsDir, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(wsDir, '.gitignore'), DEFAULT_GITIGNORE);
    fs.writeFileSync(path.join(wsDir, 'OBJECTIVE.md'), `# Objective\n\n${o.objective.trim()}\n`);
    await git(wsDir, ['add', '-A']);
    await git(wsDir, ['commit', '-q', '-m', 'ira: objective']);
    const baseSha = (await git(wsDir, ['rev-parse', 'HEAD'])).stdout.trim();
    return { ws: new Workspace(o.runDir, o.slug, 'main', undefined, baseSha), warnings };
  }

  taskDir(taskId: string): string {
    return path.join(this.wtRoot, taskId);
  }
  taskBranch(taskId: string): string {
    return `ira-wt/${this.slug}-${taskId}`;
  }

  async head(): Promise<string> {
    return (await git(this.wsDir, ['rev-parse', 'HEAD'])).stdout.trim();
  }

  /** Fresh worktree for one task attempt, forked from the current run-branch head. */
  async createTaskWorktree(taskId: string): Promise<string> {
    const dir = this.taskDir(taskId);
    await this.removeTaskWorktree(taskId); // stale leftovers from a crashed attempt
    fs.mkdirSync(this.wtRoot, { recursive: true });
    await git(this.wsDir, ['worktree', 'add', '-q', '-b', this.taskBranch(taskId), dir, this.branch]);
    return dir;
  }

  async removeTaskWorktree(taskId: string): Promise<void> {
    const dir = this.taskDir(taskId);
    if (fs.existsSync(dir)) await git(this.wsDir, ['worktree', 'remove', '--force', dir], { allowFail: true });
    fs.rmSync(dir, { recursive: true, force: true });
    await git(this.wsDir, ['worktree', 'prune'], { allowFail: true });
    await git(this.wsDir, ['branch', '-D', this.taskBranch(taskId)], { allowFail: true });
  }

  /** Files the task changed (tracked edits + new files) relative to its worktree's HEAD. */
  async changedFiles(taskId: string): Promise<string[]> {
    const dir = this.taskDir(taskId);
    await git(dir, ['add', '-A']);
    const out = (await git(dir, ['diff', '--cached', '--name-only'])).stdout;
    return out.split('\n').map((s) => s.trim()).filter(Boolean);
  }

  /**
   * The files changedFiles would list, without staging anything: for a check while the worker's session is still live
   * (finish_task), where `git add -A` would leave its `git diff` empty and could meet its own git on index.lock.
   */
  async touchedFiles(taskId: string): Promise<string[]> {
    const dir = this.taskDir(taskId);
    const tracked = (await git(dir, ['diff', '-z', '--no-renames', '--name-only', 'HEAD'])).stdout.split('\0');
    const added = (await git(dir, ['ls-files', '-z', '--others', '--exclude-standard'])).stdout.split('\0');
    return [...new Set([...tracked, ...added].filter(Boolean))];
  }

  /** Staged diff of the task, truncated for verifier prompts. */
  async diff(taskId: string, maxBytes = 60_000): Promise<{ text: string; truncated: boolean }> {
    const dir = this.taskDir(taskId);
    await git(dir, ['add', '-A']);
    const full = (await git(dir, ['diff', '--cached', '--no-color', '--stat', '--patch'])).stdout;
    return full.length > maxBytes ? { text: full.slice(0, maxBytes) + '\n…[diff truncated]', truncated: true } : { text: full, truncated: false };
  }

  patchPath(taskId: string, attempt: number): string {
    return path.join(this.attemptsDir, `${taskId}-a${attempt}.patch`);
  }

  /** Where an attempt's findings go when it put them in chat instead of a file (loop.salvageChat). */
  chatPath(taskId: string, attempt: number): string {
    return path.join(this.attemptsDir, `${taskId}-a${attempt}-chat.md`);
  }

  /** Where saveStale copies an attempt's files when git cannot diff its worktree. */
  filesCopyPath(taskId: string, attempt: number): string {
    return path.join(this.attemptsDir, `${taskId}-a${attempt}-files`);
  }

  /**
   * Apply a saved attempt patch to the task's worktree (uncommitted, like the worker's own edits). Falls back to a
   * three-way apply when the run branch moved; on failure the worktree is left clean. Returns whether it applied.
   */
  async applyPatch(taskId: string, file: string): Promise<boolean> {
    const dir = this.taskDir(taskId);
    for (const args of [['apply', '--whitespace=nowarn', file], ['apply', '--3way', '--whitespace=nowarn', file]]) {
      if ((await git(dir, args, { allowFail: true })).ok) return true;
      await git(dir, ['reset', '-q', '--hard'], { allowFail: true });
      await git(dir, ['clean', '-fdq'], { allowFail: true });
    }
    return false;
  }

  /**
   * Save the attempt's work as a patch (failed attempts must never lose work): everything since the task branch left the
   * run branch, committed or not. Returns the path, or undefined if empty. Diffing only the uncommitted part missed work
   * that was already committed: after a merge conflict the rebase is aborted on a clean, committed tree, so the patch was
   * empty and the branch then deleted (run 2026-11-15-0429's t6, a verified 14-min attempt, was redone from scratch).
   */
  async savePatch(taskId: string, attempt: number): Promise<string | undefined> {
    const dir = this.taskDir(taskId);
    if (!fs.existsSync(dir)) return undefined;
    await git(dir, ['add', '-A']);
    const base = (await git(dir, ['merge-base', 'HEAD', this.branch], { allowFail: true })).stdout.trim() || 'HEAD';
    const patch = (await git(dir, ['diff', '--cached', '--binary', '--no-color', base])).stdout;
    if (!patch.trim()) return undefined;
    const file = this.patchPath(taskId, attempt);
    // Never overwrite an earlier save: a free conflict retry, a requeue or a resume reuses the attempt number, and the save
    // already there may be the better work (a verified attempt that hit a merge conflict, then a redo that failed).
    // Copy, then write: a crash between the two leaves both (and the next save sees the copy and does not repeat it).
    // Every displaced save is kept and offered: telling from the patches alone whether the new save still has all of an
    // old one (deletions, renames, lines in other files) is unreliable, and hiding verified work is worse than a retry
    // spending a few tool calls on a save it already has.
    if (fs.existsSync(file)) {
      const old = fs.readFileSync(file, 'utf8');
      if (old !== patch) {
        const name = (k: number) => file.replace(/\.patch$/, `.${k}.patch`);
        let k = 1;
        let kept = false;
        for (; fs.existsSync(name(k)); k++) kept ||= fs.readFileSync(name(k), 'utf8') === old;
        if (!kept) fs.copyFileSync(file, name(k));
      }
    }
    atomicWriteString(file, patch);
    return file;
  }

  /** Saves that a later save under the same attempt number displaced (kept as `<id>-a<n>.<k>.patch`), oldest first. */
  displacedPatches(taskId: string): string[] {
    try {
      const re = new RegExp(`^${taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-a(\\d+)\\.(\\d+)\\.patch$`);
      const key = (f: string) => re.exec(f)!.slice(1, 3).map(Number);
      return fs
        .readdirSync(this.attemptsDir)
        .filter((f) => re.test(f))
        .sort((a, b) => key(a)[0] - key(b)[0] || key(a)[1] - key(b)[1])
        .map((f) => path.join(this.attemptsDir, f));
    } catch {
      return [];
    }
  }

  /**
   * Save what a worktree left behind by a crashed attempt or a dead daemon holds, before it is replaced: abort a rebase
   * it died in (its conflict markers are not work), then savePatch. Undefined if there is no worktree or nothing in it.
   */
  async saveStale(taskId: string, attempt: number): Promise<string | undefined> {
    const dir = this.taskDir(taskId);
    if (!fs.existsSync(dir)) return undefined;
    // A daemon killed mid-git (changedFiles and diff run `git add -A`) leaves index.lock, and every later add fails.
    // Only this worktree's own lock (never an enclosing repo's, if its .git file is gone), and only a stale one: a git
    // command still running would hold it for seconds, not half a minute.
    const gitDir = (await git(dir, ['rev-parse', '--git-dir'], { allowFail: true })).stdout.trim();
    const lock = gitDir ? path.resolve(dir, gitDir, 'index.lock') : '';
    if (lock && /[\\/]\.git[\\/]worktrees[\\/][^\\/]+[\\/]index\.lock$/.test(lock)) {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 30_000) fs.rmSync(lock, { force: true });
      } catch {
        // no lock
      }
    }
    await git(dir, ['rebase', '--abort'], { allowFail: true });
    try {
      return await this.savePatch(taskId, attempt);
    } catch {
      // git cannot diff it: keep the files themselves, since createTaskWorktree deletes the worktree next. Never throws:
      // a failed copy must not cost the task an attempt. Dependency and cache folders are left out (they can be huge).
      const copy = this.filesCopyPath(taskId, attempt);
      const skip = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.cache', 'target']);
      try {
        await fs.promises.cp(dir, copy, { recursive: true, filter: (src) => !skip.has(path.basename(src)) });
        return copy;
      } catch {
        return undefined;
      }
    }
  }

  /** Commit everything in the task worktree. Returns the sha, or undefined if there was nothing to commit. */
  async commitTask(taskId: string, message: string): Promise<string | undefined> {
    const dir = this.taskDir(taskId);
    await git(dir, ['add', '-A']);
    const nothingStaged = (await git(dir, ['diff', '--cached', '--quiet'], { allowFail: true })).ok; // --quiet exits 1 when there ARE changes
    if (nothingStaged) return undefined;
    await git(dir, ['commit', '-q', '-m', message]);
    return (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
  }

  /**
   * Rebase the task branch onto the run branch and fast-forward the run branch to it.
   * Serialized: only one integration at a time. On conflict the rebase is aborted and the files are reported, unless `rule`
   * settles it. Save the patch before passing one: what the rule drops is then only there.
   */
  integrate(taskId: string, rule?: ConflictRule): Promise<IntegrateResult> {
    return this.mergeLock.run(async () => {
      const dir = this.taskDir(taskId);
      const rebase = await git(dir, ['rebase', this.branch], { allowFail: true });
      if (!rebase.ok) {
        const files = (await git(dir, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true })).stdout.split('\n').map((s) => s.trim()).filter(Boolean);
        await git(dir, ['rebase', '--abort'], { allowFail: true });
        const settled = rule && (await this.settleConflict(dir, rule));
        if (!settled) return { ok: false, conflict: { files } };
        await git(this.wsDir, ['merge', '--ff-only', '-q', this.taskBranch(taskId)]);
        return { ok: true, sha: await this.head(), settled };
      }
      await git(this.wsDir, ['merge', '--ff-only', '-q', this.taskBranch(taskId)]);
      return { ok: true, sha: await this.head() };
    });
  }

  /**
   * The task's work as one commit on top of the run branch, with conflicting files settled by the rule. Squashed, not rebased:
   * a rebase stops at each commit's conflict, and the rule needs all of them. Undefined, with the worktree as it was, when the
   * rule does not allow it, nothing is left, or git will not have it.
   */
  private async settleConflict(dir: string, rule: ConflictRule): Promise<{ kept: string[]; dropped: string[] } | undefined> {
    const work = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    const names = (out: string) => out.split('\0').filter(Boolean);
    try {
      await git(dir, ['reset', '-q', '--hard', this.branch]);
      // no-renames: a conflict is then about one path, which the rule can judge. The settings undo a user's own (ff=only refuses).
      const merge = await git(dir, ['-c', 'merge.ff=true', '-c', 'rerere.enabled=false', 'merge', '-q', '--squash', '-X', 'no-renames', work], { allowFail: true });
      const unmerged = names((await git(dir, ['diff', '-z', '--name-only', '--diff-filter=U'])).stdout);
      const kept = unmerged.filter(rule.declared);
      const dropped = unmerged.filter((f) => !rule.declared(f));
      const allowed = (merge.ok || unmerged.length > 0) && (kept.length === 0 || rule.replaceDeclared);
      if (allowed) {
        for (const f of unmerged) {
          const mine = rule.declared(f);
          const stages = (await git(dir, ['--literal-pathspecs', 'ls-files', '-u', '-z', '--', f])).stdout;
          // Stage 2 is the branch's version, 3 the task's; without one, that side deleted the file.
          if (new RegExp(`^\\d+ [0-9a-f]+ ${mine ? 3 : 2}\\t`, 'm').test(stages.replaceAll('\0', '\n'))) {
            await git(dir, ['--literal-pathspecs', 'checkout', '-q', mine ? '--theirs' : '--ours', '--', f]);
            await git(dir, ['--literal-pathspecs', 'add', '--', f]);
          } else await git(dir, ['--literal-pathspecs', 'rm', '-q', '-f', '--', f]);
        }
        const files = names((await git(dir, ['diff', '-z', '--cached', '--no-renames', '--name-only', this.branch])).stdout);
        if (files.length > 0) {
          await git(dir, ['commit', '-q', '-C', work]);
          if (await rule.accept(files)) return { kept, dropped };
        }
      }
    } catch {
      // back to the conflict it was
    }
    await git(dir, ['reset', '-q', '--hard', work]);
    await git(dir, ['clean', '-fdq']);
    return undefined;
  }

  /** Commit anything left uncommitted in the run workspace (e.g. files the daemon itself wrote). */
  async commitWorkspace(message: string): Promise<string | undefined> {
    await git(this.wsDir, ['add', '-A']);
    if ((await git(this.wsDir, ['diff', '--cached', '--quiet'], { allowFail: true })).ok) return undefined;
    await git(this.wsDir, ['commit', '-q', '-m', message]);
    return this.head();
  }

  /** Remove everything a cancelled run created: the worktree + branch (repo mode) and the run directory. */
  async destroy(): Promise<void> {
    if (this.repoPath) {
      await git(this.repoPath, ['worktree', 'remove', '--force', this.wsDir], { allowFail: true });
      await git(this.repoPath, ['worktree', 'prune'], { allowFail: true });
      await git(this.repoPath, ['branch', '-D', this.branch], { allowFail: true });
    }
    fs.rmSync(this.runDir, { recursive: true, force: true });
  }

  /** Compact, deterministic picture of the run branch for the planner: tracked files and recent commits. */
  async snapshot(maxFiles = 80, maxCommits = 10): Promise<string> {
    const files = (await git(this.wsDir, ['ls-files'])).stdout.split('\n').filter(Boolean);
    const commits = (await git(this.wsDir, ['log', `--max-count=${maxCommits}`, '--format=%h %s'])).stdout.trim();
    const shown = files.slice(0, maxFiles).map((f) => `- ${f}`).join('\n');
    return `Files on the branch (${files.length}):\n${shown || '(none)'}${files.length > maxFiles ? `\n… and ${files.length - maxFiles} more` : ''}\n\nRecent commits:\n${commits || '(none)'}`;
  }

  /** Files the run's commits added on top of where it started (after IRA's objective commit in a fresh run; every
   * tracked file for a run recorded without a base). */
  async filesAddedSinceBase(): Promise<string[]> {
    // -z: paths as they are (git quotes non-ASCII ones otherwise); --no-renames: a moved file is added at its new path.
    if (!this.baseSha) return this.trackedFiles();
    return (await git(this.wsDir, ['diff', '-z', '--no-renames', '--name-only', '--diff-filter=A', this.baseSha, 'HEAD'])).stdout.split('\0').filter(Boolean);
  }

  /** Every file on the run branch. */
  async trackedFiles(): Promise<string[]> {
    return (await git(this.wsDir, ['ls-files', '-z'])).stdout.split('\0').filter(Boolean);
  }

  /** `<sha> <subject>` lines for commits IRA added on top of where the run started, newest first. */
  async commitsSinceBase(max = 200): Promise<string[]> {
    const range = this.baseSha ? [`${this.baseSha}..HEAD`] : [];
    const out = (await git(this.wsDir, ['log', `--max-count=${max}`, '--format=%h %s', ...range])).stdout;
    return out.split('\n').map((s) => s.trim()).filter(Boolean);
  }

  async log(max = 50): Promise<string> {
    return (await git(this.wsDir, ['log', `--max-count=${max}`, '--format=%h %s'])).stdout;
  }
}

async function uniqueBranch(repo: string, wanted: string): Promise<string> {
  let name = wanted;
  for (let i = 2; (await git(repo, ['rev-parse', '--verify', '-q', `refs/heads/${name}`], { allowFail: true })).ok; i++) name = `${wanted}-${i}`;
  return name;
}
