//! E2E tests (T2-H2b): the full low-tier case lifecycle with REAL Groth16
//! proofs — no mocks. Open → seeds → draw → bonds → real ballot proofs
//! (the nodes' own prove-worker.mjs with the canonical circuits/keys) →
//! commit ×4 → reveal ×4 → finalize → real claim proofs → a real private
//! withdrawal → sweep → conservation.
//!
//! Skips (with a printed reason) when node or packages/zk/dist is missing;
//! under CI that is a failure.

mod support;

use std::vec::Vec as SVec;

use evalnet_case_manager::{CaseManager, CaseManagerClient};
use evalnet_payout_pool::{PayoutPool, PayoutPoolClient};
use evalnet_registry::{EvaluatorRegistry, EvaluatorRegistryClient};
use evalnet_shared::{
    CaseView, Error, Groth16Proof, JobRef, PARTY_BUYER, PARTY_GATEWAY, PHASE_COMMITTING,
    PHASE_FINALIZED, PHASE_REVEALING, TIER_LOW,
};
use groth16_verifier::{Groth16Verifier, Groth16VerifierClient};
use serde_json::json;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::{Client as TokenClient, StellarAssetClient},
    vec, Address, BytesN, Env, String as SString, Symbol,
};
use support::{be32_to_dec, dec_to_be32, hex_of, id_commit, prove, sha256, verification_keys};

const FEE: i128 = 5_000_000; // 0.5 USDC (7 decimals)
const BOND: i128 = 1_000_000;
const MIN_STAKE: i128 = 50_000_000;
const EXIT_DELAY: u32 = 100;

const BUYER_SALT: [u8; 32] = [0xa7; 32];
const GATEWAY_SALT: [u8; 32] = [0x5c; 32];

/// Evaluator secret keys (small → id_commit = Poseidon(sk) is canonical).
const SKS: [u64; 4] = [11, 22, 33, 44];
/// Votes per member slot: 3 approve, 1 reject → PASS 3-1.
const VOTES: [u32; 4] = [1, 1, 1, 0];

/// Skips the test (with a printed reason) when node or artifacts are absent.
macro_rules! require_e2e_env {
    () => {
        if let Some(reason) = support::skip_reason() {
            eprintln!("skipping e2e: {reason}");
            return;
        }
    };
}

// ---------------------------------------------------------------------------
// World
// ---------------------------------------------------------------------------

struct World {
    env: Env,
    token_id: Address,
    registry_id: Address,
    verifier_id: Address,
    case_manager_id: Address,
    payout_pool_id: Address,
    gateway: Address,
    treasury: Address,
    /// All registered evaluators with their secret keys (registration order).
    evaluators: SVec<(Address, u64)>,
}

impl World {
    /// 4 evaluators across 4 distinct families (tier low: n=4, f=1, so the
    /// draw needs all four families). `id_commit = Poseidon(sk)` computed
    /// ON-CHAIN via the verifier's exported poseidon_hash, so the ballot
    /// circuit's membership check matches the registry leaves.
    fn setup() -> World {
        Self::setup_with_depositor(true)
    }

    fn setup_with_depositor(set_depositor: bool) -> World {
        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();

        let admin = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(admin.clone());
        let token_id = sac.address();

        // Verifier with the canonical vks — the SAME setup prove-worker
        // proves with.
        let (ballot_vk, claim_vk, withdraw_vk) = verification_keys(&env);
        let verifier_id = env.register(
            Groth16Verifier,
            (admin.clone(), ballot_vk, claim_vk, withdraw_vk),
        );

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
        if set_depositor {
            PayoutPoolClient::new(&env, &payout_pool_id).set_depositor(&case_manager_id);
        }

        let registry = EvaluatorRegistryClient::new(&env, &registry_id);
        let families = ["alpha", "beta", "gamma", "delta"];
        let stakes: [i128; 4] = [100_000_000, 110_000_000, 120_000_000, 130_000_000];
        let mut evaluators = SVec::new();
        for (i, family) in families.iter().enumerate() {
            let operator = Address::generate(&env);
            StellarAssetClient::new(&env, &token_id).mint(&operator, &(stakes[i] + BOND));
            let sk = SKS[i];
            let id_commit = id_commit(&env, &verifier_id, sk);
            registry.register(
                &operator,
                &stakes[i],
                &id_commit,
                &Symbol::new(&env, family),
                &BytesN::from_array(&env, &[(i as u8) + 1; 32]),
                &SString::from_str(&env, "https://node.example"),
            );
            evaluators.push((operator, sk));
        }

        World {
            env,
            token_id,
            registry_id,
            verifier_id,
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

    fn balance(&self, who: &Address) -> i128 {
        TokenClient::new(&self.env, &self.token_id).balance(who)
    }

    fn all_balances_sum(&self) -> i128 {
        let mut total = self.balance(&self.registry_id)
            + self.balance(&self.case_manager_id)
            + self.balance(&self.payout_pool_id)
            + self.balance(&self.gateway)
            + self.balance(&self.treasury);
        for (op, _) in &self.evaluators {
            total += self.balance(op);
        }
        total
    }

    fn sk_of(&self, operator: &Address) -> u64 {
        self.evaluators
            .iter()
            .find(|(op, _)| op == operator)
            .expect("member must be a registered evaluator")
            .1
    }

    fn open_drawn_case(&self) -> (u64, CaseView) {
        StellarAssetClient::new(&self.env, &self.token_id).mint(&self.gateway, &FEE);
        let case_id = self.cm().open_case(
            &self.gateway,
            &JobRef {
                chain: 4, // web2
                contract: SString::from_str(&self.env, "https://gw.example"),
                job_id: SString::from_str(&self.env, "job-1"),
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
        assert_eq!(case.members.len(), 4);
        (case_id, case)
    }

    fn open_seeded_case(&self) -> (u64, CaseView) {
        let (case_id, case) = self.open_drawn_case();
        // Everyone bonds → Committing (the ballot window opens).
        for i in 0..case.members.len() {
            self.cm().post_bond(&case_id, &case.members.get(i).unwrap());
        }
        let case = self.cm().get_case(&case_id);
        assert_eq!(case.phase, PHASE_COMMITTING);
        (case_id, case)
    }

    /// Real ballot proof for member slot `idx` with `vote` and `salt`.
    fn prove_ballot(
        &self,
        case_id: u64,
        case: &CaseView,
        idx: usize,
        vote: u32,
        salt: u64,
    ) -> (Groth16Proof, SVec<[u8; 32]>) {
        support::prove_ballot(
            &self.env,
            &self.registry_id,
            case_id,
            case,
            &self.evaluators,
            idx,
            vote,
            salt,
        )
    }

    /// Real claim proof for `sk` claiming `amount`.
    fn prove_claim(
        &self,
        case_id: u64,
        sk: u64,
        note_secret: u64,
        amount: i128,
    ) -> (Groth16Proof, SVec<[u8; 32]>) {
        support::prove_claim(&self.env, case_id, sk, note_secret, amount)
    }
}

// ---------------------------------------------------------------------------
// Test 1: PASS 3-1 happy path + rejection paths + sweep + conservation
// ---------------------------------------------------------------------------

#[test]
fn e2e_pass_full_lifecycle_with_real_proofs() {
    require_e2e_env!();
    let w = World::setup();
    let (case_id, case) = w.open_seeded_case();
    let total_tokens = w.all_balances_sum();
    let root_hex = hex_of(&case.committee_root.to_array());

    // --- commit ×4 with real ballot proofs ------------------------------
    // (rejection checks run mid-loop, while the phase is still Committing)
    let mut nullifiers = SVec::<[u8; 32]>::new();
    let mut salts = [0u64; 4];
    for idx in 0..4usize {
        let salt = 1_000 + idx as u64;
        salts[idx] = salt;
        let (proof, pub_inputs) = w.prove_ballot(case_id, &case, idx, VOTES[idx], salt);
        // The proof's committee_root public input must equal the case's.
        assert_eq!(
            hex_of(&pub_inputs[1]),
            root_hex,
            "witness root must equal the on-chain committee root"
        );
        let nullifier = BytesN::from_array(&w.env, &pub_inputs[2]);
        let vote_commit = BytesN::from_array(&w.env, &pub_inputs[3]);
        w.cm()
            .commit_ballot(&case_id, &nullifier, &vote_commit, &proof);
        nullifiers.push(pub_inputs[2]);

        if idx == 0 {
            // Double commit (same nullifier, same proof) → NullifierUsed (10).
            assert_eq!(
                w.cm()
                    .try_commit_ballot(&case_id, &nullifier, &vote_commit, &proof),
                Err(Ok(Error::NullifierUsed))
            );
        }
        if idx == 1 {
            // Wrong-root ballot: a proof that is internally VALID but for
            // a DIFFERENT committee root must be rejected with
            // InvalidProof (11) when verified against the case root. The
            // fake committee replaces member 1's leaf with Poseidon(99)
            // (computed on-chain) so the witness itself is consistent.
            let verifier = Groth16VerifierClient::new(&w.env, &w.verifier_id);
            let fake_id_commit = verifier.poseidon_hash(&vec![
                &w.env,
                BytesN::from_array(&w.env, &dec_to_be32("99")),
            ]);
            let registry = EvaluatorRegistryClient::new(&w.env, &w.registry_id);
            let mut fake_commits = SVec::new();
            for i in 0..case.members.len() {
                if i == 1 {
                    fake_commits.push(be32_to_dec(&fake_id_commit.to_array()));
                } else {
                    let ev = registry.get_evaluator(&case.members.get(i).unwrap());
                    fake_commits.push(be32_to_dec(&ev.id_commit.to_array()));
                }
            }
            let (wrong_proof, wrong_pub) = prove(
                &w.env,
                "ballot",
                json!({
                    "caseId": case_id.to_string(),
                    "sk": "99",
                    "vote": "1",
                    "salt": "777",
                    "idCommits": fake_commits,
                    "memberIndex": "1",
                }),
            );
            assert_ne!(
                wrong_pub[2], nullifiers[0],
                "fresh nullifier for a new ballot"
            );
            assert_eq!(
                w.cm().try_commit_ballot(
                    &case_id,
                    &BytesN::from_array(&w.env, &wrong_pub[2]),
                    &BytesN::from_array(&w.env, &wrong_pub[3]),
                    &wrong_proof,
                ),
                Err(Ok(Error::InvalidProof))
            );
        }
    }
    let case = w.cm().get_case(&case_id);
    assert_eq!(
        case.phase, PHASE_REVEALING,
        "last commit opens the reveal window"
    );

    // --- reveal ×4 -------------------------------------------------------
    for idx in 0..4usize {
        // Mismatched reveal on member 0 first (wrong salt) → CommitmentMismatch.
        if idx == 0 {
            assert_eq!(
                w.cm().try_reveal_ballot(
                    &case_id,
                    &BytesN::from_array(&w.env, &nullifiers[0]),
                    &VOTES[0],
                    &BytesN::from_array(&w.env, &dec_to_be32(&(salts[0] + 1).to_string())),
                ),
                Err(Ok(Error::CommitmentMismatch))
            );
        }
        w.cm().reveal_ballot(
            &case_id,
            &BytesN::from_array(&w.env, &nullifiers[idx]),
            &VOTES[idx],
            &BytesN::from_array(&w.env, &dec_to_be32(&salts[idx].to_string())),
        );
    }

    // --- finalize: PASS 3-1 ----------------------------------------------
    let outcome = w.cm().finalize(&case_id);
    assert_eq!(outcome, 1, "PASS");
    let case = w.cm().get_case(&case_id);
    assert_eq!(case.phase, PHASE_FINALIZED);
    assert_eq!(case.outcome, 1);
    assert_eq!((case.approve, case.reject), (3, 1));

    // Settlement: winners = 3 approve voters.
    // payout = bond + floor(fee / 3) = 1_000_000 + 1_666_666
    // treasury = loser bond (1_000_000) + fee remainder (2)
    let per_winner_payout: i128 = BOND + FEE / 3;
    assert_eq!(per_winner_payout, 2_666_666);
    // Nodes read the claim amount from get_case; it must equal what claim checks.
    assert_eq!(case.per_winner_payout, per_winner_payout);
    let fee_remainder = FEE - 3 * (FEE / 3);
    let treasury_share = BOND + fee_remainder; // loser forfeits its bond
    assert_eq!(treasury_share, 1_000_002);
    assert_eq!(w.balance(&w.treasury), treasury_share);
    assert_eq!(
        w.balance(&w.case_manager_id),
        FEE + 4 * BOND - treasury_share
    );

    // --- claims with real claim proofs -----------------------------------
    // Winners: slots 0,1,2 (vote 1). Loser: slot 3 (vote 0).
    let winner_sk = |idx: usize| w.sk_of(&case.members.get(idx as u32).unwrap());
    let loser_sk = winner_sk(3);

    // Claim winners 0 and 1; winner 2 stays unclaimed (for the sweep).
    let mut claimed_commits = SVec::new();
    for (idx, nullifier) in nullifiers.iter().enumerate().take(2) {
        let sk = winner_sk(idx);
        let (proof, pub_inputs) = w.prove_claim(case_id, sk, 42_000 + sk, per_winner_payout);
        assert_eq!(pub_inputs[3], dec_to_be32(&per_winner_payout.to_string()));
        assert_eq!(
            &pub_inputs[1], nullifier,
            "claim nullifier = Poseidon(sk, case_id) must equal the ballot nullifier"
        );
        let commit = BytesN::from_array(&w.env, &pub_inputs[2]);
        w.cm().claim(
            &case_id,
            &BytesN::from_array(&w.env, nullifier),
            &commit,
            &proof,
        );
        claimed_commits.push(commit);
    }
    // Winner 0 double-claim (fresh note) → AlreadyClaimed (16), inserts no second leaf.
    let (proof_a, pub_a) = w.prove_claim(case_id, winner_sk(0), 42_011, per_winner_payout);
    assert_eq!(
        w.cm().try_claim(
            &case_id,
            &BytesN::from_array(&w.env, &nullifiers[0]),
            &BytesN::from_array(&w.env, &pub_a[2]),
            &proof_a,
        ),
        Err(Ok(Error::AlreadyClaimed))
    );
    assert_eq!(w.pool().next_index(), 2);

    // Loser claim (valid proof, nullifier not a winner) → NotWinner (15).
    let (loser_proof, loser_pub) = w.prove_claim(case_id, loser_sk, 42_099, per_winner_payout);
    assert_eq!(
        w.cm().try_claim(
            &case_id,
            &BytesN::from_array(&w.env, &loser_pub[1]), // claim nullifier is public input [1]
            &BytesN::from_array(&w.env, &loser_pub[2]),
            &loser_proof,
        ),
        Err(Ok(Error::NotWinner))
    );
    assert_eq!(w.pool().next_index(), 2);

    // Claimed funds moved to the pool; CaseManager keeps only the unclaimed winner's payout.
    assert_eq!(w.balance(&w.payout_pool_id), 2 * per_winner_payout);
    assert_eq!(w.pool().total_notes(), 2 * per_winner_payout);
    assert_eq!(
        w.pool().get_leaves(&0, &10),
        vec![
            &w.env,
            claimed_commits[0].clone(),
            claimed_commits[1].clone()
        ]
    );
    assert_eq!(
        w.balance(&w.case_manager_id),
        FEE + 4 * BOND - treasury_share - 2 * per_winner_payout
    );
    assert_eq!(w.balance(&w.treasury), treasury_share);

    // --- private withdrawal of winner 0's note to a fresh address ---------
    let recipient = Address::generate(&w.env);
    let leaves: SVec<String> = claimed_commits
        .iter()
        .map(|c| be32_to_dec(&c.to_array()))
        .collect();
    let (wd_proof, wd_inputs) = prove(
        &w.env,
        "withdraw",
        json!({
            "noteSecret": (42_000 + winner_sk(0)).to_string(),
            "ballotNullifier": be32_to_dec(&nullifiers[0]),
            "amount": per_winner_payout.to_string(),
            "recipient": be32_to_dec(&w.pool().recipient_hash(&recipient).to_array()),
            "leaves": leaves,
        }),
    );
    let root = w.pool().get_root();
    assert_eq!(BytesN::from_array(&w.env, &wd_inputs[0]), root);
    let note_nullifier = BytesN::from_array(&w.env, &wd_inputs[1]);
    // A relayer that swaps in its own address or another amount gets nothing.
    let thief = Address::generate(&w.env);
    for (to, amount) in [
        (&thief, per_winner_payout),
        (&recipient, per_winner_payout + 1),
    ] {
        assert!(w
            .pool()
            .try_withdraw(&root, &note_nullifier, to, &amount, &wd_proof)
            .is_err());
    }
    assert_eq!(w.balance(&thief), 0);
    w.pool().withdraw(
        &root,
        &note_nullifier,
        &recipient,
        &per_winner_payout,
        &wd_proof,
    );
    assert_eq!(w.balance(&recipient), per_winner_payout);
    assert!(w
        .pool()
        .try_withdraw(
            &root,
            &note_nullifier,
            &recipient,
            &per_winner_payout,
            &wd_proof
        )
        .is_err());
    assert_eq!(w.balance(&recipient), per_winner_payout);
    assert_eq!(w.balance(&w.payout_pool_id), per_winner_payout);

    // --- sweep unclaimed (winner 2) after the claim deadline -------------
    let case = w.cm().get_case(&case_id);
    w.env.ledger().set_sequence_number(case.deadlines.claim + 1);
    w.cm().sweep_unclaimed(&case_id);
    assert_eq!(
        w.balance(&w.treasury),
        treasury_share + per_winner_payout,
        "the unclaimed winner amount goes to the treasury"
    );
    // Sweep is idempotent.
    w.cm().sweep_unclaimed(&case_id);
    assert_eq!(w.balance(&w.treasury), treasury_share + per_winner_payout);

    // --- conservation: pool holds claimed notes, CaseManager keeps nothing ---
    assert_eq!(w.balance(&w.case_manager_id), 0);
    assert_eq!(w.pool().next_index(), 2);
    assert_eq!(w.pool().total_notes(), per_winner_payout);
    assert_eq!(w.balance(&w.payout_pool_id), per_winner_payout);
    assert_eq!(
        w.pool().get_leaves(&0, &10),
        vec![
            &w.env,
            claimed_commits[0].clone(),
            claimed_commits[1].clone()
        ]
    );
    assert_eq!(
        w.all_balances_sum() + w.balance(&recipient),
        total_tokens,
        "conservation: sum of all balances before equals after"
    );

    // Winners view: the three approve voters' nullifiers.
    let winners = w.cm().get_winners(&case_id);
    assert_eq!(winners.len(), 3);
}

// ---------------------------------------------------------------------------
// Test 2: INCONCLUSIVE — winners are ALL revealed members (any vote)
// ---------------------------------------------------------------------------

#[test]
fn e2e_inconclusive_all_revealed_win_and_claim() {
    require_e2e_env!();
    let w = World::setup();
    let (case_id, case) = w.open_seeded_case();
    let total_tokens = w.all_balances_sum();

    // commit ×4 (only reveals count for the tally, but a reveal must
    // match the committed (vote, salt) — commit the intended votes)
    let mut nullifiers = SVec::<[u8; 32]>::new();
    let reveal_salts = [3_000u64, 3_001];
    let commit_votes = [1u32, 0, 1, 0]; // members 0/1 will reveal these votes
    for idx in 0..4usize {
        // Members 0/1 will reveal with `reveal_salts`; members 2/3 never
        // reveal. Commit and reveal must use the SAME salt per member.
        let salt = if idx < 2 {
            reveal_salts[idx]
        } else {
            9_000 + idx as u64
        };
        let (proof, pub_inputs) = w.prove_ballot(case_id, &case, idx, commit_votes[idx], salt);
        let nullifier = BytesN::from_array(&w.env, &pub_inputs[2]);
        w.cm().commit_ballot(
            &case_id,
            &nullifier,
            &BytesN::from_array(&w.env, &pub_inputs[3]),
            &proof,
        );
        nullifiers.push(pub_inputs[2]);
    }

    // Finalize before the reveal deadline with only some revealed is too
    // early (not all revealed yet).
    assert_eq!(
        w.cm().try_finalize(&case_id),
        Err(Ok(Error::DeadlineNotReached))
    );

    // Reveal a 1-1 split: approve(1) vs reject(0) → INCONCLUSIVE.
    let reveal_votes = [1u32, 0u32];
    for (idx, vote) in reveal_votes.iter().enumerate() {
        w.cm().reveal_ballot(
            &case_id,
            &BytesN::from_array(&w.env, &nullifiers[idx]),
            vote,
            &BytesN::from_array(&w.env, &dec_to_be32(&reveal_salts[idx].to_string())),
        );
    }

    // Past the reveal deadline (members 3/4 never revealed): finalize.
    let case = w.cm().get_case(&case_id);
    w.env
        .ledger()
        .set_sequence_number(case.deadlines.reveal + 1);
    let outcome = w.cm().finalize(&case_id);
    assert_eq!(outcome, 3, "INCONCLUSIVE");

    // Winners = ALL revealed members, whatever they voted (slots 0 and 1).
    // payout = bond + floor(fee / 2); treasury = 2 forfeited bonds.
    let per_winner_payout: i128 = BOND + FEE / 2;
    assert_eq!(per_winner_payout, 3_500_000);
    let treasury_share = 2 * BOND;
    assert_eq!(w.balance(&w.treasury), treasury_share);
    assert_eq!(
        w.balance(&w.case_manager_id),
        FEE + 4 * BOND - treasury_share
    );

    // Both revealed members claim with real claim proofs — the reject
    // voter (vote 0) wins on INCONCLUSIVE too.
    let mut claimed_commits = SVec::new();
    for (idx, vote) in reveal_votes.iter().enumerate() {
        let sk = w.sk_of(&case.members.get(idx as u32).unwrap());
        let (proof, pub_inputs) =
            w.prove_claim(case_id, sk, 43_000 + *vote as u64, per_winner_payout);
        let commit = BytesN::from_array(&w.env, &pub_inputs[2]);
        w.cm().claim(
            &case_id,
            &BytesN::from_array(&w.env, &nullifiers[idx]),
            &commit,
            &proof,
        );
        claimed_commits.push(commit);
    }

    assert_eq!(w.pool().next_index(), 2);
    assert_eq!(w.pool().total_notes(), 2 * per_winner_payout);
    assert_eq!(w.balance(&w.payout_pool_id), 2 * per_winner_payout);
    assert_eq!(
        w.pool().get_leaves(&0, &10),
        vec![
            &w.env,
            claimed_commits[0].clone(),
            claimed_commits[1].clone()
        ]
    );
    assert_eq!(
        w.balance(&w.case_manager_id),
        0,
        "CaseManager keeps nothing of the claimed part"
    );
    assert_eq!(w.balance(&w.treasury), treasury_share);
    assert_eq!(
        w.all_balances_sum(),
        total_tokens,
        "conservation after INCONCLUSIVE claims"
    );
}

/// A committee reduced by an unreplaceable bond refuser has only three
/// bonds. The vacant fourth seat must not create a phantom forfeiture.
#[test]
fn e2e_reduced_committee_conserves_without_vacant_bond() {
    require_e2e_env!();
    let w = World::setup();
    let (case_id, case) = w.open_drawn_case();
    let total_tokens = w.all_balances_sum();
    for idx in 1..case.members.len() {
        w.cm().post_bond(&case_id, &case.members.get(idx).unwrap());
    }
    w.env.ledger().set_sequence_number(case.deadlines.bond + 1);
    w.cm().close_bonding(&case_id);
    let case = w.cm().get_case(&case_id);
    assert_eq!(case.phase, PHASE_COMMITTING);
    assert_eq!(case.members.len(), 3);

    // Three real ballots; only the first two are revealed. Two approves do
    // not reach the low-tier threshold of three, so this is INCONCLUSIVE
    // and both revealed members win. Only the third (actual) bond is lost.
    let mut nullifiers = SVec::<[u8; 32]>::new();
    for idx in 0..3usize {
        let vote = if idx < 2 { 1 } else { 0 };
        let (proof, inputs) = w.prove_ballot(case_id, &case, idx, vote, 5_000 + idx as u64);
        w.cm().commit_ballot(
            &case_id,
            &BytesN::from_array(&w.env, &inputs[2]),
            &BytesN::from_array(&w.env, &inputs[3]),
            &proof,
        );
        nullifiers.push(inputs[2]);
    }
    for (idx, nullifier) in nullifiers.iter().enumerate().take(2) {
        w.cm().reveal_ballot(
            &case_id,
            &BytesN::from_array(&w.env, nullifier),
            &1,
            &BytesN::from_array(&w.env, &dec_to_be32(&(5_000 + idx).to_string())),
        );
    }
    let case = w.cm().get_case(&case_id);
    w.env
        .ledger()
        .set_sequence_number(case.deadlines.reveal + 1);
    assert_eq!(w.cm().finalize(&case_id), 3, "INCONCLUSIVE");

    let per_winner_payout = BOND + FEE / 2;
    assert_eq!(w.balance(&w.treasury), BOND, "one actual forfeited bond");
    assert_eq!(w.balance(&w.case_manager_id), 2 * per_winner_payout);

    let mut claimed_commits = SVec::new();
    for (idx, nullifier) in nullifiers.iter().enumerate().take(2) {
        let sk = w.sk_of(&case.members.get(idx as u32).unwrap());
        let (proof, inputs) = w.prove_claim(case_id, sk, 45_000 + sk, per_winner_payout);
        let commit = BytesN::from_array(&w.env, &inputs[2]);
        w.cm().claim(
            &case_id,
            &BytesN::from_array(&w.env, nullifier),
            &commit,
            &proof,
        );
        claimed_commits.push(commit);
    }
    assert_eq!(w.pool().next_index(), 2);
    assert_eq!(w.pool().total_notes(), 2 * per_winner_payout);
    assert_eq!(w.balance(&w.payout_pool_id), 2 * per_winner_payout);
    assert_eq!(
        w.pool().get_leaves(&0, &10),
        vec![
            &w.env,
            claimed_commits[0].clone(),
            claimed_commits[1].clone()
        ]
    );
    assert_eq!(w.balance(&w.case_manager_id), 0);
    assert_eq!(w.balance(&w.treasury), BOND);
    assert_eq!(w.all_balances_sum(), total_tokens);
}

/// A claim whose pool insert fails (pool depositor not set) leaves the claim
/// unclaimed and moves no money; once depositor is set, the same claim works.
#[test]
fn e2e_claim_fails_without_pool_depositor_and_moves_no_money() {
    require_e2e_env!();
    let w = World::setup_with_depositor(false);
    let (case_id, case) = w.open_seeded_case();
    let total_tokens = w.all_balances_sum();

    let mut nullifiers = SVec::<[u8; 32]>::new();
    let mut salts = [0u64; 4];
    for idx in 0..4usize {
        let salt = 2_000 + idx as u64;
        salts[idx] = salt;
        let (proof, pub_inputs) = w.prove_ballot(case_id, &case, idx, VOTES[idx], salt);
        w.cm().commit_ballot(
            &case_id,
            &BytesN::from_array(&w.env, &pub_inputs[2]),
            &BytesN::from_array(&w.env, &pub_inputs[3]),
            &proof,
        );
        nullifiers.push(pub_inputs[2]);
    }
    for idx in 0..4usize {
        w.cm().reveal_ballot(
            &case_id,
            &BytesN::from_array(&w.env, &nullifiers[idx]),
            &VOTES[idx],
            &BytesN::from_array(&w.env, &dec_to_be32(&salts[idx].to_string())),
        );
    }
    assert_eq!(w.cm().finalize(&case_id), 1);

    let per_winner_payout = BOND + FEE / 3;
    let cm_before = w.balance(&w.case_manager_id);
    assert_eq!(cm_before, 3 * per_winner_payout);

    let sk0 = w.sk_of(&case.members.get(0).unwrap());
    let (proof, pub_inputs) = w.prove_claim(case_id, sk0, 46_000 + sk0, per_winner_payout);
    let commit = BytesN::from_array(&w.env, &pub_inputs[2]);
    let nullifier0 = BytesN::from_array(&w.env, &nullifiers[0]);

    assert!(w
        .cm()
        .try_claim(&case_id, &nullifier0, &commit, &proof)
        .is_err());
    assert_eq!(w.balance(&w.payout_pool_id), 0);
    assert_eq!(w.balance(&w.case_manager_id), cm_before);
    assert_eq!(w.pool().next_index(), 0);
    assert_eq!(w.pool().total_notes(), 0);
    assert_eq!(w.all_balances_sum(), total_tokens);

    // Setting the depositor allows the previously failed claim to succeed.
    w.pool().set_depositor(&w.case_manager_id);
    w.cm().claim(&case_id, &nullifier0, &commit, &proof);
    assert_eq!(w.pool().next_index(), 1);
    assert_eq!(w.pool().total_notes(), per_winner_payout);
    assert_eq!(w.balance(&w.payout_pool_id), per_winner_payout);
    assert_eq!(w.balance(&w.case_manager_id), cm_before - per_winner_payout);
    assert_eq!(w.all_balances_sum(), total_tokens);
}
