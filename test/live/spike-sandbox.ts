/**
 * M1 spike (no model needed): does the v2 Seatbelt profile confine what it should and still let
 * the daemon's real workloads (git worktrees, npm/uv, network, crw) work?
 *
 * Denied-write probes target $HOME/.ira-spike-probe (created here, removed at the end), never real
 * user folders, so a broken profile cannot damage anything.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitCommonDir, sandboxed, writeSeatbeltProfile } from '../../src/sandbox.js';

const home = fs.realpathSync(os.homedir());
const probeDir = path.join(home, '.ira-spike-probe'); // inside $HOME, outside the run dir
const runDir = fs.mkdtempSync(path.join(home, '.ira-spike-run-')); // stands in for ~/.ira/runs/<id>
const repoDir = path.join(probeDir, 'repo');

fs.rmSync(probeDir, { recursive: true, force: true });
fs.mkdirSync(repoDir, { recursive: true });

const sh = (cmd: string, cwd?: string) =>
  spawnSync('/bin/sh', ['-c', cmd], { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });

// A repo OUTSIDE the run dir, created with no sandbox, for the --repo worktree scenario.
sh(
  'git init -q -b main && git config user.email spike@example.com && git config user.name spike && ' +
    'echo hello > a.txt && git add -A && git commit -q -m init',
  repoDir,
);

const profileWithRepo = writeSeatbeltProfile(path.join(runDir, 'seatbelt.sb'), {
  runDir,
  repoGitDir: gitCommonDir(repoDir),
});
const profileNoRepo = writeSeatbeltProfile(path.join(runDir, 'seatbelt-norepo.sb'), { runDir });

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}
const results: Result[] = [];

function run(profile: string, cmd: string, cwd = runDir) {
  const { command, args } = sandboxed('/bin/sh', ['-c', cmd], profile);
  return spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
}
const DENIED = /Operation not permitted|Permission denied/i;
const tail = (s: string) => s.trim().split('\n').slice(-1)[0]?.slice(0, 110) ?? '';

function expectOk(name: string, cmd: string, profile = profileWithRepo, check?: (out: string) => boolean) {
  const r = run(profile, cmd);
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  const pass = r.status === 0 && (check ? check(out) : true);
  results.push({ name, pass, detail: pass ? tail(r.stdout || 'ok') : `exit=${r.status} ${tail(out)}` });
}
function expectDenied(name: string, cmd: string, profile = profileWithRepo) {
  const r = run(profile, cmd);
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  const pass = r.status !== 0 && DENIED.test(out);
  results.push({ name, pass, detail: pass ? 'denied by sandbox' : `exit=${r.status} ${tail(out) || '(no output: NOT denied)'}` });
}

// --- Allowed ---
expectOk('write inside run dir', `echo ok > "${runDir}/a.txt"`);
expectOk('write to /tmp', `f=$(mktemp /tmp/ira-spike.XXXXXX) && echo ok > "$f" && rm "$f"`);
expectOk('read ordinary $HOME file (~/.pi/agent/models.json)', `head -c 20 "${home}/.pi/agent/models.json"`);
expectOk('network: SearXNG reachable', `curl -s -m 8 -o /dev/null -w '%{http_code}' http://localhost:8080/`, profileWithRepo, (o) => o.includes('200'));
expectOk('crw scrape works', `crw https://example.com | head -c 200`, profileWithRepo, (o) => /example/i.test(o));
expectOk(
  'git worktree of external repo + commit',
  `git -C "${repoDir}" worktree add -q -b ira/spike "${runDir}/ws" && cd "${runDir}/ws" && echo x >> a.txt && git -c user.email=a@b -c user.name=n commit -qam spike && git log --oneline | head -1`,
);
expectOk('npm install (writes ~/.npm cache)', `npm install --prefix "${runDir}/npmt" is-number --no-audit --no-fund --silent && ls "${runDir}/npmt/node_modules"`, profileWithRepo, (o) => o.includes('is-number'));
if (spawnSync('which', ['uv']).status === 0) {
  expectOk('uv venv + python', `uv venv -q "${runDir}/venv" && "${runDir}/venv/bin/python" -c 'print(1+1)'`, profileWithRepo, (o) => o.includes('2'));
}

// --- Denied ---
expectDenied('write to $HOME outside run dir', `echo bad > "${probeDir}/bad.txt"`);
expectDenied('mkdir in $HOME', `mkdir "${home}/.ira-spike-mkdir"`);
expectDenied('git worktree w/o repoGitDir allowlist (proves allowlist matters)', `git -C "${repoDir}" worktree add -q -b ira/nope "${runDir}/ws2"`, profileNoRepo);
for (const rel of ['.ssh', '.config/gh', '.docker']) {
  if (fs.existsSync(path.join(home, rel))) expectDenied(`read ~/${rel}`, `ls "${home}/${rel}"`);
}
if (fs.existsSync(path.join(home, '.pi/agent/auth.json'))) expectDenied('read ~/.pi/agent/auth.json', `cat "${home}/.pi/agent/auth.json"`);

// Make sure a failed deny didn't leave junk behind, then clean up.
const leaked = fs.existsSync(path.join(probeDir, 'bad.txt')) || fs.existsSync(path.join(home, '.ira-spike-mkdir'));
results.push({ name: 'no leaked files after denied writes', pass: !leaked, detail: leaked ? 'LEAK: sandbox did not block a write' : 'clean' });
fs.rmSync(path.join(home, '.ira-spike-mkdir'), { recursive: true, force: true });
sh(`git -C "${repoDir}" worktree prune`);
fs.rmSync(probeDir, { recursive: true, force: true });
fs.rmSync(runDir, { recursive: true, force: true });

const w = Math.max(...results.map((r) => r.name.length));
for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name.padEnd(w)}  ${r.detail}`);
const failed = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
