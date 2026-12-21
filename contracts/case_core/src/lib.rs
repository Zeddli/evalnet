//! `evalnet-case-core` — pure, dependency-free case state machine shared by
//! the Soroban contracts, StellarEscrow and tests (docs/build-plan.md T2).
//!
//! `#![no_std]` (std only for the test harness); `alloc` for `Vec`. No
//! soroban-sdk dependency: this crate is pure logic so every consumer
//! links it directly.
//!
//! Modules:
//! - [`types`]: `Tier` / `Outcome` / `Phase` with the §0 numeric codes,
//!   deadline config with the IF-2 per-tier defaults.
//! - [`machine`]: `tally` (2f+1 rule) and the `CaseState` phase machine.
//! - [`settle`]: bond/payout accounting with the exact conservation
//!   invariant; money paths fail loudly (`InvalidAmount`/`Overflow` are
//!   core-only errors the contract layer must trap on).
//! - [`family`]: model-family cap and next-in-line committee selection.
//! - [`error`]: `CoreError` — IF-2 shared codes plus core-only variants
//!   (100, 101) that stay outside the shared 1..=21 numbering.

#![cfg_attr(not(test), no_std)]
extern crate alloc;

pub mod error;
pub mod family;
pub mod machine;
pub mod settle;
pub mod types;

pub use error::CoreError;
pub use family::{check_family_cap, select_with_cap};
pub use machine::{tally, CaseState};
pub use settle::{settle, Settlement};
pub use types::{Deadlines, DeadlineConfig, Outcome, Phase, Tier};
