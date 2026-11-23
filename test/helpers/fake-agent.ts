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
  /** An assistant message that ends with calls to `names` (run in parallel, like pi's default); each runs until `toolEnd()` or `turnEnd()`. */
  callTool(name: string | string[], output = 100) {
    const names = Array.isArray(name) ? name : [name];
    this.turn(output, { stopReason: 'toolUse', content: names.map((n) => ({ type: 'toolCall', id: `call-${n}`, name: n, arguments: {} })) });
    for (const n of names) this.emit({ type: 'tool_execution_start', toolName: n, toolCallId: `call-${n}` });
  }
  toolEnd(name: string) {
    this.emit({ type: 'tool_execution_end', toolName: name, toolCallId: `call-${name}`, isError: false });
  }
  turnEnd() {
    this.emit({ type: 'turn_end' });
  }
  async idle(ms: number) {
    const end = Date.now() + ms;
    while (!this.aborted && Date.now() < end) await sleep(2);
  }
}
