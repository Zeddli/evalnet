/** The dashboard on recorded testnet cases. It needs no keys and keeps no secrets. */
import express from 'express';
import { Networks, rpc } from '@stellar/stellar-sdk';
import { mountAttestations, VERIFY_BODY_LIMIT } from './attestations.js';
import { loadDeployments, RECORDED_CASES } from './deployments.js';
import { caseReader, explorerRouter } from './explorer.js';
import { loadHistory } from './history.js';

export function demoApp() {
  const server = new rpc.Server(process.env['STELLAR_RPC_URL'] ?? 'https://soroban-testnet.stellar.org', {
    timeout: 20_000,
  });
  const { keys, caseManagers, info } = loadDeployments();
  const history = loadHistory(RECORDED_CASES);

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: VERIFY_BODY_LIMIT }));
  mountAttestations(app, { keys, caseManagers, readCase: caseReader(server, Networks.TESTNET) });
  app.use(explorerRouter({ history, info }));
  return { app, server, history, caseManagers };
}
