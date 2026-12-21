import { describe, expect, it } from 'vitest';
import { AnthropicAdapter } from '../src/adapters/anthropic.js';
import { DeepseekAdapter } from '../src/adapters/deepseek.js';
import { GeminiAdapter } from '../src/adapters/gemini.js';
import { OpenAIAdapter } from '../src/adapters/openai.js';
import { AdapterError, type FetchLike, type PromptParts } from '../src/adapters/types.js';

/** The {system, user} prompt every adapter test sends. */
const PROMPT: PromptParts = { system: 'sys', user: 'p' };

interface CapturedCall {
  url: string;
  headers: Record<string, string | undefined>;
  body: unknown;
}

/** A FetchLike that records the request and replies with a canned JSON body. */
function mockFetch(status: number, body: unknown): { calls: CapturedCall[]; fetch: FetchLike } {
  const calls: CapturedCall[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const headers = Object.fromEntries(
      Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    calls.push({ url: input, headers, body: JSON.parse(String(init?.body)) as unknown });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
  return { calls, fetch: fetchImpl };
}

describe('AnthropicAdapter', () => {
  it('sends the Messages API request and extracts the first text block', async () => {
    const { calls, fetch } = mockFetch(200, {
      content: [
        { type: 'text', text: '{"pass": true, "evidence": "ok"}' },
        { type: 'text', text: 'IGNORED' },
      ],
    });
    const a = new AnthropicAdapter({ apiKey: 'k-test', model: 'claude-sonnet-5-5', fetch });
    await expect(a.complete(PROMPT)).resolves.toBe('{"pass": true, "evidence": "ok"}');
    expect(a.family).toBe('claude');
    const { url, headers, body } = calls[0]!;
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(headers['x-api-key']).toBe('k-test');
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect(body).toEqual({
      model: 'claude-sonnet-5-5',
      max_tokens: 1024,
      temperature: 0,
      system: 'sys',
      messages: [{ role: 'user', content: 'p' }],
    });
  });

  it('sends a non-default temperature when the option is set', async () => {
    const { calls, fetch } = mockFetch(200, {
      content: [{ type: 'text', text: '{"pass": true, "evidence": "ok"}' }],
    });
    const a = new AnthropicAdapter({ apiKey: 'k', temperature: 0.7, fetch });
    await a.complete(PROMPT);
    expect((calls[0]!.body as { temperature: number }).temperature).toBe(0.7);
  });

  it('throws AdapterError on http errors', async () => {
    const { fetch } = mockFetch(401, { error: 'bad key' });
    const a = new AnthropicAdapter({ apiKey: 'k', fetch });
    await expect(a.complete(PROMPT)).rejects.toThrow(AdapterError);
    await expect(a.complete(PROMPT)).rejects.toThrow(/http 401/);
  });

  it('throws AdapterError when the body has no text block', async () => {
    const { fetch } = mockFetch(200, { content: [{ type: 'tool_use' }] });
    const a = new AnthropicAdapter({ apiKey: 'k', fetch });
    await expect(a.complete(PROMPT)).rejects.toThrow(/no text block/);
  });

  it('throws AdapterError without a key', async () => {
    const a = new AnthropicAdapter({ apiKey: undefined, fetch: async () => new Response('{}') });
    delete process.env.ANTHROPIC_API_KEY;
    await expect(a.complete(PROMPT)).rejects.toThrow(/ANTHROPIC_API_KEY is not set/);
  });
});

describe('OpenAIAdapter', () => {
  it('sends chat completions in JSON mode and extracts choices.0.message.content', async () => {
    const { calls, fetch } = mockFetch(200, {
      choices: [{ message: { content: '{"pass": true, "evidence": "ok"}' } }],
    });
    const a = new OpenAIAdapter({ apiKey: 'k-test', model: 'gpt-5.1', fetch });
    await expect(a.complete(PROMPT)).resolves.toBe('{"pass": true, "evidence": "ok"}');
    expect(a.family).toBe('openai');
    const { url, headers, body } = calls[0]!;
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    expect(headers['authorization']).toBe('Bearer k-test');
    expect(body).toEqual({
      model: 'gpt-5.1',
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'p' },
      ],
    });
  });

  it('throws AdapterError on an unexpected response shape', async () => {
    const { fetch } = mockFetch(200, { choices: [] });
    const a = new OpenAIAdapter({ apiKey: 'k', fetch });
    await expect(a.complete(PROMPT)).rejects.toThrow(/choices.0.message.content/);
  });
});

describe('GeminiAdapter', () => {
  it('sends generateContent with responseMimeType application/json and joins text parts', async () => {
    const { calls, fetch } = mockFetch(200, {
      candidates: [{ content: { parts: [{ text: '{"pass": ' }, { text: 'true}' }] } }],
    });
    const a = new GeminiAdapter({ apiKey: 'k-test', model: 'gemini-2.5-flash', fetch });
    await expect(a.complete(PROMPT)).resolves.toBe('{"pass": true}');
    expect(a.family).toBe('gemini');
    const { url, headers, body } = calls[0]!;
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
    expect(headers['x-goog-api-key']).toBe('k-test');
    expect(body).toEqual({
      systemInstruction: { parts: [{ text: 'sys' }] },
      contents: [{ role: 'user', parts: [{ text: 'p' }] }],
      generationConfig: { temperature: 0, responseMimeType: 'application/json' },
    });
  });

  it('throws AdapterError when candidates are missing', async () => {
    const { fetch } = mockFetch(200, { candidates: [] });
    const a = new GeminiAdapter({ apiKey: 'k', fetch });
    await expect(a.complete(PROMPT)).rejects.toThrow(/candidates\[0\]/);
  });
});

describe('DeepseekAdapter', () => {
  it('sends an OpenAI-compatible JSON-mode request', async () => {
    const { calls, fetch } = mockFetch(200, {
      choices: [{ message: { content: '{"pass": true, "evidence": "ok"}' } }],
    });
    const a = new DeepseekAdapter({ apiKey: 'k-test', model: 'deepseek-chat', fetch });
    await expect(a.complete(PROMPT)).resolves.toBe('{"pass": true, "evidence": "ok"}');
    expect(a.family).toBe('deepseek');
    const { url, headers, body } = calls[0]!;
    expect(url).toBe('https://api.deepseek.com/chat/completions');
    expect(headers['authorization']).toBe('Bearer k-test');
    expect(body).toEqual({
      model: 'deepseek-chat',
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'p' },
      ],
    });
  });

  it('throws AdapterError without a key', async () => {
    const a = new DeepseekAdapter({ apiKey: undefined, fetch: async () => new Response('{}') });
    delete process.env.DEEPSEEK_API_KEY;
    await expect(a.complete(PROMPT)).rejects.toThrow(/DEEPSEEK_API_KEY is not set/);
  });
});

describe('postJson error handling (shared by all adapters)', () => {
  it('wraps network failures in AdapterError', async () => {
    const a = new AnthropicAdapter({
      apiKey: 'k',
      fetch: async () => {
        throw new Error('boom');
      },
    });
    await expect(a.complete(PROMPT)).rejects.toThrow(/http request failed: boom/);
  });

  it('rejects non-JSON 2xx bodies', async () => {
    const fetch: FetchLike = async () => new Response('<html>hi</html>', { status: 200 });
    const a = new AnthropicAdapter({ apiKey: 'k', fetch });
    await expect(a.complete(PROMPT)).rejects.toThrow(/response is not JSON/);
  });
});
