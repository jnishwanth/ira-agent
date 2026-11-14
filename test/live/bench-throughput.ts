/**
 * Realistic Splash throughput vs concurrency (precursor of `ira bench`).
 * The spike's "count 1..150" prompt is a best case for speculative decoding; this uses prose, code and
 * long-prompt (prefill-heavy) workloads, each stream with a DIFFERENT prompt (no prefix-cache sharing),
 * and measures per-stream TTFT and decode speed via SSE streaming.
 */
const BASE = 'http://127.0.0.1:8000';
const MODEL = 'unsloth/Qwen3.8-27B-GGUF:UD-Q6_K_M';

const TOPICS = ['B-trees', 'TCP congestion control', 'the Raft consensus algorithm', 'garbage collection in the JVM', 'Bloom filters', 'LSM trees'];
const prose = (i: number) => `Write a clear explanation of ${TOPICS[i % TOPICS.length]} for an engineer who has never seen it. About 250 words, no preamble.`;
const code = (i: number) => `Write a Python function implementing ${['an LRU cache', 'a trie with prefix search', 'a token-bucket rate limiter', 'binary search on a rotated array'][i % 4]} with a docstring and 3 asserts. Output only code.`;
const filler = (i: number) => Array.from({ length: 700 }, (_, k) => `Section ${i}.${k}: the quick brown fox ${k * 7 + i} jumps over lazy dog number ${k * 13 + i}; invoice ${k + i * 1000} remains unpaid.`).join('\n');
const longPrompt = (i: number) => `${filler(i)}\n\nQuestion: in one sentence, what kind of document is the text above?`;

interface Sample { tokens: number; ttftMs: number; decodeMs: number }

async function stream(prompt: string, maxTokens: number): Promise<Sample> {
  const t0 = Date.now();
  const r = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer local' },
    body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, stream: true, stream_options: { include_usage: true }, reasoning_effort: 'none', messages: [{ role: 'user', content: prompt }] }),
  });
  if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}: ${await r.text()}`);
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let first = 0;
  let tokens = 0;
  let chunks = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:') || line.includes('[DONE]')) continue;
      try {
        const j = JSON.parse(line.slice(5));
        if (j.usage?.completion_tokens) tokens = j.usage.completion_tokens;
        const d = j.choices?.[0]?.delta;
        if (d && (d.content || d.reasoning_content)) { chunks++; if (!first) first = Date.now(); }
      } catch { /* ignore */ }
    }
  }
  const end = Date.now();
  return { tokens: tokens || chunks, ttftMs: (first || end) - t0, decodeMs: end - (first || t0) };
}

async function bench(label: string, mk: (i: number) => string, maxTokens: number, ks = [1, 2, 3, 4]) {
  console.log(`\n${label}`);
  let base = 0;
  for (const k of ks) {
    const t0 = Date.now();
    const res = await Promise.all(Array.from({ length: k }, (_, i) => stream(mk(i + k * 10), maxTokens)));
    const wall = (Date.now() - t0) / 1000;
    const total = res.reduce((a, s) => a + s.tokens, 0);
    const agg = total / wall;
    const perStreamDecode = res.map((s) => (s.decodeMs > 0 ? s.tokens / (s.decodeMs / 1000) : 0));
    const avgDecode = perStreamDecode.reduce((a, b) => a + b, 0) / k;
    const ttft = res.reduce((a, s) => a + s.ttftMs, 0) / k / 1000;
    if (k === 1) base = agg;
    console.log(`  K=${k}: wall ${wall.toFixed(1)}s | ${total} tok | aggregate ${agg.toFixed(1)} tok/s (${(agg / base).toFixed(2)}x) | per-stream decode ${avgDecode.toFixed(1)} tok/s | avg TTFT ${ttft.toFixed(1)}s`);
  }
}

await bench('PROSE (~300 tok out)', prose, 300);
await bench('CODE (~300 tok out)', code, 300);
await bench('LONG PROMPT (~' + Math.round(longPrompt(0).length / 4 / 1000) + 'k tok in, ≤60 out): prefill-heavy', longPrompt, 60, [1, 2, 3]);
