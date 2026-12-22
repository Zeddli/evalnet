/**
 * Plain-Node proving worker spawner (T4-H2b).
 *
 * The evaluator runs under tsx, but snarkjs.groth16.fullProve deadlocks under
 * tsx. This module spawns `scripts/prove-worker.mjs` with the real Node binary,
 * feeds it the witness input as JSON, and parses the Soroban-formatted proof
 * it writes to stdout.
 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildBallotWitness,
  buildClaimWitness,
  buildWithdrawWitness,
  toFieldBytes,
  type SorobanProof,
  type Hex,
} from '@evalnet/zk';

const WORKER_TIMEOUT_MS = 120_000;

export interface ProveRequest {
  circuit: 'ballot' | 'claim' | 'withdraw';
  input: Record<string, unknown>;
}

export interface ProveResponse {
  proof: SorobanProof;
  publicInputs: Hex[];
}

export interface Prover {
  prove(req: ProveRequest): Promise<ProveResponse>;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const workerPath = path.resolve(here, '..', '..', 'scripts', 'prove-worker.mjs');

/**
 * Create a prover that shells out to `prove-worker.mjs` under plain Node.
 * Never runs snarkjs in the tsx-loaded parent process.
 */
export function createWorkerProver(): Prover {
  return {
    prove(req: ProveRequest): Promise<ProveResponse> {
      return new Promise((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [workerPath],
          {
            timeout: WORKER_TIMEOUT_MS,
            maxBuffer: 16 * 1024 * 1024,
          },
          (error, stdout, stderr) => {
            if (error) {
              const reason = stderr.trim() || error.message;
              reject(new Error(`prove-worker failed: ${reason}`));
              return;
            }
            try {
              const parsed = JSON.parse(stdout) as ProveResponse;
              resolve(parsed);
            } catch (e) {
              reject(
                new Error(
                  `prove-worker returned invalid JSON: ${(e as Error).message}\nstdout: ${stdout.slice(0, 200)}`,
                ),
              );
            }
          },
        );
        child.stdin!.end(JSON.stringify(req));
      });
    },
  };
}

/** Test-only prover with a canned response. */
export function createFakeProver(response: ProveResponse): Prover {
  return {
    async prove(): Promise<ProveResponse> {
      return response;
    },
  };
}

/**
 * Test-only prover: builds the real witness (so the public inputs are exactly
 * what a real proof would carry) and returns a placeholder proof. No snarkjs.
 */
export function createWitnessFakeProver(proof: SorobanProof): Prover {
  return {
    async prove(req: ProveRequest): Promise<ProveResponse> {
      const i = req.input as Record<string, string | number | string[]>;
      const w =
        req.circuit === 'ballot'
          ? await buildBallotWitness({
              caseId: BigInt(i['caseId'] as string),
              sk: BigInt(i['sk'] as string),
              vote: Number(i['vote']) as 0 | 1,
              salt: BigInt(i['salt'] as string),
              idCommits: (i['idCommits'] as string[]).map((c) => BigInt(c)),
              memberIndex: Number(i['memberIndex']),
            })
          : req.circuit === 'withdraw'
            ? await buildWithdrawWitness({
                noteSecret: BigInt(i['noteSecret'] as string),
                ballotNullifier: BigInt(i['ballotNullifier'] as string),
                amount: BigInt(i['amount'] as string),
                recipient: BigInt(i['recipient'] as string),
                leaves: (i['leaves'] as string[]).map((c) => BigInt(c)),
              })
            : await buildClaimWitness({
              caseId: BigInt(i['caseId'] as string),
              sk: BigInt(i['sk'] as string),
              noteSecret: BigInt(i['noteSecret'] as string),
              amount: BigInt(i['amount'] as string),
            });
      return { proof, publicInputs: w.publicInputs.map((x) => toFieldBytes(x)) };
    },
  };
}
