/** Attestation routes (IF-6), shared by the gateway and `pnpm demo`. */
import type { Express, Request, Response } from 'express';
import { checkAttestation, type VerifyDeps } from './explorer.js';

/** The routes are public and an attestation is under 2 KB. */
export const VERIFY_BODY_LIMIT = '32kb';

/** Needs a JSON body parser with VERIFY_BODY_LIMIT in front. */
export function mountAttestations(app: Express, deps: VerifyDeps): void {
  app.get('/v1/attestation/keys', (_req: Request, res: Response) => {
    res.json(deps.keys);
  });
  app.post('/v1/attestations/verify', async (req: Request, res: Response) => {
    res.json(await checkAttestation(req.body, deps));
  });
}
