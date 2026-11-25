import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { makeGuard } from '../src/agent/guard.js';
import { writeTargets } from '../src/agent/bash.js';

/** The real guard's verdict on one tool call: undefined if allowed, else the block reason. */
function verdict(root: string, command: string): string | undefined {
  let handler: any;
  const g = makeGuard({ root, denyBash: ['\\bsudo\\b'] });
  g.extension({ on: (name: string, h: any) => void (name === 'tool_call' && (handler = h)) } as any);
  const r = handler({ toolName: 'bash', input: { command } });
  return r?.block ? r.reason : undefined;
}

test('writeTargets: redirects and tee on command lines, quotes removed; heredoc bodies and fd duplications are not targets', () => {
  assert.deepEqual(writeTargets("cat > notes/a.md << 'EOF'\nx > /etc/passwd\nEOF"), ['notes/a.md'], 'the body is text');
  assert.deepEqual(writeTargets('cmd 2>&1 | tee -a "out log.txt" b.txt'), ['out log.txt', 'b.txt']);
  assert.deepEqual(writeTargets('make >> build.log 2> err.log; ls &> all.log'), ['build.log', 'err.log', 'all.log']);
  assert.deepEqual(writeTargets('echo hi >&2'), []);
  assert.deepEqual(writeTargets('grep x <<< "$s"'), []);
  assert.deepEqual(writeTargets("sed -n '/<h1>/,/<\\/h1>/p' page.html > /tmp/h1.txt"), ['/tmp/h1.txt'], 'a > inside quotes is not a redirect');
  assert.deepEqual(writeTargets('echo "a -> /usr/bin" && grep -c x f'), []);
  assert.deepEqual(writeTargets('echo run tee notes.md; x=1 tee y.md < in.txt'), ['y.md'], 'tee only as a command');
  assert.deepEqual(writeTargets('echo ok >"$OUT/a b.md"'), ['$OUT/a b.md']);
});

test('guard: bash writes are confined like the write tool (best effort); unresolvable targets are left to Seatbelt', () => {
  // The guard only resolves paths, so the run dir need not exist; it must not sit under a temp root (os.tmpdir() does on
  // macOS, and temp roots are allowed), or another task's worktree would count as temp.
  const base = `/ira-guard-test-${process.pid}`;
  const root = path.join(base, 'wt', 't1');
  {
    for (const cmd of [
      "cat > notes/a.md << 'EOF'\n# notes\nEOF",
      "mkdir -p notes && cat >> notes/b.md <<'EOF'\nx\nEOF",
      'npm test 2>&1 | tee test.log',
      'ls 2>/dev/null',
      'exec 3>/dev/fd/3',
      'echo x > /tmp/scratch.txt',
      `echo x > ${path.join(root, 'abs-inside.txt')}`,
      "cat > \"$OUT/f.md\" <<'EOF'\nx\nEOF", // a variable: Seatbelt decides
      "cd notes && cat > c.md <<'EOF'\nx\nEOF", // relative after a cd: unknown directory
      'cd /tmp/work && echo x > ../out.txt', // /tmp/out.txt, not the worktree's parent
      "cat > notes/d.md <<'EOF'\nthen run: echo x > /etc/hosts\nEOF", // a redirect inside the body is text
    ])
      assert.equal(verdict(root, cmd), undefined, cmd);
    for (const [cmd, target] of [
      ["cat > ../t2/notes.md << 'EOF'\nx\nEOF", path.join(base, 'wt', 't2', 'notes.md')], // another task's worktree
      ['echo x >> ~/.zshrc', path.join(os.homedir(), '.zshrc')],
      ['echo x >> $HOME/.zshrc', path.join(os.homedir(), '.zshrc')],
      ['echo x > "${HOME}/notes.md"', path.join(os.homedir(), 'notes.md')],
      ['date | tee ~/notes.md', path.join(os.homedir(), 'notes.md')],
      ['echo x > /etc/hosts', '/etc/hosts'],
      ["cd notes && cat > /etc/motd <<'EOF'\nx\nEOF", '/etc/motd'], // absolute targets are checked even after a cd
    ] as const) {
      const r = verdict(root, cmd);
      assert.ok(r, `blocked: ${cmd}`);
      assert.match(r!, /Writes are limited to your task workspace/);
      assert.ok(r!.includes(path.basename(target)), r); // the real path (/etc is /private/etc on macOS)
    }
  }
});
