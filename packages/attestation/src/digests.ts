import { keccak256, encodeAbiParameters } from 'viem';
import type { Hex } from 'viem';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { Chain, Outcome, Tier, enumCode } from './enums.js';
import { canonicalBody } from './canonical.js';
import { bytesFromHex } from './hex.js';
import type { AttestationBody } from './schema.js';

export const ATTESTATION_DIGEST_DOMAIN = 'EvalNet/attestation/v1\n';
const TYPE_HASH = keccak256(utf8ToBytes('EvalNet/attestation/v1'));
const EIP191_PREFIX = '\x19Ethereum Signed Message:\n32';

/**
 * ed25519 / Solana / Web2 digest (IF-1):
 * digest = sha256("EvalNet/attestation/v1\n" || JCS(body)).
 */
export function ed25519Digest(att: AttestationBody | object): Uint8Array {
  return sha256(concatBytes(utf8ToBytes(ATTESTATION_DIGEST_DOMAIN), canonicalBody(att)));
}

// abi.encode types for the EVM struct hash, in IF-1 order. All types are
// static, so the encoding is a plain concatenation of 32-byte words.
const STRUCT_TYPES = [
  { type: 'bytes32' }, // keccak256("EvalNet/attestation/v1")
  { type: 'uint8' }, // v
  { type: 'uint64' }, // case_id
  { type: 'uint8' }, // chain (Chain enum)
  { type: 'bytes32' }, // keccak256(bytes(job_ref.contract))
  { type: 'bytes32' }, // keccak256(bytes(job_ref.job_id))
  { type: 'bytes32' }, // spec_hash
  { type: 'bytes32' }, // deliverable_hash
  { type: 'uint8' }, // tier (Tier enum)
  { type: 'uint8' }, // outcome (Outcome enum)
  { type: 'uint16' }, // approve
  { type: 'uint16' }, // reject
  { type: 'uint16' }, // abstain
  { type: 'uint32' }, // stellar.ledger
  { type: 'bytes32' }, // stellar_tx_hash
  { type: 'uint64' }, // issued_at
] as const;

/**
 * EVM struct hash (IF-1), exactly:
 * keccak256(abi.encode(typeHash, v, case_id, chain, keccak256(contract),
 *   keccak256(job_id), spec_hash, deliverable_hash, tier, outcome,
 *   approve, reject, abstain, stellar.ledger, stellar_tx_hash, issued_at)).
 */
export function evmStructHash(att: AttestationBody): Hex {
  const values = [
    TYPE_HASH,
    att.v,
    BigInt(att.case_id),
    enumCode(Chain, att.job_ref.chain),
    keccak256(utf8ToBytes(att.job_ref.contract)),
    keccak256(utf8ToBytes(att.job_ref.job_id)),
    att.spec_hash as Hex,
    att.deliverable_hash as Hex,
    enumCode(Tier, att.tier),
    enumCode(Outcome, att.outcome),
    att.counts.approve,
    att.counts.reject,
    att.counts.abstain,
    att.stellar.ledger,
    `0x${att.stellar.tx_hash}` as Hex,
    BigInt(att.issued_at),
  ] as const;
  return keccak256(encodeAbiParameters(STRUCT_TYPES, values));
}

/**
 * EVM digest (IF-1): the EIP-191 personal-sign message hash of the struct
 * hash, i.e. toEthSignedMessageHash(structHash).
 */
export function evmDigest(att: AttestationBody): Hex {
  return keccak256(concatBytes(utf8ToBytes(EIP191_PREFIX), bytesFromHex(evmStructHash(att))));
}
