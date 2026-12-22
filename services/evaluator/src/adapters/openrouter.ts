import {
  AdapterError,
  requireString,
  type FetchLike,
  type ModelAdapter,
  type PromptParts,
} from './types.js';

/**
 * Judge adapter for OpenRouter (OpenAI-compatible chat completions).
 *
 * - The family comes from the model's vendor prefix, never from the operator's
 *   configuration, and the vendor that answered is checked against the one
 *   requested. Router aliases (`openrouter/free`, `~vendor/latest`) are refused:
 *   their family is not fixed, which would defeat the committee family cap.
 * - Free models are often rate limited. A judge error fails closed to a reject
 *   vote, so transient failures (429, 408, 5xx, timeouts) are retried first.
 * - No JSON mode: not every free model supports `response_format`; the prompt
 *   asks for JSON and the judge's parser fails closed on anything else.
 *
 * Privacy: free endpoints may log prompts. Do not route confidential
 * deliverables through them.
 */

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const DEFAULT_TIMEOUT_MS = 120_000;
/** About 7 minutes per call; the shortest commit window is about 30 minutes. */
const DEFAULT_BACKOFF_MS: readonly number[] = [5_000, 20_000, 60_000, 120_000, 240_000];
const MAX_RETRY_AFTER_MS = 30_000;
const BODY_SNIPPET = 200;

const FAMILY_BY_VENDOR: ReadonlyMap<string, string> = new Map([
  ['z-ai', 'zhipu'],
  ['nvidia', 'nvidia'],
  // INTELLECT-4 is post-trained from a DeepSeek base: lineage decides the family.
  ['prime-intellect', 'deepseek'],
  ['recursive', 'recursive'],
  ['liquid', 'liquid'],
  ['google', 'google'],
  ['deepseek', 'deepseek'],
  ['moonshotai', 'moonshot'],
  ['minimax', 'minimax'],
  ['openai', 'openai'],
  ['anthropic', 'claude'],
]);

const vendorOf = (model: string): string => model.split('/')[0]!;

/** IF-5 family of an OpenRouter model id; throws when it is not a known vendor. */
export function familyFromOpenRouterModel(model: string): string {
  const family = model.includes('/') ? FAMILY_BY_VENDOR.get(vendorOf(model)) : undefined;
  if (family === undefined) {
    throw new AdapterError(`no known model family for OpenRouter model "${model}"`);
  }
  return family;
}

export interface OpenRouterAdapterOptions {
  model: string;
  apiKey?: string;
  temperature?: number;
  timeoutMs?: number;
  /** Wait before each retry; its length is the number of retries. */
  backoffMs?: readonly number[];
  fetch?: FetchLike;
}

/** A failure worth retrying; `retryAfterMs` is the server's own hint. */
class TransientError extends AdapterError {
  constructor(message: string, readonly retryAfterMs = 0) {
    super(message);
  }
}

const isTransient = (status: number): boolean =>
  status === 408 || status === 429 || status >= 500;

export class OpenRouterAdapter implements ModelAdapter {
  readonly family: string;
  readonly id: string;
  private readonly apiKey?: string;
  private readonly temperature: number;
  private readonly timeoutMs: number;
  private readonly backoffMs: readonly number[];
  private readonly fetchImpl: FetchLike;

  constructor(opts: OpenRouterAdapterOptions) {
    this.id = opts.model;
    this.family = familyFromOpenRouterModel(opts.model);
    this.apiKey = opts.apiKey ?? process.env.OPENROUTER_API_KEY;
    this.temperature = opts.temperature ?? 0;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.backoffMs = opts.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async complete(prompt: PromptParts): Promise<string> {
    if (!this.apiKey) throw new AdapterError('OPENROUTER_API_KEY is not set');
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.request(prompt);
      } catch (e) {
        const backoff = this.backoffMs[attempt];
        if (!(e instanceof TransientError) || backoff === undefined) throw e;
        const wait = Math.max(backoff, Math.min(e.retryAfterMs, MAX_RETRY_AFTER_MS));
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  private async request({ system, user }: PromptParts): Promise<string> {
    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.id,
          temperature: this.temperature,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await res.text();
    } catch (e) {
      throw new TransientError(`openrouter request failed: ${(e as Error).message}`);
    }

    if (!res.ok) {
      const message = `openrouter http ${res.status}: ${text.slice(0, BODY_SNIPPET)}`;
      if (!isTransient(res.status)) throw new AdapterError(message);
      const seconds = Number(res.headers.get('retry-after'));
      throw new TransientError(message, Number.isFinite(seconds) ? seconds * 1000 : 0);
    }

    let json: unknown;
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      throw new AdapterError(`openrouter response is not JSON: ${text.slice(0, BODY_SNIPPET)}`);
    }
    // Upstream provider failures can arrive as HTTP 200 with an error object.
    const error = (json as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    if (error) {
      const message = `openrouter error ${String(error.code)}: ${String(error.message).slice(0, BODY_SNIPPET)}`;
      throw isTransient(Number(error.code)) ? new TransientError(message) : new AdapterError(message);
    }
    const answeredBy = requireString(json, 'model');
    if (vendorOf(answeredBy) !== vendorOf(this.id)) {
      throw new AdapterError(`openrouter answered with ${answeredBy}, requested ${this.id}`);
    }
    return requireString(json, 'choices.0.message.content');
  }
}
