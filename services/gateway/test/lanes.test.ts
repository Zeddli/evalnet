/** The Stellar and Solana lanes: which jobs they accept, and what they send. */
import { getBase64Decoder, getAddressCodec } from '@solana/kit';
import { nativeToScVal, scValToNative, type xdr } from '@stellar/stellar-sdk';
import { ed25519Digest, publicKeys, signAttestation, type AttestationBody } from '@evalnet/attestation';
import { hexToBytes } from '@evalnet/evaluator';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { baseDestination, solanaDestination, stellarDestination, USDC_SOLANA, usdcAccountOf } from '../src/cctp.js';
import { type JobLane, JobRefused, type JobRequest } from '../src/lanes.js';
import { createSolanaLane, jobCodec, type SolanaSender, solanaSender } from '../src/solana-escrow.js';
import { createStellarLane, payoutScVal } from '../src/stellar-escrow.js';

const keys = { ed25519Sk: '0x' + '11'.repeat(32), secp256k1Sk: '0x' + '22'.repeat(32) };
const [SPEC, WORK] = ['0x' + '01'.repeat(32), '0x' + '02'.repeat(32)];
const ESCROW = 'CB4SXV4HCLX267OFUT5RQURGKZ2ITKSWYQKKHM36BPWSXBJ34YWT4U7Y';
const PROGRAM = 'DgPopnqBGzWHk2ZhfPmBnf8Y7ZYorEzLwXXCaSR6kXJ5';
const WALLET = '79CUEW45WYuZoDcb59266zXdc5scHaxUvxX1suRQaVYL';
const ACCOUNT = 'GCBLVGPIN443DEMEKE3BJLO67LR4EFL7Q5ZMV76RHQU625LKNZL6USRV';
const EVM = '0x52908400098527886E0F7030069857D2E4169EE7';
const NOW = 1_800_000_000_000;
const EXPIRES = BigInt(NOW / 1000 + 86_400);

const body = (chain: string, contract: string, outcome: 'PASS' | 'FAIL' = 'PASS'): AttestationBody => ({
  v: 1,
  case_id: '42',
  job_ref: { chain, contract, job_id: '7' },
  spec_hash: SPEC,
  deliverable_hash: WORK,
  tier: 'low',
  outcome,
  counts: outcome === 'PASS' ? { approve: 3, reject: 1, abstain: 0 } : { approve: 0, reject: 4, abstain: 0 },
  stellar: { network: 'testnet', contract: 'CDEKPBGPL56FADRILDCOPZCJJWVZH6DLAGNZ4TUHYP23HWGLCNNLQYZX', ledger: 123456, tx_hash: '03'.repeat(32) },
  issued_at: 1766300000,
});
const request = (contract: string, over: Partial<JobRequest> = {}): JobRequest => ({
  contract,
  jobId: '7',
  specHash: SPEC,
  deliverableHash: WORK,
  tier: 'low',
  ...over,
});
const refusal = async (lane: JobLane, req: JobRequest): Promise<string> => {
  const e: unknown = await lane.checkJob(req).then(
    () => new Error('accepted'),
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(JobRefused);
  return (e as Error).message;
};

it('pays a Base wallet through Circle, with no other instructions', () => {
  const d = baseDestination(EVM);
  expect(d).toMatchObject({ domain: 6, mintRecipient: `0x${'0'.repeat(24)}${EVM.slice(2)}` });
  expect(d.hookData).toBe(`0x636374702d666f7277617264${'0'.repeat(40)}`);
  expect(() => baseDestination(WALLET)).toThrow('0x');
});

describe('Stellar', () => {
  const sent: { fn: string; args: unknown[] }[] = [];
  const lane = (job: Record<string, unknown> | undefined, over: Partial<Parameters<typeof createStellarLane>[0]> = {}) => {
    const view = job && {
      payout: scValToNative(payoutScVal(baseDestination(EVM))) as unknown,
      expires_at: EXPIRES,
      spec_hash: hexToBytes(SPEC),
      deliverable_hash: hexToBytes(WORK),
      tier: 1,
      status: 2,
      ...job,
    };
    const retval =
      view &&
      nativeToScVal(view, {
        type: { payout: ['symbol', null], expires_at: ['symbol', 'u64'], spec_hash: ['symbol'], deliverable_hash: ['symbol'], tier: ['symbol', 'u32'], status: ['symbol', 'u32'] },
      });
    return createStellarLane({
      server: {
        simulateTransaction: async () =>
          retval === undefined ? { error: 'HostError: Error(Contract, #1)' } : { result: { retval, auth: [] }, transactionData: {}, latestLedger: 1 },
      } as never,
      passphrase: 'Test SDF Network ; September 2015',
      escrow: ESCROW,
      submitter: {
        invoke: async (_c: string, fn: string, args: xdr.ScVal[]) => {
          sent.push({ fn, args: args.map((a) => scValToNative(a) as unknown) });
          return { txHash: 'tx', ledger: 1 };
        },
        lookupTransaction: async () => ({ status: 'NOT_FOUND' as const }),
      },
      now: () => NOW,
      ...over,
    });
  };

  it('accepts a job only when all of it matches', async () => {
    await lane({}).checkJob(request(ESCROW));
    expect(await refusal(lane({}), request(PROGRAM))).toContain('must be');
    expect(await refusal(lane(undefined), request(ESCROW))).toContain('does not exist');
    expect(await refusal(lane({ status: 1 }), request(ESCROW))).toContain('no submission');
    expect(await refusal(lane({}), request(ESCROW, { specHash: WORK }))).toContain('another brief');
    expect(await refusal(lane({}), request(ESCROW, { deliverableHash: SPEC }))).toContain('not the one submitted');
    expect(await refusal(lane({}), request(ESCROW, { tier: 'medium' }))).toContain('another tier');
    expect(await refusal(lane({ expires_at: BigInt(NOW / 1000 + 60) }), request(ESCROW))).toContain('too soon');
    for (const to of [stellarDestination(ACCOUNT), { ...baseDestination(EVM), domain: 99 }]) {
      const payout = scValToNative(payoutScVal(to)) as unknown;
      expect(await refusal(lane({ payout }), request(ESCROW))).toContain('does not serve');
    }
  });

  it('settles with the case, then forwards by job', async () => {
    const att = signAttestation(body('stellar-testnet', ESCROW), keys);
    expect(await lane({}).settle(att)).toBe('tx');
    expect(sent.pop()).toEqual({ fn: 'settle', args: [7n, 42n] });
    expect(await lane({ status: 3 }).settle(att)).toBeNull();
    expect(await lane({}).payoutOf(att)).toEqual({ account: '7', chain: 'base-sepolia' });
    expect(await lane({}).payoutOf({ ...att, outcome: 'FAIL' })).toBeUndefined();
    const here = scValToNative(payoutScVal({ account: ACCOUNT })) as unknown;
    expect(await lane({ payout: here }).payoutOf(att)).toBeUndefined();
    await lane({ status: 3 }).forward('7', () => {});
    expect(sent.pop()).toEqual({ fn: 'forward', args: [7n] });
  });

  it('is not sure about an unseen burn once the job says it is gone', async () => {
    expect(await lane({ status: 3 }).forwarded('tx', '7')).toBe(false);
    await expect(lane({ status: 4 }).forwarded('tx', '7')).rejects.toThrow('not visible');
  });

  it('counts the fee limit in seven decimals', () => {
    const [kind, d] = scValToNative(payoutScVal(baseDestination(EVM))) as [string, Record<string, unknown>];
    expect([kind, d['max_fee'], d['domain']]).toEqual(['Cctp', 1_000_000n, 6]);
  });
});

describe('Solana', () => {
  const evaluatorPk = publicKeys(keys).ed25519_pk;
  const evaluator = getAddressCodec().decode(hexToBytes(evaluatorPk));
  type Job = Parameters<typeof jobCodec.encode>[0];
  const there = async (chain: 'base' | 'stellar' | 'solana') => {
    const d = chain === 'base' ? baseDestination(EVM) : chain === 'stellar' ? stellarDestination(ACCOUNT) : await solanaDestination(WALLET);
    return {
      __kind: 'Cctp' as const,
      domain: d.domain,
      mintRecipient: hexToBytes(d.mintRecipient),
      destinationCaller: hexToBytes(d.destinationCaller),
      maxFee: d.maxFee,
      hookData: hexToBytes(d.hookData),
    };
  };
  async function lane(over: Partial<Job> | undefined, sent: Parameters<SolanaSender['send']>[0][] = []) {
    const job: Job = {
      discriminator: createHash('sha256').update('account:Job').digest().subarray(0, 8),
      id: 7n,
      client: WALLET as Job['client'],
      provider: WALLET as Job['client'],
      evaluator,
      mint: USDC_SOLANA,
      amount: 1_000_000n,
      expiresAt: EXPIRES,
      specHash: hexToBytes(SPEC),
      tier: 1,
      status: 1,
      bump: 255,
      deliverableHash: hexToBytes(WORK),
      payout: await there('base'),
      ...over,
    };
    // The account is as long as the longest job, so shorter ones end in zeros.
    const data = getBase64Decoder().decode(new Uint8Array([...jobCodec.encode(job), 0, 0, 0]));
    const real = await solanaSender('http://127.0.0.1:1', new Uint8Array(32).fill(5));
    const rpc = {
      getAccountInfo: () => ({ send: async () => ({ value: over === undefined ? null : { owner: PROGRAM, data: [data, 'base64'] } }) }),
      getSignaturesForAddress: () => ({ send: async () => [{ err: {}, signature: 'failed' }, { err: null, signature: 'burn' }] }),
    } as unknown as SolanaSender['rpc'];
    return createSolanaLane({
      rpcUrl: 'http://127.0.0.1:1',
      program: PROGRAM,
      settlerSk: '0x' + '05'.repeat(32),
      evaluatorPk,
      sender: { ...real, rpc, send: async (ixs) => (sent.push(ixs), 'sig'), statusOf: async () => null },
      now: () => NOW,
    });
  }

  it('accepts a job only when all of it matches', async () => {
    await (await lane({})).checkJob(request(PROGRAM));
    await (await lane({ payout: await there('stellar') })).checkJob(request(PROGRAM));
    expect(await refusal(await lane({}), request(ESCROW))).toContain('must be');
    expect(await refusal(await lane(undefined), request(PROGRAM))).toContain('does not exist');
    expect(await refusal(await lane({ evaluator: WALLET as Job['client'] }), request(PROGRAM))).toContain('evaluator');
    expect(await refusal(await lane({ mint: WALLET as Job['client'] }), request(PROGRAM))).toContain('USDC');
    expect(await refusal(await lane({ status: 0, deliverableHash: null }), request(PROGRAM))).toContain('no submission');
    expect(await refusal(await lane({}), request(PROGRAM, { specHash: WORK }))).toContain('another brief');
    expect(await refusal(await lane({}), request(PROGRAM, { deliverableHash: SPEC }))).toContain('not the one submitted');
    expect(await refusal(await lane({}), request(PROGRAM, { tier: 'high' }))).toContain('another tier');
    expect(await refusal(await lane({ expiresAt: BigInt(NOW / 1000) }), request(PROGRAM))).toContain('too soon');
    expect(await refusal(await lane({ payout: await there('solana') }), request(PROGRAM))).toContain('does not serve');
  });

  it('puts the signature check right before settle, and pays the right account', async () => {
    const sent: Parameters<SolanaSender['send']>[0][] = [];
    const pass = signAttestation(body('solana-devnet', PROGRAM), keys);
    expect(await (await lane({}, sent)).settle(pass)).toBe('sig');
    // The same digest as in the program's own test.
    const digest = ed25519Digest(body('solana-devnet', PROGRAM));
    const [check, settle] = sent[0]!;
    expect(sent[0]).toHaveLength(2);
    expect(Buffer.from(check!.data!.subarray(112)).equals(Buffer.from(digest))).toBe(true);
    expect(check!.data).toHaveLength(144);
    expect(settle!.accounts![2]!.address).toBe(PROGRAM); // no payee: CCTP is next

    const fail = signAttestation(body('solana-devnet', PROGRAM, 'FAIL'), keys);
    await (await lane({}, sent)).settle(fail);
    expect(sent[1]).toHaveLength(3); // opens the client's account first, if needed
    expect(sent[1]![2]!.accounts![2]!.address).toBe(await usdcAccountOf(WALLET));
    expect(await (await lane({ status: 3 }, sent)).settle(pass)).toBeNull();
    expect(sent).toHaveLength(2);
  });

  it('forwards once, and finds a burn somebody else sent', async () => {
    const sent: Parameters<SolanaSender['send']>[0][] = [];
    expect(await (await lane({ status: 2 }, sent)).forward('7', () => {})).toBe('sig');
    expect(sent[0]![0]!.accounts).toHaveLength(22);
    expect(await (await lane({ status: 3 }, sent)).forward('7', () => {})).toBe('burn');
    expect(sent).toHaveLength(1);
    expect(await (await lane({ status: 2 })).forwarded('sig', '7')).toBe(false);
    await expect((await lane({ status: 3 })).forwarded('sig', '7')).rejects.toThrow('not visible');
  });
});
