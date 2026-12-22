#![no_std]
//! PayoutPool contract: incremental depth-16 Poseidon Merkle pool for private
//! winner withdrawals via Groth16 proofs (`circuits/withdraw`).
//!
//! Storage policy (mirrors `case-manager`): config, frontier, root ring buffer,
//! next index, and `total_notes` live in instance storage; each leaf and each
//! spent nullifier has its own persistent entry. Temporary storage is never
//! used, and TTLs are never extended by contract calls so relayed callers do
//! not unexpectedly pay instance/code rent.

use evalnet_shared::Groth16Proof;
use soroban_poseidon::poseidon_hash;
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    crypto::bn254::Bn254Fr, vec, xdr::ToXdr, Address, Bytes, BytesN, Env, IntoVal, TryFromVal, Val,
    Vec, U256,
};

pub const TREE_DEPTH: u32 = 16;
pub const MAX_LEAVES: u32 = 1 << TREE_DEPTH;
pub const ROOT_HISTORY_SIZE: u32 = 32;
pub const MAX_GET_LEAVES_LIMIT: u32 = 100;
const CIRCUIT_WITHDRAW: u32 = 3;

/// BN254 scalar field modulus r, big-endian. Field elements >= r are non-canonical.
const BN254_R_BE: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00, 0x00, 0x01,
];

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PoolError {
    NotAuthorized = 101,
    DepositorAlreadySet = 102,
    DepositorNotSet = 103,
    InvalidAmount = 104,
    NonCanonicalField = 105,
    TreeFull = 106,
    Underfunded = 107,
    UnknownRoot = 108,
    NoteSpent = 109,
    InvalidProof = 110,
}

#[contractclient(name = "Groth16VerifierClient")]
pub trait VerifierClientInterface {
    fn verify(
        env: Env,
        circuit: u32,
        proof: Groth16Proof,
        public_inputs: Vec<BytesN<32>>,
    ) -> Result<bool, evalnet_shared::Error>;
}

#[contractevent(topics = ["note", "inserted"], data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NoteInserted {
    pub index: u32,
    pub note_commit: BytesN<32>,
    pub amount: i128,
    pub root: BytesN<32>,
}

#[contractevent(topics = ["note", "withdrawn"], data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NoteWithdrawn {
    pub note_nullifier: BytesN<32>,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    // Instance storage: config and incremental tree metadata.
    Admin,
    Verifier,
    Token,
    Depositor,
    NextIndex,
    TotalNotes,
    Zeros,
    Frontier,
    CurrentRoot,
    Roots,
    RootCursor,
    // Persistent storage: one entry per leaf and per spent nullifier.
    Leaf(u32),
    Spent(BytesN<32>),
}

#[contract]
pub struct PayoutPool;

#[contractimpl]
impl PayoutPool {
    /// Initializes pool config and precomputes the empty depth-16 Poseidon subtrees.
    pub fn __constructor(e: Env, admin: Address, verifier: Address, token: Address) {
        admin.require_auth();
        inst_set(&e, &DataKey::Admin, &admin);
        inst_set(&e, &DataKey::Verifier, &verifier);
        inst_set(&e, &DataKey::Token, &token);
        inst_set(&e, &DataKey::NextIndex, &0u32);
        inst_set(&e, &DataKey::TotalNotes, &0i128);
        inst_set(&e, &DataKey::Roots, &Vec::<BytesN<32>>::new(&e));
        inst_set(&e, &DataKey::RootCursor, &0u32);

        let mut zeros = Vec::<BytesN<32>>::new(&e);
        let mut cur = BytesN::from_array(&e, &[0u8; 32]);
        for _ in 0..TREE_DEPTH {
            zeros.push_back(cur.clone());
            cur = poseidon2(&e, &cur.to_array(), &cur.to_array());
        }
        inst_set(&e, &DataKey::Zeros, &zeros);
        inst_set(&e, &DataKey::Frontier, &zeros);
        inst_set(&e, &DataKey::CurrentRoot, &cur);
    }

    /// Sets the sole authorized depositor once (admin only).
    pub fn set_depositor(e: Env, depositor: Address) -> Result<(), PoolError> {
        let admin: Address = inst_get(&e, &DataKey::Admin).unwrap();
        admin.require_auth();
        if inst_get::<Address>(&e, &DataKey::Depositor).is_some() {
            return Err(PoolError::DepositorAlreadySet);
        }
        inst_set(&e, &DataKey::Depositor, &depositor);
        Ok(())
    }

    /// Appends a note commitment to the incremental Merkle tree after verifying
    /// the pool already holds enough tokens to cover all unspent notes.
    pub fn insert(e: Env, note_commit: BytesN<32>, amount: i128) -> Result<u32, PoolError> {
        let depositor: Address =
            inst_get(&e, &DataKey::Depositor).ok_or(PoolError::DepositorNotSet)?;
        depositor.require_auth();

        if amount <= 0 {
            return Err(PoolError::InvalidAmount);
        }
        if note_commit.to_array() == [0u8; 32] || !is_canonical(&note_commit) {
            return Err(PoolError::NonCanonicalField);
        }

        let index: u32 = inst_get(&e, &DataKey::NextIndex).unwrap();
        if index >= MAX_LEAVES {
            return Err(PoolError::TreeFull);
        }

        let total: i128 = inst_get(&e, &DataKey::TotalNotes).unwrap();
        let new_total = total.checked_add(amount).ok_or(PoolError::Underfunded)?;
        let pool_balance = token_client(&e).balance(&e.current_contract_address());
        if pool_balance < new_total {
            return Err(PoolError::Underfunded);
        }

        let zeros: Vec<BytesN<32>> = inst_get(&e, &DataKey::Zeros).unwrap();
        let mut frontier: Vec<BytesN<32>> = inst_get(&e, &DataKey::Frontier).unwrap();
        let mut cur_idx = index;
        let mut cur_hash = note_commit.clone();
        for d in 0..TREE_DEPTH {
            if cur_idx & 1 == 0 {
                frontier.set(d, cur_hash.clone());
                let right = zeros.get_unchecked(d);
                cur_hash = poseidon2(&e, &cur_hash.to_array(), &right.to_array());
            } else {
                let left = frontier.get_unchecked(d);
                cur_hash = poseidon2(&e, &left.to_array(), &cur_hash.to_array());
            }
            cur_idx >>= 1;
        }

        inst_set(&e, &DataKey::Frontier, &frontier);
        inst_set(&e, &DataKey::CurrentRoot, &cur_hash);
        inst_set(&e, &DataKey::NextIndex, &(index + 1));
        inst_set(&e, &DataKey::TotalNotes, &new_total);
        push_root(&e, &cur_hash);
        data_set(&e, &DataKey::Leaf(index), &note_commit);

        NoteInserted {
            index,
            note_commit,
            amount,
            root: cur_hash,
        }
        .publish(&e);

        Ok(index)
    }

    /// Withdraws `amount` to `recipient` using a valid Groth16 proof (no auth required).
    pub fn withdraw(
        e: Env,
        root: BytesN<32>,
        note_nullifier: BytesN<32>,
        recipient: Address,
        amount: i128,
        proof: Groth16Proof,
    ) -> Result<(), PoolError> {
        if amount <= 0 {
            return Err(PoolError::InvalidAmount);
        }
        if !is_canonical(&root) || !is_canonical(&note_nullifier) {
            return Err(PoolError::NonCanonicalField);
        }
        if !Self::is_known_root(e.clone(), root.clone()) {
            return Err(PoolError::UnknownRoot);
        }

        let spent_key = DataKey::Spent(note_nullifier.clone());
        if data_get::<bool>(&e, &spent_key).unwrap_or(false) {
            return Err(PoolError::NoteSpent);
        }

        let rec_hash = Self::recipient_hash(e.clone(), recipient.clone());
        let public_inputs = vec![
            &e,
            root,
            note_nullifier.clone(),
            rec_hash,
            i128_be(&e, amount),
        ];
        let verifier_addr: Address = inst_get(&e, &DataKey::Verifier).unwrap();
        let verifier = Groth16VerifierClient::new(&e, &verifier_addr);
        match verifier.try_verify(&CIRCUIT_WITHDRAW, &proof, &public_inputs) {
            Ok(Ok(true)) => {}
            _ => return Err(PoolError::InvalidProof),
        }

        // Effects before token transfer.
        data_set(&e, &spent_key, &true);
        let total: i128 = inst_get(&e, &DataKey::TotalNotes).unwrap();
        let new_total = total.checked_sub(amount).ok_or(PoolError::Underfunded)?;
        inst_set(&e, &DataKey::TotalNotes, &new_total);

        token_client(&e).transfer(&e.current_contract_address(), &recipient, &amount);

        NoteWithdrawn {
            note_nullifier,
            amount,
        }
        .publish(&e);

        Ok(())
    }

    /// Domain-separated canonical recipient digest: first byte zeroed so it is < 2^248 < r.
    pub fn recipient_hash(e: Env, recipient: Address) -> BytesN<32> {
        let mut preimage = recipient.to_xdr(&e);
        preimage.append(&e.current_contract_address().to_xdr(&e));
        let mut digest = e.crypto().sha256(&preimage).to_array();
        digest[0] = 0;
        BytesN::from_array(&e, &digest)
    }

    pub fn get_root(e: Env) -> BytesN<32> {
        inst_get(&e, &DataKey::CurrentRoot).unwrap()
    }

    pub fn is_known_root(e: Env, root: BytesN<32>) -> bool {
        if root.to_array() == [0u8; 32] {
            return false;
        }
        let roots: Vec<BytesN<32>> = inst_get(&e, &DataKey::Roots).unwrap();
        roots.contains(&root)
    }

    pub fn is_spent(e: Env, note_nullifier: BytesN<32>) -> bool {
        data_get::<bool>(&e, &DataKey::Spent(note_nullifier)).unwrap_or(false)
    }

    pub fn next_index(e: Env) -> u32 {
        inst_get(&e, &DataKey::NextIndex).unwrap()
    }

    pub fn get_leaves(e: Env, start: u32, limit: u32) -> Vec<BytesN<32>> {
        let capped = limit.min(MAX_GET_LEAVES_LIMIT);
        let count: u32 = inst_get(&e, &DataKey::NextIndex).unwrap();
        let mut out = Vec::new(&e);
        if start >= count || capped == 0 {
            return out;
        }
        let end = start.saturating_add(capped).min(count);
        for i in start..end {
            out.push_back(data_get(&e, &DataKey::Leaf(i)).expect("leaf missing"));
        }
        out
    }

    pub fn total_notes(e: Env) -> i128 {
        inst_get(&e, &DataKey::TotalNotes).unwrap()
    }
}

/// Appends `root` to the 32-entry ring buffer, overwriting the oldest root once full.
fn push_root(e: &Env, root: &BytesN<32>) {
    let mut roots: Vec<BytesN<32>> = inst_get(e, &DataKey::Roots).unwrap();
    if roots.len() < ROOT_HISTORY_SIZE {
        roots.push_back(root.clone());
    } else {
        let mut cursor: u32 = inst_get(e, &DataKey::RootCursor).unwrap();
        roots.set(cursor, root.clone());
        cursor = (cursor + 1) % ROOT_HISTORY_SIZE;
        inst_set(e, &DataKey::RootCursor, &cursor);
    }
    inst_set(e, &DataKey::Roots, &roots);
}

fn is_canonical(bytes: &BytesN<32>) -> bool {
    bytes.to_array() < BN254_R_BE
}

fn i128_be(e: &Env, v: i128) -> BytesN<32> {
    assert!(v >= 0, "amount must be non-negative");
    let mut bytes = [0u8; 32];
    bytes[16..32].copy_from_slice(&v.to_be_bytes());
    BytesN::from_array(e, &bytes)
}

fn u256_of(e: &Env, bytes: &[u8; 32]) -> U256 {
    U256::from_be_bytes(e, &Bytes::from_array(e, bytes))
}

fn bytes32(v: U256) -> BytesN<32> {
    // A U256 is always 32 bytes; never turn a failure into a zero tree node.
    BytesN::try_from(v.to_be_bytes()).expect("U256 is 32 bytes")
}

fn poseidon2(e: &Env, a: &[u8; 32], b: &[u8; 32]) -> BytesN<32> {
    let inputs = vec![e, u256_of(e, a), u256_of(e, b)];
    bytes32(poseidon_hash::<3, Bn254Fr>(e, &inputs))
}

fn token_client(e: &Env) -> soroban_sdk::token::Client<'_> {
    let token: Address = inst_get(e, &DataKey::Token).unwrap();
    soroban_sdk::token::Client::new(e, &token)
}

fn inst_get<V>(e: &Env, key: &DataKey) -> Option<V>
where
    V: TryFromVal<Env, Val>,
    V::Error: core::fmt::Debug,
{
    e.storage().instance().get(key)
}

fn inst_set<V>(e: &Env, key: &DataKey, val: &V)
where
    V: IntoVal<Env, Val>,
{
    e.storage().instance().set(key, val);
}

fn data_get<V>(e: &Env, key: &DataKey) -> Option<V>
where
    V: TryFromVal<Env, Val>,
    V::Error: core::fmt::Debug,
{
    e.storage().persistent().get(key)
}

fn data_set<V>(e: &Env, key: &DataKey, val: &V)
where
    V: IntoVal<Env, Val>,
{
    e.storage().persistent().set(key, val);
}

#[cfg(any(test, feature = "testutils"))]
extern crate std;
