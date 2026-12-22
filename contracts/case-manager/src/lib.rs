#![no_std]
//! CaseManager contract (IF-2, docs/interfaces.md) — full flow:
//! open_case → seed commit/reveal → deterministic sortition (IF-3) →
//! bonds with refuser replacement → ZK ballots (commit/reveal, the
//! Groth16 proof IS the auth: ballots are submitted via relayers) →
//! finalize (case_core::settle) → private-payout claims → sweep.
//!
//! Determinism (IF-3 "Sortition"): the candidate pool is snapshotted from
//! the registry at the first draw (registry order, active, stake ≥
//! min_stake) and stored on the case, so anyone can recompute the draw.
//! Draw `i`: `r_i = Poseidon(seed, i)`; `ticket = r_i mod
//! total_stake_of_remaining`; walk the remaining pool in registry order
//! subtracting stakes; remove the pick and repeat. The draw order is the
//! candidate ranking passed to `case_core::select_with_cap`, which skips
//! family-cap violations. Bond refusers are replaced by continuing the
//! same draw sequence (next `i`).
//!
//! The seed mixes `env.prng()` with the two committed salts (never used
//! alone — validators can bias it): `seed = Poseidon(fr(buyer_salt),
//! fr(gateway_salt), fr(prng_u256))` with `fr(x)` = 32 bytes with the top
//! 3 bits cleared (always < r).
//!
//! Ballots (IF-2 / IF-3): the ballot circuit proves knowledge of `sk` for
//! `id_commit = Poseidon(sk)` inside `committee_root`, and
//! `nullifier = Poseidon(sk, case_id)`, `vote_commit =
//! Poseidon(vote, salt, nullifier)`. Nullifiers are one-shot per case
//! (persistent key), so the proof is the auth and no `require_auth` is
//! needed. Reveals check `Poseidon(vote, salt, nullifier)` against the
//! stored commit. Finalize tallies votes in **nullifier commit order**
//! with `None` padding (privacy: slots never map to members) and settles
//! via `case_core::settle` (fee_evaluators = full fee; protocol cut 0 for
//! the MVP). Winner payouts stay IN the contract as recorded
//! `PayoutNote`s — T3 adds the private withdrawal path against those
//! notes; there is no direct winner transfer here.
//!
//! Extra read-only views beyond IF-2: `get_seed` (recomputation/testing
//! support for the frozen sortition), `get_next_case_id`,
//! `get_winners` and `get_payout_notes` (T3 withdrawal path input).
//!
//! # Known limits (H2a)
//!
//! - Salt-reveal grindability: the party that reveals the SECOND salt
//!   chooses the ledger it submits in, and `env.prng()` is fresh per
//!   invocation, so that party can grind the seed a little (each attempt
//!   at the reveal draws a new `prng` term). The window is bounded by the
//!   seed deadline (+24 ledgers from opening): once it passes, revealing
//!   forfeits — the case is cancelled by `cancel_if_seed_expired` and the
//!   withheld salt is worthless.
//! - Web2 jobs: both salts are supplied by the gateway (the buyer is
//!   offline), so the gateway effectively controls the seed. This is
//!   trusted for the demo (stated in the README); Phase 2 replaces the
//!   gateway salt with a drand beacon.
//!
//! Storage layout: instance storage is loaded on every call and
//! size-capped, so it holds ONLY configuration (admin, registry, verifier,
//! fee token, gateway, escrow, treasury, bond amount, next_case_id). Case
//! state lives in persistent storage under `DataKey::Case(id)`. Instance
//! (+ code) TTLs are extended to ~30 days whenever they fall below ~7
//! days, so the contract survives testnet state archival between demo
//! calls. Per-case records keep only ~7 days: rent dominates their fees.

extern crate alloc;

use alloc::vec::Vec as RVec;

use evalnet_case_core::{select_with_cap, settle, CoreError, DeadlineConfig, Phase, Tier};
use evalnet_shared::{
    CaseView, Deadlines, Error, EvaluatorView, Groth16Proof, JobRef, PARTY_BUYER, PARTY_GATEWAY,
};
use soroban_poseidon::poseidon_hash;
use soroban_sdk::{
    contract, contractclient, contractevent, contractimpl, contracttype, crypto::bn254::Bn254Fr,
    vec, Address, Bytes, BytesN, Env, IntoVal, Symbol, TryFromVal, Val, Vec, U256,
};

/// Instance (+ code) TTL policy (5 s ledgers): extend to ~30 days whenever
/// the remaining TTL falls below ~7 days. Threshold must be <= extend-to
/// (host rule).
const TTL_THRESHOLD_LEDGERS: u32 = 120_960;
const TTL_EXTEND_TO_LEDGERS: u32 = 518_400;

/// Per-case records: a case lives about one day (claim window 17,280
/// ledgers), and rent is over 99% of the fee of every call that creates a
/// record. ~7 days is the network's minimum for a new persistent entry, so
/// a fresh record pays no extension; one that drops below ~2 days is
/// extended back to ~7. An archived persistent entry can be restored, so a
/// late `finalize` or `sweep_unclaimed` never loses funds.
const CASE_TTL_THRESHOLD_LEDGERS: u32 = 34_560;
const CASE_TTL_EXTEND_TO_LEDGERS: u32 = 120_960;

/// Busy-counter deltas passed to the registry (same values as the
/// registry crate's constants; duplicated here because the contract does
/// not link the callee contract crates — see the client traits below).
pub const BUSY_INCREMENT: i32 = 1;
pub const BUSY_DECREMENT: i32 = -1;

// ---------------------------------------------------------------------------
// Cross-contract clients (IF-2)
// ---------------------------------------------------------------------------
//
// Generated from these local trait declarations instead of from the callee
// contract crates: the registry and verifier are `#[contract]` crates whose
// `#[contractimpl]` exports are `#[no_mangle]` — linking them into the
// case-manager cdylib would export their code (and collide on
// `__constructor`) in the case-manager wasm. The signatures match the IF-2
// exports exactly; tests register the real callee contracts and the
// generated clients invoke them cross-contract by name.
#[contractclient(name = "EvaluatorRegistryClient")]
pub trait RegistryClientInterface {
    fn eligible(env: Env) -> Vec<Address>;
    fn get_evaluator(env: Env, operator: Address) -> EvaluatorView;
    fn set_busy(env: Env, operator: Address, delta: i32) -> Result<(), Error>;
}

#[contractclient(name = "Groth16VerifierClient")]
pub trait VerifierClientInterface {
    fn verify(
        env: Env,
        circuit: u32,
        proof: Groth16Proof,
        public_inputs: Vec<BytesN<32>>,
    ) -> Result<bool, Error>;
}

/// IF-2 events (topics → data).
#[contractevent(topics = ["case", "opened"], data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CaseOpened {
    pub case_id: u64,
    pub job_ref: JobRef,
    pub tier: u32,
}

#[contractevent(topics = ["case", "selected"], data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CaseSelected {
    pub case_id: u64,
    pub members: Vec<Address>,
    pub committee_root: BytesN<32>,
}

#[contractevent(topics = ["case", "bonded"], data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CaseBonded {
    pub case_id: u64,
    pub operator: Address,
}

#[contractevent(topics = ["case", "cancelled"], data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CaseCancelled {
    pub case_id: u64,
    pub reason: u32,
}

#[contractevent(topics = ["ballot", "committed"], data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BallotCommitted {
    pub case_id: u64,
    pub nullifier: BytesN<32>,
}

#[contractevent(topics = ["ballot", "revealed"], data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BallotRevealed {
    pub case_id: u64,
    pub nullifier: BytesN<32>,
    pub vote: u32,
}

#[contractevent(topics = ["case", "verdict"], data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CaseVerdict {
    pub case_id: u64,
    pub outcome: u32,
    pub approve: u32,
    pub reject: u32,
    pub abstain: u32,
}

#[contractevent(topics = ["case", "claimed"], data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CaseClaimed {
    pub case_id: u64,
    pub nullifier: BytesN<32>,
}

/// `("case","cancelled")` reason: seed deadline passed with a salt
/// withheld (IF-2 withholding rule).
pub const REASON_SEED_EXPIRED: u32 = 1;

/// One sortition candidate, snapshotted from the registry. `family` is a
/// first-seen-order code over the pool snapshot (equality-preserving; the
/// cap rule only compares families for equality).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Candidate {
    pub addr: Address,
    pub stake: i128,
    pub family: u32,
    pub id_commit: BytesN<32>,
}

/// Full on-ledger case state (IF-2 `CaseView` plus H2 machinery).
#[contracttype]
#[derive(Clone)]
pub struct CaseData {
    pub case_id: u64,
    pub job_ref: JobRef,
    pub spec_hash: BytesN<32>,
    pub deliverable_hash: BytesN<32>,
    pub tier: u32,
    /// §0 Phase code.
    pub phase: u32,
    pub fee: i128,
    /// The `open_case` caller (gateway or escrow); refunded on cancel.
    pub payer: Address,
    pub buyer_seed_commit: BytesN<32>,
    pub gateway_seed_commit: BytesN<32>,
    pub buyer_salt: Option<BytesN<32>>,
    pub gateway_salt: Option<BytesN<32>>,
    pub deadlines: Deadlines,
    /// Poseidon(fr(buyer_salt), fr(gateway_salt), fr(prng)); zero until
    /// both salts are in.
    pub seed: BytesN<32>,
    /// Current committee in selection order.
    pub committee: Vec<Candidate>,
    /// Members that posted the bond (subset of `committee`).
    pub bonded: Vec<Address>,
    /// Remaining draw pool (registry-order snapshot minus drawn picks).
    pub pool: Vec<Candidate>,
    /// Draws consumed so far — the sortition cursor `i` (IF-3).
    pub cursor: u32,
    /// Depth-4 Poseidon Merkle root over the members' `id_commit`s.
    pub committee_root: BytesN<32>,
    /// Nullifiers of committed ballots in commit (insertion) order —
    /// the vote tally order at finalize (privacy: slots never map to
    /// members; the per-nullifier vote lives in `DataKey::Ballot`).
    pub commits: Vec<BytesN<32>>,
    pub revealed_count: u32,
    /// Revealed approve votes (vote == 1).
    pub approve: u32,
    /// Revealed reject votes (vote == 0).
    pub reject: u32,
    /// IF-2 `CaseView.outcome`: 0 until finalized.
    pub outcome: u32,
    /// What each winner claims (bond + fee_share); set at finalize.
    pub per_winner_payout: i128,
}

/// One committed ballot, keyed by `(case_id, nullifier)` in persistent
/// storage. Presence of the key = the nullifier is used for this case.
/// `vote` is `Some` once the ballot is revealed.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BallotRecord {
    /// `Poseidon(vote, salt, nullifier)` committed blind.
    pub vote_commit: BytesN<32>,
    pub vote: Option<u32>,
}

/// A recorded winner payout note (IF-2 claim). Funds stay in the
/// contract; T3 adds the private withdrawal path against these notes —
/// there is NO direct transfer to the claimant here.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayoutNote {
    pub case_id: u64,
    pub note_commit: BytesN<32>,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    // Config: instance storage only.
    Admin,
    Registry,
    Verifier,
    FeeToken,
    Gateway,
    Escrow,
    Treasury,
    BondAmount,
    NextCaseId,
    // Per-item data: persistent storage.
    Case(u64),
    /// `(case_id, nullifier)` → `BallotRecord`. Presence = nullifier used.
    Ballot(u64, BytesN<32>),
    /// Winning nullifiers (revealed votes matching the outcome; all
    /// revealed on INCONCLUSIVE), in reveal order.
    Winners(u64),
    /// `(case_id, nullifier)` → already claimed (one claim per winner).
    Claimed(u64, BytesN<32>),
    /// Recorded `PayoutNote`s in claim order; funds stay in the contract
    /// until the T3 private withdrawal path consumes them.
    PayoutNotes(u64),
    /// Unclaimed winner amounts already swept to the treasury.
    Swept(u64),
}

#[contract]
pub struct CaseManager;

#[contractimpl]
impl CaseManager {
    #[allow(clippy::too_many_arguments)]
    pub fn __constructor(
        e: Env,
        admin: Address,
        registry: Address,
        verifier: Address,
        fee_token: Address,
        gateway: Address,
        escrow: Address,
        treasury: Address,
        bond_amount: i128,
    ) {
        admin.require_auth();
        assert!(bond_amount > 0, "bond_amount must be positive");
        cfg_set(&e, &DataKey::Admin, &admin);
        cfg_set(&e, &DataKey::Registry, &registry);
        cfg_set(&e, &DataKey::Verifier, &verifier);
        cfg_set(&e, &DataKey::FeeToken, &fee_token);
        cfg_set(&e, &DataKey::Gateway, &gateway);
        cfg_set(&e, &DataKey::Escrow, &escrow);
        cfg_set(&e, &DataKey::Treasury, &treasury);
        cfg_set(&e, &DataKey::BondAmount, &bond_amount);
        // Number cases from the deployment ledger, not from 0: a nullifier is
        // Poseidon(sk, case_id), so a reused id would let an old ballot proof
        // be replayed into a new deployment that draws the same committee.
        cfg_set(&e, &DataKey::NextCaseId, &u64::from(e.ledger().sequence()));
        extend_instance_ttl(&e);
    }

    /// IF-2 `open_case`. `caller` must be the configured gateway or
    /// escrow; the fee is transferred from the caller into the contract.
    /// Deadlines are cumulated from the opening ledger with the per-tier
    /// defaults (case_core `DeadlineConfig::for_tier`).
    #[allow(clippy::too_many_arguments)]
    pub fn open_case(
        e: Env,
        caller: Address,
        job_ref: JobRef,
        spec_hash: BytesN<32>,
        deliverable_hash: BytesN<32>,
        tier: u32,
        fee: i128,
        buyer_seed_commit: BytesN<32>,
        gateway_seed_commit: BytesN<32>,
    ) -> Result<u64, Error> {
        caller.require_auth();
        extend_instance_ttl(&e);
        let gateway: Address = cfg_get(&e, &DataKey::Gateway).unwrap();
        let escrow: Address = cfg_get(&e, &DataKey::Escrow).unwrap();
        if caller != gateway && caller != escrow {
            return Err(Error::NotAuthorized);
        }
        let tier = tier_of(tier)?;
        assert!(fee > 0, "fee must be positive");
        fee_token(&e).transfer(&caller, e.current_contract_address(), &fee);

        let case_id: u64 = cfg_get(&e, &DataKey::NextCaseId).unwrap();
        cfg_set(
            &e,
            &DataKey::NextCaseId,
            &case_id.checked_add(1).expect("case_id overflow"),
        );
        let deadlines = DeadlineConfig::for_tier(tier).absolute(e.ledger().sequence());
        let case = CaseData {
            case_id,
            job_ref,
            spec_hash,
            deliverable_hash,
            tier: tier.code(),
            phase: Phase::Seeding.code(),
            fee,
            payer: caller,
            buyer_seed_commit,
            gateway_seed_commit,
            buyer_salt: None,
            gateway_salt: None,
            deadlines: Deadlines {
                seed: deadlines.seed,
                bond: deadlines.bond,
                commit: deadlines.commit,
                reveal: deadlines.reveal,
                claim: deadlines.claim,
            },
            seed: BytesN::from_array(&e, &[0u8; 32]),
            committee: Vec::new(&e),
            bonded: Vec::new(&e),
            pool: Vec::new(&e),
            cursor: 0,
            committee_root: BytesN::from_array(&e, &[0u8; 32]),
            commits: Vec::new(&e),
            revealed_count: 0,
            approve: 0,
            reject: 0,
            outcome: 0,
            per_winner_payout: 0,
        };
        data_set(&e, &DataKey::Case(case_id), &case);
        extend_data_ttl(&e, &DataKey::Case(case_id));
        CaseOpened {
            case_id,
            job_ref: case.job_ref.clone(),
            tier: case.tier,
        }
        .publish(&e);
        Ok(case_id)
    }

    /// IF-2 `reveal_seed`: `commit = sha256(salt)`; when both salts are
    /// in, the seed is computed and the committee drawn (Bonding starts).
    /// Re-revealing the same salt is an idempotent no-op (any salt
    /// matching the stored commit is necessarily the original).
    pub fn reveal_seed(e: Env, case_id: u64, party: u32, salt: BytesN<32>) -> Result<(), Error> {
        extend_instance_ttl(&e);
        let mut case = get_case(&e, case_id)?;
        extend_data_ttl(&e, &DataKey::Case(case_id));
        let tier = tier_of(case.tier)?;
        if case.phase != Phase::Seeding.code() {
            return Err(Error::WrongPhase);
        }
        if e.ledger().sequence() > case.deadlines.seed {
            return Err(Error::DeadlinePassed);
        }
        let digest = e
            .crypto()
            .sha256(&Bytes::from_array(&e, &salt.to_array()))
            .to_array();
        match party {
            PARTY_BUYER => {
                if digest != case.buyer_seed_commit.to_array() {
                    return Err(Error::BadSeedReveal);
                }
                case.buyer_salt = Some(salt);
            }
            PARTY_GATEWAY => {
                if digest != case.gateway_seed_commit.to_array() {
                    return Err(Error::BadSeedReveal);
                }
                case.gateway_salt = Some(salt);
            }
            _ => return Err(Error::NotAuthorized),
        }

        if let (Some(buyer_salt), Some(gateway_salt)) =
            (case.buyer_salt.clone(), case.gateway_salt.clone())
        {
            // seed = Poseidon(fr(buyer_salt), fr(gateway_salt), fr(prng))
            let prng: BytesN<32> = e.prng().gen();
            case.seed = poseidon3(
                &e,
                &fr(&buyer_salt.to_array()),
                &fr(&gateway_salt.to_array()),
                &fr(&prng.to_array()),
            );

            // Snapshot the eligible pool in registry order (IF-3 input);
            // frozen for the whole case so the draw stays recomputable.
            let registry = registry_client(&e);
            let eligible = registry.eligible();
            let mut families = Vec::<Symbol>::new(&e);
            let mut pool = Vec::<Candidate>::new(&e);
            for k in 0..eligible.len() {
                let operator = eligible.get_unchecked(k);
                let evaluator = registry.get_evaluator(&operator);
                let family = match families.iter().position(|f| f == evaluator.family) {
                    Some(code) => code as u32 + 1,
                    None => {
                        families.push_back(evaluator.family.clone());
                        families.len()
                    }
                };
                pool.push_back(Candidate {
                    addr: operator,
                    stake: evaluator.stake,
                    family,
                    id_commit: evaluator.id_commit,
                });
            }
            case.pool = pool;
            case.cursor = 0;
            let members = draw_until_selected(&e, &mut case, tier, &Vec::new(&e))?;
            case.committee = members.clone();
            case.bonded = Vec::new(&e);

            let mut commits = Vec::<BytesN<32>>::new(&e);
            for cand in members.iter() {
                registry.set_busy(&cand.addr, &BUSY_INCREMENT);
                commits.push_back(cand.id_commit.clone());
            }
            case.committee_root = merkle_root(&e, &commits);
            case.phase = Phase::Bonding.code();

            let mut addrs = Vec::<Address>::new(&e);
            for cand in members.iter() {
                addrs.push_back(cand.addr.clone());
            }
            let root = case.committee_root.clone();
            CaseSelected {
                case_id,
                members: addrs,
                committee_root: root,
            }
            .publish(&e);
        }
        data_set(&e, &DataKey::Case(case_id), &case);
        extend_data_ttl(&e, &DataKey::Case(case_id));
        Ok(())
    }

    /// IF-2 withholding rule: if the seed deadline passed with a salt
    /// missing, cancel the case and refund the fee to the `open_case`
    /// caller. Anyone may call it; returns whether the case cancelled.
    pub fn cancel_if_seed_expired(e: Env, case_id: u64) -> Result<bool, Error> {
        extend_instance_ttl(&e);
        let mut case = get_case(&e, case_id)?;
        extend_data_ttl(&e, &DataKey::Case(case_id));
        if case.phase != Phase::Seeding.code() {
            return Err(Error::WrongPhase);
        }
        if e.ledger().sequence() <= case.deadlines.seed {
            return Ok(false);
        }
        case.phase = Phase::Cancelled.code();
        let fee = case.fee;
        let payer = case.payer.clone();
        fee_token(&e).transfer(&e.current_contract_address(), &payer, &fee);
        data_set(&e, &DataKey::Case(case_id), &case);
        extend_data_ttl(&e, &DataKey::Case(case_id));
        CaseCancelled {
            case_id,
            reason: REASON_SEED_EXPIRED,
        }
        .publish(&e);
        Ok(true)
    }

    /// IF-2 `post_bond`: a committee member posts `bond_amount`. When the
    /// last member bonds, the case moves to Committing and the
    /// committee_root becomes final.
    pub fn post_bond(e: Env, case_id: u64, operator: Address) -> Result<(), Error> {
        operator.require_auth();
        extend_instance_ttl(&e);
        let mut case = get_case(&e, case_id)?;
        extend_data_ttl(&e, &DataKey::Case(case_id));
        if case.phase != Phase::Bonding.code() {
            return Err(Error::WrongPhase);
        }
        if !case.committee.iter().any(|c| c.addr == operator) {
            return Err(Error::NotCommitteeMember);
        }
        if e.ledger().sequence() > case.deadlines.bond {
            return Err(Error::DeadlinePassed);
        }
        if case.bonded.contains(&operator) {
            return Err(Error::AlreadyBonded);
        }
        let bond: i128 = cfg_get(&e, &DataKey::BondAmount).unwrap();
        fee_token(&e).transfer(&operator, e.current_contract_address(), &bond);
        case.bonded.push_back(operator.clone());
        if case.bonded.len() == case.committee.len() {
            case.phase = Phase::Committing.code();
        }
        data_set(&e, &DataKey::Case(case_id), &case);
        extend_data_ttl(&e, &DataKey::Case(case_id));
        CaseBonded { case_id, operator }.publish(&e);
        Ok(())
    }

    /// After the bond deadline, replace unbonded members by continuing
    /// the draw (next `i`, cap still enforced); replacements get a fresh
    /// bond window of the same length and downstream deadlines shift
    /// accordingly. If no replacement is possible, the case proceeds with
    /// the bonded members only (reduced n). Emits ("case","selected")
    /// again whenever members change; the root is final once the case
    /// enters Committing.
    pub fn close_bonding(e: Env, case_id: u64) -> Result<(), Error> {
        extend_instance_ttl(&e);
        let mut case = get_case(&e, case_id)?;
        extend_data_ttl(&e, &DataKey::Case(case_id));
        let tier = tier_of(case.tier)?;
        if case.phase != Phase::Bonding.code() {
            return Err(Error::WrongPhase);
        }
        let now = e.ledger().sequence();
        if now <= case.deadlines.bond {
            return Err(Error::DeadlineNotReached);
        }
        let registry = registry_client(&e);

        let mut bonded: Vec<Candidate> = Vec::new(&e);
        let mut unbonded: Vec<Candidate> = Vec::new(&e);
        for cand in case.committee.iter() {
            if case.bonded.contains(&cand.addr) {
                bonded.push_back(cand);
            } else {
                unbonded.push_back(cand);
            }
        }
        if unbonded.is_empty() {
            // All bonded (post_bond normally flips the phase already).
            case.phase = Phase::Committing.code();
            data_set(&e, &DataKey::Case(case_id), &case);
            extend_data_ttl(&e, &DataKey::Case(case_id));
            return Ok(());
        }

        match draw_until_selected(&e, &mut case, tier, &bonded) {
            Ok(new_committee) => {
                for cand in unbonded.iter() {
                    registry.set_busy(&cand.addr, &BUSY_DECREMENT);
                }
                for cand in new_committee.iter() {
                    if !bonded.iter().any(|b| b.addr == cand.addr) {
                        registry.set_busy(&cand.addr, &BUSY_INCREMENT);
                    }
                }
                case.committee = new_committee;
                let mut bonded_addrs = Vec::<Address>::new(&e);
                for b in bonded.iter() {
                    bonded_addrs.push_back(b.addr.clone());
                }
                case.bonded = bonded_addrs;
                // Fresh bond window of the same length; each subsequent
                // deadline shifts with it (each is relative to the end of
                // the previous phase).
                let cfg = DeadlineConfig::for_tier(tier);
                let bond = now.checked_add(cfg.bond).expect("bond deadline overflow");
                let commit = bond
                    .checked_add(cfg.commit)
                    .expect("commit deadline overflow");
                let reveal = commit
                    .checked_add(cfg.reveal)
                    .expect("reveal deadline overflow");
                let claim = reveal
                    .checked_add(cfg.claim)
                    .expect("claim deadline overflow");
                case.deadlines = Deadlines {
                    seed: case.deadlines.seed,
                    bond,
                    commit,
                    reveal,
                    claim,
                };
            }
            Err(err) => {
                // Draw exhausted without a full committee: proceed with the
                // bonded members only (case_core handles the reduced n →
                // INCONCLUSIVE risk at finalize).
                debug_assert!(matches!(
                    err,
                    Error::InsufficientEligible | Error::FamilyCapUnsatisfiable
                ));
                for cand in unbonded.iter() {
                    registry.set_busy(&cand.addr, &BUSY_DECREMENT);
                }
                case.committee = bonded.clone();
                let mut bonded_addrs = Vec::<Address>::new(&e);
                for b in bonded.iter() {
                    bonded_addrs.push_back(b.addr.clone());
                }
                case.bonded = bonded_addrs;
                case.phase = Phase::Committing.code();
            }
        }

        let mut commits = Vec::<BytesN<32>>::new(&e);
        let mut addrs = Vec::<Address>::new(&e);
        for cand in case.committee.iter() {
            commits.push_back(cand.id_commit.clone());
            addrs.push_back(cand.addr.clone());
        }
        case.committee_root = merkle_root(&e, &commits);
        data_set(&e, &DataKey::Case(case_id), &case);
        extend_data_ttl(&e, &DataKey::Case(case_id));
        CaseSelected {
            case_id,
            members: addrs,
            committee_root: case.committee_root,
        }
        .publish(&e);
        Ok(())
    }

    /// IF-2 `commit_ballot`. NO auth — the Groth16 ballot proof is the
    /// auth (ballots are submitted via relayers). Phase must be
    /// Committing and the commit deadline must not have passed. All
    /// proof public inputs must be canonical (< r). The nullifier must
    /// be unused for this case. Verifies the ballot circuit (1) over
    /// `[fr(case_id), committee_root, nullifier, vote_commit]`.
    ///
    /// Ballot count is inherently ≤ n: the circuit binds
    /// `nullifier = Poseidon(sk, case_id)`, so each committee member can
    /// produce exactly one nullifier per case, and the persistent
    /// nullifier key rejects duplicates; the explicit count guard below
    /// documents/enforces the bound anyway.
    pub fn commit_ballot(
        e: Env,
        case_id: u64,
        nullifier: BytesN<32>,
        vote_commit: BytesN<32>,
        proof: Groth16Proof,
    ) -> Result<(), Error> {
        extend_instance_ttl(&e);
        let mut case = get_case(&e, case_id)?;
        extend_data_ttl(&e, &DataKey::Case(case_id));
        if case.phase != Phase::Committing.code() {
            return Err(Error::WrongPhase);
        }
        if e.ledger().sequence() > case.deadlines.commit {
            return Err(Error::DeadlinePassed);
        }
        if !is_canonical(&nullifier) || !is_canonical(&vote_commit) {
            return Err(Error::NonCanonicalField);
        }
        let ballot_key = DataKey::Ballot(case_id, nullifier.clone());
        if data_get::<BallotRecord>(&e, &ballot_key).is_some() {
            return Err(Error::NullifierUsed);
        }
        if case.commits.len() >= case.committee.len() {
            return Err(Error::NullifierUsed);
        }

        verify_proof(
            &e,
            CIRCUIT_BALLOT,
            &proof,
            &[
                fr_u64(&e, case_id),
                case.committee_root.clone(),
                nullifier.clone(),
                vote_commit.clone(),
            ],
        )?;

        case.commits.push_back(nullifier.clone());
        data_set(
            &e,
            &ballot_key,
            &BallotRecord {
                vote_commit,
                vote: None,
            },
        );
        extend_data_ttl(&e, &ballot_key);
        // Every bonded member committed → the reveal window opens now.
        if case.commits.len() == case.committee.len() {
            case.phase = Phase::Revealing.code();
        }
        data_set(&e, &DataKey::Case(case_id), &case);
        extend_data_ttl(&e, &DataKey::Case(case_id));
        BallotCommitted { case_id, nullifier }.publish(&e);
        Ok(())
    }

    /// IF-2 `reveal_ballot`. NO auth — possession of `(vote, salt)`
    /// matching the stored `vote_commit` is the auth. The reveal window
    /// opens when every bonded member committed (set by `commit_ballot`)
    /// or at the commit deadline at the latest (synced here).
    pub fn reveal_ballot(
        e: Env,
        case_id: u64,
        nullifier: BytesN<32>,
        vote: u32,
        salt: BytesN<32>,
    ) -> Result<(), Error> {
        extend_instance_ttl(&e);
        let mut case = get_case(&e, case_id)?;
        extend_data_ttl(&e, &DataKey::Case(case_id));
        let now = e.ledger().sequence();
        // Commit deadline passed → the reveal window opens even if some
        // members never committed (their bonds forfeit at finalize).
        if case.phase == Phase::Committing.code() && now > case.deadlines.commit {
            case.phase = Phase::Revealing.code();
        }
        if case.phase != Phase::Revealing.code() {
            return Err(Error::WrongPhase);
        }
        if now > case.deadlines.reveal {
            return Err(Error::DeadlinePassed);
        }
        if vote > 1 {
            return Err(Error::InvalidVote);
        }
        if !is_canonical(&salt) {
            return Err(Error::NonCanonicalField);
        }
        let ballot_key = DataKey::Ballot(case_id, nullifier.clone());
        let mut record: BallotRecord =
            data_get(&e, &ballot_key).ok_or(Error::NotCommitteeMember)?;
        if record.vote.is_some() {
            return Err(Error::NullifierUsed);
        }
        // vote_commit = Poseidon(vote, salt, nullifier) — raw field
        // elements (vote is 0/1; salt and nullifier canonical-checked).
        let mut vote_bytes = [0u8; 32];
        vote_bytes[31] = vote as u8;
        let commit = poseidon3(&e, &vote_bytes, &salt.to_array(), &nullifier.to_array());
        if commit != record.vote_commit {
            return Err(Error::CommitmentMismatch);
        }

        record.vote = Some(vote);
        data_set(&e, &ballot_key, &record);
        case.revealed_count += 1;
        if vote == 1 {
            case.approve += 1;
        } else {
            case.reject += 1;
        }
        data_set(&e, &DataKey::Case(case_id), &case);
        extend_data_ttl(&e, &DataKey::Case(case_id));
        BallotRevealed {
            case_id,
            nullifier,
            vote,
        }
        .publish(&e);
        Ok(())
    }

    /// IF-2 `finalize` → the outcome code. Anyone may call it once either
    /// the reveal deadline has passed or every bonded member revealed.
    /// Votes are tallied in nullifier commit order with `None` padding
    /// (privacy: never per member); settlement goes through
    /// `case_core::settle` (fee_evaluators = full fee, protocol cut 0).
    /// The treasury share is transferred out; winner payouts stay in the
    /// contract as claimable notes. Releases every committee member's
    /// busy counter. On INCONCLUSIVE every revealed member wins.
    pub fn finalize(e: Env, case_id: u64) -> Result<u32, Error> {
        extend_instance_ttl(&e);
        let mut case = get_case(&e, case_id)?;
        extend_data_ttl(&e, &DataKey::Case(case_id));
        let now = e.ledger().sequence();
        if case.phase == Phase::Committing.code() && now > case.deadlines.commit {
            case.phase = Phase::Revealing.code();
        }
        if case.phase != Phase::Committing.code() && case.phase != Phase::Revealing.code() {
            return Err(Error::WrongPhase);
        }
        let all_revealed = case.revealed_count == case.committee.len();
        if !all_revealed && now <= case.deadlines.reveal {
            return Err(Error::DeadlineNotReached);
        }

        let tier = tier_of(case.tier)?;
        let bond: i128 = cfg_get(&e, &DataKey::BondAmount).unwrap();
        // Revealed votes in nullifier commit order, then None padding to
        // one entry per BONDED member slot (slots never map to members).
        let bonded_len = case.committee.len() as usize;
        let mut votes: RVec<Option<u32>> = RVec::new();
        for k in 0..case.commits.len() {
            let nullifier = case.commits.get_unchecked(k);
            let record: BallotRecord =
                data_get(&e, &DataKey::Ballot(case_id, nullifier)).expect("commit record missing");
            if let Some(vote) = record.vote {
                votes.push(Some(vote));
            }
        }
        while votes.len() < bonded_len {
            votes.push(None);
        }
        // case_core's frozen API requires tier.n() entries. Vacant seats
        // (possible after bond refusals exhaust the pool) are None for the
        // tally, but their never-collected bonds are subtracted from the
        // treasury amount below to preserve conservation.
        let mut core_votes = votes.clone();
        while core_votes.len() < tier.n() as usize {
            core_votes.push(None);
        }
        let mut settlement = settle(tier, bond, case.fee, &core_votes).map_err(map_core)?;
        let vacant_bonds = ((tier.n() as usize - bonded_len) as i128)
            .checked_mul(bond)
            .expect("vacant bond adjustment overflow");
        settlement.treasury = settlement
            .treasury
            .checked_sub(vacant_bonds)
            .expect("vacant bond adjustment underflow");

        // Treasury share out (forfeited bonds + fee remainder); winner
        // payouts stay in the contract as notes.
        if settlement.treasury > 0 {
            let treasury: Address = cfg_get(&e, &DataKey::Treasury).unwrap();
            fee_token(&e).transfer(
                &e.current_contract_address(),
                &treasury,
                &settlement.treasury,
            );
        }

        // Winning nullifiers: revealed members whose vote matched the
        // outcome (every revealed member on INCONCLUSIVE), in reveal
        // order. `settlement.winners` indexes the revealed-votes vector.
        let mut revealed_nullifiers: RVec<BytesN<32>> = RVec::new();
        for k in 0..case.commits.len() {
            let nullifier = case.commits.get_unchecked(k);
            let record: BallotRecord = data_get(&e, &DataKey::Ballot(case_id, nullifier.clone()))
                .expect("commit record missing");
            if record.vote.is_some() {
                revealed_nullifiers.push(nullifier.clone());
            }
        }
        let mut winners = Vec::<BytesN<32>>::new(&e);
        for idx in settlement.winners.iter().copied() {
            winners.push_back(revealed_nullifiers[idx].clone());
        }
        data_set(&e, &DataKey::Winners(case_id), &winners);
        extend_data_ttl(&e, &DataKey::Winners(case_id));

        case.per_winner_payout = settlement.per_winner_payout;
        case.outcome = settlement.outcome.code();
        case.phase = Phase::Finalized.code();
        data_set(&e, &DataKey::Case(case_id), &case);
        extend_data_ttl(&e, &DataKey::Case(case_id));

        // The case is done for every member: release the busy counters.
        let registry = registry_client(&e);
        for cand in case.committee.iter() {
            registry.set_busy(&cand.addr, &BUSY_DECREMENT);
        }

        let abstain = case
            .committee
            .len()
            .saturating_sub(case.approve)
            .saturating_sub(case.reject);
        CaseVerdict {
            case_id,
            outcome: case.outcome,
            approve: case.approve,
            reject: case.reject,
            abstain,
        }
        .publish(&e);
        Ok(case.outcome)
    }

    /// IF-2 `claim`. NO auth — the claim circuit proof over
    /// `[fr(case_id), nullifier, note_commit, fr(per_winner_payout)]` is
    /// the auth (a relayer cannot redirect the note). Records a
    /// `PayoutNote`; funds STAY in the contract (T3 adds the private
    /// withdrawal path — there is no direct transfer here).
    pub fn claim(
        e: Env,
        case_id: u64,
        nullifier: BytesN<32>,
        note_commit: BytesN<32>,
        proof: Groth16Proof,
    ) -> Result<(), Error> {
        extend_instance_ttl(&e);
        let case = get_case(&e, case_id)?;
        extend_data_ttl(&e, &DataKey::Case(case_id));
        if case.phase != Phase::Finalized.code() {
            return Err(Error::WrongPhase);
        }
        if e.ledger().sequence() > case.deadlines.claim {
            return Err(Error::DeadlinePassed);
        }
        if !is_canonical(&note_commit) {
            return Err(Error::NonCanonicalField);
        }
        let winners = data_get::<Vec<BytesN<32>>>(&e, &DataKey::Winners(case_id))
            .unwrap_or_else(|| Vec::new(&e));
        if !winners.contains(&nullifier) {
            return Err(Error::NotWinner);
        }
        let claimed_key = DataKey::Claimed(case_id, nullifier.clone());
        if data_get::<bool>(&e, &claimed_key).unwrap_or(false) {
            return Err(Error::AlreadyClaimed);
        }

        verify_proof(
            &e,
            CIRCUIT_CLAIM,
            &proof,
            &[
                fr_u64(&e, case_id),
                nullifier.clone(),
                note_commit.clone(),
                i128_be(&e, case.per_winner_payout),
            ],
        )?;

        data_set(&e, &claimed_key, &true);
        extend_data_ttl(&e, &claimed_key);
        let mut notes = data_get::<Vec<PayoutNote>>(&e, &DataKey::PayoutNotes(case_id))
            .unwrap_or_else(|| Vec::new(&e));
        notes.push_back(PayoutNote {
            case_id,
            note_commit,
            amount: case.per_winner_payout,
        });
        data_set(&e, &DataKey::PayoutNotes(case_id), &notes);
        extend_data_ttl(&e, &DataKey::PayoutNotes(case_id));
        CaseClaimed { case_id, nullifier }.publish(&e);
        Ok(())
    }

    /// Anyone, after the claim deadline: every unclaimed winner amount
    /// goes to the treasury. Idempotent (a second sweep moves nothing).
    pub fn sweep_unclaimed(e: Env, case_id: u64) -> Result<(), Error> {
        extend_instance_ttl(&e);
        let case = get_case(&e, case_id)?;
        extend_data_ttl(&e, &DataKey::Case(case_id));
        if case.phase != Phase::Finalized.code() {
            return Err(Error::WrongPhase);
        }
        if e.ledger().sequence() <= case.deadlines.claim {
            return Err(Error::DeadlineNotReached);
        }
        let swept_key = DataKey::Swept(case_id);
        if data_get::<bool>(&e, &swept_key).unwrap_or(false) {
            return Ok(());
        }
        let winners = data_get::<Vec<BytesN<32>>>(&e, &DataKey::Winners(case_id))
            .unwrap_or_else(|| Vec::new(&e));
        let mut total: i128 = 0;
        for k in 0..winners.len() {
            let nullifier = winners.get_unchecked(k);
            if !data_get::<bool>(&e, &DataKey::Claimed(case_id, nullifier)).unwrap_or(false) {
                total = total
                    .checked_add(case.per_winner_payout)
                    .expect("sweep total overflow");
            }
        }
        if total > 0 {
            let treasury: Address = cfg_get(&e, &DataKey::Treasury).unwrap();
            fee_token(&e).transfer(&e.current_contract_address(), &treasury, &total);
        }
        data_set(&e, &swept_key, &true);
        extend_data_ttl(&e, &swept_key);
        Ok(())
    }

    /// IF-2 `get_case`.
    pub fn get_case(e: Env, case_id: u64) -> Result<CaseView, Error> {
        extend_instance_ttl(&e);
        let case = get_case(&e, case_id)?;
        let mut members = Vec::<Address>::new(&e);
        for cand in case.committee.iter() {
            members.push_back(cand.addr.clone());
        }
        let bond: i128 = cfg_get(&e, &DataKey::BondAmount).unwrap();
        Ok(CaseView {
            case_id: case.case_id,
            job_ref: case.job_ref,
            spec_hash: case.spec_hash,
            deliverable_hash: case.deliverable_hash,
            tier: case.tier,
            phase: case.phase,
            members,
            committee_root: case.committee_root,
            deadlines: case.deadlines,
            approve: case.approve,
            reject: case.reject,
            outcome: case.outcome,
            bond,
            fee: case.fee,
            per_winner_payout: case.per_winner_payout,
        })
    }

    /// Non-IF-2 read-only view: the sortition seed (zero until both
    /// salts are revealed). Lets anyone recompute the frozen IF-3 draw.
    pub fn get_seed(e: Env, case_id: u64) -> Result<BytesN<32>, Error> {
        extend_instance_ttl(&e);
        Ok(get_case(&e, case_id)?.seed)
    }

    /// Non-IF-2 read-only view: the id the next opened case will get.
    pub fn get_next_case_id(e: Env) -> u64 {
        extend_instance_ttl(&e);
        cfg_get(&e, &DataKey::NextCaseId).unwrap()
    }

    /// Non-IF-2 read-only view: winning nullifiers (empty before
    /// finalize). Input to the T3 private withdrawal path.
    pub fn get_winners(e: Env, case_id: u64) -> Result<Vec<BytesN<32>>, Error> {
        extend_instance_ttl(&e);
        get_case(&e, case_id)?;
        Ok(data_get::<Vec<BytesN<32>>>(&e, &DataKey::Winners(case_id))
            .unwrap_or_else(|| Vec::new(&e)))
    }

    /// Non-IF-2 read-only view: recorded payout notes in claim order
    /// (funds stay in the contract until T3 withdraws against them).
    pub fn get_payout_notes(e: Env, case_id: u64) -> Result<Vec<PayoutNote>, Error> {
        extend_instance_ttl(&e);
        get_case(&e, case_id)?;
        Ok(
            data_get::<Vec<PayoutNote>>(&e, &DataKey::PayoutNotes(case_id))
                .unwrap_or_else(|| Vec::new(&e)),
        )
    }
}

// ---------------------------------------------------------------------------
// Sortition (IF-3)
// ---------------------------------------------------------------------------

/// Draw one candidate: `r_i = Poseidon(seed, i)`; `ticket = r_i mod
/// total_stake_of_remaining`; walk the remaining pool in registry order
/// subtracting stakes; remove the pick and advance the cursor.
fn draw_one(e: &Env, case: &mut CaseData) -> Candidate {
    let i_bytes = u32_be_bytes(case.cursor);
    let r = poseidon2(e, &case.seed.to_array(), &i_bytes);

    let mut total: i128 = 0;
    for k in 0..case.pool.len() {
        total = total
            .checked_add(case.pool.get_unchecked(k).stake)
            .expect("pool stake overflow");
    }
    assert!(total > 0, "empty draw pool");
    let mut ticket = be_mod(&r.to_array(), total as u128) as i128;

    let mut picked = case.pool.len() - 1;
    for k in 0..case.pool.len() {
        let stake = case.pool.get_unchecked(k).stake;
        if ticket < stake {
            picked = k;
            break;
        }
        ticket -= stake;
    }
    let candidate = case.pool.get_unchecked(picked);
    case.pool.remove_unchecked(picked);
    case.cursor = case.cursor.checked_add(1).expect("cursor overflow");
    candidate
}

/// Build the ranked candidate list (`base` first, then continued draws)
/// until `case_core::select_with_cap` yields the full committee, or the
/// pool is exhausted (errors 17/18). Each draw removes its pick from the
/// pool, so replacements continue exactly where earlier draws stopped.
fn draw_until_selected(
    e: &Env,
    case: &mut CaseData,
    tier: Tier,
    base: &Vec<Candidate>,
) -> Result<Vec<Candidate>, Error> {
    let mut picks = Vec::<Candidate>::new(e);
    loop {
        let mut ranked: RVec<(u64, u32)> = RVec::new();
        for k in 0..base.len() {
            ranked.push((0, base.get_unchecked(k).family));
        }
        for k in 0..picks.len() {
            ranked.push((0, picks.get_unchecked(k).family));
        }
        match select_with_cap(tier, &ranked) {
            Ok(selected) => {
                let mut out = Vec::<Candidate>::new(e);
                for idx in selected {
                    let candidate = if idx < base.len() as usize {
                        base.get_unchecked(idx as u32).clone()
                    } else {
                        picks
                            .get_unchecked((idx - base.len() as usize) as u32)
                            .clone()
                    };
                    out.push_back(candidate);
                }
                return Ok(out);
            }
            Err(core_err) => {
                if case.pool.is_empty() {
                    return Err(map_core(core_err));
                }
                picks.push_back(draw_one(e, case));
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Poseidon helpers (circomlib-compatible BN254, IF-3)
// ---------------------------------------------------------------------------

/// fr(x): 32 bytes with the top 3 bits cleared — always < 2^253 < r.
fn fr(bytes: &[u8; 32]) -> [u8; 32] {
    let mut out = *bytes;
    out[0] &= 0x1f;
    out
}

fn u256_of(e: &Env, bytes: &[u8; 32]) -> U256 {
    U256::from_be_bytes(e, &Bytes::from_array(e, bytes))
}

fn bytes32(e: &Env, v: U256) -> BytesN<32> {
    BytesN::try_from(v.to_be_bytes()).unwrap_or(BytesN::from_array(e, &[0u8; 32]))
}

/// Poseidon over 2 inputs (t = 3).
fn poseidon2(e: &Env, a: &[u8; 32], b: &[u8; 32]) -> BytesN<32> {
    let inputs = vec![e, u256_of(e, a), u256_of(e, b)];
    bytes32(e, poseidon_hash::<3, Bn254Fr>(e, &inputs))
}

/// Poseidon over 3 inputs (t = 4).
fn poseidon3(e: &Env, a: &[u8; 32], b: &[u8; 32], c: &[u8; 32]) -> BytesN<32> {
    let inputs = vec![e, u256_of(e, a), u256_of(e, b), u256_of(e, c)];
    bytes32(e, poseidon_hash::<4, Bn254Fr>(e, &inputs))
}

/// 256-bit big-endian integer mod `modulus` (modulus <= i128::MAX, so the
/// running remainder always fits u128 with headroom for the *256 step).
fn be_mod(bytes: &[u8; 32], modulus: u128) -> u128 {
    let mut rem: u128 = 0;
    for byte in bytes {
        rem = (rem.wrapping_mul(256).wrapping_add(*byte as u128)) % modulus;
    }
    rem
}

fn u32_be_bytes(v: u32) -> [u8; 32] {
    let mut out = [0u8; 32];
    out[28..32].copy_from_slice(&v.to_be_bytes());
    out
}

/// Depth-4 Poseidon binary Merkle root: leaves = members' `id_commit`s in
/// selection order, padded with `0` to 16 leaves; `node =
/// Poseidon(left, right)` (IF-3).
fn merkle_root(e: &Env, commits: &Vec<BytesN<32>>) -> BytesN<32> {
    const ZERO: [u8; 32] = [0u8; 32];
    let mut level: RVec<[u8; 32]> = RVec::new();
    for k in 0..16u32 {
        level.push(if k < commits.len() {
            commits.get_unchecked(k).to_array()
        } else {
            ZERO
        });
    }
    while level.len() > 1 {
        let mut next: RVec<[u8; 32]> = RVec::new();
        let mut k = 0;
        while k < level.len() {
            next.push(poseidon2(e, &level[k], &level[k + 1]).to_array());
            k += 2;
        }
        level = next;
    }
    BytesN::from_array(e, &level[0])
}

// ---------------------------------------------------------------------------
// ZK proof verification (IF-2 Groth16Verifier)
// ---------------------------------------------------------------------------

/// Circuit selectors (IF-2): 1 = ballot, 2 = claim. Defined locally so
/// the case-manager does not depend on the verifier crate.
const CIRCUIT_BALLOT: u32 = 1;
const CIRCUIT_CLAIM: u32 = 2;

/// 32-byte big-endian field element is canonical iff bytes < r (§0).
fn is_canonical(bytes: &BytesN<32>) -> bool {
    // BN254 scalar modulus r, big-endian (same frozen constant as the
    // verifier and registry crates).
    const BN254_R_BE: [u8; 32] = [
        0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58,
        0x5d, 0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00,
        0x00, 0x01,
    ];
    bytes.to_array() < BN254_R_BE
}

/// `case_id` as a field element: u64 big-endian (always < r, IF-3).
fn fr_u64(e: &Env, v: u64) -> BytesN<32> {
    let mut bytes = [0u8; 32];
    bytes[24..32].copy_from_slice(&v.to_be_bytes());
    BytesN::from_array(e, &bytes)
}

/// Non-negative i128 (amount) as a 32-byte big-endian field element.
/// Always < r: the top 3 bits are zero for any i128.
fn i128_be(e: &Env, v: i128) -> BytesN<32> {
    assert!(v >= 0, "amount must be non-negative");
    let mut bytes = [0u8; 32];
    bytes[16..32].copy_from_slice(&v.to_be_bytes());
    BytesN::from_array(e, &bytes)
}

/// Verify `proof` for `circuit` against the configured Groth16Verifier.
/// `Ok(false)` (pairing failure) and verifier-level rejections map to
/// the shared error numbering; a `false` result is `InvalidProof`.
fn verify_proof(
    e: &Env,
    circuit: u32,
    proof: &Groth16Proof,
    public_inputs: &[BytesN<32>; 4],
) -> Result<(), Error> {
    let client = verifier_client(e);
    match client.try_verify(
        &circuit,
        proof,
        &vec![
            e,
            public_inputs[0].clone(),
            public_inputs[1].clone(),
            public_inputs[2].clone(),
            public_inputs[3].clone(),
        ],
    ) {
        Ok(Ok(true)) => Ok(()),
        Ok(Ok(false)) => Err(Error::InvalidProof),
        // try_* client shape: Err(Ok(contract_error)) | Err(Err(_unreachable)).
        Err(Ok(err)) => Err(err),
        Ok(Err(_)) | Err(Err(_)) => panic!("verifier invocation error"),
    }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

fn tier_of(code: u32) -> Result<Tier, Error> {
    Tier::from_code(code).map_err(map_core)
}

/// Map case_core errors onto the shared IF-2 numbering. Core-only money
/// errors (100/101) must trap, never map onto a shared code (case_core
/// error.rs contract).
fn map_core(err: CoreError) -> Error {
    match err {
        CoreError::WrongPhase => Error::WrongPhase,
        CoreError::DeadlinePassed => Error::DeadlinePassed,
        CoreError::DeadlineNotReached => Error::DeadlineNotReached,
        CoreError::NotCommitteeMember => Error::NotCommitteeMember,
        CoreError::AlreadyBonded => Error::AlreadyBonded,
        CoreError::InvalidVote => Error::InvalidVote,
        CoreError::InsufficientEligible => Error::InsufficientEligible,
        CoreError::FamilyCapUnsatisfiable => Error::FamilyCapUnsatisfiable,
        CoreError::InvalidTier => Error::InvalidTier,
        CoreError::InvalidAmount | CoreError::Overflow => {
            panic!("case_core money error must trap")
        }
    }
}

fn get_case(e: &Env, case_id: u64) -> Result<CaseData, Error> {
    data_get(e, &DataKey::Case(case_id)).ok_or(Error::CaseNotFound)
}

fn registry_client(e: &Env) -> EvaluatorRegistryClient<'_> {
    let registry: Address = cfg_get(e, &DataKey::Registry).unwrap();
    EvaluatorRegistryClient::new(e, &registry)
}

fn fee_token(e: &Env) -> soroban_sdk::token::Client<'_> {
    let token: Address = cfg_get(e, &DataKey::FeeToken).unwrap();
    soroban_sdk::token::Client::new(e, &token)
}

/// Typed client for the configured Groth16Verifier (cross-contract call;
/// same pattern as the registry client above).
fn verifier_client(e: &Env) -> Groth16VerifierClient<'_> {
    let verifier: Address = cfg_get(e, &DataKey::Verifier).unwrap();
    Groth16VerifierClient::new(e, &verifier)
}

// ---------------------------------------------------------------------------
// Typed storage helpers + TTL policy
// ---------------------------------------------------------------------------

/// Typed get for instance storage — config ONLY (`cfg_*` keys).
fn cfg_get<V>(e: &Env, key: &DataKey) -> Option<V>
where
    V: TryFromVal<Env, Val>,
    V::Error: core::fmt::Debug,
{
    e.storage().instance().get(key)
}

/// Typed set for instance storage — config ONLY.
fn cfg_set<V>(e: &Env, key: &DataKey, val: &V)
where
    V: IntoVal<Env, Val>,
{
    e.storage().instance().set(key, val);
}

/// Typed get for persistent storage — per-item data (`data_*` keys).
fn data_get<V>(e: &Env, key: &DataKey) -> Option<V>
where
    V: TryFromVal<Env, Val>,
    V::Error: core::fmt::Debug,
{
    e.storage().persistent().get(key)
}

/// Typed set for persistent storage — per-item data.
fn data_set<V>(e: &Env, key: &DataKey, val: &V)
where
    V: IntoVal<Env, Val>,
{
    e.storage().persistent().set(key, val);
}

/// Extend the instance (+ code) TTL to ~30 days whenever it falls below
/// ~7 days. Called by every public entry point: the instance and code
/// entries must stay alive for the contract itself to be invocable.
fn extend_instance_ttl(e: &Env) {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD_LEDGERS, TTL_EXTEND_TO_LEDGERS);
}

/// Extend a per-case entry's TTL to ~7 days whenever it falls below
/// ~2 days. The key must exist (just written or successfully read): the
/// host rejects extending missing entries.
fn extend_data_ttl(e: &Env, key: &DataKey) {
    e.storage().persistent().extend_ttl(
        key,
        CASE_TTL_THRESHOLD_LEDGERS,
        CASE_TTL_EXTEND_TO_LEDGERS,
    );
}

#[cfg(any(test, feature = "testutils"))]
extern crate std;
