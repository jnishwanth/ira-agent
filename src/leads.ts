/**
 * Sources a planner names from memory. It has no web, so a paper id or URL that appears nowhere in the run (not in the
 * objective, the user's answers, the workspace, a worker's result, a search result or a page somebody read) is remembered.
 * Measured over 24 runs: 23 of 115 arXiv ids were another paper (workers noticed), and the right ones were old: of 147
 * papers cited, the 77 a planner had named included none from the year of the run, the 70 workers found had 17.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Board } from './board.js';
import type { RunStore } from './run.js';

const END = '[^\\s)\\]>"\'`,;|“”‘’»]';
// A page, with or without a scheme ("arxiv.org/abs/…"): a bare site is a hint where to look, not a source. Without a scheme
// only well-known top-level domains, or "notes.md/x" would be a site; .sh and .rs are file names more often than sites.
const PAGE = new RegExp(`(https?:\\/\\/)?\\b(?:www\\.)?((?:[a-z0-9-]+\\.)+(com|org|net|io|ai|dev|edu|gov|app|me|info|co|sh|rs|uk|in|de|eu|jp|[a-z]{2,})\\/${END}+)`, 'gi');
const BARE_TLD = /^(com|org|net|io|ai|dev|edu|gov|app|me|info|co|uk|in|de|eu|jp)$/i;
const DOI = new RegExp(`\\b10\\.\\d{4,}\\/${END}+`, 'i');
const ARXIV_PAGE = /^(?:[a-z0-9-]+\.)*(?:arxiv\.org|alphaxiv\.org|arxiv\.labs\.arxiv\.org)\/.*?(\d{4}\.\d{4,5})/i;
// An id on its own: five digits (since 2015), or after the word. "1512.5000" and "2401.1234 units" are numbers.
const ARXIV = /\barxiv[:\s]+(?:id\s+)?(\d{2}(?:0[1-9]|1[0-2])\.\d{4,5})(?:v\d+)?\b|\b(\d{2}(?:0[1-9]|1[0-2])\.\d{5})(?:v\d+)?\b/gi;
// Names of formats, not pages to read.
const NAMESPACE = /^(?:w3\.org\/(?:19|20)\d\d\/|schemas?\.)/i;

const trim = (s: string) => s.replace(/[.:*_~!?]+$/, '');
/** Lowercase, without fragment, tracking parameters and trailing slash; the query stays, it can be what names the page. */
const normal = (s: string) => {
  const [page, query = ''] = trim(s.toLowerCase().replace(/#.*$/, '')).split(/\?(.*)/s);
  const kept = query.split('&').filter((q) => q && !/^(utm_\w+|fbclid|gclid|ref|si)=/.test(q));
  return page.replace(/\/+$/, '') + (kept.length ? `?${kept.join('&')}` : '');
};

/** The pages, arXiv ids and DOIs a text names, each once, normalized. A page of arXiv or doi.org counts as its id. */
export function namedSources(text: string): string[] {
  const out = new Set<string>();
  let rest = text.replace(PAGE, (m, scheme: string | undefined, page: string, tld: string) => {
    const arxiv = ARXIV_PAGE.exec(page)?.[1];
    const doi = DOI.exec(page)?.[0];
    if (arxiv) out.add(arxiv);
    else if (doi) out.add(normal(doi));
    else if ((scheme || BARE_TLD.test(tld) || /^docs\.rs\//i.test(page)) && !NAMESPACE.test(page)) {
      const p = normal(page);
      // "arxiv.org/abs/<id>" says how to build a URL; it names no page.
      if (p.includes('/') && !/[<{]/.test(p)) out.add(p);
    } else return m;
    return ' ';
  });
  rest = rest.replace(new RegExp(DOI, 'gi'), (d) => (out.add(normal(d)), ' '));
  for (const m of rest.matchAll(ARXIV)) out.add(m[1] ?? m[2]);
  return [...out];
}

/** Whether a source stands in the text as itself: not inside a longer host, path segment or number. */
function standsIn(text: string, s: string): boolean {
  for (let i = text.indexOf(s); i >= 0; i = text.indexOf(s, i + 1)) {
    const before = text.slice(Math.max(0, i - 4), i);
    const after = text.slice(i + s.length, i + s.length + 2);
    const inHost = /[\w-]$/.test(before) || (before.endsWith('.') && before !== 'www.');
    const goesOn = /^[a-z0-9_%~+=-]/.test(after) && !/^v\d/.test(after) ? true : /^\.\w/.test(after);
    if (!inHost && !goesOn) return true;
  }
  return false;
}

const TEXT_FILE = /\.(md|markdown|txt|rst|adoc|html?|json|jsonl|csv|tsv|bib|tex|ya?ml|toml|xml|ts|tsx|js|mjs|py|go|rs|java|c|h|cpp|rb|sh)$/i;
const RESULT = /"toolName":"(web_search|web_fetch|web_research|read_pdf|ask_user)"/;

/** What one tool result showed: not the query a search repeats, nor the URL of a page that did not open. */
function shown(line: string): string {
  try {
    const m = JSON.parse(line).message;
    if (m?.role !== 'toolResult' || m.isError) return '';
    const text = (Array.isArray(m.content) ? m.content : []).map((c: any) => c?.text ?? '').join('\n');
    if (m.toolName === 'web_search') return text.split('\n').filter((l: string) => !/^(## |Note:)/.test(l)).join('\n');
    const pages = m.details?.pages;
    if (m.toolName !== 'web_fetch' || !Array.isArray(pages)) return text;
    const ok = pages.filter((p: any) => p?.status === 'ok' && !p.notFound);
    return [...ok.map((p: any) => p.url), ...(ok.length === pages.length ? [text] : [])].join('\n'); // the saved pages hold the text of the others
  } catch {
    return '';
  }
}

/** Everything the run has seen. `texts`: the objective, the board's results and the like. */
export function seenIn(o: { texts: string[]; wsDir: string; pagesDir: string; sessionsDir: string }): (source: string) => boolean {
  const parts = [...o.texts];
  const read = (budget: { left: number }) => (file: string, use: (text: string) => string = (t) => t) => {
    try {
      const { size } = fs.statSync(file);
      if (size > budget.left) return;
      budget.left -= size;
      parts.push(use(fs.readFileSync(file, 'utf8')));
    } catch {
      // gone or unreadable: not seen
    }
  };
  const walk = (dir: string, each: (file: string) => void, depth = 0) => {
    let list: fs.Dirent[] = [];
    try {
      list = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      if (e.isDirectory() && depth < 12) walk(path.join(dir, e.name), each, depth + 1);
      else if (e.isFile()) each(path.join(dir, e.name));
    }
  };
  // Each with its own limit (a 3 h run has about 30 MB of sessions and pages), so a big checkout cannot crowd out what was read.
  const page = read({ left: 40_000_000 });
  walk(o.pagesDir, (f) => page(f, (t) => (/^---\n[^]*?^status: (?!ok$)/m.test(t.slice(0, 600)) ? '' : t)));
  const session = read({ left: 60_000_000 });
  walk(o.sessionsDir, (f) => f.endsWith('.jsonl') && session(f, (t) => t.split('\n').filter((l) => RESULT.test(l)).map(shown).join('\n')));
  const file = read({ left: 20_000_000 });
  walk(o.wsDir, (f) => TEXT_FILE.test(f) && file(f));
  const seen = parts.join('\n').toLowerCase();
  return (s) => standsIn(seen, s);
}

/** The planner's reply when its tasks name sources the run has not seen, or undefined. Nothing is refused: the user may want exactly these. */
export function memoryNote(tasks: Array<{ id: string; sources: string[] }>): string | undefined {
  const found = tasks.filter((t) => t.sources.length);
  if (!found.length) return undefined;
  const n = found.reduce((a, t) => a + t.sources.length, 0);
  const list = found.map((t) => `${t.id}: ${t.sources.slice(0, 6).join(', ')}${t.sources.length > 6 ? ` (+${t.sources.length - 6})` : ''}`).join('; ');
  return `FROM MEMORY (${n}, nowhere in this run yet): ${list}. Remembered sources are often the wrong one and never recent: the workers are told they are unverified. Say what to find instead (update_task for tasks that have not started), unless the objective needs exactly these.`;
}

/**
 * Marks the sources these pending tasks name from memory and returns what to tell the planner (about the new ones only: an
 * edit of the title must not repeat it). The mark is what reaches the worker: 57 tasks of 34 runs had started before the
 * planner call that added them was over, too late for the planner to rewrite them. Fails open.
 */
export function markMemory(store: RunStore, board: Board, ids: string[]): string[] {
  try {
    const tasks = ids.map((id) => board.get(id)).filter((t) => t !== undefined);
    const named = tasks.map((t) => ({ id: t.id, had: t.fromMemory ?? [], sources: namedSources(`${t.instructions}\n${t.doneWhen}`) }));
    const p = store.paths;
    const results = board.all().flatMap((t) => [t.result?.summary ?? '', ...(t.result?.followups ?? []), ...(t.result?.assumptions ?? [])]);
    const seen = named.some((t) => t.sources.length) ? seenIn({ texts: [store.meta.objective, ...results], wsDir: p.ws, pagesDir: p.pages, sessionsDir: p.sessions }) : () => true;
    const marked = named.map((t) => ({ ...t, sources: t.sources.filter((s) => !seen(s)) }));
    for (const t of marked) board.update(t.id, { fromMemory: t.sources.length ? t.sources : undefined });
    const note = memoryNote(marked.map((t) => ({ id: t.id, sources: t.sources.filter((s) => !t.had.includes(s)) })));
    return note ? [note] : [];
  } catch {
    return [];
  }
}
