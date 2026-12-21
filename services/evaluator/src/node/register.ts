/**
 * CLI: register this operator with the EvaluatorRegistry (IF-2).
 *
 *   pnpm -C services/evaluator node:register --stake <n> --family <sym> \
 *     [--endpoint <url>]
 *
 * Uses the keystore's zk identity (id_commit = Poseidon(sk), generated on
 * first run) and the keystore's X25519 public key; signs with NODE_SECRET.
 * The stake transfer happens inside the contract call, so the operator
 * account needs the stake token trustline + balance and a fee balance.
 */
import { Address, Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { rpc } from '@stellar/stellar-sdk';
import { loadConfig, ConfigError } from './config.js';
import { Keystore, redact, keystoreSecrets } from './keystore.js';
import { submitContractCall } from './stellar.js';
import { hexToBytes } from './bytes.js';

function parseArgs(argv: readonly string[]): { stake?: string; family?: string; endpoint?: string } {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--stake' || a === '--family' || a === '--endpoint') {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) {
        throw new Error(`missing value for ${a}`);
      }
      args[a.slice(2)] = v;
      i++;
    } else {
      throw new Error(`unknown argument ${a}`);
    }
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const stake = args.stake;
  const family = args.family;
  if (stake === undefined || family === undefined) {
    console.error('usage: node:register --stake <i128> --family <symbol> [--endpoint <url>]');
    process.exit(2);
  }
  if (!/^\d+$/.test(stake)) {
    throw new Error(`--stake must be a non-negative integer (base units), got ${stake}`);
  }
  if (!/^[a-zA-Z0-9_]{1,32}$/.test(family)) {
    throw new Error(`--family must be a symbol-like string, got ${family}`);
  }

  const config = loadConfig();
  if (!config.REGISTRY_ID) {
    throw new ConfigError('REGISTRY_ID is required for node:register');
  }
  const endpoint = args.endpoint ?? config.NODE_ENDPOINT;
  if (!endpoint) {
    throw new ConfigError('no endpoint: pass --endpoint or set NODE_ENDPOINT');
  }

  const keystore = await Keystore.loadOrCreate(config.NODE_KEYSTORE);
  const keypair = Keypair.fromSecret(config.NODE_SECRET);
  const allowHttp = config.STELLAR_RPC_URL.startsWith('http:');
  const server = new rpc.Server(config.STELLAR_RPC_URL, {
    allowHttp,
    timeout: 30_000,
  });

  const secrets = [config.NODE_SECRET, ...keystoreSecrets(keystore.snapshot())];
  try {
    const { txHash } = await submitContractCall({
      server,
      networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
      contractId: config.REGISTRY_ID,
      fn: 'register',
      args: [
        new Address(keypair.publicKey()).toScVal(),
        nativeToScVal(BigInt(stake), { type: 'i128' }),
        // BytesN<32>: the host checks length == 32 on the ScBytes payload.
        nativeToScVal(Buffer.from(hexToBytes(keystore.idCommit)), { type: 'bytes' }),
        xdr.ScVal.scvSymbol(family),
        nativeToScVal(Buffer.from(hexToBytes(keystore.x25519Pk)), { type: 'bytes' }),
        nativeToScVal(endpoint, { type: 'string' }),
      ],
      keypair,
    });
    console.log(`registered operator ${keypair.publicKey()}`);
    console.log(`  family ${family}, stake ${stake}, endpoint ${endpoint}`);
    console.log(`  id_commit ${keystore.idCommit}`);
    console.log(`  x25519_pk ${keystore.x25519Pk}`);
    console.log(`  tx ${txHash}`);
  } catch (e) {
    console.error(redact(`register failed: ${(e as Error).message}`, secrets));
    process.exit(1);
  }
}

if (process.argv[1]?.endsWith('register.ts')) {
  main().catch((e) => {
    console.error(redact(String(e?.stack ?? e), [process.env.NODE_SECRET ?? '']));
    process.exit(1);
  });
}
