import { atomicWriteJson, readJson } from './fsutil.js';
import { queryOutcomes, searchAnswered, searchTotal, SEARCH_STATES, type SearchCheck, type SearchCounts } from './websearch.js';

/**
 * What the run actually looked at on the web. Research quality is mostly evidence depth, and a model's
 * own claim of having "researched" something is not evidence: this is counted from the tool events.
 */
export interface EvidenceState {
  /** Search queries that came back, answered or not (see `search`). */
  searches: number;
  fetches: number;
  /** Distinct normalised URLs opened with web_fetch. */
  fetched: string[];
  /** Of those, the ones that never returned content (error, 404, blocked or empty), when the tool reports page status. */
  failed?: string[];
  byTask: Record<string, { searches: number; fetches: number }>;
  /** How those queries turned out; `failing`: failures in a row since search last answered, the daemon's own check included. */
  search?: SearchCounts & { failing: number; error?: string };
}

export const normUrl = (u: string): string => u.trim().replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();

export class Evidence {
  private state: EvidenceState;
  private fetchedSet: Set<string>;
  private failedSet: Set<string>;
  private readSet = new Set<string>();

  constructor(private file?: string) {
    this.state = (file && readJson<EvidenceState>(file)) || { searches: 0, fetches: 0, fetched: [], failed: [], byTask: {} };
    this.state.failed ??= [];
    this.fetchedSet = new Set(this.state.fetched);
    this.failedSet = new Set(this.state.failed);
  }

  private get search(): NonNullable<EvidenceState['search']> {
    return (this.state.search ??= { ...(Object.fromEntries(SEARCH_STATES.map((k) => [k, 0])) as SearchCounts), failing: 0 });
  }
  private task(id: string) {
    return (this.state.byTask[id] ??= { searches: 0, fetches: 0 });
  }
  private save() {
    if (this.file) atomicWriteJson(this.file, this.state);
  }

  /**
   * Feed every agent event of a task session. Searches are counted when they come back, by how each query turned out: counted
   * as they were sent, 632 queries that all failed read as evidence (Nov 25-26). Page opens are counted when they start; a
   * web_fetch result that reports per-page status (`details.pages`) marks pages that never returned content. Link listings
   * (`links: true`) are navigation, not reading, and are not counted.
   * Returns `down` when search stops answering and `up` when it answers again.
   */
  observe(taskId: string, e: any): 'down' | 'up' | undefined {
    const name = e?.toolName ?? e?.name;
    if (e?.type === 'tool_execution_end' && name === 'web_search') return this.observeSearch(taskId, e.result);
    if (e?.type === 'tool_execution_end' && name === 'web_fetch') this.observeResult(e.result?.details);
    if (e?.type !== 'tool_execution_start' || name !== 'web_fetch') return undefined;
    const args = e.args ?? e.arguments ?? {};
    if (args.links === true) return undefined;
    const t = this.task(taskId);
    const urls: string[] = Array.isArray(args.urls) ? args.urls : args.url ? [args.url] : [];
    for (const u of urls) {
      if (typeof u !== 'string' || !u) continue;
      this.state.fetches++;
      t.fetches++;
      const k = normUrl(u);
      if (!this.fetchedSet.has(k)) {
        this.fetchedSet.add(k);
        this.state.fetched.push(k);
      }
    }
    this.save();
    return undefined;
  }

  private observeSearch(taskId: string, result: any): 'down' | 'up' | undefined {
    const text = (Array.isArray(result?.content) ? result.content : []).map((c: any) => (c?.type === 'text' ? c.text : '')).join('');
    const outcomes = queryOutcomes(result?.details, text);
    if (outcomes.length === 0) return undefined;
    const s = this.search;
    const before = s.failing;
    for (const q of outcomes) {
      s[q.state]++;
      if (q.state === 'failed') {
        s.failing++;
        if (q.error) s.error = q.error;
      } else s.failing = 0; // rate-limited engines and empty results still mean that search answers
    }
    this.state.searches += outcomes.length;
    this.task(taskId).searches += outcomes.length;
    this.save();
    return before === 0 && s.failing > 0 ? 'down' : before > 0 && s.failing === 0 ? 'up' : undefined;
  }

  /** The daemon's own check when it starts: the first planner call and the first workers should already know. */
  noteCheck(check: SearchCheck): void {
    if (check.state === 'unknown') return;
    const s = this.search;
    s.failing = check.state === 'failed' ? s.failing + 1 : 0;
    if (check.state === 'failed' && check.detail) s.error = check.detail;
    this.save();
  }

  private observeResult(details: any): void {
    if (!details || details.links === true || !Array.isArray(details.pages)) return;
    let changed = false;
    for (const p of details.pages) {
      if (typeof p?.url !== 'string') continue;
      const k = normUrl(p.url);
      if (p.status === 'ok') {
        this.readSet.add(k);
        if (this.failedSet.delete(k)) changed = true; // a retry that worked
      } else if (!this.readSet.has(k) && !this.failedSet.has(k)) {
        this.failedSet.add(k);
        changed = true;
      }
    }
    if (changed) {
      this.state.failed = [...this.failedSet];
      this.save();
    }
  }

  get snapshot(): Readonly<EvidenceState> {
    return this.state;
  }
  /** Distinct pages opened that returned content (failures are subtracted when the tool reports them). */
  get distinctPages(): number {
    return this.state.fetched.length - this.failedSet.size;
  }
  hasFetched(url: string): boolean {
    return this.fetchedSet.has(normUrl(url));
  }

  /** One line for prompts and reports; empty when the run never touched the web. */
  line(): string {
    const s = this.state;
    if (s.searches === 0 && s.fetches === 0) return '';
    const failed = this.failedSet.size;
    const q = s.search;
    const unanswered = q ? searchTotal(q) - searchAnswered(q) : 0;
    const limited = q ? q.limited + q['not-sent'] : 0;
    const how = q && unanswered ? ` (${[`${searchAnswered(q)} answered`, q.failed ? `${q.failed} failed` : '', limited ? `${limited} rate-limited` : ''].filter(Boolean).join(', ')})` : '';
    return `Web evidence so far: ${s.searches} search quer${s.searches === 1 ? 'y' : 'ies'}${how}, ${s.fetches} page opens (${this.distinctPages} distinct pages actually read${failed ? `; ${failed} more failed, were blocked or came back empty` : ''}).`;
  }

  /** For prompts: search is not answering right now, and why. Empty again as soon as a query is answered. */
  searchTrouble(): string | undefined {
    const s = this.state.search;
    if (!s?.failing) return undefined;
    return `Web search is not working right now (${s.failing === 1 ? 'the last attempt' : `the last ${s.failing} attempts`} failed: ${s.error ?? 'no answer'}).`;
  }
}
