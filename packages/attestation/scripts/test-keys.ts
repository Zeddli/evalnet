import { ed25519 } from '@noble/curves/ed25519.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak256 } from 'viem';
import { bytesFromHex, hexFromBytes } from '../src/hex.js';

/**
 * Deterministic TEST-ONLY keys used to sign fixtures and in unit tests.
 * Throwaway values, never used for anything real — see fixtures/TEST_KEYS.md.
 * The public values below are derived from the secret keys, so the fixture
 * signatures verify against TEST_TRUSTED_KEYS.
 */
export const TEST_ED25519_SK =
  '0x9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'; // RFC 8032 test key 1
export const TEST_SECP256K1_SK = `0x${'11'.repeat(32)}`;

export const TEST_ED25519_PK = hexFromBytes(ed25519.getPublicKey(bytesFromHex(TEST_ED25519_SK)));

export const TEST_SECP256K1_ADDR = `0x${keccak256(
  secp256k1.getPublicKey(bytesFromHex(TEST_SECP256K1_SK), false).slice(1),
).slice(-40)}`;

export const TEST_KEYS = {
  ed25519Sk: TEST_ED25519_SK,
  secp256k1Sk: TEST_SECP256K1_SK,
};

/** Trusted key configuration for verifyAttestation (the fixture signing keys). */
export const TEST_TRUSTED_KEYS = {
  ed25519Pk: TEST_ED25519_PK,
  secp256k1Addr: TEST_SECP256K1_ADDR,
};
