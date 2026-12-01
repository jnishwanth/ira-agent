/**
 * The answer a run found, for the front of RUN_REPORT.md: the main deliverable's own summary section, word for word. The
 * report used to run a median of 1,286 words before it named a deliverable (27 reports, Nov 15 - Dec 1), and never said what
 * the answer was. Quoted, not rewritten: a summary written by one more model call could claim what the document does not.
 */
import fs from 'node:fs';
import path from 'node:path';
import { mainDeliverable } from './board.js';
import { headings, SUMMARY } from './traces.js';

export interface Answer {
  path: string;
  /** The summary section's heading. Undefined: the document has none, and `sections` lists what it does have. */
  heading?: string;
  /** The section's length; `text` is its start if that is over MAX_WORDS. */
  words?: number;
  text?: string;
  cut?: boolean;
  sections?: string[];
}

// Only for the front page (the user's choice, Dec 2): the document has the rest. 14 of 16 research reports had a summary of
// 112-1,106 words (median 388); 6 of them are cut.
const MAX_WORDS = 400;
// A lead-in line before one long list item: cutting at whole paragraphs left 5-30 words of 6 reports.
const MIN_WORDS = 150;

/** The text's first lines, up to MAX_WORDS. Whole lines: half a list item or table row reads as a different claim. */
function start(text: string): string {
  const out: string[] = [];
  let n = 0;
  for (const l of text.split('\n')) {
    const k = l.trim() ? l.trim().split(/\s+/).length : 0;
    if (n >= MIN_WORDS && n + k > MAX_WORDS) break;
    out.push(l);
    n += k;
  }
  // Not ending on the heading or lead-in of what was cut ("Do in this order:").
  while (out.length > 1 && /^\s*$|:\**\s*$|^\s*#{1,6}\s/.test(out.at(-1)!)) out.pop();
  return out.join('\n').trim();
}

export function findAnswer(file: string, text: string): Answer {
  const { heads, top } = headings(text);
  // "# Report: recommendations for X" names the document; it is not its summary.
  const title = heads[0]?.level === 1 && heads.filter((h) => h.level === 1).length === 1 ? heads[0] : undefined;
  // Not deeper than the document's main sections: "### Recommendation" of one of its parts is not the answer.
  const sections = heads.filter((h) => h !== title && h.level <= (top ?? 6));
  const summaries = sections.filter((h) => SUMMARY.test(h.title));
  // "Overview" often only says what the document covers: taken when nothing better is there.
  const weak = (t: string) => !SUMMARY.test(t.replace(/\boverview\b/gi, ''));
  for (const h of [...summaries.filter((x) => !weak(x.title)), ...summaries.filter((x) => weak(x.title))]) {
    const body = text.slice(h.end, heads.find((x) => x.at > h.at && x.level <= h.level)?.at ?? text.length).trim().replace(/\s*\n(-{3,}|\*{3,}|_{3,})$/, ''); // a rule before the next section is not part of it
    if (!body) continue;
    const words = body.split(/\s+/).length;
    const quoted = words > MAX_WORDS ? start(body) : body;
    return { path: file, heading: h.title, words, text: quoted, ...(quoted.length < body.length ? { cut: true } : {}) };
  }
  return { path: file, sections: sections.map((h) => h.title) };
}

/** The main deliverable's answer, if it is a readable document in the workspace. Fails open: no answer, never no report. */
export function mainAnswer(wsDir: string, deliverables: string[]): Answer | undefined {
  try {
    const main = mainDeliverable(deliverables);
    if (!main || !/\.(md|markdown|txt)$/i.test(main)) return undefined;
    const file = fs.realpathSync(path.join(wsDir, main));
    // The planner named the file: a link that leads out of the workspace is not shown.
    if (!file.startsWith(fs.realpathSync(wsDir) + path.sep) || fs.statSync(file).size > 5_000_000) return undefined;
    return findAnswer(main, fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}
