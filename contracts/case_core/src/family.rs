//! Committee family-cap rules (docs/architecture.md §4.1, IF-2): the
//! model-family cap equals f, so no single family can reach 2f+1 votes on
//! its own. `ranked_candidates` is already in stake-weighted-random draw
//! order produced by the registry; this module only enforces the cap and
//! the "next-in-line replacement" rule.

use crate::error::CoreError;
use crate::types::Tier;
use alloc::vec::Vec;

/// True if every model family appears at most `f` (the tier's cap) times
/// among `families`.
pub fn check_family_cap(tier: Tier, families: &[u32]) -> bool {
    let cap = tier.f();
    for (i, family) in families.iter().enumerate() {
        let mut count = 1u32;
        for prior in &families[..i] {
            if prior == family {
                count += 1;
                if count > cap {
                    return false;
                }
            }
        }
    }
    true
}

/// Take candidates in the given (already stake-weighted-random) order,
/// skipping any that would push its family over the cap, until `n` are
/// selected. Skipped candidates are simply passed over — the next
/// candidate in line takes the seat.
///
/// Errors:
/// - fewer than `n` candidates at all → `InsufficientEligible` (17);
/// - at least `n` candidates, but the cap makes `n` of them impossible
///   → `FamilyCapUnsatisfiable` (18).
///
/// On success the result holds exactly `n` distinct indices into
/// `ranked_candidates`, in draw order, and satisfies the cap.
pub fn select_with_cap(tier: Tier, ranked_candidates: &[(u64, u32)]) -> Result<Vec<usize>, CoreError> {
    let n = tier.n();
    let cap = tier.f();
    if (ranked_candidates.len() as u32) < n {
        return Err(CoreError::InsufficientEligible);
    }
    let mut selected = Vec::new();
    // (family, taken so far); committee is ≤ 10 members so a linear scan
    // beats a map in a no_std crate.
    let mut counts: Vec<(u32, u32)> = Vec::new();
    for (idx, (_, family)) in ranked_candidates.iter().enumerate() {
        if (selected.len() as u32) == n {
            break;
        }
        match counts.iter_mut().find(|(fam, _)| fam == family) {
            Some((_, c)) if *c < cap => {
                *c += 1;
                selected.push(idx);
            }
            Some(_) => {} // family at cap: skip, next-in-line replacement
            None => {
                counts.push((*family, 1));
                selected.push(idx);
            }
        }
    }
    if (selected.len() as u32) < n {
        return Err(CoreError::FamilyCapUnsatisfiable);
    }
    Ok(selected)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn family_cap_check() {
        let low = Tier::Low; // cap 1
        assert!(check_family_cap(low, &[1, 2, 3, 4]));
        assert!(check_family_cap(low, &[]));
        assert!(!check_family_cap(low, &[7, 7, 8, 9])); // family 7 twice
        let med = Tier::Medium; // cap 2
        assert!(check_family_cap(med, &[7, 7, 8, 9, 10, 11, 12]));
        assert!(!check_family_cap(med, &[7, 7, 7, 8, 9, 10, 11]));
    }

    #[test]
    fn select_honors_cap_in_draw_order() {
        let low = Tier::Low; // n=4, cap 1
        // candidate 0 (family 1) drawn, candidate 1 (family 1) skipped
        let ranked = [(10, 1), (11, 1), (12, 2), (13, 3), (14, 4)];
        let sel = select_with_cap(low, &ranked).unwrap();
        assert_eq!(sel, vec![0, 2, 3, 4]); // next-in-line replacement
    }

    #[test]
    fn select_exact_fit_and_late_candidates() {
        let low = Tier::Low;
        // only way to reach 4 distinct families is at indices 0,2,3,4
        let ranked = [(1, 5), (2, 5), (3, 6), (4, 7), (5, 8)];
        assert_eq!(select_with_cap(low, &ranked).unwrap(), vec![0, 2, 3, 4]);
    }

    #[test]
    fn select_insufficient_eligible() {
        let low = Tier::Low;
        let ranked = [(1, 1), (2, 2), (3, 3)];
        assert_eq!(
            select_with_cap(low, &ranked).unwrap_err().code(),
            17
        );
    }

    #[test]
    fn select_family_cap_unsatisfiable() {
        let low = Tier::Low; // n=4, cap 1: five candidates all from family 9
        let ranked = [(1, 9), (2, 9), (3, 9), (4, 9), (5, 9)];
        assert_eq!(
            select_with_cap(low, &ranked).unwrap_err().code(),
            18
        );
    }
}
