/**
 * Watcher tests: getEvents decoding from hand-built scVal fixtures
 * (deployments/testnet.json has no CASE_MANAGER yet, so no recorded
 * response exists), member filtering, idempotent replacement handling.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Address, nativeToScVal, scValToNative, xdr, Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import {
  decodeSelectedEvents,
  pollOnce,
  selectedEventFilter,
  WatcherError,
  type EventsRpc,
  type GetEventsRequestLike,
  type WatchEvent,
  type WatchPage,
} from '../src/node/watcher.js';
import { Keystore } from '../src/node/keystore.js';

const CONTRACT = 'CBSQFD7IJH34F3YMHAXDUILYNGCGGPB6VHU4T2IWJ7F3BZU5NQQHSOMY'; // real strkey shape from deployments/testnet.json
const OPERATOR = Keypair.random().publicKey();
const OTHER_A = Keypair.random().publicKey();
const OTHER_B = Keypair.random().publicKey();

// --- fixture builders (hand-built with scVal helpers) ---

/** ("case","selected") data vec: (case_id: u64, members, committee_root). */
function selectedValue(caseId: number, members: string[], rootByte: number = caseId): xdr.ScVal {
  return xdr.ScVal.scvVec([
    nativeToScVal(BigInt(caseId), { type: 'u64' }),
    xdr.ScVal.scvVec(members.map((m) => new Address(m).toScVal())),
    xdr.ScVal.scvBytes(Buffer.alloc(32, rootByte)),
  ]);
}

function selectedEvent(ledger: number, caseId: number, members: string[], contractId: unknown = CONTRACT, rootByte: number = caseId): WatchEvent {
  return {
    id: `evt-${ledger}`,
    type: 'contract',
    ledger,
    contractId,
    topic: [xdr.ScVal.scvSymbol('case'), xdr.ScVal.scvSymbol('selected')],
    value: selectedValue(caseId, members, rootByte),
  };
}

function page(events: WatchEvent[], latestLedger = 200): WatchPage {
  return { events, latestLedger, oldestLedger: 10, cursor: `cursor-${latestLedger}` };
}

describe('decodeSelectedEvents', () => {
  it('decodes a selected event to (caseId, members, committeeRoot)', () => {
    const out = decodeSelectedEvents(page([selectedEvent(150, 3, [OPERATOR, OTHER_A])]), CONTRACT);
    expect(out).toEqual([
      {
        caseId: 3n,
        members: [OPERATOR, OTHER_A],
        committeeRoot: '0x' + '03'.repeat(32),
        ledger: 150,
        eventId: 'evt-150',
      },
    ]);
  });

  it('filters by contract id, event type and topic', () => {
    const otherContract = selectedEvent(151, 4, [OPERATOR], Keypair.random().publicKey());
    const otherType: WatchEvent = { ...selectedEvent(152, 5, [OPERATOR]), type: 'system' };
    const otherTopic: WatchEvent = {
      ...selectedEvent(153, 6, [OPERATOR]),
      topic: [xdr.ScVal.scvSymbol('case'), xdr.ScVal.scvSymbol('bonded')],
    };
    const out = decodeSelectedEvents(page([otherContract, otherType, otherTopic]), CONTRACT);
    expect(out).toEqual([]);
  });

  it('rejects a malformed payload (wrong field count / types)', () => {
    const badCount: WatchEvent = {
      ...selectedEvent(154, 7, [OPERATOR]),
      value: xdr.ScVal.scvVec([nativeToScVal(1n, { type: 'u64' })]),
    };
    const badRoot: WatchEvent = {
      ...selectedEvent(155, 8, [OPERATOR]),
      value: xdr.ScVal.scvVec([
        nativeToScVal(8n, { type: 'u64' }),
        xdr.ScVal.scvVec([new Address(OPERATOR).toScVal()]),
        xdr.ScVal.scvBytes(Buffer.alloc(16, 1)),
      ]),
    };
    expect(() => decodeSelectedEvents(page([badCount]), CONTRACT)).toThrow(WatcherError);
    expect(() => decodeSelectedEvents(page([badRoot]), CONTRACT)).toThrow(WatcherError);
  });
});

describe('selectedEventFilter', () => {
  it('targets the case manager with base64 topic scvals', () => {
    const f = selectedEventFilter(CONTRACT);
    expect(f.type).toBe('contract');
    expect(f.contractIds).toEqual([CONTRACT]);
    const topics = f.topics![0]!.map((t) => scValToNative(xdr.ScVal.fromXDR(t, 'base64')));
    expect(topics).toEqual(['case', 'selected']);
  });
});

// --- pollOnce against a fake EventsRpc ---

const tmpKeystore = () => Keystore.loadOrCreate(join(mkdtempSync(join(tmpdir(), 'evalnet-watch-')), 'ks.json'));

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

interface DepsOverrides {
  operator?: string;
  /** undefined: leave the keystore without a position (first-run path). */
  startLedger?: number | null;
}

const makeDeps = async (events: EventsRpc, overrides: DepsOverrides = {}) => {
  const keystore = await tmpKeystore();
  if (overrides.startLedger !== null) keystore.setStartLedger(overrides.startLedger ?? 100);
  return {
    events,
    keystore,
    operator: overrides.operator ?? OPERATOR,
    caseManagerId: CONTRACT,
  };
};

describe('pollOnce', () => {
  it('starts from the chain tip on first run', async () => {
    const events = fakeEvents([page([selectedEvent(101, 1, [OPERATOR])], 150)]);
    const deps = await makeDeps(events, { startLedger: null });
    const res = await pollOnce(deps);
    expect(res).toEqual({ toBond: [], seen: [], latestLedger: 100 });
    expect(deps.keystore.startLedger).toBe(100);
    expect(deps.keystore.getCase(1n)).toBeUndefined();
  });

  it('records member cases and lists them for bonding; records non-member cases too', async () => {
    const events = fakeEvents([
      page(
        [selectedEvent(140, 11, [OTHER_A, OPERATOR]), selectedEvent(141, 12, [OTHER_A, OTHER_B])],
        150,
      ),
    ]);
    const deps = await makeDeps(events);
    const res = await pollOnce(deps);

    expect(res.seen).toEqual([11n, 12n]);
    expect(res.toBond).toEqual([11n]);
    expect(deps.keystore.getCase(11n)?.members).toEqual([OTHER_A, OPERATOR]);
    expect(deps.keystore.getCase(12n)).toBeDefined();
    expect(deps.keystore.getCase(12n)?.status).toBe('selected');
    expect(deps.keystore.startLedger).toBe(150);
  });

  it('sends the ledger-range getEvents request with the selected filter', async () => {
    const events = fakeEvents([page([], 150)]);
    const deps = await makeDeps(events);
    deps.keystore.setStartLedger(120);
    await pollOnce(deps);
    expect(events.calls[0]).toMatchObject({
      filters: [selectedEventFilter(CONTRACT)],
      startLedger: 120,
    });
  });

  it('is idempotent when the same event is re-emitted', async () => {
    const events = fakeEvents([page([selectedEvent(140, 11, [OPERATOR])], 150)]);
    const deps = await makeDeps(events);
    const first = await pollOnce(deps);
    deps.keystore.setStartLedger(140); // simulate inclusive-range replay overlap
    const second = await pollOnce(deps);
    expect(second.seen).toEqual(first.seen);
    expect(second.toBond).toEqual(first.toBond);
    const rec = deps.keystore.getCase(11n)!;
    expect(rec.status).toBe('selected');
    expect(rec.committee_root).toBe('0x' + '0b'.repeat(32));
  });

  it('handles replacement draws idempotently', async () => {
    const events = fakeEvents([
      page([selectedEvent(140, 20, [OPERATOR])], 150),
      page([selectedEvent(160, 20, [OTHER_A, OTHER_B], CONTRACT, 0x21)], 170), // we were replaced
    ]);
    const deps = await makeDeps(events);
    await pollOnce(deps);
    const res2 = await pollOnce(deps);
    expect(res2.toBond).toEqual([]); // not a member anymore
    expect(deps.keystore.getCase(20n)?.status).toBe('replaced_out');
    expect(deps.keystore.getCase(20n)?.members).toEqual([OTHER_A, OTHER_B]);
  });

  it('re-bonds a re-drawn committee that includes us again', async () => {
    const events = fakeEvents([
      page([selectedEvent(140, 30, [OPERATOR])], 150),
      page([selectedEvent(160, 30, [OTHER_A], CONTRACT, 0x1f)], 170),
      page([selectedEvent(180, 30, [OTHER_A, OPERATOR], CONTRACT, 0x1e)], 190),
    ]);
    const deps = await makeDeps(events);
    await pollOnce(deps);
    await pollOnce(deps);
    const res3 = await pollOnce(deps);
    expect(res3.toBond).toEqual([30n]);
    expect(deps.keystore.getCase(30n)?.status).toBe('selected');
  });

  it('member filtering honours the operator identity, not the address order', async () => {
    const events = fakeEvents([page([selectedEvent(140, 40, [OTHER_A, OPERATOR, OTHER_B])], 150)]);
    const deps = await makeDeps(events, { operator: OTHER_B });
    const res = await pollOnce(deps);
    expect(res.toBond).toEqual([40n]);
    expect(deps.keystore.getCase(40n)?.members.includes(OPERATOR)).toBe(true);
  });
});
