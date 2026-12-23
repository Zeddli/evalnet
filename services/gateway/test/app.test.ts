import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { getAddress } from 'viem';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import request, { type Response } from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TrialRunner } from '../src/trial.js';
import { buildGatewayApp, processEvaluation, type GatewayDeps, type EvaluationOutcome, type OpenedOutcomeBody } from '../src/app.js';
import { signAttestation } from '@evalnet/attestation';
import { type JobLane, JobRefused } from '../src/lanes.js';
import { JsonStore } from '../src/store.js';
import type { ChainCase } from '../src/verdicts.js';
import { RevealScheduler } from '../src/revealer.js';
import { HTTPFacilitatorClient } from '@x402/core/server';
import canonicalize from 'canonicalize';
import { createHash } from 'node:crypto';
import { requestEvaluation } from '../src/client.js';
import { USDC_BASE, USDC_TESTNET, TIERS } from '../src/tiers.js';

const kp = Keypair.random();
const secret = kp.secret();
const payTo = kp.publicKey();

const config = {
  STELLAR_RPC_URL: 'https://soroban-testnet.stellar.org',
  STELLAR_NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
  CASE_MANAGER_ID: 'C' + 'A'.repeat(55),
  GATEWAY_SECRET: secret,
  PAY_TO: payTo,
  X402_FACILITATOR_URL: 'https://channels.openzeppelin.com/x402/testnet',
  BASE_X402_FACILITATOR_URL: 'http://base-facilitator.invalid',
  SOLANA_RPC_URL: 'http://solana.invalid',
  OZ_RELAYER_API_KEY: 'test-key',
  PINATA_JWT: 'test-jwt',
  RELAYER_ED25519_SK: '0x' + '11'.repeat(32),
  RELAYER_SECP256K1_SK: '0x' + '22'.repeat(32),
  PUBLIC_ORIGIN: 'https://gw.example',
  BASE_RPC_URL: 'http://127.0.0.1:1',
  IPFS_GATEWAY_URL: 'amber-rational-canidae-672.mypinata.cloud',
  DATA_DIR: '/tmp/evalnet-gateway-app-test',
  PORT: 8081,
};

let dir: string;
let deps: GatewayDeps;
let pinnedFiles: { name: string; bytes: Uint8Array }[] = [];

const fakeSubmitter = {
  address: payTo,
  getLatestLedger: async () => 500,
  openCase: async (args: { fee: string; tier: number }) => {
    lastOpenArgs = args;
    return { txHash: 'f'.repeat(64), ledger: 501, caseId: '1' };
  },
  revealSeed: async () => ({ txHash: 'e'.repeat(64), ledger: 502 }),
};
let lastOpenArgs: Record<string, unknown> | undefined;

const baseWith = (checkJob: JobLane['checkJob']): JobLane => ({
  checkJob,
  settle: async () => null,
  payoutOf: async () => undefined,
  forward: async () => '0x',
  forwarded: async () => true,
});

/** Local mock of the OZ facilitator (no network): enough for verify+settle. */
function mockFacilitator(opts?: {
  settle?: Record<string, unknown>;
  events?: string[];
}): HTTPFacilitatorClient {
  return {
    async getSupported() {
      return {
        kinds: [{ x402Version: 2, scheme: 'exact', network: 'stellar:testnet', extra: {} }],
        extensions: [],
      };
    },
    async verify() {
      opts?.events?.push('verify');
      return { isValid: true, payer: payTo };
    },
    async settle() {
      opts?.events?.push('settle');
      return {
        success: true,
        transaction: 'mock-settle-tx',
        network: 'stellar:testnet',
        payer: payTo,
        ...opts?.settle,
      };
    },
  } as unknown as HTTPFacilitatorClient;
}

/** Full x402 round trip: take the 402 challenge, answer it with a payload the mock facilitator accepts. */
async function paidPost(
  app: ReturnType<typeof buildGatewayApp>,
  body: Record<string, unknown>,
): Promise<Response> {
  const challengeRes = await request(app).post('/v1/evaluations').send(body);
  expect(challengeRes.status).toBe(402);
  const challenge = JSON.parse(
    Buffer.from(challengeRes.headers['payment-required'] as string, 'base64').toString('utf8'),
  ) as { accepts: Record<string, unknown>[] };
  const payload = { x402Version: 2, accepted: challenge.accepts[0], payload: { mock: true } };
  return request(app)
    .post('/v1/evaluations')
    .set('payment-signature', Buffer.from(JSON.stringify(payload)).toString('base64'))
    .send(body);
}

function expectOpened(out: EvaluationOutcome): OpenedOutcomeBody {
  expect(out.body.status).toBe('opened');
  if (out.body.status !== 'opened') throw new Error('expected opened outcome');
  return out.body;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'evalnet-gw-app-'));
  pinnedFiles = [];
  lastOpenArgs = undefined;
  const store = new JsonStore(dir);
  deps = {
    config: { ...config, DATA_DIR: dir },
    store,
    submitter: fakeSubmitter as unknown as GatewayDeps['submitter'],
    scheduler: new RevealScheduler(
      fakeSubmitter as unknown as GatewayDeps['submitter'],
      store,
    ),
    pinFileFn: async (_jwt: string, name: string, bytes: Uint8Array) => {
      pinnedFiles.push({ name, bytes });
      return 'bafy-' + name;
    },
    pinJsonFn: async (_jwt: string, name: string, _value?: object) => 'bafy-' + name,
    facilitator: mockFacilitator(),
    syncFacilitator: true,
  };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const brief = {
  v: 1,
  title: 'unit brief',
  criteria: [{ id: 'c1', text: 'Valid JSON', must: true, check: 'llm' }],
  format: { mime: ['application/json'], max_bytes: 1048576 },
  deadline: 1766400000,
};

const validBody = () => ({
  brief,
  deliverable: { mime: 'application/json', bytes_b64: Buffer.from('{"ok":true}').toString('base64') },
  tier: 'medium',
});

describe('402 challenge shape', () => {
  it('unpaid request → 402 with PAYMENT-REQUIRED challenge (medium default price)', async () => {
    const app = buildGatewayApp(deps);
    const res = await request(app)
      .post('/v1/evaluations')
      .send(validBody());
    expect(res.status).toBe(402);

    const header = res.headers['payment-required'] as string;
    expect(header).toBeDefined();
    const challenge = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as {
      x402Version: number;
      resource: { url: string };
      accepts: {
        scheme: string;
        network: string;
        asset: string;
        amount: string;
        payTo: string;
      }[];
    };
    expect(challenge.x402Version).toBe(2);
    expect(challenge.accepts).toHaveLength(1);
    const a = challenge.accepts[0]!;
    expect(a.scheme).toBe('exact');
    expect(a.network).toBe('stellar:testnet');
    expect(a.asset).toBe(USDC_TESTNET);
    expect(a.amount).toBe(TIERS.medium.feeBaseUnits); // default tier = medium
    expect(a.payTo).toBe(payTo);
  });

  it('tier low in the body → low-tier challenge price', async () => {
    const app = buildGatewayApp(deps);
    const res = await request(app)
      .post('/v1/evaluations')
      .send({ ...validBody(), tier: 'low' });
    expect(res.status).toBe(402);
    const challenge = JSON.parse(
      Buffer.from(res.headers['payment-required'] as string, 'base64').toString('utf8'),
    ) as { accepts: { amount: string }[] };
    expect(challenge.accepts[0]!.amount).toBe(TIERS.low.feeBaseUnits);
  });

  it('invalid bodies fail before any payment challenge', async () => {
    const app = buildGatewayApp(deps);
    const invalidBrief = validBody() as Record<string, unknown>;
    invalidBrief['brief'] = { ...brief, v: 2 };

    for (const body of [
      invalidBrief,
      { ...validBody(), deliverable_url: 'http://169.254.169.254/latest/meta-data' },
    ]) {
      const res = await request(app).post('/v1/evaluations').send(body);
      expect(res.status).toBe(400);
      expect(res.headers['payment-required']).toBeUndefined();
      expect(res.body.error).toMatchObject({ message: expect.any(String) });
    }
    expect(lastOpenArgs).toBeUndefined();
  });

  it('oversized bodies fail before any payment challenge', async () => {
    const app = buildGatewayApp(deps);
    const res = await request(app)
      .post('/v1/evaluations')
      .send({
        ...validBody(),
        deliverable: {
          mime: 'application/json',
          bytes_b64: Buffer.alloc(2 * 1024 * 1024).toString('base64'),
        },
      });
    expect(res.status).toBe(413);
    expect(res.headers['payment-required']).toBeUndefined();
    expect(res.body.error.code).toBe('too_large');
  });

  it('unknown routes return the IF-6 error envelope', async () => {
    const app = buildGatewayApp(deps);
    const res = await request(app).get('/v1/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: 'not_found', message: expect.any(String) } });
  });
});

describe('settlement-safe paid route', () => {
  it('settles before pinning and open_case, then returns PAYMENT-RESPONSE', async () => {
    const events: string[] = [];
    const ordered: GatewayDeps = {
      ...deps,
      facilitator: mockFacilitator({ events }),
      pinFileFn: async () => {
        events.push('pin');
        return 'bafy-content.bin';
      },
      submitter: {
        ...fakeSubmitter,
        openCase: async () => {
          events.push('open_case');
          return { txHash: 'f'.repeat(64), ledger: 501, caseId: '1' };
        },
      } as unknown as GatewayDeps['submitter'],
    };
    const res = await paidPost(buildGatewayApp(ordered), validBody());

    expect(res.status).toBe(202);
    expect(res.body.status).toBe('opened');
    expect(events).toEqual(['verify', 'settle', 'pin', 'open_case']);
    const settlement = JSON.parse(
      Buffer.from(res.headers['payment-response'] as string, 'base64').toString('utf8'),
    ) as { success: boolean; transaction: string };
    expect(settlement).toMatchObject({ success: true, transaction: 'mock-settle-tx' });
  });

  it('settlement failure returns 402 without pinning or open_case', async () => {
    let pinCalls = 0;
    let openCalls = 0;
    const failing: GatewayDeps = {
      ...deps,
      facilitator: mockFacilitator({
        settle: { success: false, errorReason: 'settlement reverted', transaction: '' },
      }),
      pinFileFn: async () => {
        pinCalls += 1;
        return 'bafy-content.bin';
      },
      pinJsonFn: async () => {
        pinCalls += 1;
        return 'bafy-envelope.json';
      },
      submitter: {
        ...fakeSubmitter,
        openCase: async () => {
          openCalls += 1;
          return { txHash: 'f'.repeat(64), ledger: 501, caseId: '1' };
        },
      } as unknown as GatewayDeps['submitter'],
    };
    const res = await paidPost(buildGatewayApp(failing), validBody());

    expect(res.status).toBe(402);
    expect(openCalls).toBe(0);
    expect(pinCalls).toBe(0);
    expect(failing.store.listPendingOpens()).toHaveLength(0);
  });

  it('persists paid_unopened after open_case failure and retries it idempotently', async () => {
    const openArgs: unknown[] = [];
    const submitter = {
      ...fakeSubmitter,
      openCase: async (args: { fee: string; tier: number }) => {
        openArgs.push(args);
        if (openArgs.length === 1) throw new Error('rpc down');
        return { txHash: 'a'.repeat(64), ledger: 501, caseId: '7' };
      },
    } as unknown as GatewayDeps['submitter'];
    const flaky: GatewayDeps = {
      ...deps,
      submitter,
      scheduler: new RevealScheduler(submitter, deps.store),
      pendingRetryDelayMs: 10,
    };
    const body = {
      ...validBody(),
      job_ref: { contract: 'https://jobs.example', job_id: 'paid-job-1' },
    };
    const res = await paidPost(buildGatewayApp(flaky), body);

    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: 'pending_open', request_id: 'paid-job-1' });
    expect(res.headers['payment-response']).toBeDefined();
    let rec = flaky.store.getPendingOpen('paid-job-1')!;
    expect(rec).toMatchObject({
      status: 'paid_unopened',
      payer: payTo,
      amount: TIERS.medium.feeBaseUnits,
      transaction: 'mock-settle-tx',
      ciphertext_cid: 'bafy-content.bin',
      envelope_cid: 'bafy-envelope.json',
      attempts: 1,
    });
    expect(rec.sealed_ciphertext_b64.length).toBeGreaterThan(0);
    expect(rec.buyer_seed_commit_hex).toMatch(/^[0-9a-f]{64}$/);

    const deadline = Date.now() + 5000;
    while (rec.status !== 'opened' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
      rec = flaky.store.getPendingOpen('paid-job-1')!;
    }
    expect(rec.status).toBe('opened');
    expect(rec.case_id).toBe('7');
    expect(openArgs).toHaveLength(2);
    expect(openArgs[1]).toEqual(openArgs[0]);
    expect(flaky.store.getCase('7')).toBeDefined();
    expect(flaky.store.getReveal('7')).toBeDefined();
    expect(flaky.store.listPendingOpens()).toHaveLength(0);
  });
});

describe('processEvaluation (paid-path core)', () => {
  it('validates, hashes like the evaluator would, seals, stores and schedules', async () => {
    const out = expectOpened(await processEvaluation(deps, 'https://gw.example', validBody()));

    // 202 body per IF-6
    expect(out.case_id).toBe('1');
    expect(out.stellar).toEqual({
      contract: config.CASE_MANAGER_ID,
      tx_hash: 'f'.repeat(64),
    });

    // spec_hash must equal sha256(JCS(brief)) computed independently — the
    // same way the evaluator/attestation stack computes it.
    const manualSpec = '0x' + createHash('sha256').update(canonicalize(brief)!).digest('hex');
    expect(out.spec_hash).toBe(manualSpec);
    const manualDeliverable =
      '0x' + createHash('sha256').update(Buffer.from('{"ok":true}')).digest('hex');
    expect(out.deliverable_hash).toBe(manualDeliverable);

    // ciphertext was pinned (only the ciphertext, not the plaintext)
    expect(pinnedFiles.some((f) => f.name === 'content.bin')).toBe(true);
    const pinned = pinnedFiles.find((f) => f.name === 'content.bin')!.bytes;
    const plaintext = Buffer.from('{"brief":', 'utf8');
    expect(Buffer.from(pinned.slice(0, 9)).equals(plaintext)).toBe(false);

    // store holds the local secrets, keyed by case_id
    const rec = deps.store.getCase('1')!;
    expect(rec.content_key_hex).toMatch(/^[0-9a-f]{64}$/);
    expect(rec.gateway_salt_hex).toMatch(/^[0-9a-f]{64}$/);
    expect(rec.buyer_salt_hex).toBeDefined(); // gateway-generated (no commit supplied)
    expect(rec.tx_hash).toBe('f'.repeat(64));

    // reveal job: both parties, ≥ 1 ledger after open (501)
    const job = deps.store.getReveal('1')!;
    expect(job.status).toBe('pending');
    expect(job.pending_buyer).toBe(true);
    expect(job.pending_gateway).toBe(true);
    expect(job.not_before_ledger).toBe(502);

    // on-chain args: web2 chain, gateway origin, tier + fee of the request
    expect(lastOpenArgs).toBeDefined();
    expect(lastOpenArgs!['fee']).toBe(TIERS.medium.feeBaseUnits);
  });

  it('client-supplied buyer_seed_commit → gateway does not hold the buyer salt', async () => {
    const commit = createHash('sha256').update(Buffer.alloc(32, 7)).digest('hex');
    await processEvaluation(deps, 'https://gw.example', {
      ...validBody(),
      buyer_seed_commit: '0x' + commit,
    });
    const rec = deps.store.getCase('1')!;
    expect(rec.buyer_salt_hex).toBeUndefined();
    const job = deps.store.getReveal('1')!;
    expect(job.pending_buyer).toBe(false);
    expect(job.pending_gateway).toBe(true);
  });

  it('rejects deliverable_url with bad_request (SSRF guard until T5-H2)', async () => {
    await expect(
      processEvaluation(deps, 'https://gw.example', {
        ...validBody(),
        deliverable_url: 'http://169.254.169.254/latest/meta-data',
      }),
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
  });

  it('rejects an invalid brief with brief_invalid', async () => {
    const bad = validBody() as Record<string, unknown>;
    bad['brief'] = { ...brief, v: 2 };
    await expect(processEvaluation(deps, 'https://gw.example', bad)).rejects.toMatchObject({
      code: 'brief_invalid',
      status: 400,
    });
  });

  it('rejects an empty deliverable with bad_request', async () => {
    await expect(
      processEvaluation(deps, 'https://gw.example', {
        ...validBody(),
        deliverable: { mime: 'application/json', bytes_b64: '' },
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });
  });
});

describe('job_id', () => {
  const job = (job_id: string) => ({ ...validBody(), job_ref: { job_id } });

  it('is never charged twice, and cannot be reused for other work', async () => {
    const events: string[] = [];
    const app = buildGatewayApp({ ...deps, facilitator: mockFacilitator({ events }) });
    const first = await paidPost(app, job('order-1'));
    expect(first.body).toMatchObject({ case_id: '1', status: 'opened' });
    const paidEvents = events.length;

    const again = await request(app).post('/v1/evaluations').send(job('order-1'));
    expect(again.status).toBe(202);
    expect(again.body).toEqual(first.body);

    const other = await request(app)
      .post('/v1/evaluations')
      .send({ ...job('order-1'), brief: { ...brief, title: 'something else' } });
    expect(other.status).toBe(400);
    expect(events).toHaveLength(paidEvents);
  });

  it('cannot name an inherited object property', async () => {
    const app = buildGatewayApp(deps);
    for (const id of ['__proto__', 'constructor', 'toString']) {
      expect((await request(app).get(`/v1/evaluations/${id}`)).status, id).toBe(404);
      expect((await request(app).get(`/v1/cases/${id}/envelope`)).status, id).toBe(404);
    }
    const raw = JSON.stringify(job('PLACEHOLDER')).replace('PLACEHOLDER', '__proto__');
    const res = await request(app)
      .post('/v1/evaluations')
      .set('content-type', 'application/json')
      .send(raw);
    expect(res.status).toBe(400);
  });
});

describe('Base jobs', () => {
  const contract = '0x' + 'ab'.repeat(20);
  const baseBody = () => ({
    ...validBody(),
    job_ref: { chain: 'base-sepolia', contract, job_id: '7', submit_tx: '0x' + '1'.repeat(64) },
  });
  const withBase = (checkJob: JobLane['checkJob']) =>
    buildGatewayApp({ ...deps, lanes: { 'base-sepolia': baseWith(checkJob) } });

  it('are checked before payment, opened under their own reference, and sold once', async () => {
    const checked: unknown[] = [];
    const app = withBase(async (req) => void checked.push(req));
    const first = await paidPost(app, baseBody());
    expect(first.status).toBe(202);
    expect(checked[0]).toMatchObject({
      contract,
      jobId: '7',
      specHash: first.body.spec_hash,
      deliverableHash: first.body.deliverable_hash,
      tier: 'medium',
    });
    expect(lastOpenArgs).toMatchObject({ chain: 2, jobRefContract: contract, jobRefJobId: '7' });

    // A second evaluation of the job is never sold, whatever tier it asks for.
    lastOpenArgs = undefined;
    const again = await request(app)
      .post('/v1/evaluations')
      .send({ ...baseBody(), tier: 'high' });
    expect(again.headers['payment-required']).toBeUndefined();
    expect(lastOpenArgs).toBeUndefined();
  });

  it('are refused without charging when the job is unsuitable, unreadable or unsupported', async () => {
    const cases: [ReturnType<typeof buildGatewayApp>, number, string][] = [
      [withBase(() => Promise.reject(new JobRefused('too late'))), 400, 'too late'],
      [withBase(() => Promise.reject(new Error('rpc secret url'))), 502, 'could not read the job'],
      [buildGatewayApp(deps), 400, 'does not evaluate Base jobs'],
    ];
    for (const [app, status, message] of cases) {
      const res = await request(app).post('/v1/evaluations').send(baseBody());
      expect(res.status).toBe(status);
      expect(res.body.error.message).toContain(message);
      expect(JSON.stringify(res.body)).not.toContain('secret');
      expect(res.headers['payment-required']).toBeUndefined();
    }
  });

  describe('paid for on Base', () => {
    const payee = '0x' + '5e'.repeat(20);
    const network = 'eip155:84532';
    const buyerKey = '0x' + '11'.repeat(32);
    const withPayments = (over: Partial<HTTPFacilitatorClient> = {}) => {
      const settled: { payload: unknown; requirements: unknown }[] = [];
      const facilitator = {
        getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network }], extensions: [], signers: {} }),
        verify: async () => ({ isValid: true, payer: '0xbuyer' }),
        settle: async (payload: unknown, requirements: unknown) => {
          settled.push({ payload, requirements });
          return { success: true, transaction: '0xpaid', network, payer: '0xbuyer' };
        },
        ...over,
      } as unknown as HTTPFacilitatorClient;
      const app = buildGatewayApp({
        ...deps,
        lanes: { 'base-sepolia': baseWith(async () => {}) },
        payments: { 'base-sepolia': { payTo: payee, facilitator } },
      });
      return { app, settled };
    };
    const offers = async (app: ReturnType<typeof buildGatewayApp>, body: object) => {
      const res = await request(app).post('/v1/evaluations').send(body);
      expect(res.status).toBe(402);
      const header = Buffer.from(res.headers['payment-required'] as string, 'base64').toString('utf8');
      return (JSON.parse(header) as { accepts: { network: string; amount: string; payTo: string }[] }).accepts;
    };

    it('our client signs for Base USDC, and only then the case opens', async () => {
      const { app, settled } = withPayments();
      const server = app.listen(0, '127.0.0.1');
      try {
        await once(server, 'listening');
        const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const pay = (maxPayment: bigint) =>
          requestEvaluation({ baseUrl, walletSecret: buyerKey, maxPayment }, { ...baseBody(), tier: 'low' });
        await expect(pay(499_999n)).rejects.toThrow('refusing to pay');
        expect(lastOpenArgs).toBeUndefined();
        expect((await pay(500_000n)).body['status']).toBe('opened');
      } finally {
        server.close();
      }
      expect(settled).toHaveLength(1);
      expect(settled[0]!.requirements).toMatchObject({ network, asset: USDC_BASE, amount: '500000', payTo: payee });
      expect(settled[0]!.payload).toMatchObject({
        payload: { authorization: { to: getAddress(payee), value: '500000' }, signature: expect.stringMatching(/^0x/) },
      });
    });

    it('is offered for Base jobs only, next to Stellar', async () => {
      const { app } = withPayments();
      expect((await offers(app, baseBody())).map((a) => a.network)).toEqual(['stellar:testnet', network]);
      expect((await offers(app, validBody())).map((a) => a.network)).toEqual(['stellar:testnet']);
    });

    it('falls back to Stellar when the Base facilitator is down', async () => {
      const { app } = withPayments({ getSupported: () => Promise.reject(new Error('down')) });
      expect((await offers(app, baseBody())).map((a) => a.network)).toEqual(['stellar:testnet']);
    });
  });

  it('need a lowercase address, a canonical id and the submission', async () => {
    const app = withBase(async () => {});
    const ref = baseBody().job_ref;
    for (const bad of [
      { ...ref, contract: contract.toUpperCase().replace('0X', '0x') },
      { ...ref, job_id: '07' },
      { ...ref, submit_tx: undefined },
      { ...ref, delivery_tx: 'not base58!' },
    ]) {
      const res = await request(app)
        .post('/v1/evaluations')
        .send({ ...validBody(), job_ref: bad });
      expect(res.status).toBe(400);
    }
  });
});

describe('content of Stellar escrow cases', () => {
  const content = () => {
    const { deliverable } = validBody();
    return { brief, deliverable };
  };
  const hash = (data: string) => createHash('sha256').update(data).digest();
  const view = (over: Partial<ChainCase> = {}): ChainCase => ({
    case_id: 77n,
    job_ref: { chain: 1, contract: 'C' + 'B'.repeat(55), job_id: '3' },
    spec_hash: hash(canonicalize(brief)!),
    deliverable_hash: hash('{"ok":true}'),
    tier: 1,
    phase: 1,
    approve: 0,
    reject: 0,
    outcome: 0,
    ...over,
  });
  const post = (v: ChainCase | Error, body: object = content(), id = '77') =>
    request(
      buildGatewayApp({
        ...deps,
        readCase: async () => {
          if (v instanceof Error) throw v;
          return v;
        },
      }),
    )
      .post(`/v1/cases/${id}/content`)
      .send(body);

  it('is taken once, for free, and stored for the committee', async () => {
    const res = await post(view());
    expect(res.status).toBe(200);
    const rec = deps.store.getCase('77')!;
    expect(rec).toMatchObject({ job_id: '3', tier: 'low', opened_ledger: 500, contract: config.CASE_MANAGER_ID });
    expect(rec.envelope!.content_key_wrapped).toEqual({});
    // The key never leaves the gateway unwrapped.
    expect(JSON.stringify([res.body, rec.envelope])).not.toContain(rec.content_key_hex);

    // A second upload keeps the first key, which members may already hold.
    expect((await post(view())).status).toBe(200);
    expect(deps.store.getCase('77')!.content_key_hex).toBe(rec.content_key_hex);
    expect(pinnedFiles).toHaveLength(1);
  });

  it('is refused, and nothing pinned, unless it is what the case was paid for', async () => {
    const other = { mime: 'application/json', bytes_b64: Buffer.from('{}').toString('base64') };
    const refused: [ReturnType<typeof post>, number, string][] = [
      [post(view(), { ...content(), deliverable: other }), 400, 'does not match'],
      [post(view(), { ...content(), brief: { ...brief, title: 'easier' } }), 400, 'does not match'],
      [post(view({ job_ref: { chain: 4, contract: 'https://gw.example', job_id: 'x' } })), 400, 'escrow'],
      [post(view({ phase: 2 })), 400, 'too late'],
      [post(view(), { ...content(), tier: 'low' }), 400, 'tier'],
      [post(new Error('HostError: Error(Contract, #3)')), 404, 'unknown case'],
      [post(new Error('rpc down')), 502, 'try again'],
      [post(view(), content(), '__proto__'), 404, 'unknown case'],
    ];
    for (const [pending, status, message] of refused) {
      const res = await pending;
      expect(res.body.error.message).toContain(message);
      expect(res.status).toBe(status);
    }
    expect(pinnedFiles).toHaveLength(0);
    expect(deps.store.getCase('77')).toBeUndefined();
  });
});

describe('on-chain job origin', () => {
  it('is the configured one, whatever Host header the client sends', async () => {
    const app = buildGatewayApp(deps);
    const headers = { host: 'evil.example', 'x-forwarded-host': 'evil.example' };
    const challenge = await request(app).post('/v1/evaluations').set(headers).send(validBody());
    const accepted = (
      JSON.parse(
        Buffer.from(challenge.headers['payment-required'] as string, 'base64').toString('utf8'),
      ) as { accepts: unknown[] }
    ).accepts[0];
    const payment = { x402Version: 2, accepted, payload: { mock: true } };
    await request(app)
      .post('/v1/evaluations')
      .set({
        ...headers,
        'payment-signature': Buffer.from(JSON.stringify(payment)).toString('base64'),
      })
      .send(validBody());
    expect(lastOpenArgs!['jobRefContract']).toBe('https://gw.example');
  });
});

describe('callback_url', () => {
  it('is refused before any payment unless it is a public https address', async () => {
    const app = buildGatewayApp({ ...deps, resolveHost: async () => ['8.8.8.8', '192.168.0.1'] });
    for (const callback_url of ['http://hook.example/', 'https://127.0.0.1/', 'https://hook.example/']) {
      const res = await request(app).post('/v1/evaluations').send({ ...validBody(), callback_url });
      expect(res.status, callback_url).toBe(400);
      expect(res.body.error.message).toContain('callback_url');
    }
  });

  it('is stored with the case', async () => {
    const app = buildGatewayApp({ ...deps, resolveHost: async () => ['8.8.8.8'] });
    await paidPost(app, { ...validBody(), callback_url: 'https://hook.example/' });
    expect(deps.store.getCase('1')!.callback_url).toBe('https://hook.example/');
  });
});

describe('verdict routes', () => {
  it('serves the phase, then the attestation, and verifies it', async () => {
    const app = buildGatewayApp(deps);
    await processEvaluation(deps, 'https://gw.example', validBody());
    const open = await request(app).get('/v1/evaluations/1');
    expect(open.body).toMatchObject({ case_id: '1', phase: 'Seeding' });
    expect(open.body).not.toHaveProperty('outcome');
    for (const secretField of ['content_key', 'salt', 'nonce']) {
      expect(open.text).not.toContain(secretField);
    }

    const att = signAttestation(
      {
        v: 1,
        case_id: '1',
        job_ref: { chain: 'web2', contract: 'https://gw.example', job_id: 'j' },
        spec_hash: '0x' + 'aa'.repeat(32),
        deliverable_hash: '0x' + 'bb'.repeat(32),
        tier: 'low',
        outcome: 'PASS',
        counts: { approve: 3, reject: 1, abstain: 0 },
        stellar: { network: 'testnet', contract: 'C' + 'A'.repeat(55), ledger: 9, tx_hash: 'c'.repeat(64) },
        issued_at: 1,
      },
      { ed25519Sk: config.RELAYER_ED25519_SK, secp256k1Sk: config.RELAYER_SECP256K1_SK },
    );
    deps.store.patchCase('1', { phase: 'Finalized', verdict_state: 'attested', attestation: att });
    const done = await request(app).get('/v1/evaluations/1');
    expect(done.body).toMatchObject({ phase: 'Finalized', outcome: 'PASS', attestation: att });

    const { ed25519_pk, secp256k1_addr } = att.sig;
    expect((await request(app).get('/v1/attestation/keys')).body).toEqual({ ed25519_pk, secp256k1_addr });

    const verify = (body: object) => request(app).post('/v1/attestations/verify').send(body);
    expect((await verify(att)).body).toEqual({
      valid: true,
      reasons: [],
      onchain: 'not_checked',
    });
    expect((await verify({ ...att, issued_at: 2 })).body.valid).toBe(false);
    expect((await verify({})).status).toBe(200);
    expect((await verify({ x: 'x'.repeat(40_000) })).status).toBe(413);
    const broken = await request(app)
      .post('/v1/attestations/verify')
      .set('content-type', 'application/json')
      .send('{');
    expect(broken.status).toBe(400);
  });
});

describe('GET /v1/cases/:case_id/envelope', () => {
  it('404 with the IF-6 error envelope for unknown cases', async () => {
    const app = buildGatewayApp(deps);
    const res = await request(app).get('/v1/cases/999/envelope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });

  it('returns the IF-4 envelope with empty content_key_wrapped', async () => {
    await processEvaluation(deps, 'https://gw.example', validBody());
    const app = buildGatewayApp(deps);
    const res = await request(app).get('/v1/cases/1/envelope');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      v: 1,
      alg: 'x25519-xsalsa20poly1305',
      ciphertext_cid: 'bafy-content.bin',
      spec_hash: out_specHash(),
      deliverable_hash: out_deliverableHash(),
      content_key_wrapped: {},
    });
    expect(res.body.content_nonce).toMatch(/^0x[0-9a-f]{48}$/);

    function out_specHash(): string {
      return '0x' + createHash('sha256').update(canonicalize(brief)!).digest('hex');
    }
    function out_deliverableHash(): string {
      return '0x' + createHash('sha256').update(Buffer.from('{"ok":true}')).digest('hex');
    }
  });
});

describe('config safety', () => {
  it('refuses PAY_TO != address(GATEWAY_SECRET)', () => {
    expect(() =>
      buildGatewayApp({
        ...deps,
        config: { ...config, DATA_DIR: dir, PAY_TO: Keypair.random().publicKey() },
      }),
    ).toThrow(/PAY_TO must be the address derived from GATEWAY_SECRET/);
  });
});

describe('sample jobs', () => {
  it('are off by default, and take only known samples when on', async () => {
    expect((await request(buildGatewayApp(deps)).get('/v1/samples')).status).toBe(404);
    const app = buildGatewayApp({ ...deps, trials: new TrialRunner(() => new Promise(() => {}), () => {}) });
    expect((await request(app).get('/v1/samples')).body.samples).toHaveLength(2);
    expect((await request(app).post('/v1/samples').send({ sample: 'toString' })).status).toBe(400);
    const started = await request(app).post('/v1/samples').send({ sample: 'bad' });
    expect(started.status).toBe(202);
    expect((await request(app).get(`/v1/samples/${started.body.id}`)).body.status).toBe('running');
    expect((await request(app).post('/v1/samples').send({ sample: 'good' })).status).toBe(409);
  });
});
