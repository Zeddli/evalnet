import { AdapterError, postJson, requireString, type FetchLike, type ModelAdapter, type PromptParts } from './types.js';

const ENDPOINT = 'https://api.anthropic.com/v1/messages';

export interface HttpAdapterOptions {
  apiKey?: string;
  model?: string;
  /** Sampling temperature. Default 0 (deterministic; see judge/llm.ts note). */
  temperature?: number;
  fetch?: FetchLike;
}

/** Anthropic Messages API. No native JSON mode; the system prompt demands JSON. */
export class AnthropicAdapter implements ModelAdapter {
  readonly family = 'claude';
  readonly id: string;
  private readonly apiKey?: string;
  private readonly temperature: number;
  private readonly fetchImpl: FetchLike;

  constructor(opts: HttpAdapterOptions = {}) {
    this.apiKey = opts.apiKey ?? process.env.ANTHROPIC_API_KEY;
    this.id = opts.model ?? process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-5-5';
    this.temperature = opts.temperature ?? 0;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async complete({ system, user }: PromptParts): Promise<string> {
    if (!this.apiKey) throw new AdapterError('ANTHROPIC_API_KEY is not set');
    const { json } = await postJson(
      this.fetchImpl,
      ENDPOINT,
      { 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01' },
      {
        model: this.id,
        max_tokens: 1024,
        temperature: this.temperature,
        system,
        messages: [{ role: 'user', content: user }],
      },
    );
    // content is a list of blocks; take the first text block.
    const content = (json as { content?: unknown }).content;
    if (!Array.isArray(content)) throw new AdapterError('unexpected response shape: missing content[]');
    const block = content.find((b) => (b as { type?: string }).type === 'text');
    if (!block) throw new AdapterError('unexpected response shape: no text block');
    return requireString(block, 'text');
  }
}
