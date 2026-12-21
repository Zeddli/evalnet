/**
 * Fetch + verify pipeline (docs/build-plan.md T4-H2a):
 *
 *   GET {GATEWAY_URL}/v1/cases/:case_id/envelope   (IF-6, returns IF-4)
 *   → fetch ciphertext from {IPFS_GATEWAY_URL}/ipfs/<ciphertext_cid>
 *     (10 MB cap, request timeout)
 *   → unwrap content key with this node's X25519 secret (nacl.box)
 *   → secretbox.open → content {brief, deliverable}
 *   → recompute spec_hash = sha256(JCS(brief)), deliverable_hash =
 *     sha256(deliverable bytes) and compare with BOTH the envelope and
 *     get_case (on-chain).
 *
 * Any mismatch → the node votes 0 with evidence "hash mismatch" (IF-4).
 */
import {
  envelopeSchema,
  openEnvelope,
  deliverableHashOf,
  specHashOf,
  type Envelope,
} from '../envelope.js';
import type { Brief } from '../judge/schema.js';
import type { Deliverable } from '../judge/judge.js';

/** GET-style fetch, injectable for offline tests. */
export type GetLike = (url: string, init?: RequestInit) => Promise<Response>;

export const ENVELOPE_TIMEOUT_MS = 15_000;
export const IPFS_TIMEOUT_MS = 30_000;
/** Hard cap on the downloaded ciphertext (IF-4 content is ≤ deliverable max anyway). */
export const MAX_CIPHERTEXT_BYTES = 10 * 1024 * 1024;

export class FetchError extends Error {}

export type FetchOutcome =
  | {
      kind: 'ok';
      brief: Brief;
      deliverable: Deliverable;
    }
  | {
      kind: 'hash_mismatch';
      /** Evidence text for a reject vote (≤ 500 chars). */
      reason: string;
    };

/** GET with a hard timeout via AbortSignal. */
async function getJson(url: string, timeoutMs: number, fetchImpl: GetLike): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new FetchError(`GET ${url} failed: ${(e as Error).message}`);
  }
  if (!res.ok) {
    throw new FetchError(`GET ${url}: http ${res.status}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(await res.text());
  } catch (e) {
    throw new FetchError(`GET ${url}: body is not JSON: ${(e as Error).message}`);
  }
  return json;
}

export async function fetchEnvelope(
  gatewayUrl: string,
  caseId: bigint | string,
  fetchImpl: GetLike = fetch,
): Promise<Envelope> {
  const url = `${gatewayUrl.replace(/\/$/, '')}/v1/cases/${caseId}/envelope`;
  const raw = await getJson(url, ENVELOPE_TIMEOUT_MS, fetchImpl);
  const parsed = envelopeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new FetchError(
      `IF-4 envelope schema mismatch: ${parsed.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`,
    );
  }
  return parsed.data;
}

/**
 * Download the ciphertext with a 10 MB cap. Reads the body incrementally so
 * an oversized payload is aborted at the cap instead of buffering forever.
 */
export async function fetchCiphertext(
  ipfsGatewayUrl: string,
  cid: string,
  fetchImpl: GetLike = fetch,
): Promise<Uint8Array> {
  if (!/^[A-Za-z0-9]+$/.test(cid)) {
    throw new FetchError(`invalid ciphertext_cid ${JSON.stringify(cid.slice(0, 20))}`);
  }
  const url = `${ipfsGatewayUrl.replace(/\/$/, '')}/ipfs/${cid}`;
  let res: Response;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(IPFS_TIMEOUT_MS) });
  } catch (e) {
    throw new FetchError(`GET ${url} failed: ${(e as Error).message}`);
  }
  if (!res.ok) {
    throw new FetchError(`GET ${url}: http ${res.status}`);
  }
  const declared = res.headers.get('content-length');
  if (declared && Number(declared) > MAX_CIPHERTEXT_BYTES) {
    throw new FetchError(`ciphertext ${declared} bytes exceeds the 10 MB cap`);
  }
  const reader = res.body?.getReader();
  if (!reader) throw new FetchError(`GET ${url}: empty body`);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_CIPHERTEXT_BYTES) {
      await reader.cancel();
      throw new FetchError('ciphertext exceeds the 10 MB cap');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export interface FetchVerifyOptions {
  gatewayUrl: string;
  ipfsGatewayUrl: string;
  caseId: bigint | string;
  /** This node's operator G… address (selects the wrapped key). */
  operator: string;
  /** X25519 secret from the keystore ("0x…" 32 B hex). */
  x25519SkHex: string;
  /** Hashes from on-chain get_case; when present they must match too. */
  expected?: { specHash: string; deliverableHash: string } | null;
  fetchImpl?: GetLike;
}

/**
 * Fetch, decrypt and verify one case. Never throws on a hash mismatch —
 * that is a *decision* (vote 0, evidence "hash mismatch"), not an error;
 * it returns kind: 'hash_mismatch' with the evidence text.
 */
export async function fetchAndVerifyCase(opts: FetchVerifyOptions): Promise<FetchOutcome> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const envelope = await fetchEnvelope(opts.gatewayUrl, opts.caseId, fetchImpl);
  const ciphertext = await fetchCiphertext(opts.ipfsGatewayUrl, envelope.ciphertext_cid, fetchImpl);

  let content;
  try {
    content = openEnvelope(envelope, ciphertext, opts.operator, opts.x25519SkHex);
  } catch (e) {
    throw new FetchError(`decrypt case ${opts.caseId}: ${(e as Error).message}`);
  }

  const deliverableBytes = new Uint8Array(Buffer.from(content.deliverable.bytes_b64, 'base64'));
  const computedSpec = specHashOf(content.brief);
  const computedDeliverable = deliverableHashOf(deliverableBytes);

  const mismatches: string[] = [];
  if (envelope.spec_hash !== computedSpec) {
    mismatches.push(`envelope.spec_hash ${envelope.spec_hash.slice(0, 10)}… != computed ${computedSpec.slice(0, 10)}…`);
  }
  if (envelope.deliverable_hash !== computedDeliverable) {
    mismatches.push(
      `envelope.deliverable_hash ${envelope.deliverable_hash.slice(0, 10)}… != computed ${computedDeliverable.slice(0, 10)}…`,
    );
  }
  if (opts.expected) {
    if (opts.expected.specHash !== computedSpec) {
      mismatches.push(`get_case.spec_hash ${opts.expected.specHash.slice(0, 10)}… != computed ${computedSpec.slice(0, 10)}…`);
    }
    if (opts.expected.deliverableHash !== computedDeliverable) {
      mismatches.push(
        `get_case.deliverable_hash ${opts.expected.deliverableHash.slice(0, 10)}… != computed ${computedDeliverable.slice(0, 10)}…`,
      );
    }
  }
  if (mismatches.length > 0) {
    const reason = `hash mismatch: ${mismatches.join('; ')}`.slice(0, 500);
    return { kind: 'hash_mismatch', reason };
  }

  return {
    kind: 'ok',
    brief: content.brief,
    deliverable: { mime: content.deliverable.mime, bytes: deliverableBytes },
  };
}
