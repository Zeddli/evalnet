//! Pure case state machine: BFT tally and phase/deadline transitions
//! (docs/interfaces.md IF-2, docs/architecture.md §4.1).
//!
//! All methods take an absolute ledger number `now` and return
//! `Result<_, CoreError>`; no panics, no external dependencies.
//!
//! Caller responsibilities (not representable in a pure machine):
//! - nullifier uniqueness (`NullifierUsed` = 10 is checked in CaseManager);
//! - seed commit-reveal contents (per-party salts, committee draw);
//! - token transfers for bonds and payouts.

use crate::error::CoreError;
use crate::types::{Deadlines, DeadlineConfig, Outcome, Phase, Tier};

/// §4.1: PASS iff approve ≥ 2f+1, FAIL iff reject ≥ 2f+1, else INCONCLUSIVE.
/// `abstain` is implicit: n − approve − reject (non-revealing members).
pub fn tally(tier: Tier, approve: u32, reject: u32) -> Result<Outcome, CoreError> {
    let n = tier.n();
    let sum = match approve.checked_add(reject) {
        Some(s) => s,
        None => return Err(CoreError::InvalidVote),
    };
    if sum > n {
        return Err(CoreError::InvalidVote);
    }
    let t = tier.threshold();
    if approve >= t {
        Ok(Outcome::Pass)
    } else if reject >= t {
        Ok(Outcome::Fail)
    } else {
        Ok(Outcome::Inconclusive)
    }
}

/// Full state of one case. Member identity lives in the registry; members
/// are addressed by their index in the committee (`0..n`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaseState {
    pub tier: Tier,
    pub phase: Phase,
    pub deadlines: Deadlines,
    pub n: u32,
    pub bonded_count: u32,
    pub committed_count: u32,
    pub revealed_count: u32,
    /// Revealed approve votes (vote == 1).
    pub approve: u32,
    /// Revealed reject votes (vote == 0).
    pub reject: u32,
    /// IF-2 `CaseView.outcome`: 0 until finalized.
    pub outcome: u32,
    bonded_bitmap: u16,
    committed_bitmap: u16,
    revealed_bitmap: u16,
}

impl CaseState {
    /// A fresh case. Deadlines are cumulated from `open_ledger` using
    /// `cfg` (per-tier defaults from `DeadlineConfig::for_tier`).
    pub fn new(tier: Tier, open_ledger: u32, cfg: &DeadlineConfig) -> Self {
        CaseState {
            tier,
            phase: Phase::Seeding,
            deadlines: cfg.absolute(open_ledger),
            n: tier.n(),
            bonded_count: 0,
            committed_count: 0,
            revealed_count: 0,
            approve: 0,
            reject: 0,
            outcome: 0,
            bonded_bitmap: 0,
            committed_bitmap: 0,
            revealed_bitmap: 0,
        }
    }

    pub fn has_bonded(&self, idx: usize) -> bool {
        self.bonded_bitmap & bit(idx) != 0
    }

    pub fn has_committed(&self, idx: usize) -> bool {
        self.committed_bitmap & bit(idx) != 0
    }

    pub fn has_revealed(&self, idx: usize) -> bool {
        self.revealed_bitmap & bit(idx) != 0
    }

    /// Advance phases that are driven by time rather than completion:
    /// Bonding ends at the bond deadline even if some members never
    /// bonded (refusers are replaced by the caller), Committing ends at
    /// the commit deadline even with partial participation. Deadline
    /// instants are inclusive: the commit window opens at now >= bond
    /// deadline, the reveal window at now >= commit deadline. Called at
    /// the top of every transition that depends on the current phase.
    fn sync_phase(&mut self, now: u32) {
        if self.phase == Phase::Bonding
            && (self.bonded_count == self.n || now >= self.deadlines.bond)
        {
            self.phase = Phase::Committing;
        }
        if self.phase == Phase::Committing
            && (self.committed_count == self.n || now >= self.deadlines.commit)
        {
            self.phase = Phase::Revealing;
        }
    }

    /// Both seed salts are in (the caller verifies the commits): Seeding →
    /// Bonding. After the seed deadline the case must instead be cancelled
    /// via [`CaseState::cancel_if_seed_expired`] (withholding rule, IF-2).
    pub fn on_seeds_revealed(&mut self, now: u32) -> Result<(), CoreError> {
        if self.phase != Phase::Seeding {
            return Err(CoreError::WrongPhase);
        }
        if now > self.deadlines.seed {
            return Err(CoreError::DeadlinePassed);
        }
        self.phase = Phase::Bonding;
        Ok(())
    }

    /// IF-2 withholding rule: if the seed deadline passes with a salt
    /// missing, the case is Cancelled and the buyer refunded (refund is the
    /// caller's job). Returns whether the case was cancelled.
    pub fn cancel_if_seed_expired(&mut self, now: u32) -> Result<bool, CoreError> {
        if self.phase != Phase::Seeding {
            return Err(CoreError::WrongPhase);
        }
        if now <= self.deadlines.seed {
            return Ok(false);
        }
        self.phase = Phase::Cancelled;
        Ok(true)
    }

    /// `post_bond`. Every member posts the same bond during Bonding.
    /// When the last member bonds, Bonding ends immediately (Committing).
    pub fn on_bond(&mut self, idx: usize, now: u32) -> Result<(), CoreError> {
        if idx >= self.n as usize {
            return Err(CoreError::NotCommitteeMember);
        }
        if self.phase != Phase::Bonding {
            return Err(CoreError::WrongPhase);
        }
        if now > self.deadlines.bond {
            return Err(CoreError::DeadlinePassed);
        }
        if self.has_bonded(idx) {
            return Err(CoreError::AlreadyBonded);
        }
        self.bonded_bitmap |= bit(idx);
        self.bonded_count += 1;
        if self.bonded_count == self.n {
            self.phase = Phase::Committing;
        }
        Ok(())
    }

    /// `commit_ballot` (proof verification and nullifier tracking are the
    /// caller's). The commit window opens when all n members have bonded,
    /// or at the bond deadline at the latest (refusers are replaced by the
    /// caller, architecture §4.1). When the last member commits, Committing
    /// ends immediately (Revealing).
    pub fn on_commit(&mut self, idx: usize, now: u32) -> Result<(), CoreError> {
        if idx >= self.n as usize {
            return Err(CoreError::NotCommitteeMember);
        }
        if now > self.deadlines.commit {
            return Err(CoreError::DeadlinePassed);
        }
        self.sync_phase(now);
        if self.phase != Phase::Committing {
            return Err(CoreError::WrongPhase); // window not open yet (still Bonding)
        }
        if !self.has_bonded(idx) {
            return Err(CoreError::WrongPhase); // bond required before commit
        }
        if self.has_committed(idx) {
            return Err(CoreError::InvalidVote); // duplicate ballot
        }
        self.committed_bitmap |= bit(idx);
        self.committed_count += 1;
        if self.committed_count == self.n {
            self.phase = Phase::Revealing;
        }
        Ok(())
    }

    /// `reveal_ballot` (commitment check is the caller's). The reveal
    /// window opens when all n members have committed, or at the commit
    /// deadline at the latest. `vote` uses the IF-5 encoding: 1 = approve,
    /// 0 = reject.
    pub fn on_reveal(&mut self, idx: usize, now: u32, vote: u32) -> Result<(), CoreError> {
        if idx >= self.n as usize {
            return Err(CoreError::NotCommitteeMember);
        }
        if vote > 1 {
            return Err(CoreError::InvalidVote);
        }
        if now > self.deadlines.reveal {
            return Err(CoreError::DeadlinePassed);
        }
        self.sync_phase(now);
        if self.phase != Phase::Revealing {
            return Err(CoreError::WrongPhase); // reveal window not open yet
        }
        if !self.has_committed(idx) {
            return Err(CoreError::NotCommitteeMember); // no committed ballot behind this reveal
        }
        if self.has_revealed(idx) {
            return Err(CoreError::InvalidVote); // double reveal
        }
        self.revealed_bitmap |= bit(idx);
        self.revealed_count += 1;
        if vote == 1 {
            self.approve += 1;
        } else {
            self.reject += 1;
        }
        Ok(())
    }

    /// Tally and finalize. Allowed once either the reveal deadline has
    /// passed or all n members have revealed (IF-2 `finalize`). Cases
    /// stalled in Bonding/Committing by refusers finalize too once the
    /// reveal deadline has passed (typically INCONCLUSIVE, buyer refunded).
    pub fn finalize(&mut self, now: u32) -> Result<Outcome, CoreError> {
        self.sync_phase(now);
        match self.phase {
            Phase::Committing | Phase::Revealing => {}
            _ => return Err(CoreError::WrongPhase),
        }
        if self.revealed_count < self.n && now <= self.deadlines.reveal {
            return Err(CoreError::DeadlineNotReached);
        }
        let outcome = tally(self.tier, self.approve, self.reject)?;
        self.phase = Phase::Finalized;
        self.outcome = outcome.code();
        Ok(outcome)
    }
}

fn bit(idx: usize) -> u16 {
    1u16 << idx
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(tier: Tier, open: u32) -> CaseState {
        CaseState::new(tier, open, &DeadlineConfig::for_tier(tier))
    }

    /// Low tier, open at 1000: seed 1024, bond 1084, commit 1444, reveal 1564.
    const OPEN: u32 = 1000;

    fn seeds_in(s: &mut CaseState) {
        s.on_seeds_revealed(OPEN + 1).unwrap();
    }

    fn bond_all(s: &mut CaseState) {
        for i in 0..s.n as usize {
            s.on_bond(i, OPEN + 1).unwrap();
        }
    }

    fn commit_all(s: &mut CaseState) {
        for i in 0..s.n as usize {
            s.on_commit(i, OPEN + 1).unwrap();
        }
    }

    fn reveal(s: &mut CaseState, idx: usize, vote: u32) {
        s.on_reveal(idx, OPEN + 1, vote).unwrap();
    }

    #[test]
    fn tally_rules() {
        let t = Tier::Low; // n=4, f=1, t=3
        assert_eq!(tally(t, 3, 0).unwrap(), Outcome::Pass);
        assert_eq!(tally(t, 2, 1).unwrap(), Outcome::Inconclusive);
        assert_eq!(tally(t, 0, 3).unwrap(), Outcome::Fail);
        assert_eq!(tally(t, 3, 2).unwrap_err().code(), 14); // 5 > n=4
        assert_eq!(tally(Tier::Medium, 5, 0).unwrap(), Outcome::Pass);
        assert_eq!(tally(Tier::Medium, 4, 1).unwrap(), Outcome::Inconclusive);
        assert_eq!(tally(Tier::Medium, 4, 4).unwrap_err().code(), 14); // 8 > n=7
        assert_eq!(tally(Tier::High, 7, 0).unwrap(), Outcome::Pass);
        assert_eq!(tally(Tier::High, 6, 2).unwrap(), Outcome::Inconclusive);
        assert_eq!(tally(Tier::High, 6, 5).unwrap_err().code(), 14);
        // no overflow, no panic on huge counts
        assert!(tally(t, u32::MAX, u32::MAX).is_err());
    }

    #[test]
    fn happy_path_low_tier_all_pass() {
        let mut s = state(Tier::Low, OPEN);
        assert_eq!(s.phase, Phase::Seeding);
        seeds_in(&mut s);
        assert_eq!(s.phase, Phase::Bonding);
        bond_all(&mut s);
        assert_eq!(s.phase, Phase::Committing);
        commit_all(&mut s);
        assert_eq!(s.phase, Phase::Revealing);
        reveal(&mut s, 0, 1);
        reveal(&mut s, 1, 1);
        reveal(&mut s, 2, 1);
        reveal(&mut s, 3, 0);
        assert_eq!((s.approve, s.reject, s.revealed_count), (3, 1, 4));
        let out = s.finalize(OPEN + 1).unwrap(); // early finalize: all revealed
        assert_eq!(out, Outcome::Pass);
        assert_eq!(s.phase, Phase::Finalized);
        assert_eq!(s.outcome, 1);
    }

    #[test]
    fn seeds_phase_errors_and_cancel() {
        let mut s = state(Tier::Low, OPEN);
        // before seed deadline: nothing to cancel
        assert!(!s.cancel_if_seed_expired(OPEN).unwrap());
        assert!(!s.cancel_if_seed_expired(s.deadlines.seed).unwrap());
        // exactly at the deadline is still fine
        s.on_seeds_revealed(s.deadlines.seed).unwrap();
        assert_eq!(s.phase, Phase::Bonding);
        // after seed deadline: seeds can no longer be revealed
        let mut s2 = state(Tier::Low, OPEN);
        assert_eq!(
            s2.on_seeds_revealed(s2.deadlines.seed + 1).unwrap_err().code(),
            5
        );
        // withholding: cancel after deadline
        assert!(s2.cancel_if_seed_expired(s2.deadlines.seed + 1).unwrap());
        assert_eq!(s2.phase, Phase::Cancelled);
        // cancelled is terminal for everything
        assert_eq!(s2.on_seeds_revealed(OPEN + 1).unwrap_err().code(), 4);
        assert_eq!(s2.cancel_if_seed_expired(OPEN + 1).unwrap_err().code(), 4);
        assert_eq!(s2.on_bond(0, OPEN + 1).unwrap_err().code(), 4);
        assert_eq!(s2.finalize(OPEN + 1).unwrap_err().code(), 4);
    }

    #[test]
    fn bond_errors_and_auto_advance() {
        let mut s = state(Tier::Low, OPEN);
        // bonding before seeds are in
        assert_eq!(s.on_bond(0, OPEN + 1).unwrap_err().code(), 4);
        seeds_in(&mut s);
        assert_eq!(s.on_bond(4, OPEN + 1).unwrap_err().code(), 8); // n=4, idx 4 out of range
        s.on_bond(0, OPEN + 1).unwrap();
        assert_eq!(s.on_bond(0, OPEN + 1).unwrap_err().code(), 9); // already bonded
        assert_eq!(
            s.on_bond(1, s.deadlines.bond + 1).unwrap_err().code(),
            5
        ); // past bond deadline
        // members 1..4 bond; the last bond flips the phase to Committing
        for i in 1..4 {
            s.on_bond(i, OPEN + 1).unwrap();
        }
        assert_eq!(s.phase, Phase::Committing);
        // fully bonded: bonding phase over
        assert_eq!(s.on_bond(0, OPEN + 1).unwrap_err().code(), 4);
    }

    #[test]
    fn commit_errors_and_windows() {
        let mut s = state(Tier::Low, OPEN);
        assert_eq!(s.on_commit(0, OPEN + 1).unwrap_err().code(), 4); // still Seeding
        seeds_in(&mut s);
        // commit window not open: not all bonded, bond deadline not reached
        s.on_bond(0, OPEN + 1).unwrap();
        assert_eq!(s.on_commit(0, OPEN + 1).unwrap_err().code(), 4);
        // window opens at the bond deadline even though members 1..3 didn't bond
        s.on_commit(0, s.deadlines.bond).unwrap();
        // out of range
        assert_eq!(s.on_commit(9, s.deadlines.bond).unwrap_err().code(), 8);
        // duplicate commit
        assert_eq!(
            s.on_commit(0, s.deadlines.bond).unwrap_err().code(),
            14
        );
        // commit without bond
        assert_eq!(
            s.on_commit(1, s.deadlines.bond).unwrap_err().code(),
            4
        );
        // past commit deadline
        assert_eq!(
            s.on_commit(1, s.deadlines.commit + 1).unwrap_err().code(),
            5
        );
        // all bonded → window open immediately, auto-advance on last commit
        let mut s2 = state(Tier::Low, OPEN);
        seeds_in(&mut s2);
        bond_all(&mut s2);
        assert_eq!(s2.phase, Phase::Committing);
        for i in 0..3 {
            s2.on_commit(i, OPEN + 1).unwrap();
        }
        assert_eq!(s2.phase, Phase::Committing);
        s2.on_commit(3, OPEN + 1).unwrap();
        assert_eq!(s2.phase, Phase::Revealing);
        // commit phase over
        assert_eq!(s2.on_commit(0, OPEN + 1).unwrap_err().code(), 4);
    }

    #[test]
    fn reveal_errors_and_windows() {
        let mut s = state(Tier::Low, OPEN);
        assert_eq!(s.on_reveal(0, OPEN + 1, 1).unwrap_err().code(), 4); // Seeding
        seeds_in(&mut s);
        bond_all(&mut s);
        // reveal window not open until all committed or commit deadline passes
        s.on_commit(0, OPEN + 1).unwrap();
        assert_eq!(s.on_reveal(0, OPEN + 1, 1).unwrap_err().code(), 4);
        // out of range and bad vote codes
        assert_eq!(
            s.on_reveal(4, s.deadlines.commit, 1).unwrap_err().code(),
            8
        );
        assert_eq!(
            s.on_reveal(0, s.deadlines.commit, 2).unwrap_err().code(),
            14
        );
        // window opens at the commit deadline
        s.on_reveal(0, s.deadlines.commit, 1).unwrap();
        // uncommitted member (idx 1 committed nothing)
        assert_eq!(
            s.on_reveal(1, s.deadlines.commit, 1).unwrap_err().code(),
            8
        );
        // double reveal
        assert_eq!(
            s.on_reveal(0, s.deadlines.commit, 1).unwrap_err().code(),
            14
        );
        // past reveal deadline
        assert_eq!(
            s.on_reveal(1, s.deadlines.reveal + 1, 1).unwrap_err().code(),
            5
        );
        // full commit path: last commit auto-advances, reveals flow
        let mut s2 = state(Tier::Low, OPEN);
        seeds_in(&mut s2);
        bond_all(&mut s2);
        commit_all(&mut s2);
        assert_eq!(s2.phase, Phase::Revealing);
        for i in 0..4 {
            s2.on_reveal(i, OPEN + 1, 1).unwrap();
        }
        assert_eq!((s2.approve, s2.reject), (4, 0));
    }

    #[test]
    fn finalize_conditions() {
        // not all revealed and before reveal deadline
        let mut s = state(Tier::Low, OPEN);
        seeds_in(&mut s);
        bond_all(&mut s);
        commit_all(&mut s);
        reveal(&mut s, 0, 1);
        assert_eq!(s.finalize(OPEN + 1).unwrap_err().code(), 6);
        assert_eq!(s.finalize(s.deadlines.reveal).unwrap_err().code(), 6);
        // exactly at the reveal deadline it is allowed
        reveal(&mut s, 1, 1);
        reveal(&mut s, 2, 1);
        reveal(&mut s, 3, 1);
        // all n revealed → early finalize allowed (even before deadline)
        let out = s.finalize(OPEN + 1).unwrap();
        assert_eq!(out, Outcome::Pass);
        assert_eq!(s.finalize(OPEN + 1).unwrap_err().code(), 4); // already finalized

        // past reveal deadline, partial participation → INCONCLUSIVE
        let mut s2 = state(Tier::Low, OPEN);
        seeds_in(&mut s2);
        bond_all(&mut s2);
        s2.on_commit(0, OPEN + 1).unwrap();
        s2.on_reveal(0, s.deadlines.commit, 1).unwrap();
        let out2 = s2.finalize(s2.deadlines.reveal + 1).unwrap();
        assert_eq!(out2, Outcome::Inconclusive);
        assert_eq!(s2.outcome, 3);
        assert_eq!(s2.phase, Phase::Finalized);

        // finalize from Bonding before any window opens is a wrong phase
        let mut s3 = state(Tier::Low, OPEN);
        seeds_in(&mut s3);
        assert_eq!(s3.finalize(OPEN + 1).unwrap_err().code(), 4);
        // ...but a case stalled in Bonding (no one bonded) finalizes to
        // INCONCLUSIVE once the reveal deadline has passed
        assert_eq!(s3.finalize(s3.deadlines.reveal + 1).unwrap(), Outcome::Inconclusive);
    }

    #[test]
    fn fail_and_inconclusive_paths() {
        // FAIL: 3 of 4 reject on low tier
        let mut s = state(Tier::Low, OPEN);
        seeds_in(&mut s);
        bond_all(&mut s);
        commit_all(&mut s);
        reveal(&mut s, 0, 0);
        reveal(&mut s, 1, 0);
        reveal(&mut s, 2, 0);
        reveal(&mut s, 3, 1);
        assert_eq!(s.finalize(OPEN + 1).unwrap(), Outcome::Fail);
        assert_eq!(s.outcome, 2);

        // split committee → INCONCLUSIVE
        let mut s2 = state(Tier::Low, OPEN);
        seeds_in(&mut s2);
        bond_all(&mut s2);
        commit_all(&mut s2);
        reveal(&mut s2, 0, 1);
        reveal(&mut s2, 1, 1);
        reveal(&mut s2, 2, 0);
        assert_eq!(
            s2.finalize(s2.deadlines.reveal + 1).unwrap(),
            Outcome::Inconclusive
        );
    }
}
