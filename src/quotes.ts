/**
 * Quotes in the run's documents that are on nothing the run read. Quotation marks claim "word for word", and that is
 * checkable in code, with no model call: an exact match after normalizing. Measured over 27 runs (3,748 quoted passages of
 * 4+ words): 68% were word for word on a page or fetch result, 5% in curl output, 14% on nothing the run had read. Of 50
 * of those, about 17 read as quotes of a source the run never saw (from memory, or misquoted: SWE-agent's "2,294 test
 * tasks" became "2942"); the rest were scare quotes, paraphrases and labels, which dropping the quotation marks fixes.
 * In the two AC baselines (Dec 3) 39% and 55% of quotes were only in search snippets: Reddit was walled.
 *
 * Evidence is only what came from outside: saved pages, web_fetch, read_pdf, ask_user and curl results, the objective and
 * the task. Never a file the run wrote or a prompt: a verifier's prompt holds the diff, so a note would find itself. Other
 * bash output counts only where it printed the words before any tool call of the run held them or a search result showed
 * them (`bashFirst`).
 */
import fs from 'node:fs';
import path from 'node:path';

export interface QuoteMiss {
  quote: string;
  file: string;
}

export interface QuoteFindings {
  /** Distinct quoted passages checked (4+ words). */
  checked: number;
  /** On no page, fetch, PDF or curl result of the run, nor in the objective or the task. */
  notFound: QuoteMiss[];
  /** Only in search results: snippets, which may be cut or reworded. */
  snippetOnly: QuoteMiss[];
}

export const NO_FINDINGS: QuoteFindings = { checked: 0, notFound: [], snippetOnly: [] };

/** Documents, not code: a string literal in src/client.ts is not a quote, nor its URL a citation (stats.ts). */
export const DOC_FILE = /\.(md|markdown|txt|html?|rst|adoc|org|tex|bib)$/i;

/** Lowercase letters, marks (Tamil vowel signs), digits and %, one space between: "2,294" stays "2 294", never "2294". */
export function normalize(s: string): string {
  return s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}%]+/gu, ' ').trim();
}

/** Markdown links keep their text: a page saved as "the [Kakhovka dam](https://…) broke" reads "the Kakhovka dam broke". */
const unlink = (s: string) => s.replace(/!?\[([^\]\n]*)\]\([^)\s]*(?:\s+"[^"\n]*")?\)/g, '$1');

// A quote opens after a line start, a space, a bracket or emphasis and closes before a space or punctuation: an inch mark
// (6'0", 16'9"x16'0") never opens one, it follows a digit. No table bars or backticks inside: those are tables and code.
const QUOTE = /(?<=^|[\s(\[>:*_—–-])["“]([\p{L}\p{N}\p{Sc}][^"“”\n`|]{17,600}?)["”](?=[\s,.;:)\]!?*_'’—–-]|$)/gmu;
const FENCE = /^(`{3,}|~{3,})[^\n]*\n[^]*?^\1[^\n]*$/gm;
// An ellipsis, an editorial bracket ("[the model]") or a spaced slash ("service has become trash / axed most models", run
// 2026-12-03-0247) joins two pieces of the source: each piece is checked on its own.
const CUT = /…|\.\.\.|\[[^\]\n]{0,40}\]|\s\/\s/;

/** The quoted passages of a document (4+ words), each with the pieces (3+ words, normalized) that must be on a page. */
export function extractQuotes(text: string): Array<{ quote: string; pieces: string[] }> {
  const out: Array<{ quote: string; pieces: string[] }> = [];
  // Front matter (`title: "…"`) is the document's own fields, not a quotation.
  const prose = text.replace(/^---\n[^]*?\n---(?:\n|$)/, '').replace(FENCE, '').replace(/`[^`\n]*`/g, '`');
  for (const m of prose.matchAll(QUOTE)) {
    const quote = unlink(m[1]).trim();
    if (quote.includes('**') || normalize(quote).split(' ').length < 4) continue;
    const pieces = quote.split(CUT).map(normalize).filter((p) => p.split(' ').length >= 3);
    if (pieces.length) out.push({ quote, pieces });
  }
  return out;
}

const READ_TOOLS = new Set(['web_fetch', 'read_pdf', 'ask_user']);
// A bash call that downloads (curl or wget, however the URL is given; a python fetch) brings text from outside. A URL alone
// is not enough: `grep -n https:// REPORT.md` prints the report's own quotes. Nor is bash.ts's fetchedUrls (pages opened,
// for stats): run 2026-12-03-0247 read its forum threads with `for q in …; do curl "https://techenclave.com/…$q"`, and
// saved pages with `curl … -o f -w '%{http_code}'; grep … f`.
const DOWNLOAD = /(^|[;&|(\s`])(curl|wget)\s|urlopen\(|requests\.(get|post)\(|httpx\.(get|post)\(/;
// Other bash output is often outside text too, read with no URL in sight: in the Dec 5 Qwen4 runs 18 of 61 flagged report quotes
// were word for word in what a /tmp script printed from saved Reddit JSON, pypdf from a downloaded PDF, or jq. It is just as
// often the run reading itself (`cat notes/x.md`). Time tells them apart: words a command printed before any tool call of the
// run (a write, an edit, a command, a summary, in any session) held them came from outside. And before any search result
// showed them: run 2026-12-03-0435 printed its own session log with a search snippet in it, which is still a snippet.
const SEARCH_TOOLS = new Set(['web_search', 'web_research']);
// Pages and session logs of a 3 h run come to about 70 MB; past this the check stops adding (and stops flagging: fails open).
const MAX_CHARS = 150_000_000;

interface Timed {
  /** Epoch ms of the session line. */
  t: number;
  text: string;
}

interface SessionText {
  offset: number;
  http: Set<string>;
  read: string[];
  search: Timed[];
  /** Bash output that did not download, with its time. */
  bash: Timed[];
  /** Every tool call's arguments (files written, edits, commands, summaries), with their time. */
  own: Timed[];
}

const pad = (s: string) => ` ${s} `;
const tick = () => new Promise<void>((r) => setImmediate(r));

/**
 * What the run has read, normalized, and read again only where it grew: a page file once (by size and time), a session log
 * from where the last check stopped. A check runs at every finish_task and settle, so it must not reread 70 MB each time.
 */
export class QuoteChecker {
  private pages = new Map<string, { size: number; mtimeMs: number; text: string }>();
  private sessions = new Map<string, SessionText>();
  private chars = 0;
  private full = false;
  /** Checks run at once (K workers' finish_task, the loop's settle): their rereads run one after another, or two would read a log from the same offset. */
  private refreshing: Promise<void> = Promise.resolve();

  /** `maxChars`: what it keeps at most (tests set a small one). */
  constructor(private o: { pagesDir: string; sessionsDir: string; texts: () => string[]; maxChars?: number }) {}

  /** The quotes of these files (relative to `dir`; documents only) against what the run read. Fails open. */
  async checkFiles(dir: string, files: string[], extra: string[] = []): Promise<QuoteFindings> {
    const docs: Array<{ file: string; text: string }> = [];
    // A .bib file's quoted values are fields (`title = "…"`) of works, not quotations.
    for (const file of files.filter((f) => DOC_FILE.test(f) && !/\.bib$/i.test(f))) {
      try {
        const p = path.join(dir, file);
        if ((await fs.promises.stat(p)).size <= 5_000_000) docs.push({ file, text: await fs.promises.readFile(p, 'utf8') });
      } catch {
        // deleted by the task, or unreadable: nothing to check
      }
    }
    return this.check(docs, extra);
  }

  async check(docs: Array<{ file: string; text: string }>, extra: string[] = []): Promise<QuoteFindings> {
    try {
      const quotes = new Map<string, { quote: string; file: string; pieces: string[] }>();
      for (const d of docs) for (const q of extractQuotes(d.text)) if (!quotes.has(q.pieces.join('|'))) quotes.set(q.pieces.join('|'), { ...q, file: d.file });
      if (quotes.size === 0) return NO_FINDINGS;
      const done = this.refreshing.then(() => this.refresh());
      this.refreshing = done.catch(() => {});
      await done;
      if (this.full) return NO_FINDINGS; // nothing checked: say nothing either way
      const own = [...this.o.texts(), ...extra].map((t) => pad(normalize(unlink(t))));
      const read = () => this.readPieces(own);
      const search = () => this.searchPieces();
      const notFound: QuoteMiss[] = [];
      const snippetOnly: QuoteMiss[] = [];
      for (const q of quotes.values()) {
        const missing = q.pieces.filter((p) => !has(read(), pad(p)) && !this.bashFirst(pad(p)));
        if (missing.length) (missing.every((p) => has(search(), pad(p))) ? snippetOnly : notFound).push({ quote: q.quote, file: q.file });
        await tick(); // a big run's corpus is tens of MB: let the daemon's sessions stream between quotes
      }
      return { checked: quotes.size, notFound, snippetOnly };
    } catch {
      return NO_FINDINGS;
    }
  }

  private *readPieces(own: string[]): Generator<string> {
    yield* own;
    for (const p of this.pages.values()) yield p.text;
    for (const s of this.sessions.values()) yield* s.read;
  }

  private *searchPieces(): Generator<string> {
    for (const s of this.sessions.values()) for (const o of s.search) yield o.text;
  }

  /** A command printed these words before any tool call of the run held them or any search result showed them (the same moment counts as before). */
  private bashFirst(needle: string): boolean {
    let first = Infinity;
    for (const s of this.sessions.values()) for (const o of s.bash) if (o.t < first && o.text.includes(needle)) first = o.t;
    if (first === Infinity) return false;
    const before = (os: Timed[]) => os.some((o) => o.t <= first && o.text.includes(needle));
    for (const s of this.sessions.values()) if (before(s.own) || before(s.search)) return false;
    return true;
  }

  private add(text: string): string {
    this.chars += text.length;
    if (this.chars > (this.o.maxChars ?? MAX_CHARS)) this.full = true;
    return text;
  }

  private async refresh(): Promise<void> {
    for (const name of await list(this.o.pagesDir)) {
      if (this.full) return;
      const file = path.join(this.o.pagesDir, name);
      try {
        const st = await fs.promises.stat(file);
        const had = this.pages.get(file);
        if (!st.isFile() || (had && had.size === st.size && had.mtimeMs === st.mtimeMs)) continue;
        const raw = await fs.promises.readFile(file, 'utf8');
        // A page that did not open (blocked, a login wall) is saved too, with its status: its text was not read. A thin one was.
        const status = frontField(frontMatter(raw), 'status');
        const ok = status === '' || status === 'ok' || status === 'thin';
        this.pages.set(file, { size: st.size, mtimeMs: st.mtimeMs, text: ok ? this.add(pad(normalize(unlink(raw)))) : '' });
      } catch {
        // written while we read, or gone: the next check reads it
      }
    }
    for (const folder of await list(this.o.sessionsDir)) {
      for (const name of await list(path.join(this.o.sessionsDir, folder))) {
        if (this.full) return;
        if (name.endsWith('.jsonl')) await this.readSession(path.join(this.o.sessionsDir, folder, name));
      }
    }
  }

  /** The session log from where the last check stopped, whole lines only. */
  private async readSession(file: string): Promise<void> {
    let s = this.sessions.get(file);
    if (!s) this.sessions.set(file, (s = { offset: 0, http: new Set(), read: [], search: [], bash: [], own: [] }));
    let fh: fs.promises.FileHandle | undefined;
    try {
      fh = await fs.promises.open(file, 'r');
      const { size } = await fh.stat();
      if (size <= s.offset) return;
      const buf = Buffer.alloc(size - s.offset);
      const { bytesRead } = await fh.read(buf, 0, buf.length, s.offset);
      const end = buf.subarray(0, bytesRead).lastIndexOf(0x0a);
      if (end < 0) return;
      s.offset += end + 1;
      for (const line of buf.subarray(0, end).toString('utf8').split('\n')) this.readLine(s, line);
    } catch {
      // unreadable: the next check tries again from the same offset
    } finally {
      await fh?.close().catch(() => {});
    }
  }

  private readLine(s: SessionText, line: string): void {
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    const m = e?.message;
    const t = Date.parse(e?.timestamp);
    if (m?.role === 'assistant') {
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (c?.type !== 'toolCall') continue;
        if (c.name === 'bash' && DOWNLOAD.test(String(c.arguments?.command ?? ''))) s.http.add(c.id);
        const args = strings(c.arguments).join('\n');
        // A call with no time could be from any moment: it counts as before every output.
        if (args) s.own.push({ t: Number.isNaN(t) ? -Infinity : t, text: this.add(pad(normalize(unlink(args)))) });
      }
      return;
    }
    if (m?.role !== 'toolResult' || m.isError) return;
    const text: string = (Array.isArray(m.content) ? m.content : []).map((c: any) => (c?.type === 'text' ? String(c.text ?? '') : '')).join('\n');
    if (SEARCH_TOOLS.has(m.toolName)) {
      // The query lines ("## <query>") are what the run searched for: a worker quoting its own query quotes the run, not a source.
      const lines = text.split('\n');
      const queries = lines.filter((l) => l.startsWith('## ')).join('\n');
      if (queries) s.read.push(this.add(pad(normalize(queries))));
      s.search.push({ t: Number.isNaN(t) ? -Infinity : t, text: this.add(pad(normalize(unlink(lines.filter((l) => !l.startsWith('## ')).join('\n'))))) });
    } else if (READ_TOOLS.has(m.toolName) || (m.toolName === 'bash' && s.http.has(m.toolCallId))) s.read.push(this.add(pad(normalize(unlink(text)))));
    // Output with no time cannot be shown to come first: not counted.
    else if (m.toolName === 'bash' && !Number.isNaN(t)) s.bash.push({ t, text: this.add(pad(normalize(unlink(text)))) });
  }
}

/** A saved page's front matter (url, title, status, …), or '' for a file without one. */
const frontMatter = (text: string) => /^---\n([^]*?)\n---/.exec(text)?.[1] ?? '';
const frontField = (front: string, k: string) => new RegExp(`^${k}: (.*)$`, 'm').exec(front)?.[1]?.trim().replace(/^"(.*)"$/, '$1') ?? '';

/** The string values of a tool call's arguments, nested ones too (edit's `edits[].newText`). */
function strings(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.flatMap(strings);
  if (v && typeof v === 'object') return Object.values(v).flatMap(strings);
  return [];
}

function has(pieces: Iterable<string>, needle: string): boolean {
  for (const p of pieces) if (p.includes(needle)) return true;
  return false;
}

async function list(dir: string): Promise<string[]> {
  try {
    return (await fs.promises.readdir(dir)).sort();
  } catch {
    return [];
  }
}

/** What a task's quotes may also come from: its own instructions (a planner quotes the objective, or the user's answers). */
export const taskTexts = (t: { instructions: string; doneWhen: string }): string[] => [t.instructions, t.doneWhen];

/** For events.jsonl: the numbers, and the first quotes of each kind. */
export const quoteFacts = (f: QuoteFindings) => ({ checked: f.checked, notFound: f.notFound.length, snippetOnly: f.snippetOnly.length, notFoundQuotes: f.notFound.slice(0, 10), snippetQuotes: f.snippetOnly.slice(0, 10) });

const clip = (s: string, n = 160) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const lines = (ms: QuoteMiss[], n: number) => [...ms.slice(0, n).map((m) => `- "${clip(m.quote)}" (${m.file})`), ...(ms.length > n ? [`- (+${ms.length - n} more)`] : [])];

/** How a finish_task reply starts: `ira stats` counts these. */
export const QUOTE_REPLY = 'QUOTE CHECK';

/** finish_task's reply, once per session, when quotes are on no page or only in search results. */
export function quoteReply(f: QuoteFindings): string {
  return [
    `${QUOTE_REPLY}: not recorded yet. Quotation marks say "word for word"; of the ${f.checked} quotes in your files, these are not word for word on any page this run opened.`,
    ...(f.notFound.length ? [`On no page, fetch result, PDF or curl output (${f.notFound.length}):`, ...lines(f.notFound, 15)] : []),
    ...(f.snippetOnly.length ? [`Only in search results, which are snippets and may be cut (${f.snippetOnly.length}):`, ...lines(f.snippetOnly, 15)] : []),
    'Your own words or a paraphrase: drop the quotation marks. From a source: open it and copy the words exactly, or drop the quote. From a snippet: open the page, or say it is from a search snippet. Then call finish_task again: that call is recorded as it is.',
  ].join('\n');
}

/** For the verifier's "Notes from the automatic checks". */
export function quoteWarnings(f: QuoteFindings): string[] {
  const one = (ms: QuoteMiss[]) => ms.slice(0, 8).map((m) => `"${clip(m.quote, 120)}" (${m.file})`).join('; ') + (ms.length > 8 ? `; +${ms.length - 8} more` : '');
  return [
    ...(f.notFound.length ? [`${f.notFound.length} of ${f.checked} quotes are on no page, fetch, PDF or curl result of this run (from memory, misquoted, or a paraphrase in quotation marks): ${one(f.notFound)}`] : []),
    ...(f.snippetOnly.length ? [`${f.snippetOnly.length} quotes are only in search snippets; no page with them was opened: ${one(f.snippetOnly)}`] : []),
  ];
}

/** The saved pages, one line each (file, status, url, title), so the final verifier can grep them instead of reopening. */
export function pagesIndex(pagesDir: string): string {
  const out: string[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(pagesDir).filter((n) => n.endsWith('.md')).sort();
  } catch {
    return '';
  }
  for (const name of names) {
    try {
      const fd = fs.openSync(path.join(pagesDir, name), 'r');
      const head = Buffer.alloc(1200);
      const n = fs.readSync(fd, head, 0, head.length, 0);
      fs.closeSync(fd);
      const front = frontMatter(head.subarray(0, n).toString('utf8'));
      out.push([name, frontField(front, 'status') || '?', frontField(front, 'url') || '?', frontField(front, 'title')].join('\t'));
    } catch {
      // gone: not listed
    }
  }
  return out.length ? `file\tstatus\turl\ttitle\n${out.join('\n')}\n` : '';
}
