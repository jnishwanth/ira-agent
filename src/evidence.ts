
import { atomicWriteJson, readJson } from './fsutil.js';

/**
 * What the run actually looked at on the web. Research quality is mostly evidence depth, and a model's
 * own claim of having "researched" something is not evidence: this is counted from the tool events.
 */
export interface EvidenceState {
  searches: number;
  fetches: number;
  /** Distinct normalised URLs opened with web_fetch. */
  fetched: string[];
  byTask: Record<string, { searches: number; fetches: number }>;
}

export const normUrl = (u: string): string => u.trim().replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();

export class Evidence {
  private state: EvidenceState;
  private fetchedSet: Set<string>;

  constructor(private file?: string) {
    this.state = (file && readJson<EvidenceState>(file)) || { searches: 0, fetches: 0, fetched: [], byTask: {} };
    this.fetchedSet = new Set(this.state.fetched);
  }

  /** Feed every agent event of a task session; only web tool starts count. */
  observe(taskId: string, e: any): void {
    if (e?.type !== 'tool_execution_start') return;
    const name = e.toolName ?? e.name;
    if (name !== 'web_search' && name !== 'web_fetch') return;
    const args = e.args ?? e.arguments ?? {};
    const t = (this.state.byTask[taskId] ??= { searches: 0, fetches: 0 });
    if (name === 'web_search') {
      const n = Array.isArray(args.queries) ? args.queries.length : args.query ? 1 : 1;
      this.state.searches += n;
      t.searches += n;
    } else {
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
    }
    if (this.file) atomicWriteJson(this.file, this.state);
  }

  get snapshot(): Readonly<EvidenceState> {
    return this.state;
  }
  get distinctPages(): number {
    return this.state.fetched.length;
  }
  hasFetched(url: string): boolean {
    return this.fetchedSet.has(normUrl(url));
  }

  /** One line for prompts and reports; empty when the run never touched the web. */
  line(): string {
    const s = this.state;
    if (s.searches === 0 && s.fetches === 0) return '';
    return `Web evidence so far: ${s.searches} search quer${s.searches === 1 ? 'y' : 'ies'}, ${s.fetches} page opens (${s.fetched.length} distinct pages actually read).`;
  }
}

