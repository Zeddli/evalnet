//! The built program in LiteSVM. Build it first: `cargo build-sbf --arch v3 --tools-version v1.57`.
//! CCTP itself is not here: `forward` past its checks runs on devnet.

use anchor_lang::{
    prelude::Pubkey, solana_program::instruction::AccountMeta, solana_program::instruction::Instruction,
    AccountDeserialize, InstructionData, ToAccountMetas,
};
use anchor_spl::associated_token::get_associated_token_address;
use ed25519_dalek::{Signer as _, SigningKey};
use evalnet_solana_escrow::{
    self as escrow, accounts, digest, instruction, vault_of, Destination, Job, NewJob, Outcome, Payout, Status,
    Verdict, JOB_SEED, TOKEN_MESSENGER,
};
use litesvm::LiteSVM;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use spl_token_interface::{instruction as spl, ID as TOKEN};

const BUDGET: u64 = 1_000_000;
const MAX_FEE: u64 = 100_000;
const NOW: i64 = 1_800_000_000;
const SYSTEM: Pubkey = Pubkey::new_from_array([0; 32]);
const RENT: Pubkey = Pubkey::from_str_const("SysvarRent111111111111111111111111111111111");
const ATA: Pubkey = anchor_spl::associated_token::ID;
const INSTRUCTIONS: Pubkey = Pubkey::from_str_const("Sysvar1nstructions1111111111111111111111111");
const ED25519: Pubkey = Pubkey::from_str_const("Ed25519SigVerify111111111111111111111111111");

struct World {
    svm: LiteSVM,
    mint: Pubkey,
    client: Keypair,
    provider: Keypair,
    seller: Pubkey,
    stranger: Keypair,
    evaluator: SigningKey,
}

impl World {
    fn new() -> World {
        let mut svm = LiteSVM::new();
        let so = concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/deploy/evalnet_solana_escrow.so");
        svm.add_program_from_file(escrow::ID, so).expect("run cargo build-sbf first");
        let mut w = World {
            svm,
            mint: Pubkey::default(),
            client: Keypair::new(),
            provider: Keypair::new(),
            seller: Pubkey::new_unique(),
            stranger: Keypair::new(),
            evaluator: SigningKey::from_bytes(&[7; 32]),
        };
        for k in [&w.client, &w.provider, &w.stranger] {
            w.svm.airdrop(&k.pubkey(), 10_000_000_000).unwrap();
        }
        w.at(NOW);
        let (mint, client) = (Keypair::new(), w.client.insecure_clone());
        w.mint = mint.pubkey();
        let create = Instruction {
            program_id: SYSTEM,
            accounts: vec![AccountMeta::new(client.pubkey(), true), AccountMeta::new(mint.pubkey(), true)],
            data: [&0u32.to_le_bytes()[..], &10_000_000u64.to_le_bytes(), &82u64.to_le_bytes(), TOKEN.as_ref()].concat(),
        };
        let init = spl::initialize_mint(&TOKEN, &w.mint, &client.pubkey(), None, 6).unwrap();
        w.send(&[create, init], &[&client, &mint]).unwrap();
        for owner in [client.pubkey(), w.seller, w.stranger.pubkey()] {
            w.open_tokens(owner);
        }
        let to = w.tokens(&client.pubkey());
        let mint_to = spl::mint_to(&TOKEN, &w.mint, &to, &client.pubkey(), &[], 3 * BUDGET).unwrap();
        w.send(&[mint_to], &[&client]).unwrap();
        w
    }

    fn at(&mut self, time: i64) {
        let mut clock = self.svm.get_sysvar::<anchor_lang::prelude::Clock>();
        clock.unix_timestamp = time;
        self.svm.set_sysvar(&clock);
    }

    /// The first signer pays. Errors come back as text.
    fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<(), String> {
        self.svm.expire_blockhash();
        let message = Message::new(ixs, Some(&signers[0].pubkey()));
        let tx = Transaction::new(signers, message, self.svm.latest_blockhash());
        self.svm.send_transaction(tx).map(|_| ()).map_err(|e| format!("{:?} {:?}", e.err, e.meta.logs))
    }

    fn tokens(&self, owner: &Pubkey) -> Pubkey {
        get_associated_token_address(owner, &self.mint)
    }
    fn open_tokens(&mut self, owner: Pubkey) {
        let payer = self.client.insecure_clone();
        let accounts = vec![
            AccountMeta::new(payer.pubkey(), true),
            AccountMeta::new(self.tokens(&owner), false),
            AccountMeta::new_readonly(owner, false),
            AccountMeta::new_readonly(self.mint, false),
            AccountMeta::new_readonly(SYSTEM, false),
            AccountMeta::new_readonly(TOKEN, false),
        ];
        self.send(&[Instruction { program_id: ATA, accounts, data: vec![1] }], &[&payer]).unwrap();
    }
    fn balance(&self, account: &Pubkey) -> u64 {
        let a = self.svm.get_account(account).unwrap();
        u64::from_le_bytes(a.data[64..72].try_into().unwrap())
    }
    fn client_balance(&self) -> u64 {
        self.balance(&self.tokens(&self.client.pubkey()))
    }
    fn job(&self, id: u64) -> Job {
        Job::try_deserialize(&mut &self.svm.get_account(&job_of(id)).unwrap().data[..]).unwrap()
    }

    fn new_job(&self, id: u64, payout: Payout) -> NewJob {
        NewJob {
            id,
            provider: self.provider.pubkey(),
            evaluator: Pubkey::new_from_array(self.evaluator.verifying_key().to_bytes()),
            amount: BUDGET,
            expires_at: NOW + 3_600,
            spec_hash: [1; 32],
            tier: 1,
            payout,
        }
    }
    fn create(&mut self, new: NewJob) -> Result<(), String> {
        let client = self.client.insecure_clone();
        let job = job_of(new.id);
        let ix = call(
            accounts::CreateJob {
                client: client.pubkey(),
                job,
                vault: vault_of(&job),
                client_tokens: self.tokens(&client.pubkey()),
                mint: self.mint,
                token_program: TOKEN,
                system_program: SYSTEM,
            },
            instruction::CreateJob { new },
        );
        self.send(&[ix], &[&client])
    }
    fn submit(&mut self, id: u64, by: &Keypair) -> Result<(), String> {
        let ix = call(
            accounts::Submit { provider: by.pubkey(), job: job_of(id) },
            instruction::Submit { deliverable_hash: [2; 32] },
        );
        self.send(&[ix], &[by])
    }
    fn submitted(&mut self, id: u64, payout: Payout) {
        self.create(self.new_job(id, payout)).unwrap();
        let provider = self.provider.insecure_clone();
        self.submit(id, &provider).unwrap();
    }
    fn exit(&self, id: u64, payee: Option<Pubkey>) -> accounts::Escrow {
        accounts::Escrow {
            vault: vault_of(&job_of(id)),
            payee_tokens: payee.map(|p| self.tokens(&p)),
            client: self.client.pubkey(),
            token_program: TOKEN,
        }
    }
    fn settle_ix(&self, id: u64, exit: accounts::Escrow, verdict: Verdict) -> Instruction {
        call(
            accounts::Settle { job: job_of(id), escrow: exit, instructions: INSTRUCTIONS },
            instruction::Settle { verdict },
        )
    }
    /// A verdict signed for this job, sent by somebody with no part in it.
    fn settle(&mut self, id: u64, outcome: Outcome, payee: Option<Pubkey>) -> Result<(), String> {
        let v = verdict(outcome);
        let signed = signed(&self.evaluator, &digest(&self.job(id), &v).unwrap());
        let ix = self.settle_ix(id, self.exit(id, payee), v);
        let stranger = self.stranger.insecure_clone();
        self.send(&[signed, ix], &[&stranger])
    }
    fn refund(&mut self, id: u64) -> Result<(), String> {
        let exit = self.exit(id, Some(self.client.pubkey()));
        let ix = call(accounts::Refund { job: job_of(id), escrow: exit }, instruction::Refund {});
        let stranger = self.stranger.insecure_clone();
        self.send(&[ix], &[&stranger])
    }
    fn forward(&mut self, id: u64, max_fee: Option<u64>, burn_from: Pubkey) -> Result<(), String> {
        let stranger = self.stranger.insecure_clone();
        let mut ix = call(
            accounts::Forward {
                payer: stranger.pubkey(),
                job: job_of(id),
                vault: vault_of(&job_of(id)),
                client: self.client.pubkey(),
                token_messenger: TOKEN_MESSENGER,
                token_program: TOKEN,
            },
            instruction::Forward { max_fee },
        );
        ix.accounts.push(AccountMeta::new_readonly(SYSTEM, false));
        ix.accounts.push(AccountMeta::new(burn_from, false));
        self.send(&[ix], &[&stranger])
    }
}

fn job_of(id: u64) -> Pubkey {
    Pubkey::find_program_address(&[JOB_SEED, &id.to_le_bytes()], &escrow::ID).0
}
fn call(accounts: impl ToAccountMetas, data: impl InstructionData) -> Instruction {
    Instruction { program_id: escrow::ID, accounts: accounts.to_account_metas(None), data: data.data() }
}
fn verdict(outcome: Outcome) -> Verdict {
    let (approve, reject) = if outcome == Outcome::Pass { (3, 1) } else { (0, 4) };
    Verdict {
        case_id: 42,
        outcome,
        approve,
        reject,
        abstain: 0,
        issued_at: 1_766_300_000,
        case_manager: "CDEKPBGPL56FADRILDCOPZCJJWVZH6DLAGNZ4TUHYP23HWGLCNNLQYZX".into(),
        ledger: 123_456,
        stellar_tx: [3; 32],
    }
}
fn signed(key: &SigningKey, message: &[u8; 32]) -> Instruction {
    let header = [1u8, 0, 48, 0, 0xff, 0xff, 16, 0, 0xff, 0xff, 112, 0, 32, 0, 0xff, 0xff];
    let data =
        [&header[..], key.verifying_key().as_bytes(), &key.sign(message).to_bytes(), message].concat();
    Instruction { program_id: ED25519, accounts: vec![], data }
}
fn elsewhere() -> Payout {
    Payout::Cctp(Destination {
        domain: 6,
        mint_recipient: [9; 32],
        destination_caller: [0; 32],
        max_fee: MAX_FEE,
        hook_data: vec![1; 32],
    })
}
fn refused(result: Result<(), String>, code: &str) {
    let e = result.expect_err("must be refused");
    assert!(e.contains(code), "expected {code}: {e}");
}

#[test]
fn the_digest_is_the_one_the_gateway_signs() {
    // Printed by services/gateway/test/solana-escrow.test.ts for the same verdict.
    let mut job = Job {
        id: 7,
        client: SYSTEM,
        provider: SYSTEM,
        evaluator: SYSTEM,
        mint: SYSTEM,
        amount: 0,
        expires_at: 0,
        spec_hash: [1; 32],
        tier: 1,
        status: Status::Submitted,
        bump: 0,
        deliverable_hash: Some([2; 32]),
        payout: elsewhere(),
    };
    let hex = |d: [u8; 32]| d.iter().map(|b| format!("{b:02x}")).collect::<String>();
    assert_eq!(hex(digest(&job, &verdict(Outcome::Pass)).unwrap()), include_str!("digest.txt").trim());
    job.deliverable_hash = None;
    assert!(digest(&job, &verdict(Outcome::Pass)).is_err());
    job.deliverable_hash = Some([2; 32]);
    let quoted = Verdict { case_manager: format!("\"{}", "C".repeat(55)), ..verdict(Outcome::Pass) };
    assert!(digest(&job, &quoted).is_err());
}

#[test]
fn pass_pays_a_seller_on_solana_once() {
    let mut w = World::new();
    let seller = w.seller;
    w.submitted(1, Payout::Solana(seller));
    let vault = vault_of(&job_of(1));
    assert_eq!((w.balance(&vault), w.client_balance()), (BUDGET, 2 * BUDGET));
    w.settle(1, Outcome::Pass, Some(seller)).unwrap();
    assert_eq!(w.balance(&w.tokens(&seller)), BUDGET);
    assert_eq!(w.job(1).status, Status::Paid);
    assert!(w.svm.get_account(&vault).is_none_or(|a| a.lamports == 0));
    // The id can never be used again, nor the verdict.
    assert!(w.settle(1, Outcome::Pass, Some(seller)).is_err());
    let again = w.new_job(1, Payout::Solana(seller));
    assert!(w.create(again).is_err());
}

#[test]
fn fail_and_inconclusive_refund_the_client() {
    let mut w = World::new();
    let client = w.client.pubkey();
    for (id, outcome) in [(1, Outcome::Fail), (2, Outcome::Inconclusive)] {
        w.submitted(id, elsewhere());
        w.settle(id, outcome, Some(client)).unwrap();
        assert_eq!((w.job(id).status, w.client_balance()), (Status::Refunded, 3 * BUDGET));
    }
}

#[test]
fn a_pass_for_another_chain_waits_and_cannot_be_refunded() {
    let mut w = World::new();
    w.submitted(1, elsewhere());
    w.settle(1, Outcome::Pass, None).unwrap();
    assert_eq!(w.job(1).status, Status::Passed);
    w.at(NOW + 4_000);
    refused(w.refund(1), "WrongStatus");
    // Only the seller sets the fee limit, and only this job's vault is burned.
    refused(w.forward(1, Some(BUDGET - 1), vault_of(&job_of(1))), "NotProvider");
    w.submitted_later(2);
    refused(w.forward(1, None, vault_of(&job_of(2))), "WrongVault");
    refused(w.forward(2, None, vault_of(&job_of(2))), "WrongStatus");
    assert_eq!(w.balance(&vault_of(&job_of(1))), BUDGET);
}

#[test]
fn money_only_goes_to_the_payee_from_the_right_vault() {
    let mut w = World::new();
    let (seller, stranger) = (w.seller, w.stranger.pubkey());
    w.submitted(1, Payout::Solana(seller));
    refused(w.settle(1, Outcome::Pass, Some(stranger)), "WrongPayee");
    refused(w.settle(1, Outcome::Pass, None), "WrongPayee");

    // An empty account that also belongs to the job, to settle it without paying.
    w.open_tokens(job_of(1));
    let v = verdict(Outcome::Pass);
    let check = signed(&w.evaluator, &digest(&w.job(1), &v).unwrap());
    let key = w.stranger.insecure_clone();
    let exit = accounts::Escrow { vault: w.tokens(&job_of(1)), ..w.exit(1, Some(seller)) };
    let ix = w.settle_ix(1, exit, v.clone());
    refused(w.send(&[check.clone(), ix], &[&key]), "WrongVault");
    // The vault's rent goes to the client, not to whoever settles.
    let exit = accounts::Escrow { client: stranger, ..w.exit(1, Some(seller)) };
    let ix = w.settle_ix(1, exit, v);
    refused(w.send(&[check, ix], &[&key]), "WrongPayee");
    assert_eq!(w.balance(&vault_of(&job_of(1))), BUDGET);
}

#[test]
fn only_the_evaluators_signature_of_this_verdict_settles() {
    let mut w = World::new();
    let seller = w.seller;
    w.submitted(1, Payout::Solana(seller));
    w.submitted(2, Payout::Solana(seller));
    let key = w.stranger.insecure_clone();
    let v = verdict(Outcome::Pass);
    let good = signed(&w.evaluator, &digest(&w.job(1), &v).unwrap());
    let ix = |w: &World, id| w.settle_ix(id, w.exit(id, Some(seller)), v.clone());
    let (one, two) = (ix(&w, 1), ix(&w, 2));

    refused(w.send(&[one.clone()], &[&key]), "NotSigned");
    refused(w.send(&[good.clone(), two], &[&key]), "NotSigned");
    let fail = signed(&w.evaluator, &digest(&w.job(1), &verdict(Outcome::Fail)).unwrap());
    refused(w.send(&[fail, one.clone()], &[&key]), "NotSigned");
    let forged = signed(&SigningKey::from_bytes(&[8; 32]), &digest(&w.job(1), &v).unwrap());
    refused(w.send(&[forged, one.clone()], &[&key]), "NotSigned");
    // Our key and message, but the check itself reads them from elsewhere.
    let mut elsewhere = good.clone();
    elsewhere.data[2..4].copy_from_slice(&0u16.to_le_bytes());
    assert!(w.send(&[elsewhere, one.clone()], &[&key]).is_err());
    let mut broken = good.clone();
    broken.data[60] ^= 1;
    assert!(w.send(&[broken, one.clone()], &[&key]).is_err());
    let not_a_check = Instruction { program_id: ATA, ..good.clone() };
    assert!(w.send(&[not_a_check, one.clone()], &[&key]).is_err());
    assert_eq!(w.job(1).status, Status::Submitted);
    w.send(&[good, one], &[&key]).unwrap();
}

#[test]
fn the_deadline_ends_delivery_and_starts_the_refund() {
    let mut w = World::new();
    let provider = w.provider.insecure_clone();
    let undelivered = w.new_job(1, elsewhere());
    w.create(undelivered).unwrap();
    w.submitted(2, elsewhere());
    refused(w.refund(1), "NotExpired");
    w.at(NOW + 3_600);
    refused(w.submit(1, &provider), "Expired");
    w.refund(1).unwrap();
    w.refund(2).unwrap();
    assert_eq!(w.client_balance(), 3 * BUDGET);
    assert!(w.refund(1).is_err());
}

#[test]
fn only_the_seller_delivers_and_only_once() {
    let mut w = World::new();
    let job = w.new_job(1, elsewhere());
    w.create(job).unwrap();
    let (stranger, provider) = (w.stranger.insecure_clone(), w.provider.insecure_clone());
    refused(w.submit(1, &stranger), "ConstraintHasOne");
    w.submit(1, &provider).unwrap();
    refused(w.submit(1, &provider), "WrongStatus");
}

#[test]
fn jobs_that_could_not_be_paid_out_are_refused() {
    let mut w = World::new();
    let base = w.new_job(1, elsewhere());
    let with = |f: fn(&mut Destination)| {
        let Payout::Cctp(mut d) = elsewhere() else { unreachable!() };
        f(&mut d);
        NewJob { payout: Payout::Cctp(d), ..base.clone() }
    };
    let bad = [
        (NewJob { tier: 4, ..base.clone() }, "InvalidTier"),
        (NewJob { amount: 0, ..base.clone() }, "InvalidAmount"),
        (NewJob { amount: MAX_FEE, ..base.clone() }, "InvalidAmount"),
        (NewJob { expires_at: NOW, ..base.clone() }, "InvalidExpiry"),
        (with(|d| d.mint_recipient = [0; 32]), "InvalidDestination"),
        (with(|d| d.hook_data.clear()), "InvalidDestination"),
        (with(|d| d.hook_data = vec![1; 129]), "InvalidDestination"),
    ];
    for (job, code) in bad {
        refused(w.create(job), code);
    }
    assert_eq!(w.client_balance(), 3 * BUDGET);
}

impl World {
    /// A job created after the first ones expired.
    fn submitted_later(&mut self, id: u64) {
        let job = NewJob { expires_at: NOW + 9_000, ..self.new_job(id, elsewhere()) };
        self.create(job).unwrap();
        let provider = self.provider.insecure_clone();
        self.submit(id, &provider).unwrap();
    }
}
