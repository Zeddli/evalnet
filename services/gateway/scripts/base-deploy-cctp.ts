/**
 * Adds the USDC lane to the deployed Base contracts: a commerce contract paid in
 * Circle's USDC, and the accounts of sellers paid on Solana or Stellar through
 * CCTP. Run `forge build` in adapters/base first.
 *
 *   pnpm -C services/gateway base:deploy-cctp
 */
import { readFileSync, writeFileSync } from 'node:fs';
import type { Address } from 'viem';
import { TOKEN_MESSENGER_BASE } from '../src/cctp.js';
import { USDC_BASE } from '../src/tiers.js';
import { loadBaseEnv } from './base-env.js';
import { actor, deployUsdcLane } from './base-lib.js';

const file = new URL('../../../deployments/base-sepolia.json', import.meta.url);
const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> & {
  implementation: { address: Address };
};
if (record['usdc_commerce'] !== undefined) throw new Error('the USDC lane is already deployed');
const env = loadBaseEnv();
const deployer = actor(env.rpcUrl, env.deployerSk, 2);
const chainId = await deployer.reader.getChainId();
if (chainId !== 84532) throw new Error(`expected Base Sepolia (84532), the RPC is chain ${chainId}`);

const lane = await deployUsdcLane(deployer, record.implementation.address, USDC_BASE, TOKEN_MESSENGER_BASE);
const { live_jobs, ...rest } = record;
const next = { ...rest, circle_usdc: USDC_BASE, cctp_token_messenger: TOKEN_MESSENGER_BASE, ...lane, live_jobs };
writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
console.log(lane);
