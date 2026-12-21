//! Property tests (proptest) for evalnet-case-core:
//! (a) BFT safety: honest unanimous committee can never be flipped by ≤ f
//!     adversarial members; with all honest members revealing, the outcome
//!     is exactly their verdict;
//! (b) settlement conservation invariant (settle always returns Ok for a
//!     well-formed vote set, and payouts + treasury == n*bond + fee exactly);
//! (c) family-cap selection never violates the cap and has no duplicates;
//! (d) the outcome settle returns is always exactly the tally of the
//!     votes it was given, and the winners follow from it.
use proptest::prelude::*;
use proptest::test_runner::TestCaseError;

use evalnet_case_core::{check_family_cap, select_with_cap, settle, tally, CaseState, CoreError, DeadlineConfig, Outcome, Phase, Tier};

fn arb_tier() -> BoxedStrategy<Tier> {
    prop_oneof![Just(Tier::Low), Just(Tier::Medium), Just(Tier::High)].boxed()
}

fn arb_vote() -> impl Strategy<Value = u32> {
    prop_oneof![Just(1u32), Just(0u32)]
}

/// A tier paired with a well-formed committee: exactly tier.n() entries,
/// each Some(0), Some(1) or None.
fn arb_tier_and_votes() -> BoxedStrategy<(Tier, Vec<Option<u32>>)> {
    arb_tier()
        .prop_flat_map(|tier| {
            let n = tier.n() as usize;
            (
                Just(tier),
                prop::collection::vec(prop::option::of(arb_vote()), n..=n),
            )
        })
        .boxed()
}

/// Per-adversarial-member behavior: bond?, commit?, reveal vote?
type Adversarial = Vec<(bool, bool, Option<u32>)>;

/// Drives one full case through the state machine. Adversarial members may
/// skip bonding, skip committing, skip revealing, or reveal any vote.
/// Steps are taken at `now` values that keep every window open regardless
/// of how many members participate: commits at the bond deadline (the
/// window opens there even if some members never bonded), reveals at the
/// commit deadline, finalize after the reveal deadline.
fn run_case(
    tier: Tier,
    honest_vote: u32,
    adversarial: &Adversarial,
) -> Result<(Outcome, u32, u32), CoreError> {
    let open = 1000;
    let mut s = CaseState::new(tier, open, &DeadlineConfig::for_tier(tier));
    s.on_seeds_revealed(open + 1)?;
    let n = s.n as usize;
    let honest = n - adversarial.len();

    for i in 0..n {
        let (do_bond, _, _) = if i < honest {
            (true, true, None)
        } else {
            adversarial[i - honest]
        };
        if do_bond {
            let _ = s.on_bond(i, open + 1);
        }
    }
    let t_commit = s.deadlines.bond; // commit window opens here
    for i in 0..n {
        let (_, do_commit, _) = if i < honest {
            (true, true, None)
        } else {
            adversarial[i - honest]
        };
        if do_commit {
            let _ = s.on_commit(i, t_commit);
        }
    }
    let t_reveal = s.deadlines.commit; // reveal window opens here
    for i in 0..n {
        let (_, _, vote) = if i < honest {
            (true, true, Some(honest_vote))
        } else {
            adversarial[i - honest]
        };
        if let Some(v) = vote {
            let _ = s.on_reveal(i, t_reveal, v);
        }
    }
    let approve = s.approve;
    let reject = s.reject;
    let outcome = s.finalize(s.deadlines.reveal + 1)?;
    debug_assert_eq!(s.phase, Phase::Finalized);
    Ok((outcome, approve, reject))
}

proptest! {
    // (a) for each tier, ≤ f adversarial members (any votes or no reveal)
    // can never flip the honest verdict; with every honest member
    // revealing, the outcome is exactly X.
    #[test]
    fn bft_safety(
        tier in arb_tier(),
        honest_vote in arb_vote(),
        adversarial in prop::collection::vec(
            (any::<bool>(), any::<bool>(), prop::option::of(arb_vote())),
            0usize..4,
        ),
    ) {
        let n = tier.n() as usize;
        let f = tier.f() as usize;
        // committee slot count for adversaries is at most f (and ≤ n)
        let adversarial: Vec<_> = adversarial.into_iter().take(f.min(n)).collect();
        let (outcome, approve, reject) = match run_case(tier, honest_vote, &adversarial) {
            Ok(v) => v,
            Err(e) => return Err(TestCaseError::fail(format!("state machine rejected honest run: {e:?}"))),
        };

        // the honest block is unanimous, so the X side has at least
        // n - f = 2f+1 votes and the opposite side can never reach 2f+1
        let x_count = if honest_vote == 1 { approve } else { reject };
        prop_assert!(x_count >= tier.threshold());
        let expected = if honest_vote == 1 { Outcome::Pass } else { Outcome::Fail };
        prop_assert_eq!(outcome, expected);
        let opposite = if honest_vote == 1 { Outcome::Fail } else { Outcome::Pass };
        prop_assert_ne!(outcome, opposite);
    }

    // (b) for a well-formed committee settle must always return Ok and
    // conserve value exactly: payouts + treasury == n*bond + fee
    #[test]
    fn settlement_conserves(
        (tier, votes) in arb_tier_and_votes(),
        bond in 0i128..=1_000_000_000_000,
        fee in 0i128..=1_000_000_000_000,
    ) {
        let s = match settle(tier, bond, fee, &votes) {
            Ok(s) => s,
            Err(e) => {
                return Err(TestCaseError::fail(format!(
                    "settle rejected a well-formed committee: {e:?}"
                )))
            }
        };
        let n = votes.len() as i128;
        let mut paid = 0i128;
        for _ in &s.winners {
            paid += s.per_winner_payout;
        }
        // exact conservation (bounded inputs: no overflow possible here)
        prop_assert_eq!(paid + s.treasury, n * bond + fee);
        prop_assert_eq!(s.refund_buyer, s.outcome == Outcome::Inconclusive);
    }

    // (d) the outcome returned by settle is always exactly the tally of
    // the votes it was given, and the winners follow from it
    #[test]
    fn settle_outcome_matches_tally((tier, votes) in arb_tier_and_votes()) {
        let mut approve = 0u32;
        let mut reject = 0u32;
        for v in &votes {
            match *v {
                Some(1) => approve += 1,
                Some(0) => reject += 1,
                None => {}
                _ => unreachable!(), // strategy only produces 0/1/None
            }
        }
        let expected = tally(tier, approve, reject).unwrap();
        let s = match settle(tier, 1_000, 300, &votes) {
            Ok(s) => s,
            Err(e) => {
                return Err(TestCaseError::fail(format!(
                    "settle rejected well-formed votes: {e:?}"
                )))
            }
        };
        prop_assert_eq!(s.outcome, expected);
        match expected.winning_vote() {
            Some(w) => {
                let expected_winners: Vec<usize> = votes
                    .iter()
                    .enumerate()
                    .filter(|(_, v)| **v == Some(w))
                    .map(|(i, _)| i)
                    .collect();
                prop_assert_eq!(s.winners, expected_winners);
            }
            None => {
                let expected_winners: Vec<usize> = votes
                    .iter()
                    .enumerate()
                    .filter(|(_, v)| v.is_some())
                    .map(|(i, _)| i)
                    .collect();
                prop_assert_eq!(s.winners, expected_winners);
            }
        }
    }

    // (c) select_with_cap: never violates the cap, never duplicates a
    // candidate, always selects exactly n when it returns Ok
    #[test]
    fn selection_respects_cap(
        tier in arb_tier(),
        families in prop::collection::vec(0u32..5, 0usize..14),
    ) {
        // unique ids in draw order
        let ranked: Vec<(u64, u32)> = families
            .iter()
            .enumerate()
            .map(|(i, f)| (i as u64, *f))
            .collect();
        let n = tier.n() as usize;
        match select_with_cap(tier, &ranked) {
            Ok(sel) => {
                prop_assert_eq!(sel.len(), n);
                // no duplicate indices
                let mut sorted = sel.clone();
                sorted.sort_unstable();
                for w in sorted.windows(2) {
                    prop_assert!(w[0] != w[1], "duplicate index selected");
                }
                // cap holds among the selected
                let selected_families: Vec<u32> = sel.iter().map(|&i| ranked[i].1).collect();
                prop_assert!(check_family_cap(tier, &selected_families));
            }
            Err(CoreError::InsufficientEligible) => {
                prop_assert!(ranked.len() < n);
            }
            Err(CoreError::FamilyCapUnsatisfiable) => {
                prop_assert!(ranked.len() >= n);
            }
            Err(e) => prop_assert!(false, "unexpected error {:?}", e),
        }
    }
}
