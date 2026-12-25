/** Recomputes a committee draw from its on-chain seed (IF-3), so nobody has to take our word for it. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { readContractFn } from '@evalnet/evaluator';
import { poseidon } from '@evalnet/zk';
import { nativeToScVal, Networks, rpc, type xdr } from '@stellar/stellar-sdk';
import { loadDeployments } from '../src/deployments.js';

export interface Candidate {
  address: string;
  stake: bigint;
  family: string;
}

/** The first `n` picks, by stake and without replacement, with at most `cap` per model family. */
export async function drawCommittee(seed: bigint, eligible: Candidate[], n: number, cap: number): Promise<Candidate[]> {
  const pool = [...eligible];
  const seats: Candidate[] = [];
  for (let i = 0n; seats.length < n; i++) {
    if (pool.length === 0) throw new Error('not enough eligible judges');
    let ticket = (await poseidon([seed, i])) % pool.reduce((sum, c) => sum + c.stake, 0n);
    const at = pool.findIndex((c) => {
      if (ticket < c.stake) return true;
      ticket -= c.stake;
      return false;
    });
    const [pick] = pool.splice(at, 1) as [Candidate];
    if (seats.filter((c) => c.family === pick.family).length < cap) seats.push(pick);
  }
  return seats;
}

/** The seed of a case and the judges it was drawn from. */
export interface DrawInput {
  seed: string;
  pool: Candidate[];
}

/** The four-judge committee: one seat per model family. */
export const drawFour = ({ seed, pool }: DrawInput): Promise<Candidate[]> => drawCommittee(BigInt(seed), pool, 4, 1);

/** Reads the seed and the judges registered now from Stellar. */
export async function readDraw(caseId: string): Promise<DrawInput> {
  const { contracts } = loadDeployments().info;
  const server = new rpc.Server(process.env['STELLAR_RPC_URL'] ?? 'https://soroban-testnet.stellar.org', { timeout: 15_000 });
  const read = (contract: 'case-manager' | 'registry', fn: string, ...args: xdr.ScVal[]) =>
    readContractFn({ server, networkPassphrase: Networks.TESTNET, contractId: contracts[contract]!, fn, args });
  const [seed, operators] = await Promise.all([
    read('case-manager', 'get_seed', nativeToScVal(BigInt(caseId), { type: 'u64' })) as Promise<Uint8Array>,
    read('registry', 'eligible') as Promise<string[]>,
  ]);
  const pool = await Promise.all(
    operators.map(async (address) => {
      const e = await read('registry', 'get_evaluator', nativeToScVal(address, { type: 'address' }));
      const { stake, family } = e as { stake: bigint; family: string };
      return { address, stake, family };
    }),
  );
  return { seed: `0x${Buffer.from(seed).toString('hex')}`, pool };
}

/** Reads a draw from Stellar, and draws again. */
export async function redraw(caseId: string): Promise<{ seed: string; eligible: number; seats: Candidate[] }> {
  const input = await readDraw(caseId);
  return { seed: input.seed, eligible: input.pool.length, seats: await drawFour(input) };
}

const DRAWS = new URL('../../../deployments/draws.json', import.meta.url);
type SavedDraws = Record<string, { seed: string; pool: { address: string; stake: string; family: string }[] }>;

/** Draws kept in the repo, because testnet forgets a case after about a week. */
export function loadDraws(): Record<string, DrawInput> {
  const saved = existsSync(DRAWS) ? (JSON.parse(readFileSync(DRAWS, 'utf8')) as SavedDraws) : {};
  return Object.fromEntries(
    Object.entries(saved).map(([id, d]) => [id, { seed: d.seed, pool: d.pool.map((c) => ({ ...c, stake: BigInt(c.stake) })) }]),
  );
}

export function saveDraws(draws: Record<string, DrawInput>): void {
  writeFileSync(DRAWS, JSON.stringify(draws, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v), 2) + '\n');
}
