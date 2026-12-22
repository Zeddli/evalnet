import { ed25519 } from '@noble/curves/ed25519.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak256 } from 'viem';
import { AttestationBodySchema } from './schema.js';
import type { Attestation, AttestationBody } from './schema.js';
import { ed25519Digest, evmDigest } from './digests.js';
import { bytesFromHex, hexFromBytes } from './hex.js';

export interface SigningKeys {
  /** ed25519 secret seed, 32 bytes (hex string or raw bytes). */
  ed25519Sk: string | Uint8Array;
  /** secp256k1 secret key, 32 bytes (hex string or raw bytes). */
  secp256k1Sk: string | Uint8Array;
}

function skBytes(sk: string | Uint8Array): Uint8Array {
  const bytes = typeof sk === 'string' ? bytesFromHex(sk) : sk;
  if (bytes.length !== 32) {
    throw new Error('secret key must be 32 bytes');
  }
  return bytes;
}

/** The public halves of the signing keys, in the form IF-1 embeds in `sig`. */
export function publicKeys(keys: SigningKeys): { ed25519_pk: string; secp256k1_addr: string } {
  // EVM address = last 20 bytes of keccak256(uncompressed public key).
  const pub = secp256k1.getPublicKey(skBytes(keys.secp256k1Sk), false); // 65 bytes, 0x04 prefix
  return {
    ed25519_pk: hexFromBytes(ed25519.getPublicKey(skBytes(keys.ed25519Sk))),
    secp256k1_addr: `0x${keccak256(pub.subarray(1)).slice(-40)}`,
  };
}

/**
 * Sign an attestation body (IF-1): fills `sig` with the ed25519 signature of
 * the JCS digest and the secp256k1 signature of the EVM digest, plus both
 * public keys / derived address. The secp256k1 signature is 65-byte r||s||v
 * with v in {27,28} and low-s; signing is deterministic (RFC 6979).
 */
export function signAttestation(body: AttestationBody, keys: SigningKeys): Attestation {
  AttestationBodySchema.parse(body);

  const edSk = skBytes(keys.ed25519Sk);
  const ecSk = skBytes(keys.secp256k1Sk);

  const edSig = ed25519.sign(ed25519Digest(body), edSk);

  const evm = evmDigest(body);
  // prehash: false — the message is already the 32-byte digest.
  // noble's 'recovered' format is recid||r||s; we emit the EVM layout r||s||v.
  const recSig = secp256k1.sign(bytesFromHex(evm), ecSk, { prehash: false, lowS: true, format: 'recovered' });
  const recid = recSig[0]!;
  const ecSig = new Uint8Array(65);
  ecSig.set(recSig.subarray(1, 65));
  ecSig[64] = 27 + recid;

  return {
    ...body,
    sig: {
      ed25519: hexFromBytes(edSig),
      secp256k1: hexFromBytes(ecSig),
      ...publicKeys(keys),
    },
  };
}
