#![no_std]
//! EvaluatorRegistry contract (IF-2, docs/interfaces.md).
//!
//! Holds evaluator stakes (USDC SAC), identity commitments (`id_commit =
//! Poseidon(sk)`, canonical < r and globally unique), model families and
//! contact data; tracks exit requests with a delay; and answers the
//! `eligible()` query used by the CaseManager sortition (registration
//! order, status active, stake >= min_stake).
//!
//! Open-case bookkeeping: while an operator sits on the committee of a
//! non-finalized case its `busy` counter is non-zero. The CaseManager
//! (the address configured once by the admin via `set_case_manager`) is
//! the only caller allowed to move the counter (`set_busy`), and
//! `withdraw_stake` is rejected while it is > 0.
//!
//! Error mapping for states not covered by a dedicated IF-2 code:
//! - unknown operator / already-registered operator → `NotAuthorized` /
//!   `AlreadyInitialized`;
//! - `ExitPending` (20) covers every exit-flow state violation
//!   (withdraw without a requested exit, double `request_exit`, withdraw
//!   after the stake is already gone);
//! - `WrongPhase` (4) covers "operator is still a member of a
//!   non-finalized case" (busy > 0).
//!
//! Storage layout: instance storage is loaded on every call and
//! size-capped, so it holds ONLY configuration (admin, stake token,
//! min_stake, exit delay, case manager). Per-item data — evaluator
//! records, `id_commit` uniqueness keys, the operator list (registration
//! order) and busy counters — lives in persistent storage via the typed
//! `data_*` helpers. Instance (+ code) and persistent TTLs are extended
//! to ~30 days whenever they fall below ~7 days, so entries survive
//! testnet state archival between demo calls.

use evalnet_shared::{Error, EvaluatorView};
use soroban_sdk::{
    contract, contractimpl, contracttype, Address, BytesN, Env, IntoVal, String, Symbol,
    TryFromVal, Val, Vec,
};

/// BN254 scalar field modulus r, big-endian bytes (frozen constant, same
/// value as contracts/groth16-verifier; kept local to avoid touching the
/// shared crate). 32-byte big-endian field elements must be < r.
const BN254_R_BE: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00, 0x00, 0x01,
];

/// Evaluator status codes (`EvaluatorView.status`).
pub const STATUS_ACTIVE: u32 = 1;
pub const STATUS_EXIT_PENDING: u32 = 2;
pub const STATUS_EXITED: u32 = 3;

/// Busy-counter deltas passed by the CaseManager.
pub const BUSY_INCREMENT: i32 = 1;
pub const BUSY_DECREMENT: i32 = -1;

/// TTL policy (5 s ledgers): extend to ~30 days whenever the remaining
/// TTL falls below ~7 days. Threshold must be <= extend-to (host rule).
pub const TTL_THRESHOLD_LEDGERS: u32 = 120_960;
pub const TTL_EXTEND_TO_LEDGERS: u32 = 518_400;

/// Full on-ledger record per operator. `index` is the registration index
/// (ascending registration order drives the sortition walk, IF-3);
/// `exit_at` is the earliest ledger at which the stake may be withdrawn.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Evaluator {
    pub index: u32,
    pub stake: i128,
    pub id_commit: BytesN<32>,
    pub family: Symbol,
    pub x25519_pk: BytesN<32>,
    pub endpoint: String,
    pub status: u32,
    pub strikes: u32,
    pub exit_at: u32,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    // Config: instance storage only.
    Admin,
    StakeToken,
    MinStake,
    ExitDelay,
    CaseManager,
    // Per-item data: persistent storage.
    /// All operators in registration order (append-only; exited operators
    /// stay so later registrations keep their indices).
    Operators,
    Evaluator(Address),
    /// id_commit → operator, for global uniqueness of identity commitments.
    IdCommit(BytesN<32>),
    /// Per-operator count of non-finalized cases the operator sits on.
    Busy(Address),
}

#[contract]
pub struct EvaluatorRegistry;

#[contractimpl]
impl EvaluatorRegistry {
    pub fn __constructor(
        e: Env,
        admin: Address,
        stake_token: Address,
        min_stake: i128,
        exit_delay_ledgers: u32,
    ) {
        admin.require_auth();
        assert!(min_stake > 0, "min_stake must be positive");
        cfg_set(&e, &DataKey::Admin, &admin);
        cfg_set(&e, &DataKey::StakeToken, &stake_token);
        cfg_set(&e, &DataKey::MinStake, &min_stake);
        cfg_set(&e, &DataKey::ExitDelay, &exit_delay_ledgers);
        data_set(&e, &DataKey::Operators, &Vec::<Address>::new(&e));
        extend_instance_ttl(&e);
    }

    /// Register a new evaluator and transfer its stake in. `id_commit`
    /// must be a canonical field element (< r) and globally unique;
    /// duplicates are rejected with `Error::CommitmentMismatch`.
    pub fn register(
        e: Env,
        operator: Address,
        stake: i128,
        id_commit: BytesN<32>,
        family: Symbol,
        x25519_pk: BytesN<32>,
        endpoint: String,
    ) -> Result<(), Error> {
        operator.require_auth();
        extend_instance_ttl(&e);
        let min_stake: i128 = cfg_get(&e, &DataKey::MinStake).unwrap();
        if stake < min_stake {
            return Err(Error::InsufficientStake);
        }
        if id_commit.to_array() >= BN254_R_BE {
            return Err(Error::NonCanonicalField);
        }
        if data_get::<Evaluator>(&e, &DataKey::Evaluator(operator.clone())).is_some() {
            return Err(Error::AlreadyInitialized);
        }
        if data_get::<Address>(&e, &DataKey::IdCommit(id_commit.clone())).is_some() {
            return Err(Error::CommitmentMismatch);
        }

        let token = stake_token(&e);
        token.transfer(&operator, e.current_contract_address(), &stake);

        let mut operators: Vec<Address> = data_get(&e, &DataKey::Operators).unwrap();
        let index = operators.len();
        operators.push_back(operator.clone());
        data_set(&e, &DataKey::Operators, &operators);
        extend_data_ttl(&e, &DataKey::Operators);

        let evaluator = Evaluator {
            index,
            stake,
            id_commit: id_commit.clone(),
            family,
            x25519_pk,
            endpoint,
            status: STATUS_ACTIVE,
            strikes: 0,
            exit_at: 0,
        };
        data_set(&e, &DataKey::Evaluator(operator.clone()), &evaluator);
        extend_data_ttl(&e, &DataKey::Evaluator(operator.clone()));
        data_set(&e, &DataKey::IdCommit(id_commit.clone()), &operator);
        extend_data_ttl(&e, &DataKey::IdCommit(id_commit));
        Ok(())
    }

    /// Add stake (transferred in from the operator).
    pub fn top_up(e: Env, operator: Address, amount: i128) -> Result<(), Error> {
        operator.require_auth();
        extend_instance_ttl(&e);
        let mut evaluator = get_evaluator_record(&e, &operator)?;
        if evaluator.status == STATUS_EXITED {
            return Err(Error::ExitPending);
        }
        evaluator.stake = evaluator
            .stake
            .checked_add(amount)
            .expect("stake overflow");
        let token = stake_token(&e);
        token.transfer(&operator, e.current_contract_address(), &amount);
        let key = DataKey::Evaluator(operator);
        data_set(&e, &key, &evaluator);
        extend_data_ttl(&e, &key);
        Ok(())
    }

    /// Request exit: stake becomes withdrawable after `exit_delay_ledgers`
    /// (and only when the operator is not sitting on any open case).
    pub fn request_exit(e: Env, operator: Address) -> Result<(), Error> {
        operator.require_auth();
        extend_instance_ttl(&e);
        let mut evaluator = get_evaluator_record(&e, &operator)?;
        if evaluator.status != STATUS_ACTIVE {
            return Err(Error::ExitPending);
        }
        let delay: u32 = cfg_get(&e, &DataKey::ExitDelay).unwrap();
        evaluator.status = STATUS_EXIT_PENDING;
        evaluator.exit_at = e
            .ledger()
            .sequence()
            .checked_add(delay)
            .expect("exit_at overflow");
        let key = DataKey::Evaluator(operator);
        data_set(&e, &key, &evaluator);
        extend_data_ttl(&e, &key);
        Ok(())
    }

    /// Withdraw the stake: only after the exit delay has elapsed and while
    /// the operator is not a member of any non-finalized case (busy == 0).
    pub fn withdraw_stake(e: Env, operator: Address) -> Result<(), Error> {
        operator.require_auth();
        extend_instance_ttl(&e);
        let mut evaluator = get_evaluator_record(&e, &operator)?;
        if evaluator.status != STATUS_EXIT_PENDING {
            return Err(Error::ExitPending);
        }
        if e.ledger().sequence() < evaluator.exit_at {
            return Err(Error::DeadlineNotReached);
        }
        if busy(&e, &operator) > 0 {
            return Err(Error::WrongPhase);
        }
        let stake = evaluator.stake;
        evaluator.stake = 0;
        evaluator.status = STATUS_EXITED;
        let token = stake_token(&e);
        token.transfer(&self_addr(&e), &operator, &stake);
        let key = DataKey::Evaluator(operator);
        data_set(&e, &key, &evaluator);
        extend_data_ttl(&e, &key);
        Ok(())
    }

    /// Move the per-operator open-case counter. Callable only by the
    /// configured CaseManager: the calling contract's address must be the
    /// one set by `set_case_manager` (cross-contract calls are implicitly
    /// authorized as the calling contract).
    pub fn set_busy(e: Env, operator: Address, delta: i32) -> Result<(), Error> {
        extend_instance_ttl(&e);
        let case_manager: Address = cfg_get(&e, &DataKey::CaseManager).ok_or(Error::NotAuthorized)?;
        case_manager.require_auth();
        let current = busy(&e, &operator);
        let next = current as i64 + delta as i64;
        assert!(next >= 0, "busy counter underflow");
        let key = DataKey::Busy(operator);
        data_set(&e, &key, &(next as u32));
        extend_data_ttl(&e, &key);
        Ok(())
    }

    /// Admin: configure the only address allowed to call `set_busy`.
    pub fn set_case_manager(e: Env, case_manager: Address) -> Result<(), Error> {
        extend_instance_ttl(&e);
        let admin: Address = cfg_get(&e, &DataKey::Admin).unwrap();
        admin.require_auth();
        cfg_set(&e, &DataKey::CaseManager, &case_manager);
        Ok(())
    }

    /// IF-2 `get_evaluator`.
    pub fn get_evaluator(e: Env, operator: Address) -> Result<EvaluatorView, Error> {
        extend_instance_ttl(&e);
        let rec = get_evaluator_record(&e, &operator)?;
        Ok(EvaluatorView {
            stake: rec.stake,
            id_commit: rec.id_commit,
            family: rec.family,
            x25519_pk: rec.x25519_pk,
            endpoint: rec.endpoint,
            status: rec.status,
            strikes: rec.strikes,
        })
    }

    /// IF-3 sortition input: eligible operators in registration order
    /// (ascending registration index), status active, stake >= min_stake.
    pub fn eligible(e: Env) -> Result<Vec<Address>, Error> {
        extend_instance_ttl(&e);
        let min_stake: i128 = cfg_get(&e, &DataKey::MinStake).unwrap();
        let operators: Vec<Address> = data_get(&e, &DataKey::Operators).unwrap();
        let mut out = Vec::new(&e);
        for i in 0..operators.len() {
            let operator = operators.get_unchecked(i);
            let rec: Evaluator = data_get(&e, &DataKey::Evaluator(operator.clone()))
                .expect("operator record missing");
            if rec.status == STATUS_ACTIVE && rec.stake >= min_stake {
                out.push_back(operator);
            }
        }
        Ok(out)
    }
}

fn stake_token(e: &Env) -> soroban_sdk::token::Client<'_> {
    let token: Address = cfg_get(e, &DataKey::StakeToken).unwrap();
    soroban_sdk::token::Client::new(e, &token)
}

fn self_addr(e: &Env) -> Address {
    e.current_contract_address()
}

fn busy(e: &Env, operator: &Address) -> u32 {
    data_get::<u32>(e, &DataKey::Busy(operator.clone())).unwrap_or(0)
}

/// Fetch a record or fail with `NotAuthorized` (unknown operator).
fn get_evaluator_record(e: &Env, operator: &Address) -> Result<Evaluator, Error> {
    data_get(e, &DataKey::Evaluator(operator.clone())).ok_or(Error::NotAuthorized)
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
