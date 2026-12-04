import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Mutex, Workspace, git } from '../src/workspace.js';

let tmp: string;
before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ira-ws-test-')));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const sh = (cwd: string, cmd: string) => execFileSync('/bin/sh', ['-c', cmd], { cwd, encoding: 'utf8' }).trim();
const write = (dir: string, rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
};

function fixtureRepo(name: string): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  sh(dir, 'git init -q -b main && git config user.email t@t && git config user.name t');
  write(dir, 'a.txt', 'line1\nline2\nline3\n');
  write(dir, 'b.txt', 'bee\n');
  sh(dir, 'git add -A && git commit -q -m init');
  return dir;
}

test('init (fresh): new repo on main with OBJECTIVE.md and .gitignore committed', async () => {
  const runDir = path.join(tmp, 'run-fresh');
  const { ws, warnings } = await Workspace.init({ runDir, slug: 'demo', objective: 'Build a thing' });
  assert.deepEqual(warnings, []);
  assert.equal(ws.branch, 'main');
  assert.match(fs.readFileSync(path.join(ws.wsDir, 'OBJECTIVE.md'), 'utf8'), /Build a thing/);
  assert.match(await ws.log(), /ira: objective/);
  assert.equal(sh(ws.wsDir, 'git status --porcelain'), '', 'clean tree');
});

test('init (repo mode): worktree on ira/<slug>, warns about uncommitted changes, never touches the original checkout', async () => {
  const repo = fixtureRepo('repo1');
  write(repo, 'dirty.txt', 'uncommitted');
  const { ws, warnings } = await Workspace.init({ runDir: path.join(tmp, 'run-repo1'), slug: 'feat', objective: 'x', repoPath: repo });
  assert.equal(ws.branch, 'ira/feat');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /uncommitted/);
  assert.ok(!fs.existsSync(path.join(ws.wsDir, 'dirty.txt')), 'uncommitted file is not in the workspace');
  assert.equal(sh(repo, 'git rev-parse --abbrev-ref HEAD'), 'main', 'original checkout stays on main');
  assert.equal(ws.baseSha, sh(repo, 'git rev-parse HEAD'));
});

test('init (repo mode): branch name collisions get a numeric suffix; non-repo is rejected', async () => {
  const repo = fixtureRepo('repo2');
  const a = await Workspace.init({ runDir: path.join(tmp, 'run-r2a'), slug: 'same', objective: 'x', repoPath: repo });
  const b = await Workspace.init({ runDir: path.join(tmp, 'run-r2b'), slug: 'same', objective: 'x', repoPath: repo });
  assert.equal(a.ws.branch, 'ira/same');
  assert.equal(b.ws.branch, 'ira/same-2');
  const notRepo = path.join(tmp, 'plain');
  fs.mkdirSync(notRepo);
  await assert.rejects(Workspace.init({ runDir: path.join(tmp, 'run-bad'), slug: 'x', objective: 'x', repoPath: notRepo }), /not a git repository/);
});

test('touchedFiles: what changedFiles lists, without staging it (the worker’s session is still live)', async () => {
  const { ws } = await Workspace.init({ runDir: path.join(tmp, 'run-touched'), slug: 'touched', objective: 'x' });
  const dir = await ws.createTaskWorktree('t1');
  write(dir, 'OBJECTIVE.md', 'changed\n');
  write(dir, 'notes/new.md', 'new\n');
  write(dir, 'node_modules/x.js', 'ignored\n');
  fs.rmSync(path.join(dir, '.gitignore'), { force: true });
  write(dir, '.gitignore', 'node_modules/\n');
  assert.deepEqual((await ws.touchedFiles('t1')).sort(), ['.gitignore', 'OBJECTIVE.md', 'notes/new.md']);
  assert.equal(sh(dir, 'git diff --cached --name-only'), '', 'nothing staged');
  assert.deepEqual((await ws.touchedFiles('t1')).sort(), (await ws.changedFiles('t1')).sort());
});

test('task lifecycle: worktree -> change -> commit -> integrate (ff) -> cleanup', async () => {
  const { ws } = await Workspace.init({ runDir: path.join(tmp, 'run-life'), slug: 'life', objective: 'x' });
  const dir = await ws.createTaskWorktree('t1');
  assert.ok(fs.existsSync(path.join(dir, 'OBJECTIVE.md')), 'forked from run branch head');
  write(dir, 'src/new.ts', 'export const x = 1;\n');
  assert.deepEqual(await ws.changedFiles('t1'), ['src/new.ts']);
  const sha = await ws.commitTask('t1', 'ira(t1): add x');
  assert.match(sha ?? '', /^[0-9a-f]{40}$/);
  const res = await ws.integrate('t1');
  assert.equal(res.ok, true);
  assert.equal(fs.readFileSync(path.join(ws.wsDir, 'src/new.ts'), 'utf8'), 'export const x = 1;\n', 'run workspace updated');
  assert.match(await ws.log(), /ira\(t1\): add x/);
  await ws.removeTaskWorktree('t1');
  assert.ok(!fs.existsSync(dir));
  assert.equal(sh(ws.wsDir, 'git branch --list "ira-wt/*"'), '', 'task branch deleted');
});

test('commitTask returns undefined when nothing changed', async () => {
  const { ws } = await Workspace.init({ runDir: path.join(tmp, 'run-empty'), slug: 'empty', objective: 'x' });
  await ws.createTaskWorktree('t1');
  assert.equal(await ws.commitTask('t1', 'noop'), undefined);
});

test('two concurrent tasks on different files: second integrates via rebase, history stays linear', async () => {
  const { ws } = await Workspace.init({ runDir: path.join(tmp, 'run-par'), slug: 'par', objective: 'x' });
  const d1 = await ws.createTaskWorktree('t1');
  const d2 = await ws.createTaskWorktree('t2'); // both fork from the same head
  write(d1, 'one.txt', '1\n');
  write(d2, 'two.txt', '2\n');
  await ws.commitTask('t1', 'ira(t1)');
  await ws.commitTask('t2', 'ira(t2)');
  const [r1, r2] = await Promise.all([ws.integrate('t1'), ws.integrate('t2')]);
  assert.equal(r1.ok && r2.ok, true);
  assert.ok(fs.existsSync(path.join(ws.wsDir, 'one.txt')) && fs.existsSync(path.join(ws.wsDir, 'two.txt')));
  assert.equal(sh(ws.wsDir, 'git rev-list --merges --count HEAD'), '0', 'no merge commits');
});

test('conflicting tasks: integrate reports files, aborts the rebase, leaves the task worktree usable', async () => {
  const repo = fixtureRepo('repo3');
  const { ws } = await Workspace.init({ runDir: path.join(tmp, 'run-conf'), slug: 'conf', objective: 'x', repoPath: repo });
  const d1 = await ws.createTaskWorktree('t1');
  const d2 = await ws.createTaskWorktree('t2');
  write(d1, 'a.txt', 'line1\nCHANGED-BY-T1\nline3\n');
  write(d2, 'a.txt', 'line1\nCHANGED-BY-T2\nline3\n');
  await ws.commitTask('t1', 'ira(t1)');
  await ws.commitTask('t2', 'ira(t2)');
  assert.equal((await ws.integrate('t1')).ok, true);
  const r2 = await ws.integrate('t2');
  assert.equal(r2.ok, false);
  assert.deepEqual(r2.conflict?.files, ['a.txt']);
  assert.equal(sh(d2, 'git status --porcelain'), '', 'rebase aborted: worktree clean, not mid-rebase');
  assert.ok(!fs.existsSync(path.join(d2, '.git', 'rebase-merge')));
  // the worker can now rebase manually / be resumed; run branch is unaffected
  assert.match(fs.readFileSync(path.join(ws.wsDir, 'a.txt'), 'utf8'), /CHANGED-BY-T1/);
});

/** t1 is merged; t2 conflicts with it in every way one path can, and has files of its own. */
async function conflicting(name: string) {
  const repo = fixtureRepo(`repo-${name}`);
  write(repo, 'gone-here.txt', 'base\n');
  write(repo, 'gone-there.txt', 'base\n');
  sh(repo, 'git add -A && git commit -q -m more && git config merge.ff only');
  const { ws } = await Workspace.init({ runDir: path.join(tmp, `run-${name}`), slug: name, objective: 'x', repoPath: repo });
  const d1 = await ws.createTaskWorktree('t1');
  const d2 = await ws.createTaskWorktree('t2');
  for (const [d, who] of [[d1, 'T1'], [d2, 'T2']] as const) {
    write(d, 'a.txt', `line1\n${who}\nline3\n`);
    write(d, 'notes/ü [x].md', `${who}'s note\n`);
    write(d, 'REPORT.md', `${who}'s report\n`);
  }
  fs.rmSync(path.join(d1, 'gone-there.txt'));
  write(d2, 'gone-there.txt', 'T2 changed it\n');
  write(d1, 'gone-here.txt', 'T1 changed it\n');
  fs.rmSync(path.join(d2, 'gone-here.txt'));
  write(d1, 'one.txt', 'T1 only\n');
  write(d2, 'two.txt', 'T2 only\n');
  await ws.commitTask('t1', 'ira(t1)');
  write(d2, 'b.txt', 'bee, changed by T2\n');
  await ws.commitTask('t2', 'ira(t2): first commit');
  write(d2, 'REPORT.md', "T2's report, finished\n");
  const work = (await ws.commitTask('t2', 'ira(t2): the writer\n\nAssumption: kept'))!;
  assert.equal((await ws.integrate('t1')).ok, true);
  const read = (f: string) => (fs.existsSync(path.join(ws.wsDir, f)) ? fs.readFileSync(path.join(ws.wsDir, f), 'utf8').trim() : undefined);
  return { ws, d2, work, read };
}
const CONFLICTS = ['REPORT.md', 'a.txt', 'gone-here.txt', 'gone-there.txt', 'notes/ü [x].md'];

test('a settled conflict: the task keeps its declared files whole, the branch the others, and what did not conflict merges', async () => {
  const { ws, work, read } = await conflicting('settle');
  let asked: string[] = [];
  const declared = (f: string) => ['REPORT.md', 'gone-here.txt'].includes(f);
  const r = await ws.integrate('t2', { declared, replaceDeclared: true, accept: async (files) => ((asked = files), true) });
  assert.equal(r.ok, true);
  assert.deepEqual(r.settled!.kept.sort(), ['REPORT.md', 'gone-here.txt']);
  assert.deepEqual(r.settled!.dropped.sort(), ['a.txt', 'gone-there.txt', 'notes/ü [x].md']);
  assert.equal(read('REPORT.md'), "T2's report, finished");
  assert.equal(read('gone-here.txt'), undefined, 'a declared file it deleted stays deleted');
  assert.match(read('a.txt')!, /T1/);
  assert.equal(read('notes/ü [x].md'), "T1's note");
  assert.equal(read('gone-there.txt'), undefined, 'the branch deleted it');
  assert.equal(read('one.txt'), 'T1 only');
  assert.equal(read('two.txt'), 'T2 only');
  assert.equal(read('b.txt'), 'bee, changed by T2', 'also from an earlier commit of the task');
  assert.deepEqual(asked.sort(), ['REPORT.md', 'b.txt', 'gone-here.txt', 'two.txt']);
  assert.equal(sh(ws.wsDir, 'git log -1 --format=%B'), 'ira(t2): the writer\n\nAssumption: kept');
  assert.equal(sh(ws.wsDir, 'git rev-list --merges --count HEAD'), '0');
  assert.equal(sh(ws.wsDir, 'git status --porcelain'), '');
  assert.notEqual(r.sha, work);
});

test('a conflict the rule cannot settle stays one, with the task worktree as it was', async () => {
  const all = () => true;
  const none = () => false;
  const cases: Array<[string, Parameters<Workspace['integrate']>[1]]> = [
    ['not-replaced', { declared: (f) => f === 'REPORT.md', replaceDeclared: false, accept: async () => true }],
    ['refused', { declared: all, replaceDeclared: true, accept: async () => false }],
    ['throws', { declared: none, replaceDeclared: true, accept: async () => { throw new Error('check'); } }],
  ];
  for (const [name, rule] of cases) {
    const { ws, d2, work, read } = await conflicting(name);
    const r = await ws.integrate('t2', { ...rule!, accept: (f) => (write(d2, 'left-by-the-check.txt', 'x'), rule!.accept(f)) });
    assert.equal(r.ok, false, name);
    assert.ok(r.conflict!.files.length > 0, name);
    assert.equal(r.settled, undefined);
    assert.equal(sh(d2, 'git rev-parse HEAD'), work, name);
    assert.equal(sh(d2, 'git status --porcelain'), '', name);
    assert.match(read('REPORT.md')!, /T1's report/, name);
    assert.match(fs.readFileSync((await ws.savePatch('t2', 1))!, 'utf8'), /T2's report, finished/, name);
  }
});

test('a task whose every edit would be dropped is still a conflict: there is nothing left to merge', async () => {
  const repo = fixtureRepo('repo-nothing');
  const { ws } = await Workspace.init({ runDir: path.join(tmp, 'run-nothing'), slug: 'nothing', objective: 'x', repoPath: repo });
  const d1 = await ws.createTaskWorktree('t1');
  const d2 = await ws.createTaskWorktree('t2');
  write(d1, 'a.txt', 'T1\n');
  write(d2, 'a.txt', 'T2\n');
  await ws.commitTask('t1', 'ira(t1)');
  await ws.commitTask('t2', 'ira(t2)');
  assert.equal((await ws.integrate('t1')).ok, true);
  const head = await ws.head();
  let asked = false;
  const r = await ws.integrate('t2', { declared: () => false, replaceDeclared: true, accept: async () => (asked = true) });
  assert.deepEqual([r.ok, asked, await ws.head()], [false, false, head]);
});

test('savePatch keeps a failed attempt\'s work (including new files) and returns undefined when empty', async () => {
  const { ws } = await Workspace.init({ runDir: path.join(tmp, 'run-patch'), slug: 'patch', objective: 'x' });
  const dir = await ws.createTaskWorktree('t1');
  assert.equal(await ws.savePatch('t1', 1), undefined);
  write(dir, 'wip.py', 'print("half done")\n');
  const file = await ws.savePatch('t1', 1);
  assert.ok(file && file.endsWith('t1-a1.patch'));
  assert.match(fs.readFileSync(file!, 'utf8'), /half done/);
  await ws.removeTaskWorktree('t1');
  // the patch applies cleanly to a fresh worktree
  const fresh = await ws.createTaskWorktree('t1');
  await git(fresh, ['apply', file!]);
  assert.ok(fs.existsSync(path.join(fresh, 'wip.py')));
});

test('savePatch after a merge conflict keeps the committed attempt, and it carries forward onto the new head', async () => {
  const repo = fixtureRepo('repo-conflict-patch');
  const { ws } = await Workspace.init({ runDir: path.join(tmp, 'run-conf-patch'), slug: 'cpatch', objective: 'x', repoPath: repo });
  const d1 = await ws.createTaskWorktree('t1');
  const d2 = await ws.createTaskWorktree('t2');
  write(d1, 'a.txt', 'line1\nCHANGED-BY-T1\nline3\n');
  write(d2, 'a.txt', 'line1\nCHANGED-BY-T2\nline3\n');
  write(d2, 'notes.md', 'fourteen minutes of findings\n');
  await ws.commitTask('t1', 'ira(t1)');
  await ws.commitTask('t2', 'ira(t2)');
  assert.equal((await ws.integrate('t1')).ok, true);
  assert.equal((await ws.integrate('t2')).ok, false);
  const file = await ws.savePatch('t2', 1);
  assert.ok(file, 'the committed work is in the patch');
  assert.match(fs.readFileSync(file!, 'utf8'), /fourteen minutes of findings/);
  await ws.removeTaskWorktree('t2');
  const fresh = await ws.createTaskWorktree('t2'); // from the new head, which has t1's change
  // Its a.txt hunk conflicts with t1's, so it does not apply as a whole (the retry is pointed at the file instead), and
  // a failed apply leaves the checkout clean.
  assert.equal(await ws.applyPatch('t2', file!), false);
  assert.equal(sh(fresh, 'git status --porcelain'), '');
  // Without the conflicting file it applies on the new head: the patch is based where the task branch started.
  const other = await ws.createTaskWorktree('t3');
  write(other, 'b.txt', 'b\n');
  await ws.commitTask('t3', 'ira(t3)');
  const p3 = await ws.savePatch('t3', 1);
  await ws.removeTaskWorktree('t3');
  await ws.createTaskWorktree('t3');
  assert.equal(await ws.applyPatch('t3', p3!), true, 'a committed attempt carries forward');
});

test('saveStale: clears a dead daemon’s index.lock and aborts its rebase before saving; copies the files if git cannot diff', async () => {
  const { ws } = await Workspace.init({ runDir: path.join(tmp, 'run-savestale'), slug: 'savestale', objective: 'x' });
  const dir = await ws.createTaskWorktree('t1');
  write(dir, 'notes.md', 'an hour of notes\n');
  const gitDir = sh(dir, 'git rev-parse --git-dir');
  const lock = path.resolve(dir, gitDir, 'index.lock');
  // A fresh lock may belong to a git command still running: left alone, so git cannot diff and the files are copied.
  fs.writeFileSync(lock, '');
  const fresh = await ws.saveStale('t1', 1);
  assert.ok(fresh && fresh.endsWith('t1-a1-files'), String(fresh));
  assert.ok(fs.existsSync(lock));
  // A stale one (a dead daemon's) is removed and the work saved as a patch.
  const old = (Date.now() - 60_000) / 1000;
  fs.utimesSync(lock, old, old);
  const p = await ws.saveStale('t1', 2);
  assert.ok(p && p.endsWith('t1-a2.patch'));
  assert.match(fs.readFileSync(p!, 'utf8'), /an hour of notes/);
  // A worktree git cannot read at all: the files are copied before createTaskWorktree deletes it.
  const d2 = await ws.createTaskWorktree('t2');
  write(d2, 'draft.md', 'half a report\n');
  fs.writeFileSync(path.join(d2, '.git'), 'gitdir: /nonexistent\n');
  const copy = await ws.saveStale('t2', 1);
  assert.ok(copy && copy.endsWith('t2-a1-files'));
  assert.equal(fs.readFileSync(path.join(copy!, 'draft.md'), 'utf8'), 'half a report\n');
  assert.ok(!fs.existsSync(path.join(copy!, '.git')));
  assert.equal(await ws.saveStale('t9', 1), undefined, 'no worktree: nothing to save');
});

test('savePatch never overwrites an earlier save under the same attempt number; the displaced one is kept and listed', async () => {
  const { ws } = await Workspace.init({ runDir: path.join(tmp, 'run-rotate'), slug: 'rotate', objective: 'x' });
  const dir = await ws.createTaskWorktree('t1');
  write(dir, 'notes.md', 'the verified attempt\n');
  const first = await ws.savePatch('t1', 1);
  assert.equal(await ws.savePatch('t1', 1), first, 'the same work again: nothing displaced');
  assert.deepEqual(ws.displacedPatches('t1'), []);
  write(dir, 'notes.md', 'a weaker redo\n');
  await ws.savePatch('t1', 1);
  assert.match(fs.readFileSync(first!, 'utf8'), /weaker redo/);
  const displaced = ws.displacedPatches('t1');
  assert.deepEqual(displaced.map((f) => path.basename(f)), ['t1-a1.1.patch']);
  assert.match(fs.readFileSync(displaced[0], 'utf8'), /the verified attempt/);
  assert.deepEqual(ws.displacedPatches('t10'), [], 'another task’s saves are not listed');
  // Numeric order, oldest first (a1.10 after a1.2).
  for (const k of [2, 10]) fs.writeFileSync(first!.replace(/\.patch$/, `.${k}.patch`), `save ${k}`);
  assert.deepEqual(ws.displacedPatches('t1').map((f) => path.basename(f)), ['t1-a1.1.patch', 't1-a1.2.patch', 't1-a1.10.patch']);
});

test('savePatch after a crash between copy and write does not keep the same save twice', async () => {
  const { ws } = await Workspace.init({ runDir: path.join(tmp, 'run-dup'), slug: 'dup', objective: 'x' });
  const dir = await ws.createTaskWorktree('t1');
  write(dir, 'n.md', 'first\n');
  const file = (await ws.savePatch('t1', 1))!;
  fs.copyFileSync(file, file.replace(/\.patch$/, '.1.patch')); // the copy happened, then the daemon died before the write
  write(dir, 'n.md', 'rewritten\n');
  await ws.savePatch('t1', 1);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith('t1-a1')).sort(), ['t1-a1.1.patch', 't1-a1.patch']);
});

test('diff is truncated for verifier prompts', async () => {
  const { ws } = await Workspace.init({ runDir: path.join(tmp, 'run-diff'), slug: 'diff', objective: 'x' });
  const dir = await ws.createTaskWorktree('t1');
  write(dir, 'big.txt', 'x'.repeat(5000) + '\n');
  const d = await ws.diff('t1', 1000);
  assert.equal(d.truncated, true);
  assert.match(d.text, /diff truncated/);
});

test('createTaskWorktree recovers from a stale worktree left by a crashed attempt', async () => {
  const { ws } = await Workspace.init({ runDir: path.join(tmp, 'run-stale'), slug: 'stale', objective: 'x' });
  const dir = await ws.createTaskWorktree('t1');
  write(dir, 'junk.txt', 'leftover');
  const again = await ws.createTaskWorktree('t1'); // same id again
  assert.equal(again, dir);
  assert.ok(!fs.existsSync(path.join(again, 'junk.txt')), 'fresh from run head, not the stale state');
});

test('Mutex serializes critical sections and survives a failing one', async () => {
  const m = new Mutex();
  const order: string[] = [];
  const job = (name: string, ms: number, fail = false) =>
    m.run(async () => {
      order.push(`${name}:start`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`${name}:end`);
      if (fail) throw new Error('boom');
    });
  const results = await Promise.allSettled([job('a', 30), job('b', 5, true), job('c', 1)]);
  assert.deepEqual(order, ['a:start', 'a:end', 'b:start', 'b:end', 'c:start', 'c:end']);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
});

test('filesAddedSinceBase: only the files the run added, not the user’s own (repo mode) or IRA’s OBJECTIVE.md (fresh)', async () => {
  const repo = fixtureRepo('repo-added');
  const { ws } = await Workspace.init({ runDir: path.join(tmp, 'run-added'), slug: 'added', objective: 'x', repoPath: repo });
  const dir = await ws.createTaskWorktree('t1');
  write(dir, 'notes/n.md', 'n\n');
  write(dir, 'notes/résumé.md', 'r\n'); // git quotes non-ASCII paths unless -z
  write(dir, 'a.txt', 'changed\n'); // the user's file, edited: not added
  await ws.commitTask('t1', 'ira(t1): notes');
  assert.equal((await ws.integrate('t1')).ok, true);
  assert.deepEqual((await ws.filesAddedSinceBase()).sort(), ['notes/n.md', 'notes/résumé.md']);
  assert.ok((await ws.trackedFiles()).includes('a.txt'));
  const fresh = (await Workspace.init({ runDir: path.join(tmp, 'run-added-fresh'), slug: 'f', objective: 'x' })).ws;
  assert.deepEqual(await fresh.filesAddedSinceBase(), []);
});
