import { AdapterError, postJson, requireString, type FetchLike, type ModelAdapter, type PromptParts } from './types.js';
import type { HttpAdapterOptions } from './anthropic.js';

const ENDPOINT = 'https://api.deepseek.com/chat/completions';

/** DeepSeek chat completions (OpenAI-compatible, JSON mode). */
export class DeepseekAdapter implements ModelAdapter {
  readonly family = 'deepseek';
  readonly id: string;
  private readonly apiKey?: string;
  private readonly temperature: number;
  private readonly fetchImpl: FetchLike;

  constructor(opts: HttpAdapterOptions = {}) {
    this.apiKey = opts.apiKey ?? process.env.DEEPSEEK_API_KEY;
    this.id = opts.model ?? process.env.DEEPSEEK_MODEL ?? 'deepseek-chat';
    this.temperature = opts.temperature ?? 0;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async complete({ system, user }: PromptParts): Promise<string> {
    if (!this.apiKey) throw new AdapterError('DEEPSEEK_API_KEY is not set');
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
