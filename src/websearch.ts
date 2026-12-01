/**
 * Does web search work? In 15 runs on Nov 25-26 it did not (632 of 632 queries "fetch failed") and nothing showed it: the
 * tool answers normally with a note, and IRA counted queries as they were sent, so failed ones read as evidence.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** How one query turned out, in the web extension's own words: `limited` and `not-sent` are rate limits, `failed` is no answer at all. */
export const SEARCH_STATES = ['ok', 'empty', 'limited', 'not-sent', 'failed'] as const;
export type SearchState = (typeof SEARCH_STATES)[number];
export interface QueryOutcome {
  state: SearchState;
  error?: string;
}
export type SearchCounts = Record<SearchState, number>;

const isState = (s: unknown): s is SearchState => SEARCH_STATES.includes(s as SearchState);

/**
 * The outcome of every query in one web_search result. The web extension lists them in `details.queries` (since Dec 1, 2026);
 * older results only say it in their text ("## "q" (0)" and "Note: "q": search failed: …"), so every run ever made can be counted.
 */
export function queryOutcomes(details: any, text: string): QueryOutcome[] {
  if (Array.isArray(details?.queries))
    return details.queries.map((q: any) => ({ state: isState(q?.state) ? q.state : 'failed', ...(typeof q?.error === 'string' ? { error: q.error } : {}) }));
  const notes = new Map<string, string[]>();
  for (const m of text.matchAll(/^Note: "(.*)": (search failed: .*|not sent.*|0 results.*)$/gm)) notes.set(m[1], [...(notes.get(m[1]) ?? []), m[2]]);
  const out: QueryOutcome[] = [];
  for (const m of text.matchAll(/^## "(.*)" \((\d+)(?:, \d+ already listed)?\)$/gm)) {
    const note = notes.get(m[1])?.shift() ?? '';
    if (Number(m[2]) > 0) out.push({ state: 'ok' });
    else if (note.startsWith('search failed: ')) out.push({ state: 'failed', error: note.slice('search failed: '.length) });
    else if (note.startsWith('not sent')) out.push({ state: 'not-sent' });
    else if (note.startsWith('0 results because')) out.push({ state: 'limited' });
    else out.push({ state: 'empty' });
  }
  return out;
}

export const searchTotal = (c: SearchCounts): number => SEARCH_STATES.reduce((a, s) => a + c[s], 0);
/** Queries that got an answer: results, or no results from engines that all answered. */
export const searchAnswered = (c: SearchCounts): number => c.ok + c.empty;

export interface SearchCheck {
  /** `unknown`: the check itself could not run (no web extension, or one without searchHealth). */
  state: 'ok' | 'limited' | 'failed' | 'unknown';
  url?: string;
  ms?: number;
  /** Why it failed, which engines are rate-limited, or why it is unknown. */
  detail?: string;
}

/**
 * Would a run started now have web search? First whether sessions get the web tools at all (`toolsProblem`:
 * session.webToolsProblem, passed in because this module must not pull in pi), then whether search answers, asked of the web
 * extension itself. Never throws. Run by the CLI (the user is still there to fix it) and again by the daemon: search goes over
 * the user's private network, and the sandboxed, detached daemon is another process than the terminal that passed.
 */
export async function checkSearch(webExtension: string, toolsProblem: (webExtension: string) => Promise<string | undefined>, timeoutMs = 60_000): Promise<SearchCheck> {
  try {
    const problem = await toolsProblem(webExtension);
    if (problem) return { state: 'failed', detail: problem };
    const mod = await import(pathToFileURL(path.join(path.dirname(webExtension), 'search.ts')).href);
    if (typeof mod.searchHealth !== 'function') return { state: 'unknown', detail: 'this web extension has no search check' };
    const h = await mod.searchHealth({ signal: AbortSignal.timeout(timeoutMs) });
    return h?.state === 'ok' || h?.state === 'limited' || h?.state === 'failed' ? h : { state: 'unknown', detail: 'the search check gave no answer' };
  } catch (err: any) {
    return { state: 'unknown', detail: String(err?.message ?? err).split('\n')[0] };
  }
}

/** What `ira` says before a run starts, and whether it may start. Search that is down stops it unless the user allowed that. */
export function searchGate(check: SearchCheck, allowNoSearch: boolean): { start: boolean; message?: string } {
  const at = check.url ? ` at ${check.url}` : '';
  if (check.state === 'failed') {
    const what = `Web search is down${at}: ${check.detail ?? 'no answer'}.`;
    if (allowNoSearch) return { start: true, message: `warning: ${what} Starting without it (--allow-no-search).` };
    return { start: false, message: `${what}\nA run started now would have no search at all. Fix it and retry, or start without it: --allow-no-search (for work that needs no search).` };
  }
  if (check.state === 'limited') return { start: true, message: `note: web search answers, but its engines are rate-limited right now (${check.detail}).` };
  if (check.state === 'unknown') return { start: true, message: `note: could not check web search (${check.detail}).` };
  return { start: true };
}

/**
 * A fingerprint of the web extension's code (not its tests, notes or packages; the lockfile pins those). It lives outside this
 * repo and outside git, and changes what every run reads: without this, two runs' web results could not be compared.
 */
export function webExtensionHash(webExtension: string): string | undefined {
  try {
    const dir = path.dirname(webExtension);
    const files = ['', 'arxiv', 'convert'].flatMap((sub) => {
      const at = path.join(dir, sub);
      return fs.existsSync(at) ? fs.readdirSync(at).filter((f) => /\.(ts|mjs)$/.test(f) || f === 'package-lock.json').map((f) => path.join(sub, f)) : [];
    });
    if (files.length === 0) return undefined;
    const h = createHash('sha256');
    for (const f of files.sort()) h.update(`${f}\0`).update(fs.readFileSync(path.join(dir, f))).update('\0');
    return h.digest('hex').slice(0, 10);
  } catch {
    return undefined;
  }
}
