/**
 * Record live judge-model responses for the golden cases.
 *
 * Usage: pnpm record [--backend=codebuddy|api] [--model=<id>] [--family=<f>]
 * Backend defaults to EVALNET_MODEL_BACKEND, then "codebuddy" (the CodeBuddy
 * CLI, no API keys needed); EVALNET_MODEL selects the model (default
 * deepseek-v4.1-flash). --backend=api restores key-based selection: the first
 * family with an API key, or --family to force one.
 * Writes fixtures/judge/recordings/<case>.json keyed by sha256(system+"\n\x00\n"+user).
 */
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AnthropicAdapter } from '../src/adapters/anthropic.js';
import { DeepseekAdapter } from '../src/adapters/deepseek.js';
import { GeminiAdapter } from '../src/adapters/gemini.js';
import { OpenAIAdapter } from '../src/adapters/openai.js';
import { CodeBuddyAdapter, DEFAULT_CODEBUDDY_MODEL } from '../src/adapters/codebuddy.js';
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

/** --name=value or "--name value"; undefined when absent. */
function argValue(name: string): string | undefined {
  const argv = process.argv;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === `--${name}`) return argv[i + 1];
    if (a.startsWith(`--${name}=`)) return a.slice(name.length + 3);
  }
  return undefined;
}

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

const backendArg = argValue('backend') ?? process.env.EVALNET_MODEL_BACKEND ?? 'codebuddy';
const modelArg = argValue('model');
const familyArg = argValue('family');

let adapter: ModelAdapter;
let source: Recording['source'];
if (backendArg === 'codebuddy') {
  const cb = new CodeBuddyAdapter({
    model: modelArg ?? process.env.EVALNET_MODEL ?? DEFAULT_CODEBUDDY_MODEL,
  });
  adapter = cb;
  source = `codebuddy:${cb.id}`;
} else if (backendArg === 'api') {
  const family = pickFamily(familyArg);
  if (family === null) {
    const wanted = familyArg ?? '(auto)';
    console.error(
      `no API key available for family ${wanted}. Set one of ${Object.values(ENV_KEYS).join(', ')} and retry.`,
    );
    process.exit(familyArg ? 1 : 0);
  }
  adapter = makeAdapter(family);
  source = 'recorded';
} else {
  console.error(`unknown backend ${backendArg} (use codebuddy or api)`);
  process.exit(1);
}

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
    recordings.push({ system: prompt.system, user: prompt.user, response, source });
    console.log(`[${c.name}/${criterion.id}] recorded (${source})`);
  }
  if (recordings.length > 0) {
    const out = join(RECORDINGS, `${c.name}.json`);
    await writeFile(out, `${JSON.stringify(recordings, null, 2)}\n`, 'utf8');
    console.log(`wrote ${out}`);
  }
}
