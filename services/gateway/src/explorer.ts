/**
 * Read-only public side of EvalNet: the dashboard, case histories and the
 * attestation checker. The gateway mounts it, and `pnpm demo` serves it alone,
 * so it depends on no secret and no gateway state.
 */
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response, Router } from 'express';
import type { rpc } from '@stellar/stellar-sdk';
import { AttestationSchema, Chain, Outcome, Tier, verifyAttestation } from '@evalnet/attestation';
import { bytesToHex } from '@evalnet/evaluator';
import { readLiveRun } from './deployments.js';
import type { CaseHistory, HistoryData } from './history.js';
import { type ChainCase, readCase } from './verdicts.js';

export interface TrustedKeys {
  ed25519_pk: string;
  secp256k1_addr: string;
}

export interface VerifyDeps {
  keys: TrustedKeys;
  /** CaseManagers whose word counts. An attestation naming another is refused. */
  caseManagers: string[];
  readCase?: (contract: string, caseId: string) => Promise<ChainCase>;
}

export interface VerifyAnswer {
  valid: boolean;
  reasons: string[];
  /** The verdict compared with the contract; "unavailable" = not comparable now. */
  onchain: 'match' | 'mismatch' | 'unavailable' | 'not_checked';
}

/** Signatures first, then the contract's own record of the case (IF-1). */
export async function checkAttestation(att: unknown, deps: VerifyDeps): Promise<VerifyAnswer> {
  const signed = verifyAttestation(att, {
    ed25519Pk: deps.keys.ed25519_pk,
    secp256k1Addr: deps.keys.secp256k1_addr,
  });
  if (!signed.valid || deps.readCase === undefined) return { ...signed, onchain: 'not_checked' };

  const a = AttestationSchema.parse(att);
  if (!deps.caseManagers.includes(a.stellar.contract)) {
    return { valid: false, reasons: ['onchain: not an EvalNet CaseManager'], onchain: 'mismatch' };
  }
  let c: ChainCase;
  try {
    c = await deps.readCase(a.stellar.contract, a.case_id);
  } catch {
    return { ...signed, onchain: 'unavailable' };
  }
  const pairs: [string, unknown, unknown][] = [
    ['outcome', Outcome[a.outcome], c.outcome],
    ['approve', a.counts.approve, c.approve],
    ['reject', a.counts.reject, c.reject],
    ['tier', Tier[a.tier], c.tier],
    ['spec_hash', a.spec_hash, bytesToHex(c.spec_hash)],
    ['deliverable_hash', a.deliverable_hash, bytesToHex(c.deliverable_hash)],
    ['job_ref.chain', Chain[a.job_ref.chain as keyof typeof Chain], c.job_ref.chain],
    ['job_ref.contract', a.job_ref.contract, c.job_ref.contract],
    ['job_ref.job_id', a.job_ref.job_id, c.job_ref.job_id],
  ];
  const reasons = pairs
    .filter(([, signedValue, chainValue]) => signedValue !== chainValue)
    .map(([field]) => `onchain: ${field} differs`);
  return { valid: reasons.length === 0, reasons, onchain: reasons.length === 0 ? 'match' : 'mismatch' };
}

export interface ExplorerDeps {
  history: HistoryData;
  /** Public facts shown on the dashboard. */
  info: object;
  /** Attestations and settlements the gateway knows beyond the record. */
  live?: (c: CaseHistory) => Partial<Pick<CaseHistory, 'attestation' | 'links'>>;
}

const DASHBOARD = fileURLToPath(new URL('../../../apps/dashboard/', import.meta.url));
const LIST_LIMIT = 200;

export function explorerRouter(deps: ExplorerDeps): Router {
  const router = Router();
  const opened = (c: CaseHistory): string => c.events[0]?.at ?? '';
  const newestFirst = (): CaseHistory[] =>
    Object.values(deps.history.cases).sort((a, b) => opened(b).localeCompare(opened(a)));

  router.get('/v1/info', (_req: Request, res: Response) => {
    res.json(deps.info);
  });
  router.get('/v1/live', (_req: Request, res: Response) => {
    const run = readLiveRun();
    if (run === undefined) res.status(404).json({ error: { code: 'not_found', message: 'no live run yet' } });
    else res.json(run);
  });
  router.get('/v1/cases', (_req: Request, res: Response) => {
    res.json({
      cases: newestFirst()
        .slice(0, LIST_LIMIT)
        .map((c) => ({
          case_id: c.case_id,
          contract: c.contract,
          job_ref: c.job_ref,
          tier: c.tier,
          phase: c.phase,
          outcome: c.outcome,
          approve: c.approve,
          reject: c.reject,
          abstain: c.abstain,
          opened_at: opened(c),
        })),
    });
  });
  router.get('/v1/cases/:case_id', (req: Request, res: Response) => {
    const c = newestFirst().find((x) => x.case_id === req.params['case_id']);
    if (c === undefined) {
      res.status(404).json({ error: { code: 'not_found', message: 'unknown case' } });
      return;
    }
    res.json({ ...c, ...deps.live?.(c) });
  });
  router.use(
    express.static(DASHBOARD, {
      setHeaders: (res) => {
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        );
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
      },
    }),
  );
  return router;
}

/** Reads cases of any CaseManager through `server`. */
export const caseReader =
  (server: Pick<rpc.Server, 'simulateTransaction'>, passphrase: string) =>
  (contract: string, caseId: string): Promise<ChainCase> =>
    readCase({ server: server as rpc.Server, passphrase, caseManagerId: contract }, caseId);
