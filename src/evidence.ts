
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
  /** Of those, the ones that never returned content (error, 404, blocked or empty), when the tool reports page status. */
  failed?: string[];
  byTask: Record<string, { searches: number; fetches: number }>;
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

  /**
   * Feed every agent event of a task session. Web tool starts are counted; a web_fetch result that reports
   * per-page status (`details.pages`) marks pages that never returned content. Link listings (`links: true`)
   * are navigation, not reading, and are not counted.
   */
  observe(taskId: string, e: any): void {
    if (e?.type === 'tool_execution_end' && (e.toolName ?? e.name) === 'web_fetch') return this.observeResult(e.result?.details);
    if (e?.type !== 'tool_execution_start') return;
    const name = e.toolName ?? e.name;
    if (name !== 'web_search' && name !== 'web_fetch') return;
    const args = e.args ?? e.arguments ?? {};
    if (name === 'web_fetch' && args.links === true) return;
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
      if (this.file) atomicWriteJson(this.file, this.state);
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
    return `Web evidence so far: ${s.searches} search quer${s.searches === 1 ? 'y' : 'ies'}, ${s.fetches} page opens (${this.distinctPages} distinct pages actually read${failed ? `; ${failed} more failed, were blocked or came back empty` : ''}).`;
  }
}

