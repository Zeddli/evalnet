//! The call into Circle's CCTP V2 on Solana.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};

use crate::Destination;

/// Circle's TokenMessengerMinterV2, the same on devnet and mainnet.
pub const TOKEN_MESSENGER: Pubkey = pubkey!("CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe");
/// sha256("global:deposit_for_burn_with_hook")[..8]
const DISCRIMINATOR: [u8; 8] = [111, 245, 62, 131, 204, 108, 223, 155];
/// CCTP's fast transfer.
const FAST_TRANSFER: u32 = 1000;

#[derive(AnchorSerialize)]
struct Params<'a> {
    amount: u64,
    destination_domain: u32,
    mint_recipient: [u8; 32],
    destination_caller: [u8; 32],
    max_fee: u64,
    min_finality_threshold: u32,
    hook_data: &'a Vec<u8>,
}

pub fn burn_instruction(accounts: Vec<AccountMeta>, amount: u64, max_fee: u64, d: &Destination) -> Result<Instruction> {
    let mut data = DISCRIMINATOR.to_vec();
    Params {
        amount,
        destination_domain: d.domain,
        mint_recipient: d.mint_recipient,
        destination_caller: d.destination_caller,
        max_fee,
        min_finality_threshold: FAST_TRANSFER,
        hook_data: &d.hook_data,
    }
    .serialize(&mut data)?;
    Ok(Instruction { program_id: TOKEN_MESSENGER, accounts, data })
}
