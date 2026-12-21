pragma circom 2.2.3;

// EvalNet claim circuit (IF-3, docs/interfaces.md).
//
// Public inputs, in this exact order (snarkjs publicSignals order):
//   [case_id, nullifier, note_commit, amount]
//
// Private inputs: sk, note_secret.
//
// Statements proven:
//   nullifier   = Poseidon(sk, case_id)                     (t=2)
//   note_commit = Poseidon(note_secret, amount, nullifier)  (t=3)
//   amount < 2^128                                          (Num2Bits(128))
//
// The winner check (nullifier's revealed vote == outcome) is on-chain in
// CaseManager; the proof only shows knowledge of sk for the note, so a
// relayer cannot redirect the payout (IF-3). `amount` is public: the
// contract passes the case's per_winner_payout and checks it against the
// proof. `case_id` is a u64 as a field element (same convention as ballot;
// the on-chain canonical check bounds it to < r, CaseManager uses u64).

include "circomlib/circuits/poseidon.circom";
include "circomlib/circuits/bitify.circom";

template Claim() {
    // ----- public (IF-3 order) -----
    signal input case_id;     // u64 as field element
    signal input nullifier;
    signal input note_commit;
    signal input amount;      // per-winner payout, must be < 2^128

    // ----- private -----
    signal input sk;
    signal input note_secret;

    // amount fits 128 bits (range check; also enforces amount >= 0)
    component amountBits = Num2Bits(128);
    amountBits.in <== amount;

    // nullifier = Poseidon(sk, case_id)
    component nul = Poseidon(2);
    nul.inputs[0] <== sk;
    nul.inputs[1] <== case_id;
    nul.out === nullifier;

    // note_commit = Poseidon(note_secret, amount, nullifier)
    component nc = Poseidon(3);
    nc.inputs[0] <== note_secret;
    nc.inputs[1] <== amount;
    nc.inputs[2] <== nullifier;
    nc.out === note_commit;
}

component main {public [case_id, nullifier, note_commit, amount]} = Claim();
