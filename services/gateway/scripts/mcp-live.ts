/**
 * Live check (NOT in CI): drive the MCP server over stdio like an agent would.
 * Buys one low-tier evaluation, waits for the verdict and verifies it.
 *
 *   EVALNET_MCP_WALLET_SECRET=$(stellar keys secret evalnet-buyer) \
 *     pnpm -C services/gateway mcp:live
 */
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const client = new Client({ name: 'evalnet-live-check', version: '1' });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('../src/mcp.ts', import.meta.url))],
    env: Object.fromEntries(
      Object.entries(process.env).filter(
        (e): e is [string, string] => e[1] !== undefined && /^(EVALNET_|PATH$|HOME$)/.test(e[0]),
      ),
    ),
  }),
);
console.log('tools:', (await client.listTools()).tools.map((t) => t.name).join(', '));

async function call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = (await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 })) as {
    content: { text: string }[];
    isError?: boolean;
  };
  const text = res.content[0]!.text;
  if (res.isError) throw new Error(`${name}: ${text}`);
  return JSON.parse(text) as Record<string, unknown>;
}

const opened = await call('request_evaluation', {
  tier: 'low',
  brief: {
    v: 1,
    title: 'Short announcement of a library opening',
    criteria: [
      {
        id: 'opening-hours',
        text: 'The text states the opening hours',
        must: true,
        check: 'mech',
        mech_spec: { kind: 'regex', pattern: '[0-9]{1,2}:[0-9]{2}' },
      },
      {
        id: 'announces-library',
        text: 'The text announces that a library is opening and says where it is',
        must: true,
        check: 'llm',
      },
    ],
    format: { mime: ['text/plain'], max_bytes: 4000 },
    deadline: Math.floor(Date.now() / 1000) + 7200,
  },
  deliverable: {
    mime: 'text/plain',
    bytes_b64: Buffer.from(
      'The new Riverside Library opens on Monday at 12 Mill Street, next to the old bridge. ' +
        'It is open from 9:00 to 18:00 every weekday, and everyone is welcome to borrow books for free.',
    ).toString('base64'),
  },
});
console.log('opened:', opened['case_id'], opened['stellar']);

const caseId = String(opened['case_id']);
let phase = '';
for (const deadline = Date.now() + 50 * 60_000; Date.now() < deadline; await sleep(10_000)) {
  const verdict = await call('get_verdict', { case_id: caseId }).catch((e: Error) => {
    console.log(e.message);
    return {} as Record<string, unknown>;
  });
  if (verdict['phase'] !== undefined && verdict['phase'] !== phase) {
    phase = String(verdict['phase']);
    console.log(new Date().toISOString(), phase);
  }
  if (verdict['attestation'] !== undefined) {
    console.log(JSON.stringify(verdict['attestation'], null, 2));
    console.log('verified:', await call('verify_attestation', { attestation: verdict['attestation'] }));
    await client.close();
    process.exit(0);
  }
  if (phase === 'Cancelled') break;
}
console.error('no attestation');
process.exit(1);
