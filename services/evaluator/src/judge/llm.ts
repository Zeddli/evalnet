import type { ModelAdapter, PromptParts } from '../adapters/types.js';
import { judgeVerdictSchema, type JudgeVerdict } from './schema.js';
import { finalizeEvidence } from './prompt.js';

/** Non-retryable failure of a sample; the criterion fails closed. */
export class JudgeModelError extends Error {}

/**
 * Parse a judge model response into a structured verdict. Anything that is not
 * a strict `{pass: boolean, evidence: string}` JSON object is an error (fail closed).
 */
export function parseJudgeResponse(raw: string): JudgeVerdict {
  const text = raw.trim();
  const candidate = firstJsonObject(text);
  if (candidate === null) {
    throw new JudgeModelError(`unparseable judge response: ${text.slice(0, 120)}`);
  }
  const parsed = judgeVerdictSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new JudgeModelError(`judge response failed schema: ${parsed.error.message.slice(0, 200)}`);
  }
  return parsed.data;
}

/**
 * Judge one LLM criterion with self-consistency: `samples` independent calls on
 * the same prompt, majority wins. Any adapter error or unparseable output fails
 * the whole criterion (fail closed) with evidence "evaluator error: ...".
 *
 * Self-consistency note: at temperature 0 (the adapters' default, configurable
 * via their `temperature` option) the samples are usually identical, so the
 * majority vote rarely changes the outcome. The default sample count stays at
 * 3; a higher temperature is what makes genuine disagreement possible.
 */
export async function judgeLlm(
  adapter: ModelAdapter,
  prompt: PromptParts,
  samples: number,
  truncatedNote: string | null,
): Promise<{ pass: boolean; evidence: string }> {
  const verdicts: JudgeVerdict[] = [];
  for (let i = 0; i < samples; i++) {
    let raw: string;
    try {
      raw = await adapter.complete(prompt);
    } catch (e) {
      return {
        pass: false,
        evidence: finalizeEvidence(`evaluator error: ${(e as Error).message}`, truncatedNote),
      };
    }
    try {
      verdicts.push(parseJudgeResponse(raw));
    } catch (e) {
      return {
        pass: false,
        evidence: finalizeEvidence(`evaluator error: ${(e as Error).message}`, truncatedNote),
      };
    }
  }
  const passes = verdicts.filter((v) => v.pass).length;
  const majorityPass = passes * 2 > verdicts.length;
  const first = verdicts.find((v) => v.pass === majorityPass) ?? verdicts[0]!;
  return {
    pass: majorityPass,
    evidence: finalizeEvidence(first.evidence, truncatedNote),
  };
}

/** Extract the first top-level JSON object from a response, tolerating prose fences. */
function firstJsonObject(text: string): unknown {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as unknown;
  } catch {
    return null;
  }
}
