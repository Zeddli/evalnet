import { describe, expect, it } from 'vitest';
import { envSchema, loadConfig } from '../src/config.js';

const VALID = {
  STELLAR_RPC_URL: 'https://soroban-testnet.stellar.org',
  STELLAR_NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
  CASE_MANAGER_ID: 'C' + 'A'.repeat(55),
  GATEWAY_SECRET: 'S' + 'A'.repeat(55),
  PAY_TO: 'G' + 'A'.repeat(55),
  X402_FACILITATOR_URL: 'https://channels.openzeppelin.com/x402/testnet',
  OZ_RELAYER_API_KEY: 'test-key',
  PINATA_JWT: 'test-jwt',
  RELAYER_ED25519_SK: '0x' + '11'.repeat(32),
  RELAYER_SECP256K1_SK: '0x' + '22'.repeat(32),
  PUBLIC_ORIGIN: 'https://gw.example',
  IPFS_GATEWAY_URL: 'amber-rational-canidae-672.mypinata.cloud',
  DATA_DIR: '/tmp/evalnet-gateway-test',
  PORT: '8081',
};

describe('config', () => {
  it('parses a complete env', () => {
    const cfg = loadConfig(VALID);
    expect(cfg.PORT).toBe(8081);
    expect(cfg.CASE_MANAGER_ID).toMatch(/^C[A-Z2-7]{55}$/);
  });

  it('ignores unrelated process variables', () => {
    const cfg = loadConfig({ ...VALID, PATH: '/usr/bin', HOME: '/home/x' });
    expect(cfg).not.toHaveProperty('PATH');
  });

  it('PORT defaults to 8081 when absent', () => {
    const { PORT: _port, ...noPort } = VALID;
    expect(loadConfig(noPort).PORT).toBe(8081);
  });

  it('rejects strkey mistakes with a clear issue', () => {
    expect(() => envSchema.parse({ ...VALID, CASE_MANAGER_ID: 'G' + 'A'.repeat(55) })).toThrow(
      /C… strkey expected/,
    );
    expect(() => envSchema.parse({ ...VALID, GATEWAY_SECRET: 'G' + 'A'.repeat(55) })).toThrow(
      /S… strkey expected/,
    );
    expect(() => envSchema.parse({ ...VALID, PAY_TO: 'X' + 'A'.repeat(55) })).toThrow();
  });

  it('normalises signing keys and never quotes a bad one', () => {
    expect(loadConfig({ ...VALID, RELAYER_ED25519_SK: 'AB'.repeat(32) }).RELAYER_ED25519_SK).toBe(
      '0x' + 'ab'.repeat(32),
    );
    const bad = 'deadbeef'.repeat(7);
    const result = envSchema.safeParse({ ...VALID, RELAYER_SECP256K1_SK: bad });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error)).not.toContain('deadbeef');
    expect(envSchema.safeParse({ ...VALID, PUBLIC_ORIGIN: 'http://gw.example' }).success).toBe(false);
  });

  it('lists every missing variable at once', () => {
    const result = envSchema.safeParse({});
    expect(result.success).toBe(false);
    if (result.success) return;
    const paths = result.error.issues.map((i) => i.path.join('.'));
    expect(paths).toContain('STELLAR_RPC_URL');
    expect(paths).toContain('CASE_MANAGER_ID');
    expect(paths).toContain('OZ_RELAYER_API_KEY');
  });
});
