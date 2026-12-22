/** Settings of the Base scripts. Errors name the variable, never its value. */
export function loadBaseEnv() {
  const key = (name: string): string => {
    const value = (process.env[name] ?? '').trim().replace(/^0x/, '');
    if (!/^[0-9a-fA-F]{64}$/.test(value)) throw new Error(`${name} must be a 32-byte hex key`);
    return '0x' + value.toLowerCase();
  };
  return {
    rpcUrl: process.env['BASE_RPC_URL'] || 'https://sepolia.base.org',
    deployerSk: key('BASE_DEPLOYER_SK'),
    settlerSk: key('BASE_SETTLER_SK'),
    ed25519Sk: key('RELAYER_ED25519_SK'),
    secp256k1Sk: key('RELAYER_SECP256K1_SK'),
  };
}
