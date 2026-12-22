#![no_std]
//! Groth16Verifier contract (IF-2, docs/interfaces.md).
//!
//! Stores the ballot, claim, and withdraw verification keys atomically at
//! deploy time (constructor) and verifies Groth16 proofs over BN254 using
//! the Soroban host crypto (`env.crypto().bn254()`).
//!
//! Public inputs arrive as `BytesN<32>` big-endian field elements and are
//! checked for canonicity (< r) first: non-canonical elements are rejected
//! with `Error::NonCanonicalField`, never reduced.
//!
//! Byte layouts (IF-2, confirmed against soroban-examples/groth16_verifier
//! bn254_verifier): G1 = x||y (64 B), G2 = x.c1||x.c0||y.c1||y.c0 (128 B),
//! each coordinate 32 B big-endian (EIP-197 order).
//!
//! The exported `poseidon_hash` computes the circomlib-compatible BN254
//! Poseidon via the `soroban-poseidon` crate (host `poseidon_permutation`,
//! rounds_f = 8, rounds_p per circomlib table). Inputs must be canonical;
//! the crate rejects values >= r instead of silently reducing them (IF-3).

use evalnet_shared::Error;
use soroban_poseidon::poseidon_hash as sp_poseidon_hash;
use soroban_sdk::{
    contract, contractimpl, contracttype,
    crypto::bn254::{Bn254Fr, Bn254G1Affine, Bn254G2Affine},
    vec, Address, Bytes, BytesN, Env, Vec, U256,
};

/// Circuit selector for `verify` (IF-2): 1 = ballot, 2 = claim, 3 = withdraw.
pub const CIRCUIT_BALLOT: u32 = 1;
pub const CIRCUIT_CLAIM: u32 = 2;
pub const CIRCUIT_WITHDRAW: u32 = 3;

/// BN254 scalar field modulus r, big-endian bytes. Elements >= r are
/// non-canonical and rejected (docs/interfaces.md §0).
const BN254_R_BE: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00, 0x00, 0x01,
];

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VerificationKey {
    pub alpha: Bn254G1Affine,
    pub beta: Bn254G2Affine,
    pub gamma: Bn254G2Affine,
    pub delta: Bn254G2Affine,
    /// ic[0] + sum(ic[i+1] * public_input[i]); len = n_public_inputs + 1.
    pub ic: Vec<Bn254G1Affine>,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    BallotVk,
    ClaimVk,
    WithdrawVk,
}

#[contract]
pub struct Groth16Verifier;

#[contractimpl]
impl Groth16Verifier {
    /// Constructor: runs atomically at deploy time, so the contract is never
    /// observable without its verification keys (no front-running window).
    /// `admin` is stored for a future vk-rotation mechanism (not implemented).
    pub fn __constructor(
        e: Env,
        admin: Address,
        ballot_vk: VerificationKey,
        claim_vk: VerificationKey,
        withdraw_vk: VerificationKey,
    ) {
        admin.require_auth();
        e.storage().instance().set(&DataKey::Admin, &admin);
        e.storage().instance().set(&DataKey::BallotVk, &ballot_vk);
        e.storage().instance().set(&DataKey::ClaimVk, &claim_vk);
        e.storage()
            .instance()
            .set(&DataKey::WithdrawVk, &withdraw_vk);
    }

    /// Verifies `proof` for `circuit` against the stored vk. Returns false
    /// when the pairing check fails; errors on unknown circuits, malformed
    /// input counts and non-canonical field elements.
    pub fn verify(
        e: Env,
        circuit: u32,
        proof: evalnet_shared::Groth16Proof,
        public_inputs: Vec<BytesN<32>>,
    ) -> Result<bool, Error> {
        let vk = match circuit {
            CIRCUIT_BALLOT => e
                .storage()
                .instance()
                .get::<DataKey, VerificationKey>(&DataKey::BallotVk),
            CIRCUIT_CLAIM => e
                .storage()
                .instance()
                .get::<DataKey, VerificationKey>(&DataKey::ClaimVk),
            CIRCUIT_WITHDRAW => e
                .storage()
                .instance()
                .get::<DataKey, VerificationKey>(&DataKey::WithdrawVk),
            _ => return Err(Error::InvalidProof),
        }
        .ok_or(Error::InvalidProof)?;

        if public_inputs.len() + 1 != vk.ic.len() {
            return Err(Error::InvalidProof);
        }

        let bn = e.crypto().bn254();
        let mut inputs = Vec::<Bn254Fr>::new(&e);
        for i in 0..public_inputs.len() {
            let bytes = public_inputs.get_unchecked(i);
            if !is_canonical(&bytes) {
                return Err(Error::NonCanonicalField);
            }
            inputs.push_back(Bn254Fr::from_bytes(bytes));
        }

        // vk_x = ic[0] + sum(ic[i+1] * input[i])
        let mut vk_x = vk.ic.get(0).ok_or(Error::InvalidProof)?;
        for i in 0..inputs.len() {
            let term = bn.g1_mul(
                &vk.ic.get(i + 1).ok_or(Error::InvalidProof)?,
                &inputs.get_unchecked(i),
            );
            vk_x = bn.g1_add(&vk_x, &term);
        }

        let neg_a = -Bn254G1Affine::from_bytes(proof.a);
        let b = Bn254G2Affine::from_bytes(proof.b);
        let c = Bn254G1Affine::from_bytes(proof.c);

        let lhs = vec![&e, neg_a, vk.alpha, vk_x, c];
        let rhs = vec![&e, b, vk.beta, vk.gamma, vk.delta];
        Ok(bn.pairing_check(lhs, rhs))
    }

    /// circomlib-compatible BN254 Poseidon over 1..=5 canonical field
    /// elements, exported for the cross-implementation match test (IF-3).
    pub fn poseidon_hash(e: Env, inputs: Vec<BytesN<32>>) -> Result<BytesN<32>, Error> {
        let n = inputs.len();
        if !(1..=5).contains(&n) {
            return Err(Error::InvalidProof);
        }
        let mut state = Vec::<U256>::new(&e);
        for i in 0..n {
            let bytes = inputs.get_unchecked(i);
            if !is_canonical(&bytes) {
                return Err(Error::NonCanonicalField);
            }
            state.push_back(U256::from_be_bytes(
                &e,
                &Bytes::from_array(&e, &bytes.to_array()),
            ));
        }
        let out: U256 = match n {
            1 => sp_poseidon_hash::<2, Bn254Fr>(&e, &state),
            2 => sp_poseidon_hash::<3, Bn254Fr>(&e, &state),
            3 => sp_poseidon_hash::<4, Bn254Fr>(&e, &state),
            4 => sp_poseidon_hash::<5, Bn254Fr>(&e, &state),
            5 => sp_poseidon_hash::<6, Bn254Fr>(&e, &state),
            _ => return Err(Error::InvalidProof),
        };
        Ok(BytesN::try_from(out.to_be_bytes()).unwrap_or(BytesN::from_array(&e, &[0u8; 32])))
    }
}

/// 32-byte big-endian field element is canonical iff bytes < r.
fn is_canonical(bytes: &BytesN<32>) -> bool {
    bytes.to_array() < BN254_R_BE
}

#[cfg(any(test, feature = "testutils"))]
extern crate std;
