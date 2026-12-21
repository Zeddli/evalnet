import { AdapterError, postJson, requireString, type FetchLike, type ModelAdapter, type PromptParts } from './types.js';
import type { HttpAdapterOptions } from './anthropic.js';

const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';

/** Gemini generateContent with responseMimeType application/json. */
export class GeminiAdapter implements ModelAdapter {
  readonly family = 'gemini';
  readonly id: string;
  private readonly apiKey?: string;
  private readonly temperature: number;
  private readonly fetchImpl: FetchLike;

  constructor(opts: HttpAdapterOptions = {}) {
    this.apiKey = opts.apiKey ?? process.env.GEMINI_API_KEY;
    this.id = opts.model ?? process.env.GEMINI_MODEL ?? 'gemini-2.5-flash';
    this.temperature = opts.temperature ?? 0;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async complete({ system, user }: PromptParts): Promise<string> {
    if (!this.apiKey) throw new AdapterError('GEMINI_API_KEY is not set');
    const { json } = await postJson(
      this.fetchImpl,
      `${ENDPOINT}/${this.id}:generateContent`,
      { 'x-goog-api-key': this.apiKey },
      {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: {
          temperature: this.temperature,
          responseMimeType: 'application/json',
        },
      },
    );
    // candidates[0].content.parts is a list; concat all text parts.
    const parts = walk(json, ['candidates', 0, 'content', 'parts']);
    if (!Array.isArray(parts)) throw new AdapterError('unexpected response shape: missing candidates[0].content.parts[]');
    const texts = parts
      .filter((p) => (p as { text?: unknown }).text !== undefined)
      .map((p) => requireString(p, 'text'));
    if (texts.length === 0) throw new AdapterError('unexpected response shape: no text parts');
    return texts.join('');
  }
}

function walk(obj: unknown, path: (string | number)[]): unknown {
  let cur: unknown = obj;
  for (const key of path) {
    if (typeof cur !== 'object' || cur === null) return undefined;
    cur = (cur as Record<string | number, unknown>)[key];
  }
  return cur;
}
