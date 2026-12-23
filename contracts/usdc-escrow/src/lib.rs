#![no_std]
//! UsdcEscrow: a buyer on Stellar pays a seller on any chain CCTP reaches
//! (IF-6). The buyer locks USDC with `create_job`, the seller's key here
//! delivers with `submit`, and `settle` reads the verdict straight from
//! CaseManager. A pass pays the seller on Stellar, or lets anyone call
//! `forward`, which burns the USDC through Circle's CCTP for the destination
//! fixed in the job. Anything else refunds the buyer.
//!
//! Unlike StellarEscrow, this contract does not open its case: the gateway
//! does, after an x402 payment, as for a job on Base. The contract therefore
//! trusts nobody's word for the verdict. It checks that the case is about this
//! contract, this job, and exactly these two hashes. CaseManager gives a job
//! one case, so nobody can ask again until a verdict suits them.
//!
//! There is no admin, and nothing can be changed after deployment.

use evalnet_shared::{
    tier_n_f, CaseView, CHAIN_STELLAR_TESTNET, OUTCOME_FAIL, OUTCOME_INCONCLUSIVE, OUTCOME_PASS,
};
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, token,
    Address, Bytes, BytesN, Env, String,
};

#[contractclient(name = "CaseManagerClient")]
pub trait CaseManagerSpec {
    fn get_case(e: Env, case_id: u64) -> CaseView;
}

/// The part of Circle's TokenMessengerMinterV2 used here.
#[contractclient(name = "TokenMessengerClient")]
pub trait TokenMessengerSpec {
    #[allow(clippy::too_many_arguments)]
    fn deposit_for_burn_with_hook(
        e: Env,
        caller: Address,
        amount: i128,
        destination_domain: u32,
        mint_recipient: BytesN<32>,
        burn_token: Address,
        destination_caller: BytesN<32>,
        max_fee: i128,
        min_finality_threshold: u32,
        hook_data: Bytes,
    );
}

/// CCTP's fast transfer.
const FAST_TRANSFER: u32 = 1000;
/// CCTP counts USDC in 6 decimals, Stellar in 7: the last digit cannot travel.
const CCTP_UNIT: i128 = 10;

/// About 30 days, so that a job outlives its deadline.
const TTL_THRESHOLD_LEDGERS: u32 = 34_560;
const TTL_EXTEND_TO_LEDGERS: u32 = 518_400;

/// Where a seller on another chain is paid, in CCTP's terms.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Destination {
    pub domain: u32,
    pub mint_recipient: BytesN<32>,
    pub destination_caller: BytesN<32>,
    /// The most CCTP may take from the payout, in Stellar's USDC units.
    pub max_fee: i128,
    pub hook_data: Bytes,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Payout {
    Stellar(Address),
    Cctp(Destination),
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Status {
    Funded = 1,
    Submitted = 2,
    /// Passed, and the money waits here for `forward`.
    Passed = 3,
    Paid = 4,
    Refunded = 5,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Job {
    pub client: Address,
    /// The seller's key on Stellar: it delivers, but cannot redirect the payout.
    pub provider: Address,
    pub payout: Payout,
    pub budget: i128,
    /// Unix seconds. From then on the client can take back an unsettled job.
    pub expires_at: u64,
    pub spec_hash: BytesN<32>,
    pub tier: u32,
    pub status: Status,
    pub deliverable_hash: Option<BytesN<32>>,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    CaseManager,
    Usdc,
    TokenMessenger,
    NextJobId,
    Job(u64),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    JobNotFound = 1,
    WrongStatus = 2,
    Expired = 3,
    NotExpired = 4,
    InvalidTier = 5,
    InvalidBudget = 6,
    InvalidExpiry = 7,
    InvalidDestination = 8,
    /// The case is about another job, brief, delivery or tier.
    CaseMismatch = 9,
    NoVerdict = 10,
}

#[contractevent(topics = ["job", "created"], data_format = "vec")]
pub struct JobCreated {
    pub job_id: u64,
    pub client: Address,
    pub provider: Address,
    pub budget: i128,
}

#[contractevent(topics = ["job", "submitted"], data_format = "vec")]
pub struct JobSubmitted {
    pub job_id: u64,
    pub deliverable_hash: BytesN<32>,
}

#[contractevent(topics = ["job", "settled"], data_format = "vec")]
pub struct JobSettled {
    pub job_id: u64,
    pub case_id: u64,
    pub status: Status,
}

#[contractevent(topics = ["job", "forwarded"], data_format = "vec")]
pub struct JobForwarded {
    pub job_id: u64,
    pub domain: u32,
    pub max_fee: i128,
}

#[contractevent(topics = ["job", "refunded"], data_format = "vec")]
pub struct JobRefunded {
    pub job_id: u64,
}

#[contract]
pub struct UsdcEscrow;

#[contractimpl]
impl UsdcEscrow {
    pub fn __constructor(e: Env, case_manager: Address, usdc: Address, token_messenger: Address) {
        let config = e.storage().instance();
        config.set(&DataKey::CaseManager, &case_manager);
        config.set(&DataKey::Usdc, &usdc);
        config.set(&DataKey::TokenMessenger, &token_messenger);
        config.set(&DataKey::NextJobId, &1u64);
    }

    /// Opens a job and takes its budget from the client.
    #[allow(clippy::too_many_arguments)]
    pub fn create_job(
        e: Env,
        client: Address,
        provider: Address,
        payout: Payout,
        budget: i128,
        expires_at: u64,
        spec_hash: BytesN<32>,
        tier: u32,
    ) -> Result<u64, Error> {
        client.require_auth();
        if tier_n_f(tier).is_none() {
            return Err(Error::InvalidTier);
        }
        if budget <= 0 {
            return Err(Error::InvalidBudget);
        }
        if expires_at <= e.ledger().timestamp() {
            return Err(Error::InvalidExpiry);
        }
        if let Payout::Cctp(d) = &payout {
            // A payout CCTP would refuse must not get into escrow.
            if d.max_fee < 0 || d.hook_data.is_empty() || is_zero(&d.mint_recipient) {
                return Err(Error::InvalidDestination);
            }
            if budget % CCTP_UNIT != 0 || budget <= d.max_fee {
                return Err(Error::InvalidBudget);
            }
        }
        let job_id: u64 = config(&e, &DataKey::NextJobId);
        e.storage().instance().set(&DataKey::NextJobId, &(job_id + 1));
        let job = Job {
            client: client.clone(),
            provider: provider.clone(),
            payout,
            budget,
            expires_at,
            spec_hash,
            tier,
            status: Status::Funded,
            deliverable_hash: None,
        };
        save(&e, job_id, &job);
        usdc(&e).transfer(&client, e.current_contract_address(), &budget);
        JobCreated { job_id, client, provider, budget }.publish(&e);
        Ok(job_id)
    }

    /// The seller delivers, before the deadline.
    pub fn submit(e: Env, job_id: u64, deliverable_hash: BytesN<32>) -> Result<(), Error> {
        let mut job = load(&e, job_id)?;
        job.provider.require_auth();
        if job.status != Status::Funded {
            return Err(Error::WrongStatus);
        }
        if e.ledger().timestamp() >= job.expires_at {
            return Err(Error::Expired);
        }
        job.status = Status::Submitted;
        job.deliverable_hash = Some(deliverable_hash.clone());
        save(&e, job_id, &job);
        JobSubmitted { job_id, deliverable_hash }.publish(&e);
        Ok(())
    }

    /// Applies the verdict of the job's case. Anyone may call it.
    pub fn settle(e: Env, job_id: u64, case_id: u64) -> Result<Status, Error> {
        let mut job = load(&e, job_id)?;
        if job.status != Status::Submitted {
            return Err(Error::WrongStatus);
        }
        let this = e.current_contract_address();
        let case = CaseManagerClient::new(&e, &config(&e, &DataKey::CaseManager)).get_case(&case_id);
        if case.job_ref.chain != CHAIN_STELLAR_TESTNET
            || case.job_ref.contract != this.to_string()
            || case.job_ref.job_id != decimal(&e, job_id)
            || case.spec_hash != job.spec_hash
            || Some(case.deliverable_hash) != job.deliverable_hash
            || case.tier != job.tier
        {
            return Err(Error::CaseMismatch);
        }
        let pay_now = match (case.outcome, &job.payout) {
            (OUTCOME_PASS, Payout::Stellar(seller)) => {
                job.status = Status::Paid;
                Some(seller.clone())
            }
            (OUTCOME_PASS, Payout::Cctp(_)) => {
                job.status = Status::Passed;
                None
            }
            (OUTCOME_FAIL | OUTCOME_INCONCLUSIVE, _) => {
                job.status = Status::Refunded;
                Some(job.client.clone())
            }
            // Not decided yet, or cancelled without a verdict.
            _ => return Err(Error::NoVerdict),
        };
        save(&e, job_id, &job);
        if let Some(to) = pay_now {
            usdc(&e).transfer(&this, &to, &job.budget);
        }
        JobSettled { job_id, case_id, status: job.status }.publish(&e);
        Ok(job.status)
    }

    /// Sends a passed job's money to the seller's chain. Anyone may call it.
    pub fn forward(e: Env, job_id: u64) -> Result<(), Error> {
        let job = load(&e, job_id)?;
        send(&e, job_id, job, None)
    }

    /// The same with another fee limit, for when CCTP's fee rises above the
    /// usual one. Only the seller: the fee comes out of its payout.
    pub fn forward_with_max_fee(e: Env, job_id: u64, max_fee: i128) -> Result<(), Error> {
        let job = load(&e, job_id)?;
        job.provider.require_auth();
        send(&e, job_id, job, Some(max_fee))
    }

    /// Returns the budget of a job that was not settled before its deadline.
    pub fn refund(e: Env, job_id: u64) -> Result<(), Error> {
        let mut job = load(&e, job_id)?;
        if job.status != Status::Funded && job.status != Status::Submitted {
            return Err(Error::WrongStatus);
        }
        if e.ledger().timestamp() < job.expires_at {
            return Err(Error::NotExpired);
        }
        job.status = Status::Refunded;
        save(&e, job_id, &job);
        usdc(&e).transfer(&e.current_contract_address(), &job.client, &job.budget);
        JobRefunded { job_id }.publish(&e);
        Ok(())
    }

    pub fn get_job(e: Env, job_id: u64) -> Result<Job, Error> {
        load(&e, job_id)
    }
}

fn send(e: &Env, job_id: u64, mut job: Job, max_fee: Option<i128>) -> Result<(), Error> {
    if job.status != Status::Passed {
        return Err(Error::WrongStatus);
    }
    let Payout::Cctp(d) = job.payout.clone() else {
        return Err(Error::WrongStatus);
    };
    let max_fee = max_fee.unwrap_or(d.max_fee);
    job.status = Status::Paid;
    save(e, job_id, &job);
    let this = e.current_contract_address();
    let token: Address = config(e, &DataKey::Usdc);
    let messenger: Address = config(e, &DataKey::TokenMessenger);
    // The allowance ends with this ledger; CCTP uses all of it here.
    usdc(e).approve(&this, &messenger, &job.budget, &e.ledger().sequence());
    TokenMessengerClient::new(e, &messenger).deposit_for_burn_with_hook(
        &this,
        &job.budget,
        &d.domain,
        &d.mint_recipient,
        &token,
        &d.destination_caller,
        &max_fee,
        &FAST_TRANSFER,
        &d.hook_data,
    );
    JobForwarded { job_id, domain: d.domain, max_fee }.publish(e);
    Ok(())
}

fn config<V: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(e: &Env, key: &DataKey) -> V {
    e.storage().instance().get(key).unwrap()
}

fn usdc(e: &Env) -> token::Client<'_> {
    token::Client::new(e, &config(e, &DataKey::Usdc))
}

fn load(e: &Env, job_id: u64) -> Result<Job, Error> {
    e.storage().persistent().get(&DataKey::Job(job_id)).ok_or(Error::JobNotFound)
}

fn save(e: &Env, job_id: u64, job: &Job) {
    let key = DataKey::Job(job_id);
    e.storage().persistent().set(&key, job);
    e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_TO_LEDGERS);
}

fn is_zero(b: &BytesN<32>) -> bool {
    b.to_array() == [0u8; 32]
}

/// `job_id` as it is written in `JobRef`.
fn decimal(e: &Env, mut v: u64) -> String {
    let mut buf = [0u8; 20];
    let mut i = buf.len();
    loop {
        i -= 1;
        buf[i] = b'0' + (v % 10) as u8;
        v /= 10;
        if v == 0 {
            return String::from_bytes(e, &buf[i..]);
        }
    }
}

#[cfg(test)]
extern crate std;
