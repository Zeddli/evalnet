import { randomUUID, randomBytes, createHash } from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import {
  HTTPFacilitatorClient,
  getFacilitatorResponseError,
  type HTTPProcessResult,
  type HTTPRequestContext,
  type HTTPResponseInstructions,
  type ProcessSettleResultResponse,
  type RouteConfig,
  withPrivateCacheControl,
} from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { ExactStellarScheme } from '@x402/stellar/exact/server';
import { ExactSvmScheme } from '@x402/svm/exact/server';
import { ExpressAdapter, x402HTTPResourceServer, x402ResourceServer } from '@x402/express';
import {
  contentSchema,
  evaluationRequestSchema,
  TIERS,
  USDC_TESTNET,
  DEFAULT_TIER,
  type TierName,
  type EvaluationRequest,
  BASE_NETWORK,
  USDC_BASE,
  feeIn6Decimals,
  SOLANA_NETWORK,
} from './tiers.js';
import { Chain, publicKeys } from '@evalnet/attestation';
import { buildEnvelope, deliverableHashOf, sealContent, specHashOf } from '@evalnet/evaluator';
import { mountAttestations, VERIFY_BODY_LIMIT } from './attestations.js';
import { USDC_SOLANA } from './cctp.js';
import { explorerRouter, type ExplorerDeps, type VerifyDeps } from './explorer.js';
import type { CaseHistory } from './history.js';
import { CHAIN_NAMES, isJobChain, type JobChain, type JobLanes, JobRefused, txUrl } from './lanes.js';
import { SAMPLES, sampleList, type SampleName, type TrialRunner } from './trial.js';
import { acceptContent, ContentRefused } from './content.js';
import { type CaseRecord, JsonStore, type PendingOpenRecord, type PayoutState } from './store.js';
import { pinFile, pinJson } from './pinata.js';
import { RevealScheduler } from './revealer.js';
import type { CaseSubmitter } from './stellar.js';
import { parseCallbackUrl, resolvePublic, type Resolver } from './webhook.js';
import { Keypair } from '@stellar/stellar-sdk';
import type { ZodType } from 'zod';
import type { ChainCase } from './verdicts.js';
import type { Config } from './config.js';

/**
 * Gateway API (IF-6): x402-paid `POST /v1/evaluations`, case status and
 * envelopes, attestation keys and verification. MPP sessions are not built.
 *
 * Payment ordering (audit fix): the @x402/express paymentMiddleware settles
 * AFTER the route handler responds, which let a payer who passed verify but
 * then broke settlement get a case for free. We therefore drive
 * x402HTTPResourceServer explicitly: verify → settle → (only on settle
 * success) pin + open_case → 202 with the PAYMENT-RESPONSE header. If
 * settlement succeeded but pin/open_case fails, the paid request is
 * persisted as a `pending_open` record and retried (idempotent by request
 * id) — never dropped silently.
 *
 * Error envelope everywhere: {"error": {"code", "message"}} with the IF-6
 * codes (bad_request, payment_required, not_found, brief_invalid, too_large,
 * upstream_unavailable).
 */

const BODY_LIMIT = '2mb';

type PaymentOption = Extract<RouteConfig['accepts'], unknown[]>[number];

export interface GatewayDeps {
  config: Config;
  store: JsonStore;
  submitter: CaseSubmitter;
  scheduler: RevealScheduler;
  /** Injectable for unit tests; default = Pinata v3 upload. */
  pinFileFn?: typeof pinFile;
  pinJsonFn?: typeof pinJson;
  /** Injectable for unit tests (mock facilitator). */
  facilitator?: HTTPFacilitatorClient;
  /** Sync facilitator /supported at startup? Default true; tests pass false. */
  syncFacilitator?: boolean;
  /** Chains with an escrow; evaluations of jobs on any other are refused. */
  lanes?: JobLanes;
  /** Lets a lane's jobs be paid for in USDC on their own chain; absent = Stellar only. */
  payments?: Partial<Record<'base-sepolia' | 'solana-devnet', { payTo: string; facilitator: HTTPFacilitatorClient }>>;
  /** Dashboard, case histories and on-chain checks of attestations. */
  explorer?: Omit<ExplorerDeps, 'live'> & Pick<VerifyDeps, 'caseManagers' | 'readCase'>;
  /** Sample jobs of the "Try a case" page; absent = off. */
  trials?: TrialRunner;
  /** get_case on CaseManager (IF-2). */
  readCase?: (caseId: string) => Promise<ChainCase>;
  /** Injectable for unit tests; default = system DNS. */
  resolveHost?: Resolver;
  /** Base retry delay (ms) for paid-but-unopened cases; tests shrink it. Default 5000. */
  pendingRetryDelayMs?: number;
}

interface AdapterWithBody {
  getBody?: () => unknown;
}

/** Error class mapping to an IF-6 code. */
export class ApiError extends Error {
  constructor(
    public readonly code:
      | 'bad_request'
      | 'payment_required'
      | 'not_found'
      | 'brief_invalid'
      | 'too_large'
      | 'upstream_unavailable',
    message: string,
    public readonly status: number = 400,
  ) {
    super(message);
  }
}

function sendError(res: Response, code: string, message: string, status: number): void {
  res.status(status).json({ error: { code, message } });
}

/**
 * Per-tier x402 price (IF-6 fee table). The tier rides in the JSON body, so
 * the route config uses a DynamicPrice callback reading the parsed body via
 * the Express adapter. Default tier: medium.
 */
function tierOf(context: { adapter: unknown }): TierName {
  const adapter = context.adapter as AdapterWithBody;
  let tier: unknown;
  try {
    const body = typeof adapter?.getBody === 'function' ? adapter.getBody() : undefined;
    tier = (body as { tier?: unknown } | undefined)?.tier;
  } catch {
    tier = undefined;
  }
  return tier === 'low' || tier === 'medium' || tier === 'high' ? tier : DEFAULT_TIER;
}
const tierPrice = (context: { adapter: unknown }) => ({
  asset: USDC_TESTNET,
  amount: TIERS[tierOf(context)].feeBaseUnits,
});

export function buildGatewayApp(deps: GatewayDeps): Express {
  const { config, store } = deps;

  // Both env vars describe the same gateway account (task + IF-2): the
  // x402 payments settle to PAY_TO and the same account signs open_case.
  if (Keypair.fromSecret(config.GATEWAY_SECRET).publicKey() !== config.PAY_TO) {
    throw new Error('config mismatch: PAY_TO must be the address derived from GATEWAY_SECRET');
  }

  const facilitator =
    deps.facilitator ??
    new HTTPFacilitatorClient({
      url: config.X402_FACILITATOR_URL,
      createAuthHeaders: async () => {
        // OZ Relayer service key (Bearer). Never logged, never echoed.
        const headers = { Authorization: `Bearer ${config.OZ_RELAYER_API_KEY}` };
        return { verify: headers, settle: headers, supported: headers };
      },
    });

  const onStellar: PaymentOption = {
    scheme: 'exact',
    // DynamicPrice: per-tier USDC base units from the request body.
    price: tierPrice as unknown as string,
    network: 'stellar:testnet',
    payTo: config.PAY_TO,
    maxTimeoutSeconds: 60,
  };
  // Explicit payment flow instead of paymentMiddleware (settle BEFORE the
  // handler runs — see file comment).
  const paymentServer = (x402Server: x402ResourceServer, accepts: PaymentOption[]) => {
    const server = new x402HTTPResourceServer(x402Server, {
      'POST /v1/evaluations': {
        accepts,
        description: 'EvalNet evaluation request (opens a CaseManager case on Stellar testnet)',
        mimeType: 'application/json',
      },
    });
    let initPromise: Promise<void> | undefined;
    const init = (): Promise<void> => {
      initPromise ??= server.initialize().catch((err: unknown) => {
        initPromise = undefined; // allow a later request to retry /supported
        throw err;
      });
      return initPromise;
    };
    return { server, init };
  };
  const stellarPayments = paymentServer(
    new x402ResourceServer(facilitator).register('stellar:testnet', new ExactStellarScheme()),
    [onStellar],
  );
  // Separate, so that an outage of another chain's facilitator cannot stop the rest.
  const own = <C extends 'base-sepolia' | 'solana-devnet'>(
    chain: C,
    network: `${string}:${string}`,
    scheme: Parameters<x402ResourceServer['register']>[1],
    asset: string,
    extra?: Record<string, string>,
  ) => {
    const pay = deps.payments?.[chain];
    return (
      pay &&
      paymentServer(
        new x402ResourceServer([facilitator, pay.facilitator])
          .register('stellar:testnet', new ExactStellarScheme())
          .register(network, scheme),
        [
          onStellar,
          {
            ...onStellar,
            price: ((context: { adapter: unknown }) => ({
              asset,
              amount: feeIn6Decimals(tierOf(context)),
              ...(extra === undefined ? {} : { extra }),
            })) as unknown as string,
            network,
            payTo: pay.payTo,
          },
        ],
      )
    );
  };
  const ownPayments: Partial<Record<string, ReturnType<typeof paymentServer>>> = {
    // The extra is the EIP-712 domain of the token, which the payer signs for.
    'base-sepolia': own('base-sepolia', BASE_NETWORK, new ExactEvmScheme(), USDC_BASE, { name: 'USDC', version: '2' }),
    'solana-devnet': own('solana-devnet', SOLANA_NETWORK, new ExactSvmScheme(), USDC_SOLANA),
  };

  /** Jobs on Base and Solana can also be paid for there. */
  async function paymentsFor(parsed: ParsedEvaluation) {
    const sync = deps.syncFacilitator ?? true;
    const chain = parsed.job_ref?.chain ?? 'web2';
    const either = ownPayments[chain];
    if (either !== undefined) {
      try {
        if (sync) await either.init();
        return either.server;
      } catch (e) {
        console.warn(`payments on ${chain} are unavailable: ${(e as Error).message}`);
      }
    }
    if (sync) await stellarPayments.init();
    return stellarPayments.server;
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  app.use('/v1/attestations/verify', express.json({ limit: VERIFY_BODY_LIMIT }));
  app.use(
    express.json({ limit: BODY_LIMIT }),
    (err: Error & { type?: string }, _req: Request, res: Response, next: NextFunction) => {
      if (err.type === 'entity.too.large') {
        sendError(res, 'too_large', 'body is too large', 413);
      } else if (err.type === 'entity.parse.failed') {
        sendError(res, 'bad_request', 'body is not valid JSON', 400);
      } else {
        next(err);
      }
    },
  );

  const route =
    (handler: (req: Request, res: Response) => Promise<void>, failure: string) =>
    (req: Request, res: Response): void => {
      void handler(req, res).catch((err: unknown) => {
        if (err instanceof ApiError) {
          sendError(res, err.code, err.message, err.status);
          return;
        }
        console.error(err);
        sendError(res, 'upstream_unavailable', failure, 502);
      });
    };

  app.post(
    '/v1/evaluations',
    route(handlePaidEvaluation, 'internal error while opening the case'),
  );
  app.post(
    '/v1/cases/:case_id/content',
    route(handleContent, 'could not store the content, try again'),
  );

  app.get('/v1/evaluations/:id', (req: Request, res: Response) => {
    const rawId = req.params['id'];
    const id = typeof rawId === 'string' ? rawId : '';

    // Pending (or retried-to-open) paid request, keyed by request_id.
    const pending = store.getPendingOpen(id);
    if (pending !== undefined) {
      if (pending.status === 'opened') {
        res.json({
          request_id: pending.request_id,
          status: 'opened',
          case_id: pending.case_id,
          tx_hash: pending.tx_hash,
        });
      } else {
        res.json({
          request_id: pending.request_id,
          status: 'pending_open',
          attempts: pending.attempts,
          last_error: pending.last_error,
          amount: pending.amount,
          created_at: pending.created_at,
        });
      }
      return;
    }

    const rec = store.getCase(id);
    if (rec === undefined) {
      sendError(res, 'not_found', `evaluation ${id} not found`, 404);
      return;
    }
    res.json({
      case_id: rec.case_id,
      status: 'opened',
      // Unknown for cases of an older deployment, which are not followed.
      ...(rec.contract === undefined ? {} : { phase: rec.phase ?? 'Seeding' }),
      ...(rec.attestation === undefined
        ? {}
        : {
            outcome: rec.attestation.outcome,
            counts: rec.attestation.counts,
            attestation: rec.attestation,
          }),
      ...(rec.settlement === undefined
        ? {}
        : { settlement: { state: rec.settlement.state, tx_hash: rec.settlement.tx_hash } }),
      ...(rec.payout === undefined
        ? {}
        : {
            payout: {
              state: rec.payout.state,
              chain: rec.payout.chain,
              burn_tx: rec.payout.burn_tx,
              mint_tx: rec.payout.mint_tx,
            },
          }),
      spec_hash: rec.spec_hash,
      deliverable_hash: rec.deliverable_hash,
      stellar: { contract: rec.contract ?? config.CASE_MANAGER_ID, tx_hash: rec.tx_hash },
    });
  });

  app.get('/v1/cases/:case_id/envelope', (req: Request, res: Response) => {
    const rawId = req.params['case_id'];
    const id = typeof rawId === 'string' ? rawId : '';
    const rec = store.getCase(id);
    if (rec === undefined) {
      sendError(res, 'not_found', `case ${id} not found`, 404);
      return;
    }
    res.json(
      rec.envelope ?? {
        // Compatibility for cases stored before committee wrapping was added.
        v: 1,
        alg: 'x25519-xsalsa20poly1305',
        ciphertext_cid: rec.ciphertext_cid,
        content_nonce: '0x' + rec.content_nonce_hex,
        content_key_wrapped: {},
        spec_hash: rec.spec_hash,
        deliverable_hash: rec.deliverable_hash,
      },
    );
  });

  mountAttestations(app, {
    keys: publicKeys({
      ed25519Sk: config.RELAYER_ED25519_SK,
      secp256k1Sk: config.RELAYER_SECP256K1_SK,
    }),
    caseManagers: deps.explorer?.caseManagers ?? [config.CASE_MANAGER_ID],
    readCase: deps.explorer?.readCase,
  });
  if (deps.trials !== undefined) mountTrials(app, deps.trials);
  if (deps.explorer !== undefined) {
    app.use(explorerRouter({ ...deps.explorer, live: (c) => publicExtras(store, c) }));
  }

  // Unknown routes: IF-6 error envelope.
  app.use((_req: Request, res: Response) => {
    sendError(res, 'not_found', 'unknown route', 404);
  });

  const jobsInPayment = new Set<string>();
  return app;

  /** Content of a Stellar escrow job's case (see content.ts). */
  async function handleContent(req: Request, res: Response): Promise<void> {
    const caseId = String(req.params['case_id']);
    const { readCase } = deps;
    if (readCase === undefined || !/^[1-9][0-9]{0,18}$/.test(caseId)) {
      throw new ApiError('not_found', 'unknown case', 404);
    }
    const content = parseBody(contentSchema, req.body);
    try {
      await acceptContent(
        {
          store,
          caseManagerId: config.CASE_MANAGER_ID,
          readCase,
          getLatestLedger: () => deps.submitter.getLatestLedger(),
          pinFile: (name, bytes) => (deps.pinFileFn ?? pinFile)(config.PINATA_JWT, name, bytes),
          pinJson: (name, value) => (deps.pinJsonFn ?? pinJson)(config.PINATA_JWT, name, value),
        },
        caseId,
        content,
      );
    } catch (e) {
      if (e instanceof ContentRefused) throw new ApiError('bad_request', e.message);
      // CaseNotFound (IF-2)
      if ((e as Error).message.includes('Error(Contract, #3)')) {
        throw new ApiError('not_found', 'unknown case', 404);
      }
      throw e;
    }
    res.json({ case_id: caseId, status: 'accepted' });
  }

  // ---- paid handler ----

  async function handlePaidEvaluation(req: Request, res: Response): Promise<void> {
    // 1. Validate the body BEFORE the payment flow: an invalid request gets
    //    a 400 with no 402 challenge (no payment demanded for garbage).
    const parsed = parseEvaluationRequest(req.body);
    const jobId = requestKey(parsed);
    if (jobId === undefined) return payAndOpen(req, res, parsed);

    // A job_id names one evaluation: repeating it returns that evaluation and
    // never charges again, also when two requests arrive together.
    const existing = store.getPendingOpen(jobId);
    if (existing !== undefined) {
      const same =
        existing.spec_hash === specHashOf(parsed.brief) &&
        existing.deliverable_hash ===
          deliverableHashOf(Buffer.from(parsed.deliverable.bytes_b64, 'base64'));
      if (!same) throw new ApiError('bad_request', 'job_id was already used for another evaluation');
      const outcome = outcomeOf(config, existing);
      res.status(outcome.status).json(outcome.body);
      return;
    }
    if (jobsInPayment.has(jobId)) {
      throw new ApiError('bad_request', 'a request with this job_id is being processed', 409);
    }
    jobsInPayment.add(jobId);
    try {
      await payAndOpen(req, res, parsed);
    } finally {
      jobsInPayment.delete(jobId);
    }
  }

  async function payAndOpen(req: Request, res: Response, parsed: ParsedEvaluation): Promise<void> {
    if (parsed.callback_url !== undefined) {
      try {
        await resolvePublic(new URL(parsed.callback_url), deps.resolveHost);
      } catch (e) {
        throw new ApiError('bad_request', (e as Error).message);
      }
    }

    const ref = parsed.job_ref;
    if (isJobChain(ref?.chain)) await checkJob(parsed, ref as EscrowJobRef);

    // 2. Payment: verify, then settle. No side effects before settlement
    //    succeeds (audit: settle-before-side-effects).
    const adapter = new ExpressAdapter(req);
    const path = req.path;
    const context: HTTPRequestContext = {
      adapter,
      path,
      decodedPath: path,
      method: req.method,
      paymentHeader: adapter.getHeader('payment-signature') || adapter.getHeader('x-payment'),
    };

    try {
      const httpServer = await paymentsFor(parsed);
      const result: HTTPProcessResult = await httpServer.processHTTPRequest(context);
      if (result.type === 'no-payment-required') {
        // The route config always matches POST /v1/evaluations; defensive.
        sendError(res, 'payment_required', 'payment required', 402);
        return;
      }
      if (result.type === 'payment-error') {
        respondInstructions(res, result.response); // 402 challenge
        return;
      }

      const settle: ProcessSettleResultResponse = await httpServer.processSettlement(
        result.paymentPayload,
        result.paymentRequirements,
        result.declaredExtensions,
        { request: context },
        undefined,
        result.beforeHandlerSettlement,
      );
      if (!settle.success) {
        // Settlement failed: nothing has been pinned or opened on-chain.
        respondInstructions(res, settle.response);
        return;
      }

      // Echo the settlement result (PAYMENT-RESPONSE) on the final response.
      for (const [key, value] of Object.entries(settle.headers)) {
        res.setHeader(key, String(value));
      }
      res.setHeader(
        'Cache-Control',
        withPrivateCacheControl(
          res.getHeader('Cache-Control') === undefined ? null : String(res.getHeader('Cache-Control')),
        ),
      );

      // 3. Settled: record the paid request BEFORE any side effect, then
      //    pin + open_case.
      const tierName: TierName = parsed.tier ?? DEFAULT_TIER;
      const outcome = await settleThenOpen(deps, config.PUBLIC_ORIGIN, parsed, {
        payer: settle.payer,
        amount: settle.requirements?.amount ?? TIERS[tierName].feeBaseUnits,
        transaction: settle.transaction,
      });
      res.status(outcome.status).json(outcome.body);
    } catch (err) {
      const facilitatorErr = getFacilitatorResponseError(err);
      if (facilitatorErr) {
        sendError(res, 'upstream_unavailable', facilitatorErr.message, 502);
        return;
      }
      throw err;
    }
  }

  /** An escrow job is checked on its chain before anyone pays for its evaluation. */
  async function checkJob(parsed: ParsedEvaluation, ref: EscrowJobRef): Promise<void> {
    const lane = deps.lanes?.[ref.chain];
    const name = CHAIN_NAMES[ref.chain];
    if (lane === undefined) {
      throw new ApiError('bad_request', `this gateway does not evaluate ${name} jobs`);
    }
    try {
      await lane.checkJob({
        contract: ref.contract,
        jobId: ref.job_id,
        ...(ref.chain === 'base-sepolia' ? { submitTx: ref.submit_tx, deliveryTx: ref.delivery_tx } : {}),
        specHash: specHashOf(parsed.brief),
        deliverableHash: deliverableHashOf(Buffer.from(parsed.deliverable.bytes_b64, 'base64')),
        tier: parsed.tier ?? DEFAULT_TIER,
      });
    } catch (e) {
      if (e instanceof JobRefused) throw new ApiError('bad_request', e.message);
      console.error(`${name} job check failed: ${(e as Error).message}`);
      throw new ApiError('upstream_unavailable', `could not read the job from ${name}`, 502);
    }
  }

  /** Write x402 response instructions (status/headers/body) onto the response. */
  function respondInstructions(res: Response, r: HTTPResponseInstructions): void {
    res.status(r.status);
    for (const [key, value] of Object.entries(r.headers ?? {})) {
      res.setHeader(key, String(value));
    }
    const contentType = r.headers['Content-Type'] ?? r.headers['content-type'] ?? '';
    const mediaType = contentType.split(';')[0]?.trim().toLowerCase();
    if (r.isHtml === true || (mediaType === 'text/plain' && typeof r.body === 'string')) {
      res.send(r.body ?? '');
      return;
    }
    res.json(r.body ?? {});
  }
}

export interface OpenedOutcomeBody {
  case_id: string;
  status: 'opened';
  spec_hash: string;
  deliverable_hash: string;
  stellar: { contract: string; tx_hash: string };
}

export interface PendingOpenOutcomeBody {
  status: 'pending_open';
  request_id: string;
  amount: string;
  spec_hash: string;
  deliverable_hash: string;
  error: string;
}

export interface EvaluationOutcome {
  status: 202;
  body: OpenedOutcomeBody | PendingOpenOutcomeBody;
}

export type ParsedEvaluation = EvaluationRequest;
type EscrowJobRef = Extract<NonNullable<EvaluationRequest['job_ref']>, { chain: JobChain }>;

/**
 * The id a request is remembered by. An escrow job has exactly one, whoever pays:
 * otherwise a provider could buy evaluations of the same work until one
 * passes. The slashes keep it apart from any client-chosen job_id.
 */
export function requestKey(parsed: ParsedEvaluation): string | undefined {
  const ref = parsed.job_ref;
  if (!isJobChain(ref?.chain)) return ref?.job_id;
  return `${ref!.chain}/${ref!.contract}/${ref!.job_id}`;
}

/**
 * Body validation only (no payment, no side effects): 400/brief_invalid
 * before any 402 challenge is produced.
 */
export function parseEvaluationRequest(body: unknown): ParsedEvaluation {
  if (typeof body !== 'object' || body === null) {
    throw new ApiError('bad_request', 'JSON body required');
  }

  // deliverable_url is T5-H2; refuse early to avoid SSRF.
  if ('deliverable_url' in body) {
    throw new ApiError(
      'bad_request',
      'deliverable_url is not supported yet; send deliverable.bytes_b64 instead',
    );
  }

  const { brief, deliverable, tier, buyer_seed_commit, job_ref, callback_url } = parseBody(
    evaluationRequestSchema,
    body,
  );

  if (callback_url !== undefined) {
    try {
      parseCallbackUrl(callback_url);
    } catch (e) {
      throw new ApiError('bad_request', (e as Error).message);
    }
  }

  return { brief, deliverable, tier, buyer_seed_commit, job_ref, callback_url };
}

/** Sample jobs spend test funds and model calls, so only this machine may use them. */
function mountTrials(app: Express, trials: TrialRunner): void {
  app.use('/v1/samples', (req: Request, res: Response, next: NextFunction) => {
    // The socket's own address: X-Forwarded-For is the caller's to choose.
    if (/^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress ?? '')) next();
    else sendError(res, 'not_found', 'not found', 404);
  });
  app.get('/v1/samples', (_req: Request, res: Response) => {
    res.json(sampleList());
  });
  app.post('/v1/samples', (req: Request, res: Response) => {
    const sample = (req.body as { sample?: unknown } | undefined)?.sample;
    if (typeof sample !== 'string' || !Object.hasOwn(SAMPLES, sample)) {
      sendError(res, 'bad_request', 'unknown sample', 400);
      return;
    }
    const trial = trials.start(sample as SampleName);
    if (trial === undefined) sendError(res, 'bad_request', 'another sample is still running', 409);
    else res.status(202).json(trial);
  });
  app.get('/v1/samples/:id', (req: Request, res: Response) => {
    const trial = trials.get(String(req.params['id']));
    if (trial === undefined) sendError(res, 'not_found', 'unknown sample job', 404);
    else res.json(trial);
  });
}

const escrowChain = (rec: CaseRecord): JobChain => rec.attestation!.job_ref.chain as JobChain;

function payoutLinks(p: PayoutState | undefined): { label: string; url: string }[] {
  if (p?.state !== 'delivered') return [];
  return [
    { label: 'USDC sent through CCTP', url: txUrl(p.from ?? 'base-sepolia', p.burn_tx!) },
    { label: `Seller paid on ${CHAIN_NAMES[p.chain]}`, url: txUrl(p.chain, p.mint_tx!) },
  ];
}

/** What the dashboard may show of a stored case. Records also hold secrets. */
function publicExtras(store: JsonStore, c: CaseHistory): Partial<CaseHistory> {
  const rec = store.getCase(c.case_id);
  if (rec === undefined || rec.contract !== c.contract) return {};
  return {
    ...(rec.attestation === undefined ? {} : { attestation: rec.attestation }),
    ...(rec.settlement?.tx_hash === undefined || c.links !== undefined
      ? {}
      : {
          links: [
            {
              label: `Settlement on ${CHAIN_NAMES[escrowChain(rec)]}`,
              url: txUrl(escrowChain(rec), rec.settlement.tx_hash),
            },
            ...payoutLinks(rec.payout),
          ],
        }),
  };
}

/** Checks a body that carries a brief and a deliverable. */
function parseBody<T extends { deliverable: { bytes_b64: string } }>(
  schema: ZodType<T>,
  body: unknown,
): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const briefBroken = parsed.error.issues.some((i) => i.path[0] === 'brief');
    throw new ApiError(
      briefBroken ? 'brief_invalid' : 'bad_request',
      parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    );
  }
  if (Buffer.from(parsed.data.deliverable.bytes_b64, 'base64').length === 0) {
    throw new ApiError('bad_request', 'deliverable.bytes_b64 is empty');
  }
  return parsed.data;
}

/**
 * Core of the paid route AFTER settlement (unit-test entry: it performs no
 * payment itself). Registers the paid request as a paid_unopened record and
 * attempts pin + open_case; on failure the record stays pending and is
 * retried with backoff (idempotent by request id).
 */
export async function processEvaluation(
  deps: Pick<GatewayDeps, 'config' | 'store' | 'submitter' | 'scheduler' | 'pinFileFn' | 'pinJsonFn' | 'pendingRetryDelayMs'>,
  origin: string,
  body: unknown,
): Promise<EvaluationOutcome> {
  const parsed = parseEvaluationRequest(body);
  const tierName: TierName = parsed.tier ?? DEFAULT_TIER;
  return settleThenOpen(
    deps,
    origin,
    parsed,
    { amount: TIERS[tierName].feeBaseUnits },
  );
}

export interface SettlementInfo {
  payer?: string;
  amount?: string;
  transaction?: string;
}

/**
 * Register the paid request (BEFORE side effects) and run the first open
 * attempt. Duplicate paid requests with the same job_ref.job_id reuse the
 * existing record (idempotency by request id); an already-opened one is not
 * opened twice.
 */
async function settleThenOpen(
  deps: Pick<
    GatewayDeps,
    | 'config'
    | 'store'
    | 'submitter'
    | 'scheduler'
    | 'pinFileFn'
    | 'pinJsonFn'
    | 'pendingRetryDelayMs'
  >,
  origin: string,
  parsed: ParsedEvaluation,
  payment: SettlementInfo,
): Promise<EvaluationOutcome> {
  const { config, store } = deps;
  const requestId = requestKey(parsed) ?? randomUUID();

  const existing = store.getPendingOpen(requestId);
  if (existing !== undefined && existing.status === 'opened') {
    // Idempotent by request id: never open a second case for a job we
    // already opened (the duplicate payment cannot be refunded here; it is
    // logged and reported as the existing case).
    console.warn(`duplicate paid request for job_id ${requestId}; case ${existing.case_id} already open`);
    return outcomeOf(config, existing);
  }

  const rec = existing ?? buildPendingRecord(origin, requestId, parsed, payment);
  store.putPendingOpen(rec);

  const ok = await attemptPendingOpen(deps, rec);
  if (!ok) schedulePendingRetry(deps, rec.request_id);
  return outcomeOf(config, rec);
}

/** The 202 answer for a paid request, opened or still being retried. */
function outcomeOf(config: Config, rec: PendingOpenRecord): EvaluationOutcome {
  const { spec_hash, deliverable_hash } = rec;
  if (rec.status === 'opened') {
    return {
      status: 202,
      body: {
        case_id: rec.case_id!,
        status: 'opened',
        spec_hash,
        deliverable_hash,
        stellar: { contract: config.CASE_MANAGER_ID, tx_hash: rec.tx_hash! },
      },
    };
  }
  return {
    status: 202,
    body: {
      status: 'pending_open',
      request_id: rec.request_id,
      amount: rec.amount,
      spec_hash,
      deliverable_hash,
      error: rec.last_error ?? 'the case is still being opened',
    },
  };
}

/** Build the paid_unopened record (seal + salts now; pins/open_case later). */
function buildPendingRecord(
  origin: string,
  requestId: string,
  parsed: ParsedEvaluation,
  payment: SettlementInfo,
): PendingOpenRecord {
  const tierName: TierName = parsed.tier ?? DEFAULT_TIER;

  // IF-4: seal {brief, deliverable} with a fresh content key. Sealing happens
  // once here so retries reuse the same key, salts and ciphertext.
  const sealed = sealContent({
    brief: parsed.brief,
    deliverable: {
      mime: parsed.deliverable.mime,
      bytes_b64: parsed.deliverable.bytes_b64,
    },
  });

  // Seed salts (IF-2 Web2 row): party 2 is always the gateway. Party 1 is
  // the buyer's salt — client-supplied commit, else gateway-generated and
  // revealed by us.
  const gatewaySalt = randomBytes(32);
  const gatewayCommit = createHash('sha256').update(gatewaySalt).digest();
  let buyerSalt: Buffer | undefined;
  let buyerCommit: Buffer;
  if (parsed.buyer_seed_commit !== undefined) {
    buyerCommit = Buffer.from(parsed.buyer_seed_commit.slice(2), 'hex');
  } else {
    buyerSalt = randomBytes(32);
    buyerCommit = createHash('sha256').update(buyerSalt).digest();
  }

  return {
    request_id: requestId,
    payer: payment.payer,
    amount: payment.amount ?? TIERS[tierName].feeBaseUnits,
    transaction: payment.transaction,
    ...(isJobChain(parsed.job_ref?.chain)
      ? { chain: Chain[parsed.job_ref!.chain as JobChain], origin: parsed.job_ref!.contract!, job_id: parsed.job_ref!.job_id }
      : { origin, job_id: requestId }),
    tier: tierName,
    spec_hash: sealed.spec_hash,
    deliverable_hash: sealed.deliverable_hash,
    sealed_ciphertext_b64: Buffer.from(sealed.ciphertext).toString('base64'),
    envelope: buildEnvelope(sealed, ''),
    content_key_hex: Buffer.from(sealed.contentKey).toString('hex'),
    content_nonce_hex: Buffer.from(sealed.contentNonce).toString('hex'),
    gateway_salt_hex: gatewaySalt.toString('hex'),
    buyer_salt_hex: buyerSalt?.toString('hex'),
    buyer_seed_commit_hex: buyerCommit.toString('hex'),
    gateway_seed_commit_hex: gatewayCommit.toString('hex'),
    callback_url: parsed.callback_url,
    status: 'paid_unopened',
    attempts: 0,
    created_at: Math.floor(Date.now() / 1000),
    updated_at: Math.floor(Date.now() / 1000),
  };
}

/**
 * One pin + open_case attempt for a pending record. Every step persists its
 * result, so a crash mid-pipeline resumes without redoing completed steps.
 * Returns true and fills rec.case_id/tx_hash on success; on failure bumps
 * attempts/last_error and returns false (record stays paid_unopened).
 */
export async function attemptPendingOpen(
  deps: Pick<
    GatewayDeps,
    'config' | 'store' | 'submitter' | 'scheduler' | 'pinFileFn' | 'pinJsonFn'
  >,
  rec: PendingOpenRecord,
): Promise<boolean> {
  const { config, store, submitter, scheduler } = deps;
  const touch = (patch: Partial<PendingOpenRecord>): void => {
    Object.assign(rec, patch, { updated_at: Math.floor(Date.now() / 1000) });
    store.putPendingOpen(rec);
  };

  try {
    // Pin the ciphertext, then the envelope itself (IF-4). Reuse earlier
    // pins across retries (idempotent, no duplicate IPFS content).
    if (rec.ciphertext_cid === undefined) {
      const ciphertext = Buffer.from(rec.sealed_ciphertext_b64, 'base64');
      const cid = await (deps.pinFileFn ?? pinFile)(config.PINATA_JWT, 'content.bin', ciphertext);
      const envelope = { ...rec.envelope, ciphertext_cid: cid };
      touch({ ciphertext_cid: cid, envelope });
    }
    if (rec.envelope_cid === undefined) {
      const cid = await (deps.pinJsonFn ?? pinJson)(
        config.PINATA_JWT,
        'envelope.json',
        rec.envelope,
      );
      touch({ envelope_cid: cid });
    }

    let opened: Awaited<ReturnType<CaseSubmitter['openCase']>> | undefined;
    if (rec.status === 'submitted') {
      if (rec.signed_tx_hash === undefined || rec.max_time === undefined) {
        throw new Error('submitted open_case record is missing its signed hash or max_time');
      }
      const found = await submitter.lookupTransaction(rec.signed_tx_hash);
      if (found.status === 'SUCCESS') {
        // The original transaction landed even though its RPC response was
        // lost. Recover its return value; never submit another open_case.
        opened = {
          txHash: found.result.txHash,
          ledger: found.result.ledger,
          caseId: found.result.returnValue?.toString(),
        };
      } else if (
        found.status === 'NOT_FOUND' &&
        Math.floor(Date.now() / 1000) <= rec.max_time + 30
      ) {
        touch({ last_error: `open_case ${rec.signed_tx_hash} is still awaiting inclusion` });
        return false;
      } else {
        // FAILED can never succeed. After maxTime + ledger-close slack,
        // NOT_FOUND can never land. Only these outcomes permit a rebuild.
        touch({ status: 'paid_unopened', signed_tx_hash: undefined, max_time: undefined });
      }
    }

    if (opened === undefined) {
      opened = await submitter.openCase({
        chain: rec.chain ?? Chain.web2,
        jobRefContract: rec.origin,
        jobRefJobId: rec.job_id,
        specHash: Buffer.from(rec.spec_hash.slice(2), 'hex'),
        deliverableHash: Buffer.from(rec.deliverable_hash.slice(2), 'hex'),
        tier: TIERS[rec.tier as TierName].code,
        fee: TIERS[rec.tier as TierName].feeBaseUnits,
        buyerSeedCommit: Buffer.from(rec.buyer_seed_commit_hex, 'hex'),
        gatewaySeedCommit: Buffer.from(rec.gateway_seed_commit_hex, 'hex'),
      }, (submission) => {
        touch({
          status: 'submitted',
          signed_tx_hash: submission.signed_tx_hash,
          max_time: submission.max_time,
          last_error: undefined,
        });
      });
    }
    const openedLedger = await submitter.getLatestLedger();
    if (opened.caseId === undefined) {
      throw new Error(
        `open_case succeeded (${opened.txHash}) but the returned case_id could not be parsed`,
      );
    }

    store.putCase({
      case_id: opened.caseId,
      job_id: rec.job_id,
      tier: rec.tier,
      spec_hash: rec.spec_hash,
      deliverable_hash: rec.deliverable_hash,
      ciphertext_cid: rec.ciphertext_cid!,
      envelope_cid: rec.envelope_cid,
      envelope: rec.envelope,
      content_key_hex: rec.content_key_hex,
      content_nonce_hex: rec.content_nonce_hex,
      gateway_salt_hex: rec.gateway_salt_hex,
      buyer_salt_hex: rec.buyer_salt_hex,
      opened_ledger: openedLedger,
      tx_hash: opened.txHash,
      created_at: rec.created_at,
      contract: config.CASE_MANAGER_ID,
      callback_url: rec.callback_url,
    });

    scheduler.schedule({
      case_id: opened.caseId,
      buyer_salt_hex: rec.buyer_salt_hex,
      gateway_salt_hex: rec.gateway_salt_hex,
      not_before_ledger: opened.ledger + 1, // reveal ≥ 1 ledger after open
    });

    touch({ status: 'opened', case_id: opened.caseId, tx_hash: opened.txHash, last_error: undefined });
    return true;
  } catch (err) {
    touch({
      attempts: rec.attempts + 1,
      last_error: (err as Error).message,
    });
    return false;
  }
}

// ---- pending-open retry loop (paid requests must never be dropped) ----

const RETRY_BASE_MS = 5000;
const RETRY_MAX_MS = 5 * 60_000;

const retryTimers = new WeakMap<object, Map<string, ReturnType<typeof setTimeout>>>();

function timersFor(deps: object): Map<string, ReturnType<typeof setTimeout>> {
  let m = retryTimers.get(deps);
  if (m === undefined) {
    m = new Map();
    retryTimers.set(deps, m);
  }
  return m;
}

/** Schedule one retry attempt for a pending record (no-op if one is queued). */
function schedulePendingRetry(
  deps: Pick<GatewayDeps, 'config' | 'store' | 'submitter' | 'scheduler' | 'pinFileFn' | 'pinJsonFn' | 'pendingRetryDelayMs'>,
  requestId: string,
): void {
  const timers = timersFor(deps);
  if (timers.has(requestId)) return; // a retry is already queued
  const rec = deps.store.getPendingOpen(requestId);
  if (rec === undefined || rec.status === 'opened') return;

  const base = deps.pendingRetryDelayMs ?? RETRY_BASE_MS;
  const delay = Math.min(base * 2 ** rec.attempts, RETRY_MAX_MS);
  const timer = setTimeout(() => {
    timers.delete(requestId);
    void retryPendingOpen(deps, requestId);
  }, delay);
  timer.unref?.();
  timers.set(requestId, timer);
}

async function retryPendingOpen(
  deps: Pick<GatewayDeps, 'config' | 'store' | 'submitter' | 'scheduler' | 'pinFileFn' | 'pinJsonFn' | 'pendingRetryDelayMs'>,
  requestId: string,
): Promise<void> {
  const rec = deps.store.getPendingOpen(requestId);
  if (rec === undefined || rec.status === 'opened') return;
  const ok = await attemptPendingOpen(deps, rec);
  if (!ok) schedulePendingRetry(deps, requestId);
}

/** Resume retrying paid-but-unopened records after a restart. */
export function resumePendingOpens(
  deps: Pick<GatewayDeps, 'config' | 'store' | 'submitter' | 'scheduler' | 'pinFileFn' | 'pinJsonFn' | 'pendingRetryDelayMs'>,
): void {
  for (const rec of deps.store.listPendingOpens()) {
    schedulePendingRetry(deps, rec.request_id);
  }
}
