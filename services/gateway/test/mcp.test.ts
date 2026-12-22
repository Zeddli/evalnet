/** MCP server through a real MCP client; the gateway is a fake fetch. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { requestEvaluation } from '../src/client.js';
import { buildMcpServer } from '../src/mcp.js';
import { USDC_TESTNET } from '../src/tiers.js';

const secret = Keypair.random().secret();
const brief = {
  v: 1,
  title: 't',
  criteria: [{ id: 'c1', text: 'Valid JSON', must: true, check: 'llm' }],
  format: { mime: ['text/plain'], max_bytes: 100 },
  deadline: 4102444800,
};
const input = { brief, deliverable: { mime: 'text/plain', bytes_b64: 'aGk=' }, tier: 'low' };

interface Call {
  url: string;
  init?: RequestInit;
}

function fakeFetch(respond: (call: Call) => Response): { fetchFn: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const call = { url: String(url), init };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fetchFn, calls };
}

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

function challenge(over: Record<string, unknown> = {}): Response {
  const body = {
    x402Version: 2,
    resource: { url: 'http://gw/v1/evaluations' },
    accepts: [
      {
        scheme: 'exact',
        network: 'stellar:testnet',
        asset: USDC_TESTNET,
        amount: '5000000',
        payTo: Keypair.random().publicKey(),
        maxTimeoutSeconds: 60,
        extra: {},
        ...over,
      },
    ],
  };
  return new Response(JSON.stringify(body), {
    status: 402,
    headers: { 'payment-required': Buffer.from(JSON.stringify(body)).toString('base64') },
  });
}

async function connect(fetchFn: typeof fetch, walletSecret?: string) {
  const server = buildMcpServer({ gatewayUrl: 'http://gw/', walletSecret, maxPayment: 15_000_000n, fetchFn });
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return async (name: string, args: Record<string, unknown>) => {
    const res = (await client.callTool({ name, arguments: args })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    return { text: res.content[0]!.text, isError: res.isError ?? false };
  };
}

describe('payment limits', () => {
  it.each([
    ['another asset', { asset: 'C' + 'A'.repeat(55) }],
    ['another network', { network: 'stellar:pubnet' }],
    ['another scheme', { scheme: 'upto' }],
    ['a higher amount', { amount: '15000001' }],
    ['a negative amount', { amount: '-1' }],
  ])('refuses to sign for %s', async (_name, over) => {
    const { fetchFn, calls } = fakeFetch(() => challenge(over));
    await expect(
      requestEvaluation({ baseUrl: 'http://gw', walletSecret: secret, maxPayment: 15_000_000n, fetchFn }, input),
    ).rejects.toThrow(/refusing to pay/);
    expect(calls).toHaveLength(1);
  });
});

describe('MCP tools', () => {
  it('reads a verdict, escaping the id, and passes errors on', async () => {
    const { fetchFn, calls } = fakeFetch(({ url }) =>
      url.endsWith('/42') ? json({ case_id: '42', phase: 'Finalized' }) : json({ error: {} }, 404),
    );
    const tool = await connect(fetchFn);
    expect(await tool('get_verdict', { case_id: '42' })).toEqual({
      text: '{"case_id":"42","phase":"Finalized"}',
      isError: false,
    });
    expect((await tool('get_verdict', { case_id: '../x' })).isError).toBe(true);
    expect(calls[1]!.url).toBe('http://gw/v1/evaluations/..%2Fx');
  });

  it('verifies an attestation through the gateway', async () => {
    const { fetchFn, calls } = fakeFetch(() => json({ valid: false, reasons: ['schema'] }));
    const tool = await connect(fetchFn);
    const res = await tool('verify_attestation', { attestation: { v: 1 } });
    expect(JSON.parse(res.text)).toEqual({ valid: false, reasons: ['schema'] });
    expect(calls[0]!.init?.body).toBe('{"v":1}');
  });

  it('needs a wallet to request an evaluation, and validates the brief first', async () => {
    const { fetchFn, calls } = fakeFetch(() => json({}));
    const readOnly = await connect(fetchFn);
    expect(await readOnly('request_evaluation', input)).toMatchObject({
      isError: true,
      text: expect.stringContaining('EVALNET_MCP_WALLET_SECRET'),
    });
    const paying = await connect(fetchFn, secret);
    expect((await paying('request_evaluation', { ...input, brief: {} })).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('returns the opened case, and on failure names the id to check instead of paying again', async () => {
    const ok = fakeFetch(() => json({ case_id: '42', status: 'opened' }, 202));
    const tool = await connect(ok.fetchFn, secret);
    expect(await tool('request_evaluation', input)).toEqual({
      text: '{"case_id":"42","status":"opened"}',
      isError: false,
    });
    const sent = JSON.parse(ok.calls[0]!.init!.body as string) as { job_ref: { job_id: string } };
    expect(sent.job_ref.job_id).toMatch(/^[0-9a-f-]{36}$/);

    const broken = fakeFetch(() => {
      throw new Error(`socket closed ${secret}`);
    });
    const res = await (await connect(broken.fetchFn, secret))('request_evaluation', input);
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/get_verdict with case_id "[0-9a-f-]{36}"/);
    expect(res.text).not.toContain(secret);
  });
});
