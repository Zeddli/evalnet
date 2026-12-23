//! UsdcEscrow against a CaseManager that answers what a test sets, and a CCTP
//! messenger that takes the allowance and records the call, as Circle's does.

use evalnet_shared::{
    CaseView, Deadlines, JobRef, CHAIN_BASE_SEPOLIA, CHAIN_STELLAR_TESTNET, OUTCOME_FAIL,
    OUTCOME_INCONCLUSIVE, OUTCOME_PASS, TIER_LOW, TIER_MEDIUM,
};
use evalnet_usdc_escrow::{
    Destination, Error, Payout, Status, UsdcEscrow, UsdcEscrowClient,
};
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, Ledger as _, MockAuth, MockAuthInvoke},
    token::{Client as TokenClient, StellarAssetClient},
    Address, Bytes, BytesN, Env, IntoVal, String, Vec,
};

const BUDGET: i128 = 10_000_000;
const MAX_FEE: i128 = 1_000_000;
const NOW: u64 = 1_800_000_000;
const EXPIRES: u64 = NOW + 3_600;
const CASE: u64 = 77;

#[contract]
struct MockCaseManager;
#[contractimpl]
impl MockCaseManager {
    pub fn set(e: Env, case: CaseView) {
        e.storage().instance().set(&case.case_id, &case);
    }
    pub fn get_case(e: Env, case_id: u64) -> CaseView {
        e.storage().instance().get(&case_id).unwrap()
    }
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Burn {
    amount: i128,
    domain: u32,
    recipient: BytesN<32>,
    caller: BytesN<32>,
    max_fee: i128,
    finality: u32,
    hook: Bytes,
}

#[contract]
struct MockMessenger;
#[contractimpl]
impl MockMessenger {
    #[allow(clippy::too_many_arguments)]
    pub fn deposit_for_burn_with_hook(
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
    ) {
        caller.require_auth();
        assert!(max_fee < amount);
        let this = e.current_contract_address();
        TokenClient::new(&e, &burn_token).transfer_from(&this, &caller, &this, &amount);
        let burn = Burn {
            amount,
            domain: destination_domain,
            recipient: mint_recipient,
            caller: destination_caller,
            max_fee,
            finality: min_finality_threshold,
            hook: hook_data,
        };
        e.storage().instance().set(&symbol_short!("burn"), &burn);
    }
    pub fn last(e: Env) -> Option<Burn> {
        e.storage().instance().get(&symbol_short!("burn"))
    }
}

struct World {
    env: Env,
    usdc: Address,
    cases: Address,
    messenger: Address,
    escrow: Address,
    client: Address,
    provider: Address,
    seller: Address,
}

impl World {
    fn new() -> World {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(NOW);
        let usdc = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
        let cases = env.register(MockCaseManager, ());
        let messenger = env.register(MockMessenger, ());
        let escrow = env.register(UsdcEscrow, (cases.clone(), usdc.clone(), messenger.clone()));
        let client = Address::generate(&env);
        StellarAssetClient::new(&env, &usdc).mint(&client, &(3 * BUDGET));
        let (provider, seller) = (Address::generate(&env), Address::generate(&env));
        World { env, usdc, cases, messenger, escrow, client, provider, seller }
    }
    fn escrow(&self) -> UsdcEscrowClient<'_> {
        UsdcEscrowClient::new(&self.env, &self.escrow)
    }
    fn balance(&self, who: &Address) -> i128 {
        TokenClient::new(&self.env, &self.usdc).balance(who)
    }
    fn hash(&self, b: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[b; 32])
    }
    fn solana(&self) -> Destination {
        Destination {
            domain: 5,
            mint_recipient: self.hash(0xaa),
            destination_caller: self.hash(0),
            max_fee: MAX_FEE,
            hook_data: Bytes::from_slice(&self.env, b"cctp-forward"),
        }
    }
    fn create(&self, payout: Payout) -> u64 {
        self.escrow().create_job(
            &self.client, &self.provider, &payout, &BUDGET, &EXPIRES, &self.hash(1), &TIER_LOW,
        )
    }
    fn submitted(&self, payout: Payout) -> u64 {
        let job = self.create(payout);
        self.escrow().submit(&job, &self.hash(2));
        job
    }
    fn case(&self, job: &str, outcome: u32) -> CaseView {
        CaseView {
            case_id: CASE,
            job_ref: JobRef {
                chain: CHAIN_STELLAR_TESTNET,
                contract: self.escrow.to_string(),
                job_id: String::from_str(&self.env, job),
            },
            spec_hash: self.hash(1),
            deliverable_hash: self.hash(2),
            tier: TIER_LOW,
            phase: 5,
            members: Vec::new(&self.env),
            committee_root: self.hash(0),
            deadlines: Deadlines { seed: 0, bond: 0, commit: 0, reveal: 0, claim: 0 },
            approve: 0,
            reject: 0,
            outcome,
            bond: 0,
            fee: 0,
            per_winner_payout: 0,
        }
    }
    fn set_case(&self, case: CaseView) {
        MockCaseManagerClient::new(&self.env, &self.cases).set(&case);
    }
    fn burn(&self) -> Option<Burn> {
        MockMessengerClient::new(&self.env, &self.messenger).last()
    }
}

#[test]
fn pass_pays_a_seller_on_stellar_once() {
    let w = World::new();
    let job = w.submitted(Payout::Stellar(w.seller.clone()));
    assert_eq!(w.balance(&w.escrow), BUDGET);
    w.set_case(w.case("1", OUTCOME_PASS));
    assert_eq!(w.escrow().settle(&job, &CASE), Status::Paid);
    assert_eq!((w.balance(&w.seller), w.balance(&w.escrow)), (BUDGET, 0));
    assert_eq!(w.escrow().try_settle(&job, &CASE), Err(Ok(Error::WrongStatus)));
    assert_eq!(w.escrow().try_forward(&job), Err(Ok(Error::WrongStatus)));
}

#[test]
fn pass_goes_through_cctp_to_the_jobs_destination_once() {
    let w = World::new();
    w.create(Payout::Stellar(w.seller.clone())); // another job's money stays put
    let job = w.submitted(Payout::Cctp(w.solana()));
    assert_eq!(w.escrow().try_forward(&job), Err(Ok(Error::WrongStatus)));
    w.set_case(w.case("2", OUTCOME_PASS));
    assert_eq!(w.escrow().settle(&job, &CASE), Status::Passed);

    // Passed is final: the client cannot take the money back while it waits.
    w.env.ledger().set_timestamp(EXPIRES + 1);
    assert_eq!(w.escrow().try_refund(&job), Err(Ok(Error::WrongStatus)));

    // No signature at all: anyone may forward. CCTP's own checks still run.
    w.env.set_auths(&[]);
    w.escrow().forward(&job);
    let d = w.solana();
    assert_eq!(
        w.burn(),
        Some(Burn {
            amount: BUDGET,
            domain: 5,
            recipient: d.mint_recipient,
            caller: d.destination_caller,
            max_fee: MAX_FEE,
            finality: 1000,
            hook: d.hook_data,
        })
    );
    assert_eq!((w.balance(&w.messenger), w.balance(&w.escrow)), (BUDGET, BUDGET));
    assert_eq!(w.escrow().get_job(&job).status, Status::Paid);
    assert_eq!(w.escrow().try_forward(&job), Err(Ok(Error::WrongStatus)));
}

#[test]
fn only_the_seller_can_change_the_fee_limit() {
    let w = World::new();
    let job = w.submitted(Payout::Cctp(w.solana()));
    w.set_case(w.case("1", OUTCOME_PASS));
    w.escrow().settle(&job, &CASE);
    let as_signer = |who: &Address| {
        let invoke = MockAuthInvoke {
            contract: &w.escrow,
            fn_name: "forward_with_max_fee",
            args: (job, 2 * MAX_FEE).into_val(&w.env),
            sub_invokes: &[],
        };
        w.escrow()
            .mock_auths(&[MockAuth { address: who, invoke: &invoke }])
            .try_forward_with_max_fee(&job, &(2 * MAX_FEE))
            .is_ok()
    };
    assert!(!as_signer(&w.client));
    assert_eq!(w.burn(), None);
    assert!(as_signer(&w.provider));
    assert_eq!(w.burn().unwrap().max_fee, 2 * MAX_FEE);
}

#[test]
fn fail_and_inconclusive_refund_the_client() {
    for outcome in [OUTCOME_FAIL, OUTCOME_INCONCLUSIVE] {
        let w = World::new();
        let job = w.submitted(Payout::Cctp(w.solana()));
        w.set_case(w.case("1", outcome));
        assert_eq!(w.escrow().settle(&job, &CASE), Status::Refunded);
        assert_eq!((w.balance(&w.client), w.balance(&w.escrow)), (3 * BUDGET, 0));
        assert_eq!(w.escrow().try_forward(&job), Err(Ok(Error::WrongStatus)));
    }
}

#[test]
fn a_verdict_about_anything_else_is_refused() {
    let w = World::new();
    let job = w.submitted(Payout::Stellar(w.seller.clone()));
    let good = w.case("1", OUTCOME_PASS);
    let other = |change: fn(&World, &mut CaseView)| {
        let mut c = good.clone();
        change(&w, &mut c);
        w.set_case(c);
        w.escrow().try_settle(&job, &CASE)
    };
    let mismatch = Err(Ok(Error::CaseMismatch));
    assert_eq!(other(|_, c| c.job_ref.chain = CHAIN_BASE_SEPOLIA), mismatch);
    assert_eq!(other(|w, c| c.job_ref.contract = w.cases.to_string()), mismatch);
    assert_eq!(other(|w, c| c.job_ref.job_id = String::from_str(&w.env, "2")), mismatch);
    assert_eq!(other(|w, c| c.job_ref.job_id = String::from_str(&w.env, "01")), mismatch);
    assert_eq!(other(|w, c| c.spec_hash = w.hash(9)), mismatch);
    assert_eq!(other(|w, c| c.deliverable_hash = w.hash(9)), mismatch);
    assert_eq!(other(|_, c| c.tier = TIER_MEDIUM), mismatch);
    // Undecided or cancelled: no outcome.
    assert_eq!(other(|_, c| c.outcome = 0), Err(Ok(Error::NoVerdict)));
    assert_eq!(w.balance(&w.escrow), BUDGET);
}

#[test]
fn the_deadline_ends_delivery_and_starts_the_refund() {
    let w = World::new();
    let (undelivered, unsettled) =
        (w.create(Payout::Cctp(w.solana())), w.submitted(Payout::Cctp(w.solana())));
    assert_eq!(w.escrow().try_refund(&undelivered), Err(Ok(Error::NotExpired)));
    w.env.ledger().set_timestamp(EXPIRES);
    assert_eq!(w.escrow().try_submit(&undelivered, &w.hash(2)), Err(Ok(Error::Expired)));
    w.escrow().refund(&undelivered);
    w.escrow().refund(&unsettled);
    assert_eq!(w.balance(&w.client), 3 * BUDGET);
    assert_eq!(w.escrow().try_refund(&undelivered), Err(Ok(Error::WrongStatus)));
}

#[test]
fn a_delivery_cannot_be_replaced() {
    let w = World::new();
    let job = w.submitted(Payout::Stellar(w.seller.clone()));
    assert_eq!(w.escrow().try_submit(&job, &w.hash(3)), Err(Ok(Error::WrongStatus)));
    assert_eq!(w.escrow().try_submit(&9, &w.hash(3)), Err(Ok(Error::JobNotFound)));
}

#[test]
fn create_and_submit_need_their_owner() {
    let w = World::new();
    let job = w.create(Payout::Stellar(w.seller.clone()));
    w.env.set_auths(&[]);
    assert!(w.escrow().try_submit(&job, &w.hash(2)).is_err());
    assert!(w
        .escrow()
        .try_create_job(
            &w.client, &w.provider, &Payout::Stellar(w.seller.clone()), &BUDGET, &EXPIRES,
            &w.hash(1), &TIER_LOW,
        )
        .is_err());
    assert_eq!(w.balance(&w.escrow), BUDGET);
}

#[test]
fn jobs_that_could_not_be_paid_out_are_refused() {
    let w = World::new();
    let create = |payout: Payout, budget: i128, expires: u64, tier: u32| {
        w.escrow()
            .try_create_job(&w.client, &w.provider, &payout, &budget, &expires, &w.hash(1), &tier)
            .err()
            .map(|e| e.unwrap())
    };
    let here = || Payout::Stellar(w.seller.clone());
    let there = |f: fn(&World, &mut Destination)| {
        let mut d = w.solana();
        f(&w, &mut d);
        Payout::Cctp(d)
    };
    assert_eq!(create(here(), 0, EXPIRES, TIER_LOW), Some(Error::InvalidBudget));
    assert_eq!(create(here(), BUDGET, NOW, TIER_LOW), Some(Error::InvalidExpiry));
    assert_eq!(create(here(), BUDGET, EXPIRES, 4), Some(Error::InvalidTier));
    assert_eq!(create(there(|_, _| {}), MAX_FEE, EXPIRES, TIER_LOW), Some(Error::InvalidBudget));
    assert_eq!(create(there(|_, _| {}), BUDGET + 1, EXPIRES, TIER_LOW), Some(Error::InvalidBudget));
    let bad = Some(Error::InvalidDestination);
    assert_eq!(create(there(|_, d| d.max_fee = -1), BUDGET, EXPIRES, TIER_LOW), bad);
    assert_eq!(create(there(|w, d| d.mint_recipient = w.hash(0)), BUDGET, EXPIRES, TIER_LOW), bad);
    assert_eq!(create(there(|w, d| d.hook_data = Bytes::new(&w.env)), BUDGET, EXPIRES, TIER_LOW), bad);
    assert_eq!(w.balance(&w.client), 3 * BUDGET);
}
