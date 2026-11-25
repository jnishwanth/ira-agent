/**
 * Reading bash commands the way IRA needs to (the save hold, ira stats, the guard): which lines are commands and which
 * are heredoc bodies, and which files the commands write. Best-effort text analysis, not a shell parser: callers must
 * fail safe when it misses a form.
 */

/** A heredoc start on a command line: `<<EOF`, `<<-'EOF'`, `<<\EOF` (a word delimiter, so not `<<<` or a shift). */
export const HEREDOC = /<<-?\s*\\?(['"]?)([A-Za-z_]\w*)\1/;

export interface BashLine {
  /** The command line, with its heredoc operator (if any) replaced by a space. */
  line: string;
  /** The text of the heredoc this line starts, if it starts one. */
  body?: string;
}

/** The command lines of a bash command; each heredoc's body is attached to the line that starts it, never read as commands. */
export function bashLines(command: unknown): BashLine[] {
  const lines = (typeof command === 'string' ? command : '').split('\n');
  const out: BashLine[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = HEREDOC.exec(line);
    if (!m || line[m.index - 1] === '<') {
      out.push({ line });
      continue;
    }
    let end = lines.findIndex((l, j) => j > i && l.replace(/^\t+/, '').trim() === m[2]);
    if (end < 0) end = lines.length;
    out.push({ line: line.slice(0, m.index) + ' ' + line.slice(m.index + m[0].length), body: lines.slice(i + 1, end).join('\n') });
    i = end;
  }
  return out;
}

/** A shell word (quotes removed, `quoted` if any part was quoted) or an operator (`|`, `&&`, `;`, `>`, `2>>`, `>&2`, ...). */
export interface ShellToken {
  word?: string;
  op?: string;
}

const OP = /^(\d*>>?&\d*-?|\d*>>?\|?|&>>?|\d*<<<|\d*<>?|\|\||\||&&|;;?|&|\(|\))/;

/** Split one command line into words and operators, honoring quotes and backslashes (not a full shell grammar). */
export function lexLine(line: string): ShellToken[] {
  const out: ShellToken[] = [];
  let i = 0;
  while (i < line.length) {
    if (/\s/.test(line[i])) {
      i++;
      continue;
    }
    const op = OP.exec(line.slice(i));
    if (op && !(/^\d/.test(op[1]) && i > 0 && !/[\s;&|()]/.test(line[i - 1]))) {
      out.push({ op: op[1] });
      i += op[1].length;
      continue;
    }
    let word = '';
    while (i < line.length && !/[\s;&|<>()]/.test(line[i])) {
      const c = line[i];
      if (c === "'" || c === '"') {
        const end = line.indexOf(c, i + 1);
        const stop = end < 0 ? line.length : end;
        word += line.slice(i + 1, stop).replace(c === '"' ? /\\(["\\$`])/g : /$^/, '$1');
        i = stop + 1;
      } else if (c === '\\' && i + 1 < line.length) {
        word += line[i + 1];
        i += 2;
      } else {
        word += c;
        i++;
      }
    }
    out.push({ word });
  }
  return out;
}

/** Whether a redirect operator takes the next word (a file): `>`, `2>>`, `&>`, `<`, `<<<`; not `>&2` or `2>&1`. */
const takesWord = (op: string) => /[<>]/.test(op) && !/&\d*-?$/.test(op);

/** The words that start commands: the first word, and the first after `|`, `&&`, `||`, `;`, `&` or `(`. */
function commandStarts(toks: ShellToken[]): number[] {
  const starts: number[] = [];
  let expect = true;
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.op !== undefined) {
      if (/^(\|\||\||&&|;;?|&|\()$/.test(t.op)) expect = true;
      else if (takesWord(t.op)) k++; // a redirect's word is its file, not a command
      continue;
    }
    if (expect && !/^\w+=/.test(t.word!)) {
      starts.push(k);
      expect = false;
    }
  }
  return starts;
}

/** Files one command line writes: redirect targets (`> f`, `>> f`, `2> f`, `&> f`; not `>&2`) and `tee`'s file arguments. */
export function lineTargets(line: string): string[] {
  const toks = lexLine(line);
  const out: string[] = [];
  toks.forEach((t, k) => {
    if (t.op !== undefined && />/.test(t.op) && takesWord(t.op) && toks[k + 1]?.word !== undefined) out.push(toks[k + 1].word!);
  });
  for (const k of commandStarts(toks)) {
    if (toks[k].word !== 'tee') continue;
    for (let j = k + 1; j < toks.length && toks[j].word !== undefined; j++) if (!toks[j].word!.startsWith('-')) out.push(toks[j].word!);
  }
  return out;
}

/**
 * Files the command lines redirect output to or pass to `tee`, as written (quotes removed; variables and globs left as
 * they are for the caller to judge). Heredoc bodies are not read, and neither is anything inside quotes: `sed
 * '/<h1>/,/<\/h1>/p'` redirects nothing.
 */
export function writeTargets(command: unknown): string[] {
  return bashLines(command).flatMap(({ line }) => lineTargets(line));
}

/** Whether the command changes directory: relative targets then name a directory the text cannot tell. */
export function changesDirectory(command: unknown): boolean {
  return bashLines(command).some(({ line }) => {
    const toks = lexLine(line);
    return commandStarts(toks).some((k) => toks[k].word === 'cd' || toks[k].word === 'pushd');
  });
}
