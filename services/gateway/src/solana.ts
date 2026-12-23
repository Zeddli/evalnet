/**
 * Sellers on Solana (IF-6): a job in the Base escrow can name a Solana address
 * as its seller. That address signs the delivery in a memo on Solana devnet,
 * and the gateway checks the memo before it sells an evaluation of the job.
 */
import { z } from 'zod';

export const SOLANA_RPC = 'https://api.devnet.solana.com';
/** SPL Memo v2: not upgradeable, and RPC nodes decode it. */
export const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';

export const sellerTag = (address: string): string => `evalnet-seller:solana-devnet:${address}`;
export const deliveryMemo = (contract: string, jobId: string, deliverableHash: string): string =>
  `evalnet-delivery:base-sepolia:${contract.toLowerCase()}:${jobId}:${deliverableHash}`;

/** The seller named in a job's description; undefined when it names none. */
export function namedSeller(description: string): string | undefined {
  const tags = description.match(/evalnet-seller:\S*/g) ?? [];
  if (tags.length === 0) return undefined;
  const address = /^evalnet-seller:solana-devnet:([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(tags[0]!)?.[1];
  // A second, different seller would make the job ambiguous.
  if (tags.length > 1 || address === undefined) {
    throw new DeliveryRefused('the job description must name one seller, as evalnet-seller:solana-devnet:<address>');
  }
  return address;
}

/** The delivery is not proven; the message is for the client. */
export class DeliveryRefused extends Error {}

const answerSchema = z.object({
  result: z
    .object({
      meta: z.object({ err: z.unknown() }),
      transaction: z.object({
        message: z.object({
          accountKeys: z.array(z.object({ pubkey: z.string(), signer: z.boolean() })),
          instructions: z.array(z.object({ programId: z.string(), parsed: z.unknown().optional() })),
        }),
      }),
    })
    .nullable(),
});

/** Throws DeliveryRefused unless `seller` signed exactly this memo; any other error is an outage. */
export async function checkDelivery(o: {
  rpcUrl: string;
  tx: string;
  seller: string;
  memo: string;
  fetchFn?: typeof fetch;
}): Promise<void> {
  const res = await (o.fetchFn ?? fetch)(o.rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getTransaction',
      params: [o.tx, { encoding: 'jsonParsed', commitment: 'finalized', maxSupportedTransactionVersion: 0 }],
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Solana RPC answered ${res.status}`);
  const { result } = answerSchema.parse(await res.json());
  if (result === null) throw new DeliveryRefused('job_ref.delivery_tx is not finalized on Solana devnet');
  if (result.meta.err !== null) throw new DeliveryRefused('job_ref.delivery_tx failed on Solana');
  const { accountKeys, instructions } = result.transaction.message;
  if (!accountKeys.some((k) => k.signer && k.pubkey === o.seller)) {
    throw new DeliveryRefused(`job_ref.delivery_tx is not signed by the seller ${o.seller}`);
  }
  const memos = instructions.filter((i) => i.programId === MEMO_PROGRAM);
  if (memos.length !== 1 || memos[0]!.parsed !== o.memo) {
    throw new DeliveryRefused(`job_ref.delivery_tx must carry one memo: ${o.memo}`);
  }
}
