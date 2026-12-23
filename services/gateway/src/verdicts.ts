/**
 * Verdict service: follows each case this gateway opened and, once it is
 * finalized on-chain, signs one IF-1 attestation for it.
 *
 * Everything signed comes from the chain. Local records only say which cases
 * to follow and are compared with the chain, so a corrupted store can stop a
 * signature but never change one. A case is signed once: the attestation is
 * stored before it is served or delivered.
 */
import { nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { bytesToHex, readContractFn } from '@evalnet/evaluator';
import {
  AttestationBodySchema,
  Chain,
  Outcome,
  Phase,
  publicKeys,
  signAttestation,
  Tier,
  tierNf,
  verifyAttestation,
  type AttestationBody,
  type SigningKeys,
} from '@evalnet/attestation';
import { isJobChain } from './lanes.js';
import type { CaseRecord, JsonStore } from './store.js';

export interface VerdictDeps {
  server: Pick<rpc.Server, 'simulateTransaction' | 'getEvents'>;
  passphrase: string;
  caseManagerId: string;
  store: JsonStore;
  keys: SigningKeys;
  /** Our escrow on Stellar whose jobs the gateway settles; StellarEscrow's parties do it themselves. */
  usdcEscrow?: string;
  log: (msg: string) => void;
  now?: () => number;
}

/** The subset of the on-chain CaseView (IF-2) an attestation is built from. */
export interface ChainCase {
  case_id: bigint;
  job_ref: { chain: number; contract: string; job_id: string };
  spec_hash: Uint8Array;
  deliverable_hash: Uint8Array;
  tier: number;
  phase: number;
  approve: number;
  reject: number;
  outcome: number;
}

/** The chain and our records disagree: do not sign, now or later. */
class RefuseToSign extends Error {}

function nameOf<T extends Record<string, number>>(codes: T, code: number): keyof T & string {
  const entry = Object.entries(codes).find(([, c]) => c === code);
  if (entry === undefined) throw new RefuseToSign(`unknown enum code ${code}`);
  return entry[0];
}

/** One pass over the open cases. A failure on one case never affects others. */
export async function pollVerdicts(deps: VerdictDeps): Promise<void> {
  for (const rec of deps.store.listOpenCases(deps.caseManagerId)) {
    const update = (patch: Partial<CaseRecord>): void => deps.store.patchCase(rec.case_id, patch);
    try {
      const view = await readCase(deps, rec.case_id);
      const phase = nameOf(Phase, view.phase);
      if (phase === 'Cancelled') {
        update({ phase, verdict_state: 'cancelled' });
        deps.log(`case ${rec.case_id}: cancelled`);
      } else if (phase !== 'Finalized') {
        if (rec.phase !== phase) update({ phase });
      } else {
        const attestation = await attest(deps, rec, view);
        update({
          phase,
          attestation,
          verdict_state: 'attested',
          verdict_error: undefined,
          ...(rec.callback_url === undefined
            ? {}
            : { webhook: { state: 'pending', attempts: 0, next_at: 0 } }),
          ...(settledByUs(attestation, deps.usdcEscrow)
            ? { settlement: { state: 'pending', attempts: 0, next_at: 0 } }
            : {}),
        });
        deps.log(`case ${rec.case_id}: ${attestation.outcome}, attestation signed`);
      }
    } catch (e) {
      const message = (e as Error).message;
      const refused = e instanceof RefuseToSign;
      // Log a repeating failure once, not on every poll.
      if (refused || rec.verdict_error !== message) {
        deps.log(`case ${rec.case_id}: ${refused ? 'refusing to sign: ' : 'verdict poll: '}${message}`);
        update({ verdict_error: message, ...(refused ? { verdict_state: 'refused' } : {}) });
      }
    }
  }
}

function settledByUs({ job_ref }: AttestationBody, usdcEscrow?: string): boolean {
  if (job_ref.chain === 'stellar-testnet') return job_ref.contract === usdcEscrow;
  return isJobChain(job_ref.chain);
}

async function attest(deps: VerdictDeps, rec: CaseRecord, view: ChainCase) {
  const tier = nameOf(Tier, view.tier);
  const counts = {
    approve: view.approve,
    reject: view.reject,
    abstain: tierNf(tier).n - view.approve - view.reject,
  };
  const spec_hash = bytesToHex(view.spec_hash);
  const deliverable_hash = bytesToHex(view.deliverable_hash);
  if (view.case_id.toString() !== rec.case_id) throw new RefuseToSign('case id differs');
  if (spec_hash !== rec.spec_hash || deliverable_hash !== rec.deliverable_hash) {
    throw new RefuseToSign('on-chain hashes differ from the evaluation this gateway opened');
  }

  const event = await findVerdictEvent(deps, rec);
  const expected = [view.outcome, counts.approve, counts.reject, counts.abstain];
  if (event.values.some((v, i) => v !== expected[i])) {
    throw new RefuseToSign('verdict event differs from get_case');
  }

  const body: AttestationBody = {
    v: 1,
    case_id: rec.case_id,
    job_ref: {
      chain: nameOf(Chain, view.job_ref.chain),
      contract: view.job_ref.contract,
      job_id: view.job_ref.job_id,
    },
    spec_hash,
    deliverable_hash,
    tier,
    outcome: nameOf(Outcome, view.outcome),
    counts,
    stellar: {
      network: 'testnet',
      contract: deps.caseManagerId,
      ledger: event.ledger,
      tx_hash: event.txHash,
    },
    issued_at: Math.floor((deps.now ?? Date.now)() / 1000),
  };
  const parsed = AttestationBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new RefuseToSign(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  }
  const attestation = signAttestation(body, deps.keys);
  const trusted = publicKeys(deps.keys);
  const check = verifyAttestation(attestation, {
    ed25519Pk: trusted.ed25519_pk,
    secp256k1Addr: trusted.secp256k1_addr,
  });
  if (!check.valid) throw new RefuseToSign(`own signature does not verify: ${check.reasons.join('; ')}`);
  return attestation;
}

export async function readCase(
  deps: Pick<VerdictDeps, 'server' | 'passphrase' | 'caseManagerId'>,
  caseId: string,
): Promise<ChainCase> {
  return (await readContractFn({
    server: deps.server,
    networkPassphrase: deps.passphrase,
    contractId: deps.caseManagerId,
    fn: 'get_case',
    args: [nativeToScVal(BigInt(caseId), { type: 'u64' })],
  })) as ChainCase;
}

/** CaseVerdict (IF-2): data vec [case_id, outcome, approve, reject, abstain]. */
async function findVerdictEvent(
  deps: VerdictDeps,
  rec: CaseRecord,
): Promise<{ values: number[]; ledger: number; txHash: string }> {
  const topics = ['case', 'verdict'].map((t) => xdr.ScVal.scvSymbol(t).toXDR('base64'));
  const filters: rpc.Api.EventFilter[] = [
    { type: 'contract', contractIds: [deps.caseManagerId], topics: [topics] },
  ];
  let page = await deps.server.getEvents({ startLedger: rec.opened_ledger, filters, limit: 100 });
  for (;;) {
    for (const ev of page.events) {
      const data = scValToNative(ev.value) as [bigint, number, number, number, number];
      if (String(data[0]) !== rec.case_id) continue;
      return { values: data.slice(1).map(Number), ledger: ev.ledger, txHash: ev.txHash };
    }
    // The RPC scans a bounded range per call; the cursor says how far it got.
    const scannedTo = Number(BigInt(page.cursor.split('-')[0]!) >> 32n);
    const cursor = page.cursor;
    if (page.events.length < 100 && scannedTo >= page.latestLedger) break;
    page = await deps.server.getEvents({ cursor, filters, limit: 100 });
    if (page.cursor === cursor) break;
  }
  throw new Error('finalized, but its verdict event is not available yet');
}
