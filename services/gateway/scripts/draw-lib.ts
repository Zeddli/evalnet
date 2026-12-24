/** Recomputes a committee draw from its on-chain seed (IF-3), so nobody has to take our word for it. */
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

/** Reads the seed and the registered judges from Stellar, and draws again. */
export async function redraw(caseId: string): Promise<{ seed: string; eligible: number; seats: Candidate[] }> {
  const { contracts } = loadDeployments().info;
  const server = new rpc.Server('https://soroban-testnet.stellar.org');
  const read = (contract: 'case-manager' | 'registry', fn: string, ...args: xdr.ScVal[]) =>
    readContractFn({ server, networkPassphrase: Networks.TESTNET, contractId: contracts[contract]!, fn, args });
  const [seed, operators] = await Promise.all([
    read('case-manager', 'get_seed', nativeToScVal(BigInt(caseId), { type: 'u64' })) as Promise<Uint8Array>,
    read('registry', 'eligible') as Promise<string[]>,
  ]);
  const eligible = await Promise.all(
    operators.map(async (address) => {
      const e = await read('registry', 'get_evaluator', nativeToScVal(address, { type: 'address' }));
      return { address, ...(e as { stake: bigint; family: string }) };
    }),
  );
  const hex = `0x${Buffer.from(seed).toString('hex')}`;
  return { seed: hex, eligible: eligible.length, seats: await drawCommittee(BigInt(hex), eligible, 4, 1) };
}
