/**
 * Sources a planner names from memory. It has no web, so a paper id or URL that appears nowhere in the run (not in the
 * objective, the workspace, a search result or a page somebody read) is remembered. Measured over 24 runs: 23 of 115 arXiv
 * ids were another paper (workers noticed), and the right ones were old: of 147 papers cited, the 77 a planner had named
 * included none from the year of the run, the 70 workers found had 17.
 */
import fs from 'node:fs';
import path from 'node:path';

// A page with or without a scheme ("arxiv.org/abs/…"): a bare site is a hint where to look, not a source. Only well-known
// top-level domains, or "notes.md/x" and "node.js/express" would be sites.
const PAGE = /\b(?:https?:\/\/)?(?:www\.)?((?:[a-z0-9-]+\.)+(?:com|org|net|io|ai|dev|edu|gov|app|me|info|co|sh|rs|uk|in|de|eu)\/[^\s)\]>"'`,;|]*[^\s)\]>"'`,;|.:])/gi;
const ARXIV = /\b(\d{2}(?:0[1-9]|1[0-2])\.\d{4,5})(?:v\d+)?\b/g;
const DOI = /\b(10\.\d{4,}\/[^\s)\]>"'`,;|]*[^\s)\]>"'`,;|.:])/g;

const normal = (s: string) => s.toLowerCase().replace(/[#?].*$/, '').replace(/\/+$/, '');

/** The pages, arXiv ids and DOIs a text names, each once, normalized. A page of arXiv or doi.org counts as its id. */
export function namedSources(text: string): string[] {
  const out = new Set<string>();
  let rest = text.replace(DOI, (_, id) => (out.add(normal(id)), ' '));
  rest = rest.replace(PAGE, (m, page: string) => {
    if (page.match(ARXIV)) return m;
    const p = normal(page);
    // "arxiv.org/abs/<id>" says how to build a URL; it names no page.
    if (p.includes('/') && !/[<{*]/.test(p)) out.add(p);
    return ' ';
  });
  for (const m of rest.matchAll(ARXIV)) out.add(m[1]);
  return [...out];
}

/**
 * The planner's reply when its tasks name sources the run has not seen, or undefined. It is told once and can rewrite the
 * tasks that have not started; nothing is refused, since the user may have asked for exactly these.
 */
export function memoryNote(tasks: Array<{ id: string; text: string }>, seen: (source: string) => boolean): string | undefined {
  const found = tasks.map((t) => ({ id: t.id, sources: namedSources(t.text).filter((s) => !seen(s)) })).filter((t) => t.sources.length);
  if (!found.length) return undefined;
  const n = found.reduce((a, t) => a + t.sources.length, 0);
  const list = found.map((t) => `${t.id}: ${t.sources.slice(0, 6).join(', ')}${t.sources.length > 6 ? ` (+${t.sources.length - 6})` : ''}`).join('; ');
  return `FROM MEMORY (${n}, nowhere in this run yet): ${list}. Remembered sources are often the wrong one and never recent: use update_task to say what to find instead, unless the objective needs exactly these.`;
}

const TEXT_FILE = /\.(md|markdown|txt|rst|adoc|html?|json|jsonl|csv|tsv|bib|tex|ya?ml|toml|xml|ts|tsx|js|mjs|py|go|rs|java|c|h|cpp|rb|sh)$/i;

/** Everything the run has seen, lowercased: the given texts, the workspace, saved pages, and what search and fetch answered. */
export function seenIn(o: { texts: string[]; wsDir: string; pagesDir: string; sessionsDir: string }): (source: string) => boolean {
  const parts = [...o.texts];
  let left = 60_000_000; // a 3 h run has about 30 MB of sessions and pages
  const read = (file: string, keep?: (line: string) => boolean) => {
    try {
      const { size } = fs.statSync(file);
      if (size > 20_000_000 || size > left) return;
      left -= size;
      const text = fs.readFileSync(file, 'utf8');
      parts.push(keep ? text.split('\n').filter(keep).join('\n') : text);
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
      if (e.isDirectory() && depth < 6) walk(path.join(dir, e.name), each, depth + 1);
      else if (e.isFile()) each(path.join(dir, e.name));
    }
  };
  walk(o.wsDir, (f) => TEXT_FILE.test(f) && read(f));
  walk(o.pagesDir, (f) => read(f));
  // Results only: what a model wrote in a call is not something the run has seen.
  walk(o.sessionsDir, (f) => f.endsWith('.jsonl') && !path.basename(path.dirname(f)).startsWith('planner') && read(f, (l) => l.includes('"role":"toolResult"') && /"toolName":"web_(search|fetch|research)"/.test(l)));
  const seen = parts.join('\n').toLowerCase();
  return (s) => seen.includes(s);
}
