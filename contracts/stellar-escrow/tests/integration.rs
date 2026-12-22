//! Integration tests (T8-H1): StellarEscrow create → fund → submit →
//! settle / claim_refund against a REAL CaseManager (+ registry, verifier),
//! docs/interfaces.md IF-2 "Stellar-native" salt parties (client commits
//! salt 1 at `fund`, provider commits salt 2 at `submit`).
//!
//! The `authorize_as_current_contract` path (escrow authorizes the fee
//! transfer that `open_case` performs as a sub-invocation) is covered by
//! `strict_auth_flow_*`, which runs with REAL auth enforcement — only the
//! client and provider top-level auths are mocked; everything else,
//! including the nested SAC fee transfer from the escrow, is enforced.

#[path = "../../case-manager/tests/support/mod.rs"]
mod support;

use std::vec::Vec as SVec;

use evalnet_case_manager::{CaseManager, CaseManagerClient, CaseOpened};
use evalnet_payout_pool::{PayoutPool, PayoutPoolClient};
use evalnet_registry::{EvaluatorRegistry, EvaluatorRegistryClient};
use evalnet_shared::{JobRef, PHASE_FINALIZED, PHASE_SEEDING, TIER_HIGH, TIER_LOW, TIER_MEDIUM};
use evalnet_stellar_escrow::{
    Error as EscrowError, JobData, StellarEscrow, StellarEscrowClient, STATUS_COMPLETED,
    STATUS_EXPIRED, STATUS_FUNDED, STATUS_OPEN, STATUS_REJECTED, STATUS_SUBMITTED,
};
use groth16_verifier::{Groth16Verifier, VerificationKey};
use soroban_sdk::{
    crypto::bn254::{Bn254G1Affine, Bn254G2Affine},
    testutils::{Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke, MuxedAddress as _},
    token::{Client as TokenClient, StellarAssetClient},
    vec, Address, BytesN, Env, Event as _, IntoVal, MuxedAddress, String, Symbol,
};

const BUDGET: i128 = 50_000_000; // 5 USDC (7 decimals)
const FEE: i128 = 5_000_000; // tier low default (IF-6)
const FEE_MEDIUM: i128 = 10_000_000;
const FEE_HIGH: i128 = 15_000_000;
const BOND: i128 = 1_000_000;
const MIN_STAKE: i128 = 50_000_000;
const EXIT_DELAY: u32 = 100;
const EXPIRY_DELTA: u32 = 1_000;

const BUYER_SALT: [u8; 32] = [0xa7; 32];
const PROVIDER_SALT: [u8; 32] = [0x5c; 32];

const SPEC_HASH: [u8; 32] = [0x11; 32];
const DELIVERABLE_HASH: [u8; 32] = [0x22; 32];

// ---------------------------------------------------------------------------
// World setup
// ---------------------------------------------------------------------------

struct World {
    env: Env,
    token_id: Address,
    escrow_id: Address,
    case_manager_id: Address,
    registry_id: Address,
    evaluators: SVec<(Address, u64)>,
    admin: Address,
    client: Address,
    provider: Address,
    client_initial: i128,
    provider_initial: i128,
    treasury: Address,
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

/// `id_commit` candidates must be canonical (< r); small distinct values are.
fn test_id_commit(env: &Env, i: usize) -> BytesN<32> {
    let mut bytes = [0u8; 32];
    bytes[24] = (i + 1) as u8;
    BytesN::from_array(env, &bytes)
}

fn sha256(env: &Env, salt: &[u8; 32]) -> BytesN<32> {
    support::sha256(env, salt)
}

fn mint(env: &Env, token_id: &Address, to: &Address, amount: i128) {
    StellarAssetClient::new(env, token_id).mint(to, &amount);
}

fn balance(env: &Env, token_id: &Address, who: &Address) -> i128 {
    TokenClient::new(env, token_id).balance(who)
}

impl World {
    fn new() -> World {
        Self::with_real_proofs(false)
    }

    fn new_real_proofs() -> World {
        Self::with_real_proofs(true)
    }

    fn with_real_proofs(real_proofs: bool) -> World {
        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();

        let admin = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(admin.clone());
        let token_id = sac.address();

        let client = Address::generate(&env);
        let provider = Address::generate(&env);
        let treasury = Address::generate(&env);
        mint(&env, &token_id, &client, 250_000_000); // several funded jobs
        mint(&env, &token_id, &provider, 1);

        // Real registry with 6 evaluators across 4 families (tier low can
        // draw a full committee; the escrow tests never need the verdict,
        // but the whole CaseManager side is real).
        let registry_id = env.register(
            EvaluatorRegistry,
            (admin.clone(), token_id.clone(), MIN_STAKE, EXIT_DELAY),
        );
        let (ballot_vk, claim_vk, withdraw_vk) = if real_proofs {
            support::verification_keys(&env)
        } else {
            (zero_vk(&env), zero_vk(&env), zero_vk(&env))
        };
        let verifier_id = env.register(
            Groth16Verifier,
            (admin.clone(), ballot_vk, claim_vk, withdraw_vk),
        );
        let payout_pool_id = env.register(
            PayoutPool,
            (admin.clone(), verifier_id.clone(), token_id.clone()),
        );

        // The escrow address must be known before the CaseManager is
        // constructed (it whitelists the escrow as an open_case caller).
        let escrow_id = Address::generate(&env);
        let case_manager_id = env.register(
            CaseManager,
            (
                admin.clone(),
                registry_id.clone(),
                verifier_id.clone(),
                token_id.clone(),
                Address::generate(&env), // gateway (unused on this path)
                escrow_id.clone(),
                treasury.clone(),
                payout_pool_id.clone(),
                BOND,
            ),
        );
        EvaluatorRegistryClient::new(&env, &registry_id).set_case_manager(&case_manager_id);
        PayoutPoolClient::new(&env, &payout_pool_id).set_depositor(&case_manager_id);

        let mut evaluators = SVec::new();
        let registry = EvaluatorRegistryClient::new(&env, &registry_id);
        for (i, family) in ["alpha", "beta", "gamma", "delta", "alpha", "beta"]
            .iter()
            .enumerate()
        {
            let operator = Address::generate(&env);
            mint(&env, &token_id, &operator, MIN_STAKE + BOND);
            let sk = 11 + 11 * i as u64;
            let id_commit = if real_proofs {
                support::id_commit(&env, sk)
            } else {
                test_id_commit(&env, i)
            };
            registry.register(
                &operator,
                &MIN_STAKE,
                &id_commit,
                &Symbol::new(&env, family),
                &BytesN::from_array(&env, &[(i as u8) + 1; 32]),
                &String::from_str(&env, "https://node.example"),
            );
            evaluators.push((operator, sk));
        }

        // Escrow: budget token and fee token are the same SAC here (the
        // constructor keeps them configurable for deployments that differ).
        env.register_at(
            &escrow_id,
            StellarEscrow,
            (
                admin.clone(),
                case_manager_id.clone(),
                token_id.clone(),
                token_id.clone(),
            ),
        );

        let client_initial = balance(&env, &token_id, &client);
        let provider_initial = balance(&env, &token_id, &provider);
        World {
            env,
            token_id,
            escrow_id,
            case_manager_id,
            registry_id,
            evaluators,
            admin,
            client,
            provider,
            client_initial,
            provider_initial,
            treasury,
        }
    }

    fn escrow(&self) -> StellarEscrowClient<'_> {
        StellarEscrowClient::new(&self.env, &self.escrow_id)
    }

    fn cm(&self) -> CaseManagerClient<'_> {
        CaseManagerClient::new(&self.env, &self.case_manager_id)
    }

    /// create → fund → submit on a fresh job; returns (job_id, case_id).
    fn run_flow(&self) -> (u64, u64) {
        let job_id = self.create_job();
        self.fund(job_id);
        let case_id = self.submit(job_id);
        (job_id, case_id)
    }

    fn create_job(&self) -> u64 {
        self.escrow().create_job(
            &self.client,
            &self.provider,
            &BUDGET,
            &(self.env.ledger().sequence() + EXPIRY_DELTA),
            &BytesN::from_array(&self.env, &SPEC_HASH),
            &TIER_LOW,
        )
    }

    fn fund(&self, job_id: u64) {
        self.escrow()
            .fund(&job_id, &self.client, self.deposit(job_id), &sha256(&self.env, &BUYER_SALT));
    }

    /// The job's W-address.
    fn deposit(&self, job_id: u64) -> MuxedAddress {
        MuxedAddress::new(self.escrow_id.clone(), job_id)
    }

    fn submit(&self, job_id: u64) -> u64 {
        self.escrow().submit(
            &job_id,
            &self.provider,
            &BytesN::from_array(&self.env, &DELIVERABLE_HASH),
            &sha256(&self.env, &PROVIDER_SALT),
        )
    }
}

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

/// create → fund → submit opens a case with caller = escrow, the right
/// job_ref (chain 1, escrow strkey, job_id "0"), and the money in the right
/// places: budget held by the escrow, evaluation fee held by CaseManager.
#[test]
fn create_fund_submit_opens_case_with_escrow_caller_and_job_ref() {
    let w = World::new();

    let job_id = w.create_job();
    assert_eq!(job_id, 0);
    let job: JobData = w.escrow().get_job(&job_id);
    assert_eq!(job.status, STATUS_OPEN);
    assert_eq!(job.client, w.client);
    assert_eq!(job.provider, w.provider);
    assert_eq!(job.budget, BUDGET);
    assert_eq!(job.tier, TIER_LOW);
    assert_eq!(job.case_id, 0);
    assert_eq!(balance(&w.env, &w.token_id, &w.escrow_id), 0);

    w.fund(job_id);
    let job = w.escrow().get_job(&job_id);
    assert_eq!(job.status, STATUS_FUNDED);
    assert_eq!(job.fee, FEE);
    assert_eq!(job.buyer_seed_commit, sha256(&w.env, &BUYER_SALT));
    assert_eq!(balance(&w.env, &w.token_id, &w.escrow_id), BUDGET + FEE);
    assert_eq!(
        balance(&w.env, &w.token_id, &w.client),
        w.client_initial - BUDGET - FEE
    );

    let case_id = w.submit(job_id);
    let job = w.escrow().get_job(&job_id);
    assert_eq!(job.status, STATUS_SUBMITTED);
    assert_eq!(job.case_id, case_id);
    assert_eq!(
        job.provider_seed_commit,
        Some(sha256(&w.env, &PROVIDER_SALT))
    );
    // Budget stays in the escrow; the fee moved to CaseManager inside
    // open_case (sub-invocation, authorized by the escrow).
    assert_eq!(balance(&w.env, &w.token_id, &w.escrow_id), BUDGET);
    assert_eq!(balance(&w.env, &w.token_id, &w.case_manager_id), FEE);
    assert_eq!(
        balance(&w.env, &w.token_id, &w.client),
        w.client_initial - BUDGET - FEE
    );
    assert_eq!(
        balance(&w.env, &w.token_id, &w.provider),
        w.provider_initial
    );

    // The case is live, in Seeding, with escrow's salt commits and job_ref.
    let case = w.cm().get_case(&case_id);
    assert_eq!(case.case_id, case_id);
    assert_eq!(case.phase, PHASE_SEEDING);
    assert_eq!(case.tier, TIER_LOW);
    assert_eq!(case.spec_hash, BytesN::from_array(&w.env, &SPEC_HASH));
    assert_eq!(
        case.deliverable_hash,
        BytesN::from_array(&w.env, &DELIVERABLE_HASH)
    );
    assert_eq!(case.fee, FEE);
    assert_eq!(
        case.job_ref,
        JobRef {
            chain: 1, // CHAIN_STELLAR_TESTNET
            contract: w.escrow_id.to_string(),
            job_id: String::from_str(&w.env, "0"),
        }
    );
}

/// The ("case","opened") event published by open_case (invoked through the
/// escrow) carries the escrow's job_ref.
#[test]
fn case_opened_event_carries_escrow_job_ref() {
    let w = World::new();
    let (job_id, case_id) = w.run_flow();
    assert_eq!(job_id, 0);
    assert_eq!(case_id, 0);

    // Re-invoke submit on a second job so events().all() covers it.
    let job_id2 = w.create_job();
    w.fund(job_id2);
    let case_id2 = w.submit(job_id2);
    assert_eq!(case_id2, 1);
    assert!(w.env.events().all().events().contains(
        &CaseOpened {
            case_id: case_id2,
            job_ref: JobRef {
                chain: 1,
                contract: w.escrow_id.to_string(),
                job_id: String::from_str(&w.env, "1"),
            },
            tier: TIER_LOW,
        }
        .to_xdr(&w.env, &w.case_manager_id)
    ));
}

// ---------------------------------------------------------------------------
// Settle paths
// ---------------------------------------------------------------------------

/// Before the case has an outcome, settle must fail with
/// DeadlineNotReached; a submitted job can never claim_refund.
#[test]
fn settle_before_verdict_errors() {
    let w = World::new();
    let (job_id, _case_id) = w.run_flow();

    assert_eq!(
        w.escrow().try_settle(&job_id),
        Err(Ok(EscrowError::DeadlineNotReached))
    );

    // Even after expiry, a submitted job is settled via `settle` only.
    let job = w.escrow().get_job(&job_id);
    w.env.ledger().set_sequence_number(job.expired_at_ledger);
    assert_eq!(
        w.escrow().try_claim_refund(&job_id),
        Err(Ok(EscrowError::WrongPhase))
    );
}

/// A seed-expired case is Cancelled: `settle` refunds the client the budget
/// plus the unspent fee (which CaseManager paid back to the escrow), marks
/// the job Rejected, and a second settle is rejected.
#[test]
fn cancelled_case_refunds_client_and_double_settle_rejected() {
    let w = World::new();
    let (job_id, case_id) = w.run_flow();

    // Cancel the case by letting the seed deadline pass unrevealed.
    let seed_deadline = w.cm().get_case(&case_id).deadlines.seed;
    w.env.ledger().set_sequence_number(seed_deadline + 1);
    assert!(w.cm().cancel_if_seed_expired(&case_id));
    assert_eq!(balance(&w.env, &w.token_id, &w.case_manager_id), 0);
    assert_eq!(balance(&w.env, &w.token_id, &w.escrow_id), BUDGET + FEE);

    w.escrow().settle(&job_id);
    let job = w.escrow().get_job(&job_id);
    assert_eq!(job.status, STATUS_REJECTED);
    assert_eq!(balance(&w.env, &w.token_id, &w.escrow_id), 0);
    assert_eq!(balance(&w.env, &w.token_id, &w.client), w.client_initial);
    assert_eq!(
        balance(&w.env, &w.token_id, &w.provider),
        w.provider_initial
    );
    assert_eq!(balance(&w.env, &w.token_id, &w.treasury), 0);

    // Exactly once.
    assert_eq!(
        w.escrow().try_settle(&job_id),
        Err(Ok(EscrowError::WrongPhase))
    );
}

/// A real finalized PASS 3-1 case settles the escrow budget to the provider.
/// Uses the same canonical keys and prove-worker driver as the
/// CaseManager e2e; no outcome or proof is mocked.
#[test]
fn pass_settlement_pays_provider() {
    if let Some(reason) = support::skip_reason() {
        eprintln!("skipping escrow real-proof e2e: {reason}");
        return;
    }
    let w = World::new_real_proofs();
    let (job_id, case_id) = w.run_flow();
    let finalized = support::finalize_pass(
        &w.env,
        &w.case_manager_id,
        &w.registry_id,
        case_id,
        &w.evaluators,
        &BUYER_SALT,
        &PROVIDER_SALT,
        7_000,
    );
    assert_eq!(finalized.case.phase, PHASE_FINALIZED);
    assert_eq!(finalized.case.outcome, 1);
    assert_eq!(finalized.nullifiers.len(), 4);
    assert_eq!(finalized.per_winner_payout, BOND + FEE / 3);

    w.escrow().settle(&job_id);
    let job = w.escrow().get_job(&job_id);
    assert_eq!(job.status, STATUS_COMPLETED);
    assert_eq!(
        balance(&w.env, &w.token_id, &w.provider),
        w.provider_initial + BUDGET
    );
    assert_eq!(balance(&w.env, &w.token_id, &w.escrow_id), 0);
    assert_eq!(
        balance(&w.env, &w.token_id, &w.client),
        w.client_initial - BUDGET - FEE
    );
    assert_eq!(
        w.escrow().try_settle(&job_id),
        Err(Ok(EscrowError::WrongPhase))
    );
}

// ---------------------------------------------------------------------------
// Expiry refund
// ---------------------------------------------------------------------------

/// An unsubmitted job refunds the client (budget + unspent fee) from
/// `expired_at_ledger` on; before that, DeadlineNotReached; terminal after.
#[test]
fn expiry_refund() {
    let w = World::new();
    let job_id = w.create_job();
    w.fund(job_id);
    let job = w.escrow().get_job(&job_id);
    assert_eq!(balance(&w.env, &w.token_id, &w.escrow_id), BUDGET + FEE);

    // Before expiry: not refundable.
    w.env
        .ledger()
        .set_sequence_number(job.expired_at_ledger - 1);
    assert_eq!(
        w.escrow().try_claim_refund(&job_id),
        Err(Ok(EscrowError::DeadlineNotReached))
    );

    // At the expiry ledger: refund everything the client paid in.
    w.env.ledger().set_sequence_number(job.expired_at_ledger);
    w.escrow().claim_refund(&job_id);
    let job = w.escrow().get_job(&job_id);
    assert_eq!(job.status, STATUS_EXPIRED);
    assert_eq!(balance(&w.env, &w.token_id, &w.escrow_id), 0);
    assert_eq!(balance(&w.env, &w.token_id, &w.client), w.client_initial);
    assert_eq!(
        balance(&w.env, &w.token_id, &w.provider),
        w.provider_initial
    );

    // Terminal: no second refund.
    assert_eq!(
        w.escrow().try_claim_refund(&job_id),
        Err(Ok(EscrowError::WrongPhase))
    );

    // An Open (never funded) job expires with nothing to move.
    let job_id2 = w.create_job();
    let job2 = w.escrow().get_job(&job_id2);
    w.env.ledger().set_sequence_number(job2.expired_at_ledger);
    w.escrow().claim_refund(&job_id2);
    assert_eq!(w.escrow().get_job(&job_id2).status, STATUS_EXPIRED);
    assert_eq!(balance(&w.env, &w.token_id, &w.escrow_id), 0);
    assert_eq!(balance(&w.env, &w.token_id, &w.client), w.client_initial);
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

#[test]
fn guards_reject_wrong_callers_and_phases() {
    let w = World::new();
    let stranger = Address::generate(&w.env);
    mint(&w.env, &w.token_id, &stranger, FEE);
    let deliverable = BytesN::from_array(&w.env, &DELIVERABLE_HASH);
    let buyer_commit = sha256(&w.env, &BUYER_SALT);
    let provider_commit = sha256(&w.env, &PROVIDER_SALT);

    // Unknown job id.
    assert_eq!(
        w.escrow().try_fund(&99, &w.client, w.deposit(99), &buyer_commit),
        Err(Ok(EscrowError::JobNotFound))
    );
    assert_eq!(
        w.escrow()
            .try_submit(&99, &w.provider, &deliverable, &provider_commit),
        Err(Ok(EscrowError::JobNotFound))
    );
    assert_eq!(
        w.escrow().try_get_job(&99),
        Err(Ok(EscrowError::JobNotFound))
    );

    let job_id = w.create_job();

    // Only the job's client can fund it.
    assert_eq!(
        w.escrow().try_fund(&job_id, &stranger, w.deposit(job_id), &buyer_commit),
        Err(Ok(EscrowError::NotAuthorized))
    );
    // Only the job's provider can submit it.
    assert_eq!(
        w.escrow()
            .try_submit(&job_id, &stranger, &deliverable, &provider_commit),
        Err(Ok(EscrowError::NotAuthorized))
    );
    // Submit before fund (status Open) is WrongPhase.
    assert_eq!(
        w.escrow()
            .try_submit(&job_id, &w.provider, &deliverable, &provider_commit),
        Err(Ok(EscrowError::WrongPhase))
    );

    // Fund twice is WrongPhase.
    w.fund(job_id);
    assert_eq!(
        w.escrow().try_fund(&job_id, &w.client, w.deposit(job_id), &buyer_commit),
        Err(Ok(EscrowError::WrongPhase))
    );

    // Settle before any case exists (job never submitted) is WrongPhase.
    assert_eq!(
        w.escrow().try_settle(&job_id),
        Err(Ok(EscrowError::WrongPhase))
    );
}

#[test]
fn create_job_rejects_invalid_tier_and_past_expiry() {
    let w = World::new();
    assert_eq!(
        w.escrow().try_create_job(
            &w.client,
            &w.provider,
            &BUDGET,
            &(w.env.ledger().sequence() + EXPIRY_DELTA),
            &BytesN::from_array(&w.env, &SPEC_HASH),
            &0, // invalid tier
        ),
        Err(Ok(EscrowError::InvalidTier))
    );
}

#[test]
#[should_panic(expected = "expired_at must be in the future")]
fn create_job_panics_on_past_expiry() {
    let w = World::new();
    w.escrow().create_job(
        &w.client,
        &w.provider,
        &BUDGET,
        &w.env.ledger().sequence(), // not in the future
        &BytesN::from_array(&w.env, &SPEC_HASH),
        &TIER_LOW,
    );
}

/// Fees are per tier, default to the IF-6 values, and admin-configurable;
/// `set_fee` is admin-only, and a later fund pays the new fee.
#[test]
fn fees_per_tier_default_to_if6_and_are_admin_configurable() {
    let w = World::new();
    assert_eq!(w.escrow().get_fee(&TIER_LOW), FEE);
    assert_eq!(w.escrow().get_fee(&TIER_MEDIUM), FEE_MEDIUM);
    assert_eq!(w.escrow().get_fee(&TIER_HIGH), FEE_HIGH);

    // Only the escrow admin may change a fee.
    assert_eq!(
        w.escrow().try_set_fee(&w.client, &TIER_LOW, &1),
        Err(Ok(EscrowError::NotAuthorized))
    );

    w.escrow().set_fee(&w.admin, &TIER_LOW, &7_000_000);
    assert_eq!(w.escrow().get_fee(&TIER_LOW), 7_000_000);

    // A fund after the change pays the new fee.
    let job_id = w.create_job();
    w.fund(job_id);
    assert_eq!(w.escrow().get_job(&job_id).fee, 7_000_000);
    assert_eq!(
        balance(&w.env, &w.token_id, &w.escrow_id),
        BUDGET + 7_000_000
    );
    assert_eq!(
        balance(&w.env, &w.token_id, &w.client),
        w.client_initial - BUDGET - 7_000_000
    );
}

/// Deposits go to the job's own W-address and nowhere else, and the token's
/// transfer events carry the job id.
#[test]
fn fund_deposits_at_the_jobs_own_address() {
    let w = World::new();
    w.create_job();
    let job_id = w.create_job();
    let commit = sha256(&w.env, &BUYER_SALT);
    for wrong in [
        w.deposit(job_id - 1),                               // another job
        w.escrow_id.clone().into(),                          // no job
        MuxedAddress::new(w.provider.clone(), job_id),       // another account
    ] {
        assert_eq!(
            w.escrow().try_fund(&job_id, &w.client, &wrong, &commit),
            Err(Ok(EscrowError::WrongDepositAddress))
        );
    }
    assert_eq!(balance(&w.env, &w.token_id, &w.escrow_id), 0);

    w.escrow().fund(&job_id, &w.client, w.deposit(job_id), &commit);
    let events = std::format!("{:?}", w.env.events().all().filter_by_contract(&w.token_id));
    assert_eq!(events.matches("to_muxed_id").count(), 2, "{events}");
    assert_eq!(balance(&w.env, &w.token_id, &w.escrow_id), BUDGET + FEE);
}

/// A submit after `expired_at_ledger` is rejected.
#[test]
fn submit_after_expiry_rejected() {
    let w = World::new();
    let job_id = w.create_job();
    w.fund(job_id);
    let job = w.escrow().get_job(&job_id);
    w.env.ledger().set_sequence_number(job.expired_at_ledger);
    assert_eq!(
        w.escrow().try_submit(
            &job_id,
            &w.provider,
            &BytesN::from_array(&w.env, &DELIVERABLE_HASH),
            &sha256(&w.env, &PROVIDER_SALT),
        ),
        Err(Ok(EscrowError::DeadlinePassed))
    );
}

// ---------------------------------------------------------------------------
// Real authorization enforcement (authorize_as_current_contract)
// ---------------------------------------------------------------------------

/// The full flow with REAL auth enforcement: only the client's and
/// provider's top-level auths are mocked (`env.mock_auths`); every other
/// authorization is enforced. `submit` must therefore supply the exact
/// `authorize_as_current_contract` entry for the fee transfer that
/// `open_case` performs as a sub-invocation — if it didn't, this call would
/// fail with an auth error.
#[test]
fn strict_auth_flow_authorizes_escrow_fee_transfer() {
    let w = World::new();
    let env = &w.env;

    let job_id = 0;
    let spec = BytesN::from_array(env, &SPEC_HASH);
    let deliverable = BytesN::from_array(env, &DELIVERABLE_HASH);
    let expired_at = env.ledger().sequence() + EXPIRY_DELTA;
    let buyer_commit = sha256(env, &BUYER_SALT);
    let provider_commit = sha256(env, &PROVIDER_SALT);

    // create_job: client top-level auth only.
    env.mock_auths(&[MockAuth {
        address: &w.client,
        invoke: &MockAuthInvoke {
            contract: &w.escrow_id,
            fn_name: "create_job",
            args: (
                w.client.clone(),
                w.provider.clone(),
                BUDGET,
                expired_at,
                spec.clone(),
                TIER_LOW,
            )
                .into_val(env),
            sub_invokes: &[],
        },
    }]);
    w.escrow().create_job(
        &w.client,
        &w.provider,
        &BUDGET,
        &expired_at,
        &spec,
        &TIER_LOW,
    );

    // fund: client authorizes fund plus the two SAC transfers it triggers
    // (budget first, then fee — same order as the contract).
    env.mock_auths(&[MockAuth {
        address: &w.client,
        invoke: &MockAuthInvoke {
            contract: &w.escrow_id,
            fn_name: "fund",
            args: (job_id, w.client.clone(), w.deposit(job_id), buyer_commit.clone()).into_val(env),
            sub_invokes: &[
                MockAuthInvoke {
                    contract: &w.token_id,
                    fn_name: "transfer",
                    args: (w.client.clone(), w.deposit(job_id), BUDGET).into_val(env),
                    sub_invokes: &[],
                },
                MockAuthInvoke {
                    contract: &w.token_id,
                    fn_name: "transfer",
                    args: (w.client.clone(), w.deposit(job_id), FEE).into_val(env),
                    sub_invokes: &[],
                },
            ],
        },
    }]);
    w.escrow().fund(&job_id, &w.client, w.deposit(job_id), &buyer_commit);
    assert_eq!(balance(env, &w.token_id, &w.escrow_id), BUDGET + FEE);

    // submit: provider top-level auth only; the escrow's fee transfer out
    // (nested inside open_case) is enforced for real and covered by the
    // contract's authorize_as_current_contract entry.
    env.mock_auths(&[MockAuth {
        address: &w.provider,
        invoke: &MockAuthInvoke {
            contract: &w.escrow_id,
            fn_name: "submit",
            args: (
                job_id,
                w.provider.clone(),
                deliverable.clone(),
                provider_commit.clone(),
            )
                .into_val(env),
            sub_invokes: &[],
        },
    }]);
    w.escrow()
        .submit(&job_id, &w.provider, &deliverable, &provider_commit);

    // Money landed where the mocked-auth flow puts it.
    assert_eq!(balance(env, &w.token_id, &w.escrow_id), BUDGET);
    assert_eq!(balance(env, &w.token_id, &w.case_manager_id), FEE);
    let job = w.escrow().get_job(&job_id);
    assert_eq!(job.status, STATUS_SUBMITTED);
    assert_eq!(job.case_id, 0);
}

/// Proves the strict test above is really enforcing: with no mocks at all,
/// an unmocked `require_auth` fails.
#[test]
#[should_panic(expected = "Error(Auth")]
fn strict_auth_enforcement_rejects_unmocked_auth() {
    let w = World::new();
    w.env.mock_auths(&[]);
    let job_id = w.create_job(); // client auth is NOT mocked here
    let _ = job_id;
}
