/**
 * Pinata IPFS pinning via the v3 Files API (https://docs.pinata.cloud/files/uploading).
 * Auth: Bearer PINATA_JWT (scoped key). The JWT is never logged.
 */

const UPLOAD_URL = 'https://uploads.pinata.cloud/v3/files';

export interface PinataUploadResponse {
  data: { id: string; cid: string; name: string; size: number };
}

async function upload(jwt: string, name: string, bytes: Uint8Array, contentType: string): Promise<string> {
  const form = new FormData();
  form.append(
    'file',
    new Blob([new Uint8Array(bytes)], { type: contentType }),
    name,
  );
  form.append('network', 'public');
  const res = await fetch(UPLOAD_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${jwt}` },
    body: form,
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`pinata upload failed (${res.status}): ${body.slice(0, 300)}`);
  }
  const parsed = (await res.json()) as PinataUploadResponse;
  if (!parsed.data?.cid) throw new Error('pinata upload response missing data.cid');
  return parsed.data.cid;
}

/** Pin raw bytes (the secretbox ciphertext). */
export function pinFile(jwt: string, name: string, bytes: Uint8Array): Promise<string> {
  return upload(jwt, name, bytes, 'application/octet-stream');
}

/** Pin a JSON document (the IF-4 envelope). */
export function pinJson(jwt: string, name: string, value: object): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return upload(jwt, name, bytes, 'application/json');
}

/** Public URL for a CID via the configured gateway host. */
export function gatewayUrl(ipfsGatewayHost: string, cid: string): string {
  return `https://${ipfsGatewayHost}/ipfs/${cid}`;
}
