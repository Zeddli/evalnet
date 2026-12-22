/** node:withdraw offline tests: fake pool and relayer, real witness code. */
import { Keypair, nativeToScVal, scValToNative, StrKey, xdr } from '@stellar/stellar-sdk';
import { poseidon, toFieldBytes, notePath } from '@evalnet/zk';
import { describe, expect, it } from 'vitest';
import type { Keystore } from '../src/node/keystore.js';
import { createWitnessFakeProver, createWorkerProver } from '../src/node/prover.js';
import { parseArgs, recipientHash, withdrawNotes, type WithdrawDeps } from '../src/node/withdraw.js';

const POOL = StrKey.encodeContract(Buffer.alloc(32, 7));
const CASE_MANAGER = StrKey.encodeContract(Buffer.alloc(32, 8));
const AMOUNT = 2_333_333n;
const OPERATOR = Keypair.random().publicKey();
const fresh = (): string => Keypair.random().publicKey();
const bytes = (v: bigint): Buffer => Buffer.from(toFieldBytes(v).slice(2), 'hex');

interface Setup {
  /** Our notes in the pool, by case id. */
  ours?: number[];
  /** Notes by other evaluators, same amount. */
  others?: number;
  spent?: number[];
  /** Claimed in the keystore but missing from the pool / the CaseManager. */
  notInPool?: number[];
  unknownCase?: number[];
  wrongRoot?: boolean;
  wrongRecipientHash?: boolean;
  submitError?: string;
}

async function setup(o: Setup = {}) {
  const ours = o.ours ?? [1];
  const secretOf = (id: number): bigint => BigInt(5000 + id);
  const nullifierOf = (id: number): bigint => BigInt(9000 + id);
  const leaves: bigint[] = [];
  for (let i = 0; i < (o.others ?? 4); i++) leaves.push(await poseidon([BigInt(i + 1), AMOUNT, 3n]));
  for (const id of ours) leaves.push(await poseidon([secretOf(id), AMOUNT, nullifierOf(id)]));
  const root = leaves.length > 0 ? (await notePath(leaves, 0)).root : 0n;
  const spent = new Set<string>();
  for (const id of o.spent ?? []) {
    spent.add(toFieldBytes(await poseidon([secretOf(id), nullifierOf(id)])));
  }

  const cases = Object.fromEntries(
    [...ours, ...(o.notInPool ?? []), ...(o.unknownCase ?? [])].map((id) => [
      String(id),
      {
        status: 'claimed',
        note_secret: toFieldBytes(secretOf(id)),
        nullifier: toFieldBytes(nullifierOf(id)),
      },
    ]),
  );

  const simulate = (fn: string, args: xdr.ScVal[]): xdr.ScVal => {
    const a = args.map((x) => scValToNative(x) as unknown);
    switch (fn) {
      case 'get_case':
        if ((o.unknownCase ?? []).includes(Number(a[0]))) {
          throw new Error('HostError: Error(Contract, #3)');
        }
        return nativeToScVal({ per_winner_payout: AMOUNT });
      case 'get_leaves': {
        const start = Number(a[0]);
        return xdr.ScVal.scvVec(
          leaves.slice(start, start + Number(a[1])).map((l) => xdr.ScVal.scvBytes(bytes(l))),
        );
      }
      case 'is_known_root':
        return xdr.ScVal.scvBool(
          !o.wrongRoot && Buffer.from(a[0] as Uint8Array).equals(bytes(root)),
        );
      case 'is_spent':
        return xdr.ScVal.scvBool(
          spent.has('0x' + Buffer.from(a[0] as Uint8Array).toString('hex')),
        );
      case 'recipient_hash':
        return xdr.ScVal.scvBytes(
          o.wrongRecipientHash
            ? Buffer.alloc(32)
            : Buffer.from(recipientHash(a[0] as string, POOL).slice(2), 'hex'),
        );
      default:
        throw new Error(`unexpected call ${fn}`);
    }
  };

  const logs: string[] = [];
  const calls: Array<{ contractId: string; fn: string; args: unknown[] }> = [];
  const deps: WithdrawDeps = {
    config: {
      STELLAR_NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
      CASE_MANAGER_ID: CASE_MANAGER,
    },
    poolId: POOL,
    keystore: { snapshot: () => ({ cases }) } as unknown as Keystore,
    operator: OPERATOR,
    server: {
      async simulateTransaction(tx: {
        operations: Array<{
          func: { invokeContract: { functionName: { toString(): string }; args: xdr.ScVal[] } };
        }>;
      }) {
        const call = tx.operations[0]!.func.invokeContract;
        try {
          return { result: { retval: simulate(call.functionName.toString(), call.args) } };
        } catch (e) {
          return { error: (e as Error).message };
        }
      },
      async getHealth() {
        return { oldestLedger: 1 };
      },
      async getEvents() {
        return {
          events: leaves.map((l, i) => ({
            value: xdr.ScVal.scvVec([
              nativeToScVal(i, { type: 'u32' }),
              xdr.ScVal.scvBytes(bytes(l)),
              nativeToScVal(AMOUNT, { type: 'i128' }),
              xdr.ScVal.scvBytes(bytes(root)),
            ]),
          })),
          cursor: `${(1000n << 32n).toString()}-0`,
          latestLedger: 1000,
        };
      },
    } as never,
    prover: createWitnessFakeProver({
      a: '0x' + 'aa'.repeat(64),
      b: '0x' + 'bb'.repeat(128),
      c: '0x' + 'cc'.repeat(64),
    }),
    submit: async (contractId, fn, args) => {
      if (o.submitError) throw new Error(o.submitError);
      const native = args.map((x) => scValToNative(x) as unknown);
      calls.push({ contractId, fn, args: native });
      spent.add('0x' + Buffer.from(native[1] as Uint8Array).toString('hex'));
      return { txHash: `tx${calls.length}` };
    },
    log: (m) => logs.push(m),
    pause: async () => {},
  };
  const secretsOf = async (id: number): Promise<string[]> => {
    const all = [secretOf(id), nullifierOf(id), await poseidon([secretOf(id), nullifierOf(id)])];
    return all.flatMap((v) => [v.toString(), toFieldBytes(v)]);
  };
  return { deps, logs, calls, root, secretsOf };
}

describe('withdrawNotes', () => {
  it('withdraws a note to the given address and a rerun does nothing', async () => {
    const { deps, logs, calls, root, secretsOf } = await setup();
    const to = fresh();
    expect(await withdrawNotes(deps, { recipients: [to] })).toEqual(['tx1']);
    expect(calls).toHaveLength(1);
    const { contractId, fn, args } = calls[0]!;
    expect([contractId, fn]).toEqual([POOL, 'withdraw']);
    expect(Buffer.from(args[0] as Uint8Array)).toEqual(bytes(root));
    expect(args.slice(2, 4)).toEqual([to, AMOUNT]);

    for (const s of await secretsOf(1)) expect(logs.join('\n')).not.toContain(s);
    expect(logs.filter((l) => l.includes('tx1'))).toEqual([`withdrew ${AMOUNT} (tx tx1)`]);

    expect(await withdrawNotes(deps, { recipients: [fresh()] })).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('pays each note to its own address and reads more than one page of leaves', async () => {
    const { deps, calls } = await setup({ ours: [1, 2, 3], others: 120 });
    const recipients = [fresh(), fresh()];
    await withdrawNotes(deps, { recipients });
    expect(calls.map((c) => c.args[2])).toEqual(recipients);
    expect(calls.map((c) => Buffer.from(c.args[1] as Uint8Array).toString('hex'))).toSatisfy(
      (n: string[]) => new Set(n).size === 2,
    );
  });

  it('skips notes that are spent, missing from the pool, or from another deployment', async () => {
    const { deps, calls, logs } = await setup({
      ours: [1],
      spent: [1],
      notInPool: [2],
      unknownCase: [3],
    });
    expect(await withdrawNotes(deps, { recipients: [fresh()] })).toEqual([]);
    expect(calls).toEqual([]);
    expect(logs).toContain('nothing to withdraw');
  });

  it('refuses the operator account, the pool, and a reused address', async () => {
    const { deps, calls } = await setup({ ours: [1, 2] });
    const to = fresh();
    await expect(withdrawNotes(deps, { recipients: [OPERATOR] })).rejects.toThrow(/operator/);
    await expect(withdrawNotes(deps, { recipients: [POOL] })).rejects.toThrow(/pool itself/);
    await expect(withdrawNotes(deps, { recipients: [to, to] })).rejects.toThrow(/differ/);
    expect(calls).toEqual([]);
  });

  it('refuses a small anonymity set unless told otherwise', async () => {
    const { deps, calls, logs } = await setup({ others: 1 });
    await expect(withdrawNotes(deps, { recipients: [fresh()] })).rejects.toThrow(/only 2 recent/);
    expect(calls).toEqual([]);
    await withdrawNotes(deps, { recipients: [fresh()], allowSmallSet: true });
    expect(calls).toHaveLength(1);
    expect(logs.some((l) => l.startsWith('warning: only 2 recent'))).toBe(true);
  });

  it('refuses when the pool disagrees on the root or the recipient hash', async () => {
    for (const o of [{ wrongRoot: true }, { wrongRecipientHash: true }]) {
      const { deps, calls } = await setup(o);
      await expect(withdrawNotes(deps, { recipients: [fresh()] })).rejects.toThrow(
        /does not match its root|recipient hash differs/,
      );
      expect(calls).toEqual([]);
    }
  });

  it('dry run submits nothing; a relayer failure leaves the note withdrawable', async () => {
    const { deps, calls } = await setup();
    expect(await withdrawNotes(deps, { recipients: [fresh()], dryRun: true })).toEqual([]);
    expect(calls).toEqual([]);
    const submit = deps.submit;
    deps.submit = async () => {
      throw new Error('relayer down');
    };
    await expect(withdrawNotes(deps, { recipients: [fresh()] })).rejects.toThrow('relayer down');
    deps.submit = submit;
    expect(await withdrawNotes(deps, { recipients: [fresh()] })).toEqual(['tx1']);
  });

  it('proves with the canonical keys through the real worker', async () => {
    const { deps, calls } = await setup();
    deps.prover = createWorkerProver();
    await withdrawNotes(deps, { recipients: [fresh()] });
    expect(calls).toHaveLength(1);
  }, 120_000);
});

describe('parseArgs', () => {
  it('parses addresses and flags, and rejects bad input', () => {
    expect(parseArgs(['--to', 'GA', '--to', 'GB', '--max-delay', '5', '--dry-run'])).toEqual({
      recipients: ['GA', 'GB'],
      maxDelaySeconds: 5,
      allowSmallSet: false,
      dryRun: true,
    });
    for (const bad of [[], ['--to'], ['--to', 'GA', '--max-delay', '-1'], ['--nope']]) {
      expect(() => parseArgs(bad)).toThrow();
    }
  });
});
