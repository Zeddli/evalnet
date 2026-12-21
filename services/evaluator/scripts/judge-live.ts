/**
 * Judge one fixture case with the configured backend (live model calls).
 *   EVALNET_MODEL_BACKEND=antigravity pnpm -C services/evaluator exec tsx scripts/judge-live.ts fixtures/judge/<case> [samples]
 * Prints the IF-5 output and whether it matches expected.json.
 */
import { loadCase } from '../src/cases.js';
import { judge } from '../src/judge/judge.js';
import { createAdapterFromEnv } from '../src/adapters/codebuddy.js';

const [dir, samplesArg] = process.argv.slice(2);
if (!dir) throw new Error('usage: judge-live.ts <case-dir> [samples]');
const c = await loadCase(dir);
const model = createAdapterFromEnv();
if (!model) throw new Error('no adapter for this backend');
const t0 = Date.now();
const out = await judge(c.brief, c.deliverable, { case_id: '1', model, now: Math.floor(Date.now() / 1000) } as never, {
  llmSamples: Number(samplesArg ?? 1),
});
const got = out.per_criterion.map((p) => ({ id: p.id, pass: p.pass }));
console.log(JSON.stringify({ model: `${model.family}/${model.id}`, seconds: (Date.now() - t0) / 1000, vote: out.vote, per_criterion: out.per_criterion }, null, 1));
console.log('matches expected:', out.vote === c.expected.vote && JSON.stringify(got) === JSON.stringify(c.expected.per_criterion));
