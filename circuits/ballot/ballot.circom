pragma circom 2.2.3;

// EvalNet ballot circuit (IF-3, docs/interfaces.md).
//
// Public inputs, in this exact order (snarkjs publicSignals order):
//   [case_id, committee_root, nullifier, vote_commit]
//
// Private inputs: sk, path_elements[4], path_index[4] (bits), vote, salt.
//
// Statements proven:
//   id_commit     = Poseidon(sk)                                  (t=2)
//   MerkleVerify(id_commit, committee_root, path_elements/path_index)  (depth 4)
//   nullifier     = Poseidon(sk, case_id)                         (t=3)
//   vote_commit   = Poseidon(vote, salt, nullifier)               (t=4), vote ∈ {0,1}

include "circomlib/circuits/poseidon.circom";
include "circomlib/circuits/bitify.circom";



// Depth-4 Poseidon binary Merkle tree:
//   node = Poseidon(left, right); empty leaves = 0.
// path_index[i] = 0 means the current node is the LEFT child at level i,
// so the sibling path_elements[i] goes on the right (and vice versa).
template MerkleRoot(depth) {
    signal input leaf;
    signal input path_elements[depth];
    signal input path_index[depth];
    signal output root;

    signal cur[depth + 1];
    signal left[depth];
    signal right[depth];
    signal bCur[depth];
    signal bSib[depth];
    component bit[depth];
    component hash[depth];

    cur[0] <== leaf;
    for (var i = 0; i < depth; i++) {
        bit[i] = Num2Bits(1);
        bit[i].in <== path_index[i];

        // bCur = b*cur, bSib = b*sibling, then
        //   left  = cur + bSib - bCur  (b=0 -> cur, b=1 -> sibling)
        //   right = sib + bCur - bSib  (b=0 -> sibling, b=1 -> cur)
        bCur[i] <== bit[i].out[0] * cur[i];
        bSib[i] <== bit[i].out[0] * path_elements[i];
        left[i] <== cur[i] + bSib[i] - bCur[i];
        right[i] <== path_elements[i] + bCur[i] - bSib[i];

        hash[i] = Poseidon(2);
        hash[i].inputs[0] <== left[i];
        hash[i].inputs[1] <== right[i];
        cur[i + 1] <== hash[i].out;
    }
    root <== cur[depth];
}

template Ballot() {
    // ----- public (IF-3 order) -----
    signal input case_id;        // u64 as field element
    signal input committee_root; // Poseidon Merkle root over members' id_commit
    signal input nullifier;
    signal input vote_commit;

    // ----- private -----
    signal input sk;
    signal input path_elements[4];
    signal input path_index[4];
    signal input vote;           // boolean
    signal input salt;

    // vote is a boolean
    component voteBit = Num2Bits(1);
    voteBit.in <== vote;

    // id_commit = Poseidon(sk)
    component idc = Poseidon(1);
    idc.inputs[0] <== sk;

    // membership: id_commit is a leaf of the depth-4 committee tree
    component mtp = MerkleRoot(4);
    mtp.leaf <== idc.out;
    for (var i = 0; i < 4; i++) {
        mtp.path_elements[i] <== path_elements[i];
        mtp.path_index[i] <== path_index[i];
    }
    mtp.root === committee_root;

    // nullifier = Poseidon(sk, case_id)
    component nul = Poseidon(2);
    nul.inputs[0] <== sk;
    nul.inputs[1] <== case_id;
    nul.out === nullifier;

    // vote_commit = Poseidon(vote, salt, nullifier)
    component vc = Poseidon(3);
    vc.inputs[0] <== vote;
    vc.inputs[1] <== salt;
    vc.inputs[2] <== nullifier;
    vc.out === vote_commit;
}

component main {public [case_id, committee_root, nullifier, vote_commit]} = Ballot();
