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
  // Review of af6eaff: quotes across lines and escaped quotes, comments, >& file, tee by path or after a prefix, shells.
  assert.deepEqual(writeTargets('echo "a \\" b" > /etc/x'), ['/etc/x'], 'an escaped quote does not end the string');
  assert.deepEqual(writeTargets('echo "usage \\"x > /Users/me/y\\""'), [], 'nor does it open a fake one');
  assert.deepEqual(writeTargets('python3 -c "\nprint(1)\n" > /etc/x'), ['/etc/x'], 'a quoted string across lines');
  assert.deepEqual(writeTargets("echo 'l1\nl2' > /outside"), ['/outside']);
  assert.deepEqual(writeTargets('echo "use <<EOF" > a.md\necho x > /etc/y'), ['a.md', '/etc/y'], 'a quoted <<EOF is no heredoc');
  assert.deepEqual(writeTargets('echo $((1 << 3)) > n.txt\necho y > m.txt'), ['n.txt', 'm.txt'], 'a shift is no heredoc');
  assert.deepEqual(writeTargets('ls  # copy results > ~/notes.txt\necho x > ok.txt'), ['ok.txt'], 'a comment ends at the newline');
  assert.deepEqual(writeTargets('echo hi >& /etc/x; echo hi >&2; echo hi >& 2'), ['/etc/x']);
  assert.deepEqual(writeTargets('echo x | /usr/bin/tee /etc/x; ls | xargs tee f.md; env A=1 tee g.md'), ['/etc/x', 'f.md', 'g.md']);
  assert.deepEqual(writeTargets("bash <<'EOF'\necho x > /etc/x\nEOF"), ['/etc/x'], 'a heredoc fed to a shell is commands');
  assert.deepEqual(writeTargets("cat <<'EOF' > a.md\necho x > /etc/x\nEOF"), ['a.md'], 'one fed to cat is text');
  assert.deepEqual(writeTargets('ls -la\ntee /etc/z < in.txt'), ['/etc/z'], 'a newline starts a command');
  // Review of 13a532f: ANSI-C quotes, backticks and arithmetic shifts must not hide the lines after them.
  assert.deepEqual(writeTargets("echo $'\\''\necho hi > /etc/x"), ['/etc/x'], "$'\\'' is one quote character");
  assert.deepEqual(writeTargets("echo `echo '` > /etc/x"), ['/etc/x'], 'a backtick span is text');
  assert.deepEqual(writeTargets('echo $((x<<y))\necho hi > /etc/x'), ['/etc/x'], 'a shift by a name is no heredoc');
  assert.deepEqual(writeTargets('(( n = x << y ))\necho hi > /etc/x'), ['/etc/x']);
  // Review of 0796292: a backtick substitution is commands; (( is arithmetic only when it closes with )).
  assert.deepEqual(writeTargets('echo `echo hi > ../../ws/REPORT.md`'), ['../../ws/REPORT.md']);
  assert.deepEqual(writeTargets('((cd sub; echo x) > ../../other/f.md)'), ['../../other/f.md'], 'nested subshells');
  assert.deepEqual(writeTargets('(( x\necho hi > /etc/x'), ['/etc/x'], 'an unclosed (( hides nothing');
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
      'if [ -d sub ]; then cd sub; fi; echo x > ../out.txt', // a cd after a keyword still makes relative targets unknown
      '{ cd sub && make > ../build.log; }',
    ]) assert.equal(verdict(root, cmd), undefined, cmd);
    for (const [cmd, target] of [
      ["cat > ../../outside.md <<'EOF'\nTo build:\ncd src && make\nEOF", path.join(base, 'outside.md')], // a cd in text fed to cat is no command
    ] as const) {
      const r = verdict(root, cmd);
      assert.ok(r?.includes(path.basename(target)), `blocked: ${cmd}`);
    }
    for (const cmd of [
      "bash <<'EOF'\ncd sub\necho x > ../y.txt\nEOF", // a cd in a script fed to bash does count
      'echo cd > ../out.txt', // any cd word fails open (Seatbelt decides): better than blocking a real cd the lexer misses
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

test('fetchedUrls: pages curl/wget download as direct arguments; status checks and loop variables are not reads', async () => {
  const { fetchedUrls } = await import('../src/agent/bash.js');
  assert.deepEqual(fetchedUrls("mkdir -p notes && curl -sL --max-time 40 https://arxiv.org/abs/2405.15793 | sed 's/<[^>]*>//g' | head -c 6000"), { urls: ['https://arxiv.org/abs/2405.15793'], toFile: false });
  assert.deepEqual(fetchedUrls("cd /tmp && curl -sL 'https://arxiv.org/html/2505.09388v1' -o qwen3rep.html"), { urls: ['https://arxiv.org/html/2505.09388v1'], toFile: true });
  assert.deepEqual(fetchedUrls('wget -q https://example.com/a.html'), { urls: ['https://example.com/a.html'], toFile: true });
  assert.deepEqual(fetchedUrls('/usr/bin/curl -s https://a.example/x https://b.example/y'), { urls: ['https://a.example/x', 'https://b.example/y'], toFile: false });
  for (const status of ['curl -sIL https://a.example/x', 'curl -s -o /dev/null -w "%{http_code}" https://a.example/x', 'curl --head https://a.example/x', 'wget --spider https://a.example/x'])
    assert.deepEqual(fetchedUrls(status).urls, [], status);
  assert.deepEqual(fetchedUrls('for u in "https://a.example/x"; do curl -s "$u"; done').urls, [], 'a loop variable is not seen');
  assert.deepEqual(fetchedUrls('echo https://a.example/x').urls, [], 'not a download');
});

test('guard: the policy block names a result tool to report in only for roles that have one (not the planner)', () => {
  const reason = (opts: Record<string, unknown>) => {
    let handler: any;
    makeGuard({ root: '/ira-guard-test', denyBash: ['\\bnpm publish\\b'], ...opts }).extension({ on: (n: string, h: any) => void (n === 'tool_call' && (handler = h)) } as any);
    return handler({ toolName: 'bash', input: { command: 'npm publish' } }).reason as string;
  };
  assert.match(reason({}), /or report it in finish_task\.$/);
  assert.match(reason({ finalizeTools: ['propose_plan'] }), /or report it in propose_plan\.$/);
  assert.doesNotMatch(reason({ finalizeTools: ['add_tasks', 'update_task'], finalizeHint: 'make your board edits now' }), /report it in/);
});

test('roleGuard: a finalizing role may call its own result tool (the planner: its board tools) and nothing else', async () => {
  const { roleGuard } = await import('../src/agent/factory.js');
  const { PLANNER_BOARD_TOOLS } = await import('../src/agent/run-agent.js');
  const own = { worker: ['finish_task'], verifier: ['verdict'], finalverify: ['report_dod'], redteam: ['report_findings'], planner: PLANNER_BOARD_TOOLS, preflight: ['propose_plan'] };
  const every = [...new Set([...Object.values(own).flat(), 'read', 'bash', 'ask_user'])];
  for (const role of Object.keys(own) as (keyof typeof own)[]) {
    let handler: any;
    const g = roleGuard(role, '/ira-guard-test', []);
    g.extension({ on: (n: string, h: any) => void (n === 'tool_call' && (handler = h)) } as any);
    g.state.finalizing = true;
    const allowed = every.filter((toolName) => !handler({ toolName, input: { command: 'ls' } })?.block);
    assert.deepEqual(allowed.sort(), [...own[role]].sort(), role);
  }
});
