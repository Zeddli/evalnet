import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import request, { type Response } from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGatewayApp, processEvaluation, type GatewayDeps, type EvaluationOutcome, type OpenedOutcomeBody } from '../src/app.js';
import { JsonStore } from '../src/store.js';
import { RevealScheduler } from '../src/revealer.js';
import { HTTPFacilitatorClient } from '@x402/core/server';
import canonicalize from 'canonicalize';
import { createHash } from 'node:crypto';
import { USDC_TESTNET, TIERS } from '../src/tiers.js';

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
  OZ_RELAYER_API_KEY: 'test-key',
  PINATA_JWT: 'test-jwt',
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
