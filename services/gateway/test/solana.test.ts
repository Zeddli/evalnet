import { describe, expect, it } from 'vitest';
import { checkDelivery, deliveryMemo, DeliveryRefused, namedSeller, sellerTag } from '../src/solana.js';

const SELLER = 'Ge2pWkwUcReQTivAUFpTuazYewPEySNFfH4BPw4aBCct';
const OTHER = 'CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5';
const MEMO = deliveryMemo('0xAB' + 'cd'.repeat(19), '7', '0x' + 'bb'.repeat(32));
const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';

const memo = (parsed: string, programId = MEMO_PROGRAM) => ({ program: 'spl-memo', programId, parsed, stackHeight: 1 });
const tx = (over: { err?: unknown; signer?: string; instructions?: object[] } = {}) => ({
  slot: 1,
  meta: { err: over.err ?? null, fee: 5000 },
  transaction: {
    message: {
      accountKeys: [
        { pubkey: over.signer ?? SELLER, signer: true, writable: true, source: 'transaction' },
        { pubkey: over.signer ? SELLER : OTHER, signer: false, writable: false, source: 'transaction' },
      ],
      instructions: over.instructions ?? [memo(MEMO)],
    },
  },
});
const check = (result: unknown, status = 200) =>
  checkDelivery({
    rpcUrl: 'http://solana',
    tx: 'sig',
    seller: SELLER,
    memo: MEMO,
    fetchFn: (async (_url: string, init: RequestInit) => {
      const { method, params } = JSON.parse(String(init.body)) as { method: string; params: unknown[] };
      expect([method, params[0], params[1]]).toMatchObject(['getTransaction', 'sig', { commitment: 'finalized' }]);
      return Response.json({ jsonrpc: '2.0', id: 1, result }, { status });
    }) as typeof fetch,
  });

describe('checkDelivery', () => {
  it('accepts a finalized memo signed by the seller', async () => {
    await expect(check(tx())).resolves.toBeUndefined();
  });

  it.each([
    ['unknown or not finalized', null, 'not finalized'],
    ['failed', tx({ err: { InstructionError: [0, 'x'] } }), 'failed'],
    ['signed by someone else', tx({ signer: OTHER }), 'not signed by the seller'],
    ['about other work', tx({ instructions: [memo(MEMO.replace(':7:', ':8:'))] }), 'must carry one memo'],
    ['not from the memo program', tx({ instructions: [memo(MEMO, OTHER)] }), 'must carry one memo'],
    ['carrying two memos', tx({ instructions: [memo(MEMO), memo('x')] }), 'must carry one memo'],
  ])('refuses a transaction %s', async (_name, result, why) => {
    const error = await check(result).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DeliveryRefused);
    expect((error as Error).message).toContain(why);
  });

  it('reports an RPC outage as an outage, not as a bad delivery', async () => {
    for (const p of [check(null, 429), check(undefined)]) {
      const error = await p.catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(DeliveryRefused);
    }
  });
});

describe('namedSeller', () => {
  it('reads the one seller a job names', () => {
    expect(namedSeller(`Write a poem. ${sellerTag(SELLER)}`)).toBe(SELLER);
    expect(namedSeller('Write a poem.')).toBeUndefined();
  });
  it('refuses two sellers, or one it cannot read', () => {
    expect(() => namedSeller(`${sellerTag(SELLER)} ${sellerTag(OTHER)}`)).toThrow(DeliveryRefused);
    expect(() => namedSeller('evalnet-seller:solana-devnet:0x12')).toThrow(DeliveryRefused);
    expect(() => namedSeller(`evalnet-seller:solana-mainnet:${SELLER}`)).toThrow(DeliveryRefused);
  });
});
