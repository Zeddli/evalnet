/** A seller agent's account on Stellar testnet, able to receive USDC. */
import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';

const USDC = new Asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');

export async function stellarSeller(seed: Uint8Array) {
  const key = Keypair.fromRawEd25519Seed(Buffer.from(seed));
  const horizon = new Horizon.Server('https://horizon-testnet.stellar.org');
  const load = () => horizon.loadAccount(key.publicKey());
  const usdcLine = (a: Horizon.AccountResponse) =>
    a.balances.find((b) => 'asset_code' in b && b.asset_code === USDC.code && b.asset_issuer === USDC.issuer);

  const account = await load().catch(async () => {
    const res = await fetch(`https://friendbot.stellar.org?addr=${key.publicKey()}`);
    if (!res.ok) throw new Error(`friendbot answered ${res.status}`);
    return load();
  });
  if (usdcLine(account) === undefined) {
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.changeTrust({ asset: USDC }))
      .setTimeout(60)
      .build();
    tx.sign(key);
    await horizon.submitTransaction(tx);
  }
  return {
    address: key.publicKey(),
    usdc: async (): Promise<string> => usdcLine(await load())?.balance ?? '0',
  };
}
