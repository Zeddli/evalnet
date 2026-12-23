//! EvalNet escrow on Solana (IF-6): a buyer here pays a seller on any chain
//! CCTP reaches. The buyer locks tokens with `create_job`, the seller's key
//! delivers with `submit`, and `settle` applies the verdict signed by the
//! evaluator the job names. A pass pays the seller on Solana, or lets anyone
//! call `forward`, which burns the USDC through Circle's CCTP for the
//! destination fixed in the job. Anything else refunds the buyer.
//!
//! There is no admin. A job's account is never closed: its id could otherwise
//! be used again, and an old verdict with it.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::{instruction::AccountMeta, program::invoke_signed};
use anchor_spl::associated_token::get_associated_token_address;
use anchor_spl::token::{self, CloseAccount, Mint, Token, TokenAccount, Transfer};

mod cctp;
mod verdict;
pub use cctp::TOKEN_MESSENGER;
pub use verdict::{digest, Outcome, Verdict};

declare_id!("DgPopnqBGzWHk2ZhfPmBnf8Y7ZYorEzLwXXCaSR6kXJ5");

pub const JOB_SEED: &[u8] = b"job";
pub const VAULT_SEED: &[u8] = b"vault";
pub const MAX_HOOK_DATA: usize = 128;

/// Where a seller on another chain is paid, in CCTP's terms.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq, InitSpace)]
pub struct Destination {
    pub domain: u32,
    pub mint_recipient: [u8; 32],
    pub destination_caller: [u8; 32],
    /// The most CCTP may take from the payout.
    pub max_fee: u64,
    #[max_len(MAX_HOOK_DATA)]
    pub hook_data: Vec<u8>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq, InitSpace)]
pub enum Payout {
    /// To this wallet's associated token account.
    Solana(Pubkey),
    Cctp(Destination),
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq, InitSpace)]
pub enum Status {
    Funded,
    Submitted,
    /// Passed, and the money waits here for `forward`.
    Passed,
    Paid,
    Refunded,
}

#[account]
#[derive(InitSpace)]
pub struct Job {
    pub id: u64,
    pub client: Pubkey,
    /// The seller's key on Solana: it delivers, but cannot redirect the payout.
    pub provider: Pubkey,
    /// Ed25519 key whose signed verdict settles the job.
    pub evaluator: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    /// Unix seconds. From then on the client can take back an unsettled job.
    pub expires_at: i64,
    pub spec_hash: [u8; 32],
    pub tier: u8,
    pub status: Status,
    pub bump: u8,
    pub deliverable_hash: Option<[u8; 32]>,
    pub payout: Payout,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct NewJob {
    pub id: u64,
    pub provider: Pubkey,
    pub evaluator: Pubkey,
    pub amount: u64,
    pub expires_at: i64,
    pub spec_hash: [u8; 32],
    pub tier: u8,
    pub payout: Payout,
}

#[error_code]
pub enum EscrowError {
    #[msg("the job is not in the right state for this")]
    WrongStatus,
    #[msg("the job has expired")]
    Expired,
    #[msg("the job has not expired yet")]
    NotExpired,
    #[msg("tier must be 1, 2 or 3")]
    InvalidTier,
    #[msg("the amount must be above zero and above CCTP's fee limit")]
    InvalidAmount,
    #[msg("the deadline must be in the future")]
    InvalidExpiry,
    #[msg("CCTP would refuse this destination")]
    InvalidDestination,
    #[msg("the verdict is malformed")]
    InvalidVerdict,
    #[msg("the evaluator's signature of this verdict must come right before")]
    NotSigned,
    #[msg("the money must go to the payee's associated token account")]
    WrongPayee,
    #[msg("this is not the job's vault")]
    WrongVault,
    #[msg("only the seller can change the fee limit")]
    NotProvider,
}

pub fn vault_of(job: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[VAULT_SEED, job.as_ref()], &ID).0
}

#[program]
pub mod evalnet_solana_escrow {
    use super::*;

    /// Opens a job and takes its budget from the client.
    pub fn create_job(ctx: Context<CreateJob>, new: NewJob) -> Result<()> {
        require!((1..=3).contains(&new.tier), EscrowError::InvalidTier);
        require!(new.amount > 0, EscrowError::InvalidAmount);
        require!(new.expires_at > Clock::get()?.unix_timestamp, EscrowError::InvalidExpiry);
        if let Payout::Cctp(d) = &new.payout {
            // A payout CCTP would refuse must not get into escrow.
            require!(
                d.mint_recipient != [0; 32] && !d.hook_data.is_empty() && d.hook_data.len() <= MAX_HOOK_DATA,
                EscrowError::InvalidDestination
            );
            require!(new.amount > d.max_fee, EscrowError::InvalidAmount);
        }
        ctx.accounts.job.set_inner(Job {
            id: new.id,
            client: ctx.accounts.client.key(),
            provider: new.provider,
            evaluator: new.evaluator,
            mint: ctx.accounts.mint.key(),
            amount: new.amount,
            expires_at: new.expires_at,
            spec_hash: new.spec_hash,
            tier: new.tier,
            status: Status::Funded,
            bump: ctx.bumps.job,
            deliverable_hash: None,
            payout: new.payout,
        });
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.client_tokens.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.client.to_account_info(),
                },
            ),
            new.amount,
        )
    }

    /// The seller delivers, before the deadline.
    pub fn submit(ctx: Context<Submit>, deliverable_hash: [u8; 32]) -> Result<()> {
        let job = &mut ctx.accounts.job;
        require!(job.status == Status::Funded, EscrowError::WrongStatus);
        require!(Clock::get()?.unix_timestamp < job.expires_at, EscrowError::Expired);
        job.status = Status::Submitted;
        job.deliverable_hash = Some(deliverable_hash);
        Ok(())
    }

    /// Applies the evaluator's verdict. Anyone may call it.
    pub fn settle(ctx: Context<Settle>, verdict: Verdict) -> Result<()> {
        let job = &ctx.accounts.job;
        require!(job.status == Status::Submitted, EscrowError::WrongStatus);
        let digest = verdict::digest(job, &verdict)?;
        verdict::require_signed(&ctx.accounts.instructions, &job.evaluator, &digest)?;

        let (status, payee) = match (verdict.outcome, &job.payout) {
            (Outcome::Pass, Payout::Cctp(_)) => (Status::Passed, None),
            (Outcome::Pass, Payout::Solana(seller)) => (Status::Paid, Some(*seller)),
            (Outcome::Fail | Outcome::Inconclusive, _) => (Status::Refunded, Some(job.client)),
        };
        ctx.accounts.job.status = status;
        match payee {
            Some(payee) => ctx.accounts.escrow.pay_out(&ctx.accounts.job, &payee),
            None => Ok(()),
        }
    }

    /// Returns the budget of a job that was not settled before its deadline.
    pub fn refund(ctx: Context<Refund>) -> Result<()> {
        let job = &mut ctx.accounts.job;
        require!(matches!(job.status, Status::Funded | Status::Submitted), EscrowError::WrongStatus);
        require!(Clock::get()?.unix_timestamp >= job.expires_at, EscrowError::NotExpired);
        job.status = Status::Refunded;
        let client = job.client;
        ctx.accounts.escrow.pay_out(&ctx.accounts.job, &client)
    }

    /// Sends a passed job's money to the seller's chain. Anyone may call it;
    /// only the seller may set another fee limit, which comes out of its payout.
    /// The remaining accounts are those of CCTP's `deposit_for_burn_with_hook`
    /// after the first two, which are the job and the payer.
    pub fn forward<'info>(ctx: Context<'info, Forward<'info>>, max_fee: Option<u64>) -> Result<()> {
        let job = &mut ctx.accounts.job;
        require!(job.status == Status::Passed, EscrowError::WrongStatus);
        let Payout::Cctp(destination) = &job.payout else {
            return err!(EscrowError::WrongStatus);
        };
        if max_fee.is_some() {
            require_keys_eq!(ctx.accounts.payer.key(), job.provider, EscrowError::NotProvider);
        }

        // CCTP checks its own accounts, and that the vault belongs to the job.
        // The vault must be this job's: no other account may be burned from.
        let vault = ctx.accounts.vault.key();
        let mut metas = vec![
            AccountMeta::new_readonly(job.key(), true),
            AccountMeta::new(ctx.accounts.payer.key(), true),
        ];
        let mut infos = vec![job.to_account_info(), ctx.accounts.payer.to_account_info()];
        for a in ctx.remaining_accounts {
            metas.push(AccountMeta { pubkey: a.key(), is_signer: a.is_signer, is_writable: a.is_writable });
            infos.push(a.clone());
        }
        require!(metas.get(3).is_some_and(|m| m.pubkey == vault), EscrowError::WrongVault);
        infos.push(ctx.accounts.token_messenger.to_account_info());

        let ix = cctp::burn_instruction(
            metas,
            ctx.accounts.vault.amount,
            max_fee.unwrap_or(destination.max_fee),
            destination,
        )?;
        let (id, bump) = (job.id.to_le_bytes(), [job.bump]);
        invoke_signed(&ix, &infos, &[&[JOB_SEED, &id, &bump]])?;
        job.status = Status::Paid;

        ctx.accounts.vault.reload()?;
        require!(ctx.accounts.vault.amount == 0, EscrowError::WrongVault);
        token::close_account(CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            CloseAccount {
                account: ctx.accounts.vault.to_account_info(),
                destination: ctx.accounts.client.to_account_info(),
                authority: ctx.accounts.job.to_account_info(),
            },
            &[&[JOB_SEED, &id, &bump]],
        ))
    }
}

#[derive(Accounts)]
#[instruction(new: NewJob)]
pub struct CreateJob<'info> {
    #[account(mut)]
    pub client: Signer<'info>,
    #[account(
        init, payer = client, space = 8 + Job::INIT_SPACE,
        seeds = [JOB_SEED, &new.id.to_le_bytes()], bump
    )]
    pub job: Box<Account<'info, Job>>,
    #[account(
        init, payer = client, seeds = [VAULT_SEED, job.key().as_ref()], bump,
        token::mint = mint, token::authority = job
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = mint, token::authority = client)]
    pub client_tokens: Box<Account<'info, TokenAccount>>,
    pub mint: Box<Account<'info, Mint>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Submit<'info> {
    pub provider: Signer<'info>,
    #[account(mut, has_one = provider)]
    pub job: Account<'info, Job>,
}

/// The accounts money leaves the escrow through.
#[derive(Accounts)]
pub struct Escrow<'info> {
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The payee's associated token account. Not needed for a pass that goes through CCTP.
    #[account(mut)]
    pub payee_tokens: Option<Box<Account<'info, TokenAccount>>>,
    /// CHECK: gets the vault's rent back; it must be the job's client, which `pay_out` checks.
    #[account(mut)]
    pub client: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

impl<'info> Escrow<'info> {
    /// Pays everything in the vault to `payee` and closes the vault.
    fn pay_out(&self, job: &Account<'info, Job>, payee: &Pubkey) -> Result<()> {
        let to = self.payee_tokens.as_ref().ok_or(EscrowError::WrongPayee)?;
        // The owner too: an associated account can be handed to somebody else.
        require!(
            to.key() == get_associated_token_address(payee, &job.mint) && to.owner == *payee,
            EscrowError::WrongPayee
        );
        require_keys_eq!(self.client.key(), job.client, EscrowError::WrongPayee);
        let (id, bump) = (job.id.to_le_bytes(), [job.bump]);
        let seeds: &[&[&[u8]]] = &[&[JOB_SEED, &id, &bump]];
        token::transfer(
            CpiContext::new_with_signer(
                self.token_program.key(),
                Transfer {
                    from: self.vault.to_account_info(),
                    to: to.to_account_info(),
                    authority: job.to_account_info(),
                },
                seeds,
            ),
            self.vault.amount,
        )?;
        token::close_account(CpiContext::new_with_signer(
            self.token_program.key(),
            CloseAccount {
                account: self.vault.to_account_info(),
                destination: self.client.to_account_info(),
                authority: job.to_account_info(),
            },
            seeds,
        ))
    }
}

#[derive(Accounts)]
pub struct Settle<'info> {
    #[account(mut, constraint = escrow.vault.key() == vault_of(&job.key()) @ EscrowError::WrongVault)]
    pub job: Box<Account<'info, Job>>,
    pub escrow: Escrow<'info>,
    /// CHECK: the instructions sysvar, by address.
    #[account(address = solana_sdk_ids::sysvar::instructions::ID)]
    pub instructions: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Refund<'info> {
    #[account(mut, constraint = escrow.vault.key() == vault_of(&job.key()) @ EscrowError::WrongVault)]
    pub job: Box<Account<'info, Job>>,
    pub escrow: Escrow<'info>,
}

#[derive(Accounts)]
pub struct Forward<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, has_one = client)]
    pub job: Box<Account<'info, Job>>,
    #[account(mut, seeds = [VAULT_SEED, job.key().as_ref()], bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// CHECK: the job's client, who gets the vault's rent back.
    #[account(mut)]
    pub client: UncheckedAccount<'info>,
    /// CHECK: Circle's program, by address.
    #[account(address = TOKEN_MESSENGER)]
    pub token_messenger: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}
