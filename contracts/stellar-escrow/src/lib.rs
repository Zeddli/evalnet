#![no_std]
//! StellarEscrow (architecture §5.5, §8.4) — an ERC-8183-shaped escrow for
//! Stellar-native jobs: Open → Funded → Submitted → Completed / Rejected /
//! Expired. Its evaluator is always `CaseManager` (IF-2), so it settles the
//! verdict directly with no relayer.
//!
//! Per-job lifecycle:
//! - `create_job`: client opens the job (Open).
//! - `fund`: client deposits the budget and the tier's evaluation fee at the
//!   job's own address (see below) (IF-6 fee values, in the configured fee token, admin-configurable) and
//!   commits seed salt 1 (`buyer_seed_commit = sha256(salt)`; IF-2
//!   "Stellar-native" salt party: the client commits at `fund`).
//! - `submit`: provider commits seed salt 2 at `submit` and the escrow calls
//!   `case_manager.open_case` with `caller = escrow` and
//!   `job_ref {chain: stellar-testnet, contract: this contract, job_id}`.
//!   `open_case` transfers the fee from the escrow as a sub-invocation, so
//!   `submit` pre-authorizes that exact call with
//!   `Env::authorize_as_current_contract` (a direct contract-to-contract call
//!   is implicitly authorized; the nested token transfer is not).
//! - `settle`: anyone, once the case has an outcome. PASS → budget to the
//!   provider (Completed); FAIL / INCONCLUSIVE → budget back to the client
//!   (Rejected; the evaluation fee is spent either way, per IF-2 payout
//!   rules). A case cancelled on seed expiry has its fee refunded to the
//!   escrow, so `settle` also returns budget + fee to the client. Settlement
//!   happens once only.
//! - `claim_refund`: after `expired_at_ledger`, only while the job was never
//!   submitted — budget (+ the unspent fee) back to the client (Expired).
//!
//! Seed salts (IF-2, frozen 21 Dec): party 1 is the client (committed at
//! `fund`), party 2 is the provider (committed at `submit`). Opposing
//! interests, no gateway involved; `reveal_seed` needs no auth because
//! knowing the salt preimage is the auth.
//!
//! Storage layout (same policy as case-manager): instance storage holds ONLY
//! configuration (admin, case_manager, tokens, per-tier fees, next_job_id);
//! job state lives in persistent storage under `DataKey::Job(id)`. Instance
//! and code TTLs are extended by the operator (scripts/extend-ttl.sh), not by
//! whichever call comes along when they run low.
//!
//! # Deposit addresses
//! Each job has its own deposit address: the contract's muxed address (W…,
//! CAP-84) with `mux_id = job_id`. `fund` takes it, checks it and transfers
//! to it, so the client signs for that job's address and the token's transfer
//! events carry the job id. Money must come in through `fund`: a token does
//! not notify the receiving contract, so a plain transfer to a W-address
//! cannot be credited to a job.
//!
//! # Known limit
//! A party that withholds its salt cancels the case, and the client gets its
//! money back. Both salts are committed before the committee is drawn, so
//! this can block a verdict but not choose one.

use evalnet_shared::{
    CaseView, JobRef, CHAIN_STELLAR_TESTNET, OUTCOME_FAIL, OUTCOME_INCONCLUSIVE, OUTCOME_PASS,
    PHASE_CANCELLED, TIER_HIGH, TIER_LOW, TIER_MEDIUM,
};
use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, vec,
    Address, BytesN, Env, IntoVal, MuxedAddress, String, Symbol, Val, TryFromVal,
};

/// Typed client for the deployed CaseManager contract (IF-2 signatures).
/// A spec here instead of a dependency on `evalnet-case-manager` keeps the
/// escrow wasm free of that crate's `alloc` usage (which would otherwise
/// pull an allocator into this contract's binary).
#[contractclient(name = "CaseManagerClient")]
pub trait CaseManagerSpec {
    #[allow(clippy::too_many_arguments)]
    fn open_case(
        e: Env,
        caller: Address,
        job_ref: JobRef,
        spec_hash: BytesN<32>,
        deliverable_hash: BytesN<32>,
        tier: u32,
        fee: i128,
        buyer_seed_commit: BytesN<32>,
        gateway_seed_commit: BytesN<32>,
    ) -> u64;
    fn get_case(e: Env, case_id: u64) -> CaseView;
}

/// Per-job records, same policy as case-manager: a new persistent entry gets
/// the network's minimum of ~7 days without paying an extension; one below ~2
/// days is extended back to ~7. An archived job can be restored, so a late
/// `settle` or `claim_refund` never loses funds.
const TTL_THRESHOLD_LEDGERS: u32 = 34_560;
const TTL_EXTEND_TO_LEDGERS: u32 = 120_960;

/// IF-6 evaluation fees per tier, converted to the fee token (USDC base
/// units, 7 decimals). Defaults; admin can change them with `set_fee`.
const FEE_LOW_DEFAULT: i128 = 5_000_000; // 0.5
const FEE_MEDIUM_DEFAULT: i128 = 10_000_000; // 1.0
const FEE_HIGH_DEFAULT: i128 = 15_000_000; // 1.5

/// ERC-8183-shaped job status.
pub const STATUS_OPEN: u32 = 1;
pub const STATUS_FUNDED: u32 = 2;
pub const STATUS_SUBMITTED: u32 = 3;
pub const STATUS_COMPLETED: u32 = 4;
pub const STATUS_REJECTED: u32 = 5;
pub const STATUS_EXPIRED: u32 = 6;

// IF-2 events (topics → data).
#[contractevent(topics = ["job", "created"], data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JobCreated {
    pub job_id: u64,
    pub client: Address,
    pub provider: Address,
    pub budget: i128,
    pub expired_at_ledger: u32,
    pub spec_hash: BytesN<32>,
    pub tier: u32,
}

#[contractevent(topics = ["job", "funded"], data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JobFunded {
    pub job_id: u64,
    pub client: Address,
    pub fee: i128,
}

#[contractevent(topics = ["job", "submitted"], data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JobSubmitted {
    pub job_id: u64,
    pub provider: Address,
    pub case_id: u64,
    pub deliverable_hash: BytesN<32>,
}

#[contractevent(topics = ["job", "settled"], data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JobSettled {
    pub job_id: u64,
    /// 0 for a cancelled case (no verdict).
    pub outcome: u32,
    /// Final job status (Completed or Rejected).
    pub status: u32,
}

#[contractevent(topics = ["job", "refunded"], data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JobRefunded {
    pub job_id: u64,
}

/// Full on-ledger job state.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JobData {
    pub job_id: u64,
    pub client: Address,
    pub provider: Address,
    pub budget: i128,
    /// Evaluation fee paid at `fund` (0 while the job is only created).
    pub fee: i128,
    /// Submission must happen before this ledger; refundable from it on.
    pub expired_at_ledger: u32,
    pub spec_hash: BytesN<32>,
    pub tier: u32,
    pub status: u32,
    pub buyer_seed_commit: BytesN<32>,
    pub provider_seed_commit: Option<BytesN<32>>,
    /// 0 until `submit` opens the case.
    pub case_id: u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    // Config: instance storage only.
    Admin,
    CaseManager,
    Token,
    FeeToken,
    FeeLow,
    FeeMedium,
    FeeHigh,
    NextJobId,
    // Per-item data: persistent storage.
    Job(u64),
}

/// Escrow error numbering mirrors the shared IF-2 codes for the conditions
/// the two contracts share (NotAuthorized, Deadline*, tier); the shared
/// enum itself is frozen and must not gain escrow-specific members.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotAuthorized = 2,
    JobNotFound = 3,
    WrongPhase = 4,
    DeadlinePassed = 5,
    DeadlineNotReached = 6,
    InvalidTier = 21,
    /// `deposit` is not this contract's muxed address for the job.
    WrongDepositAddress = 23,
}

#[contract]
pub struct StellarEscrow;

#[contractimpl]
impl StellarEscrow {
    pub fn __constructor(
        e: Env,
        admin: Address,
        case_manager: Address,
        token: Address,
        fee_token: Address,
    ) {
        admin.require_auth();
        cfg_set(&e, &DataKey::Admin, &admin);
        cfg_set(&e, &DataKey::CaseManager, &case_manager);
        cfg_set(&e, &DataKey::Token, &token);
        cfg_set(&e, &DataKey::FeeToken, &fee_token);
        cfg_set(&e, &DataKey::FeeLow, &FEE_LOW_DEFAULT);
        cfg_set(&e, &DataKey::FeeMedium, &FEE_MEDIUM_DEFAULT);
        cfg_set(&e, &DataKey::FeeHigh, &FEE_HIGH_DEFAULT);
        cfg_set(&e, &DataKey::NextJobId, &0u64);
    }

    /// Evaluation fee per tier (IF-6 values), admin-configurable.
    pub fn set_fee(e: Env, admin: Address, tier: u32, fee: i128) -> Result<(), Error> {
        if admin != admin_of(&e) {
            return Err(Error::NotAuthorized);
        }
        admin.require_auth();
        assert!(fee > 0, "fee must be positive");
        let key = fee_key(tier)?;
        cfg_set(&e, &key, &fee);
        Ok(())
    }

    /// Current evaluation fee for a tier.
    pub fn get_fee(e: Env, tier: u32) -> Result<i128, Error> {
        let key = fee_key(tier)?;
        Ok(cfg_get(&e, &key).unwrap())
    }

    /// Open a job (ERC-8183 Open). `expired_at_ledger` must be in the
    /// future: `submit` works while `now < expired_at_ledger`, refund from
    /// `expired_at_ledger` on.
    pub fn create_job(
        e: Env,
        client: Address,
        provider: Address,
        budget: i128,
        expired_at_ledger: u32,
        spec_hash: BytesN<32>,
        tier: u32,
    ) -> Result<u64, Error> {
        client.require_auth();
        tier_of(tier)?;
        assert!(budget > 0, "budget must be positive");
        assert!(
            expired_at_ledger > e.ledger().sequence(),
            "expired_at must be in the future"
        );
        let job_id: u64 = cfg_get(&e, &DataKey::NextJobId).unwrap();
        cfg_set(
            &e,
            &DataKey::NextJobId,
            &job_id.checked_add(1).expect("job_id overflow"),
        );
        let job = JobData {
            job_id,
            client: client.clone(),
            provider: provider.clone(),
            budget,
            fee: 0,
            expired_at_ledger,
            spec_hash: spec_hash.clone(),
            tier,
            status: STATUS_OPEN,
            buyer_seed_commit: BytesN::from_array(&e, &[0u8; 32]),
            provider_seed_commit: None,
            case_id: 0,
        };
        data_set(&e, &DataKey::Job(job_id), &job);
        extend_data_ttl(&e, &DataKey::Job(job_id));
        JobCreated { job_id, client, provider, budget, expired_at_ledger, spec_hash, tier }
            .publish(&e);
        Ok(job_id)
    }

    /// Deposit the budget and the tier's evaluation fee (ERC-8183 Funded)
    /// and commit seed salt 1 (the client's, IF-2 Stellar-native party 1).
    /// `deposit` is the job's address: this contract with `mux_id = job_id`.
    pub fn fund(
        e: Env,
        job_id: u64,
        client: Address,
        deposit: MuxedAddress,
        buyer_seed_commit: BytesN<32>,
    ) -> Result<(), Error> {
        let mut job = get_job(&e, job_id)?;
        extend_data_ttl(&e, &DataKey::Job(job_id));
        client.require_auth();
        if client != job.client {
            return Err(Error::NotAuthorized);
        }
        if job.status != STATUS_OPEN {
            return Err(Error::WrongPhase);
        }
        if deposit.address() != e.current_contract_address() || deposit.id() != Some(job_id) {
            return Err(Error::WrongDepositAddress);
        }
        let fee = fee_for(&e, job.tier)?;
        budget_token(&e).transfer(&client, &deposit, &job.budget);
        fee_token(&e).transfer(&client, &deposit, &fee);
        job.status = STATUS_FUNDED;
        job.fee = fee;
        job.buyer_seed_commit = buyer_seed_commit;
        data_set(&e, &DataKey::Job(job_id), &job);
        extend_data_ttl(&e, &DataKey::Job(job_id));
        JobFunded { job_id, client, fee }.publish(&e);
        Ok(())
    }

    /// Deliver (ERC-8183 Submitted): commit seed salt 2 (the provider's,
    /// IF-2 Stellar-native party 2) and open the evaluation case with
    /// `caller = escrow`. The fee transfer out of the escrow happens inside
    /// `open_case` as a sub-invocation, so this authorizes that exact call
    /// on behalf of the current contract first.
    pub fn submit(
        e: Env,
        job_id: u64,
        provider: Address,
        deliverable_hash: BytesN<32>,
        provider_seed_commit: BytesN<32>,
    ) -> Result<u64, Error> {
        let mut job = get_job(&e, job_id)?;
        extend_data_ttl(&e, &DataKey::Job(job_id));
        provider.require_auth();
        if provider != job.provider {
            return Err(Error::NotAuthorized);
        }
        if job.status != STATUS_FUNDED {
            return Err(Error::WrongPhase);
        }
        if e.ledger().sequence() >= job.expired_at_ledger {
            return Err(Error::DeadlinePassed);
        }

        let escrow = e.current_contract_address();
        let case_manager: Address = cfg_get(&e, &DataKey::CaseManager).unwrap();
        let fee_token: Address = cfg_get(&e, &DataKey::FeeToken).unwrap();
        e.authorize_as_current_contract(vec![
            &e,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: fee_token,
                    fn_name: Symbol::new(&e, "transfer"),
                    args: vec![
                        &e,
                        escrow.to_val(),
                        case_manager.to_val(),
                        job.fee.into_val(&e),
                    ],
                },
                sub_invocations: vec![&e],
            }),
        ]);

        let job_ref = JobRef {
            chain: CHAIN_STELLAR_TESTNET,
            contract: escrow.to_string(),
            job_id: u64_to_string(&e, job_id),
        };
        let case_id = CaseManagerClient::new(&e, &case_manager).open_case(
            &escrow,
            &job_ref,
            &job.spec_hash,
            &deliverable_hash,
            &job.tier,
            &job.fee,
            &job.buyer_seed_commit,
            &provider_seed_commit,
        );
        job.status = STATUS_SUBMITTED;
        job.provider_seed_commit = Some(provider_seed_commit);
        job.case_id = case_id;
        data_set(&e, &DataKey::Job(job_id), &job);
        extend_data_ttl(&e, &DataKey::Job(job_id));
        JobSubmitted { job_id, provider, case_id, deliverable_hash }.publish(&e);
        Ok(case_id)
    }

    /// Settle against the evaluator's verdict. Anyone may call it, exactly
    /// once, while the job is Submitted. PASS → provider (Completed);
    /// FAIL / INCONCLUSIVE → client (Rejected; the evaluation fee is spent
    /// either way). A cancelled case refunds the client the budget and the
    /// unspent fee (the fee came back from `cancel_if_seed_expired`).
    pub fn settle(e: Env, job_id: u64) -> Result<(), Error> {
        let mut job = get_job(&e, job_id)?;
        extend_data_ttl(&e, &DataKey::Job(job_id));
        if job.status != STATUS_SUBMITTED {
            return Err(Error::WrongPhase);
        }
        let case_manager: Address = cfg_get(&e, &DataKey::CaseManager).unwrap();
        let case = CaseManagerClient::new(&e, &case_manager).get_case(&job.case_id);
        let escrow = e.current_contract_address();
        let mut outcome = case.outcome;
        let status;
        if case.phase == PHASE_CANCELLED {
            // Seed-expired case: fee refunded to the escrow by CaseManager;
            // pass it back to the client with the budget.
            outcome = 0;
            fee_token(&e).transfer(&escrow, &job.client, &job.fee);
            budget_token(&e).transfer(&escrow, &job.client, &job.budget);
            status = STATUS_REJECTED;
        } else if outcome == OUTCOME_PASS {
            budget_token(&e).transfer(&escrow, &job.provider, &job.budget);
            status = STATUS_COMPLETED;
        } else if outcome == OUTCOME_FAIL || outcome == OUTCOME_INCONCLUSIVE {
            budget_token(&e).transfer(&escrow, &job.client, &job.budget);
            status = STATUS_REJECTED;
        } else {
            return Err(Error::DeadlineNotReached);
        }
        job.status = status;
        data_set(&e, &DataKey::Job(job_id), &job);
        extend_data_ttl(&e, &DataKey::Job(job_id));
        JobSettled { job_id, outcome, status }.publish(&e);
        Ok(())
    }

    /// Expired refund (ERC-8183 Expired): after `expired_at_ledger`, while
    /// the job was never submitted, return the budget (+ the unspent fee)
    /// to the client. A submitted job is settled through `settle` instead.
    pub fn claim_refund(e: Env, job_id: u64) -> Result<(), Error> {
        let mut job = get_job(&e, job_id)?;
        extend_data_ttl(&e, &DataKey::Job(job_id));
        if job.status != STATUS_OPEN && job.status != STATUS_FUNDED {
            return Err(Error::WrongPhase);
        }
        if e.ledger().sequence() < job.expired_at_ledger {
            return Err(Error::DeadlineNotReached);
        }
        if job.status == STATUS_FUNDED {
            let escrow = e.current_contract_address();
            fee_token(&e).transfer(&escrow, &job.client, &job.fee);
            budget_token(&e).transfer(&escrow, &job.client, &job.budget);
        }
        job.status = STATUS_EXPIRED;
        data_set(&e, &DataKey::Job(job_id), &job);
        extend_data_ttl(&e, &DataKey::Job(job_id));
        JobRefunded { job_id }.publish(&e);
        Ok(())
    }

    /// IF-8183-shaped read view of a job.
    pub fn get_job(e: Env, job_id: u64) -> Result<JobData, Error> {
        get_job(&e, job_id)
    }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

fn tier_of(tier: u32) -> Result<u32, Error> {
    match tier {
        TIER_LOW | TIER_MEDIUM | TIER_HIGH => Ok(tier),
        _ => Err(Error::InvalidTier),
    }
}

fn fee_key(tier: u32) -> Result<DataKey, Error> {
    Ok(match tier {
        TIER_LOW => DataKey::FeeLow,
        TIER_MEDIUM => DataKey::FeeMedium,
        TIER_HIGH => DataKey::FeeHigh,
        _ => return Err(Error::InvalidTier),
    })
}

fn fee_for(e: &Env, tier: u32) -> Result<i128, Error> {
    let key = fee_key(tier)?;
    Ok(cfg_get(e, &key).unwrap())
}

fn admin_of(e: &Env) -> Address {
    cfg_get(e, &DataKey::Admin).unwrap()
}

fn get_job(e: &Env, job_id: u64) -> Result<JobData, Error> {
    data_get(e, &DataKey::Job(job_id)).ok_or(Error::JobNotFound)
}

fn budget_token(e: &Env) -> soroban_sdk::token::Client<'_> {
    let token: Address = cfg_get(e, &DataKey::Token).unwrap();
    soroban_sdk::token::Client::new(e, &token)
}

fn fee_token(e: &Env) -> soroban_sdk::token::Client<'_> {
    let token: Address = cfg_get(e, &DataKey::FeeToken).unwrap();
    soroban_sdk::token::Client::new(e, &token)
}

/// `job_id` as a decimal string (the IF-2 `JobRef.job_id` is a String).
/// Max u64 is 20 digits.
fn u64_to_string(e: &Env, mut v: u64) -> String {
    if v == 0 {
        return String::from_str(e, "0");
    }
    let mut buf = [0u8; 20];
    let mut i = buf.len();
    while v > 0 {
        i -= 1;
        buf[i] = b'0' + (v % 10) as u8;
        v /= 10;
    }
    String::from_str(e, core::str::from_utf8(&buf[i..]).expect("digits are ASCII"))
}

// ---------------------------------------------------------------------------
// Typed storage helpers + TTL policy (same pattern as case-manager)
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

/// Extend a persistent entry's TTL (see `TTL_THRESHOLD_LEDGERS`). The key must exist (just written or successfully read).
fn extend_data_ttl(e: &Env, key: &DataKey) {
    e.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_TO_LEDGERS);
}

#[cfg(any(test, feature = "testutils"))]
extern crate std;
