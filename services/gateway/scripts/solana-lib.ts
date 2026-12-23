/** A seller agent's account on Solana devnet, which signs its deliveries. */
import { setTimeout as sleep } from 'node:timers/promises';
import { getAddMemoInstruction } from '@solana-program/memo';
import {
  address,
  appendTransactionMessageInstruction,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from '@solana/kit';
import { MEMO_PROGRAM } from '../src/solana.js';

const FINALIZE_TIMEOUT_MS = 90_000;

export async function solanaSeller(rpcUrl: string, seed: Uint8Array) {
  const rpc = createSolanaRpc(rpcUrl);
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed);
  return {
    address: signer.address,
    lamports: async (): Promise<bigint> => (await rpc.getBalance(signer.address).send()).value,
    /** Sends a memo and returns its signature once it is finalized. */
    async sign(memo: string): Promise<string> {
      const { value: blockhash } = await rpc.getLatestBlockhash().send();
      const tx = await signTransactionMessageWithSigners(
        pipe(
          createTransactionMessage({ version: 0 }),
          (m) => setTransactionMessageFeePayerSigner(signer, m),
          (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
          (m) =>
            appendTransactionMessageInstruction(
              getAddMemoInstruction({ memo }, { programAddress: address(MEMO_PROGRAM) }),
              m,
            ),
        ),
      );
      const signature = getSignatureFromTransaction(tx);
      await rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: 'base64' }).send();
      for (const end = Date.now() + FINALIZE_TIMEOUT_MS; Date.now() < end; await sleep(2_000)) {
        const status = (await rpc.getSignatureStatuses([signature]).send()).value[0];
        if (status?.err) throw new Error(`Solana transaction ${signature} failed`);
        if (status?.confirmationStatus === 'finalized') return signature;
      }
      throw new Error(`Solana transaction ${signature} was not finalized in time`);
    },
  };
}
