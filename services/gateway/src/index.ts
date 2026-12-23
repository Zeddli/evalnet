import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { hexToBytes } from '@evalnet/evaluator';
import { rpc } from '@stellar/stellar-sdk';
import { HTTPFacilitatorClient } from '@x402/core/server';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { advancePayouts } from './cctp.js';
import { loadConfig, loadEnvFile } from './config.js';
import { createBaseGateway, settleJobs } from './base.js';
import { loadDeployments, RECORDED_CASES } from './deployments.js';
import { caseReader } from './explorer.js';
import { loadHistory, readEvents, saveHistory } from './history.js';
import { buildGatewayApp, resumePendingOpens } from './app.js';
import { JsonStore } from './store.js';
import { RevealScheduler } from './revealer.js';
import { StellarSubmitter } from './stellar.js';
import { runTrial, TrialRunner } from './trial.js';
import { pollVerdicts, readCase } from './verdicts.js';
import { deliverWebhooks } from './webhook.js';
import { EnvelopeWatcher, StellarRegistryReader } from './watcher.js';

/** Server entry: validate env, wire the pieces, listen, start the reveal loop. */

loadEnvFile();
const config = loadConfig();

const store = new JsonStore(config.DATA_DIR);
const submitter = new StellarSubmitter({
  rpcUrl: config.STELLAR_RPC_URL,
  passphrase: config.STELLAR_NETWORK_PASSPHRASE,
  caseManagerId: config.CASE_MANAGER_ID,
  secret: config.GATEWAY_SECRET,
});
const scheduler = new RevealScheduler(submitter, store);

const rpcServer = new rpc.Server(config.STELLAR_RPC_URL, {
  allowHttp: config.STELLAR_RPC_URL.startsWith('http://'),
  timeout: 30_000,
});
const log = (msg: string): void => console.log(msg);

// Envelope watcher: only when the registry is configured. Wraps the content
// key to each selected committee member and re-pins the full IF-4 envelope.
let envelopeWatcher: EnvelopeWatcher | undefined;
if (config.REGISTRY_ID) {
  const registry = new StellarRegistryReader(
    rpcServer,
    config.STELLAR_NETWORK_PASSPHRASE,
    config.REGISTRY_ID,
  );
  envelopeWatcher = new EnvelopeWatcher(
    { events: rpcServer, registry, store, caseManagerId: config.CASE_MANAGER_ID, pinataJwt: config.PINATA_JWT, log },
    { pollMs: 5000 },
  );
}

const stop = new AbortController();
/** Runs `step` every 5 s, one at a time, until shutdown. */
async function every5s(step: () => Promise<void>): Promise<void> {
  while (!stop.signal.aborted) {
    await step().catch((e: unknown) => log(`background step failed: ${(e as Error).message}`));
    await sleep(5000, undefined, { signal: stop.signal }).catch(() => {});
  }
}

const base =
  config.BASE_COMMERCE && config.BASE_EVALUATOR && config.BASE_SETTLER_SK
    ? createBaseGateway({
        rpcUrl: config.BASE_RPC_URL,
        commerce: config.BASE_COMMERCE,
        evaluator: config.BASE_EVALUATOR,
        usdcCommerce: config.BASE_USDC_COMMERCE,
        sellerAccounts: config.BASE_SELLER_ACCOUNTS,
        settlerSk: config.BASE_SETTLER_SK,
        solanaRpcUrl: config.SOLANA_RPC_URL,
      })
    : undefined;

const chain = {
  server: rpcServer,
  passphrase: config.STELLAR_NETWORK_PASSPHRASE,
  caseManagerId: config.CASE_MANAGER_ID,
};
const HISTORY = join(config.DATA_DIR, 'history.json');
const history = loadHistory(RECORDED_CASES, HISTORY);
const { caseManagers, info } = loadDeployments();

const trials = new TrialRunner(async (trial) => {
  await runTrial(trial, {
    server: rpcServer,
    escrow: info.contracts['stellar-escrow'] as string,
    caseManager: config.CASE_MANAGER_ID,
    gatewayUrl: `http://127.0.0.1:${config.PORT}`,
  });
  const c = history.cases[`${config.CASE_MANAGER_ID}/${trial.case_id}`];
  if (c !== undefined) {
    c.links = trial.steps.flatMap((s) =>
      s.tx === undefined ? [] : [{ label: s.text, url: `https://stellar.expert/explorer/testnet/tx/${s.tx}` }],
    );
  }
}, log);

const app = buildGatewayApp({
  config,
  store,
  submitter,
  scheduler,
  base,
  basePayments:
    base && config.BASE_SETTLER_SK
      ? {
          payTo: privateKeyToAccount(config.BASE_SETTLER_SK as Hex).address,
          facilitator: new HTTPFacilitatorClient({ url: config.BASE_X402_FACILITATOR_URL }),
        }
      : undefined,
  readCase: (caseId) => readCase(chain, caseId),
  trials: config.TRY_SAMPLES === '1' ? trials : undefined,
  explorer: {
    history,
    info: { ...info, samples: config.TRY_SAMPLES === '1' },
    caseManagers,
    readCase: caseReader(rpcServer, config.STELLAR_NETWORK_PASSPHRASE),
  },
});

const server = app.listen(config.PORT, () => {
  console.log(`evalnet gateway listening on :${config.PORT} (payTo ${config.PAY_TO})`);
  scheduler.start();
  // Paid-but-unopened requests from a previous run: keep retrying open_case.
  resumePendingOpens({ config, store, submitter, scheduler });
  envelopeWatcher?.start();
  void every5s(() =>
    pollVerdicts({
      ...chain,
      store,
      keys: { ed25519Sk: config.RELAYER_ED25519_SK, secp256k1Sk: config.RELAYER_SECP256K1_SK },
      log,
    }),
  );
  void every5s(async () => {
    await readEvents(history, rpcServer, config.CASE_MANAGER_ID);
    saveHistory(HISTORY, history);
  });
  if (base !== undefined) {
    void every5s(async () => {
      // One after the other: both send from the settler's account.
      await settleJobs({ store, base, log });
      await advancePayouts({ store, base, stellar: submitter, log });
    });
  }
  void every5s(() =>
    deliverWebhooks({ store, ed25519Seed: hexToBytes(config.RELAYER_ED25519_SK), log }),
  );
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    scheduler.stop();
    envelopeWatcher?.stop();
    stop.abort();
    server.close(() => process.exit(0));
  });
}
