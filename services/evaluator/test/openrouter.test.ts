import { describe, expect, it } from 'vitest';
import { createAdapterFromEnv } from '../src/adapters/codebuddy.js';
import { familyFromOpenRouterModel, OpenRouterAdapter } from '../src/adapters/openrouter.js';
import type { FetchLike } from '../src/adapters/types.js';

const MODEL = 'z-ai/glm-5.3:free';
const PROMPT = { system: 'RULES', user: 'DELIVERABLE' };
const ok = (model = 'z-ai/glm-5.3') => ({
  model,
  choices: [{ message: { content: '{"pass":true,"evidence":"e"}' } }],
});

/** Replies with each canned response in turn; records the requests. */
function scripted(...replies: ([number, unknown] | Error)[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: FetchLike = async (url, init) => {
    const reply = replies[calls.length];
    calls.push({ url, init: init! });
    if (!reply) throw new Error('unexpected extra request');
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply[1]), { status: reply[0] });
  };
  const adapter = new OpenRouterAdapter({ model: MODEL, apiKey: 'k-test', fetch, backoffMs: [0, 0] });
  return { calls, adapter };
}

describe('OpenRouterAdapter', () => {
  it('sends system and user separately and returns the content', async () => {
    const { calls, adapter } = scripted([200, ok()]);
    expect(await adapter.complete(PROMPT)).toBe('{"pass":true,"evidence":"e"}');
    expect(calls[0]!.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer k-test');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      model: MODEL,
      temperature: 0,
      messages: [
        { role: 'system', content: 'RULES' },
        { role: 'user', content: 'DELIVERABLE' },
      ],
    });
  });

  it('retries rate limits, network errors and upstream errors sent as HTTP 200', async () => {
    const limited = scripted([429, { error: { code: 429 } }], new Error('reset'), [200, ok()]);
    await limited.adapter.complete(PROMPT);
    expect(limited.calls).toHaveLength(3);

    const upstream = scripted([200, { error: { code: 502, message: 'bad provider' } }], [200, ok()]);
    await upstream.adapter.complete(PROMPT);
    expect(upstream.calls).toHaveLength(2);
  });

  it('gives up after the last retry', async () => {
    const { calls, adapter } = scripted([429, {}], [429, {}], [429, {}]);
    await expect(adapter.complete(PROMPT)).rejects.toThrow(/http 429/);
    expect(calls).toHaveLength(3);
  });

  it('does not retry a permanent error', async () => {
    const { calls, adapter } = scripted([401, { error: { code: 401 } }]);
    await expect(adapter.complete(PROMPT)).rejects.toThrow(/http 401/);
    expect(calls).toHaveLength(1);
  });

  it('rejects an answer from another vendor', async () => {
    const { adapter } = scripted([200, ok('google/gemma-4-31b-it')]);
    await expect(adapter.complete(PROMPT)).rejects.toThrow(/answered with google/);
  });

  it('requires an API key', async () => {
    const adapter = new OpenRouterAdapter({ model: MODEL, apiKey: '' });
    await expect(adapter.complete(PROMPT)).rejects.toThrow(/OPENROUTER_API_KEY/);
  });
});

describe('familyFromOpenRouterModel', () => {
  it('maps models to the family of their lineage', () => {
    expect(familyFromOpenRouterModel('z-ai/glm-5.3:free')).toBe('zhipu');
    expect(familyFromOpenRouterModel('nvidia/nemotron-3-ultra-550b-a55b:free')).toBe('nvidia');
    expect(familyFromOpenRouterModel('prime-intellect/intellect-4:free')).toBe('deepseek');
    expect(familyFromOpenRouterModel('recursive/flint-v1.1:free')).toBe('recursive');
    expect(familyFromOpenRouterModel('liquid/lfm-3-1.7b:free')).toBe('liquid');
  });

  it('refuses router aliases and unknown vendors', () => {
    for (const id of ['openrouter/free', '~z-ai/glm-latest:free', 'glm-5.3', 'acme/x']) {
      expect(() => familyFromOpenRouterModel(id)).toThrow(/no known model family/);
    }
  });
});

describe('createAdapterFromEnv', () => {
  it('builds the openrouter backend', () => {
    const adapter = createAdapterFromEnv({ backend: 'openrouter', model: MODEL });
    expect(adapter).toBeInstanceOf(OpenRouterAdapter);
    expect(adapter!.family).toBe('zhipu');
  });
});
