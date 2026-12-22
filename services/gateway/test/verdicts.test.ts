/** Verdict service and webhook delivery against a fake chain and receiver. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Keypair, nativeToScVal, StrKey, xdr } from '@stellar/stellar-sdk';
import { publicKeys, verifyAttestation } from '@evalnet/attestation';
import { hexToBytes } from '@evalnet/evaluator';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JsonStore, type CaseRecord } from '../src/store.js';
import { pollVerdicts, type VerdictDeps } from '../src/verdicts.js';
import {
  deliverWebhooks,
  isPublicAddress,
  MAX_ATTEMPTS,
  parseCallbackUrl,
  resolvePublic,
  type Requester,
} from '../src/webhook.js';

const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 9));
const keys = { ed25519Sk: '0x' + '11'.repeat(32), secp256k1Sk: '0x' + '22'.repeat(32) };
const trusted = publicKeys(keys);
const SPEC = 'aa'.repeat(32);
const DELIVERABLE = 'bb'.repeat(32);

let dir: string;
let store: JsonStore;
let logs: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'evalnet-gw-verdict-'));
  store = new JsonStore(dir);
  logs = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function record(over: Partial<CaseRecord> = {}): CaseRecord {
  return {
    case_id: '42',
    job_id: 'job-1',
    tier: 'low',
    spec_hash: '0x' + SPEC,
    deliverable_hash: '0x' + DELIVERABLE,
    ciphertext_cid: 'cid',
    content_key_hex: 'c0'.repeat(32),
    content_nonce_hex: 'd0'.repeat(24),
    gateway_salt_hex: 'e0'.repeat(32),
    opened_ledger: 100,
    tx_hash: 'f'.repeat(64),
    created_at: 1,
    contract: CONTRACT,
    ...over,
  };
}

interface Chain {
  phase?: number;
  spec?: string;
  outcome?: number;
  approve?: number;
  reject?: number;
  /** Event values; null = the event is not there (yet). */
  event?: [number, number, number, number] | null;
  contract?: string;
}

const u32 = (v: number): xdr.ScVal => nativeToScVal(v, { type: 'u32' });
/** A contract struct, with the integer types the contract really uses. */
const struct = (fields: Record<string, xdr.ScVal>): xdr.ScVal =>
  xdr.ScVal.scvMap(
    Object.entries(fields).map(
      ([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val }),
    ),
  );

function chain(o: Chain = {}): VerdictDeps['server'] {
  const { outcome = 1, approve = 3, reject = 1 } = o;
  const event = o.event === undefined ? [outcome, approve, reject, 4 - approve - reject] : o.event;
  const ev = (caseId: bigint, values: number[]) => ({
    ledger: 150,
    txHash: '1'.repeat(64),
    inSuccessfulContractCall: true,
    value: xdr.ScVal.scvVec([
      nativeToScVal(caseId, { type: 'u64' }),
      ...values.map(u32),
    ]),
  });
  return {
    async simulateTransaction() {
      return {
        result: {
          retval: struct({
            case_id: nativeToScVal(42n, { type: 'u64' }),
            job_ref: struct({
              chain: u32(4),
              contract: nativeToScVal(o.contract ?? 'https://gw.example'),
              job_id: nativeToScVal('job-1'),
            }),
            spec_hash: xdr.ScVal.scvBytes(Buffer.from(o.spec ?? SPEC, 'hex')),
            deliverable_hash: xdr.ScVal.scvBytes(Buffer.from(DELIVERABLE, 'hex')),
            tier: u32(1),
            phase: u32(o.phase ?? 5),
            approve: u32(approve),
            reject: u32(reject),
            outcome: u32(outcome),
          }),
        },
      };
    },
    async getEvents(req: { cursor?: string }) {
      // The first page ends before the event, as a long scan would.
      const last = req.cursor !== undefined;
      return {
        events: last && event !== null ? [ev(41n, [2, 0, 4, 0]), ev(42n, event)] : [],
        cursor: `${(BigInt(last ? 200 : 120) << 32n).toString()}-0`,
        latestLedger: 200,
      };
    },
  } as never;
}

const deps = (server: VerdictDeps['server']): VerdictDeps => ({
  server,
  passphrase: 'Test SDF Network ; September 2015',
  caseManagerId: CONTRACT,
  store,
  keys,
  log: (m) => logs.push(m),
});

describe('pollVerdicts', () => {
  it('signs a finalized case once and keeps the attestation across a restart', async () => {
    store.putCase(record());
    await pollVerdicts(deps(chain()));
    const att = store.getCase('42')!.attestation!;
    expect(att).toMatchObject({
      case_id: '42',
      outcome: 'PASS',
      counts: { approve: 3, reject: 1, abstain: 0 },
      job_ref: { chain: 'web2', contract: 'https://gw.example', job_id: 'job-1' },
      stellar: { contract: CONTRACT, ledger: 150, tx_hash: '1'.repeat(64) },
    });
    const opts = { ed25519Pk: trusted.ed25519_pk, secp256k1Addr: trusted.secp256k1_addr };
    expect(verifyAttestation(att, opts)).toEqual({ valid: true, reasons: [] });
    expect(store.getCase('42')!.webhook).toBeUndefined();

    store = new JsonStore(dir);
    await pollVerdicts(deps(chain({ outcome: 2, approve: 0, reject: 4 })));
    expect(store.getCase('42')!.attestation).toEqual(att);
  });

  it('counts members that did not reveal as abstaining', async () => {
    store.putCase(record());
    await pollVerdicts(deps(chain({ outcome: 3, approve: 2, reject: 0 })));
    expect(store.getCase('42')!.attestation).toMatchObject({
      outcome: 'INCONCLUSIVE',
      counts: { approve: 2, reject: 0, abstain: 2 },
    });
  });

  it.each<[string, Chain, RegExp]>([
    ['a different brief hash on-chain', { spec: 'cc'.repeat(32) }, /hashes differ/],
    ['an event that disagrees with get_case', { event: [2, 1, 3, 0] }, /event differs/],
    ['an outcome the counts do not support', { outcome: 1, approve: 1, reject: 3 }, /outcome must be/],
    ['a job origin that is not https', { contract: 'http://gw.example' }, /https gateway origin/],
  ])('refuses to sign %s', async (_name, o, reason) => {
    store.putCase(record({ callback_url: 'https://hook.example/' }));
    await pollVerdicts(deps(chain(o)));
    const rec = store.getCase('42')!;
    expect(rec.attestation).toBeUndefined();
    expect(rec.webhook).toBeUndefined();
    expect(rec.verdict_state).toBe('refused');
    expect(logs.join()).toMatch(reason);
  });

  it('keeps following a case whose event is not available yet, logging it once', async () => {
    store.putCase(record());
    await pollVerdicts(deps(chain({ event: null })));
    await pollVerdicts(deps(chain({ event: null })));
    expect(logs).toHaveLength(1);
    await pollVerdicts(deps(chain()));
    expect(store.getCase('42')!.verdict_state).toBe('attested');
  });

  it('reports phases, stops at cancelled, and ignores cases of other contracts', async () => {
    store.putCase(record());
    store.putCase(record({ case_id: '7', contract: undefined }));
    await pollVerdicts(deps(chain({ phase: 3 })));
    expect(store.getCase('42')!.phase).toBe('Committing');
    expect(store.getCase('7')!.phase).toBeUndefined();
    await pollVerdicts(deps(chain({ phase: 6 })));
    expect(store.getCase('42')).toMatchObject({ phase: 'Cancelled', verdict_state: 'cancelled' });
    expect(store.getCase('42')!.attestation).toBeUndefined();
  });
});

describe('deliverWebhooks', () => {
  const seed = hexToBytes(keys.ed25519Sk);
  const attested = async (): Promise<void> => {
    store.putCase(record({ callback_url: 'https://hook.example/in?x=1' }));
    await pollVerdicts(deps(chain()));
  };

  it('posts the signed raw body to the checked address, once', async () => {
    await attested();
    const sent: Parameters<Requester>[0][] = [];
    const run = (): Promise<void> =>
      deliverWebhooks({
        store,
        ed25519Seed: seed,
        log: (m) => logs.push(m),
        resolve: async () => ['93.184.216.34'],
        post: async (r) => {
          sent.push(r);
          return 204;
        },
      });
    await run();
    await run();
    expect(sent).toHaveLength(1);
    const { address, url, body, headers } = sent[0]!;
    expect([address, url.href]).toEqual(['93.184.216.34', 'https://hook.example/in?x=1']);
    expect(JSON.parse(body.toString())).toEqual({
      event: 'verdict',
      attestation: store.getCase('42')!.attestation,
    });
    const pk = Keypair.fromPublicKey(
      StrKey.encodeEd25519PublicKey(Buffer.from(trusted.ed25519_pk.slice(2), 'hex')),
    );
    const digest = createHash('sha256').update(body).digest();
    expect(pk.verify(digest, Buffer.from(headers['x-evalnet-signature']!, 'hex'))).toBe(true);
    expect(store.getCase('42')!.webhook).toMatchObject({ state: 'delivered', attempts: 1 });
  });

  it('backs off across restarts, treats a redirect as failure, and gives up after 6 attempts', async () => {
    await attested();
    let now = 1000;
    let calls = 0;
    for (let i = 0; i < 20; i++) {
      store = new JsonStore(dir);
      const before = calls;
      await deliverWebhooks({
        store,
        ed25519Seed: seed,
        log: () => {},
        resolve: async () => ['93.184.216.34'],
        post: async () => {
          calls++;
          return 302;
        },
        now: () => now,
      });
      const next = store.getCase('42')!.webhook!.next_at;
      if (calls > before && next > 0) expect(next).toBeGreaterThan(now);
      now += i % 2 === 0 ? 1 : 10_000_000; // too early, then due
    }
    expect(calls).toBe(MAX_ATTEMPTS);
    expect(store.getCase('42')!.webhook).toMatchObject({ state: 'failed', attempts: MAX_ATTEMPTS });
  });

  it('never connects when the host turned private after the request was accepted', async () => {
    await attested();
    let calls = 0;
    await deliverWebhooks({
      store,
      ed25519Seed: seed,
      log: (m) => logs.push(m),
      resolve: async () => ['93.184.216.34', '10.0.0.5'],
      post: async () => ++calls,
    });
    expect(calls).toBe(0);
    expect(logs.join()).toContain('public address');
  });
});

describe('callback address rules', () => {
  it('accepts only public addresses', () => {
    for (const ip of ['93.184.216.34', '8.8.8.8', '172.15.0.1', '2606:4700::1111']) {
      expect(isPublicAddress(ip), ip).toBe(true);
    }
    for (const ip of [
      '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1',
      '192.168.1.1', '192.0.2.1', '198.18.0.1', '224.0.0.1', '240.0.0.1', '255.255.255.255',
      '::', '::1', 'fc00::1', 'fd12::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8',
      '64:ff9b::a00:1', '2002:7f00:1::', '2001:db8::1', '2001::1', 'not-an-ip', '',
    ]) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
  });

  it('refuses other schemes, ports, credentials, and disguised or private hosts', async () => {
    for (const bad of ['http://a.example/', 'https://a.example:8443/', 'https://u:p@a.example/', 'ftp://a']) {
      expect(() => parseCallbackUrl(bad), bad).toThrow();
    }
    const dns = async (): Promise<string[]> => {
      throw new Error('literal addresses need no DNS');
    };
    for (const host of ['127.0.0.1', '2130706433', '0x7f.1', '[::1]', '[::ffff:10.0.0.1]']) {
      await expect(resolvePublic(parseCallbackUrl(`https://${host}/`), dns), host).rejects.toThrow(
        /public address/,
      );
    }
    await expect(resolvePublic(new URL('https://a.example/'), async () => [])).rejects.toThrow();
  });
});
