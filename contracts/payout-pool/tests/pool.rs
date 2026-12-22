use evalnet_payout_pool::{
    NoteInserted, NoteWithdrawn, PayoutPool, PayoutPoolClient, PoolError, MAX_LEAVES,
    ROOT_HISTORY_SIZE, TREE_DEPTH,
};
use evalnet_shared::{Error as SharedError, Groth16Proof};
use soroban_poseidon::poseidon_hash;
use soroban_sdk::{
    contract, contractimpl, contracttype,
    crypto::bn254::Bn254Fr,
    testutils::{
        storage::{Instance as _, Persistent as _},
        Address as _, Events as _, Ledger as _,
    },
    token::{Client as TokenClient, StellarAssetClient},
    vec,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, Event as _, Symbol, Vec, U256,
};

const BN254_R_BE: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00, 0x00, 0x01,
];

// ---------------------------------------------------------------------------
// Configurable mock verifier contract
// ---------------------------------------------------------------------------

const MODE_ACCEPT: u32 = 0;
const MODE_REJECT_FALSE: u32 = 1;
const MODE_RETURN_ERROR: u32 = 2;

#[contracttype]
#[derive(Clone)]
enum MockKey {
    Mode,
    LastCall,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RecordedCall {
    pub circuit: u32,
    pub public_inputs: Vec<BytesN<32>>,
}

#[contract]
pub struct MockVerifier;

#[contractimpl]
impl MockVerifier {
    pub fn set_mode(e: Env, mode: u32) {
        e.storage().instance().set(&MockKey::Mode, &mode);
    }

    pub fn verify(
        e: Env,
        circuit: u32,
        _proof: Groth16Proof,
        public_inputs: Vec<BytesN<32>>,
    ) -> Result<bool, SharedError> {
        e.storage().instance().set(
            &MockKey::LastCall,
            &RecordedCall {
                circuit,
                public_inputs,
            },
        );
        let mode: u32 = e
            .storage()
            .instance()
            .get(&MockKey::Mode)
            .unwrap_or(MODE_ACCEPT);
        match mode {
            MODE_ACCEPT => Ok(true),
            MODE_REJECT_FALSE => Ok(false),
            _ => Err(SharedError::InvalidProof),
        }
    }

    pub fn last_call(e: Env) -> Option<RecordedCall> {
        e.storage().instance().get(&MockKey::LastCall)
    }
}

// ---------------------------------------------------------------------------
// Helpers & independent full-tree computation
// ---------------------------------------------------------------------------

struct World {
    env: Env,
    admin: Address,
    depositor: Address,
    token_id: Address,
    verifier_id: Address,
    pool_id: Address,
}

impl World {
    fn new() -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();

        let admin = Address::generate(&env);
        let depositor = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(admin.clone());
        let token_id = sac.address();
        let verifier_id = env.register(MockVerifier, ());
        let pool_id = env.register(
            PayoutPool,
            (admin.clone(), verifier_id.clone(), token_id.clone()),
        );

        Self {
            env,
            admin,
            depositor,
            token_id,
            verifier_id,
            pool_id,
        }
    }

    fn with_depositor() -> Self {
        let w = Self::new();
        w.pool().set_depositor(&w.depositor);
        w
    }

    fn pool(&self) -> PayoutPoolClient<'_> {
        PayoutPoolClient::new(&self.env, &self.pool_id)
    }

    fn verifier(&self) -> MockVerifierClient<'_> {
        MockVerifierClient::new(&self.env, &self.verifier_id)
    }

    fn fund_pool(&self, amount: i128) {
        StellarAssetClient::new(&self.env, &self.token_id).mint(&self.depositor, &amount);
        TokenClient::new(&self.env, &self.token_id).transfer(
            &self.depositor,
            &self.pool_id,
            &amount,
        );
    }

    fn balance(&self, who: &Address) -> i128 {
        TokenClient::new(&self.env, &self.token_id).balance(who)
    }
}

fn dummy_proof(env: &Env) -> Groth16Proof {
    Groth16Proof {
        a: BytesN::from_array(env, &[0x11; 64]),
        b: BytesN::from_array(env, &[0x22; 128]),
        c: BytesN::from_array(env, &[0x33; 64]),
    }
}

fn field_elem(env: &Env, seed: u8) -> BytesN<32> {
    let mut b = [0u8; 32];
    b[31] = seed;
    b[16] = seed;
    BytesN::from_array(env, &b)
}

fn poseidon2_ref(env: &Env, a: &[u8; 32], b: &[u8; 32]) -> [u8; 32] {
    let inputs = vec![
        env,
        U256::from_be_bytes(env, &Bytes::from_array(env, a)),
        U256::from_be_bytes(env, &Bytes::from_array(env, b)),
    ];
    let out = poseidon_hash::<3, Bn254Fr>(env, &inputs);
    BytesN::<32>::try_from(out.to_be_bytes())
        .unwrap()
        .to_array()
}

/// Independent level-by-level full-tree computation matching `packages/zk/src/withdraw.ts::notePath`.
fn full_tree_root(env: &Env, leaves: &[[u8; 32]]) -> BytesN<32> {
    let mut zeros = std::vec::Vec::with_capacity(TREE_DEPTH as usize + 1);
    zeros.push([0u8; 32]);
    for d in 0..TREE_DEPTH as usize {
        zeros.push(poseidon2_ref(env, &zeros[d], &zeros[d]));
    }
    if leaves.is_empty() {
        return BytesN::from_array(env, &zeros[TREE_DEPTH as usize]);
    }
    let mut level = leaves.to_vec();
    for zero in zeros.iter().take(TREE_DEPTH as usize) {
        let mut next = std::vec::Vec::new();
        let mut k = 0;
        while k < level.len() {
            let left = level[k];
            let right = if k + 1 < level.len() {
                level[k + 1]
            } else {
                *zero
            };
            next.push(poseidon2_ref(env, &left, &right));
            k += 2;
        }
        level = next;
    }
    BytesN::from_array(env, &level[0])
}

fn i128_be_bytes(v: i128) -> [u8; 32] {
    let mut out = [0u8; 32];
    out[16..32].copy_from_slice(&v.to_be_bytes());
    out
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[test]
fn set_depositor_works_once_and_insert_requires_it() {
    let w = World::new();
    let commit = field_elem(&w.env, 1);
    assert_eq!(
        w.pool().try_insert(&commit, &100),
        Err(Ok(PoolError::DepositorNotSet))
    );

    w.pool().set_depositor(&w.depositor);
    assert_eq!(
        w.pool().try_set_depositor(&Address::generate(&w.env)),
        Err(Ok(PoolError::DepositorAlreadySet))
    );
}

#[test]
#[should_panic(expected = "Error(Auth")]
fn another_caller_cannot_insert() {
    let w = World::with_depositor();
    w.fund_pool(500);
    // Clear mocked auths so depositor.require_auth() fails.
    w.env.mock_auths(&[]);
    w.pool().insert(&field_elem(&w.env, 1), &100);
}

#[test]
#[should_panic(expected = "Error(Auth")]
fn non_admin_cannot_set_depositor() {
    let w = World::new();
    w.env.mock_auths(&[]);
    w.pool().set_depositor(&w.depositor);
}

#[test]
fn insert_validation_funding_and_token_conservation() {
    let w = World::with_depositor();
    w.fund_pool(1000);

    // Non-positive amounts rejected.
    assert_eq!(
        w.pool().try_insert(&field_elem(&w.env, 1), &0),
        Err(Ok(PoolError::InvalidAmount))
    );
    assert_eq!(
        w.pool().try_insert(&field_elem(&w.env, 1), &-50),
        Err(Ok(PoolError::InvalidAmount))
    );

    // Zero commitment rejected.
    assert_eq!(
        w.pool()
            .try_insert(&BytesN::from_array(&w.env, &[0u8; 32]), &100),
        Err(Ok(PoolError::NonCanonicalField))
    );

    // Non-canonical commitments (>= r) rejected.
    assert_eq!(
        w.pool()
            .try_insert(&BytesN::from_array(&w.env, &BN254_R_BE), &100),
        Err(Ok(PoolError::NonCanonicalField))
    );
    let mut above_r = BN254_R_BE;
    above_r[31] = 2;
    assert_eq!(
        w.pool()
            .try_insert(&BytesN::from_array(&w.env, &above_r), &100),
        Err(Ok(PoolError::NonCanonicalField))
    );

    // Underfunded check: pool holds 1000; inserting 600 works, next 401 fails.
    let before_balance = w.balance(&w.pool_id);
    assert_eq!(w.pool().insert(&field_elem(&w.env, 1), &600), 0);
    // insert moves no tokens.
    assert_eq!(w.balance(&w.pool_id), before_balance);
    assert_eq!(w.pool().total_notes(), 600);

    assert_eq!(
        w.pool().try_insert(&field_elem(&w.env, 2), &401),
        Err(Ok(PoolError::Underfunded))
    );
    assert_eq!(w.pool().insert(&field_elem(&w.env, 2), &400), 1);
    assert_eq!(w.pool().total_notes(), 1000);
}

#[test]
fn incremental_roots_match_independent_full_tree() {
    let w = World::with_depositor();
    w.fund_pool(10_000);

    assert_eq!(w.pool().get_root(), full_tree_root(&w.env, &[]));

    let mut leaves = std::vec::Vec::new();
    for i in 1u8..=4 {
        let leaf = field_elem(&w.env, i);
        leaves.push(leaf.to_array());
        let idx = w.pool().insert(&leaf, &100);
        assert_eq!(idx, (i - 1) as u32);
        assert_eq!(w.pool().get_root(), full_tree_root(&w.env, &leaves));
    }
    assert_eq!(w.pool().next_index(), 4);
}

#[test]
fn tree_full_after_max_leaves() {
    let w = World::with_depositor();
    w.fund_pool(1_000);

    // Jump to the final valid index (2^16 - 1). Unit variant NextIndex encodes as a 1-tuple.
    w.env.as_contract(&w.pool_id, || {
        w.env
            .storage()
            .instance()
            .set(&(Symbol::new(&w.env, "NextIndex"),), &(MAX_LEAVES - 1));
    });

    assert_eq!(
        w.pool().insert(&field_elem(&w.env, 7), &100),
        MAX_LEAVES - 1
    );
    assert_eq!(w.pool().next_index(), MAX_LEAVES);
    assert_eq!(
        w.pool().try_insert(&field_elem(&w.env, 8), &100),
        Err(Ok(PoolError::TreeFull))
    );
}

#[test]
fn root_ring_buffer_evicts_older_than_32_and_rejects_zero() {
    let w = World::with_depositor();
    w.fund_pool(100_000);

    let zero = BytesN::from_array(&w.env, &[0u8; 32]);
    let empty_root = w.pool().get_root();
    assert!(!w.pool().is_known_root(&zero));
    assert!(!w.pool().is_known_root(&empty_root));

    let mut roots = std::vec::Vec::new();
    for i in 0..(ROOT_HISTORY_SIZE + 2) {
        let mut b = [0u8; 32];
        b[28..32].copy_from_slice(&(i + 1).to_be_bytes());
        w.pool().insert(&BytesN::from_array(&w.env, &b), &10);
        let r = w.pool().get_root();
        assert!(!w.pool().is_known_root(&zero));
        roots.push(r);
    }

    // After 34 inserts, roots 0 and 1 are evicted; roots 2..34 are accepted.
    assert!(!w.pool().is_known_root(&roots[0]));
    assert!(!w.pool().is_known_root(&roots[1]));
    for r in &roots[2..] {
        assert!(w.pool().is_known_root(r));
    }

    // Withdraw succeeds against the oldest retained root (roots[2]), with NO auth.
    let recipient = Address::generate(&w.env);
    let nullifier = field_elem(&w.env, 99);
    w.env.mock_auths(&[]);
    w.pool()
        .withdraw(&roots[2], &nullifier, &recipient, &10, &dummy_proof(&w.env));
    assert_eq!(w.balance(&recipient), 10);

    // Rejected root fails withdraw.
    assert_eq!(
        w.pool().try_withdraw(
            &roots[0],
            &field_elem(&w.env, 100),
            &recipient,
            &10,
            &dummy_proof(&w.env)
        ),
        Err(Ok(PoolError::UnknownRoot))
    );
}

#[test]
fn withdraw_check_order_no_auth_public_inputs_and_effects() {
    let w = World::with_depositor();
    w.fund_pool(1000);
    w.pool().insert(&field_elem(&w.env, 1), &400);
    let root = w.pool().get_root();
    let nullifier = field_elem(&w.env, 42);
    let recipient = Address::generate(&w.env);
    let proof = dummy_proof(&w.env);

    // 1. amount <= 0 checked before non-canonical/unknown root or verifier.
    assert_eq!(
        w.pool().try_withdraw(
            &BytesN::from_array(&w.env, &BN254_R_BE),
            &nullifier,
            &recipient,
            &0,
            &proof
        ),
        Err(Ok(PoolError::InvalidAmount))
    );
    assert!(w.verifier().last_call().is_none());

    // 2. Non-canonical root or nullifier checked before UnknownRoot / verifier.
    assert_eq!(
        w.pool().try_withdraw(
            &BytesN::from_array(&w.env, &BN254_R_BE),
            &nullifier,
            &recipient,
            &400,
            &proof
        ),
        Err(Ok(PoolError::NonCanonicalField))
    );
    assert_eq!(
        w.pool().try_withdraw(
            &field_elem(&w.env, 77), // unknown but canonical
            &BytesN::from_array(&w.env, &BN254_R_BE),
            &recipient,
            &400,
            &proof
        ),
        Err(Ok(PoolError::NonCanonicalField))
    );
    assert!(w.verifier().last_call().is_none());

    // 3. Unknown root checked before verifier.
    assert_eq!(
        w.pool().try_withdraw(
            &field_elem(&w.env, 77),
            &nullifier,
            &recipient,
            &400,
            &proof
        ),
        Err(Ok(PoolError::UnknownRoot))
    );
    assert!(w.verifier().last_call().is_none());

    // 4. Failed proof (Ok(false) and Err) changes nothing.
    w.verifier().set_mode(&MODE_REJECT_FALSE);
    assert_eq!(
        w.pool()
            .try_withdraw(&root, &nullifier, &recipient, &400, &proof),
        Err(Ok(PoolError::InvalidProof))
    );
    assert!(!w.pool().is_spent(&nullifier));
    assert_eq!(w.pool().total_notes(), 400);
    assert_eq!(w.balance(&recipient), 0);

    w.verifier().set_mode(&MODE_RETURN_ERROR);
    assert_eq!(
        w.pool()
            .try_withdraw(&root, &nullifier, &recipient, &400, &proof),
        Err(Ok(PoolError::InvalidProof))
    );
    assert!(!w.pool().is_spent(&nullifier));
    assert_eq!(w.pool().total_notes(), 400);
    assert_eq!(w.balance(&recipient), 0);

    // 5. Valid withdraw with NO auth mocked; check recorded public inputs & selector.
    w.verifier().set_mode(&MODE_ACCEPT);
    w.env.mock_auths(&[]);
    w.pool()
        .withdraw(&root, &nullifier, &recipient, &400, &proof);

    let call = w.verifier().last_call().expect("verifier must be called");
    assert_eq!(call.circuit, 3);
    assert_eq!(call.public_inputs.len(), 4);
    assert_eq!(call.public_inputs.get_unchecked(0), root);
    assert_eq!(call.public_inputs.get_unchecked(1), nullifier);
    assert_eq!(
        call.public_inputs.get_unchecked(2),
        w.pool().recipient_hash(&recipient)
    );
    assert_eq!(
        call.public_inputs.get_unchecked(3),
        BytesN::from_array(&w.env, &i128_be_bytes(400))
    );

    assert!(w.pool().is_spent(&nullifier));
    assert_eq!(w.pool().total_notes(), 0);
    assert_eq!(w.balance(&recipient), 400);
    assert_eq!(w.balance(&w.pool_id), 600);

    // 6. Double withdraw fails with NoteSpent before calling verifier, moves no money.
    w.verifier().set_mode(&MODE_REJECT_FALSE);
    assert_eq!(
        w.pool()
            .try_withdraw(&root, &nullifier, &recipient, &400, &proof),
        Err(Ok(PoolError::NoteSpent))
    );
    assert_eq!(w.balance(&recipient), 400);
    assert_eq!(w.pool().total_notes(), 0);
}

#[test]
fn recipient_hash_domain_separated_and_canonical() {
    let w1 = World::with_depositor();
    let pool2_id = w1.env.register(
        PayoutPool,
        (
            w1.admin.clone(),
            w1.verifier_id.clone(),
            w1.token_id.clone(),
        ),
    );
    let pool2 = PayoutPoolClient::new(&w1.env, &pool2_id);

    let r1 = Address::generate(&w1.env);
    let r2 = Address::generate(&w1.env);

    let h11 = w1.pool().recipient_hash(&r1);
    let h12 = w1.pool().recipient_hash(&r2);
    let h21 = pool2.recipient_hash(&r1);

    assert_ne!(h11, h12);
    assert_ne!(h11, h21);
    assert_eq!(h11.to_array()[0], 0);
    assert!(h11.to_array() < BN254_R_BE);

    let mut preimage = r1.to_xdr(&w1.env);
    preimage.append(&w1.pool_id.to_xdr(&w1.env));
    let mut expected = w1.env.crypto().sha256(&preimage).to_array();
    expected[0] = 0;
    assert_eq!(h11, BytesN::from_array(&w1.env, &expected));
}

#[test]
fn get_leaves_pagination_capped_at_100() {
    let w = World::with_depositor();
    w.fund_pool(10_000);

    for i in 0..105u32 {
        let mut b = [0u8; 32];
        b[28..32].copy_from_slice(&(i + 1).to_be_bytes());
        w.pool().insert(&BytesN::from_array(&w.env, &b), &10);
    }

    let page1 = w.pool().get_leaves(&0, &200);
    assert_eq!(page1.len(), 100);
    assert_eq!(page1.get_unchecked(0).to_array()[31], 1);
    assert_eq!(page1.get_unchecked(99).to_array()[31], 100);

    let page2 = w.pool().get_leaves(&100, &200);
    assert_eq!(page2.len(), 5);
    assert_eq!(page2.get_unchecked(0).to_array()[31], 101);
    assert_eq!(page2.get_unchecked(4).to_array()[31], 105);

    assert_eq!(w.pool().get_leaves(&105, &10).len(), 0);
    assert_eq!(w.pool().get_leaves(&0, &0).len(), 0);
}

#[test]
fn events_emitted_without_recipient() {
    let w = World::with_depositor();
    w.fund_pool(500);
    let commit = field_elem(&w.env, 11);
    let idx = w.pool().insert(&commit, &250);
    let insert_events = w.env.events().all();
    let root = w.pool().get_root();

    assert!(insert_events.events().contains(
        &NoteInserted {
            index: idx,
            note_commit: commit,
            amount: 250,
            root: root.clone(),
        }
        .to_xdr(&w.env, &w.pool_id)
    ));

    let nullifier = field_elem(&w.env, 22);
    let recipient = Address::generate(&w.env);
    w.pool()
        .withdraw(&root, &nullifier, &recipient, &250, &dummy_proof(&w.env));

    let pool_events = w.env.events().all().filter_by_contract(&w.pool_id);
    let withdrawn_xdr = NoteWithdrawn {
        note_nullifier: nullifier,
        amount: 250,
    }
    .to_xdr(&w.env, &w.pool_id);
    assert_eq!(pool_events.events().len(), 1);
    assert!(pool_events.events().contains(&withdrawn_xdr));
}

#[test]
fn storage_layout_and_no_ttl_extensions() {
    const MIN_PERSISTENT_TTL: u32 = 120_960;

    let w = World::with_depositor();
    w.env
        .ledger()
        .set_min_persistent_entry_ttl(MIN_PERSISTENT_TTL);

    w.fund_pool(500);
    let commit = field_elem(&w.env, 33);
    w.pool().insert(&commit, &300);
    let root = w.pool().get_root();
    let nullifier = field_elem(&w.env, 44);
    let recipient = Address::generate(&w.env);
    w.pool()
        .withdraw(&root, &nullifier, &recipient, &300, &dummy_proof(&w.env));

    w.env.as_contract(&w.pool_id, || {
        let leaf_key = (Symbol::new(&w.env, "Leaf"), 0u32);
        let spent_key = (Symbol::new(&w.env, "Spent"), nullifier.clone());

        assert_eq!(
            w.env.storage().persistent().get::<_, BytesN<32>>(&leaf_key),
            Some(commit)
        );
        assert_eq!(
            w.env.storage().persistent().get::<_, bool>(&spent_key),
            Some(true)
        );
        assert!(
            w.env.storage().persistent().get_ttl(&leaf_key) < MIN_PERSISTENT_TTL,
            "must not extend leaf TTL"
        );
        assert!(
            w.env.storage().persistent().get_ttl(&spent_key) < MIN_PERSISTENT_TTL,
            "must not extend spent TTL"
        );
        assert!(
            w.env.storage().instance().get_ttl() < MIN_PERSISTENT_TTL,
            "must not extend instance TTL"
        );
    });
}
