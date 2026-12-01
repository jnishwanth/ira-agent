/**
 * What every session should know about the run and otherwise guesses: the date, the machine, the model it runs on, the
 * tools it has. In 24 runs (Nov 23 - Dec 1) planners wrote "~30 tok/s" and Qwen3-32B into tasks from memory while the Mac
 * served Qwen3.8-27B, and a report about backing up a Mac (Dec 2) never said which macOS it runs.
 *
 * Collected once, by the CLI (before the sandbox), and frozen in run.json: the run context must be the same bytes for
 * every session of a run. No user or host name, path or serial number: prompts end up in web searches.
 */
import { execFile } from 'node:child_process';
import os from 'node:os';
import type { ServerSetup } from './server.js';

// Tools worth knowing about that work inside the sandbox. Not gh and docker (their configuration is unreadable there: Dec 2)
// or java (macOS ships a stub without a runtime). Each with the arguments that make it answer.
const TOOLS: Record<string, string[]> = {
  git: ['--version'], node: ['--version'], npm: ['--version'], python3: ['--version'], uv: ['--version'], rg: ['--version'], jq: ['--version'],
  ffmpeg: ['-version'], pandoc: ['--version'], tesseract: ['--version'], sqlite3: ['--version'], duckdb: ['--version'], swift: ['--version'], go: ['version'], cargo: ['--version'],
};

export interface FactSources {
  now?: Date;
  /** Runs a command; its output, or undefined when it fails or is not there. */
  run?: (cmd: string, args: string[]) => Promise<string | undefined>;
  platform?: NodeJS.Platform;
  cpu?: string;
  memBytes?: number;
}

/** A command's output; undefined when it fails or is not installed. */
export const output = (cmd: string, args: string[]) =>
  new Promise<string | undefined>((ok) => execFile(cmd, args, { timeout: 5000 }, (err, stdout) => ok(err ? undefined : stdout.trim())));

/** The facts, one a line. Fails open: what cannot be read is left out. */
export async function collectFacts(model: { id: string }, server: ServerSetup, o: FactSources = {}): Promise<string[]> {
  const run = o.run ?? output;
  const now = o.now ?? new Date();
  const system = (o.platform ?? process.platform) === 'darwin' ? await run('sw_vers', ['-productVersion']).then((v) => (v ? `macOS ${v}` : 'macOS')) : `${os.type()} ${os.release()}`;
  const cpu = o.cpu ?? os.cpus()[0]?.model;
  const mem = o.memBytes ?? os.totalmem();
  const tools = (await Promise.all(Object.entries(TOOLS).map(async ([t, args]) => ((await run(t, args)) !== undefined ? t : undefined)))).filter(Boolean);
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    `Today: ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    `Machine: ${[system, cpu, mem ? `${Math.round(mem / 2 ** 30)} GB` : ''].filter(Boolean).join(', ')}`,
    `Model: ${[model.id, server.version ? `on ${server.version}` : server.engine ? `on ${server.engine}` : ''].filter(Boolean).join(' ')}${server.contextLength ? `, ${server.contextLength.toLocaleString('en-US')}-token context` : ''}`,
    ...(tools.length ? [`Installed: ${tools.join(' ')}`] : []),
  ];
}

export function renderFacts(facts: string[]): string {
  return ['# Facts about this run', ...facts, 'Use these only where the objective depends on them.'].join('\n');
}
