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
  /** The stream shows the model starting to generate a call to `name` (e.g. a big `write`). */
  startToolCall(name = 'write') {
    this.emit({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, partial: { content: [{ type: 'toolCall', name }] } } });
  }
  /** An assistant message that ends with a call to `name`; its tool runs until `turnEnd()`. */
  callTool(name: string, output = 100) {
    this.turn(output, { stopReason: 'toolUse', content: [{ type: 'toolCall', name, arguments: {} }] });
    this.emit({ type: 'tool_execution_start', toolName: name });
  }
  turnEnd() {
    this.emit({ type: 'turn_end' });
  }
  async idle(ms: number) {
    const end = Date.now() + ms;
    while (!this.aborted && Date.now() < end) await sleep(2);
  }
}
