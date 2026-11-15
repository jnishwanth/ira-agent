/**
 * Do the pi web extension's search + fetch work from inside IRA's Seatbelt sandbox?
 *   tsx test/live/spike-web.ts
 * Re-executes itself under sandbox-exec with a real run profile, then calls the extension's own
 * searchOne()/fetchPage() (SearXNG + the `crw` CLI).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sandboxed, writeSeatbeltProfile } from '../../src/sandbox.js';

const EXT = path.join(os.homedir(), '.pi/agent/extensions/web');

if (process.argv[2] === 'inner') {
  const { searchOne } = await import(path.join(EXT, 'search.ts'));
  const { fetchPage, fetchLinks } = await import(path.join(EXT, 'fetch.ts'));
  const s = await searchOne('naukri profile last updated recruiter search ranking');
  const results = (s.results ?? []) as Array<{ title: string; url: string }>;
  console.log(JSON.stringify({ searchOk: results.length > 0, n: results.length, first: results[0]?.url, error: s.error }));
  const target = results.find((r) => /^https?:/.test(r.url))?.url ?? 'https://example.com';
  const p = await fetchPage(target);
  console.log(JSON.stringify({ fetchOk: p.status !== 'error' && p.text.length > 200, status: p.status, chars: p.text.length, url: target, error: p.error }));
  const l = await fetchLinks(target);
  console.log(JSON.stringify({ linksOk: (l.links?.length ?? 0) >= 5, links: l.links?.length ?? 0, error: l.error }));
} else {
  const runDir = fs.mkdtempSync(path.join(os.homedir(), '.ira-spike-web-'));
  const profile = writeSeatbeltProfile(path.join(runDir, 'seatbelt.sb'), { runDir });
  const self = fileURLToPath(import.meta.url);
  const { command, args } = sandboxed(process.execPath, [...process.execArgv, self, 'inner'], profile);
  const r = spawnSync(command, args, { cwd: runDir, encoding: 'utf8', timeout: 180_000 });
  fs.rmSync(runDir, { recursive: true, force: true });
  console.log(r.stdout.trim());
  if (r.status !== 0) console.error(`exit ${r.status}\n${r.stderr.slice(-800)}`);
  const lines = r.stdout.trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return {}; } });
  const ok = lines[0]?.searchOk && lines[1]?.fetchOk && lines[2]?.linksOk;
  console.log(ok ? 'PASS  web_search, web_fetch and link listings work inside the sandbox' : 'FAIL');
  process.exit(ok ? 0 : 1);
}
