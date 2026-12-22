/**
 * Verdict webhook (IF-6). The callback URL is chosen by whoever pays, so it
 * must not let them reach anything the gateway can and they cannot: only
 * https on port 443, only public addresses, and the connection goes to the
 * very address that was checked (a second DNS answer cannot change it).
 * Redirects are not followed and the answer is not read beyond its status.
 */
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Keypair } from '@stellar/stellar-sdk';
import type { JsonStore, WebhookState } from './store.js';

const TIMEOUT_MS = 10_000;
export const MAX_ATTEMPTS = 6;
const RETRY_BASE_MS = 10_000;

const blocked = new BlockList();
for (const cidr of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
  '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
]) {
  const [net, bits] = cidr.split('/');
  blocked.addSubnet(net!, Number(bits), 'ipv4');
}
// Inside 2000::/3 but not ordinary hosts: Teredo and other special use,
// documentation, 6to4 (which can carry a private IPv4 address).
for (const cidr of ['2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20']) {
  const [net, bits] = cidr.split('/');
  blocked.addSubnet(net!, Number(bits), 'ipv6');
}
// Everything else in IPv6 (loopback, ULA, link-local, IPv4-mapped, NAT64) is
// outside the global unicast range, so an allow list covers it.
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !blocked.check(address, 'ipv4');
    case 6:
      return globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
    default:
      return false;
  }
}

export type Resolver = (hostname: string) => Promise<string[]>;
export type Requester = (opts: {
  address: string;
  url: URL;
  body: Buffer;
  headers: Record<string, string>;
}) => Promise<number>;

const systemResolver: Resolver = async (hostname) =>
  (await lookup(hostname, { all: true })).map((a) => a.address);

/** Shape check, no network. Throws with a message fit for the client. */
export function parseCallbackUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== 'https:') throw new Error('callback_url must use https');
  if (url.port !== '') throw new Error('callback_url must use port 443');
  if (url.username !== '' || url.password !== '') {
    throw new Error('callback_url must not contain credentials');
  }
  if (raw.length > 2048) throw new Error('callback_url is too long');
  return url;
}

/** Resolves the host and refuses it unless every address is public. */
export async function resolvePublic(url: URL, resolve: Resolver = systemResolver): Promise<string> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses: string[];
  try {
    addresses = isIP(host) ? [host] : await resolve(host);
  } catch {
    throw new Error('callback_url host does not resolve');
  }
  if (addresses.length === 0 || !addresses.every(isPublicAddress)) {
    throw new Error('callback_url must point to a public address');
  }
  return addresses[0]!;
}

const httpsPost: Requester = ({ address, url, body, headers }) =>
  new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const req = request(
      {
        host: address, // the checked address; the certificate is still checked for the name
        ...(isIP(host) ? {} : { servername: host }),
        port: 443,
        method: 'POST',
        path: url.pathname + url.search,
        headers: { ...headers, host: url.host },
        agent: false,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      (res) => {
        resolve(res.statusCode ?? 0);
        res.destroy();
      },
    );
    req.on('error', reject);
    req.end(body);
  });

export interface WebhookDeps {
  store: JsonStore;
  /** 32-byte ed25519 seed: the attestation key. */
  ed25519Seed: Uint8Array;
  log: (msg: string) => void;
  resolve?: Resolver;
  post?: Requester;
  now?: () => number;
}

/** Sends every due webhook once. Attempts are stored, so restarts resume. */
export async function deliverWebhooks(deps: WebhookDeps): Promise<void> {
  const now = deps.now ?? Date.now;
  const due = deps.store.listDueWebhooks(now());
  await Promise.all(
    due.map(async (rec) => {
      const attempts = rec.webhook!.attempts + 1;
      let failure: string | undefined;
      try {
        const url = parseCallbackUrl(rec.callback_url!);
        const address = await resolvePublic(url, deps.resolve);
        const body = Buffer.from(JSON.stringify({ event: 'verdict', attestation: rec.attestation }));
        const digest = createHash('sha256').update(body).digest();
        const signature = Keypair.fromRawEd25519Seed(Buffer.from(deps.ed25519Seed)).sign(digest);
        const status = await (deps.post ?? httpsPost)({
          address,
          url,
          body,
          headers: {
            'content-type': 'application/json',
            'content-length': String(body.length),
            'x-evalnet-signature': Buffer.from(signature).toString('hex'),
          },
        });
        if (status < 200 || status > 299) failure = `status ${status}`;
      } catch (e) {
        failure = (e as Error).message;
      }
      let state: WebhookState;
      if (failure === undefined) state = { state: 'delivered', attempts, next_at: 0 };
      else if (attempts >= MAX_ATTEMPTS) state = { state: 'failed', attempts, next_at: 0 };
      else {
        const next_at = now() + RETRY_BASE_MS * 4 ** (attempts - 1);
        state = { state: 'pending', attempts, next_at };
      }
      deps.store.patchCase(rec.case_id, { webhook: state });
      deps.log(
        `case ${rec.case_id}: webhook attempt ${attempts}/${MAX_ATTEMPTS} ${failure ?? 'delivered'}`,
      );
    }),
  );
}
