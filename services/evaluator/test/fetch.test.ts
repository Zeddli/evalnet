/**
 * Fetch + verify tests: envelope fetch, IPFS ciphertext cap, decrypt, and
 * the hash-mismatch decision path (vote 0, evidence "hash mismatch").
 */
import { box } from 'tweetnacl';
import { describe, expect, it } from 'vitest';
import { sealEnvelope, type Envelope } from '../src/envelope.js';
import { fetchAndVerifyCase, fetchCiphertext, fetchEnvelope, FetchError } from '../src/node/fetch.js';
import { bytesToHex } from '../src/node/bytes.js';
import { testBrief } from './envelope.test.js';

const CONTENT = {
  brief: testBrief,
  deliverable: {
    mime: 'application/json',
    bytes_b64: Buffer.from('{"answer":42}').toString('base64'),
  },
};

function sealed(): { envelope: Envelope; ciphertext: Uint8Array; sk: string; operator: string } {
  const kp = box.keyPair();
  const operator = 'GCA7IUL5HJO7SULKDMZF2UQOSQKXT6QBMUAX2ETL23A7FZL4NLV5MJUB';
  const { envelope, ciphertext } = sealEnvelope(CONTENT, { [operator]: bytesToHex(kp.publicKey) });
  envelope.ciphertext_cid = 'bafycid123456';
  return { envelope, ciphertext, sk: bytesToHex(kp.secretKey), operator };
}

/** Fake GET: routes gateway envelope requests and IPFS ciphertext requests. */
function fakeGet(routes: Record<string, { body?: unknown; status?: number; bytes?: Uint8Array; headers?: Record<string, string> }>) {
  return async (url: string): Promise<Response> => {
    const route = Object.keys(routes).find((r) => url.includes(r));
    if (route === undefined) {
      return new Response('not found', { status: 404 });
    }
    const { body, status = 200, bytes, headers = {} } = routes[route]!;
    if (bytes !== undefined) {
      return new Response(Buffer.from(bytes), { status, headers });
    }
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  };
}

const baseOpts = (seal: ReturnType<typeof sealed>, fetchImpl: unknown) => ({
  gatewayUrl: 'http://gateway.test',
  ipfsGatewayUrl: 'http://ipfs.test',
  caseId: 1n,
  operator: seal.operator,
  x25519SkHex: seal.sk,
  fetchImpl: fetchImpl as (url: string, init?: RequestInit) => Promise<Response>,
});

describe('fetchEnvelope', () => {
  it('fetches and validates an IF-4 envelope', async () => {
    const seal = sealed();
    const get = fakeGet({ '/v1/cases/1/envelope': { body: seal.envelope } });
    const env = await fetchEnvelope('http://gateway.test', 1n, get);
    expect(env.ciphertext_cid).toBe('bafycid123456');
  });

  it('throws on schema mismatch and non-2xx', async () => {
    const get = fakeGet({ '/v1/cases/1/envelope': { body: { v: 9 } } });
    await expect(fetchEnvelope('http://gateway.test', 1n, get)).rejects.toThrow(FetchError);
    const get404 = fakeGet({});
    await expect(fetchEnvelope('http://gateway.test', 1n, get404)).rejects.toThrow(/http 404/);
  });
});

describe('fetchCiphertext', () => {
  it('downloads within the 10 MB cap and rejects oversized bodies', async () => {
    const small = new Uint8Array(1024);
    const get = fakeGet({ '/ipfs/bafysmall': { bytes: small } });
    await expect(fetchCiphertext('http://ipfs.test', 'bafysmall', get)).resolves.toEqual(small);

    const huge = new Uint8Array(10 * 1024 * 1024 + 1);
    const getBig = fakeGet({ '/ipfs/bafybig': { bytes: huge } });
    await expect(fetchCiphertext('http://ipfs.test', 'bafybig', getBig)).rejects.toThrow(/10 MB cap/);
  });

  it('rejects declared oversize by content-length without reading', async () => {
    const get = fakeGet({
      '/ipfs/bafybig': { bytes: new Uint8Array(16), headers: { 'content-length': String(10 * 1024 * 1024 + 1) } },
    });
    await expect(fetchCiphertext('http://ipfs.test', 'bafybig', get)).rejects.toThrow(/10 MB cap/);
  });

  it('rejects a cid with path characters', async () => {
    await expect(fetchCiphertext('http://ipfs.test', '../etc/passwd', async () => new Response('', { status: 200 }))).rejects.toThrow(
      /invalid ciphertext_cid/,
    );
  });
});

describe('fetchAndVerifyCase', () => {
  it('returns brief + deliverable on the happy path', async () => {
    const seal = sealed();
    const get = fakeGet({
      '/v1/cases/1/envelope': { body: seal.envelope },
      '/ipfs/bafycid123456': { bytes: seal.ciphertext },
    });
    const res = await fetchAndVerifyCase(baseOpts(seal, get));
    expect(res.kind).toBe('ok');
    expect(res.kind === 'ok' && res.brief.title).toBe(testBrief.title);
    expect(res.kind === 'ok' && Buffer.from(res.deliverable.bytes).toString()).toBe('{"answer":42}');
  });

  it('matches on-chain get_case hashes when present', async () => {
    const seal = sealed();
    const get = fakeGet({
      '/v1/cases/1/envelope': { body: seal.envelope },
      '/ipfs/bafycid123456': { bytes: seal.ciphertext },
    });
    const res = await fetchAndVerifyCase({
      ...baseOpts(seal, get),
      expected: { specHash: seal.envelope.spec_hash, deliverableHash: seal.envelope.deliverable_hash },
    });
    expect(res.kind).toBe('ok');
  });

  it('votes 0 evidence on envelope spec_hash mismatch', async () => {
    const seal = sealed();
    const bad: Envelope = { ...seal.envelope, spec_hash: '0x' + '00'.repeat(32) };
    const get = fakeGet({
      '/v1/cases/1/envelope': { body: bad },
      '/ipfs/bafycid123456': { bytes: seal.ciphertext },
    });
    const res = await fetchAndVerifyCase(baseOpts(seal, get));
    expect(res.kind).toBe('hash_mismatch');
    expect(res.kind === 'hash_mismatch' && res.reason.startsWith('hash mismatch:')).toBe(true);
    expect(res.kind === 'hash_mismatch' && res.reason.length).toBeLessThanOrEqual(500);
  });

  it('votes 0 evidence on get_case deliverable_hash mismatch', async () => {
    const seal = sealed();
    const get = fakeGet({
      '/v1/cases/1/envelope': { body: seal.envelope },
      '/ipfs/bafycid123456': { bytes: seal.ciphertext },
    });
    const res = await fetchAndVerifyCase({
      ...baseOpts(seal, get),
      expected: { specHash: seal.envelope.spec_hash, deliverableHash: '0x' + 'ff'.repeat(32) },
    });
    expect(res.kind).toBe('hash_mismatch');
    expect(res.kind === 'hash_mismatch' && res.reason).toContain('get_case.deliverable_hash');
  });

  it('reports decrypt failures as errors, not hash mismatch', async () => {
    const seal = sealed();
    const get = fakeGet({
      '/v1/cases/1/envelope': { body: seal.envelope },
      '/ipfs/bafycid123456': { bytes: new Uint8Array(seal.ciphertext.length).fill(7) },
    });
    await expect(fetchAndVerifyCase(baseOpts(seal, get))).rejects.toThrow(FetchError);
  });
});
