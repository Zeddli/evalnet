/**
 * Public history of cases, built from CaseManager events (IF-2). The RPC
 * forgets events after about 7 days, so they are kept in a file. Everything
 * here is on-chain data; no secret ever enters it.
 *
 * Ballots appear under their nullifier only. Nothing on-chain links one to a
 * committee member, and nothing here tries to.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { type rpc, scValToNative } from '@stellar/stellar-sdk';
import type { Attestation } from '@evalnet/attestation';

export interface HistoryEvent {
  type: string;
  at: string;
  ledger: number;
  tx: string;
  operator?: string;
  nullifier?: string;
  vote?: number;
}

export interface CaseHistory {
  case_id: string;
  contract: string;
  job_ref?: { chain: number; contract: string; job_id: string };
  tier?: number;
  members: string[];
  phase: string;
  outcome?: number;
  approve?: number;
  reject?: number;
  abstain?: number;
  events: HistoryEvent[];
  /** Added by scripts/record-cases.ts. */
  attestation?: Attestation;
  links?: { label: string; url: string }[];
}

export interface HistoryData {
  /** Contract → first ledger not read yet. */
  next: Record<string, number>;
  /** `<contract>/<case id>` → case */
  cases: Record<string, CaseHistory>;
}

type ChainEvent = Pick<
  rpc.Api.EventResponse,
  'topic' | 'value' | 'ledger' | 'ledgerClosedAt' | 'txHash'
>;
type EventServer = Pick<rpc.Server, 'getEvents' | 'getHealth'>;

const hex = (v: unknown): string => '0x' + Buffer.from(v as Uint8Array).toString('hex');

/** Adds one event. Reading an event twice changes nothing. */
export function applyEvent(data: HistoryData, contract: string, ev: ChainEvent): void {
  const [scope, name] = ev.topic.map((t) => String(scValToNative(t)));
  if (scope !== 'case' && scope !== 'ballot') return;
  const v = scValToNative(ev.value) as unknown[];
  const case_id = String(v[0]);
  const c = (data.cases[`${contract}/${case_id}`] ??= {
    case_id,
    contract,
    members: [],
    phase: 'Seeding',
    events: [],
  });
  const entry: HistoryEvent = {
    type: name!,
    at: ev.ledgerClosedAt,
    ledger: ev.ledger,
    tx: ev.txHash,
  };
  if (name === 'bonded') entry.operator = String(v[1]);
  if (scope === 'ballot' || name === 'claimed') entry.nullifier = hex(v[1]);
  if (name === 'revealed') entry.vote = Number(v[2]);
  const seen = (e: HistoryEvent): boolean =>
    e.type === entry.type &&
    e.tx === entry.tx &&
    e.operator === entry.operator &&
    e.nullifier === entry.nullifier;
  if (c.events.some(seen)) return;
  c.events.push(entry);

  if (name === 'opened') {
    const ref = v[1] as { chain: number; contract: string; job_id: string };
    c.job_ref = { chain: Number(ref.chain), contract: ref.contract, job_id: ref.job_id };
    c.tier = Number(v[2]);
  } else if (name === 'selected') {
    c.members = (v[1] as unknown[]).map(String);
    c.phase = 'Bonding';
  } else if (name === 'committed') {
    c.phase = 'Committing';
  } else if (name === 'revealed') {
    c.phase = 'Revealing';
  } else if (name === 'verdict') {
    [c.outcome, c.approve, c.reject, c.abstain] = v.slice(1).map(Number);
    c.phase = 'Finalized';
  } else if (name === 'cancelled') {
    c.phase = 'Cancelled';
  }
}

/** Reads the events of `contract` that are new since the last call. */
export async function readEvents(
  data: HistoryData,
  server: EventServer,
  contract: string,
): Promise<void> {
  const { oldestLedger } = await server.getHealth();
  const filters: rpc.Api.EventFilter[] = [{ type: 'contract', contractIds: [contract] }];
  const startLedger = Math.max(data.next[contract] ?? 0, oldestLedger + 1);
  let page = await server.getEvents({ startLedger, filters, limit: 200 });
  for (;;) {
    for (const ev of page.events) applyEvent(data, contract, ev);
    // A page ends at its limit or after a range of ledgers without matches.
    if (Number(BigInt(page.cursor.split('-')[0]!) >> 32n) >= page.latestLedger) break;
    page = await server.getEvents({ cursor: page.cursor, filters, limit: 200 });
  }
  data.next[contract] = page.latestLedger;
}

export function loadHistory(...files: string[]): HistoryData {
  const data: HistoryData = { next: {}, cases: {} };
  for (const file of files) {
    if (!existsSync(file)) continue;
    const read = JSON.parse(readFileSync(file, 'utf8')) as HistoryData;
    for (const [contract, ledger] of Object.entries(read.next)) {
      data.next[contract] = Math.max(data.next[contract] ?? 0, ledger);
    }
    for (const [key, c] of Object.entries(read.cases)) {
      const old = data.cases[key];
      const fuller = old !== undefined && old.events.length > c.events.length ? old : c;
      // Only the recorded file has attestations and links.
      data.cases[key] = {
        ...fuller,
        attestation: c.attestation ?? old?.attestation,
        links: c.links ?? old?.links,
      };
    }
  }
  return data;
}

export function saveHistory(file: string, data: HistoryData): void {
  writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 1) + '\n');
  renameSync(`${file}.tmp`, file);
}
