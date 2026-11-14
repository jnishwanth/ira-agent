/**
 * Does Splash's prefix cache make multi-turn agent sessions cheap? Measures TTFT for:
 *   A cold long prompt | B identical prompt again | C same prefix + new turn appended
 *   D after an unrelated long prompt ran in between (eviction?) | E two interleaved sessions growing turn by turn
 */
const BASE = 'http://127.0.0.1:8000';
const MODEL = 'unsloth/Qwen3.8-27B-GGUF:UD-Q6_K_M';

const filler = (tag: string, lines = 700) =>
  Array.from({ length: lines }, (_, k) => `Section ${tag}.${k}: the quick brown fox ${k * 7} jumps over lazy dog number ${k * 13}; invoice ${k + 1000} remains unpaid.`).join('\n');

type Msg = { role: 'system' | 'user' | 'assistant'; content: string };

async function ttft(messages: Msg[], maxTokens = 8): Promise<number> {
  const t0 = Date.now();
  const r = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer local' },
    body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, stream: true, reasoning_effort: 'none', messages }),
  });
  if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let first = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!first && /"(content|reasoning_content)":"[^"]/.test(dec.decode(value))) first = Date.now();
  }
  return ((first || Date.now()) - t0) / 1000;
}

const sys: Msg = { role: 'system', content: 'You are a terse assistant.' };
const P = `${filler('P')}\n\nIn one word, what is the text above about?`;
const Q = `${filler('Q')}\n\nIn one word, what is the text above about?`;
const fmt = (s: number) => `${s.toFixed(1)}s`;

console.log('single long conversation (~18k tokens):');
const A = await ttft([sys, { role: 'user', content: P }]);
console.log(`  A cold prompt                       TTFT ${fmt(A)}`);
const B = await ttft([sys, { role: 'user', content: P }]);
console.log(`  B identical prompt again            TTFT ${fmt(B)}   (cache hit if << A)`);
const C = await ttft([sys, { role: 'user', content: P }, { role: 'assistant', content: 'Invoices.' }, { role: 'user', content: 'Now say "ok" and nothing else.' }]);
console.log(`  C same prefix + new turn appended   TTFT ${fmt(C)}   (what every agent turn does)`);
await ttft([sys, { role: 'user', content: Q }]);
const D = await ttft([sys, { role: 'user', content: P }]);
console.log(`  D P again after unrelated Q ran     TTFT ${fmt(D)}   (cache survives another long session?)`);

console.log('\ntwo interleaved sessions, each growing by ~1.5k tokens per turn (6 turns, round-robin):');
const sessions = [{ tag: 'S1', msgs: [sys, { role: 'user' as const, content: filler('S1', 150) }] }, { tag: 'S2', msgs: [sys, { role: 'user' as const, content: filler('S2', 150) }] }];
for (let turn = 1; turn <= 6; turn++) {
  const row: string[] = [];
  for (const s of sessions) {
    const t = await ttft(s.msgs);
    row.push(`${s.tag} ${fmt(t)}`);
    s.msgs.push({ role: 'assistant', content: 'noted.' }, { role: 'user', content: filler(`${s.tag}t${turn}`, 40) });
  }
  const ctx = Math.round(sessions[0].msgs.reduce((a, m) => a + m.content.length, 0) / 4 / 100) / 10;
  console.log(`  turn ${turn} (ctx ≈ ${ctx}k tok): ${row.join(' | ')}`);
}
