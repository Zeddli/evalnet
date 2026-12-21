import type { ModelAdapter } from '../adapters/types.js';
import { judgeLlm } from './llm.js';
import { runMechCheck } from './mech.js';
import { buildLlmPrompt, deliverableFenceTag, deliverableTextForPrompt, DEFAULT_DELIVERABLE_MAX_BYTES, DEFAULT_LLM_SAMPLES, type JudgeOptions } from './prompt.js';
import { briefSchema, evaluatorOutputSchema, type Brief, type EvaluatorOutput, type PerCriterion } from './schema.js';

export interface Deliverable {
  mime: string;
  bytes: Uint8Array;
}

export interface JudgeContext {
  case_id: string;
  /** The model family this evaluator node runs (all LLM criteria go to it). */
  model: ModelAdapter;
  /** Epoch seconds; compared against the brief's deadline. */
  now: number;
}

export class BriefInvalidError extends Error {}

const EVIDENCE_MAX = 500;

const clip = (s: string): string => (s.length <= EVIDENCE_MAX ? s : `${s.slice(0, 497)}...`);

/**
 * Judge one deliverable against an IF-5 brief.
 *
 * Order of operations (docs/architecture.md §7):
 * 1. Format gate: mime, max_bytes, deadline. Any violation fails ALL criteria,
 *    makes zero LLM calls, and votes reject.
 * 2. Mechanical criteria in code (mime, max_bytes, json_schema, regex, contains;
 *    test_cmd always fails in MVP).
 * 3. LLM criteria with self-consistency (default 3 samples, majority wins).
 *
 * vote = 1 iff every must:true criterion passes. All errors fail closed.
 */
export async function judge(
  brief: unknown,
  deliverable: Deliverable,
  ctx: JudgeContext,
  opts: JudgeOptions = {},
): Promise<EvaluatorOutput> {
  const parsed = briefSchema.safeParse(brief);
  if (!parsed.success) {
    throw new BriefInvalidError(`brief_invalid: ${parsed.error.message.slice(0, 300)}`);
  }
  const b = parsed.data;

  const formatViolation = formatCheck(b, deliverable, ctx.now);
  const samples = Math.max(1, Math.floor(opts.llmSamples ?? DEFAULT_LLM_SAMPLES));
  const maxDeliverableBytes = opts.deliverableMaxBytes ?? DEFAULT_DELIVERABLE_MAX_BYTES;

  const per_criterion: PerCriterion[] = [];
  for (const criterion of b.criteria) {
    if (formatViolation !== null) {
      per_criterion.push({ id: criterion.id, pass: false, evidence: clip(formatViolation) });
      continue;
    }
    if (criterion.check === 'mech') {
      const result = runMechCheck(criterion.mech_spec!, deliverable);
      per_criterion.push({ id: criterion.id, pass: result.pass, evidence: result.evidence });
      continue;
    }
    const { text, truncatedNote } = deliverableTextForPrompt(deliverable.bytes, maxDeliverableBytes);
    const fenceTag = deliverableFenceTag(deliverable.bytes);
    const prompt = buildLlmPrompt(criterion, text, fenceTag);
    const result = await judgeLlm(ctx.model, prompt, samples, truncatedNote);
    per_criterion.push({ id: criterion.id, pass: result.pass, evidence: result.evidence });
  }

  const vote = b.criteria.every((c, i) => !c.must || per_criterion[i]?.pass === true) ? 1 : 0;

  const output = {
    v: 1 as const,
    case_id: ctx.case_id,
    per_criterion,
    vote,
    model: { family: ctx.model.family, id: ctx.model.id },
  };
  // By construction this always passes; the parse guards against regressions.
  return evaluatorOutputSchema.parse(output);
}

/** Returns the first format violation, or null if all pass. */
function formatCheck(
  brief: Brief,
  deliverable: Deliverable,
  now: number,
): string | null {
  const format = brief.format;
  if (!format.mime.includes(deliverable.mime)) {
    return `format violation: mime "${deliverable.mime}" not in allowed [${format.mime.join(', ')}]`;
  }
  if (deliverable.bytes.byteLength > format.max_bytes) {
    return `format violation: ${deliverable.bytes.byteLength} bytes > max_bytes ${format.max_bytes}`;
  }
  // deadline is top-level on the IF-5 brief.
  if (now > brief.deadline) {
    return `format violation: deadline ${brief.deadline} passed (now ${now})`;
  }
  return null;
}
