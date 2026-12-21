/** One judge prompt, split into a trusted system part and the untrusted user part. */
export interface PromptParts {
  /** Security rules + output format. Never contains seller-controlled text. */
  system: string;
  /** Criterion + fenced deliverable (untrusted data). */
  user: string;
}

/** One LLM judge model the evaluator node can run. */
export interface ModelAdapter {
  /** Model family reported in the IF-5 output (e.g. "claude"). */
  readonly family: string;
  /** Model id reported in the IF-5 output (e.g. "claude-sonnet-5-5"). */
  readonly id: string;
  /** Send one prompt split into {system, user}, return the raw completion text. Throws on any failure. */
  complete(prompt: PromptParts): Promise<string>;
}

/** Any HTTP or response-shape failure of a real model adapter. */
export class AdapterError extends Error {}

/** Injectable fetch so tests can mock HTTP without a listener. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const BODY_SNIPPET = 200;

/** POST JSON and return the parsed body; throw AdapterError on non-2xx. */
export async function postJson(
  fetchImpl: FetchLike,
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<{ status: number; json: unknown; text: string }> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw new AdapterError(`http request failed: ${(e as Error).message}`);
  }
  const text = await res.text();
  if (!res.ok) {
    throw new AdapterError(`http ${res.status}: ${text.slice(0, BODY_SNIPPET)}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    throw new AdapterError(`response is not JSON: ${text.slice(0, BODY_SNIPPET)}`);
  }
  return { status: res.status, json, text };
}

/** Pull a string out of a parsed body; throw AdapterError if the shape differs. */
export function requireString(json: unknown, path: string): string {
  let cur: unknown = json;
  for (const key of path.split('.')) {
    if (typeof cur !== 'object' || cur === null || !(key in (cur as Record<string, unknown>))) {
      throw new AdapterError(`unexpected response shape: missing ${path}`);
    }
    cur = (cur as Record<string, unknown>)[key];
  }
  if (typeof cur !== 'string') {
    throw new AdapterError(`unexpected response shape: ${path} is not a string`);
  }
  return cur;
}
