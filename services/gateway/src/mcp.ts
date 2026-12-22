/**
 * MCP server (IF-6) over stdio: lets an agent buy an evaluation and read its
 * verdict. It is an ordinary client of the gateway's REST API.
 *
 *   EVALNET_GATEWAY_URL         default http://127.0.0.1:8787
 *   EVALNET_MCP_WALLET_SECRET   S… seed that pays; without it only the
 *                               read-only tools work
 *   EVALNET_MCP_MAX_PAYMENT     USDC base units per evaluation, default 15000000
 *
 * stdout carries the protocol; anything else goes to stderr.
 */
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { requestEvaluation } from './client.js';
import { evaluationRequestSchema } from './tiers.js';

export interface McpOptions {
  gatewayUrl: string;
  walletSecret?: string;
  maxPayment: bigint;
  fetchFn?: typeof fetch;
}

const text = (value: unknown, isError = false) => ({
  content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }],
  isError,
});

export function buildMcpServer(opts: McpOptions): McpServer {
  const base = opts.gatewayUrl.replace(/\/+$/, '');
  const fetchFn = opts.fetchFn ?? fetch;
  const server = new McpServer({ name: 'evalnet', version: '0.1.0' });

  const call = async (path: string, init?: RequestInit) => {
    try {
      const res = await fetchFn(base + path, { redirect: 'error', ...init });
      return text(await res.json(), !res.ok);
    } catch (e) {
      return text(`gateway request failed: ${(e as Error).message}`, true);
    }
  };

  server.registerTool(
    'request_evaluation',
    {
      description:
        'Pay for an independent evaluation of a deliverable against a brief. Spends testnet USDC from ' +
        'the configured wallet. Returns a case_id; the verdict takes several minutes, so poll get_verdict.',
      inputSchema: evaluationRequestSchema.pick({ brief: true, deliverable: true, tier: true }).shape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input) => {
      if (opts.walletSecret === undefined) {
        return text('no wallet configured: set EVALNET_MCP_WALLET_SECRET to request evaluations', true);
      }
      // Known before paying, so a lost answer can be looked up, not paid twice.
      const jobId = randomUUID();
      try {
        const res = await requestEvaluation(
          { baseUrl: base, walletSecret: opts.walletSecret, maxPayment: opts.maxPayment, fetchFn },
          { ...input, job_ref: { job_id: jobId } },
        );
        return text(res.body, res.status !== 202);
      } catch (e) {
        const reason = (e as Error).message.replaceAll(opts.walletSecret, '[secret]');
        return text(
          `${reason}. Before retrying, check get_verdict with case_id "${jobId}": the payment may have gone through`,
          true,
        );
      }
    },
  );

  server.registerTool(
    'get_verdict',
    {
      description:
        'Read the state of an evaluation: phase, and once finalized the outcome, vote counts and signed attestation.',
      inputSchema: { case_id: z.string().min(1).max(64) },
      annotations: { readOnlyHint: true },
    },
    ({ case_id }) => call(`/v1/evaluations/${encodeURIComponent(case_id)}`),
  );

  server.registerTool(
    'verify_attestation',
    {
      description: 'Check that a verdict attestation is well formed and signed by this EvalNet gateway.',
      inputSchema: { attestation: z.record(z.string(), z.unknown()) },
      annotations: { readOnlyHint: true },
    },
    ({ attestation }) =>
      call('/v1/attestations/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(attestation),
      }),
  );
  return server;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = z
    .object({
      EVALNET_GATEWAY_URL: z.url().default('http://127.0.0.1:8787'),
      EVALNET_MCP_WALLET_SECRET: z.string().regex(/^S[A-Z2-7]{55}$/, 'must be an S… secret key').optional(),
      EVALNET_MCP_MAX_PAYMENT: z.string().regex(/^\d{1,18}$/).default('15000000'),
    })
    .safeParse(process.env);
  if (!env.success) {
    console.error(env.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n'));
    process.exit(1);
  }
  const server = buildMcpServer({
    gatewayUrl: env.data.EVALNET_GATEWAY_URL,
    walletSecret: env.data.EVALNET_MCP_WALLET_SECRET,
    maxPayment: BigInt(env.data.EVALNET_MCP_MAX_PAYMENT),
  });
  await server.connect(new StdioServerTransport());
  console.error('evalnet MCP server ready');
}
