#![no_std]
//! CaseManager contract (IF-2, docs/interfaces.md) — H2a scope:
//! open_case → seed commit/reveal → deterministic sortition (IF-3) →
//! bonds with refuser replacement. Ballot commit/reveal, finalize and
//! claim are H2b and are deliberately absent here.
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
//! Extra read-only views beyond IF-2: `get_seed` (recomputation/testing
//! support for the frozen sortition) and `get_next_case_id`.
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
//! (+ code) and persistent TTLs are extended to ~30 days whenever they
//! fall below ~7 days, so entries survive testnet state archival between
//! demo calls.

extern crate alloc;

use alloc::vec::Vec as RVec;

use evalnet_case_core::{select_with_cap, CoreError, DeadlineConfig, Phase, Tier};
use evalnet_registry::{EvaluatorRegistryClient, BUSY_DECREMENT, BUSY_INCREMENT};
use evalnet_shared::{
    CaseView, Deadlines, Error, JobRef, PARTY_BUYER, PARTY_GATEWAY,
};
use soroban_poseidon::poseidon_hash;
use soroban_sdk::{
    contract, contractevent, contractimpl, contracttype, crypto::bn254::Bn254Fr, vec, Address,
    Bytes, BytesN, Env, IntoVal, Symbol, TryFromVal, U256, Val, Vec,
};

/// TTL policy (5 s ledgers): extend to ~30 days whenever the remaining
/// TTL falls below ~7 days. Threshold must be <= extend-to (host rule).
const TTL_THRESHOLD_LEDGERS: u32 = 120_960;
const TTL_EXTEND_TO_LEDGERS: u32 = 518_400;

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

/// Full on-ledger case state (IF-2 `CaseView` plus H2a machinery).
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
        cfg_set(&e, &DataKey::NextCaseId, &0u64);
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
                let bond = now
                    .checked_add(cfg.bond)
                    .expect("bond deadline overflow");
                let commit = bond.checked_add(cfg.commit).expect("commit deadline overflow");
                let reveal = commit
                    .checked_add(cfg.reveal)
                    .expect("reveal deadline overflow");
                let claim = reveal.checked_add(cfg.claim).expect("claim deadline overflow");
                case.deadlines = Deadlines { seed: case.deadlines.seed, bond, commit, reveal, claim };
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
            approve: 0,
            reject: 0,
            outcome: 0,
            bond,
            fee: case.fee,
        })
    }

    /// Non-IF-2 read-only view: the case sortition seed (zero until both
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

/// Extend a persistent entry's TTL to ~30 days whenever it falls below
/// ~7 days. The key must exist (just written or successfully read): the
/// host rejects extending missing entries.
fn extend_data_ttl(e: &Env, key: &DataKey) {
    e.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_TO_LEDGERS);
}

#[cfg(any(test, feature = "testutils"))]
extern crate std;
