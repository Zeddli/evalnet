//! Enums and deadline configuration with the exact numeric codes from
//! docs/interfaces.md §0 and the IF-2 deadlines table.

use crate::error::CoreError;

/// §0: `low`=1 (n=4,f=1), `medium`=2 (n=7,f=2, default), `high`=3 (n=10,f=3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    Low,
    Medium,
    High,
}

impl Tier {
    pub const LOW_CODE: u32 = 1;
    pub const MEDIUM_CODE: u32 = 2;
    pub const HIGH_CODE: u32 = 3;

    /// Code 0 (or anything else) is invalid.
    pub fn from_code(code: u32) -> Result<Self, CoreError> {
        match code {
            Self::LOW_CODE => Ok(Tier::Low),
            Self::MEDIUM_CODE => Ok(Tier::Medium),
            Self::HIGH_CODE => Ok(Tier::High),
            _ => Err(CoreError::InvalidTier),
        }
    }

    pub fn code(self) -> u32 {
        match self {
            Tier::Low => Self::LOW_CODE,
            Tier::Medium => Self::MEDIUM_CODE,
            Tier::High => Self::HIGH_CODE,
        }
    }

    /// Committee size n.
    pub fn n(self) -> u32 {
        match self {
            Tier::Low => 4,
            Tier::Medium => 7,
            Tier::High => 10,
        }
    }

    /// Tolerated bad evaluators f (= family cap).
    pub fn f(self) -> u32 {
        match self {
            Tier::Low => 1,
            Tier::Medium => 2,
            Tier::High => 3,
        }
    }

    /// BFT threshold t = 2f+1.
    pub fn threshold(self) -> u32 {
        2 * self.f() + 1
    }
}

/// §0: `PASS`=1, `FAIL`=2, `INCONCLUSIVE`=3 (0 is invalid).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Pass,
    Fail,
    Inconclusive,
}

impl Outcome {
    pub const PASS_CODE: u32 = 1;
    pub const FAIL_CODE: u32 = 2;
    pub const INCONCLUSIVE_CODE: u32 = 3;

    pub fn from_code(code: u32) -> Option<Self> {
        match code {
            Self::PASS_CODE => Some(Outcome::Pass),
            Self::FAIL_CODE => Some(Outcome::Fail),
            Self::INCONCLUSIVE_CODE => Some(Outcome::Inconclusive),
            _ => None,
        }
    }

    pub fn code(self) -> u32 {
        match self {
            Outcome::Pass => Self::PASS_CODE,
            Outcome::Fail => Self::FAIL_CODE,
            Outcome::Inconclusive => Self::INCONCLUSIVE_CODE,
        }
    }

    /// The ballot value that wins on this outcome: vote 1 = approve,
    /// vote 0 = reject (IF-5 evaluator output encoding).
    pub fn winning_vote(self) -> Option<u32> {
        match self {
            Outcome::Pass => Some(1),
            Outcome::Fail => Some(0),
            Outcome::Inconclusive => None, // every revealed vote wins
        }
    }
}

/// §0: `Seeding`=1 … `Cancelled`=6.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Seeding,
    Bonding,
    Committing,
    Revealing,
    Finalized,
    Cancelled,
}

impl Phase {
    pub const SEEDING_CODE: u32 = 1;
    pub const BONDING_CODE: u32 = 2;
    pub const COMMITTING_CODE: u32 = 3;
    pub const REVEALING_CODE: u32 = 4;
    pub const FINALIZED_CODE: u32 = 5;
    pub const CANCELLED_CODE: u32 = 6;

    pub fn from_code(code: u32) -> Option<Self> {
        match code {
            Self::SEEDING_CODE => Some(Phase::Seeding),
            Self::BONDING_CODE => Some(Phase::Bonding),
            Self::COMMITTING_CODE => Some(Phase::Committing),
            Self::REVEALING_CODE => Some(Phase::Revealing),
            Self::FINALIZED_CODE => Some(Phase::Finalized),
            Self::CANCELLED_CODE => Some(Phase::Cancelled),
            _ => None,
        }
    }

    pub fn code(self) -> u32 {
        match self {
            Phase::Seeding => Self::SEEDING_CODE,
            Phase::Bonding => Self::BONDING_CODE,
            Phase::Committing => Self::COMMITTING_CODE,
            Phase::Revealing => Self::REVEALING_CODE,
            Phase::Finalized => Self::FINALIZED_CODE,
            Phase::Cancelled => Self::CANCELLED_CODE,
        }
    }
}

/// Absolute (ledger-number) deadlines for one case. Field names and
/// semantics mirror the IF-2 `Deadlines` contracttype.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Deadlines {
    pub seed: u32,
    pub bond: u32,
    pub commit: u32,
    pub reveal: u32,
    pub claim: u32,
}

/// Per-phase deadline offsets (ledgers), each relative to the end of the
/// previous phase. Defaults per tier come from the IF-2 table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DeadlineConfig {
    pub seed: u32,
    pub bond: u32,
    pub commit: u32,
    pub reveal: u32,
    pub claim: u32,
}

impl DeadlineConfig {
    /// IF-2 table: seed +24, bond +60, commit +360/+480/+600, reveal +120,
    /// claim +17280.
    pub fn for_tier(tier: Tier) -> Self {
        let commit = match tier {
            Tier::Low => 360,
            Tier::Medium => 480,
            Tier::High => 600,
        };
        DeadlineConfig {
            seed: 24,
            bond: 60,
            commit,
            reveal: 120,
            claim: 17280,
        }
    }

    /// Cumulate the offsets into absolute deadlines starting at `open_ledger`
    /// (each is relative to the end of the previous phase). Overflow
    /// saturates; the state machine never panics.
    pub fn absolute(self, open_ledger: u32) -> Deadlines {
        let seed = open_ledger.saturating_add(self.seed);
        let bond = seed.saturating_add(self.bond);
        let commit = bond.saturating_add(self.commit);
        let reveal = commit.saturating_add(self.reveal);
        let claim = reveal.saturating_add(self.claim);
        Deadlines {
            seed,
            bond,
            commit,
            reveal,
            claim,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tier_codes_and_sizes() {
        assert_eq!(Tier::from_code(1).unwrap(), Tier::Low);
        assert_eq!(Tier::from_code(2).unwrap(), Tier::Medium);
        assert_eq!(Tier::from_code(3).unwrap(), Tier::High);
        for bad in [0u32, 4, 21, u32::MAX] {
            assert_eq!(Tier::from_code(bad).unwrap_err().code(), 21);
        }
        assert_eq!(Tier::Low.code(), 1);
        assert_eq!(Tier::Medium.code(), 2);
        assert_eq!(Tier::High.code(), 3);
        assert_eq!((Tier::Low.n(), Tier::Low.f(), Tier::Low.threshold()), (4, 1, 3));
        assert_eq!((Tier::Medium.n(), Tier::Medium.f(), Tier::Medium.threshold()), (7, 2, 5));
        assert_eq!((Tier::High.n(), Tier::High.f(), Tier::High.threshold()), (10, 3, 7));
    }

    #[test]
    fn outcome_codes() {
        assert_eq!(Outcome::from_code(1), Some(Outcome::Pass));
        assert_eq!(Outcome::from_code(2), Some(Outcome::Fail));
        assert_eq!(Outcome::from_code(3), Some(Outcome::Inconclusive));
        assert_eq!(Outcome::from_code(0), None);
        assert_eq!(Outcome::Pass.code(), 1);
        assert_eq!(Outcome::Fail.code(), 2);
        assert_eq!(Outcome::Inconclusive.code(), 3);
        assert_eq!(Outcome::Pass.winning_vote(), Some(1));
        assert_eq!(Outcome::Fail.winning_vote(), Some(0));
        assert_eq!(Outcome::Inconclusive.winning_vote(), None);
    }

    #[test]
    fn phase_codes() {
        assert_eq!(Phase::from_code(1), Some(Phase::Seeding));
        assert_eq!(Phase::from_code(2), Some(Phase::Bonding));
        assert_eq!(Phase::from_code(3), Some(Phase::Committing));
        assert_eq!(Phase::from_code(4), Some(Phase::Revealing));
        assert_eq!(Phase::from_code(5), Some(Phase::Finalized));
        assert_eq!(Phase::from_code(6), Some(Phase::Cancelled));
        assert_eq!(Phase::from_code(0), None);
        for (p, c) in [
            (Phase::Seeding, 1),
            (Phase::Bonding, 2),
            (Phase::Committing, 3),
            (Phase::Revealing, 4),
            (Phase::Finalized, 5),
            (Phase::Cancelled, 6),
        ] {
            assert_eq!(p.code(), c);
        }
    }

    #[test]
    fn deadline_defaults_and_cumulation() {
        let cfg = DeadlineConfig::for_tier(Tier::Low);
        assert_eq!(
            cfg,
            DeadlineConfig { seed: 24, bond: 60, commit: 360, reveal: 120, claim: 17280 }
        );
        assert_eq!(DeadlineConfig::for_tier(Tier::Medium).commit, 480);
        assert_eq!(DeadlineConfig::for_tier(Tier::High).commit, 600);
        let d = cfg.absolute(1000);
        assert_eq!(
            d,
            Deadlines { seed: 1024, bond: 1084, commit: 1444, reveal: 1564, claim: 18844 }
        );
    }
}
