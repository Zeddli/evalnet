/**
 * Live check (NOT in CI): one Stellar-native job from creation to payout or
 * refund, as on the "Try a case" page.
 *
 *   pnpm -C services/gateway escrow:live [good|bad]
 */
import { rpc } from '@stellar/stellar-sdk';
import { loadDeployments } from '../src/deployments.js';
import { runTrial, SAMPLES, type SampleName, type Trial } from '../src/trial.js';

const sample = (process.argv[2] ?? 'good') as SampleName;
if (!Object.hasOwn(SAMPLES, sample)) throw new Error('usage: escrow:live [good|bad]');
const { caseManagers, info } = loadDeployments();
const trial: Trial = { id: 'live', sample, status: 'running', steps: [] };
trial.steps.push = (...steps) => {
  for (const s of steps) console.log(s.at, s.text, s.tx ?? '');
  return Array.prototype.push.apply(trial.steps, steps);
};
await runTrial(trial, {
  server: new rpc.Server(process.env['STELLAR_RPC_URL'] ?? 'https://soroban-testnet.stellar.org'),
  escrow: info.contracts['stellar-escrow'] as string,
  caseManager: caseManagers[0]!,
  gatewayUrl: process.env['EVALNET_GATEWAY_URL'] ?? 'http://127.0.0.1:8787',
});
console.log(trial.status, 'case', trial.case_id);
