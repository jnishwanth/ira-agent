/**
 * Reading bash commands the way IRA needs to (the guard, the save hold, ira stats): which text is commands and which
 * is heredoc bodies, and which files the commands write. One pass over the whole command, so quotes, escapes and
 * comments work across lines. Best-effort text analysis, not a shell: callers must fail safe when it misses a form.
 *
 * Known limits (four review rounds, Nov 25; Seatbelt is the hard boundary for anything missed): `eval` and strings run
 * by `bash -c`/`sh -c` are not read as commands; a cd anywhere in the command makes relative targets unknown (failing
 * open); `case` arms and `$(...)` nesting are lexed only as far as their parens and quotes go.
 */

/** A word (quotes removed), an operator (`|`, `&&`, `;`, `>`, `2>>`, `>&2`, a newline as `\n`), or a heredoc. */
export interface ShellToken {
  word?: string;
  /** Command substitutions in backticks inside the word: commands, read like `$(...)`. */
  subs?: string[];
  op?: string;
  /** A heredoc (`op` is `<<` or `<<-`): its delimiter and the text it feeds the command. */
  heredoc?: { delim: string; body: string };
}

const OP = /^(\d*>>?&\d*-?|\d*>>?\|?|&>>?|\d*<<<|\d*<>?|\|\||\||&&|;;?|&|\(|\))/;
const SEPARATOR = /^(\n|\|\||\||&&|;;?|&|\()$/;
/** Words after which the next word is still the command: `then cd x`, `{ cd x; }`, `env A=1 tee f`, `xargs tee f`. */
const PREFIX = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '{', '!', 'time', 'command', 'builtin', 'exec', 'env', 'nice', 'nohup', 'xargs', 'stdbuf']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
const base = (w: string) => w.replace(/^.*\//, '');

/** Split a bash command into tokens. Heredoc bodies are attached to their `<<` token, never read as commands. */
export function lexBash(command: unknown): ShellToken[] {
  const s = typeof command === 'string' ? command : '';
  const out: ShellToken[] = [];
  const pending: ShellToken[] = []; // heredocs whose bodies start after the next unquoted newline
  let i = 0;

  /** Just past the paren that closes the one at `at`, or -1 when it never closes. */
  const closeParen = (at: number): number => {
    let depth = 0;
    for (let j = at; j < s.length; j++) {
      if (s[j] === '(') depth++;
      else if (s[j] === ')' && --depth === 0) return j + 1;
    }
    return -1;
  };
  let subs: string[] = [];

  const readWord = (): string => {
    let w = '';
    while (i < s.length && !/[\s;&|<>()]/.test(s[i])) {
      const c = s[i];
      if (c === '$' && s[i + 1] === "'") {
        i += 2; // ANSI-C quoting: backslash escapes, so $'\'' is one quote character
        while (i < s.length && s[i] !== "'") {
          if (s[i] === '\\' && i + 1 < s.length) i++;
          w += s[i++];
        }
        i++;
      } else if (c === '`') {
        const e = s.indexOf('`', i + 1); // a command substitution: its text is commands, kept for the caller to read
        const stop = e < 0 ? s.length : e;
        subs.push(s.slice(i + 1, stop));
        w += s.slice(i + 1, stop);
        i = stop + 1;
      } else if (c === "'") {
        const e = s.indexOf("'", i + 1);
        const stop = e < 0 ? s.length : e;
        w += s.slice(i + 1, stop);
        i = stop + 1;
      } else if (c === '"') {
        i++;
        while (i < s.length && s[i] !== '"') {
          if (s[i] === '\\' && i + 1 < s.length) {
            const n = s[i + 1];
            w += n === '\n' ? '' : /["\\$`]/.test(n) ? n : '\\' + n;
            i += 2;
          } else w += s[i++];
        }
        i++;
      } else if (c === '\\' && i + 1 < s.length) {
        if (s[i + 1] !== '\n') w += s[i + 1];
        i += 2;
      } else {
        w += c;
        i++;
      }
    }
    return w;
  };

  while (i < s.length) {
    const c = s[i];
    if (c === '\n') {
      out.push({ op: '\n' });
      i++;
      for (const h of pending) {
        const lines: string[] = [];
        while (i < s.length) {
          const nl = s.indexOf('\n', i);
          const line = s.slice(i, nl < 0 ? s.length : nl);
          i = nl < 0 ? s.length : nl + 1;
          if ((h.op === '<<-' ? line.replace(/^\t+/, '') : line).trim() === h.heredoc!.delim) break;
          lines.push(line);
        }
        h.heredoc!.body = lines.join('\n');
      }
      pending.length = 0;
      continue;
    }
    if (c === '\\' && s[i + 1] === '\n') {
      i += 2; // a line continuation
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '#' && (i === 0 || /[\s;&|()]/.test(s[i - 1]))) {
      const nl = s.indexOf('\n', i); // a comment: up to the newline, which still ends the line
      i = nl < 0 ? s.length : nl;
      continue;
    }
    // Arithmetic, `(( x << y ))` or after the `$` of `$((x<<y))`: no redirect, no heredoc. Only when it closes with `))`:
    // `((cd a && make) > log)` is two subshells, and an unclosed `((` hides nothing.
    const end = s.startsWith('((', i) ? closeParen(i) : -1;
    if (end > 0 && closeParen(i + 1) === end - 1) {
      out.push({ word: s.slice(i, end) });
      i = end;
      continue;
    }
    if (s.startsWith('<<', i) && s[i + 2] !== '<') {
      const op = s[i + 2] === '-' ? '<<-' : '<<';
      i += op.length;
      while (s[i] === ' ' || s[i] === '\t') i++;
      const delim = readWord();
      if (/^[A-Za-z_][\w.-]*$/.test(delim)) {
        const tok: ShellToken = { op, heredoc: { delim, body: '' } };
        out.push(tok);
        pending.push(tok);
      } else {
        out.push({ op: '<<' }, { word: delim }); // `1 << 3`: a shift, not a heredoc
      }
      continue;
    }
    const op = OP.exec(s.slice(i));
    if (op) {
      out.push({ op: op[1] });
      i += op[1].length;
      continue;
    }
    subs = [];
    const word = readWord();
    out.push(subs.length ? { word, subs } : { word });
  }
  return out;
}

/** Whether a redirect operator takes the next word (a file): `>`, `2>>`, `&>`, `<`, `<<<`; not `>&2` or `2>&1`. */
const takesWord = (t: ShellToken) => !t.heredoc && t.op !== undefined && /[<>]/.test(t.op) && !/&\d*-?$/.test(t.op);

/** Indexes of the words that start commands: the first word, and the first after a separator, a prefix or an assignment. */
function commandStarts(toks: ShellToken[]): number[] {
  const starts: number[] = [];
  let expect = true;
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.op !== undefined) {
      if (SEPARATOR.test(t.op)) expect = true;
      else if (takesWord(t)) k++; // a redirect's word is its file, not a command
      continue;
    }
    if (!expect) continue;
    if (PREFIX.has(t.word!) || /^\w+=/.test(t.word!)) continue;
    starts.push(k);
    expect = false;
  }
  return starts;
}

/** The command a token belongs to: the start of its segment (back to the last separator), or -1. */
function commandOf(toks: ShellToken[], k: number, starts: number[]): number {
  let start = -1;
  for (const s of starts) if (s <= k) start = s;
  for (let j = k; j > start; j--) if (toks[j].op !== undefined && SEPARATOR.test(toks[j].op!)) return -1;
  return start;
}

function targetsOf(toks: ShellToken[], intoShells = true): string[] {
  const out: string[] = [];
  const starts = commandStarts(toks);
  toks.forEach((t, k) => {
    const next = toks[k + 1]?.word;
    if (t.op === undefined || next === undefined) return;
    if (/>/.test(t.op) && takesWord(t)) out.push(next);
    else if (/^>>?&$/.test(t.op) && !/^(\d+|-)$/.test(next)) out.push(next); // csh-style `>& file`
  });
  for (const k of starts) {
    if (base(toks[k].word!) !== 'tee') continue;
    for (let j = k + 1; j < toks.length && toks[j].word !== undefined; j++) if (!toks[j].word!.startsWith('-')) out.push(toks[j].word!);
  }
  // A heredoc fed to a shell is commands too, and so is a command substitution in backticks.
  if (intoShells) for (const body of shellBodies(toks, starts)) out.push(...writeTargets(body));
  for (const t of toks) for (const sub of t.subs ?? []) out.push(...writeTargets(sub));
  return out;
}

/** The bodies of the heredocs fed to a shell (`bash <<EOF`): commands, not text. */
function shellBodies(toks: ShellToken[], starts = commandStarts(toks)): string[] {
  return toks.flatMap((t, k) => {
    const cmd = t.heredoc ? commandOf(toks, k, starts) : -1;
    return cmd >= 0 && SHELLS.has(base(toks[cmd].word!)) ? [t.heredoc!.body] : [];
  });
}

/**
 * Files the command writes: redirect targets (`> f`, `>> f`, `2> f`, `&> f`, `>& f`; not `>&2`) and `tee`'s files, as
 * written (quotes removed; variables and globs left for the caller to judge), including in a heredoc fed to a shell.
 * Quoted text, comments and heredoc bodies are not commands: `sed '/<h1>/,/<\/h1>/p'` redirects nothing.
 */
export function writeTargets(command: unknown): string[] {
  return targetsOf(lexBash(command));
}

/** Whether the command may change directory (a `cd`/`pushd` word anywhere in its own text, failing open, or in a heredoc
 * fed to a shell): relative targets then name a directory the text cannot tell. A heredoc fed to cat is text: a "cd src"
 * line in notes does not count. */
export function changesDirectory(command: unknown): boolean {
  const toks = lexBash(command);
  return toks.some((t) => t.word === 'cd' || t.word === 'pushd' || (t.subs ?? []).some(changesDirectory)) || shellBodies(toks).some(changesDirectory);
}

/**
 * The file writes a bash command carries in heredocs: a heredoc on a line that redirects to a file or `tee`s one
 * ('file': cat > notes/a.md << 'EOF', cat >> "REPORT.md" <<EOF, mkdir -p d && cat > d/x <<EOF), or one fed as the
 * script to python/node whose body opens a file for writing ('script'). Inkling-2-mini writes every file this way (the
 * Nov 25 comparison: 11-17k-char notes, REPORT.md in ~10k sections with `cat >>`), so for the save hold and ira stats
 * such a call is a save like write/edit. `/dev/null` and other devices are not files.
 */
export function bashWrites(command: unknown): Array<{ kind: 'file' | 'script'; body: string }> {
  const toks = lexBash(command);
  const starts = commandStarts(toks);
  const out: Array<{ kind: 'file' | 'script'; body: string }> = [];
  let lineStart = 0;
  toks.forEach((t, k) => {
    if (t.op === '\n') lineStart = k + 1;
    if (!t.heredoc) return;
    let lineEnd = toks.findIndex((x, j) => j > k && x.op === '\n');
    if (lineEnd < 0) lineEnd = toks.length;
    const toFile = targetsOf(toks.slice(lineStart, lineEnd), false).some((f) => !f.startsWith('/dev/')); // a script fed to bash is not a file write
    const cmd = commandOf(toks, k, starts);
    const args = cmd < 0 ? [] : toks.slice(cmd + 1, k).filter((x) => x.word !== undefined).map((x) => x.word!);
    const asScript = cmd >= 0 && /^(python3?|node)$/.test(base(toks[cmd].word!)) && args.every((a) => a === '-' || a.startsWith('-'));
    const writes = /,\s*['"][wa]b?\+?['"]|write_(text|bytes)\(|(write|append)File(Sync)?\(/.test(t.heredoc.body);
    if (toFile) out.push({ kind: 'file', body: t.heredoc.body });
    else if (asScript && writes) out.push({ kind: 'script', body: t.heredoc.body });
  });
  // A script fed to a shell is not a write itself, but the heredoc writes inside it are (`bash <<'OUTER'` running
  // `cat > REPORT.md <<'EOF'`).
  for (const body of shellBodies(toks, starts)) out.push(...bashWrites(body));
  return out;
}

/** The text a bash command's heredoc writes put in files (for ira stats), or undefined if it has none. */
export function heredocBody(command: unknown): string | undefined {
  const files = bashWrites(command).filter((w) => w.kind === 'file');
  return files.length ? files.map((w) => w.body).join('\n') : undefined;
}

/**
 * The URLs a command downloads with curl or wget as direct arguments, and whether it saves them to a file (`-o f`,
 * `-O`, wget's default). Not a status check (`-I`/`--head`, `-o /dev/null`, `-w '%{http_code}'`): that opens no page.
 * URLs passed through a variable (`for u in ...; curl "$u"`) are not seen. The Nov 25 L1 run's planner told every worker
 * to "OPEN each page with the shell" (`curl -sL <URL> | sed ...`): 118 curl reads, which the opened-page count missed.
 */
export function fetchedUrls(command: unknown): { urls: string[]; toFile: boolean } {
  const toks = lexBash(command);
  const urls: string[] = [];
  let toFile = false;
  for (const k of commandStarts(toks)) {
    const name = base(toks[k].word!);
    if (name !== 'curl' && name !== 'wget') continue;
    const args: string[] = [];
    for (let j = k + 1; j < toks.length && !(toks[j].op !== undefined && SEPARATOR.test(toks[j].op!)); j++) if (toks[j].word !== undefined) args.push(toks[j].word!);
    const flag = (re: RegExp) => args.some((a) => re.test(a));
    const out = args.findIndex((a) => a === '-o' || a === '--output' || a === '-O' || a === '--output-document');
    const outTarget = out >= 0 ? args[out + 1] : undefined;
    if (flag(/^(-I|--head|--spider|-\w*I\w*)$/) || flag(/^-w$|^--write-out$/) || outTarget === '/dev/null') continue;
    if (name === 'wget' || out >= 0 || flag(/^-\w*O\w*$|^--remote-name$/)) toFile = true;
    for (const a of args) if (/^https?:\/\/[^\s$`]+$/.test(a)) urls.push(a);
  }
  return { urls, toFile };
}
