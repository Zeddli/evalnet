//! EvalNet's signed verdict (IF-1), rebuilt from the job and checked against
//! the Ed25519 instruction that comes right before ours.

use anchor_lang::prelude::*;
use solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};
use solana_sha256_hasher::hashv;

use crate::{EscrowError, Job};

const DOMAIN: &[u8] = b"EvalNet/attestation/v1\n";

/// What the verdict says beyond the job itself.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct Verdict {
    pub case_id: u64,
    pub outcome: Outcome,
    pub approve: u16,
    pub reject: u16,
    pub abstain: u16,
    pub issued_at: u64,
    /// CaseManager on Stellar.
    pub case_manager: String,
    pub ledger: u32,
    pub stellar_tx: [u8; 32],
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Pass,
    Fail,
    Inconclusive,
}

/// The message the evaluator signs for this job: sha256 over the attestation's
/// canonical JSON (RFC 8785: sorted keys, no spaces).
pub fn digest(job: &Job, v: &Verdict) -> Result<[u8; 32]> {
    require!(
        v.case_manager.len() == 56 && v.case_manager.bytes().all(|b| b.is_ascii_alphanumeric()),
        EscrowError::InvalidVerdict
    );
    let deliverable = job.deliverable_hash.ok_or(EscrowError::WrongStatus)?;
    let tier = match job.tier {
        1 => "low",
        2 => "medium",
        _ => "high",
    };
    let outcome = match v.outcome {
        Outcome::Pass => "PASS",
        Outcome::Fail => "FAIL",
        Outcome::Inconclusive => "INCONCLUSIVE",
    };
    let body = format!(
        concat!(
            r#"{{"case_id":"{}","counts":{{"abstain":{},"approve":{},"reject":{}}},"#,
            r#""deliverable_hash":"0x{}","issued_at":{},"#,
            r#""job_ref":{{"chain":"solana-devnet","contract":"{}","job_id":"{}"}},"#,
            r#""outcome":"{}","spec_hash":"0x{}","#,
            r#""stellar":{{"contract":"{}","ledger":{},"network":"testnet","tx_hash":"{}"}},"#,
            r#""tier":"{}","v":1}}"#
        ),
        v.case_id,
        v.abstain,
        v.approve,
        v.reject,
        hex(&deliverable),
        v.issued_at,
        crate::ID,
        job.id,
        outcome,
        hex(&job.spec_hash),
        v.case_manager,
        v.ledger,
        hex(&v.stellar_tx),
        tier,
    );
    Ok(hashv(&[DOMAIN, body.as_bytes()]).to_bytes())
}

/// The instruction before ours must be one Ed25519 check of `message` by
/// `signer`, in the usual layout with everything inside that instruction. The
/// runtime has then verified the signature, or this transaction would not run.
pub fn require_signed(instructions: &AccountInfo, signer: &Pubkey, message: &[u8; 32]) -> Result<()> {
    let index = load_current_index_checked(instructions)?;
    let previous = index.checked_sub(1).ok_or(EscrowError::NotSigned)?;
    let ix = load_instruction_at_checked(previous.into(), instructions)?;
    let is_check = ix.program_id == solana_sdk_ids::ed25519_program::ID
        && ix.data.len() == 144
        && ix.data[..16] == HEADER
        && ix.data[16..48] == signer.to_bytes()
        && ix.data[112..] == *message;
    require!(is_check, EscrowError::NotSigned);
    Ok(())
}

/// One signature at 48, by the key at 16, of the 32 bytes at 112; 0xffff means
/// "in this same instruction".
const HEADER: [u8; 16] = [1, 0, 48, 0, 0xff, 0xff, 16, 0, 0xff, 0xff, 112, 0, 32, 0, 0xff, 0xff];

fn hex(bytes: &[u8; 32]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for b in bytes {
        out.push(DIGITS[usize::from(b >> 4)] as char);
        out.push(DIGITS[usize::from(b & 15)] as char);
    }
    out
}
