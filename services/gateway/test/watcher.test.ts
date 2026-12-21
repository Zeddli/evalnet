/**
 * Envelope watcher tests (T5-H2a):
 *  - selected → envelope wraps the content key for exactly the selected members;
 *    the node's openEnvelope succeeds for every member with its secret.
 *  - replacement (re-emitted selected with new members) adds wraps for the new
 *    members and keeps the existing ones; openEnvelope succeeds for all.
 *  - unknown case (not opened by this gateway) is ignored.
 *  - first run persists the start ledger from the chain tip and wraps nothing.
 *
 * Hand-built ("case","selected") events feed a fake EventsRpc; a fake registry
 * returns real X25519 pks generated with tweetnacl. The round trip is proven
 * with openEnvelope from @evalnet/evaluator (the node's code path).
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Address, Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { box } from 'tweetnacl';
import {
  buildEnvelope,
  bytesToHex,
  openEnvelope,
  sealContent,
  type EnvelopeContent,
  type EventsRpc,
  type GetEventsRequestLike,
  type WatchEvent,
  type WatchPage,
} from '@evalnet/evaluator';
import { JsonStore, type CaseRecord } from '../src/store.js';
import {
  pollEnvelopeWatch,
  wrapEnvelopeForCase,
  type RegistryReader,
} from '../src/watcher.js';

const CONTRACT = 'CBSQFD7IJH34F3YMHAXDUILYNGCGGPB6VHU4T2IWJ7F3BZU5NQQHSOMY';

/** A valid IF-5 brief (satisfies briefSchema) used to seal the test content. */
const testBrief = {
  v: 1 as const,
  title: 'Competitor analysis',
  criteria: [
    {
      id: 'c1',
      text: 'Returns valid JSON',
      must: true,
      check: 'mech' as const,
      mech_spec: { kind: 'json_schema' as const, schema: { type: 'object' } },
    },
  ],
  format: { mime: ['application/json'], max_bytes: 1024 },
  deadline: 4102444800,
};

const content: EnvelopeContent = {
  brief: testBrief,
  deliverable: { mime: 'application/json', bytes_b64: Buffer.from('{"answer":42}').toString('base64') },
};

/** Member operator G… address → its X25519 (pk, sk) pair. */
interface MemberKey {
  address: string;
  pk: Uint8Array;
  sk: Uint8Array;
}
function member(): MemberKey {
  const kp = box.keyPair();
  return { address: Keypair.random().publicKey(), pk: kp.publicKey, sk: kp.secretKey };
}

// --- fixture builders (hand-built with scVal helpers, like evaluator/test/watcher.test.ts) ---

/** ("case","selected") data vec: (case_id: u64, members, committee_root). */
function selectedValue(caseId: number, members: string[]): xdr.ScVal {
  return xdr.ScVal.scvVec([
    nativeToScVal(BigInt(caseId), { type: 'u64' }),
    xdr.ScVal.scvVec(members.map((m) => new Address(m).toScVal())),
    xdr.ScVal.scvBytes(Buffer.alloc(32, caseId)),
  ]);
}

function selectedEvent(ledger: number, caseId: number, members: string[]): WatchEvent {
  return {
    id: `evt-${ledger}-${caseId}`,
    type: 'contract',
    ledger,
    contractId: CONTRACT,
    topic: [xdr.ScVal.scvSymbol('case'), xdr.ScVal.scvSymbol('selected')],
    value: selectedValue(caseId, members),
  };
}

function page(events: WatchEvent[], latestLedger = 200): WatchPage {
  return { events, latestLedger, oldestLedger: 10, cursor: `cursor-${latestLedger}` };
}

function fakeEvents(pages: WatchPage[]): EventsRpc & { calls: GetEventsRequestLike[] } {
  const calls: GetEventsRequestLike[] = [];
  let i = 0;
  return {
    calls,
    async getEvents(req: GetEventsRequestLike) {
      calls.push(req);
      const p = pages[Math.min(i, pages.length - 1)]!;
      i++;
      return p;
    },
    async getLatestLedger() {
      return { sequence: 100 };
    },
  };
}

function fakeRegistry(byAddr: Map<string, MemberKey>): RegistryReader {
  return {
    async getEvaluator(operator: string) {
      const k = byAddr.get(operator);
      if (!k) throw new Error(`fake registry: unknown operator ${operator}`);
      return { x25519_pk: k.pk };
    },
  };
}

/** Build a CaseRecord as it exists right after open_case (empty wraps, cid set). */
function makeCase(caseId: string): { rec: CaseRecord; ciphertext: Uint8Array } {
  const sealed = sealContent(content);
  const ciphertext = sealed.ciphertext;
  const rec: CaseRecord = {
    case_id: caseId,
    job_id: 'job-' + caseId,
    tier: 'medium',
    spec_hash: sealed.spec_hash,
    deliverable_hash: sealed.deliverable_hash,
    ciphertext_cid: 'bafy-cid-' + caseId,
    envelope: buildEnvelope(sealed, 'bafy-cid-' + caseId),
    content_key_hex: Buffer.from(sealed.contentKey).toString('hex'),
    content_nonce_hex: Buffer.from(sealed.contentNonce).toString('hex'),
    gateway_salt_hex: '11'.repeat(32),
    opened_ledger: 100,
    tx_hash: 'ff'.repeat(32),
    created_at: 1766300000,
  };
  return { rec, ciphertext };
}

let dir: string;
let store: JsonStore;
let ciphertextByCase: Map<string, Uint8Array>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'evalnet-gw-watch-'));
  store = new JsonStore(dir);
  ciphertextByCase = new Map();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function seedCase(caseId: string): MemberKey[] {
  const { rec, ciphertext } = makeCase(caseId);
  store.putCase(rec);
  ciphertextByCase.set(caseId, ciphertext);
  // No members yet — returned by the per-test event; placeholder empty.
  return [];
}

function depsWith(
  pages: WatchPage[],
  byAddr: Map<string, MemberKey>,
): Parameters<typeof pollEnvelopeWatch>[0] {
  return {
    events: fakeEvents(pages),
    registry: fakeRegistry(byAddr),
    store,
    caseManagerId: CONTRACT,
    pinataJwt: 'test-jwt',
    pinJsonFn: async () => 'bafy-env-' + Math.random().toString(36).slice(2),
  };
}

describe('wrapEnvelopeForCase (pure)', () => {
  it('wraps the content key for exactly the selected members (no extras kept)', () => {
    const { rec, ciphertext } = makeCase('5');
    const m1 = member();
    const m2 = member();
    const memberPks = {
      [m1.address]: bytesToHex(m1.pk),
      [m2.address]: bytesToHex(m2.pk),
    };
    const { envelope, added } = wrapEnvelopeForCase(rec, memberPks);

    expect(added.sort()).toEqual([m1.address, m2.address].sort());
    expect(Object.keys(envelope.content_key_wrapped).sort()).toEqual(
      [m1.address, m2.address].sort(),
    );
    expect(envelope.ciphertext_cid).toBe(rec.ciphertext_cid);
    expect(envelope.content_nonce).toBe('0x' + rec.content_nonce_hex);
    expect(envelope.spec_hash).toBe(rec.spec_hash);
    expect(envelope.deliverable_hash).toBe(rec.deliverable_hash);

    // The node's openEnvelope succeeds for every member with its secret.
    for (const m of [m1, m2]) {
      const opened = openEnvelope(envelope, ciphertext, m.address, bytesToHex(m.sk));
      expect(opened.brief).toEqual(testBrief);
      expect(Buffer.from(opened.deliverable.bytes_b64, 'base64').toString()).toBe('{"answer":42}');
    }
  });

  it('replacement adds wraps for new members and keeps existing ones', () => {
    const { rec, ciphertext } = makeCase('6');
    const a = member();
    const b = member();
    const c = member();

    // First selection: [A, B].
    const first = wrapEnvelopeForCase(rec, {
      [a.address]: bytesToHex(a.pk),
      [b.address]: bytesToHex(b.pk),
    });
    expect(Object.keys(first.envelope.content_key_wrapped).sort()).toEqual(
      [a.address, b.address].sort(),
    );

    // Re-emitted selected (replacement draw): [B, C]. A is gone but keeps its wrap.
    const second = wrapEnvelopeForCase(
      { ...rec, envelope: first.envelope },
      {
        [b.address]: bytesToHex(b.pk),
        [c.address]: bytesToHex(c.pk),
      },
    );
    expect(second.added).toEqual([c.address]);
    expect(Object.keys(second.envelope.content_key_wrapped).sort()).toEqual(
      [a.address, b.address, c.address].sort(),
    );

    // All three members (including the removed A) can still open the envelope.
    for (const m of [a, b, c]) {
      expect(() => openEnvelope(second.envelope, ciphertext, m.address, bytesToHex(m.sk))).not.toThrow();
    }
  });

  it('is idempotent when the same member set is re-wrapped (no new wraps)', () => {
    const { rec } = makeCase('7');
    const a = member();
    const pks = { [a.address]: bytesToHex(a.pk) };
    const first = wrapEnvelopeForCase(rec, pks);
    const second = wrapEnvelopeForCase({ ...rec, envelope: first.envelope }, pks);
    expect(second.added).toEqual([]);
    // The existing wrap is untouched (same bytes).
    expect(second.envelope.content_key_wrapped[a.address]).toEqual(first.envelope.content_key_wrapped[a.address]);
  });
});

describe('pollEnvelopeWatch', () => {
  it('first run persists the start ledger from the tip and wraps nothing', async () => {
    const m1 = member();
    const byAddr = new Map([[m1.address, m1]]);
    const res = await pollEnvelopeWatch(depsWith([page([selectedEvent(150, 5, [m1.address])])], byAddr));
    expect(res.wrapped).toEqual([]);
    expect(res.skipped).toEqual([]);
    expect(res.latestLedger).toBe(100);
    expect(store.getEnvelopeStartLedger()).toBe(100);
  });

  it('wraps and pins the envelope for a known case; openEnvelope succeeds for every member', async () => {
    seedCase('8');
    const a = member();
    const b = member();
    const c = member();
    const byAddr = new Map([
      [a.address, a],
      [b.address, b],
      [c.address, c],
    ]);
    store.setEnvelopeStartLedger(140);

    const res = await pollEnvelopeWatch(
      depsWith([page([selectedEvent(150, 8, [a.address, b.address, c.address])], 170)], byAddr),
    );

    expect(res.wrapped).toEqual(['8']);
    expect(res.skipped).toEqual([]);
    expect(store.getEnvelopeStartLedger()).toBe(170);

    const rec = store.getCase('8')!;
    expect(rec.envelope_cid).toMatch(/^bafy-env-/);
    expect(Object.keys(rec.envelope!.content_key_wrapped).sort()).toEqual(
      [a.address, b.address, c.address].sort(),
    );

    const ciphertext = ciphertextByCase.get('8')!;
    for (const m of [a, b, c]) {
      const opened = openEnvelope(rec.envelope!, ciphertext, m.address, bytesToHex(m.sk));
      expect(opened.brief).toEqual(testBrief);
    }
  });

  it('ignores selected events for cases this gateway did not open', async () => {
    seedCase('8'); // only case 8 is known
    const a = member();
    const byAddr = new Map([[a.address, a]]);
    store.setEnvelopeStartLedger(140);

    const res = await pollEnvelopeWatch(
      depsWith([page([selectedEvent(150, 999, [a.address])], 170)], byAddr),
    );

    expect(res.wrapped).toEqual([]);
    expect(res.skipped).toEqual([]);
    expect(store.getCase('999')).toBeUndefined();
    // Start ledger still advances.
    expect(store.getEnvelopeStartLedger()).toBe(170);
  });

  it('replacement (re-emitted selected) adds wraps for new members and keeps existing', async () => {
    seedCase('9');
    const a = member();
    const b = member();
    const c = member();
    const byAddr = new Map([
      [a.address, a],
      [b.address, b],
      [c.address, c],
    ]);
    store.setEnvelopeStartLedger(140);

    // Cycle 1: selection [A, B].
    const deps = depsWith(
      [
        page([selectedEvent(150, 9, [a.address, b.address])], 170),
        page([selectedEvent(180, 9, [b.address, c.address])], 200), // replacement: A out, C in
      ],
      byAddr,
    );
    const first = await pollEnvelopeWatch(deps);
    expect(first.wrapped).toEqual(['9']);
    let rec = store.getCase('9')!;
    expect(Object.keys(rec.envelope!.content_key_wrapped).sort()).toEqual(
      [a.address, b.address].sort(),
    );

    // Cycle 2: the start ledger advanced to 170, so the second page is fetched.
    const second = await pollEnvelopeWatch(deps);
    expect(second.wrapped).toEqual(['9']);
    expect(second.skipped).toEqual([]);
    rec = store.getCase('9')!;
    expect(Object.keys(rec.envelope!.content_key_wrapped).sort()).toEqual(
      [a.address, b.address, c.address].sort(),
    );

    // All three members (including removed A) can still open the final envelope.
    const ciphertext = ciphertextByCase.get('9')!;
    for (const m of [a, b, c]) {
      const opened = openEnvelope(rec.envelope!, ciphertext, m.address, bytesToHex(m.sk));
      expect(opened.brief).toEqual(testBrief);
    }
  });

  it('skips re-pinning when the wrapped member set is already complete', async () => {
    seedCase('10');
    const a = member();
    const byAddr = new Map([[a.address, a]]);
    store.setEnvelopeStartLedger(140);

    let pinCalls = 0;
    const deps = depsWith(
      [
        page([selectedEvent(150, 10, [a.address])], 170),
        page([selectedEvent(180, 10, [a.address])], 200), // inclusive-range replay, same member
      ],
      byAddr,
    );
    deps.pinJsonFn = async () => {
      pinCalls += 1;
      return 'bafy-env-' + pinCalls;
    };

    await pollEnvelopeWatch(deps);
    await pollEnvelopeWatch(deps);
    expect(pinCalls).toBe(1); // pinned once; second cycle was a no-op skip
    const rec = store.getCase('10')!;
    expect(rec.envelope_cid).toBe('bafy-env-1');
  });
});
