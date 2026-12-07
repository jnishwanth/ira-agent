import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractQuotes, normalize, pagesIndex, QuoteChecker, quoteReply, quoteWarnings, QUOTE_REPLY } from '../src/quotes.js';

const tmpRun = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-quotes-'));
  const pages = path.join(dir, 'pages');
  const sessions = path.join(dir, 'sessions');
  fs.mkdirSync(path.join(sessions, 'worker-1'), { recursive: true });
  fs.mkdirSync(pages);
  return { dir, pages, sessions, log: path.join(sessions, 'worker-1', 's.jsonl') };
};
const page = (status: string, url: string, body: string) => `---\nurl: ${url}\ntitle: "A page"\nstatus: ${status}\nconverter: x\n---\n\n${body}\n`;
const call = (id: string, name: string, args: unknown) => JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: args }] } });
const result = (id: string, toolName: string, text: string, isError = false) => JSON.stringify({ type: 'message', message: { role: 'toolResult', toolCallId: id, toolName, isError, content: [{ type: 'text', text }] } });
const doc = (text: string) => [{ file: 'notes/a.md', text }];
const quotesOf = (text: string) => extractQuotes(text).map((q) => q.quote);

test('extractQuotes: quoted passages of 4+ words in prose, bold or not; not inch marks, code, tables, short labels or bold inside', () => {
  const text = [
    'The room is 16\'9"x16\'0" and the door 6\'0" high, as "the plan from the architect shows" clearly.',
    'He said “compressor warranty is ten years” (in the box).',
    'Inline `"this is code not a quote at all"` and a "two words" label.',
    '```json',
    '{ "description": "a string literal in a code block" }',
    '```',
    '| "a table cell quote with bars | inside it" |',
    '**"bold text that is a heading here"** and *"emphasis around a quote here"*.',
    'A "quote with **bold** inside of it here".',
  ].join('\n');
  assert.deepEqual(quotesOf(text), ['the plan from the architect shows', 'compressor warranty is ten years', 'bold text that is a heading here', 'emphasis around a quote here']);
});

test('extractQuotes: an ellipsis, an editorial bracket or a spaced slash splits a quote into pieces checked on their own', () => {
  const [a] = extractQuotes('As "the model solves the task … and then reports the result" says.');
  assert.deepEqual(a.pieces, ['the model solves the task', 'and then reports the result']);
  const [b] = extractQuotes('"SWE-agent [the agent] solves 12.47% of the 2,294 tasks"');
  assert.deepEqual(b.pieces, ['solves 12 47% of the 2 294 tasks'], 'a piece under 3 words is not checked');
  const [c] = extractQuotes('Owners say "service has become trash / axed most models" online.');
  assert.deepEqual(c.pieces, ['service has become trash', 'axed most models']);
  assert.deepEqual(quotesOf('"a link to [the page](https://x.example/p) says this"'), ['a link to the page says this'], 'a markdown link keeps its text');
});

test('normalize: case, punctuation and quotes go; digits, % and non-Latin letters with their marks stay', () => {
  assert.equal(normalize('Don’t  PANIC — 2,294 tasks (12.5%)'), 'don t panic 2 294 tasks 12 5%');
  assert.notEqual(normalize('2,294 test tasks'), normalize('2942 test tasks'), 'a misquoted number is not the same quote');
  assert.equal(normalize('ﬁne'), 'fine', 'NFKC');
  assert.equal(normalize('தமிழ் மொழி'), 'தமிழ் மொழி', 'Tamil vowel signs are marks, not punctuation');
});

test('QuoteChecker: pages that opened and outside tool results are evidence; search snippets only half; files and failed results are not', async () => {
  const r = tmpRun();
  try {
    fs.writeFileSync(path.join(r.pages, 'a.md'), page('ok', 'https://a.example', 'The compressor carries a [ten year](https://a.example/w) warranty in India.'));
    fs.writeFileSync(path.join(r.pages, 'b.md'), page('thin', 'https://b.example', 'Short page with five words only.'));
    fs.writeFileSync(path.join(r.pages, 'c.md'), page('error', 'https://c.example', 'Log in to see what owners really say'));
    fs.writeFileSync(
      r.log,
      [
        call('1', 'web_search', { query: 'best ac brand india forum' }),
        result('1', 'web_search', '## best ac brand india forum\n1. Forum - O General gets very little criticism here\nNote: cached'),
        call('2', 'web_fetch', { url: 'https://d.example' }),
        result('2', 'web_fetch', 'Mitsubishi units ran quietly for six summers.'),
        call('3', 'bash', { command: 'curl -s https://e.example/api | head' }),
        result('3', 'bash', 'rated capacity is 5.2 kW at 35 C'),
        call('4', 'bash', { command: 'cat notes/b.md' }),
        result('4', 'bash', 'a quote the worker wrote itself'),
        call('5', 'read_pdf', { path: 'q.pdf' }),
        result('5', 'read_pdf', 'Quote valid till the end of 2027'),
        call('6', 'web_fetch', { url: 'https://f.example' }),
        result('6', 'web_fetch', 'never opened this page at all', true),
        call('7', 'read', { path: 'notes/b.md' }),
        result('7', 'read', 'what I read in my own notes'),
      ].join('\n') + '\n',
    );
    const qc = new QuoteChecker({ pagesDir: r.pages, sessionsDir: r.sessions, texts: () => ['The objective quotes "the user wants two quotes compared".'] });
    const said = (q: string) => `Notes: "${q}".`;
    const f = await qc.check(
      doc(
        [
          'the compressor carries a ten year warranty', // page, link text kept
          'short page with five words', // thin page: read
          'log in to see what owners', // page that did not open
          'O General gets very little criticism', // only in a search snippet
          'best ac brand india forum', // the run's own query
          'Mitsubishi units ran quietly for six summers', // web_fetch result
          'rated capacity is 5.2 kW', // curl output
          'a quote the worker wrote itself', // bash without a URL
          'Quote valid till the end', // read_pdf
          'never opened this page at', // an error result
          'what I read in my own', // read of a file
          'the user wants two quotes compared', // the objective
          'the task asks for these words', // the task, given as extra
          'Mitsubishi units ran … for six summers', // pieces
          'Mitsubishi units ran for seven summers', // misquote
        ]
          .map(said)
          .join('\n'),
      ),
      ['Do this: the task asks for these words.'],
    );
    assert.equal(f.checked, 15);
    assert.deepEqual(
      f.notFound.map((m) => m.quote),
      ['log in to see what owners', 'a quote the worker wrote itself', 'never opened this page at', 'what I read in my own', 'Mitsubishi units ran for seven summers'],
    );
    assert.deepEqual(f.snippetOnly, [{ quote: 'O General gets very little criticism', file: 'notes/a.md' }]);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('QuoteChecker: rereads only what grew, and a session line still being written waits for the next check', async () => {
  const r = tmpRun();
  try {
    const qc = new QuoteChecker({ pagesDir: r.pages, sessionsDir: r.sessions, texts: () => [] });
    const q = doc('"the page says exactly these words" and "a second quote from a later page".');
    fs.writeFileSync(r.log, call('1', 'web_fetch', {}) + '\n' + result('1', 'web_fetch', 'the page says exactly these words') + '\n');
    assert.deepEqual((await qc.check(q)).notFound.map((m) => m.quote), ['a second quote from a later page']);
    const line = result('2', 'web_fetch', 'then a second quote from a later page');
    fs.appendFileSync(r.log, line.slice(0, 40));
    assert.equal((await qc.check(q)).notFound.length, 1, 'half a line is not read');
    fs.appendFileSync(r.log, line.slice(40) + '\n');
    assert.deepEqual(await qc.check(q), { checked: 2, notFound: [], snippetOnly: [] });
    fs.writeFileSync(path.join(r.pages, 'p.md'), page('ok', 'https://p.example', 'old text'));
    const p = doc('"new text on the same page file"');
    assert.equal((await qc.check(p)).notFound.length, 1);
    fs.writeFileSync(path.join(r.pages, 'p.md'), page('ok', 'https://p.example', 'and now: new text on the same page file, refetched'));
    assert.equal((await qc.check(p)).notFound.length, 0, 'a page file that changed is read again');
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('QuoteChecker: checks at once reread a log one after another (K workers finish together); a full checker says nothing', async () => {
  const r = tmpRun();
  try {
    const qc = new QuoteChecker({ pagesDir: r.pages, sessionsDir: r.sessions, texts: () => [] });
    fs.writeFileSync(r.log, call('1', 'web_fetch', {}) + '\n' + result('1', 'web_fetch', `the first page says exactly these words ${'and more '.repeat(40)}`) + '\n');
    const q = doc('"the first page says exactly these words" and "short later words here".');
    const [a, b] = await Promise.all([qc.check(q), qc.check(q)]);
    assert.deepEqual([a.notFound.length, b.notFound.length], [1, 1]);
    fs.appendFileSync(r.log, result('2', 'web_fetch', 'short later words here') + '\n');
    assert.deepEqual(await qc.check(q), { checked: 2, notFound: [], snippetOnly: [] }, 'no line skipped: the offset moved once per read');
    const small = new QuoteChecker({ pagesDir: r.pages, sessionsDir: r.sessions, texts: () => [], maxChars: 10 });
    assert.deepEqual(await small.check(doc('"words that are nowhere at all"')), { checked: 0, notFound: [], snippetOnly: [] }, 'past its size it fails open: nothing checked, nothing claimed');
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('QuoteChecker: bash that downloads is evidence (a URL in a variable, a saved page grepped, python); a grep of the report that names a URL is not', async () => {
  const r = tmpRun();
  try {
    fs.writeFileSync(
      r.log,
      [
        call('1', 'bash', { command: 'grep -n "https://a.example" REPORT.md' }),
        result('1', 'bash', '3: - "a quote invented from memory" ([src](https://a.example/x))'),
        call('2', 'bash', { command: 'curl -sL https://b.example/page | sed -n 1,40p' }),
        result('2', 'bash', 'the page as curl printed it'),
        call('3', 'bash', { command: 'for q in a b; do curl -sL "https://c.example/search?q=$q" | grep -o "<p>.*</p>"; done' }),
        result('3', 'bash', '<p>a forum post read in a loop</p>'),
        call('4', 'bash', { command: 'curl -s https://d.example/x -o /tmp/d.html -w "%{http_code}"; grep -o "rated.*" /tmp/d.html' }),
        result('4', 'bash', '200 rated cooling of 5.1 kilowatts'),
        call('5', 'bash', { command: "python3 -c 'import urllib.request as u; print(u.urlopen(\"https://e.example\").read())'" }),
        result('5', 'bash', 'text that python fetched'),
      ].join('\n') + '\n',
    );
    const qc = new QuoteChecker({ pagesDir: r.pages, sessionsDir: r.sessions, texts: () => [] });
    const f = await qc.check(doc(['a quote invented from memory', 'the page as curl printed', 'a forum post read in', 'rated cooling of 5.1 kilowatts', 'text that python fetched'].map((q) => `"${q}"`).join(' and ')));
    assert.equal(f.checked, 5);
    assert.deepEqual(f.notFound.map((m) => m.quote), ['a quote invented from memory']);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('QuoteChecker: other bash output counts where it printed the words before any tool call of the run held them (Dec 5: a /tmp script over saved Reddit JSON)', async () => {
  const r = tmpRun();
  try {
    const at = (sec: number, line: string) => JSON.stringify({ ...JSON.parse(line), timestamp: new Date(Date.UTC(2026, 11, 5, 12, 0, sec)).toISOString() });
    const other = (name: string, lines: string[]) => {
      fs.mkdirSync(path.join(r.sessions, name));
      fs.writeFileSync(path.join(r.sessions, name, 's.jsonl'), lines.join('\n') + '\n');
    };
    fs.writeFileSync(path.join(r.pages, 'p.md'), page('ok', 'https://p.example', 'and the page says this part too.'));
    fs.writeFileSync(
      r.log,
      [
        at(1, call('1', 'bash', { command: 'cd /tmp && ./th.sh t3_abc | head -70' })),
        at(2, result('1', 'bash', 'u/owner: Cooling has always felt weak, even when new.')),
        at(3, call('2', 'write', { path: 'notes/r.md', content: 'Owner: "cooling has always felt weak even when new"\nLabel: "a label in my own words here"' })),
        at(4, result('2', 'write', 'ok')),
        at(5, call('3', 'bash', { command: 'cat notes/r.md' })),
        at(6, result('3', 'bash', 'Owner: "cooling has always felt weak even when new"\nLabel: "a label in my own words here"')),
        at(7, call('4', 'bash', { command: 'echo "an echoed sentence of five words"' })),
        at(8, result('4', 'bash', 'an echoed sentence of five words')),
        at(9, call('5', 'bash', { command: 'python3 /tmp/x.py' })),
        result('5', 'bash', 'a line printed at no known time'),
        at(10, call('6', 'edit', { path: 'notes/r.md', edits: [{ oldText: 'x', newText: 'text another worker wrote first' }] })),
        at(20, call('7', 'bash', { command: 'python3 /tmp/y.py' })),
        at(21, result('7', 'bash', 'printed the same moment another session wrote it')),
      ].join('\n') + '\n',
    );
    other('worker-2', [at(11, call('1', 'bash', { command: 'cat ../worker-1/notes/r.md' })), at(12, result('1', 'bash', 'text another worker wrote first'))]);
    other('worker-3', [call('1', 'write', { path: 'a.md', content: 'words written at no known time' }), at(30, call('2', 'bash', { command: 'cat a.md' })), at(31, result('2', 'bash', 'words written at no known time'))]);
    other('worker-4', [at(21, call('1', 'write', { path: 'b.md', content: 'printed the same moment another session wrote it' }))]);
    const qc = new QuoteChecker({ pagesDir: r.pages, sessionsDir: r.sessions, texts: () => [] });
    const q = (...qs: string[]) => doc(qs.map((x) => `"${x}"`).join(' and '));
    const all = ['cooling has always felt weak even when new', 'cooling has always felt weak … the page says this part', 'a label in my own words here', 'an echoed sentence of five words', 'a line printed at no known time', 'text another worker wrote first', 'words written at no known time', 'printed the same moment another session wrote it'];
    const f = await qc.check(q(...all));
    assert.equal(f.checked, 8);
    assert.deepEqual(f.notFound.map((m) => m.quote), all.slice(2), 'printed first: found (whole, or a piece with the other on a page); written first, echoed, untimed or tied: not');
    fs.appendFileSync(r.log, [at(40, call('8', 'bash', { command: 'jq .body /tmp/pp2.json' })), at(41, result('8', 'bash', 'a later script printed these words')), at(42, call('9', 'write', { path: 'notes/s.md', content: 'a later script printed these words' }))].join('\n') + '\n');
    assert.deepEqual((await qc.check(q('a later script printed these words'))).notFound, [], 'read on the next check; the write after it does not undo it');
    fs.appendFileSync(r.log, [at(50, call('10', 'web_search', { query: 'ac forum' })), at(51, result('10', 'web_search', '## ac forum\n1. Forum - a snippet the log printed again')), at(52, call('11', 'bash', { command: 'jq -r .message ../s.jsonl' })), at(53, result('11', 'bash', 'a snippet the log printed again'))].join('\n') + '\n');
    assert.deepEqual(await qc.check(q('a snippet the log printed again')), { checked: 1, notFound: [], snippetOnly: [{ quote: 'a snippet the log printed again', file: 'notes/a.md' }] }, 'a search result showed it first (run 2026-12-03-0435 printed its own log): still a snippet');
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('QuoteChecker: a page counts by the status in its front matter, not a "status:" line in its text; front matter and .bib fields are not quotes', async () => {
  const r = tmpRun();
  try {
    fs.writeFileSync(path.join(r.pages, 'a.md'), page('ok', 'https://a.example', 'status: active\nThe service runs on four regional servers.'));
    const qc = new QuoteChecker({ pagesDir: r.pages, sessionsDir: r.sessions, texts: () => [] });
    assert.equal((await qc.check(doc('"the service runs on four regional servers"'))).notFound.length, 0);
    assert.deepEqual(quotesOf('---\ntitle: "Heat pump reliability in Indian homes"\n---\n\n# Report\n'), []);
    const ws = path.join(r.dir, 'ws');
    fs.mkdirSync(ws);
    const bib = '@article{v,\n  title = "Attention Is All You Need",\n  year = 2017\n}\n';
    assert.equal(extractQuotes(bib).length, 1, 'as prose it would be a quote');
    fs.writeFileSync(path.join(ws, 'refs.bib'), bib);
    assert.equal((await qc.checkFiles(ws, ['refs.bib'])).checked, 0);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('QuoteChecker.checkFiles: documents only, missing files skipped; no quotes means nothing checked', async () => {
  const r = tmpRun();
  try {
    const ws = path.join(r.dir, 'ws');
    fs.mkdirSync(ws);
    fs.writeFileSync(path.join(ws, 'REPORT.md'), 'The page says "words nobody ever wrote down".');
    fs.writeFileSync(path.join(ws, 'client.ts'), 'const s = "a string literal with four words";');
    const qc = new QuoteChecker({ pagesDir: r.pages, sessionsDir: path.join(r.dir, 'none'), texts: () => [] });
    const f = await qc.checkFiles(ws, ['REPORT.md', 'client.ts', 'gone.md']);
    assert.deepEqual(f, { checked: 1, notFound: [{ quote: 'words nobody ever wrote down', file: 'REPORT.md' }], snippetOnly: [] });
    assert.deepEqual(await qc.checkFiles(ws, ['client.ts']), { checked: 0, notFound: [], snippetOnly: [] });
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('quoteReply and quoteWarnings: what the worker and the verifier are told, listed by file', () => {
  const f = { checked: 9, notFound: [{ quote: 'from memory words here', file: 'REPORT.md' }], snippetOnly: [{ quote: 'a forum snippet cut short', file: 'notes/r.md' }] };
  const reply = quoteReply(f);
  assert.ok(reply.startsWith(`${QUOTE_REPLY}: not recorded yet.`));
  assert.match(reply, /of the 9 quotes/);
  assert.match(reply, /On no page, fetch result, PDF or curl output \(1\):\n- "from memory words here" \(REPORT\.md\)/);
  assert.match(reply, /Only in search results[^\n]*\(1\):\n- "a forum snippet cut short" \(notes\/r\.md\)/);
  assert.match(reply, /drop the quotation marks[\s\S]*call finish_task again/);
  const w = quoteWarnings(f);
  assert.equal(w.length, 2);
  assert.match(w[0], /^1 of 9 quotes are on no page/);
  assert.match(w[1], /^1 quotes are only in search snippets/);
  assert.deepEqual(quoteWarnings({ checked: 3, notFound: [], snippetOnly: [] }), []);
  const many = quoteReply({ checked: 20, notFound: Array.from({ length: 17 }, (_, i) => ({ quote: `quote number ${i} goes here`, file: 'a.md' })), snippetOnly: [] });
  assert.match(many, /- \(\+2 more\)/);
});

test('pagesIndex: one line per saved page with its status, url and title; nothing when no page was saved', () => {
  const r = tmpRun();
  try {
    fs.writeFileSync(path.join(r.pages, 'b.md'), page('error', 'https://b.example/x', 'walled'));
    fs.writeFileSync(path.join(r.pages, 'a.md'), page('ok', 'https://a.example/y', 'text'));
    fs.writeFileSync(path.join(r.pages, 'notes.txt'), 'not a page');
    assert.equal(pagesIndex(r.pages), 'file\tstatus\turl\ttitle\na.md\tok\thttps://a.example/y\tA page\nb.md\terror\thttps://b.example/x\tA page\n');
    assert.equal(pagesIndex(path.join(r.dir, 'none')), '');
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});
