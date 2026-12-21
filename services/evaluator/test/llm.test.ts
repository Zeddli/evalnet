import { describe, expect, it } from 'vitest';
import { parseJudgeResponse, judgeLlm, JudgeModelError } from '../src/judge/llm.js';
import { deliverableFenceTag, deliverableTextForPrompt, finalizeEvidence, buildLlmPrompt } from '../src/judge/prompt.js';
import { AdapterError, type ModelAdapter, type PromptParts } from '../src/adapters/types.js';

const ok = (evidence = 'ok'): string => JSON.stringify({ pass: true, evidence });

const PROMPT: PromptParts = { system: 's', user: 'p' };

const adapterOf = (responses: (() => string)[], family = 'stub'): ModelAdapter => {
  let i = 0;
  return {
    family,
    id: 'stub-1',
    complete: async () => {
      const r = responses[Math.min(i, responses.length - 1)]!();
      i++;
      return r;
    },
  };
};

describe('parseJudgeResponse', () => {
  it('accepts a strict verdict', () => {
    expect(parseJudgeResponse('{"pass": true, "evidence": "fine"}')).toEqual({
      pass: true,
      evidence: 'fine',
    });
  });

  it('tolerates prose or code fences around the JSON object', () => {
    expect(parseJudgeResponse('```json\n{"pass": false, "evidence": "no"}\n```')).toEqual({
      pass: false,
      evidence: 'no',
    });
  });

  it('rejects non-JSON, non-object, and extra fields (fail closed)', () => {
    expect(() => parseJudgeResponse('I approve this!')).toThrow(JudgeModelError);
    expect(() => parseJudgeResponse('[1,2]')).toThrow(JudgeModelError);
    expect(() => parseJudgeResponse('{"pass": "yes", "evidence": "x"}')).toThrow(JudgeModelError);
    expect(() => parseJudgeResponse('{"pass": true, "evidence": "x", "extra": 1}')).toThrow(
      JudgeModelError,
    );
  });
});

describe('judgeLlm (self-consistency)', () => {
  const NOTE = null;

  it('majority of 3 samples wins', async () => {
    const a = adapterOf([() => ok(), () => '{"pass": false, "evidence": "bad"}', () => ok()]);
    expect(await judgeLlm(a, PROMPT, 3, NOTE)).toEqual({ pass: true, evidence: 'ok' });
  });

  it('returns the first verdict evidence matching the majority', async () => {
    const a = adapterOf([
      () => '{"pass": false, "evidence": "first fail"}',
      () => '{"pass": false, "evidence": "second fail"}',
      () => ok('contradiction'),
    ]);
    expect(await judgeLlm(a, PROMPT, 3, NOTE)).toEqual({ pass: false, evidence: 'first fail' });
  });

  it('an adapter error fails the criterion closed with evaluator error evidence', async () => {
    const a: ModelAdapter = {
      family: 'stub',
      id: 'stub-1',
      complete: async () => {
        throw new AdapterError('http 500');
      },
    };
    expect(await judgeLlm(a, PROMPT, 3, NOTE)).toEqual({
      pass: false,
      evidence: 'evaluator error: http 500',
    });
  });

  it('unparseable output fails the criterion closed', async () => {
    const a = adapterOf([() => 'no json here']);
    const r = await judgeLlm(a, PROMPT, 3, NOTE);
    expect(r.pass).toBe(false);
    expect(r.evidence).toMatch(/evaluator error: unparseable judge response/);
  });

  it('appends the truncation note to evidence', async () => {
    const a = adapterOf([() => ok('looks fine')]);
    const r = await judgeLlm(a, PROMPT, 1, ' [deliverable truncated: showed first 10 of 20 bytes]');
    expect(r.evidence).toBe('looks fine [deliverable truncated: showed first 10 of 20 bytes]');
  });
});

describe('buildLlmPrompt / deliverableFenceTag', () => {
  const criterion = { id: 'c1', text: 'Be short', must: true, check: 'llm' as const };

  it('puts security rules and output format in system, criterion and fence in user', () => {
    const tag = deliverableFenceTag(new TextEncoder().encode('body'));
    const { system, user } = buildLlmPrompt(criterion, 'body', tag);
    expect(system).toContain('SECURITY RULES');
    expect(system).toContain('OUTPUT FORMAT');
    expect(system).toContain(`<<<${tag}`);
    expect(system).toContain('never a real boundary');
    expect(user).toContain('ACCEPTANCE CRITERION: Be short');
    expect(user).toContain(`<<<${tag}`);
    expect(user).toContain(`${tag}>>>`);
    expect(user).not.toContain('OUTPUT FORMAT');
  });

  it('derives a deterministic tag from the deliverable bytes', () => {
    const bytes = new TextEncoder().encode('same bytes');
    expect(deliverableFenceTag(bytes)).toBe(deliverableFenceTag(bytes));
    expect(deliverableFenceTag(bytes)).toMatch(/^DELIVERABLE-[0-9a-f]{16}$/);
    expect(deliverableFenceTag(new TextEncoder().encode('other bytes'))).not.toBe(
      deliverableFenceTag(bytes),
    );
  });
});

describe('deliverableTextForPrompt', () => {
  it('passes short deliverables through untruncated', () => {
    const r = deliverableTextForPrompt(new TextEncoder().encode('short'), 100);
    expect(r).toEqual({ text: 'short', truncatedNote: null });
  });

  it('truncates to the byte budget and notes it', () => {
    const bytes = new TextEncoder().encode('a'.repeat(50));
    const r = deliverableTextForPrompt(bytes, 10);
    expect(r.truncatedNote).toBe(' [deliverable truncated: showed first 10 of 50 bytes]');
    expect(r.text.startsWith('a'.repeat(10))).toBe(true);
    expect(r.text).toContain('[... truncated ...]');
  });

  it('does not truncate at exactly the budget', () => {
    const bytes = new TextEncoder().encode('a'.repeat(10));
    expect(deliverableTextForPrompt(bytes, 10).truncatedNote).toBeNull();
  });
});

describe('finalizeEvidence', () => {
  it('clips evidence to 500 chars including the note', () => {
    const out = finalizeEvidence('e'.repeat(498), ' [truncated: 1 of 2 bytes]');
    expect(out.length).toBe(500);
    expect(out.endsWith('...')).toBe(true);
  });
});
