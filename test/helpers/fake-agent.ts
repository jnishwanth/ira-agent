import type { AgentLike } from '../../src/agent/run-agent.js';

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class FakeAgent implements AgentLike {
  listeners = new Set<(e: any) => void>();
  prompts: string[] = [];
  steers: string[] = [];
  aborts = 0;
  aborted = false;
  constructor(private script: (text: string, a: FakeAgent) => Promise<void>) {}
  emit(e: any) {
    for (const l of [...this.listeners]) l(e);
  }
  async prompt(text: string) {
    this.prompts.push(text);
    this.aborted = false;
    await this.script(text, this);
  }
  async steer(t: string) {
    this.steers.push(t);
  }
  async abort() {
    this.aborts++;
    this.aborted = true;
  }
  subscribe(l: (e: any) => void) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  dispose() {}
  // helpers for scripts
  turn(output = 100, extra: Record<string, unknown> = {}) {
    this.emit({ type: 'message_end', message: { role: 'assistant', usage: { input: 10, output }, stopReason: 'stop', ...extra } });
  }
  tool() {
    this.emit({ type: 'tool_execution_start', toolName: 'bash' });
  }
  async idle(ms: number) {
    const end = Date.now() + ms;
    while (!this.aborted && Date.now() < end) await sleep(2);
  }
}
