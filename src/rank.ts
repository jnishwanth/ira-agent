/**
 * Which of the workers' notes ("assumptions") are decisions made for the user, and which only report a missing page or how
 * the work was done? A run leaves a median of 18 and most are not decisions. Splash scores each note with one System One
 * `score` question: the model's own distribution over ordered answers, no text generated, ~0.5 s a note.
 *
 * Measured Dec 2 on 60 fresh notes labelled before any scoring (11 decisions): AUC .974; on 60 older ones (16): .919. Within
 * its own run, the top half held 9 of 11 and 13 of 13 of them (and about a third of the other notes). Splash's other
 * question types were within noise of it; two rerankers (3.3 GB of models) were at or below chance, because they score the
 * topic of a note, not its kind. The scores are not calibrated, so they order the notes and hide none: the report shows
 * the top half first (the user's choice).
 */
const QUESTION = 'How much does the result depend on a choice this note made for the person who asked for the work?';
const LEVELS = [
  'Not at all: it says how the work was done, or which page or tool was used.',
  'A little: it says some evidence is missing, unverified or weak, and the result says so.',
  'A lot: it picks one reading, value, scope or option where another was possible; choosing otherwise would change the result.',
];

/** A score per note, 0 to 2, in the notes' order. Throws on any failure: half a ranking would bury the notes without a score. */
export async function scoreNotes(serverUrl: string, model: string, notes: string[], signal?: AbortSignal, parallel = 4): Promise<number[]> {
  const scores: number[] = [];
  const failed = new AbortController();
  const stop = signal ? AbortSignal.any([signal, failed.signal]) : failed.signal;
  let next = 0;
  const lane = async () => {
    while (next < notes.length) {
      const i = next++;
      const res = await fetch(`${serverUrl}/v1/systemone`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, state: { 'note written by the worker': notes[i] }, questions: { q: { type: 'score', instructions: QUESTION, criteria: LEVELS } } }),
        signal: stop,
      });
      if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
      const score = ((await res.json()) as any)?.answers?.q?.score;
      if (typeof score !== 'number' || !Number.isFinite(score)) throw new Error('the answer has no score');
      scores[i] = score;
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(parallel, notes.length) }, lane));
  } finally {
    failed.abort(); // one lane's failure ends the others' requests
  }
  return scores;
}
