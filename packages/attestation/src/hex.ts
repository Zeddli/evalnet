import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

/** Parse a hex string (with or without the `0x` prefix) into bytes. */
export function bytesFromHex(hex: string): Uint8Array {
  const body = hex.toLowerCase().replace(/^0x/, '');
  return hexToBytes(body);
}

/** Encode bytes as lowercase `0x`-prefixed hex. */
export function hexFromBytes(bytes: Uint8Array): string {
  return `0x${bytesToHex(bytes)}`;
}

/** Normalize a hex string for equality checks (lowercase, keep prefix). */
export function normalizeHex(hex: string): string {
  return hex.toLowerCase();
}
