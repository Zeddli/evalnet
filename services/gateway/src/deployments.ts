/** Public facts from deployments/*.json, for the dashboard and the checker. */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { TrustedKeys } from './explorer.js';

const file = (name: string): string =>
  fileURLToPath(new URL(`../../../deployments/${name}`, import.meta.url));
const read = (name: string) => JSON.parse(readFileSync(file(name), 'utf8')) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export const RECORDED_CASES = file('cases.json');
export const LIVE_RUN = file('live-run.json');

export interface LiveLane {
  id: 'base' | 'stellar' | 'web2';
  place: string;
  buyer: string;
  seller: string;
  title: string;
  criteria: string[];
  work: string;
  status: 'running' | 'paid' | 'refunded' | 'passed' | 'rejected' | 'inconclusive' | 'failed';
  steps: { text: string; at: string; url?: string }[];
  case_id?: string;
}

/** Agents in several places using one committee: written by scripts/agents-live.ts. */
export interface LiveRun {
  started_at: string;
  /** One of the four judges was set to cast the opposite of what it judged. */
  faulty_judge: boolean;
  /** Anything a viewer should know about this run. */
  note?: string;
  lanes: LiveLane[];
}

export const readLiveRun = (path = LIVE_RUN): LiveRun | undefined =>
  existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as LiveRun) : undefined;

export function loadDeployments() {
  const d = read('testnet.json');
  const base = existsSync(file('base-sepolia.json')) ? read('base-sepolia.json') : undefined;
  const solana = existsSync(file('solana-devnet.json')) ? read('solana-devnet.json') : undefined;
  const names = ['registry', 'case-manager', 'groth16-verifier', 'payout-pool', 'stellar-escrow', 'usdc-escrow'].filter((n) => d[n] !== undefined);
  const node = (n: Record<string, string>, retired: boolean) => ({
    name: n['name'],
    address: n['address'],
    model: n['model'],
    family: n['declared_family'],
    retired,
  });
  return {
    keys: d['attestation_keys'] as TrustedKeys,
    /** Every CaseManager we ever ran, the current one first. */
    caseManagers: [
      d['case-manager'].contract_id as string,
      ...(d['live_cases'] as { case_manager: string }[]).map((c) => c.case_manager),
    ].filter((id, i, all) => all.indexOf(id) === i),
    info: {
      network: 'testnet',
      attestation_keys: d['attestation_keys'],
      contracts: Object.fromEntries(names.map((n) => [n, d[n]?.contract_id])),
      ...(base === undefined
        ? {}
        : {
            base: {
              commerce: base['commerce'].address,
              evaluator: base['evaluator'].address,
              usdc: base['usdc'].address,
              ...(base['usdc_commerce'] === undefined
                ? {}
                : {
                    usdc_commerce: base['usdc_commerce'].address,
                    seller_accounts: base['seller_accounts'].address,
                  }),
            },
          }),
      ...(solana === undefined ? {} : { solana: { escrow: solana['escrow'].program_id as string } }),
      evaluators: [
        ...d['evaluator_nodes'].nodes.map((n: Record<string, string>) => node(n, false)),
        ...d['evaluator_nodes'].retired.map((n: Record<string, string>) => node(n, true)),
      ],
    },
  };
}
