import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CodeBuddyAdapter,
  createAdapterFromEnv,
  familyFromModel,
  type CodeBuddyAdapterOptions,
} from '../src/adapters/codebuddy.js';
import { AdapterError } from '../src/adapters/types.js';

const FAKE = join(fileURLToPath(import.meta.url), '..', 'fixtures', 'fake-codebuddy.mjs');

interface FakeRecord {
  argv: string[];
  stdin: string;
  cwd: string;
}

const dirs: string[] = [];

afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

/** One scratch dir + fake-CLI env; returns the adapter, its workdir and record file. */
async function setupFake(
  mode: string,
  opts: Partial<CodeBuddyAdapterOptions> = {},
): Promise<{ adapter: CodeBuddyAdapter; workdir: string; recordFile: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'cb-test-'));
  dirs.push(dir);
  const recordFile = join(dir, 'record.json');
  process.env.CODEBUDDY_FAKE_RECORD = recordFile;
  process.env.CODEBUDDY_FAKE_MODE = mode;
  const adapter = new CodeBuddyAdapter({
    model: 'deepseek-v4.1-flash',
    bin: FAKE,
    timeoutMs: 10_000,
    workdir: dir,
    ...opts,
  });
  return { adapter, workdir: dir, recordFile };
}

async function recorded(file: string): Promise<FakeRecord> {
  return JSON.parse(await readFile(file, 'utf8')) as FakeRecord;
}

/** The exact lockdown argv every real call must use (asserted element-for-element). */
const EXPECTED_ARGV = (model: string, system: string): string[] => [
  '-p',
  '--model', model,
  '--tools', '',
  '--strict-mcp-config',
  '--mcp-config', '{"mcpServers":{}}',
  '--setting-sources', '',
  '--no-session-persistence',
  '--max-turns', '1',
  '--output-format', 'json',
  '--system-prompt', system,
];

const PROMPT = { system: 'sys prompt', user: 'user prompt' };

describe('CodeBuddyAdapter', () => {
  it('spawns the fake CLI with the exact lockdown argv, stdin prompt and dedicated cwd', async () => {
    const { adapter, workdir, recordFile } = await setupFake('success');
    const a = adapter;
    await expect(a.complete(PROMPT)).resolves.toBe('{"pass": true, "evidence": "ok"}');
    expect(a.id).toBe('deepseek-v4.1-flash');
    expect(a.family).toBe('deepseek');
    const rec = await recorded(recordFile);
    // Deep equality on the argv array: the empty-string --tools value, the
    // JSON mcp-config and the multi-word system prompt each arrive as single
    // elements, which proves an args-array spawn (no shell re-splitting).
    expect(rec.argv).toEqual(EXPECTED_ARGV('deepseek-v4.1-flash', 'sys prompt'));
    expect(rec.stdin).toBe('user prompt');
    expect(rec.cwd).toBe(workdir);
  });

  it('takes the LAST result element of the event array', async () => {
    const { adapter } = await setupFake('multi_result');
    await expect(adapter.complete(PROMPT)).resolves.toBe('LAST');
  });

  it('rejects an is_error result element', async () => {
    const { adapter } = await setupFake('is_error');
    await expect(adapter.complete(PROMPT)).rejects.toThrow(AdapterError);
    await expect(adapter.complete(PROMPT)).rejects.toThrow(/is_error/);
  });

  it('rejects garbage (non-JSON) stdout', async () => {
    const { adapter } = await setupFake('garbage');
    await expect(adapter.complete(PROMPT)).rejects.toThrow(/not JSON/);
  });

  it('rejects an event array without a result element', async () => {
    const { adapter } = await setupFake('no_result');
    await expect(adapter.complete(PROMPT)).rejects.toThrow(/no result element/);
  });

  it('rejects a non-zero exit', async () => {
    const { adapter } = await setupFake('exit');
    await expect(adapter.complete(PROMPT)).rejects.toThrow(/exited with code 3/);
  });

  it('rejects stdout over the 4 MiB cap', async () => {
    const { adapter } = await setupFake('flood');
    await expect(adapter.complete(PROMPT)).rejects.toThrow(/4 MiB cap/);
  });

  it('kills the child on timeout', async () => {
    const { adapter } = await setupFake('slow', { timeoutMs: 300 });
    const started = Date.now();
    await expect(adapter.complete(PROMPT)).rejects.toThrow(/timed out after 300ms/);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('rejects an oversize user prompt before spawning anything', async () => {
    const { adapter, recordFile } = await setupFake('success');
    const big = { system: 's', user: 'x'.repeat(100_001) };
    await expect(adapter.complete(big)).rejects.toThrow(/100000-byte limit/);
    await expect(recorded(recordFile)).rejects.toThrow(); // the fake never ran
  });

  it('uses a fresh mkdtemp dir under the OS tempdir when no workdir is given', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cb-test-'));
    dirs.push(dir);
    const recordFile = join(dir, 'record.json');
    process.env.CODEBUDDY_FAKE_RECORD = recordFile;
    process.env.CODEBUDDY_FAKE_MODE = 'success';
    const adapter = new CodeBuddyAdapter({ model: 'glm-5.3', bin: FAKE, timeoutMs: 10_000 });
    await expect(adapter.complete(PROMPT)).resolves.toBeDefined();
    const rec = await recorded(recordFile);
    expect(rec.cwd.startsWith(tmpdir())).toBe(true);
    expect(rec.cwd).not.toBe(process.cwd());
  });
});

describe('familyFromModel', () => {
  it('maps free-tier and other model id prefixes to families', () => {
    expect(familyFromModel('deepseek-v4.1-flash')).toBe('deepseek');
    expect(familyFromModel('kimi-k3')).toBe('moonshot');
    expect(familyFromModel('glm-5.3')).toBe('zhipu');
    expect(familyFromModel('minimax-m3.1-flash')).toBe('minimax');
    expect(familyFromModel('hy-turbo')).toBe('hunyuan');
    expect(familyFromModel('gpt-5.1')).toBe('openai');
    expect(familyFromModel('gemini-3-flash')).toBe('google');
    expect(familyFromModel('grok-4')).toBe('xai');
    expect(familyFromModel('something-else')).toBe('codebuddy');
  });
});

describe('CodeBuddyAdapter options', () => {
  it('an explicit family option wins over the map', async () => {
    const { adapter } = await setupFake('success', { family: 'custom' });
    expect(adapter.family).toBe('custom');
  });

  it('a missing model id fails fast', () => {
    expect(() => new CodeBuddyAdapter({ model: '' })).toThrow(AdapterError);
  });
});

describe('createAdapterFromEnv', () => {
  const savedBackend = process.env.EVALNET_MODEL_BACKEND;
  const savedModel = process.env.EVALNET_MODEL;

  afterAll(() => {
    if (savedBackend === undefined) delete process.env.EVALNET_MODEL_BACKEND;
    else process.env.EVALNET_MODEL_BACKEND = savedBackend;
    if (savedModel === undefined) delete process.env.EVALNET_MODEL;
    else process.env.EVALNET_MODEL = savedModel;
  });

  it('defaults to the codebuddy backend with deepseek-v4.1-flash', () => {
    delete process.env.EVALNET_MODEL_BACKEND;
    delete process.env.EVALNET_MODEL;
    const a = createAdapterFromEnv();
    expect(a).toBeInstanceOf(CodeBuddyAdapter);
    expect(a!.id).toBe('deepseek-v4.1-flash');
    expect(a!.family).toBe('deepseek');
  });

  it('honors EVALNET_MODEL and explicit options', () => {
    delete process.env.EVALNET_MODEL_BACKEND;
    process.env.EVALNET_MODEL = 'kimi-k3';
    expect(createAdapterFromEnv()!.id).toBe('kimi-k3');
    expect(createAdapterFromEnv({ model: 'glm-5.3' })!.id).toBe('glm-5.3');
    expect(createAdapterFromEnv({ model: 'glm-5.3' })!.family).toBe('zhipu');
    delete process.env.EVALNET_MODEL;
  });

  it('backend=api returns null (operators use the keyed API adapters)', () => {
    expect(createAdapterFromEnv({ backend: 'api' })).toBeNull();
    process.env.EVALNET_MODEL_BACKEND = 'api';
    expect(createAdapterFromEnv()).toBeNull();
    delete process.env.EVALNET_MODEL_BACKEND;
  });

  it('rejects an unknown backend', () => {
    expect(() => createAdapterFromEnv({ backend: 'carrier-pigeon' })).toThrow(AdapterError);
  });
});

describe('childEnv', () => {
  it('drops secrets and keeps only what the CLI needs', async () => {
    const { childEnv } = await import('../src/adapters/codebuddy.js');
    const env = childEnv({ PATH: '/bin', HOME: '/h', RELAYER_ED25519_SK: 'x', OZ_RELAYER_API_KEY: 'y', ANTHROPIC_API_KEY: 'z', CODEBUDDY_REGION: 'r' });
    expect(env).toEqual({ PATH: '/bin', HOME: '/h', CODEBUDDY_REGION: 'r' });
  });
});
