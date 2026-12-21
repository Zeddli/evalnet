//! `CoreError` carries the IF-2 shared error numbering
//! (docs/interfaces.md, "Errors" table) for the codes this crate can
//! produce, plus a small set of **core-only** variants that are not IF-2
//! codes (see the individual docs). `NullifierUsed` (10) is deliberately
//! absent: nullifier tracking lives in the caller (CaseManager), not here.
//!
//! Core-only variants (`InvalidAmount`, `Overflow`) must never be mapped
//! onto shared IF-2 codes by the contract layer. In particular,
//! `InvalidAmount` must NOT become shared code 19 (`InsufficientStake`,
//! which means a caller's stake balance was short) and has nothing to do
//! with authorization: the contract layer must trap (panic) on it, a
//! plain `assert!`-style failure with no `NotAuthorized` involved.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum CoreError {
    /// Core-only, not an IF-2 code (shared codes are 1..=21). A money
    /// amount was negative (`bond < 0` or `fee_evaluators < 0`). Money
    /// code must fail loudly, never clamp; the contract layer maps this
    /// to a trap (panic), not to a shared error code.
    InvalidAmount = 100,
    /// 4
    WrongPhase = 4,
    /// 5
    DeadlinePassed = 5,
    /// 6
    DeadlineNotReached = 6,
    /// 8
    NotCommitteeMember = 8,
    /// 9
    AlreadyBonded = 9,
    /// 14
    InvalidVote = 14,
    /// 17
    InsufficientEligible = 17,
    /// 18
    FamilyCapUnsatisfiable = 18,
    /// 21
    InvalidTier = 21,
    /// Core-only, not an IF-2 code. Checked money arithmetic overflowed
    /// (`checked_*` returned `None`). No saturating/clamping fallback
    /// exists; the contract layer maps this to a trap (panic).
    Overflow = 101,
}

impl CoreError {
    /// The IF-2 numeric code. Core-only variants return values outside
    /// the shared 1..=21 range (100, 101); callers must never forward
    /// those as shared errors.
    pub fn code(self) -> u32 {
        self as u32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn if2_codes_are_unchanged() {
        assert_eq!(CoreError::WrongPhase.code(), 4);
        assert_eq!(CoreError::DeadlinePassed.code(), 5);
        assert_eq!(CoreError::DeadlineNotReached.code(), 6);
        assert_eq!(CoreError::NotCommitteeMember.code(), 8);
        assert_eq!(CoreError::AlreadyBonded.code(), 9);
        assert_eq!(CoreError::InvalidVote.code(), 14);
        assert_eq!(CoreError::InsufficientEligible.code(), 17);
        assert_eq!(CoreError::FamilyCapUnsatisfiable.code(), 18);
        assert_eq!(CoreError::InvalidTier.code(), 21);
    }

    #[test]
    fn core_only_codes_stay_outside_shared_range() {
        // shared IF-2 codes are 1..=21; core-only variants must not collide
        for c in [CoreError::InvalidAmount.code(), CoreError::Overflow.code()] {
            assert!(!(1..=21).contains(&c));
        }
        assert_eq!(CoreError::InvalidAmount.code(), 100);
        assert_eq!(CoreError::Overflow.code(), 101);
    }
}
