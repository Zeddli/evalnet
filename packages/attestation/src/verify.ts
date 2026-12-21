import { ed25519 } from '@noble/curves/ed25519.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak256 } from 'viem';
import { AttestationSchema } from './schema.js';
import type { Attestation } from './schema.js';
import { ed25519Digest, evmDigest } from './digests.js';
import { bytesFromHex, normalizeHex } from './hex.js';

export interface VerifyOptions {
  /** Configured trusted ed25519 public key (0x hex). Required. */
  ed25519Pk: string;
  /** Configured trusted secp256k1 EVM address (0x hex). Required. */
  secp256k1Addr: string;
  /**
   * TODO(T5): optional Stellar RPC URL. When set, verification additionally
   * checks the ("case","verdict") event of stellar.contract for case_id at
   * stellar.ledger against outcome/counts, and the case's
   * spec_hash/deliverable_hash/job_ref/tier from get_case (IF-1).
   * Not implemented in T0.
   */
  rpc?: string;
}

export interface VerifyResult {
  valid: boolean;
  reasons: string[];
}

function evmAddressFromUncompressedPub(pub: Uint8Array): string {
  return `0x${keccak256(pub.subarray(1)).slice(-40)}`;
}

/**
 * Verify a verdict attestation (IF-1) against the configured trusted keys.
 * Accepts iff: the schema (including the tier/outcome consistency rules) is
 * valid; the embedded keys equal the configured ones; the ed25519 signature
 * verifies under the configured key (strict RFC 8032, zip215: false, matching
 * Solana's Ed25519 program); the recovered secp256k1 address equals the
 * configured one; the secp256k1 signature is low-s with v in {27,28}. An
 * `rpc` option (T5, on-chain checks) is not implemented yet and throws.
 */
export function verifyAttestation(att: unknown, opts: VerifyOptions): VerifyResult {
  if (opts.rpc !== undefined) {
    throw new Error('not implemented');
  }
  const reasons: string[] = [];

  const parsed = AttestationSchema.safeParse(att);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
      reasons.push(`schema: ${path}: ${issue.message}`);
    }
    return { valid: false, reasons };
  }
  const a: Attestation = parsed.data;

  const trustedEdPk = bytesFromHex(opts.ed25519Pk);
  const trustedAddr = normalizeHex(opts.secp256k1Addr);

  // The embedded keys are informational only: they must equal the configured
  // trusted ones, and the signatures are verified against the configured keys.
  if (normalizeHex(opts.ed25519Pk) !== a.sig.ed25519_pk) {
    reasons.push('ed25519: configured key differs from the attestation public key');
  }
  if (trustedAddr !== a.sig.secp256k1_addr) {
    reasons.push('secp256k1: configured address differs from the attestation address');
  }

  // ed25519 over sha256("EvalNet/attestation/v1\n" || JCS(body)), verified
  // with the CONFIGURED key (strict RFC 8032: zip215: false, matching
  // Solana's Ed25519 program).
  try {
    const ok = ed25519.verify(
      bytesFromHex(a.sig.ed25519),
      ed25519Digest(a),
      trustedEdPk,
      { zip215: false },
    );
    if (!ok) reasons.push('ed25519: signature invalid');
  } catch {
    reasons.push('ed25519: signature invalid');
  }

  // secp256k1 over the EVM digest; recover the key and compare the address
  // against the CONFIGURED address.
  try {
    const sigBytes = bytesFromHex(a.sig.secp256k1);
    if (sigBytes.length !== 65) {
      reasons.push('secp256k1: signature must be 65 bytes');
    } else {
      const v = sigBytes[64]!;
      if (v !== 27 && v !== 28) {
        reasons.push('secp256k1: v must be 27 or 28');
      } else {
        const sig = secp256k1.Signature.fromBytes(sigBytes.subarray(0, 64), 'compact').addRecoveryBit(v - 27);
        if (sig.hasHighS()) {
          reasons.push('secp256k1: signature is not low-s');
        } else {
          const pub = sig.recoverPublicKey(bytesFromHex(evmDigest(a)));
          const addr = evmAddressFromUncompressedPub(pub.toBytes(false));
          if (addr !== trustedAddr) {
            reasons.push('secp256k1: signature invalid for configured address');
          }
        }
      }
    }
  } catch {
    reasons.push('secp256k1: signature invalid');
  }

  return { valid: reasons.length === 0, reasons };
}
