/**
 * Saves the public history of our live cases to deployments/cases.json, and
 * the attestation keys to deployments/testnet.json. The RPC forgets events
 * after about 7 days, so run it within that time of a new live case, with the
 * gateway running.
 *
 *   pnpm -C services/gateway record-cases
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { rpc } from '@stellar/stellar-sdk';
import type { Attestation } from '@evalnet/attestation';
import { loadDeployments, readLiveRun, RECORDED_CASES } from '../src/deployments.js';
import { isJobChain, txUrl } from '../src/lanes.js';
import { loadHistory, readEvents, saveHistory } from '../src/history.js';

const gatewayUrl = process.env['EVALNET_GATEWAY_URL'] ?? 'http://127.0.0.1:8787';
const get = async (path: string): Promise<Record<string, unknown> | undefined> => {
  const res = await fetch(gatewayUrl + path);
  return res.ok ? ((await res.json()) as Record<string, unknown>) : undefined;
};

const testnet = new URL('../../../deployments/testnet.json', import.meta.url);
const d = JSON.parse(readFileSync(testnet, 'utf8')) as {
  attestation_keys?: unknown;
  live_cases: Record<string, string>[];
  usdc_escrow_jobs?: Record<string, string>[];
};
d.attestation_keys = await get('/v1/attestation/keys');
if (d.attestation_keys === undefined) throw new Error('the gateway did not return its keys');
writeFileSync(testnet, JSON.stringify(d, null, 2) + '\n');
const base = JSON.parse(
  readFileSync(new URL('../../../deployments/base-sepolia.json', import.meta.url), 'utf8'),
) as { live_jobs: Record<string, string>[] };
const solanaJobs = (
  JSON.parse(readFileSync(new URL('../../../deployments/solana-devnet.json', import.meta.url), 'utf8')) as typeof base
).live_jobs;
/** Jobs in our two USDC escrows, with the chain each one's money was held on. */
const escrowJobs = [
  ...(d.usdc_escrow_jobs ?? []).map((j) => ({ ...j, chain: 'stellar-testnet' as const })),
  ...solanaJobs.map((j) => ({ ...j, chain: 'solana-devnet' as const })),
] as (Record<string, string> & { chain: 'stellar-testnet' | 'solana-devnet' })[];

const { caseManagers } = loadDeployments();
const server = new rpc.Server('https://soroban-testnet.stellar.org');
const history = loadHistory(RECORDED_CASES);
for (const contract of caseManagers) await readEvents(history, server, contract);

const stellar = (label: string, tx?: string) =>
  tx === undefined ? [] : [{ label, url: `https://stellar.expert/explorer/testnet/tx/${tx}` }];
const basescan = (label: string, tx?: string) =>
  tx === undefined ? [] : [{ label, url: `https://sepolia.basescan.org/tx/${tx}` }];
const solana = (label: string, tx?: string) =>
  tx === undefined ? [] : [{ label, url: `https://explorer.solana.com/tx/${tx}?cluster=devnet` }];
for (const c of Object.values(history.cases)) {
  const status = await get(`/v1/evaluations/${c.case_id}`);
  const att = status?.['attestation'] as Attestation | undefined;
  if (att?.stellar.contract === c.contract) c.attestation = att;
  const live = d.live_cases.find(
    (l) => String(l['case_id']) === c.case_id && l['case_manager'] === c.contract,
  );
  const job = base.live_jobs.find((j) => j['case_id'] === c.case_id);
  const links = [
    ...stellar('Deposit at the job’s own address', live?.['fund_tx']),
    ...stellar('Escrow payout to the provider', live?.['settle_tx']),
    ...stellar('Private withdrawal of one payout', live?.['private_withdrawal_tx']),
    ...basescan('Work submitted on Base', job?.['submit_tx']),
    ...basescan('Settlement on Base', job?.['settle_tx']),
    ...basescan('USDC sent through CCTP', job?.['cctp_burn_tx']),
    ...stellar('Seller paid on Stellar', job?.['stellar_mint_tx']),
    ...solana('Seller paid on Solana', job?.['solana_mint_tx']),
  ];
  const escrowJob = escrowJobs.find((j) => j['case_id'] === c.case_id);
  if (escrowJob !== undefined) {
    const { chain, seller_chain: paidOn } = escrowJob;
    const on = (label: string, where: string | undefined, tx?: string) => {
      if (tx !== undefined && isJobChain(where)) links.push({ label, url: txUrl(where, tx) });
    };
    on('Money put in escrow', chain, escrowJob['create_tx']);
    on('Work submitted', chain, escrowJob['submit_tx']);
    on('Escrow settled', chain, escrowJob['settle_tx']);
    on('USDC sent through CCTP', chain, escrowJob['cctp_burn_tx']);
    on('Seller paid', paidOn, escrowJob['mint_tx']);
  }
  const lane = readLiveRun()?.lanes.find((l) => l.case_id === c.case_id);
  for (const s of lane?.steps ?? []) if (s.url !== undefined) links.push({ label: s.text, url: s.url });
  if (links.length > 0) c.links = links;
  // Sample jobs: the gateway keeps their links.
  const shown = await get(`/v1/cases/${c.case_id}`);
  if (shown?.['contract'] === c.contract) c.links ??= shown['links'] as typeof links | undefined;
}
saveHistory(RECORDED_CASES, history);
for (const c of Object.values(history.cases)) {
  console.log(c.case_id, c.phase, `${c.approve}-${c.reject}-${c.abstain}`, c.events.length, 'events', c.attestation ? 'attested' : '');
}
