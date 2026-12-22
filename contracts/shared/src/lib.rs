#![no_std]
//! EvalNet shared Soroban types (IF-2, frozen in docs/interfaces.md).
//!
//! Enum codes, the error numbering and the type layouts here are part of the
//! frozen interface: they must stay identical across contracts, JSON, EVM and
//! circuits (docs/interfaces.md §0).

use soroban_sdk::{contracterror, contracttype, Address, BytesN, String, Symbol, Vec};

// ---------------------------------------------------------------------------
// Enum codes (docs/interfaces.md §0 — same numeric codes everywhere)
// ---------------------------------------------------------------------------

/// Tier: `low`=1, `medium`=2 (default), `high`=3.
pub const TIER_LOW: u32 = 1;
pub const TIER_MEDIUM: u32 = 2;
pub const TIER_HIGH: u32 = 3;

/// Outcome: `PASS`=1, `FAIL`=2, `INCONCLUSIVE`=3 (0 is invalid).
pub const OUTCOME_PASS: u32 = 1;
pub const OUTCOME_FAIL: u32 = 2;
pub const OUTCOME_INCONCLUSIVE: u32 = 3;

/// Chain: `stellar-testnet`=1, `base-sepolia`=2, `solana-devnet`=3, `web2`=4.
pub const CHAIN_STELLAR_TESTNET: u32 = 1;
pub const CHAIN_BASE_SEPOLIA: u32 = 2;
pub const CHAIN_SOLANA_DEVNET: u32 = 3;
pub const CHAIN_WEB2: u32 = 4;

/// Party: `buyer`=1, `gateway`=2.
pub const PARTY_BUYER: u32 = 1;
pub const PARTY_GATEWAY: u32 = 2;

/// Phase: `Seeding`=1, `Bonding`=2, `Committing`=3, `Revealing`=4,
/// `Finalized`=5, `Cancelled`=6.
pub const PHASE_SEEDING: u32 = 1;
pub const PHASE_BONDING: u32 = 2;
pub const PHASE_COMMITTING: u32 = 3;
pub const PHASE_REVEALING: u32 = 4;
pub const PHASE_FINALIZED: u32 = 5;
pub const PHASE_CANCELLED: u32 = 6;

/// Committee size `(n, f)` for a tier, where `f = n_f(tier)` and the BFT
/// approval threshold is `t = 2f+1`. Returns `None` for invalid tier codes.
pub fn tier_n_f(tier: u32) -> Option<(u32, u32)> {
    match tier {
        TIER_LOW => Some((4, 1)),
        TIER_MEDIUM => Some((7, 2)),
        TIER_HIGH => Some((10, 3)),
        _ => None,
    }
}

/// BFT approval threshold `t = 2f+1` for a tier. Panics on invalid tiers
/// (callers validate tier codes first; an invalid tier is [`Error::InvalidTier`]).
pub fn threshold(tier: u32) -> u32 {
    let (_, f) = tier_n_f(tier).expect("invalid tier");
    2 * f + 1
}

// ---------------------------------------------------------------------------
// IF-2 types
// ---------------------------------------------------------------------------

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JobRef {
    pub chain: u32,
    pub contract: String,
    pub job_id: String,
}

/// G1 = x||y, G2 = x.c1||x.c0||y.c1||y.c0, each coordinate 32 bytes
/// big-endian (EIP-197 order). TBC(T1-H1) against soroban-examples/groth16_verifier.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Groth16Proof {
    pub a: BytesN<64>,
    pub b: BytesN<128>,
    pub c: BytesN<64>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Deadlines {
    pub seed: u32,
    pub bond: u32,
    pub commit: u32,
    pub reveal: u32,
    pub claim: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CaseView {
    pub case_id: u64,
    pub job_ref: JobRef,
    pub spec_hash: BytesN<32>,
    pub deliverable_hash: BytesN<32>,
    pub tier: u32,
    pub phase: u32,
    pub members: Vec<Address>,
    pub committee_root: BytesN<32>,
    pub deadlines: Deadlines,
    pub approve: u32,
    pub reject: u32,
    /// 0 until finalized.
    pub outcome: u32,
    pub bond: i128,
    pub fee: i128,
    /// Amount each winner claims (the claim proof's public `amount`); 0 until finalized.
    pub per_winner_payout: i128,
}

/// View returned by `EvaluatorRegistry::get_evaluator`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EvaluatorView {
    pub stake: i128,
    pub id_commit: BytesN<32>,
    pub family: Symbol,
    pub x25519_pk: BytesN<32>,
    pub endpoint: String,
    pub status: u32,
    pub strikes: u32,
}

// ---------------------------------------------------------------------------
// Shared error numbering (docs/interfaces.md, IF-2 errors)
// ---------------------------------------------------------------------------

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotAuthorized = 2,
    CaseNotFound = 3,
    WrongPhase = 4,
    DeadlinePassed = 5,
    DeadlineNotReached = 6,
    BadSeedReveal = 7,
    NotCommitteeMember = 8,
    AlreadyBonded = 9,
    NullifierUsed = 10,
    InvalidProof = 11,
    NonCanonicalField = 12,
    CommitmentMismatch = 13,
    InvalidVote = 14,
    NotWinner = 15,
    AlreadyClaimed = 16,
    InsufficientEligible = 17,
    FamilyCapUnsatisfiable = 18,
    InsufficientStake = 19,
    ExitPending = 20,
    InvalidTier = 21,
    /// The job already has a case (23 is used by StellarEscrow).
    DuplicateJob = 22,
}

#[cfg(any(test, feature = "testutils"))]
extern crate std;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tier_n_f_matches_frozen_table() {
        assert_eq!(tier_n_f(TIER_LOW), Some((4, 1)));
        assert_eq!(tier_n_f(TIER_MEDIUM), Some((7, 2)));
        assert_eq!(tier_n_f(TIER_HIGH), Some((10, 3)));
        assert_eq!(tier_n_f(0), None);
        assert_eq!(tier_n_f(4), None);
    }

    #[test]
    fn threshold_is_2f_plus_1_for_all_tiers() {
        assert_eq!(threshold(TIER_LOW), 3); // 2*1+1
        assert_eq!(threshold(TIER_MEDIUM), 5); // 2*2+1
        assert_eq!(threshold(TIER_HIGH), 7); // 2*3+1
    }

    #[test]
    fn enum_codes_match_frozen_interfaces() {
        assert_eq!((TIER_LOW, TIER_MEDIUM, TIER_HIGH), (1, 2, 3));
        assert_eq!(
            (OUTCOME_PASS, OUTCOME_FAIL, OUTCOME_INCONCLUSIVE),
            (1, 2, 3)
        );
        assert_eq!(
            (
                CHAIN_STELLAR_TESTNET,
                CHAIN_BASE_SEPOLIA,
                CHAIN_SOLANA_DEVNET,
                CHAIN_WEB2
            ),
            (1, 2, 3, 4)
        );
        assert_eq!((PARTY_BUYER, PARTY_GATEWAY), (1, 2));
        assert_eq!(
            (
                PHASE_SEEDING,
                PHASE_BONDING,
                PHASE_COMMITTING,
                PHASE_REVEALING,
                PHASE_FINALIZED,
                PHASE_CANCELLED
            ),
            (1, 2, 3, 4, 5, 6)
        );
    }

    #[test]
    fn error_codes_are_1_to_21_in_order() {
        assert_eq!(Error::AlreadyInitialized as u32, 1);
        assert_eq!(Error::NotAuthorized as u32, 2);
        assert_eq!(Error::CaseNotFound as u32, 3);
        assert_eq!(Error::WrongPhase as u32, 4);
        assert_eq!(Error::DeadlinePassed as u32, 5);
        assert_eq!(Error::DeadlineNotReached as u32, 6);
        assert_eq!(Error::BadSeedReveal as u32, 7);
        assert_eq!(Error::NotCommitteeMember as u32, 8);
        assert_eq!(Error::AlreadyBonded as u32, 9);
        assert_eq!(Error::NullifierUsed as u32, 10);
        assert_eq!(Error::InvalidProof as u32, 11);
        assert_eq!(Error::NonCanonicalField as u32, 12);
        assert_eq!(Error::CommitmentMismatch as u32, 13);
        assert_eq!(Error::InvalidVote as u32, 14);
        assert_eq!(Error::NotWinner as u32, 15);
        assert_eq!(Error::AlreadyClaimed as u32, 16);
        assert_eq!(Error::InsufficientEligible as u32, 17);
        assert_eq!(Error::FamilyCapUnsatisfiable as u32, 18);
        assert_eq!(Error::InsufficientStake as u32, 19);
        assert_eq!(Error::ExitPending as u32, 20);
        assert_eq!(Error::InvalidTier as u32, 21);
    }
}
