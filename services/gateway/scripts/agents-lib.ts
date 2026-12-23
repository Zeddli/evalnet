/** Jobs and helpers shared by the live agent scripts. */
import { setTimeout as sleep } from 'node:timers/promises';

const OPEN_TIMEOUT_MS = 5 * 60_000;
const POLL_MS = 5_000;

export interface JobText {
  title: string;
  criteria: { id: string; text: string; pattern?: string }[];
  work: string;
}
export const BOTTLE: JobText = {
  title: 'Product description for a reusable water bottle',
  criteria: [
    { id: 'capacity', text: 'The text states the capacity in millilitres', pattern: '[0-9]{3,4} ?ml' },
    {
      id: 'describes-bottle',
      text: 'The text describes a reusable water bottle and gives at least one reason to buy it',
    },
  ],
  // Has the right number and mentions bottles, so only judgement catches it.
  work:
    'Thirsty? Our corner shop now sells cola, lemonade and orange soda in 500 ml single-use cans. ' +
    'Buy five and get one free, this week only. We do not sell bottles.',
};

export const briefOf = (job: JobText) => ({
  v: 1,
  title: job.title,
  criteria: job.criteria.map(({ id, text, pattern }) => ({
    id,
    text,
    must: true,
    ...(pattern === undefined ? { check: 'llm' } : { check: 'mech', mech_spec: { kind: 'regex', pattern } }),
  })),
  format: { mime: ['text/plain'], max_bytes: 4000 },
  deadline: Math.floor(Date.now() / 1000) + 7200,
});

/**
 * The case of a paid request. When another case opens in the same ledger the
 * gateway answers "pending_open" and tries again by itself.
 */
export async function openedCase(
  gatewayUrl: string,
  body: Record<string, unknown>,
): Promise<{ caseId: string; tx: string }> {
  if (typeof body['case_id'] === 'string') {
    return { caseId: body['case_id'], tx: (body['stellar'] as { tx_hash: string }).tx_hash };
  }
  const requestId = body['request_id'];
  if (typeof requestId !== 'string') throw new Error(`evaluation refused: ${JSON.stringify(body)}`);
  for (const end = Date.now() + OPEN_TIMEOUT_MS; Date.now() < end; await sleep(POLL_MS)) {
    const r = (await fetch(`${gatewayUrl}/v1/evaluations/${encodeURIComponent(requestId)}`)
      .then((x) => x.json())
      .catch(() => ({}))) as { case_id?: string; tx_hash?: string };
    if (r.case_id !== undefined) return { caseId: r.case_id, tx: r.tx_hash! };
  }
  throw new Error('paid, but the case was not opened in time');
}
