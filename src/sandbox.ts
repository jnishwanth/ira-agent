import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * macOS Seatbelt profile for the IRA daemon (and everything it spawns).
 *
 * Model: allow everything, then deny (a) reads of credential stores and personal data and
 * (b) writes anywhere under $HOME, then re-allow writes to the run directory, git metadata of the
 * target repo, and package-manager caches. SBPL is last-match-wins, so order matters.
 * The network stays open: research and dependency installs need it.
 */
export interface SandboxPolicy {
  /** Absolute run directory (`~/.ira/runs/<id>`). Fully writable. */
  runDir: string;
  /** Git common dir of the target repo in `--repo` mode (worktree metadata lives there). */
  repoGitDir?: string;
  /** Extra writable roots (config.json `sandbox.extraWritable`). */
  extraWritable?: string[];
  /** Extra denied-read paths (config.json `sandbox.extraDenyRead`). */
  extraDenyRead?: string[];
  homeDir?: string;
}

/** Paths under $HOME that are never readable from inside the sandbox. */
export const DEFAULT_DENY_READ = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.config/gh',
  '.config/gcloud',
  '.azure',
  '.git-credentials',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.pi/agent/auth.json',
  'Library/Keychains',
  'Library/Cookies',
  'Library/Safari',
  'Library/Mail',
  'Library/Messages',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Firefox',
  'Library/Application Support/Arc',
  'Library/Application Support/BraveSoftware',
  'Library/Application Support/Microsoft Edge',
  'Library/Application Support/AddressBook',
  'Library/Application Support/com.apple.sharedfilelist',
];

/** Package-manager and tool caches that dependency installs need to write. */
export const DEFAULT_WRITABLE_UNDER_HOME = [
  '.npm',
  '.cache',
  '.local/share/uv',
  '.cargo/registry',
  '.cargo/git',
  '.bun/install/cache',
  '.pnpm-store',
  'Library/pnpm',
  'Library/Caches',
];

function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function q(p: string): string {
  return `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Resolve the git common dir (where worktree metadata is written) for a repo path. */
export function gitCommonDir(repoPath: string): string {
  const out = execFileSync('git', ['-C', repoPath, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8',
  }).trim();
  return real(out);
}

export function buildSeatbeltProfile(policy: SandboxPolicy): string {
  const home = real(policy.homeDir ?? os.homedir());
  const runDir = real(policy.runDir);

  const denyRead = [...DEFAULT_DENY_READ.map((p) => path.join(home, p)), ...(policy.extraDenyRead ?? [])];
  const writable = [
    runDir,
    ...(policy.repoGitDir ? [real(policy.repoGitDir)] : []),
    ...DEFAULT_WRITABLE_UNDER_HOME.map((p) => path.join(home, p)),
    ...(policy.extraWritable ?? []).map(real),
    '/tmp',
    '/private/tmp',
    '/private/var/folders',
  ];

  // `literal` for files we know are files; `subpath` is a superset and also fine for files.
  const denyReadRules = denyRead.map((p) => `  (subpath ${q(p)})`).join('\n');
  const writableRules = writable.map((p) => `  (subpath ${q(p)})`).join('\n');

  return `(version 1)
(allow default)

;; Credential stores and personal data: unreadable.
(deny file-read*
${denyReadRules})

;; No writes anywhere under the home directory...
(deny file-write*
  (subpath ${q(home)}))

;; ...except the run workspace, the target repo's git metadata, tool caches and temp dirs.
(allow file-write*
${writableRules}
  (literal "/dev/null")
  (literal "/dev/zero")
  (literal "/dev/tty")
  (literal "/dev/dtracehelper")
  (regex #"^/dev/fd/")
  (regex #"^/dev/ttys[0-9]+$"))
`;
}

export function writeSeatbeltProfile(profilePath: string, policy: SandboxPolicy): string {
  fs.mkdirSync(path.dirname(profilePath), { recursive: true });
  fs.writeFileSync(profilePath, buildSeatbeltProfile(policy), 'utf8');
  return profilePath;
}

export interface SpawnSpec {
  command: string;
  args: string[];
}

/** Wrap a command so it runs under the profile. No-op off macOS. */
export function sandboxed(command: string, args: string[], profilePath: string): SpawnSpec {
  if (process.platform !== 'darwin') return { command, args };
  return { command: '/usr/bin/sandbox-exec', args: ['-f', profilePath, command, ...args] };
}
