import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { scoreNotes } from '../src/rank.js';
import { renderReport } from '../src/journal.js';
import { createRun } from '../src/run.js';
import { Board } from '../src/board.js';
import { makeHarness, sleep } from './helpers/harness.js';

/** A System One server that answers each note with `reply` (a score, or a raw response). */
async function server(reply: (note: string, body: any) => number | { status: number; body: string } | 'hang') {
  const seen: any[] = [];
  let live = 0;
  let most = 0;
  const srv = http.createServer((req, res) => {
    let text = '';
    req.on('data', (d) => (text += d));
    req.on('end', async () => {
      const body = JSON.parse(text);
      seen.push({ url: req.url, body });
      most = Math.max(most, ++live);
      await sleep(seen.length === 1 ? 40 : 10); // the first answer comes after later ones
      live--;
      const r = reply(Object.values(body.state)[0] as string, body);
      if (r === 'hang') return;
      if (typeof r === 'number') res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ answers: { q: { type: 'score', score: r } } }));
      else res.writeHead(r.status).end(r.body);
    });
  });
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return { url, seen, most: () => most, close: () => (srv.closeAllConnections(), srv.close()) };
}

test('scoreNotes: one score question per note, a few at a time, scores in the order of the notes', async () => {
  const s = await server((note) => Number(note.slice(1)) / 10);
  try {
    const notes = Array.from({ length: 9 }, (_, i) => `n${9 - i}`);
    assert.deepEqual(await scoreNotes(s.url, 'm', notes), [0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1]);
    assert.equal(s.seen.length, 9);
    assert.ok(s.most() > 1 && s.most() <= 4, `${s.most()} at once`);
    const { url, body } = s.seen[0];
    assert.equal(url, '/v1/systemone');
    assert.deepEqual([body.model, Object.keys(body.questions), body.questions.q.type, body.questions.q.criteria.length], ['m', ['q'], 'score', 3]);
    assert.deepEqual(await scoreNotes(s.url, 'm', []), []);
  } finally {
    s.close();
  }
});

test('scoreNotes: any failure fails the ranking, and stops asking', async () => {
  const s = await server((note) => (note === 'bad' ? { status: 404, body: 'no such route' } : 1));
  const odd = await server(() => ({ status: 200, body: '{"answers":{}}' }));
  const hung = await server(() => 'hang');
  try {
    await assert.rejects(scoreNotes(s.url, 'm', ['bad', ...Array(40).fill('ok')]), /404 no such route/);
    const asked = s.seen.length;
    await sleep(60);
    assert.ok(s.seen.length <= asked + 4 && s.seen.length < 40, `${s.seen.length} asked`);
    await assert.rejects(scoreNotes(odd.url, 'm', ['a', 'b']), /no score/);
    const t0 = Date.now();
    await assert.rejects(scoreNotes(hung.url, 'm', ['a', 'b'], AbortSignal.timeout(80)));
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    for (const x of [s, odd, hung]) x.close();
  }
});

const noteRun = (texts: string[], scores?: Array<[string, number]>) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-rank-'));
  try {
    const meta = createRun({ home, objective: 'o', deadline: new Date(Date.now() + 3_600_000), workers: 1 });
    const b = new Board();
    b.add([{ title: 'Work', instructions: 'i', doneWhen: 'd' }]);
    b.start('t1');
    b.complete('t1', { status: 'done', summary: 's', assumptions: texts, followups: [] }, 'aaaaaaaa');
    return renderReport({ meta: { ...meta, noteScores: scores?.map(([text, score]) => ({ text, score })) }, tasks: b.all(), commits: [] });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
};

test('the report: the top half of the notes on the front page by score, the rest under Details in the same order', () => {
  const md = noteRun(['page was down', 'used SQLite', 'read the API', 'chose v1', 'counted twice'], [['page was down', 0.6], ['used SQLite', 1.8], ['read the API', 0.1], ['chose v1', 1.9], ['counted twice', 0.9]]);
  assert.match(md, /\*\*Check first\*\* \(below\): 3 of 5 notes from workers\./);
  const at = ['## Check first', 'likely decisions first (3 of 5, the rest under Details)', '- chose v1  _(t1: Work)_', '- used SQLite', '- counted twice', '## Details', '### Notes from workers (2 more)', '- page was down', '- read the API'].map((s) => md.indexOf(s));
  assert.ok(at.every((x, i) => x >= 0 && (i === 0 || x > at[i - 1])), String(at));
  assert.equal(md.split('- chose v1').length - 1, 1, 'each note once');
});

test('the report: without a score for every note they stay in worker order under Details', () => {
  for (const scores of [undefined, [], [['b', 1.5]]] as Array<Array<[string, number]> | undefined>) {
    const md = noteRun(['a', 'b'], scores);
    assert.match(md, /\*\*Check first\*\* \(below\): 2 notes from workers\./);
    assert.match(md, /### Notes from workers \(2\)\n\n- a  _\(t1: Work\)_\n- b /);
  }
  assert.ok(!noteRun(['only one'], [['only one', 2]]).includes('### Notes from workers'), 'all of them are on the front page');
});

const run = async (o: { stopNow?: boolean; onRank?: (report: string) => void; after?: () => void; rankNotes?: (notes: string[], signal: AbortSignal) => Promise<number[]>; notes?: string[]; deadlineMs?: number }) => {
  let reportFirst = false;
  const h = await makeHarness({
    workers: 1,
    deadlineMs: o.deadlineMs,
    cfg: { finalVerify: { enabled: false } },
    rankNotes: o.rankNotes && ((n, s) => ((reportFirst = fs.existsSync(h.store.paths.report)), o.onRank?.(h.store.paths.report), o.rankNotes!(n, s))),
    planner: (n, { board }) => {
      if (n === 1) return void board.add([{ title: 'make out', instructions: 'i', doneWhen: 'd', touches: ['out.txt'] }, ...(o.stopNow ? [{ title: 'more', instructions: 'i', doneWhen: 'd', deps: ['t1'] }] : [])]);
      return o.stopNow ? undefined : { declare: 'done' };
    },
    worker: async (t, cwd, { agent }) => {
      if (t.id === 't2') {
        fs.writeFileSync(h.store.paths.stopFlag, 'now');
        await agent.idle(3000);
        return 'no-result';
      }
      fs.writeFileSync(path.join(cwd, 'out.txt'), 'x');
      return { status: 'done', summary: 's', assumptions: o.notes ?? ['page was down', 'used SQLite'], followups: [] };
    },
  });
  try {
    const end = await h.orch.run().finally(() => o.after?.());
    return { end, report: fs.readFileSync(h.store.paths.report, 'utf8'), events: h.events().map((e) => e.type), scores: h.store.meta.noteScores, reportFirst };
  } finally {
    h.cleanup();
  }
};

test('a run ranks its notes after the report is written, and keeps the scores', async () => {
  const r = await run({ rankNotes: async (notes) => notes.map((n) => (n === 'used SQLite' ? 1.23456 : 0.2)) });
  assert.equal(r.end, 'completed');
  assert.ok(r.reportFirst);
  assert.deepEqual(r.scores, [{ text: 'page was down', score: 0.2 }, { text: 'used SQLite', score: 1.235 }]);
  assert.match(r.report, /likely decisions first \(1 of 2, the rest under Details\)[^\n]*\n- used SQLite/);
  assert.equal(r.events.at(-1), 'run_end');
  assert.ok(r.events.includes('notes_ranked'));
});

test('a report that cannot be written a second time leaves the run and the first report as they are', async () => {
  let dir = '';
  const r = await run({
    rankNotes: async (notes) => notes.map(() => 1),
    onRank: (report) => {
      dir = path.dirname(report);
      fs.chmodSync(dir, 0o500);
    },
    after: () => fs.chmodSync(dir, 0o700),
  });
  assert.equal(r.end, 'completed');
  assert.match(r.report, /\*\*Notes from workers:\*\* 2, under Details/);
  assert.deepEqual(r.events.slice(-2), ['notes_rank_error', 'run_end']);
});

test('a ranking that fails, is not there, has no time or nothing to order leaves the report as it is', async () => {
  const failed = await run({ rankNotes: async () => Promise.reject(new Error('503 busy')) });
  assert.equal(failed.end, 'completed');
  assert.match(failed.report, /\*\*Notes from workers:\*\* 2, under Details/);
  assert.deepEqual([failed.scores, failed.events.includes('notes_rank_error')], [undefined, true]);
  assert.match((await run({})).report, /\*\*Notes from workers:\*\* 2, under Details/);
  let calls = 0;
  const rankNotes = async (n: string[]) => (calls++, n.map(() => 1));
  const late = await run({ rankNotes, deadlineMs: 50_000 });
  assert.deepEqual([calls, late.events.includes('notes_rank_skipped')], [0, true]);
  await run({ rankNotes, notes: ['one'] });
  assert.equal(calls, 0, 'nothing to order');
  const stopped = await run({ rankNotes, stopNow: true });
  assert.deepEqual([stopped.end, calls], ['stopped', 0], '`ira stop --now` does not wait for it');
});
