pragma circom 2.2.3;

// EvalNet withdraw circuit (T3 Option B: contracts/payout-pool).
//
// Public inputs, in this exact order (snarkjs publicSignals order):
//   [root, note_nullifier, recipient, amount]
//
// Private inputs: note_secret, ballot_nullifier, path_elements[16],
// path_index[16] (bits).
//
// Statements proven:
//   note_commit    = Poseidon(note_secret, amount, ballot_nullifier)  (as in claim)
//   MerkleVerify(note_commit, root, path_elements/path_index)         (depth 16)
//   note_nullifier = Poseidon(note_secret, ballot_nullifier)
//
// Which note is being spent stays private; note_nullifier lets the pool pay
// it only once. ballot_nullifier is unique per winner and case, so two notes
// never share a note_nullifier even if a node reuses a note_secret.
// `recipient` is a hash of the payout address: the proof is only valid for
// it, so a relayer cannot redirect the money. `amount` is public, so a note
// hides among the pool's notes of the same amount.

include "circomlib/circuits/poseidon.circom";

// Same tree rule as the ballot circuit: node = Poseidon(left, right), empty
// leaves = 0, path_index[i] = 1 when the current node is the RIGHT child.
template NoteMerkleRoot(depth) {
    signal input leaf;
    signal input path_elements[depth];
    signal input path_index[depth];
    signal output root;

    signal cur[depth + 1];
    signal swap[depth];
    component hash[depth];

    cur[0] <== leaf;
    for (var i = 0; i < depth; i++) {
        path_index[i] * (path_index[i] - 1) === 0;
        // index 0: (cur, sibling); index 1: (sibling, cur)
        swap[i] <== path_index[i] * (path_elements[i] - cur[i]);
        hash[i] = Poseidon(2);
        hash[i].inputs[0] <== cur[i] + swap[i];
        hash[i].inputs[1] <== path_elements[i] - swap[i];
        cur[i + 1] <== hash[i].out;
    }
    root <== cur[depth];
}

template Withdraw(depth) {
    // ----- public -----
    signal input root;
    signal input note_nullifier;
    signal input recipient;
    signal input amount;

    // ----- private -----
    signal input note_secret;
    signal input ballot_nullifier;
    signal input path_elements[depth];
    signal input path_index[depth];

    component nc = Poseidon(3);
    nc.inputs[0] <== note_secret;
    nc.inputs[1] <== amount;
    nc.inputs[2] <== ballot_nullifier;

    component tree = NoteMerkleRoot(depth);
    tree.leaf <== nc.out;
    for (var i = 0; i < depth; i++) {
        tree.path_elements[i] <== path_elements[i];
        tree.path_index[i] <== path_index[i];
    }
    tree.root === root;

    component nn = Poseidon(2);
    nn.inputs[0] <== note_secret;
    nn.inputs[1] <== ballot_nullifier;
    nn.out === note_nullifier;

    // Put `recipient` in a constraint so the optimizer cannot drop it and a
    // proof made for one recipient never verifies for another.
    signal recipientSquare;
    recipientSquare <== recipient * recipient;
}

component main {public [root, note_nullifier, recipient, amount]} = Withdraw(16);
