//! Shared real-proof test support for CaseManager and StellarEscrow.
//!
//! Included as a module by integration-test crates so both suites use the
//! same `prove-cli.mjs` bridge, verification-key parsing, ballot witness
//! construction and finalized-PASS driver. No contract production code
//! depends on Node or the circuit build artifacts.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::vec::Vec as SVec;

use evalnet_case_manager::CaseManagerClient;
use evalnet_registry::EvaluatorRegistryClient;
use evalnet_shared::{CaseView, Groth16Proof, PARTY_BUYER, PARTY_GATEWAY, PHASE_COMMITTING};
use groth16_verifier::{Groth16VerifierClient, VerificationKey};
use serde_json::{json, Value};
use soroban_sdk::{
    crypto::bn254::{Bn254G1Affine, Bn254G2Affine},
    vec, Address, Bytes, BytesN, Env, Vec,
};

fn build_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../circuits/build")
}

fn prove_cli_path() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/zk/scripts/prove-cli.mjs")
}

/// Reason to skip a real-proof test, or None when node and artifacts exist.
/// Why the real-proof e2e tests can't run here, if anything is missing.
/// Locally they skip with a printed reason; under CI (`CI` set) a missing
/// prerequisite is a hard failure, so a skipped run can never pass as green.
pub fn skip_reason() -> Option<String> {
    let reason = skip_reason_inner();
    if let Some(r) = &reason {
        if std::env::var_os("CI").is_some() {
            panic!("e2e prerequisites missing under CI: {r}");
        }
    }
    reason
}

fn skip_reason_inner() -> Option<String> {
    match Command::new("node").arg("--version").output() {
        Err(_) => return Some("node not on PATH".to_string()),
        Ok(out) if !out.status.success() => return Some("node --version failed".to_string()),
        Ok(_) => {}
    }
    if Command::new("snarkjs").arg("--version").output().is_err() {
        return Some("snarkjs not on PATH".to_string());
    }
    let build = build_dir();
    let required = [
        build.join("ballot.zkey"),
        build.join("ballot_vkey.json"),
        build.join("ballot/ballot_js/ballot.wasm"),
        build.join("claim.zkey"),
        build.join("claim_vkey.json"),
        build.join("claim/claim_js/claim.wasm"),
        prove_cli_path(),
    ];
    for p in &required {
        if !p.exists() {
            return Some(format!(
                "missing artifact {} — run circuits/test.sh first",
                p.display()
            ));
        }
    }
    None
}

fn hex_decode(s: &str) -> SVec<u8> {
    let s = s.strip_prefix("0x").unwrap_or(s);
    assert!(s.len().is_multiple_of(2), "odd hex length");
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

fn fixed_hex<const N: usize>(s: &str) -> [u8; N] {
    let bytes = hex_decode(s);
    assert_eq!(bytes.len(), N, "hex length mismatch");
    let mut out = [0u8; N];
    out.copy_from_slice(&bytes);
    out
}

#[allow(dead_code)] // used by the CaseManager real-proof e2e module
pub fn hex_of(bytes: &[u8; 32]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Decimal string → 32-byte big-endian (exact bignum, values < 2^256).
pub fn dec_to_be32(s: &str) -> [u8; 32] {
    let mut acc: SVec<u8> = SVec::new();
    for c in s.chars() {
        let d = c.to_digit(10).expect("decimal digit") as u16;
        let mut carry = d;
        for b in acc.iter_mut().rev() {
            let v = (*b as u16) * 10 + carry;
            *b = (v & 0xff) as u8;
            carry = v >> 8;
        }
        while carry > 0 {
            acc.insert(0, (carry & 0xff) as u8);
            carry >>= 8;
        }
    }
    assert!(acc.len() <= 32, "decimal value exceeds 32 bytes");
    let mut out = [0u8; 32];
    out[32 - acc.len()..].copy_from_slice(&acc);
    out
}

/// 32-byte big-endian → exact decimal string (base-256 → base-10).
pub fn be32_to_dec(bytes: &[u8; 32]) -> String {
    let mut digits: SVec<u8> = SVec::from([0u8]);
    for byte in bytes {
        let mut carry = *byte as u16;
        for d in digits.iter_mut() {
            let v = (*d as u16) * 256 + carry;
            *d = (v % 10) as u8;
            carry = v / 10;
        }
        while carry > 0 {
            digits.push((carry % 10) as u8);
            carry /= 10;
        }
    }
    while digits.len() > 1 && *digits.last().unwrap() == 0 {
        digits.pop();
    }
    digits
        .iter()
        .rev()
        .map(|d| (b'0' + d) as char)
        .collect::<String>()
}

/// Runs prove-cli and returns the Soroban-layout proof and IF-3 public inputs.
pub fn prove(env: &Env, circuit: &str, input: Value) -> (Groth16Proof, SVec<[u8; 32]>) {
    let mut child = Command::new("node")
        .arg(prove_cli_path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn node for prove-cli");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(
            json!({ "circuit": circuit, "input": input })
                .to_string()
                .as_bytes(),
        )
        .expect("write prove-cli stdin");
    let out = child.wait_with_output().expect("prove-cli run");
    assert!(
        out.status.success(),
        "prove-cli failed for {circuit}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let v: Value = serde_json::from_slice(&out.stdout).expect("prove-cli stdout JSON");
    let proof = Groth16Proof {
        a: BytesN::from_array(env, &fixed_hex::<64>(v["proof"]["a"].as_str().unwrap())),
        b: BytesN::from_array(env, &fixed_hex::<128>(v["proof"]["b"].as_str().unwrap())),
        c: BytesN::from_array(env, &fixed_hex::<64>(v["proof"]["c"].as_str().unwrap())),
    };
    let public_inputs = v["publicInputs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| fixed_hex::<32>(p.as_str().unwrap()))
        .collect::<SVec<_>>();
    assert_eq!(public_inputs.len(), 4, "IF-3 public inputs are 4 elements");
    (proof, public_inputs)
}

fn g1_of(env: &Env, arr: &Value) -> Bn254G1Affine {
    let mut bytes = [0u8; 64];
    bytes[..32].copy_from_slice(&dec_to_be32(arr[0].as_str().unwrap()));
    bytes[32..].copy_from_slice(&dec_to_be32(arr[1].as_str().unwrap()));
    Bn254G1Affine::from_array(env, &bytes)
}

fn g2_of(env: &Env, arr: &Value) -> Bn254G2Affine {
    let mut bytes = [0u8; 128];
    for (i, (pair, c)) in [(&arr[0], 1usize), (&arr[0], 0), (&arr[1], 1), (&arr[1], 0)]
        .iter()
        .enumerate()
    {
        bytes[i * 32..(i + 1) * 32].copy_from_slice(&dec_to_be32(pair[*c].as_str().unwrap()));
    }
    Bn254G2Affine::from_array(env, &bytes)
}

fn parse_vk(env: &Env, path: &Path) -> VerificationKey {
    let v: Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("read vkey json")).unwrap();
    assert_eq!(
        v["IC"].as_array().unwrap().len(),
        5,
        "4 public inputs + ic0"
    );
    VerificationKey {
        alpha: g1_of(env, &v["vk_alpha_1"]),
        beta: g2_of(env, &v["vk_beta_2"]),
        gamma: g2_of(env, &v["vk_gamma_2"]),
        delta: g2_of(env, &v["vk_delta_2"]),
        ic: v["IC"]
            .as_array()
            .unwrap()
            .iter()
            .fold(Vec::new(env), |mut acc, g| {
                acc.push_back(g1_of(env, g));
                acc
            }),
    }
}

/// Verification keys matching the exact zkeys used by `prove-cli`.
pub fn verification_keys(env: &Env) -> (VerificationKey, VerificationKey) {
    (
        parse_vk(env, &build_dir().join("ballot_vkey.json")),
        parse_vk(env, &build_dir().join("claim_vkey.json")),
    )
}

/// Real ballot proof for member slot `idx`; Merkle leaves come from the
/// contract's selected members and their registry id_commits, in that order.
#[allow(clippy::too_many_arguments)]
pub fn prove_ballot(
    env: &Env,
    registry_id: &Address,
    case_id: u64,
    case: &CaseView,
    evaluators: &[(Address, u64)],
    idx: usize,
    vote: u32,
    salt: u64,
) -> (Groth16Proof, SVec<[u8; 32]>) {
    let registry = EvaluatorRegistryClient::new(env, registry_id);
    let mut id_commits = SVec::new();
    let mut member_sk = 0u64;
    for i in 0..case.members.len() {
        let operator = case.members.get(i).unwrap();
        let ev = registry.get_evaluator(&operator);
        id_commits.push(be32_to_dec(&ev.id_commit.to_array()));
        if i as usize == idx {
            member_sk = evaluators
                .iter()
                .find(|(op, _)| op == &operator)
                .expect("member must be a registered evaluator")
                .1;
        }
    }
    prove(
        env,
        "ballot",
        json!({
            "caseId": case_id.to_string(),
            "sk": member_sk.to_string(),
            "vote": vote.to_string(),
            "salt": salt.to_string(),
            "idCommits": id_commits,
            "memberIndex": idx.to_string(),
        }),
    )
}

#[allow(dead_code)] // used by the CaseManager real-proof e2e module
pub fn prove_claim(
    env: &Env,
    case_id: u64,
    sk: u64,
    note_secret: u64,
    amount: i128,
) -> (Groth16Proof, SVec<[u8; 32]>) {
    prove(
        env,
        "claim",
        json!({
            "caseId": case_id.to_string(),
            "sk": sk.to_string(),
            "noteSecret": note_secret.to_string(),
            "amount": amount.to_string(),
        }),
    )
}

#[allow(dead_code)] // used by the StellarEscrow integration-test module
pub struct FinalizedPass {
    pub case: CaseView,
    pub nullifiers: SVec<[u8; 32]>,
    pub per_winner_payout: i128,
}

/// Drives an already-opened low-tier case to a real PASS 3-1 outcome:
/// reveal both seeds, bond all selected members, prove/commit/reveal four
/// ballots and finalize. The caller supplies the salts matching its seed
/// commitments (gateway and escrow-opened cases use the same helper).
#[allow(dead_code)] // used by the StellarEscrow integration-test module
#[allow(clippy::too_many_arguments)]
pub fn finalize_pass(
    env: &Env,
    case_manager_id: &Address,
    registry_id: &Address,
    case_id: u64,
    evaluators: &[(Address, u64)],
    buyer_salt: &[u8; 32],
    gateway_salt: &[u8; 32],
    salt_base: u64,
) -> FinalizedPass {
    let cm = CaseManagerClient::new(env, case_manager_id);
    cm.reveal_seed(&case_id, &PARTY_BUYER, &BytesN::from_array(env, buyer_salt));
    cm.reveal_seed(
        &case_id,
        &PARTY_GATEWAY,
        &BytesN::from_array(env, gateway_salt),
    );
    let case = cm.get_case(&case_id);
    assert_eq!(case.members.len(), 4);
    for member in case.members.iter() {
        cm.post_bond(&case_id, &member);
    }
    let case = cm.get_case(&case_id);
    assert_eq!(case.phase, PHASE_COMMITTING);

    let votes = [1u32, 1, 1, 0];
    let mut nullifiers = SVec::new();
    let mut salts = [0u64; 4];
    for (idx, vote) in votes.iter().enumerate() {
        let salt = salt_base + idx as u64;
        salts[idx] = salt;
        let (proof, inputs) = prove_ballot(
            env,
            registry_id,
            case_id,
            &case,
            evaluators,
            idx,
            *vote,
            salt,
        );
        assert_eq!(inputs[1], case.committee_root.to_array());
        cm.commit_ballot(
            &case_id,
            &BytesN::from_array(env, &inputs[2]),
            &BytesN::from_array(env, &inputs[3]),
            &proof,
        );
        nullifiers.push(inputs[2]);
    }
    for (idx, vote) in votes.iter().enumerate() {
        cm.reveal_ballot(
            &case_id,
            &BytesN::from_array(env, &nullifiers[idx]),
            vote,
            &BytesN::from_array(env, &dec_to_be32(&salts[idx].to_string())),
        );
    }
    assert_eq!(cm.finalize(&case_id), 1, "PASS");
    let case = cm.get_case(&case_id);
    assert_eq!((case.outcome, case.approve, case.reject), (1, 3, 1));
    let per_winner_payout = case.bond + case.fee / 3;
    FinalizedPass {
        case,
        nullifiers,
        per_winner_payout,
    }
}

/// Poseidon(sk), used to register evaluators whose secret keys can produce
/// real ballot and claim proofs.
pub fn id_commit(env: &Env, verifier_id: &Address, sk: u64) -> BytesN<32> {
    Groth16VerifierClient::new(env, verifier_id).poseidon_hash(&vec![
        env,
        BytesN::from_array(env, &dec_to_be32(&sk.to_string())),
    ])
}

/// SHA-256 seed commitment helper shared by real-proof drivers.
pub fn sha256(env: &Env, salt: &[u8; 32]) -> BytesN<32> {
    BytesN::from_array(
        env,
        &env.crypto()
            .sha256(&Bytes::from_array(env, salt))
            .to_array(),
    )
}
