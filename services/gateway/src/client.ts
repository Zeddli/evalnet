/**
 * x402 client for POST /v1/evaluations, used by the MCP server and the live
 * e2e script. It checks what it is asked to pay before signing: a gateway
 * answer must not be able to spend another asset, network or amount.
 */
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { createEd25519Signer } from '@x402/stellar';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { ExactStellarScheme } from '@x402/stellar/exact/client';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { BASE_NETWORK, USDC_BASE, USDC_TESTNET } from './tiers.js';

export interface EvaluationClientOptions {
  baseUrl: string;
  /** The paying wallet: an S… seed on Stellar, or a 0x key to pay on Base (Base jobs only). */
  walletSecret: string;
  /** Highest amount to sign for, in USDC base units (7 decimals on Stellar, 6 on Base). */
  maxPayment: bigint;
  fetchFn?: typeof fetch;
}

export async function requestEvaluation(
  opts: EvaluationClientOptions,
  body: object,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const fetchFn = opts.fetchFn ?? fetch;
  const url = `${opts.baseUrl.replace(/\/+$/, '')}/v1/evaluations`;
  const payload = JSON.stringify(body);
  const post = (headers: Record<string, string>): Promise<Response> =>
    fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: payload,
      redirect: 'error',
    });
  const read = async (res: Response) => ({
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  });

  const first = await post({});
  if (first.status !== 402) return read(first);

  const onBase = opts.walletSecret.startsWith('0x');
  const [network, asset] = onBase ? [BASE_NETWORK, USDC_BASE] : ['stellar:testnet', USDC_TESTNET];
  const client = new x402HTTPClient(
    onBase
      ? new x402Client().register(BASE_NETWORK, new ExactEvmScheme(privateKeyToAccount(opts.walletSecret as Hex)))
      : new x402Client().register(
          'stellar:testnet',
          new ExactStellarScheme(createEd25519Signer(opts.walletSecret, 'stellar:testnet')),
        ),
  );
  const required = client.getPaymentRequiredResponse((name) => first.headers.get(name), await first.json());
  const accepted = required.accepts.filter(
    (a) =>
      a.scheme === 'exact' &&
      a.network === network &&
      a.asset === asset &&
      /^\d+$/.test(a.amount) &&
      BigInt(a.amount) <= opts.maxPayment,
  );
  if (accepted.length === 0) {
    throw new Error(
      `refusing to pay: the gateway must ask for at most ${opts.maxPayment} base units of testnet USDC`,
    );
  }
  const payment = await client.createPaymentPayload({ ...required, accepts: [accepted[0]!] });
  return read(await post(client.encodePaymentSignatureHeader(payment)));
}
