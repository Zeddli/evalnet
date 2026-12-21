/**
 * Record live judge-model responses for the golden cases.
 *
 * Usage: pnpm record [--family=anthropic|openai|gemini|deepseek]
 * Picks the first family with an API key in the environment unless one is given.
 * Writes fixtures/judge/recordings/<case>.json keyed by sha256(system+"\n\x00\n"+user).
 */
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AnthropicAdapter } from '../src/adapters/anthropic.js';
import { DeepseekAdapter } from '../src/adapters/deepseek.js';
import { GeminiAdapter } from '../src/adapters/gemini.js';
import { OpenAIAdapter } from '../src/adapters/openai.js';
import type { ModelAdapter } from '../src/adapters/types.js';
import { loadCase } from '../src/cases.js';
import { buildLlmPrompt, deliverableFenceTag, deliverableTextForPrompt } from '../src/judge/prompt.js';
import type { Recording } from '../src/adapters/replay.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, '..', 'fixtures', 'judge');
const RECORDINGS = join(FIXTURES, 'recordings');

const FAMILIES = ['anthropic', 'openai', 'gemini', 'deepseek'] as const;
type Family = (typeof FAMILIES)[number];

const ENV_KEYS: Record<Family, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
};

function makeAdapter(family: Family): ModelAdapter {
  switch (family) {
    case 'anthropic':
      return new AnthropicAdapter();
    case 'openai':
      return new OpenAIAdapter();
    case 'gemini':
      return new GeminiAdapter();
    case 'deepseek':
      return new DeepseekAdapter();
  }
}

function pickFamily(arg: string | undefined): Family | null {
  if (arg !== undefined) {
    if (!FAMILIES.includes(arg as Family)) throw new Error(`unknown family ${arg}`);
    return process.env[ENV_KEYS[arg as Family]] ? (arg as Family) : null;
  }
  for (const f of FAMILIES) {
    if (process.env[ENV_KEYS[f]]) return f;
  }
  return null;
}

const familyArg = process.argv.find((a) => a.startsWith('--family='))?.slice('--family='.length);
const family = pickFamily(familyArg);
if (family === null) {
  const wanted = familyArg ?? '(auto)';
  console.error(
    `no API key available for family ${wanted}. Set one of ${Object.values(ENV_KEYS).join(', ')} and retry.`,
  );
  process.exit(familyArg ? 1 : 0);
}

const adapter = makeAdapter(family);
await mkdir(RECORDINGS, { recursive: true });

const caseDirs = (await readdir(FIXTURES, { withFileTypes: true }))
  .filter((e) => e.isDirectory() && e.name.startsWith('case-'))
  .map((e) => join(FIXTURES, e.name))
  .sort();

for (const dir of caseDirs) {
  const c = await loadCase(dir);
  const recordings: Recording[] = [];
  for (const criterion of c.brief.criteria.filter((x) => x.check === 'llm')) {
    const { text, truncatedNote } = deliverableTextForPrompt(c.deliverable.bytes);
    const prompt = buildLlmPrompt(criterion, text, deliverableFenceTag(c.deliverable.bytes));
    if (truncatedNote) console.warn(`[${c.name}/${criterion.id}] deliverable truncated`);
    const response = await adapter.complete(prompt);
    recordings.push({ system: prompt.system, user: prompt.user, response, source: 'recorded' });
    console.log(`[${c.name}/${criterion.id}] recorded`);
  }
  if (recordings.length > 0) {
    const out = join(RECORDINGS, `${c.name}.json`);
    await writeFile(out, `${JSON.stringify(recordings, null, 2)}\n`, 'utf8');
    console.log(`wrote ${out}`);
  }
}
