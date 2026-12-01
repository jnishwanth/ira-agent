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
const count = (s: string) => s.split(/\s+/).filter(Boolean).length;

/** Paragraphs, list items, table rows, headings and fenced code, each with its continuation lines and the blank lines after it. */
function blocks(text: string): string[] {
  const out: string[][] = [];
  let fence: string | undefined;
  let gap = true;
  for (const l of text.split('\n')) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(l)?.[1];
    const inside = fence !== undefined;
    if (fence === undefined) fence = mark;
    else if (mark?.startsWith(fence)) fence = undefined;
    const starts = !inside && l.trim() && (gap || mark || /^\s*([-*+]|\d+[.)])\s|^\s*\||^#{1,6}\s/.test(l));
    if (starts || !out.length) out.push([l]);
    else out.at(-1)!.push(l);
    gap = !inside && !l.trim();
  }
  return out.map((b) => b.join('\n'));
}

/** The first `n` words of a block, at the end of a sentence if there is one in the second half of them. */
function sentences(block: string, n: number): string {
  const head = block.split(/(\s+)/).slice(0, 2 * n - 1).join('');
  const ends = [...head.matchAll(/[.!?][)\]"'*_`]*(?=\s|$)/g)].map((m) => m.index! + m[0].length);
  const at = ends.at(-1);
  return at && at > head.length / 2 ? head.slice(0, at) : `${head} …`;
}

/**
 * The text's first blocks, up to MAX_WORDS. Whole ones: half a list item or table row reads as a different claim, also when
 * it is hard-wrapped ("- Use X in production" / "only under 10 rps"). Only a block far over the limit is cut inside.
 */
function start(text: string): string {
  const out: string[] = [];
  let n = 0;
  for (const b of blocks(text)) {
    const k = count(b);
    if (n + k > MAX_WORDS && n >= MIN_WORDS) break;
    if (n + k > 1.5 * MAX_WORDS) {
      out.push(sentences(b, MAX_WORDS - n));
      break;
    }
    out.push(b);
    n += k;
  }
  // Not ending on the heading or lead-in of what was cut ("Do in this order:").
  while (out.length > 1 && /^\s*$|:\**\s*$|^\s*#{1,6}\s[^\n]*\s*$/.test(out.at(-1)!)) out.pop();
  return out.join('\n').trim();
}

// A section that is the summary, not one that only mentions one ("Summary of sources", "Summary table").
const IS_SUMMARY = /^[\W\d]*((executive |short )?summary|tl;?dr|bottom line|(the |short )?answer|key (findings|takeaways)|verdict)\b(?! (of|table)\b)/i;
const NOT_AN_ANSWER = /\b(reading|resources|links|sources|references|bibliography)\b/i;

export function findAnswer(file: string, text: string): Answer {
  const { heads, top } = headings(text);
  // "# Report: recommendations for X" names the document; it is not its summary.
  const title = heads[0]?.level === 1 && heads.filter((h) => h.level === 1).length === 1 ? heads[0] : undefined;
  // Not deeper than the document's main sections: "### Recommendation" of one of its parts is not the answer.
  const sections = heads.filter((h) => h !== title && h.level <= (top ?? 6));
  const named = sections.filter((h) => SUMMARY.test(h.title) && !NOT_AN_ANSWER.test(h.title));
  // Best first: the summary itself, then recommendations and conclusions, and "Overview" (often only what the document
  // covers) when nothing better is there.
  const rank = (h: (typeof heads)[number]) => (IS_SUMMARY.test(h.title) ? 0 : SUMMARY.test(h.title.replace(/\boverview\b/gi, '')) ? 1 : 2);
  // "# Appendix" beside the title makes level 1 the main one and would hide "## Executive summary": one level further down,
  // if just one section there is a summary (one per part is not the document's).
  const deeper = heads.filter((h) => h.level === (top ?? 6) + 1 && IS_SUMMARY.test(h.title));
  for (const h of [...[0, 1, 2].flatMap((r) => named.filter((x) => rank(x) === r)), ...(deeper.length === 1 ? deeper : [])]) {
    const raw = text.slice(h.end, heads.find((x) => x.at > h.at && x.level <= h.level)?.at ?? text.length);
    const body = raw.trim().replace(/(^|\n)\s*(-{3,}|\*{3,}|_{3,})$/, '').trim(); // a rule before the next section is not part of it
    if (!body) continue;
    const words = count(body);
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
