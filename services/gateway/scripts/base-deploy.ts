/**
 * Deploys the ERC-8183 lane to Base Sepolia and records it in
 * deployments/base-sepolia.json. Run `forge build` in adapters/base first.
 *
 *   node --env-file=.env --import tsx services/gateway/scripts/base-deploy.ts
 */
import { existsSync, writeFileSync } from 'node:fs';
import { publicKeys } from '@evalnet/attestation';
import { parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadBaseEnv } from './base-env.js';
import { actor, deployLane } from './base-lib.js';

const out = new URL('../../../deployments/base-sepolia.json', import.meta.url);
if (existsSync(out)) throw new Error('deployments/base-sepolia.json exists; move it away to redeploy');
const env = loadBaseEnv();
const deployer = actor(env.rpcUrl, env.deployerSk, 2);
const chainId = await deployer.reader.getChainId();
if (chainId !== 84532) throw new Error(`expected Base Sepolia (84532), the RPC is chain ${chainId}`);

const signer = publicKeys({ ed25519Sk: env.ed25519Sk, secp256k1Sk: env.secp256k1Sk }).secp256k1_addr;
const lane = await deployLane(deployer, signer as `0x${string}`);
// The settler only pays gas, so it is not the key that owns the evaluator.
const settler = privateKeyToAccount(env.settlerSk as `0x${string}`).address;
await deployer.send(settler, parseEther('0.0003'));
const record = {
  network: 'base-sepolia',
  chain_id: chainId,
  deployed_at: new Date().toISOString(),
  owner: deployer.address,
  settler,
  trusted_signer: signer,
  ...lane,
  live_jobs: [],
};
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(record);
