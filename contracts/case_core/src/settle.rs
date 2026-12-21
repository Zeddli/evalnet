//! Bond and payout accounting per IF-2 ("Bond and payout") and
//! architecture §4.1.
//!
//! `votes` holds exactly `tier.n()` entries in committee order:
//! `Some(1)` = approve, `Some(0)` = reject, `None` = did not reveal.
//! The outcome is computed here via [`tally`] from the votes and
//! returned in `Settlement.outcome`; callers cannot pass a vote set
//! together with an inconsistent outcome.
//!
//! Money paths fail loudly, never silently correct: a negative
//! `bond`/`fee_evaluators` is `CoreError::InvalidAmount`, a vote-shape
//! violation is `CoreError::InvalidVote`, and any arithmetic overflow is
//! `CoreError::Overflow`. There is no clamping and no saturating
//! arithmetic anywhere in this module.
//!
//! Conservation (invariant, proptest): on `Ok`,
//! `sum(winner payouts) + treasury == n * bond + fee_evaluators` exactly.

use crate::error::CoreError;
use crate::machine::tally;
use crate::types::{Outcome, Tier};
use alloc::vec::Vec;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Settlement {
    /// Outcome computed from the votes via [`tally`].
    pub outcome: Outcome,
    /// Indices (into `votes`) of winning members, in committee order.
    pub winners: Vec<usize>,
    /// What each winner claims: bond + fee_share.
    pub per_winner_payout: i128,
    /// Forfeited bonds (non-revealers and losers) plus the undistributed
    /// fee remainder (`floor(fee/winners)` truncation).
    pub treasury: i128,
    /// True on INCONCLUSIVE: the buyer's job escrow is refunded (the
    /// evaluation fee is still spent).
    pub refund_buyer: bool,
}

/// Settle one case. The outcome is tallied from `votes` inside this
/// function. Winners are revealed members whose vote equals the outcome
/// (on INCONCLUSIVE every revealed member is a winner, whatever they
/// voted). Non-revealers' and losers' bonds go to treasury. Each winner
/// receives `bond + floor(fee_evaluators / winners)`; the fee remainder
/// goes to treasury.
///
/// Errors (all fail loudly, nothing is corrected silently):
/// - `CoreError::InvalidVote` — `votes.len() != tier.n()` or a vote value
///   outside {0, 1} (never `None`, which is a legal non-reveal);
/// - `CoreError::InvalidAmount` — negative `bond` or `fee_evaluators`;
/// - `CoreError::Overflow` — checked arithmetic overflow.
pub fn settle(
    tier: Tier,
    bond: i128,
    fee_evaluators: i128,
    votes: &[Option<u32>],
) -> Result<Settlement, CoreError> {
    if votes.len() != tier.n() as usize {
        return Err(CoreError::InvalidVote);
    }
    if bond < 0 || fee_evaluators < 0 {
        return Err(CoreError::InvalidAmount);
    }

    let mut approve: u32 = 0;
    let mut reject: u32 = 0;
    for vote in votes {
        match *vote {
            Some(1) => approve += 1,
            Some(0) => reject += 1,
            None => {}
            Some(_) => return Err(CoreError::InvalidVote),
        }
    }
    let outcome = tally(tier, approve, reject)?;

    let winning_vote = outcome.winning_vote();
    let mut winners = Vec::new();
    for (i, vote) in votes.iter().enumerate() {
        let is_winner = match winning_vote {
            Some(w) => *vote == Some(w),
            // INCONCLUSIVE: every revealed vote counts as correct
            None => vote.is_some(),
        };
        if is_winner {
            winners.push(i);
        }
    }

    let n = votes.len() as i128;
    let w = winners.len() as i128;
    // Losers and non-revealers forfeit their bond to treasury.
    let forfeited = (n - w)
        .checked_mul(bond)
        .ok_or(CoreError::Overflow)?;
    // fee_share = floor(fee / winners); fee >= 0 and w > 0 here, so this is
    // exact floor division. With zero winners nothing is distributable and
    // the whole fee stays in treasury.
    let fee_share = if w > 0 { fee_evaluators / w } else { 0 };
    let distributed = w.checked_mul(fee_share).ok_or(CoreError::Overflow)?;
    // fee >= 0 and distributed <= fee, so this cannot underflow.
    let remainder = fee_evaluators - distributed;
    let treasury = forfeited
        .checked_add(remainder)
        .ok_or(CoreError::Overflow)?;
    let per_winner_payout = bond
        .checked_add(fee_share)
        .ok_or(CoreError::Overflow)?;

    Ok(Settlement {
        outcome,
        winners,
        per_winner_payout,
        treasury,
        refund_buyer: outcome == Outcome::Inconclusive,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // low tier committee: 3 approve, 1 reject, all revealed
    fn pass_votes() -> Vec<Option<u32>> {
        vec![Some(1), Some(1), Some(1), Some(0)]
    }

    #[test]
    fn pass_settlement() {
        let s = settle(Tier::Low, 100, 30, &pass_votes()).unwrap();
        assert_eq!(s.outcome, Outcome::Pass);
        assert_eq!(s.winners, vec![0, 1, 2]);
        assert_eq!(s.per_winner_payout, 110); // bond 100 + floor(30/3)
        assert_eq!(s.treasury, 100); // loser bond; fee remainder 0
        assert!(!s.refund_buyer);
        // conservation
        assert_eq!(3 * s.per_winner_payout + s.treasury, 4 * 100 + 30);
    }

    #[test]
    fn fee_remainder_goes_to_treasury() {
        // fee 25 over 3 winners: share 8, remainder 1
        let s = settle(Tier::Low, 100, 25, &pass_votes()).unwrap();
        assert_eq!(s.outcome, Outcome::Pass);
        assert_eq!(s.per_winner_payout, 108);
        assert_eq!(s.treasury, 100 + 1);
        assert_eq!(3 * s.per_winner_payout + s.treasury, 400 + 25);
    }

    #[test]
    fn fail_settlement_pays_rejecters() {
        let votes = vec![Some(0), Some(0), Some(0), Some(1)];
        let s = settle(Tier::Low, 100, 30, &votes).unwrap();
        assert_eq!(s.outcome, Outcome::Fail);
        assert_eq!(s.winners, vec![0, 1, 2]);
        assert_eq!(s.per_winner_payout, 110);
        assert_eq!(s.treasury, 100);
        assert!(!s.refund_buyer);
    }

    #[test]
    fn non_revealers_forfeit() {
        let votes = vec![Some(1), Some(1), Some(1), None];
        let s = settle(Tier::Low, 100, 30, &votes).unwrap();
        assert_eq!(s.outcome, Outcome::Pass);
        assert_eq!(s.winners, vec![0, 1, 2]);
        assert_eq!(s.treasury, 100); // non-revealer's bond
        assert_eq!(3 * s.per_winner_payout + s.treasury, 400 + 30);
    }

    #[test]
    fn inconclusive_all_revealed_win_and_buyer_refunded() {
        let votes = vec![Some(1), Some(0), None, Some(1)];
        let s = settle(Tier::Low, 100, 30, &votes).unwrap();
        assert_eq!(s.outcome, Outcome::Inconclusive);
        assert_eq!(s.winners, vec![0, 1, 3]); // every revealed member
        assert_eq!(s.per_winner_payout, 110); // bond 100 + floor(30/3)
        assert_eq!(s.treasury, 100); // only the non-revealer forfeits
        assert!(s.refund_buyer);
        assert_eq!(3 * s.per_winner_payout + s.treasury, 400 + 30);
    }

    #[test]
    fn inconclusive_zero_revealed() {
        let votes = vec![None, None, None, None];
        let s = settle(Tier::Low, 100, 30, &votes).unwrap();
        assert_eq!(s.outcome, Outcome::Inconclusive);
        assert!(s.winners.is_empty());
        assert_eq!(s.per_winner_payout, 100); // share would be 0 anyway
        assert_eq!(s.treasury, 400 + 30); // all bonds + whole fee
        assert!(s.refund_buyer);
        assert_eq!(s.treasury, 4 * 100 + 30);
    }

    #[test]
    fn negative_amounts_fail_loudly() {
        assert_eq!(
            settle(Tier::Low, -5, 9, &pass_votes()),
            Err(CoreError::InvalidAmount)
        );
        assert_eq!(
            settle(Tier::Low, 5, -9, &pass_votes()),
            Err(CoreError::InvalidAmount)
        );
        assert_eq!(
            settle(Tier::Low, i128::MIN, i128::MIN, &pass_votes()),
            Err(CoreError::InvalidAmount)
        );
    }

    #[test]
    fn vote_shape_is_validated() {
        // wrong length: empty committee is not a valid low-tier committee
        assert_eq!(settle(Tier::Low, 100, 30, &[]), Err(CoreError::InvalidVote));
        assert_eq!(
            settle(Tier::Low, 100, 30, &pass_votes()[..3]),
            Err(CoreError::InvalidVote)
        );
        // a medium-tier committee needs exactly 7 entries
        assert_eq!(
            settle(Tier::Medium, 100, 30, &pass_votes()),
            Err(CoreError::InvalidVote)
        );
        // out-of-range vote value (None is legal, 2 is not)
        let bad = vec![Some(1), Some(1), Some(2), Some(0)];
        assert_eq!(settle(Tier::Low, 100, 30, &bad), Err(CoreError::InvalidVote));
    }

    #[test]
    fn overflow_fails_loudly() {
        let big = i128::MAX;
        // treasury: 3 forfeited bonds * i128::MAX overflows (one
        // revealer wins on INCONCLUSIVE, three non-revealers forfeit)
        let votes = vec![Some(1), None, None, None];
        assert_eq!(settle(Tier::Low, big, 0, &votes), Err(CoreError::Overflow));
        // payout side: bond + fee_share overflows
        let votes = vec![Some(1), Some(1), Some(1), Some(0)];
        assert_eq!(settle(Tier::Low, big, big, &votes), Err(CoreError::Overflow));
    }
}
