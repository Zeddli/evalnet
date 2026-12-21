import { AdapterError, postJson, requireString, type FetchLike, type ModelAdapter, type PromptParts } from './types.js';
import type { HttpAdapterOptions } from './anthropic.js';

const ENDPOINT = 'https://api.openai.com/v1/chat/completions';

/** OpenAI chat completions with JSON mode (response_format json_object). */
export class OpenAIAdapter implements ModelAdapter {
  readonly family = 'openai';
  readonly id: string;
  private readonly apiKey?: string;
  private readonly temperature: number;
  private readonly fetchImpl: FetchLike;

  constructor(opts: HttpAdapterOptions = {}) {
    this.apiKey = opts.apiKey ?? process.env.OPENAI_API_KEY;
    this.id = opts.model ?? process.env.OPENAI_MODEL ?? 'gpt-5.1';
    this.temperature = opts.temperature ?? 0;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async complete({ system, user }: PromptParts): Promise<string> {
    if (!this.apiKey) throw new AdapterError('OPENAI_API_KEY is not set');
    const { json } = await postJson(
      this.fetchImpl,
      ENDPOINT,
      { authorization: `Bearer ${this.apiKey}` },
      {
        model: this.id,
        temperature: this.temperature,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      },
    );
    return requireString(json, 'choices.0.message.content');
  }
}
