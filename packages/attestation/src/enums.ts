/**
 * Enum code maps, identical to docs/interfaces.md §0 (frozen).
 * Same numeric codes are used in JSON, Soroban (contracts/shared), EVM and circuits.
 */
export const Tier = Object.freeze({
  low: 1,
  medium: 2,
  high: 3,
} as const);
export type TierName = keyof typeof Tier;

export const Outcome = Object.freeze({
  PASS: 1,
  FAIL: 2,
  INCONCLUSIVE: 3,
} as const);
export type OutcomeName = keyof typeof Outcome;

export const Chain = Object.freeze({
  'stellar-testnet': 1,
  'base-sepolia': 2,
  'solana-devnet': 3,
  web2: 4,
} as const);
export type ChainName = keyof typeof Chain;

export const Party = Object.freeze({
  buyer: 1,
  gateway: 2,
} as const);
export type PartyName = keyof typeof Party;

export const Phase = Object.freeze({
  Seeding: 1,
  Bonding: 2,
  Committing: 3,
  Revealing: 4,
  Finalized: 5,
  Cancelled: 6,
} as const);
export type PhaseName = keyof typeof Phase;

/** Committee size (n, f) per tier. `f = n_f(tier)`, threshold `t = 2f+1`. */
export function tierNf(tier: TierName): { n: number; f: number } {
  switch (tier) {
    case 'low':
      return { n: 4, f: 1 };
    case 'medium':
      return { n: 7, f: 2 };
    case 'high':
      return { n: 10, f: 3 };
  }
}

/** BFT approval threshold `t = 2f+1` for a tier. */
export function threshold(tier: TierName): number {
  return 2 * tierNf(tier).f + 1;
}

/** Enum name -> numeric code; throws on unknown names. */
export function enumCode(map: Record<string, number>, name: string): number {
  const code = map[name];
  if (typeof code !== 'number') {
    throw new Error(`unknown enum value: ${name}`);
  }
  return code;
}
