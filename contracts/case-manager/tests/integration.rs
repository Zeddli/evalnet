//! Integration tests (T2-H2a): EvaluatorRegistry + CaseManager
//! open → seeds → draw → bonds (docs/interfaces.md IF-2 / IF-3).
//!
//! Tokens are real SACs via `register_stellar_asset_contract_v2`. The
//! determinism checks re-implement the IF-3 sortition from the spec text
//! in pure Rust (`Mirror`): the only shared primitive is the contracts'
//! Poseidon; ticket math, the stake walk, removal and the family-cap rule
//! are re-derived independently from the IF-3 text.
//!
//! Note on the task's "6 evaluators across 3 families": tier low has
//! n = 4 and family cap f = 1, so 3 families can never fill 4 seats
//! (the draw would end in `FamilyCapUnsatisfiable`). The full-path test
//! therefore uses 6 evaluators across **4** families (two of them
//! duplicated, so the cap skip is exercised on the way).

use std::vec::Vec as SVec;

use evalnet_case_manager::{CaseData, CaseManager, CaseManagerClient, CaseOpened};
use evalnet_payout_pool::{PayoutPool, PayoutPoolClient};
use evalnet_registry::{EvaluatorRegistry, EvaluatorRegistryClient, STATUS_ACTIVE, STATUS_EXITED};
use evalnet_shared::{
    CaseView, Error, Groth16Proof, JobRef, PARTY_BUYER, PARTY_GATEWAY, PHASE_BONDING,
    PHASE_CANCELLED, PHASE_COMMITTING, PHASE_FINALIZED, PHASE_SEEDING, TIER_LOW,
};
use groth16_verifier::{poseidon_for_tests, Groth16Verifier, VerificationKey};
use soroban_sdk::{
    contract, contractimpl,
    crypto::bn254::{Bn254G1Affine, Bn254G2Affine},
    testutils::{storage::Persistent as _, Address as _, Events as _, Ledger as _},
    token::{Client as TokenClient, StellarAssetClient},
    vec, Address, Bytes, BytesN, Env, Event as _, String, Symbol, Vec,
};

const FEE: i128 = 5_000_000; // 0.5 USDC (7 decimals)
const BOND: i128 = 1_000_000;
const MIN_STAKE: i128 = 50_000_000;
const EXIT_DELAY: u32 = 100;

const BUYER_SALT: [u8; 32] = [0xa7; 32];
const GATEWAY_SALT: [u8; 32] = [0x5c; 32];

// ---------------------------------------------------------------------------
// World setup
// ---------------------------------------------------------------------------

struct World {
    env: Env,
    token_id: Address,
    registry_id: Address,
    case_manager_id: Address,
    gateway: Address,
    escrow: Address,
    /// Registered evaluators in registration order (mirrors `eligible()`).
    evaluators: SVec<Evaluator>,
}

struct Evaluator {
    operator: Address,
    stake: i128,
    family: Symbol,
    id_commit: BytesN<32>,
}

fn zero_g1(env: &Env) -> Bn254G1Affine {
    Bn254G1Affine::from_array(env, &[0u8; 64])
}

fn zero_g2(env: &Env) -> Bn254G2Affine {
    Bn254G2Affine::from_array(env, &[0u8; 128])
}

fn zero_vk(env: &Env) -> VerificationKey {
    VerificationKey {
        alpha: zero_g1(env),
        beta: zero_g2(env),
        gamma: zero_g2(env),
        delta: zero_g2(env),
        ic: vec![env, zero_g1(env)],
    }
}

/// `id_commit` candidates must be canonical (< r); small distinct values
/// are, and stay in field range when reused as Merkle leaves.
fn test_id_commit(env: &Env, i: usize) -> BytesN<32> {
    let mut bytes = [0u8; 32];
    bytes[24] = (i + 1) as u8;
    BytesN::from_array(env, &bytes)
}

fn sha256(env: &Env, salt: &[u8; 32]) -> BytesN<32> {
    BytesN::from_array(
        env,
        &env.crypto()
            .sha256(&Bytes::from_array(env, salt))
            .to_array(),
    )
}

fn mint(env: &Env, token_id: &Address, to: &Address, amount: i128) {
    StellarAssetClient::new(env, token_id).mint(to, &amount);
}

fn balance(env: &Env, token_id: &Address, who: &Address) -> i128 {
    TokenClient::new(env, token_id).balance(who)
}

impl World {
    /// 10 evaluators across 5 families (two evaluators per family). Stakes
    /// differ so the stake-weighted walk is exercised, and the pool is
    /// large enough that bond-refuser replacements can still draw after
    /// the initial selection consumed some candidates.
    fn standard() -> World {
        let families = [
            "alpha", "beta", "gamma", "delta", "epsilon", "alpha", "beta", "gamma", "delta",
            "epsilon",
        ];
        let stakes: [i128; 10] = [
            100_000_000,
            200_000_000,
            150_000_000,
            120_000_000,
            180_000_000,
            90_000_000,
            210_000_000,
            110_000_000,
            160_000_000,
            130_000_000,
        ];
        World::with_evaluators(&families, &stakes)
    }

    fn with_evaluators(families: &[&str], stakes: &[i128]) -> World {
        assert_eq!(families.len(), stakes.len());
        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();

        let admin = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(admin.clone());
        let token_id = sac.address();

        let registry_id = env.register(
            EvaluatorRegistry,
            (admin.clone(), token_id.clone(), MIN_STAKE, EXIT_DELAY),
        );
        let verifier_id = env.register(
            Groth16Verifier,
            (admin.clone(), zero_vk(&env), zero_vk(&env), zero_vk(&env)),
        );
        let payout_pool_id = env.register(
            PayoutPool,
            (admin.clone(), verifier_id.clone(), token_id.clone()),
        );
        let gateway = Address::generate(&env);
        let escrow = Address::generate(&env);
        let treasury = Address::generate(&env);
        let case_manager_id = env.register(
            CaseManager,
            (
                admin.clone(),
                registry_id.clone(),
                verifier_id.clone(),
                token_id.clone(),
                gateway.clone(),
                escrow.clone(),
                treasury.clone(),
                payout_pool_id.clone(),
                BOND,
            ),
        );
        EvaluatorRegistryClient::new(&env, &registry_id).set_case_manager(&case_manager_id);
        PayoutPoolClient::new(&env, &payout_pool_id).set_depositor(&case_manager_id);

        let mut evaluators = SVec::new();
        let registry = EvaluatorRegistryClient::new(&env, &registry_id);
        for (i, family) in families.iter().enumerate() {
            let operator = Address::generate(&env);
            mint(&env, &token_id, &operator, stakes[i] + BOND);
            let id_commit = test_id_commit(&env, i);
            registry.register(
                &operator,
                &stakes[i],
                &id_commit,
                &Symbol::new(&env, family),
                &BytesN::from_array(&env, &[(i as u8) + 1; 32]), // x25519_pk
                &String::from_str(&env, "https://node.example"),
            );
            evaluators.push(Evaluator {
                operator,
                stake: stakes[i],
                family: Symbol::new(&env, family),
                id_commit,
            });
        }

        World {
            env,
            token_id,
            registry_id,
            case_manager_id,
            gateway,
            escrow,
            evaluators,
        }
    }

    fn registry(&self) -> EvaluatorRegistryClient<'_> {
        EvaluatorRegistryClient::new(&self.env, &self.registry_id)
    }

    fn cm(&self) -> CaseManagerClient<'_> {
        CaseManagerClient::new(&self.env, &self.case_manager_id)
    }

    /// Open a case as the gateway with the standard seed commits.
    fn open_case(&self, tier: u32) -> u64 {
        self.open_job("job-1", tier)
    }

    fn open_job(&self, job_id: &str, tier: u32) -> u64 {
        mint(&self.env, &self.token_id, &self.gateway, FEE);
        self.cm().open_case(
            &self.gateway,
            &JobRef {
                chain: 4, // web2
                contract: String::from_str(&self.env, "https://gw.example"),
                job_id: String::from_str(&self.env, job_id),
            },
            &BytesN::from_array(&self.env, &[0x11; 32]),
            &BytesN::from_array(&self.env, &[0x22; 32]),
            &tier,
            &FEE,
            &sha256(&self.env, &BUYER_SALT),
            &sha256(&self.env, &GATEWAY_SALT),
        )
    }

    fn get_case(&self, case_id: u64) -> CaseView {
        self.cm().get_case(&case_id)
    }
}

// ---------------------------------------------------------------------------
// Pure-Rust re-implementation of the IF-3 sortition (determinism test)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct MirrorEntry {
    operator: Address,
    stake: i128,
    /// First-seen family code over the pool in registry order (equality-
    /// preserving; the cap rule only compares for equality).
    family: usize,
    id_commit: [u8; 32],
}

/// Independent re-derivation of IF-3 "Sortition" from docs/interfaces.md:
/// for draw `i`: `r_i = Poseidon(seed, i)` as a 256-bit BE integer;
/// `ticket = r_i mod total_stake_of_remaining`; walk remaining candidates
/// in registry order subtracting stakes; remove the pick and repeat; the
/// draw order feeds a cap rule (≤ f per family, next-in-line takes the
/// seat) until n are selected or none remain.
struct Mirror {
    pool: SVec<MirrorEntry>,
    cursor: u32,
    seed: [u8; 32],
    n: usize,
    cap: usize,
}

impl Mirror {
    fn new(evaluators: &[Evaluator], seed: [u8; 32], tier_n: usize, tier_cap: usize) -> Mirror {
        let mut families: SVec<Symbol> = SVec::new();
        let pool = evaluators
            .iter()
            .map(|ev| {
                let family = match families.iter().position(|f| f == &ev.family) {
                    Some(idx) => idx,
                    None => {
                        families.push(ev.family.clone());
                        families.len() - 1
                    }
                };
                MirrorEntry {
                    operator: ev.operator.clone(),
                    stake: ev.stake,
                    family,
                    id_commit: ev.id_commit.to_array(),
                }
            })
            .collect::<SVec<_>>();
        Mirror {
            pool,
            cursor: 0,
            seed,
            n: tier_n,
            cap: tier_cap,
        }
    }

    /// `r_i = Poseidon(seed, i)` with the contracts' Poseidon (IF-3).
    fn r_i(&self, env: &Env) -> [u8; 32] {
        let mut i_bytes = [0u8; 32];
        i_bytes[28..32].copy_from_slice(&self.cursor.to_be_bytes());
        let inputs = vec![
            env,
            BytesN::from_array(env, &self.seed),
            BytesN::from_array(env, &i_bytes),
        ];
        poseidon_for_tests(env, &inputs).to_array()
    }

    /// 256-bit big-endian integer mod `m` (from the IF-3 text).
    fn be_mod(bytes: &[u8; 32], m: u128) -> u128 {
        let mut rem: u128 = 0;
        for byte in bytes {
            rem = (rem.wrapping_mul(256).wrapping_add(*byte as u128)) % m;
        }
        rem
    }

    fn draw_one(&mut self, env: &Env) -> MirrorEntry {
        let r = self.r_i(env);
        let total: i128 = self.pool.iter().map(|e| e.stake).sum();
        assert!(total > 0);
        let mut ticket = Self::be_mod(&r, total as u128) as i128;
        let mut picked = self.pool.len() - 1;
        for (k, entry) in self.pool.iter().enumerate() {
            if ticket < entry.stake {
                picked = k;
                break;
            }
            ticket -= entry.stake;
        }
        self.cursor += 1;
        self.pool.remove(picked)
    }

    /// Draw until `n` cap-valid members are selected, or the pool runs
    /// out. `base` holds members keeping their seats (bonded members on a
    /// replacement round), ranked first in the candidate list.
    fn draw_committee(
        &mut self,
        env: &Env,
        base: &[MirrorEntry],
    ) -> Result<SVec<MirrorEntry>, Error> {
        let mut picks: SVec<MirrorEntry> = SVec::new();
        loop {
            let ranked = base.iter().chain(picks.iter()).collect::<SVec<_>>();
            let mut selected: SVec<MirrorEntry> = SVec::new();
            let mut counts: SVec<(usize, usize)> = SVec::new();
            for entry in ranked.iter().copied() {
                if selected.len() == self.n {
                    break;
                }
                match counts.iter_mut().find(|(fam, _)| *fam == entry.family) {
                    Some((_, count)) if *count < self.cap => {
                        *count += 1;
                        selected.push(entry.clone());
                    }
                    Some(_) => {} // family at cap: skip, next-in-line takes the seat
                    None => {
                        counts.push((entry.family, 1));
                        selected.push(entry.clone());
                    }
                }
            }
            if selected.len() == self.n {
                return Ok(selected);
            }
            if self.pool.is_empty() {
                return Err(if base.len() + picks.len() < self.n {
                    Error::InsufficientEligible
                } else {
                    Error::FamilyCapUnsatisfiable
                });
            }
            picks.push(self.draw_one(env));
        }
    }
}

/// Expected IF-3 committee root: depth-4 Poseidon Merkle over the members'
/// `id_commit`s in selection order, padded to 16 leaves with 0.
fn mirror_root(env: &Env, members: &[MirrorEntry]) -> BytesN<32> {
    let zero = [0u8; 32];
    let mut level: SVec<[u8; 32]> = (0..16usize)
        .map(|k| {
            if k < members.len() {
                members[k].id_commit
            } else {
                zero
            }
        })
        .collect();
    while level.len() > 1 {
        let mut next: SVec<[u8; 32]> = SVec::new();
        let mut k = 0;
        while k < level.len() {
            let out = poseidon_for_tests(
                env,
                &vec![
                    env,
                    BytesN::from_array(env, &level[k]),
                    BytesN::from_array(env, &level[k + 1]),
                ],
            )
            .to_array();
            next.push(out);
            k += 2;
        }
        level = next;
    }
    BytesN::from_array(env, &level[0])
}

fn members_addrs(env: &Env, members: &[MirrorEntry]) -> Vec<Address> {
    let mut out = Vec::new(env);
    for m in members {
        out.push_back(m.operator.clone());
    }
    out
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/// Full path for tier low: 6 registered evaluators across 4 families, cap
/// holds, bond flow completes, and the contract's members + committee root
/// match the pure-Rust IF-3 re-implementation.
#[test]
fn full_path_low_tier_cap_and_determinism() {
    let w = World::standard();

    let case_id = w.open_case(TIER_LOW);
    assert_eq!(w.cm().get_next_case_id(), 1);
    assert_eq!(balance(&w.env, &w.token_id, &w.case_manager_id), FEE);

    // ("case","opened") event: (case_id, job_ref, tier). `events().all()`
    // covers the last invocation only, so open_case is invoked again
    // through the client right before the check.
    let case_id2 = w.open_job("job-2", TIER_LOW);
    assert_eq!(case_id2, case_id + 1);
    assert!(w.env.events().all().events().contains(
        &CaseOpened {
            case_id: case_id2,
            job_ref: JobRef {
                chain: 4,
                contract: String::from_str(&w.env, "https://gw.example"),
                job_id: String::from_str(&w.env, "job-2"),
            },
            tier: TIER_LOW,
        }
        .to_xdr(&w.env, &w.case_manager_id)
    ));

    // One salt is not enough: still Seeding.
    w.cm().reveal_seed(
        &case_id,
        &PARTY_BUYER,
        &BytesN::from_array(&w.env, &BUYER_SALT),
    );
    assert_eq!(w.get_case(case_id).phase, PHASE_SEEDING);

    w.cm().reveal_seed(
        &case_id,
        &PARTY_GATEWAY,
        &BytesN::from_array(&w.env, &GATEWAY_SALT),
    );
    let case = w.get_case(case_id);
    assert_eq!(case.phase, PHASE_BONDING);
    assert_eq!(case.members.len(), 4); // n(tier low)

    // Family cap (f = 1): no family appears twice among the members.
    let members: SVec<&Evaluator> = case
        .members
        .iter()
        .map(|addr| w.evaluators.iter().find(|ev| ev.operator == addr).unwrap())
        .collect();
    for (i, ev) in members.iter().enumerate() {
        for prior in &members[..i] {
            assert_ne!(prior.family, ev.family, "family cap violated");
        }
    }

    // Determinism: the pure-Rust IF-3 re-implementation picks the same
    // members (same order) and the same committee root.
    let seed = w.cm().get_seed(&case_id).to_array();
    assert_ne!(
        seed, [0u8; 32],
        "seed must be computed once both salts are in"
    );
    let mut mirror = Mirror::new(&w.evaluators, seed, 4, 1);
    let expected = mirror.draw_committee(&w.env, &[]).unwrap();
    assert_eq!(
        case.members,
        members_addrs(&w.env, &expected),
        "contract members must equal the IF-3 re-implementation"
    );
    assert_eq!(case.committee_root, mirror_root(&w.env, &expected));

    // Everyone bonds; the root must not change (it is final once the case
    // enters Committing), and the contract holds fee + 4 bonds.
    let root_before_bonds = case.committee_root.clone();
    for m in case.members.iter() {
        w.cm().post_bond(&case_id, &m);
    }
    let case = w.get_case(case_id);
    assert_eq!(case.phase, PHASE_COMMITTING);
    assert_eq!(case.committee_root, root_before_bonds);
    assert_eq!(case.bond, BOND);
    assert_eq!(case.fee, FEE);
    assert_eq!(
        balance(&w.env, &w.token_id, &w.case_manager_id),
        // two cases were opened above (the second only for the event check)
        2 * FEE + 4 * BOND
    );
}

/// Seed commit mismatch → `BadSeedReveal` (7); after a failed reveal the
/// correct salt still draws the committee.
#[test]
fn seed_mismatch_rejected() {
    let w = World::standard();
    let case_id = w.open_case(TIER_LOW);

    let wrong = [0x99u8; 32];
    assert_eq!(
        w.cm()
            .try_reveal_seed(&case_id, &PARTY_BUYER, &BytesN::from_array(&w.env, &wrong)),
        Err(Ok(Error::BadSeedReveal))
    );
    // Unknown party code.
    assert_eq!(
        w.cm()
            .try_reveal_seed(&case_id, &7, &BytesN::from_array(&w.env, &BUYER_SALT)),
        Err(Ok(Error::NotAuthorized))
    );

    // Buyer reveals correctly; gateway mismatch still fails, then succeeds.
    w.cm().reveal_seed(
        &case_id,
        &PARTY_BUYER,
        &BytesN::from_array(&w.env, &BUYER_SALT),
    );
    assert_eq!(
        w.cm().try_reveal_seed(
            &case_id,
            &PARTY_GATEWAY,
            &BytesN::from_array(&w.env, &wrong)
        ),
        Err(Ok(Error::BadSeedReveal))
    );
    w.cm().reveal_seed(
        &case_id,
        &PARTY_GATEWAY,
        &BytesN::from_array(&w.env, &GATEWAY_SALT),
    );
    assert_eq!(w.get_case(case_id).phase, PHASE_BONDING);
}

/// A job gets one case. It may be opened again only after a cancellation,
/// which is the one way a case ends without a verdict.
#[test]
fn a_job_cannot_be_evaluated_twice() {
    let w = World::standard();
    let job_ref = |job_id: &str| JobRef {
        chain: 4,
        contract: String::from_str(&w.env, "https://gw.example"),
        job_id: String::from_str(&w.env, job_id),
    };
    let open = |job_id: &str| {
        mint(&w.env, &w.token_id, &w.gateway, FEE);
        w.cm().try_open_case(
            &w.gateway,
            &job_ref(job_id),
            &BytesN::from_array(&w.env, &[0x11; 32]),
            &BytesN::from_array(&w.env, &[0x22; 32]),
            &TIER_LOW,
            &FEE,
            &sha256(&w.env, &BUYER_SALT),
            &sha256(&w.env, &GATEWAY_SALT),
        )
    };
    let first = open("twice").unwrap().unwrap();
    assert_eq!(open("twice"), Err(Ok(Error::DuplicateJob)));
    assert_eq!(balance(&w.env, &w.token_id, &w.case_manager_id), FEE);
    open("another").unwrap().unwrap();

    w.env
        .ledger()
        .set_sequence_number(w.get_case(first).deadlines.seed + 1);
    assert_eq!(open("twice"), Err(Ok(Error::DuplicateJob))); // not cancelled yet
    w.cm().cancel_if_seed_expired(&first);
    let second = open("twice").unwrap().unwrap();
    assert_ne!(second, first);
    assert_eq!(open("twice"), Err(Ok(Error::DuplicateJob)));
}

/// Seed deadline passed with a salt missing → case Cancelled, fee refunded
/// to the `open_case` caller, ("case","cancelled") emitted.
#[test]
fn seed_expiry_refunds_fee() {
    let w = World::standard();
    let gateway_balance_before = balance(&w.env, &w.token_id, &w.gateway);
    let case_id = w.open_case(TIER_LOW);
    // open_case mints the fee to the gateway and immediately transfers it
    // into the contract: the gateway balance is unchanged at this point.
    assert_eq!(
        balance(&w.env, &w.token_id, &w.gateway),
        gateway_balance_before
    );
    assert_eq!(balance(&w.env, &w.token_id, &w.case_manager_id), FEE);

    // Exactly at the deadline the case cannot be cancelled yet.
    let seed_deadline = w.get_case(case_id).deadlines.seed;
    w.env.ledger().set_sequence_number(seed_deadline);
    assert!(!w.cm().cancel_if_seed_expired(&case_id));

    // One ledger later: cancelled and refunded. The refunded fee is the
    // one `open_case` minted to the gateway, hence `+ FEE` over the
    // pre-open balance.
    w.env.ledger().set_sequence_number(seed_deadline + 1);
    assert!(w.cm().cancel_if_seed_expired(&case_id));
    let case = w.get_case(case_id);
    assert_eq!(case.phase, PHASE_CANCELLED);
    assert_eq!(
        balance(&w.env, &w.token_id, &w.gateway),
        gateway_balance_before + FEE
    );
    assert_eq!(balance(&w.env, &w.token_id, &w.case_manager_id), 0);

    // Terminal: no further cancels, no further reveals.
    assert_eq!(
        w.cm().try_cancel_if_seed_expired(&case_id),
        Err(Ok(Error::WrongPhase))
    );
    assert_eq!(
        w.cm().try_reveal_seed(
            &case_id,
            &PARTY_BUYER,
            &BytesN::from_array(&w.env, &BUYER_SALT)
        ),
        Err(Ok(Error::WrongPhase))
    );
}

/// A member refusing to bond is replaced by continuing the same draw
/// sequence (next i, cap enforced); replacements get a fresh bond window;
/// the committee root is recomputed and ("case","selected") re-emitted.
#[test]
fn bond_refusal_replacement_new_root() {
    let w = World::standard();
    let case_id = w.open_case(TIER_LOW);
    w.cm().reveal_seed(
        &case_id,
        &PARTY_BUYER,
        &BytesN::from_array(&w.env, &BUYER_SALT),
    );
    w.cm().reveal_seed(
        &case_id,
        &PARTY_GATEWAY,
        &BytesN::from_array(&w.env, &GATEWAY_SALT),
    );
    let case = w.get_case(case_id);
    let members = case.members.clone();
    let old_root = case.committee_root.clone();
    let old_bond_deadline = case.deadlines.bond;

    // Deterministic expectation for the replacement: the mirror consumed
    // the same initial draws, so continuing it continues the same sequence.
    let seed = w.cm().get_seed(&case_id).to_array();
    let mut mirror = Mirror::new(&w.evaluators, seed, 4, 1);
    let expected_initial = mirror.draw_committee(&w.env, &[]).unwrap();
    assert_eq!(members, members_addrs(&w.env, &expected_initial));

    // Three bond, the fourth refuses.
    let refuser = members.get(0).unwrap().clone();
    let mut bonded: Vec<Address> = Vec::new(&w.env);
    for i in 1..members.len() {
        let m = members.get(i).unwrap();
        w.cm().post_bond(&case_id, &m);
        bonded.push_back(m.clone());
    }

    // After the bond deadline: close_bonding replaces the refuser.
    let case = w.get_case(case_id);
    w.env.ledger().set_sequence_number(case.deadlines.bond + 1);
    w.cm().close_bonding(&case_id);

    let case = w.get_case(case_id);
    assert_eq!(case.phase, PHASE_BONDING, "replacement reopens Bonding");
    assert_eq!(case.members.len(), 4);
    assert!(!case.members.contains(&refuser));
    for m in bonded.iter() {
        assert!(case.members.contains(m), "bonded member keeps the seat");
    }
    assert_ne!(case.committee_root, old_root);
    assert!(
        case.deadlines.bond > old_bond_deadline,
        "replacements get a fresh bond window"
    );

    // The replacement draw matches the continued IF-3 sequence with the
    // bonded members keeping their seats (base first).
    let bonded_entries: SVec<MirrorEntry> = expected_initial
        .iter()
        .filter(|e| bonded.contains(&e.operator))
        .cloned()
        .collect();
    let expected = mirror.draw_committee(&w.env, &bonded_entries).unwrap();
    assert_eq!(case.members, members_addrs(&w.env, &expected));
    assert_eq!(case.committee_root, mirror_root(&w.env, &expected));

    // The replacement bonds within the fresh window; case proceeds.
    for m in case.members.iter() {
        if !bonded.contains(&m) {
            w.cm().post_bond(&case_id, &m);
        }
    }
    let case = w.get_case(case_id);
    assert_eq!(case.phase, PHASE_COMMITTING);
    assert_eq!(
        balance(&w.env, &w.token_id, &w.case_manager_id),
        FEE + 4 * BOND
    );
}

/// A non-member cannot bond; double bonding is rejected.
#[test]
fn non_member_cannot_bond() {
    let w = World::standard();
    let case_id = w.open_case(TIER_LOW);
    w.cm().reveal_seed(
        &case_id,
        &PARTY_BUYER,
        &BytesN::from_array(&w.env, &BUYER_SALT),
    );
    w.cm().reveal_seed(
        &case_id,
        &PARTY_GATEWAY,
        &BytesN::from_array(&w.env, &GATEWAY_SALT),
    );
    let members = w.get_case(case_id).members;

    // A registered evaluator that was not drawn.
    let non_member = w
        .evaluators
        .iter()
        .find(|ev| !members.contains(&ev.operator))
        .unwrap()
        .operator
        .clone();
    assert_eq!(
        w.cm().try_post_bond(&case_id, &non_member),
        Err(Ok(Error::NotCommitteeMember))
    );
    // An unregistered address as well.
    assert_eq!(
        w.cm().try_post_bond(&case_id, &Address::generate(&w.env)),
        Err(Ok(Error::NotCommitteeMember))
    );

    // A member cannot bond twice.
    let member = members.get(0).unwrap();
    w.cm().post_bond(&case_id, &member);
    assert_eq!(
        w.cm().try_post_bond(&case_id, &member),
        Err(Ok(Error::AlreadyBonded))
    );
}

/// Stake withdrawal is blocked while the operator sits on a non-finalized
/// case (busy counter), and allowed after the exit delay once the case let
/// go of them (here: via the bond-refuser replacement path).
#[test]
fn withdraw_blocked_while_busy_then_allowed() {
    let w = World::standard();
    let case_id = w.open_case(TIER_LOW);
    w.cm().reveal_seed(
        &case_id,
        &PARTY_BUYER,
        &BytesN::from_array(&w.env, &BUYER_SALT),
    );
    w.cm().reveal_seed(
        &case_id,
        &PARTY_GATEWAY,
        &BytesN::from_array(&w.env, &GATEWAY_SALT),
    );
    let members = w.get_case(case_id).members;
    let refuser = members.get(0).unwrap().clone();
    for i in 1..members.len() {
        w.cm().post_bond(&case_id, &members.get(i).unwrap());
    }

    // Not yet in exit flow: withdraw is rejected as ExitPending.
    assert_eq!(
        w.registry().try_withdraw_stake(&refuser),
        Err(Ok(Error::ExitPending))
    );
    w.registry().request_exit(&refuser);
    // Exit delay not elapsed yet.
    assert_eq!(
        w.registry().try_withdraw_stake(&refuser),
        Err(Ok(Error::DeadlineNotReached))
    );

    // Advance past the exit delay (and the bond deadline): the operator is
    // still a case member (busy = 1), so the withdrawal is blocked.
    let case = w.get_case(case_id);
    let exit_at = case.deadlines.seed - 24 + EXIT_DELAY; // open ledger + delay
    w.env
        .ledger()
        .set_sequence_number(exit_at.max(case.deadlines.bond + 1));
    assert_eq!(
        w.registry().try_withdraw_stake(&refuser),
        Err(Ok(Error::WrongPhase)),
        "busy counter must block the withdrawal"
    );

    // close_bonding replaces the busy refuser → busy back to 0.
    w.cm().close_bonding(&case_id);
    w.registry().withdraw_stake(&refuser);

    let refuser_stake = w
        .evaluators
        .iter()
        .find(|ev| ev.operator == refuser)
        .unwrap()
        .stake;
    let view = w.registry().get_evaluator(&refuser);
    assert_eq!(view.status, STATUS_EXITED);
    assert_eq!(view.stake, 0);
    assert_eq!(
        balance(&w.env, &w.token_id, &refuser),
        refuser_stake + BOND, // initial mint: stake (returned) + unspent bond
    );
    // Exited operators are no longer eligible.
    let eligible = w.registry().eligible();
    assert!(!eligible.contains(&refuser));
    assert_eq!(eligible.len(), (w.evaluators.len() - 1) as u32);
}

// ---------------------------------------------------------------------------
// Error-code coverage
// ---------------------------------------------------------------------------

#[test]
fn open_case_errors() {
    let w = World::standard();

    // Only the configured gateway or escrow may open a case.
    let stranger = Address::generate(&w.env);
    mint(&w.env, &w.token_id, &stranger, FEE);
    let buyer_commit = sha256(&w.env, &BUYER_SALT);
    let gw_commit = sha256(&w.env, &GATEWAY_SALT);
    let job_ref = JobRef {
        chain: 4,
        contract: String::from_str(&w.env, "https://gw.example"),
        job_id: String::from_str(&w.env, "job-1"),
    };
    assert_eq!(
        w.cm().try_open_case(
            &stranger,
            &job_ref,
            &BytesN::from_array(&w.env, &[0x11; 32]),
            &BytesN::from_array(&w.env, &[0x22; 32]),
            &TIER_LOW,
            &FEE,
            &buyer_commit,
            &gw_commit,
        ),
        Err(Ok(Error::NotAuthorized))
    );

    // Invalid tier code.
    assert_eq!(
        w.cm().try_open_case(
            &w.gateway,
            &job_ref,
            &BytesN::from_array(&w.env, &[0x11; 32]),
            &BytesN::from_array(&w.env, &[0x22; 32]),
            &0, // invalid tier
            &FEE,
            &buyer_commit,
            &gw_commit,
        ),
        Err(Ok(Error::InvalidTier))
    );

    // Unknown case id.
    assert_eq!(w.cm().try_get_case(&42), Err(Ok(Error::CaseNotFound)));
    assert_eq!(
        w.cm()
            .try_reveal_seed(&42, &PARTY_BUYER, &BytesN::from_array(&w.env, &BUYER_SALT)),
        Err(Ok(Error::CaseNotFound))
    );
    assert_eq!(w.cm().try_close_bonding(&42), Err(Ok(Error::CaseNotFound)));
    assert_eq!(w.cm().try_get_seed(&42), Err(Ok(Error::CaseNotFound)));
}

#[test]
fn registry_errors() {
    let w = World::with_evaluators(&["alpha"], &[100_000_000]);
    let registry = w.registry();

    // Stake below minimum.
    let op = Address::generate(&w.env);
    mint(&w.env, &w.token_id, &op, MIN_STAKE - 1);
    assert_eq!(
        registry.try_register(
            &op,
            &(MIN_STAKE - 1),
            &test_id_commit(&w.env, 9),
            &Symbol::new(&w.env, "alpha"),
            &BytesN::from_array(&w.env, &[1u8; 32]),
            &String::from_str(&w.env, "https://node.example"),
        ),
        Err(Ok(Error::InsufficientStake))
    );

    // Non-canonical id_commit (>= r): the BN254 modulus bytes themselves.
    let r_bytes = [
        0x30u8, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58,
        0x5d, 0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00,
        0x00, 0x01,
    ];
    mint(&w.env, &w.token_id, &op, MIN_STAKE);
    assert_eq!(
        registry.try_register(
            &op,
            &MIN_STAKE,
            &BytesN::from_array(&w.env, &r_bytes),
            &Symbol::new(&w.env, "alpha"),
            &BytesN::from_array(&w.env, &[1u8; 32]),
            &String::from_str(&w.env, "https://node.example"),
        ),
        Err(Ok(Error::NonCanonicalField))
    );

    // Duplicate id_commit.
    let existing = w.evaluators[0].id_commit.clone();
    assert_eq!(
        registry.try_register(
            &op,
            &MIN_STAKE,
            &existing,
            &Symbol::new(&w.env, "alpha"),
            &BytesN::from_array(&w.env, &[1u8; 32]),
            &String::from_str(&w.env, "https://node.example"),
        ),
        Err(Ok(Error::CommitmentMismatch))
    );

    // Successful registration, then duplicate operator.
    registry.register(
        &op,
        &MIN_STAKE,
        &test_id_commit(&w.env, 9),
        &Symbol::new(&w.env, "alpha"),
        &BytesN::from_array(&w.env, &[1u8; 32]),
        &String::from_str(&w.env, "https://node.example"),
    );
    assert_eq!(
        registry.try_register(
            &op,
            &MIN_STAKE,
            &test_id_commit(&w.env, 10),
            &Symbol::new(&w.env, "alpha"),
            &BytesN::from_array(&w.env, &[2u8; 32]),
            &String::from_str(&w.env, "https://node.example"),
        ),
        Err(Ok(Error::AlreadyInitialized))
    );

    // Unknown operator queries.
    assert_eq!(
        registry.try_get_evaluator(&Address::generate(&w.env)),
        Err(Ok(Error::NotAuthorized))
    );
}

#[test]
fn insufficient_eligible() {
    // Tier low needs n = 4; with only 2 eligible evaluators the draw
    // exhausts the pool → InsufficientEligible (17).
    let w = World::with_evaluators(&["alpha", "beta"], &[100_000_000, 120_000_000]);
    let case_id = w.open_case(TIER_LOW);
    w.cm().reveal_seed(
        &case_id,
        &PARTY_BUYER,
        &BytesN::from_array(&w.env, &BUYER_SALT),
    );
    assert_eq!(
        w.cm().try_reveal_seed(
            &case_id,
            &PARTY_GATEWAY,
            &BytesN::from_array(&w.env, &GATEWAY_SALT)
        ),
        Err(Ok(Error::InsufficientEligible))
    );
}

#[test]
fn family_cap_unsatisfiable() {
    // 6 evaluators all from one family with cap f = 1 → the cap makes
    // n = 4 impossible → FamilyCapUnsatisfiable (18).
    let w = World::with_evaluators(
        &["same", "same", "same", "same", "same", "same"],
        &[
            100_000_000,
            120_000_000,
            130_000_000,
            110_000_000,
            140_000_000,
            90_000_000,
        ],
    );
    let case_id = w.open_case(TIER_LOW);
    w.cm().reveal_seed(
        &case_id,
        &PARTY_BUYER,
        &BytesN::from_array(&w.env, &BUYER_SALT),
    );
    assert_eq!(
        w.cm().try_reveal_seed(
            &case_id,
            &PARTY_GATEWAY,
            &BytesN::from_array(&w.env, &GATEWAY_SALT)
        ),
        Err(Ok(Error::FamilyCapUnsatisfiable))
    );
}

#[test]
fn deadline_error_on_bond() {
    let w = World::standard();
    let case_id = w.open_case(TIER_LOW);
    w.cm().reveal_seed(
        &case_id,
        &PARTY_BUYER,
        &BytesN::from_array(&w.env, &BUYER_SALT),
    );
    w.cm().reveal_seed(
        &case_id,
        &PARTY_GATEWAY,
        &BytesN::from_array(&w.env, &GATEWAY_SALT),
    );
    let case = w.get_case(case_id);
    let member = case.members.get(0).unwrap().clone();

    // Bonding before the deadline is fine, so jump past it first.
    w.env.ledger().set_sequence_number(case.deadlines.bond + 1);
    assert_eq!(
        w.cm().try_post_bond(&case_id, &member),
        Err(Ok(Error::DeadlinePassed))
    );
    // close_bonding exactly at the deadline is not allowed yet.
    w.env.ledger().set_sequence_number(case.deadlines.bond);
    assert_eq!(
        w.cm().try_close_bonding(&case_id),
        Err(Ok(Error::DeadlineNotReached))
    );
}

/// Two deployments must not share case ids: nullifiers and ballot proofs
/// bind the case id but not the contract, so ids start at the deploy ledger.
#[test]
fn case_ids_start_at_the_deployment_ledger() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_sequence_number(6_383_000);
    let a = Address::generate(&env);
    let id = env.register(CaseManager, (&a, &a, &a, &a, &a, &a, &a, &a, BOND));
    assert_eq!(
        CaseManagerClient::new(&env, &id).get_next_case_id(),
        6_383_000
    );
}

/// Rent is over 99% of the fee of a call that creates a record, and the
/// relayer's daily fee budget pays it. On a network with testnet's ~7-day
/// minimum TTL a new case must not buy any extra rent, and it must still
/// outlive its own claim window.
#[test]
fn case_record_buys_no_extra_rent() {
    const MIN_PERSISTENT_TTL: u32 = 120_960; // testnet state_archival setting
    let w = World::standard();
    w.env
        .ledger()
        .set_min_persistent_entry_ttl(MIN_PERSISTENT_TTL);
    let case_id = w.open_case(TIER_LOW);
    let ttl = w.env.as_contract(&w.case_manager_id, || {
        // `DataKey::Case(id)` as the host encodes it.
        w.env
            .storage()
            .persistent()
            .get_ttl(&(Symbol::new(&w.env, "Case"), case_id))
    });
    assert!(ttl < MIN_PERSISTENT_TTL, "extended past the minimum: {ttl}");
    let now = w.env.ledger().sequence();
    assert!(now + ttl > w.get_case(case_id).deadlines.claim);
}

/// TTL survival: the demo must outlive testnet archival windows. With the
/// operator's extensions (scripts/extend-ttl.sh) and periodic keeper calls the case and the evaluator stay
/// readable after 20 days of ledgers (instance + persistent TTLs are
/// extended to ~30 days whenever below ~7 days). The test Env's default
/// min persistent TTL is only 4096 ledgers, so this also proves every
/// extension targets an existing key (the host rejects missing ones).
#[test]
fn ttl_survives_20_days_with_periodic_calls() {
    use evalnet_registry::{TTL_EXTEND_TO_LEDGERS, TTL_THRESHOLD_LEDGERS};

    let w = World::standard();
    let case_id = w.open_case(TIER_LOW);
    let keeper = w.evaluators[0].operator.clone();

    // ~2 days of ledgers per step (5 s each), well below the ~7-day
    // extension threshold, so each keeper call re-extends to ~30 days.
    let step = TTL_THRESHOLD_LEDGERS / 4;
    let total: u32 = 345_600; // 20 days
    let mut top_ups: u32 = 0;
    let mut reached = w.env.ledger().sequence();
    while reached < total {
        reached += step;
        w.env.ledger().set_sequence_number(reached);
        // Registry keeper: state-changing, extends the instance TTL and
        // the evaluator record.
        mint(&w.env, &w.token_id, &keeper, 1);
        w.registry().top_up(&keeper, &1);
        top_ups += 1;
        // Case-manager keeper: reads the case in a state-changing call
        // (false while the seed deadline is in the future, cancels after
        // it, WrongPhase once terminal — all extend its entry).
        let _ = w.cm().try_cancel_if_seed_expired(&case_id);
        // The operator's extension; calls never renew this contract's code.
        w.env.deployer().extend_ttl(
            w.case_manager_id.clone(),
            TTL_THRESHOLD_LEDGERS,
            TTL_EXTEND_TO_LEDGERS,
        );
    }

    // 20 days in: the case and the evaluator are still readable.
    assert!(reached >= total);
    const { assert!(TTL_EXTEND_TO_LEDGERS > TTL_THRESHOLD_LEDGERS) };
    let case = w.get_case(case_id);
    assert_eq!(case.case_id, case_id);
    assert_eq!(case.phase, PHASE_CANCELLED, "seed deadline passed long ago");
    assert_eq!(case.fee, FEE);
    let view = w.registry().get_evaluator(&keeper);
    let initial = w
        .evaluators
        .iter()
        .find(|ev| ev.operator == keeper)
        .unwrap()
        .stake;
    assert_eq!(view.stake, initial + top_ups as i128);
    assert_eq!(view.status, STATUS_ACTIVE);
    // The full sortition input is still intact too.
    assert_eq!(w.registry().eligible().len(), w.evaluators.len() as u32);
    assert_eq!(w.cm().get_next_case_id(), 1);
}

#[test]
fn cancellation_needs_no_members_and_refunds_escrow_caller_too() {
    // The escrow can be the opener; the refund goes back to it.
    let w = World::standard();
    mint(&w.env, &w.token_id, &w.escrow, FEE);
    let case_id = w.cm().open_case(
        &w.escrow,
        &JobRef {
            chain: 4,
            contract: String::from_str(&w.env, "https://gw.example"),
            job_id: String::from_str(&w.env, "job-1"),
        },
        &BytesN::from_array(&w.env, &[0x11; 32]),
        &BytesN::from_array(&w.env, &[0x22; 32]),
        &TIER_LOW,
        &FEE,
        &sha256(&w.env, &BUYER_SALT),
        &sha256(&w.env, &GATEWAY_SALT),
    );
    let seed_deadline = w.get_case(case_id).deadlines.seed;
    w.env.ledger().set_sequence_number(seed_deadline + 1);
    assert!(w.cm().cancel_if_seed_expired(&case_id));
    assert_eq!(balance(&w.env, &w.token_id, &w.escrow), FEE);
}

/// T2-H2b requirement: when the case enters Committing, the committee
/// (and therefore the committee_root) MUST be the BONDED members only —
/// unbonded ones are removed. With a pool of exactly n candidates, one
/// refuser cannot be replaced: `close_bonding` proceeds with the bonded
/// members only, recomputes the root over their `id_commit`s and moves
/// the case to Committing.
#[test]
fn committing_committee_is_bonded_only() {
    // Exactly 4 evaluators across 4 families: the draw takes all of them
    // and leaves the pool empty, so a refuser cannot be replaced.
    let w = World::with_evaluators(
        &["alpha", "beta", "gamma", "delta"],
        &[100_000_000, 110_000_000, 120_000_000, 130_000_000],
    );
    let case_id = w.open_case(TIER_LOW);
    w.cm().reveal_seed(
        &case_id,
        &PARTY_BUYER,
        &BytesN::from_array(&w.env, &BUYER_SALT),
    );
    w.cm().reveal_seed(
        &case_id,
        &PARTY_GATEWAY,
        &BytesN::from_array(&w.env, &GATEWAY_SALT),
    );

    let case = w.get_case(case_id);
    let members = case.members.clone();
    let initial_root = case.committee_root.clone();
    assert_eq!(members.len(), 4);

    // Mirror the initial draw for the expected committee order.
    let seed = w.cm().get_seed(&case_id).to_array();
    let mut mirror = Mirror::new(&w.evaluators, seed, 4, 1);
    let expected_initial = mirror.draw_committee(&w.env, &[]).unwrap();
    assert_eq!(members, members_addrs(&w.env, &expected_initial));

    // Three bond, the refuser (members[0] per the replacement test) does
    // not. The pool is empty, so no replacement is possible.
    let refuser = members.get(0).unwrap().clone();
    let mut bonded: Vec<Address> = Vec::new(&w.env);
    for i in 1..members.len() {
        let m = members.get(i).unwrap();
        w.cm().post_bond(&case_id, &m);
        bonded.push_back(m.clone());
    }

    // Past the bond deadline: close_bonding drops the refuser and enters
    // Committing with the bonded members only.
    let case = w.get_case(case_id);
    w.env.ledger().set_sequence_number(case.deadlines.bond + 1);
    w.cm().close_bonding(&case_id);

    let case = w.get_case(case_id);
    assert_eq!(case.phase, PHASE_COMMITTING);
    assert_eq!(case.members.len(), 3, "unbonded member removed");
    assert!(!case.members.contains(&refuser));
    for m in bonded.iter() {
        assert!(
            case.members.contains(m),
            "every member must be a bonded member"
        );
    }
    for m in case.members.iter() {
        assert!(bonded.contains(m), "every bonded member must be a member");
    }
    // The root is recomputed over the bonded members' id_commits (in the
    // bonded-first order) and differs from the 4-member initial root.
    assert_ne!(case.committee_root, initial_root);
    let bonded_entries: SVec<MirrorEntry> = expected_initial
        .iter()
        .filter(|e| bonded.contains(&e.operator))
        .cloned()
        .collect();
    assert_eq!(case.members, members_addrs(&w.env, &bonded_entries));
    assert_eq!(case.committee_root, mirror_root(&w.env, &bonded_entries));
    assert_eq!(
        balance(&w.env, &w.token_id, &w.case_manager_id),
        FEE + 3 * BOND
    );
}

// ---------------------------------------------------------------------------
// PayoutPool claim integration (runs unconditionally with a mock verifier)
// ---------------------------------------------------------------------------

#[contract]
pub struct AcceptAllVerifier;

#[contractimpl]
impl AcceptAllVerifier {
    pub fn verify(
        _e: Env,
        _circuit: u32,
        _proof: Groth16Proof,
        _public_inputs: Vec<BytesN<32>>,
    ) -> Result<bool, Error> {
        Ok(true)
    }
}

struct PoolWorld {
    env: Env,
    token_id: Address,
    registry_id: Address,
    case_manager_id: Address,
    payout_pool_id: Address,
    gateway: Address,
    treasury: Address,
    evaluators: SVec<Address>,
}

impl PoolWorld {
    fn setup(set_depositor: bool) -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();

        let admin = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(admin.clone());
        let token_id = sac.address();

        let verifier_id = env.register(AcceptAllVerifier, ());
        let registry_id = env.register(
            EvaluatorRegistry,
            (admin.clone(), token_id.clone(), MIN_STAKE, EXIT_DELAY),
        );
        let payout_pool_id = env.register(
            PayoutPool,
            (admin.clone(), verifier_id.clone(), token_id.clone()),
        );
        let gateway = Address::generate(&env);
        let escrow = Address::generate(&env);
        let treasury = Address::generate(&env);
        let case_manager_id = env.register(
            CaseManager,
            (
                admin.clone(),
                registry_id.clone(),
                verifier_id,
                token_id.clone(),
                gateway.clone(),
                escrow,
                treasury.clone(),
                payout_pool_id.clone(),
                BOND,
            ),
        );
        EvaluatorRegistryClient::new(&env, &registry_id).set_case_manager(&case_manager_id);
        if set_depositor {
            PayoutPoolClient::new(&env, &payout_pool_id).set_depositor(&case_manager_id);
        }

        let registry = EvaluatorRegistryClient::new(&env, &registry_id);
        let mut evaluators = SVec::new();
        for (i, family) in ["alpha", "beta", "gamma", "delta"].iter().enumerate() {
            let operator = Address::generate(&env);
            mint(&env, &token_id, &operator, MIN_STAKE + BOND);
            registry.register(
                &operator,
                &MIN_STAKE,
                &test_id_commit(&env, i),
                &Symbol::new(&env, family),
                &BytesN::from_array(&env, &[(i as u8) + 1; 32]),
                &String::from_str(&env, "https://node.example"),
            );
            evaluators.push(operator);
        }

        Self {
            env,
            token_id,
            registry_id,
            case_manager_id,
            payout_pool_id,
            gateway,
            treasury,
            evaluators,
        }
    }

    fn cm(&self) -> CaseManagerClient<'_> {
        CaseManagerClient::new(&self.env, &self.case_manager_id)
    }

    fn pool(&self) -> PayoutPoolClient<'_> {
        PayoutPoolClient::new(&self.env, &self.payout_pool_id)
    }

    fn all_balances_sum(&self) -> i128 {
        let mut total = balance(&self.env, &self.token_id, &self.registry_id)
            + balance(&self.env, &self.token_id, &self.case_manager_id)
            + balance(&self.env, &self.token_id, &self.payout_pool_id)
            + balance(&self.env, &self.token_id, &self.gateway)
            + balance(&self.env, &self.token_id, &self.treasury);
        for op in &self.evaluators {
            total += balance(&self.env, &self.token_id, op);
        }
        total
    }

    /// Drives a low-tier case to PASS 3-1 and returns (case_id, winner_nullifiers).
    fn run_to_finalized_pass(&self) -> (u64, SVec<BytesN<32>>) {
        mint(&self.env, &self.token_id, &self.gateway, FEE);
        let case_id = self.cm().open_case(
            &self.gateway,
            &JobRef {
                chain: 4,
                contract: String::from_str(&self.env, "https://gw.example"),
                job_id: String::from_str(&self.env, "job-pool"),
            },
            &BytesN::from_array(&self.env, &[0x11; 32]),
            &BytesN::from_array(&self.env, &[0x22; 32]),
            &TIER_LOW,
            &FEE,
            &sha256(&self.env, &BUYER_SALT),
            &sha256(&self.env, &GATEWAY_SALT),
        );
        self.cm().reveal_seed(
            &case_id,
            &PARTY_BUYER,
            &BytesN::from_array(&self.env, &BUYER_SALT),
        );
        self.cm().reveal_seed(
            &case_id,
            &PARTY_GATEWAY,
            &BytesN::from_array(&self.env, &GATEWAY_SALT),
        );
        let case = self.cm().get_case(&case_id);
        for m in case.members.iter() {
            self.cm().post_bond(&case_id, &m);
        }

        let dummy_proof = Groth16Proof {
            a: BytesN::from_array(&self.env, &[0x11; 64]),
            b: BytesN::from_array(&self.env, &[0x22; 128]),
            c: BytesN::from_array(&self.env, &[0x33; 64]),
        };
        let votes = [1u32, 1, 1, 0];
        let mut nullifiers = SVec::new();
        for (idx, vote) in votes.iter().enumerate() {
            let mut n_bytes = [0u8; 32];
            n_bytes[31] = (idx + 10) as u8;
            let nullifier = BytesN::from_array(&self.env, &n_bytes);
            let mut s_bytes = [0u8; 32];
            s_bytes[31] = (idx + 50) as u8;
            let salt = BytesN::from_array(&self.env, &s_bytes);
            let vote_commit = poseidon_vote_commit(&self.env, *vote, &s_bytes, &n_bytes);
            self.cm()
                .commit_ballot(&case_id, &nullifier, &vote_commit, &dummy_proof);
            nullifiers.push((nullifier, salt, *vote));
        }
        for (nullifier, salt, vote) in &nullifiers {
            self.cm().reveal_ballot(&case_id, nullifier, vote, salt);
        }
        assert_eq!(self.cm().finalize(&case_id), 1);
        assert_eq!(self.cm().get_case(&case_id).phase, PHASE_FINALIZED);
        let winners = self.cm().get_winners(&case_id);
        let mut out = SVec::new();
        for w in winners.iter() {
            out.push(w);
        }
        (case_id, out)
    }
}

fn poseidon_vote_commit(env: &Env, vote: u32, salt: &[u8; 32], nullifier: &[u8; 32]) -> BytesN<32> {
    use soroban_poseidon::poseidon_hash;
    use soroban_sdk::{crypto::bn254::Bn254Fr, U256};

    let mut vote_bytes = [0u8; 32];
    vote_bytes[31] = vote as u8;
    let inputs = vec![
        env,
        U256::from_be_bytes(env, &Bytes::from_array(env, &vote_bytes)),
        U256::from_be_bytes(env, &Bytes::from_array(env, salt)),
        U256::from_be_bytes(env, &Bytes::from_array(env, nullifier)),
    ];
    let out = poseidon_hash::<4, Bn254Fr>(env, &inputs);
    BytesN::try_from(out.to_be_bytes()).unwrap()
}

fn dummy_proof(env: &Env) -> Groth16Proof {
    Groth16Proof {
        a: BytesN::from_array(env, &[0x11; 64]),
        b: BytesN::from_array(env, &[0x22; 128]),
        c: BytesN::from_array(env, &[0x33; 64]),
    }
}

#[test]
fn claim_transfers_to_pool_inserts_leaves_and_conserves_tokens() {
    let w = PoolWorld::setup(true);
    let total_before = w.all_balances_sum();
    let (case_id, winners) = w.run_to_finalized_pass();
    let total_with_fee = total_before + FEE;
    assert_eq!(w.all_balances_sum(), total_with_fee);

    let per_winner_payout = BOND + FEE / 3;
    let treasury_share = BOND + (FEE - 3 * (FEE / 3));
    assert_eq!(balance(&w.env, &w.token_id, &w.treasury), treasury_share);
    assert_eq!(
        balance(&w.env, &w.token_id, &w.case_manager_id),
        3 * per_winner_payout
    );

    let commit0 = test_id_commit(&w.env, 100);
    let commit1 = test_id_commit(&w.env, 101);
    let proof = dummy_proof(&w.env);

    w.cm().claim(&case_id, &winners[0], &commit0, &proof);
    w.cm().claim(&case_id, &winners[1], &commit1, &proof);

    // Double claim fails and inserts no second leaf.
    assert_eq!(
        w.cm()
            .try_claim(&case_id, &winners[0], &test_id_commit(&w.env, 199), &proof),
        Err(Ok(Error::AlreadyClaimed))
    );
    assert_eq!(w.pool().next_index(), 2);
    assert_eq!(w.pool().total_notes(), 2 * per_winner_payout);
    assert_eq!(
        balance(&w.env, &w.token_id, &w.payout_pool_id),
        2 * per_winner_payout
    );
    assert_eq!(
        w.pool().get_leaves(&0, &10),
        vec![&w.env, commit0.clone(), commit1.clone()]
    );
    assert_eq!(
        balance(&w.env, &w.token_id, &w.case_manager_id),
        per_winner_payout
    );

    // Sweep pays the remaining unclaimed winner to treasury.
    let case = w.cm().get_case(&case_id);
    w.env.ledger().set_sequence_number(case.deadlines.claim + 1);
    w.cm().sweep_unclaimed(&case_id);

    assert_eq!(balance(&w.env, &w.token_id, &w.case_manager_id), 0);
    assert_eq!(
        balance(&w.env, &w.token_id, &w.treasury),
        treasury_share + per_winner_payout
    );
    assert_eq!(w.all_balances_sum(), total_with_fee);
}

#[test]
fn claim_with_pool_depositor_not_set_fails_unclaimed_and_moves_no_money() {
    let w = PoolWorld::setup(false);
    let (case_id, winners) = w.run_to_finalized_pass();
    let per_winner_payout = BOND + FEE / 3;
    let cm_before = balance(&w.env, &w.token_id, &w.case_manager_id);
    assert_eq!(cm_before, 3 * per_winner_payout);
    assert_eq!(balance(&w.env, &w.token_id, &w.payout_pool_id), 0);

    let commit0 = test_id_commit(&w.env, 100);
    let proof = dummy_proof(&w.env);

    // Pool insert fails (DepositorNotSet) → whole claim fails, no money moves.
    assert!(w
        .cm()
        .try_claim(&case_id, &winners[0], &commit0, &proof)
        .is_err());
    assert_eq!(balance(&w.env, &w.token_id, &w.payout_pool_id), 0);
    assert_eq!(balance(&w.env, &w.token_id, &w.case_manager_id), cm_before);
    assert_eq!(w.pool().next_index(), 0);
    assert_eq!(w.pool().total_notes(), 0);
    assert_eq!(w.pool().get_leaves(&0, &10).len(), 0);

    // Once depositor is set, the same winner's claim succeeds (it remained unclaimed).
    w.pool().set_depositor(&w.case_manager_id);
    w.cm().claim(&case_id, &winners[0], &commit0, &proof);
    assert_eq!(w.pool().next_index(), 1);
    assert_eq!(w.pool().total_notes(), per_winner_payout);
    assert_eq!(
        balance(&w.env, &w.token_id, &w.payout_pool_id),
        per_winner_payout
    );
    assert_eq!(
        balance(&w.env, &w.token_id, &w.case_manager_id),
        cm_before - per_winner_payout
    );
}

#[test]
fn claim_with_zero_payout_skips_pool_and_marks_claimed() {
    let w = PoolWorld::setup(true);
    let (case_id, winners) = w.run_to_finalized_pass();
    let cm_before = balance(&w.env, &w.token_id, &w.case_manager_id);

    // Force per_winner_payout = 0 to cover the 0-payout guard in claim.
    w.env.as_contract(&w.case_manager_id, || {
        let key = (Symbol::new(&w.env, "Case"), case_id);
        let mut case: CaseData = w.env.storage().persistent().get(&key).unwrap();
        case.per_winner_payout = 0;
        w.env.storage().persistent().set(&key, &case);
    });

    let commit0 = test_id_commit(&w.env, 100);
    let proof = dummy_proof(&w.env);
    w.cm().claim(&case_id, &winners[0], &commit0, &proof);

    // Neither token transfer nor pool.insert happened.
    assert_eq!(balance(&w.env, &w.token_id, &w.payout_pool_id), 0);
    assert_eq!(balance(&w.env, &w.token_id, &w.case_manager_id), cm_before);
    assert_eq!(w.pool().next_index(), 0);
    assert_eq!(w.pool().total_notes(), 0);

    // Claimed was still marked, so a second claim is rejected.
    assert_eq!(
        w.cm().try_claim(&case_id, &winners[0], &commit0, &proof),
        Err(Ok(Error::AlreadyClaimed))
    );
}
