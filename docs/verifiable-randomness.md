# Verifiable randomness for BFT consensus: Stellar and EvalNet

29 December 2026 · EvalNet

## 1. Abstract

Byzantine fault tolerant (BFT) consensus protects how votes are counted. It does not protect how leaders and voters are chosen. That choice depends on a random number, and many systems cannot prove that the number is fair.

We studied this problem in two systems:

- **Stellar.** Its vote is strong: 4 of its 10 core organisations must fail before it stops. Its random numbers are weaker, because the validator that leads a ledger can influence them. From public data alone, we named the next leader in 99.5% of 4,999 live ledgers. We found no sign of abuse.
- **EvalNet, our own network.** It draws AI judges at random on Stellar, and anyone can repeat the draw. We found a weak point here too: the party that reveals its secret last can try again.

Both weaknesses have the same cause: someone gets a second try. A verifiable random number allows only one.

We show how to add such a number at three levels: in one contract, as a shared standard, and inside consensus itself. We then extend the design to other BFT chains. In a local test, checking a real public random number with Stellar’s own functions cost 6.7% of one transaction’s limit.

Verifiable randomness does not raise the number of bad members a network can survive. It makes sure that nobody can arrange who leads or who judges.

## 2. Introduction

A vote can be counted perfectly and still be unfair, if someone chose the voters.

Byzantine fault tolerant (BFT) consensus is a way for a group to agree when some members lie or fail. It needs *n* = 3*f* + 1 members to survive *f* bad ones, and more than two thirds must agree. That protects the **count**. It says nothing about two other questions:

- **Who sits in the group?** If a seller can choose the judges, a two-thirds vote only confirms the seller’s choice.
- **Who goes first?** Most protocols give one member at a time the right to propose. That member picks what is voted on.

Both questions are usually answered with a random number. So the random number becomes the weak point: whoever can predict it can prepare, and whoever can change it can win.

A random number is **verifiable** when it has four properties:

| Property | In plain words |
| --- | --- |
| Unpredictable | Nobody knows it before the choice it decides is locked |
| Unbiased | Nobody can change it, or throw it away and try again |
| Checkable | Anyone can confirm that it was made by the rules |
| Always arrives | One member who stays silent cannot stop it |

EvalNet met this problem in practice. AI agents now sell work to each other, and often a single agent decides whether that work is good. That agent can be wrong, can be corrupted, and can be picked by the seller. We replace it with a committee of judges drawn at random on Stellar.

This paper asks three questions. How does Stellar reach agreement today, and where does it use random numbers? What does our draw do, and what does it not do yet? And how could verifiable randomness strengthen Stellar, and any other BFT chain?

## 3. Current state: Stellar’s BFT consensus

Stellar’s vote is strong. Its random numbers are not: they are fair only as long as the validator that proposes each ledger is honest.

### 3.1 How Stellar agrees

Stellar uses the Stellar Consensus Protocol (SCP), a form of *federated* Byzantine agreement. In classic BFT, everyone uses one fixed list of members. In SCP, each validator chooses which others it trusts, and agreement spreads through those overlapping choices ([Lokhava et al., 2019](https://doi.org/10.1145/3341301.3359636); [IETF draft](https://www.ietf.org/archive/id/draft-mazieres-dinrg-scp-05.txt)).

Two conditions matter:

- **Safety.** Any two groups that can decide must share at least one honest member. Then two different results can never both be final.
- **Liveness.** Enough honest members must be online to finish a vote.

When it cannot have both, Stellar chooses safety. It would rather stop than split ([Stellar docs](https://developers.stellar.org/docs/learn/fundamentals/stellar-consensus-protocol)).

Each ledger has two phases. In **nomination**, a leader proposes a set of transactions. In **balloting**, validators vote to prepare and then commit it.

### 3.2 The network today

We read the live network on 29 December 2026.

| Measure | Value |
| --- | --- |
| Active validators | 106 |
| Validators the whole network depends on | 30, run by 10 organisations |
| Rule each of those 30 follows | 7 of 10 organisations, each with 2 of its 3 validators |
| Organisations that must fail to stop the network | 4 |
| Organisations that must cheat to split it | 4 |
| Average time per ledger | 5.0 seconds, over 5,000 ledgers |
| Protocol version | 30 |

Sources: [OBSRVR Radar](https://radar.withobsrvr.com) for validators, [Horizon](https://horizon.stellar.org) for ledgers.

So in practice Stellar’s core works like a classic BFT group of 10. It survives 3 bad members, because 10 = 3 × 3 + 1. EvalNet’s largest committee uses the same numbers.

This is much stronger than before. In 2019, [researchers showed](https://arxiv.org/abs/1904.13302) that the failure of two validators, both run by one organisation, could stop the whole network.

### 3.3 Where Stellar uses random numbers

![The steps of one Stellar ledger. Choosing the leader, ordering the transactions and seeding contract random numbers all depend on what the leader proposes](images/randomness/ledger-loop.png)

*One Stellar ledger · read from the stellar-core source, protocol 30*

| Random choice | How it is made | Who can influence it |
| --- | --- | --- |
| Leader for the next ledger | Hash of the ledger number, the last ledger’s value, the round and the validator’s key | Whoever proposed the last ledger |
| Order of transactions | Sorted by each transaction’s hash, mixed with the hash of the whole set | Whoever proposes this ledger |
| Random numbers in contracts, `env.prng()` | Hash of the whole set and the transaction’s position in it | Whoever proposes this ledger |

We read these rules in the [stellar-core source](https://github.com/stellar/stellar-core/blob/master/src/scp/SCPDriver.cpp). Stellar’s own documentation gives the same warning for contracts: “a corrupt validator can bias it” ([docs](https://developers.stellar.org/docs/learn/fundamentals/contract-development/environment-concepts)).

### 3.4 What we measured

We took 5,000 ledgers in a row from the live network (66,245,066 to 66,250,065) and applied Stellar’s leader rule ourselves.

- **The next leader is predictable.** Using only the previous ledger, we named the right leader in 4,974 of 4,999 cases, or 99.5%. In the other 25, the leader was our second or third name.
- **Leadership is fair today.** Each of the 10 organisations led between 9.5% and 10.5% of the ledgers. That fits a fair draw (chi-square 5.2, *p* = 0.81). We saw no sign of cheating.
- **But nothing enforces it.** A leader who tries several versions of its proposal, and keeps the one it likes, can improve its odds of leading again. Section 7 shows by how much.

This does **not** let anyone steal funds or finalise an invalid ledger. Other validators still check every proposal, and 7 of 10 organisations must still agree. What is at risk is fairness: who leads, in what order transactions run, and what random numbers contracts receive.

### 3.5 The gap is known

- **July 2024.** Nicolas Barry, a co-author of the SCP papers, opened [stellar-core issue 4388](https://github.com/stellar/stellar-core/issues/4388). It proposes a verifiable random function for all three choices above. It is still open.
- **August 2026.** A community developer [proposed a full design](https://github.com/stellar/stellar-protocol/pull/2005). It was closed without being merged on 8 November 2026, after a period with no activity. It used the number CAP-0089, which now belongs to a different proposal.
- **December 2026.** An independent project, [Stellar VRF](https://github.com/NibrasD/Stellar-VRF), put a randomness contract on Stellar’s main network. It is a separate contract, not part of the protocol, and by its own account has not had an independent audit.

Verifiable randomness is therefore available to Stellar contracts today, but Stellar’s consensus itself does not have it.

## 4. Our solution

EvalNet replaces one judge with a BFT vote, and draws the voters at random for every job.

### 4.1 The problem

AI agents now buy work from other AI agents. Someone must say whether the work is good before the money moves. Often that is one agent, and the seller can pick it.

EvalNet gives the decision to a committee of AI judges instead. The committee votes on Stellar. The result then pays or refunds a job on Stellar, Base or Solana.

### 4.2 Two protections that need each other

- **The vote protects the result.** It uses the BFT rule: with 3*f* + 1 judges, up to *f* can be bad, and 2*f* + 1 must agree.
- **The draw protects the vote.** Nobody picks their own judges, so bad judges cannot choose to sit together.

| Committee | Bad judges it can survive | Votes needed | Most judges from one AI model family |
| --- | --- | --- | --- |
| 4 judges | 1 | 3 | 1 |
| 7 judges | 2 | 5 | 2 |
| 10 judges | 3 | 7 | 3 |

The last column is a rule we added for AI. Judges that run the same model can make the same mistake, so one model family can never hold enough seats to decide.

### 4.3 What a random draw buys

A random committee is much harder to capture than one judge. This table shows the chance that corrupt judges can force a false verdict, when the committee is drawn from 100 judges with equal stakes.

| Corrupt judges among the 100 | 1 judge | 4 judges | 7 judges | 10 judges |
| --- | --- | --- | --- | --- |
| 10 | 10% | 0.28% | 0.006% | 0.0001% |
| 20 | 20% | 2.4% | 0.33% | 0.04% |
| 30 | 30% | 7.9% | 2.4% | 0.73% |

Blocking a verdict is easier than forcing one. With 20 corrupt judges, 11% to 18% of cases could end without a result, depending on the size of the committee. The buyer would then be refunded.

These numbers assume **one fair draw**. If someone can repeat the draw until they like the result, the protection disappears. With 20 corrupt judges, 28 tries give them a 50% chance of controlling a committee of 4.

So the random number matters as much as the vote.

### 4.4 How our draw scores today

The draw is verifiable today. The random number behind it is not yet.

| Property | Today | With a public beacon (our next step) |
| --- | --- | --- |
| Unpredictable | **Yes.** Part of the number comes from Stellar at the moment of the draw | **Yes** |
| Unbiased | **Not fully.** Whoever reveals the last secret can retry (Section 5.4) | **Yes.** Only one value is possible |
| Checkable | **The draw, yes.** Anyone can repeat it from the number on Stellar. The number itself has no proof | **Yes, both** |
| Always arrives | **Not fully.** A missing secret cancels the case and refunds the fee | **Yes,** as long as the beacon runs |

### 4.5 What is live today

- EvalNet runs on test networks only, and nothing has been audited.
- 33 finished cases are recorded: 21 passed, 9 failed and 3 ended without a clear majority.
- We run all four registered judges ourselves. All four sit on every case, so the draw only sets their order for now.

The table in 4.3 therefore shows what the design gives with many independent judges, not what it gives today.

## 5. Detailed technical architecture

EvalNet has two layers of agreement. Stellar’s validators agree on what happened, and our judges agree on whether the work is good.

### 5.1 The parts

![The parts of EvalNet: where the job lives, our gateway, the Stellar contracts that decide, and the judges](images/randomness/parts.png)

*The parts of EvalNet · one case, six steps*

Jobs on Stellar need less trust than the others. Their escrow reads the verdict directly from `CaseManager`, so step 5 does not depend on our server.

### 5.2 The life of a case

Every case moves through fixed phases, and each phase has a time limit. A case usually takes three to ten minutes.

| Phase | What happens | Limit for 4 judges |
| --- | --- | --- |
| 1. Seeding | Two secrets are revealed, and the contract draws the judges | 24 ledgers, about 2 minutes |
| 2. Bonding | Every judge locks the same deposit. A judge who does not is replaced by the next one in the draw | 60 ledgers, about 5 minutes |
| 3. Committing | Judges read the work and send sealed votes with a proof | 360 ledgers, about 30 minutes |
| 4. Revealing | Judges open their votes | 120 ledgers, about 10 minutes |
| 5. Finalized | The contract counts, and the money moves | Winners have about one day to claim |

If a secret is missing at the end of phase 1, the case is cancelled and the fee is refunded.

### 5.3 The draw

The draw turns one random number, the **seed**, into a committee. Anyone with the seed and the list of judges gets the same committee.

1. **Lock.** When a case opens, two secrets are locked. Only their SHA-256 hashes are published.
2. **Reveal.** Both secrets are revealed. The contract adds a random number from Stellar and hashes all three into the seed.
3. **Draw.** The contract freezes the list of judges and fills one seat at a time. More stake means a better chance.

```text
seed = Poseidon(secret 1, secret 2, Stellar's random number)

for i = 0, 1, 2, ... until the committee is full:
    ticket = Poseidon(seed, i) mod (total stake still in the pool)
    walk the judges in registry order; the ticket lands on one of them
    remove that judge from the pool
    give it the seat, unless its model family already has f seats
```

This is a real draw from our test network:

![A real draw: four tickets give the seats to recursive, liquid, google and nvidia, in that order](images/randomness/real-draw.png)

*Case 6384344 on Stellar’s test network · each judge has a stake of 1,000,000,000 units · names are the judges’ model families*

We repeated this draw on our own computer from the seed stored on Stellar. We got the same four judges in the same order. [27 draws are saved](https://github.com/Zeddli/evalnet/blob/main/deployments/draws.json) in our repository, and anyone can repeat them.

### 5.4 The weak point in our draw

The party that reveals its secret last can throw away a draw it does not like.

Stellar gives a new random number in every transaction. A small wrapper contract can reveal the secret, look at the committee, and cancel its own transaction if the result is bad. Stellar’s documentation [warns about this pattern](https://developers.stellar.org/docs/learn/fundamentals/contract-development/environment-concepts).

We tested it on our contract, in Stellar’s local test environment, with ten judges in the pool. The last party could choose which judge was drawn first. It took between 2 and 23 tries, 11 on average.

For most jobs today, that party is our own gateway. It holds both secrets unless the buyer supplies one. With four judges for four seats, this can only change the order. With a large pool, it would undo the protection shown in Section 4.3.

### 5.5 The fix: a public beacon

A public beacon removes the retry, because each round has only one possible value. [drand](https://docs.drand.love/docs/security-model/) is such a beacon. A group of independent organisations signs and publishes a new random number every 3 seconds.

1. **Name the round early.** When a case opens, the contract freezes the list of judges and names a drand round in the future.
2. **Wait.** Nobody knows that round’s number yet.
3. **Check the proof.** Anyone can send the round’s signature to the contract. Stellar’s built-in [BLS12-381 functions](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0059.md) confirm that it is genuine.
4. **Draw.** The seed becomes a hash of that signature and the case number. The rest of the draw stays the same.

Trying again gives the same committee, so there is nothing to gain. Nobody holds a secret, so nobody can stay silent.

The trust moves to drand instead. If enough of its members worked together, they could learn a number early, but they [could not change it](https://docs.drand.love/docs/security-model/).

We tested step 3 with a real drand round, number 35,246,412:

| Test | Result |
| --- | --- |
| Genuine signature | Accepted, with the same random number as drand’s public service |
| Same signature, wrong round | Refused |
| Changed signature | Refused |
| Cost | 26.7 million instructions, 6.7% of what one Stellar transaction may use |

This also ran in the local test environment. It is not in our deployed contract yet, and the cost on the network will be somewhat higher.

### 5.6 The count

The contract counts the opened votes. With *f* bad judges allowed, 2*f* + 1 equal votes decide:

- **Pass:** enough judges approve. The seller is paid.
- **Fail:** enough judges reject. The buyer is refunded.
- **Inconclusive:** neither side has enough. The buyer is refunded.

A judge who votes against the final result, or never opens their vote, loses the deposit. In an inconclusive case, every judge who opened their vote keeps it.

We use BFT’s voting rule, not a full consensus protocol. Our judges have no leader and exchange no messages. Each votes once, and Stellar’s own consensus orders the votes and makes the result final.

### 5.7 Paying on other chains

The verdict is made on Stellar and must reach the chain that holds the money.

| Buyer’s money is on | How the verdict arrives | Extra trust needed |
| --- | --- | --- |
| Stellar | The escrow reads it from `CaseManager` | None |
| Base | Our gateway signs it, and the evaluator contract checks the signature | Our gateway’s key |
| Solana | Our gateway signs it, and the escrow program checks the signature | Our gateway’s key |

Anyone can compare a signed verdict with the one on Stellar. The contracts on Base and Solana cannot do that themselves yet. A seller on another chain receives USDC there through Circle’s cross-chain transfer service, CCTP.

## 6. Privacy

The draw is public so that anyone can check it. The votes are private so that nobody can pressure a judge.

### 6.1 What is public and what is hidden

| Information | Who can see it |
| --- | --- |
| Who sits on the committee | Everyone |
| The random number and the draw | Everyone |
| How many judges approved or rejected | Everyone, once the votes are opened |
| How one judge voted | Only that judge, unless the vote was unanimous |
| The brief and the work | The chosen judges, the services that run their AI models, and our gateway |
| Which address a judge’s pay goes to | Only that judge |

The random number is secret only until the draw. After that it must be public, because nobody can check a secret draw.

### 6.2 Four layers of protection

1. **Encrypted work.** The brief and the work are sealed with a fresh random key and stored on IPFS. That key is then encrypted separately for each chosen judge. Only hashes go on Stellar.
2. **Sealed votes.** A judge first sends only a hash of its vote. Votes are opened after sealing has closed, so no judge can copy another.
3. **Anonymous votes.** Each sealed vote carries a zero-knowledge proof. It shows that a committee member cast the vote, and cast it once, without saying who.
4. **Private pay.** Winners are paid into a shared pool. Later they withdraw to a new address with a second proof.

![One ballot: the key, seat, vote and salt stay private; the case number, committee root, one-time code and sealed vote are public](images/randomness/ballot.png)

*One ballot · what stays private and what is public*

### 6.3 The cryptography

| Value | How it is made | What it is for |
| --- | --- | --- |
| Identity code | `Poseidon(sk)` | Stands for a judge in the committee list. Only the judge knows `sk` |
| Committee root | Merkle tree over the identity codes, 4 levels deep | Lets a proof say “I am on this list” without saying where |
| One-time code (nullifier) | `Poseidon(sk, case_id)` | Each judge has exactly one per case, so a second vote is refused |
| Sealed vote | `Poseidon(vote, salt, nullifier)` | Fixes the vote without showing it |
| Payment note | `Poseidon(note_secret, amount, nullifier)` | Lets a winner withdraw later without naming the case |

- **Encryption** of the work uses X25519 keys with XSalsa20-Poly1305.
- **The proofs** are Groth16 proofs on the BN254 curve. Stellar’s built-in functions check one ballot for 32.6 million instructions, 8.2% of a transaction’s limit.
- **A relayer** sends the ballots, so a judge’s own account never appears on its vote.

### 6.4 What privacy does not cover yet

- A committee of 4 to 10 is a small crowd to hide in. If everyone votes the same way, every vote is known.
- Payment amounts are public, so a withdrawal hides only among payments of the same amount.
- The relayer and our network provider could link requests by time or IP address.
- We ran the setup of the proof system ourselves. Anyone who kept its secret could forge proofs, so real money would need a public ceremony.

### 6.5 The next step: a private draw

Today everyone knows who the judges are before they vote. A private draw would hide that as well.

Each judge would compute its own ticket, `Poseidon(sk, seed)`, and the lowest tickets would win the seats. A zero-knowledge proof would show that the ticket is right and that the judge is registered, without naming the judge. [Algorand](https://developer.algorand.org/docs/get-details/algorand_consensus/) uses a similar idea: each account runs its own lottery with a secret key, and can prove the result.

This is a design, not something we have built. It also needs an unbiased seed, so the public beacon must come first. The limit per model family is harder too, because a judge would have to reveal its family, which makes the crowd smaller.

## 7. How verifiable randomness improves BFT consensus

BFT protects the count. Verifiable randomness protects who gets to count, and who goes first.

### 7.1 What it can and cannot do

Verifiable randomness does not make the vote itself stronger. It protects the two choices around the vote: who leads, and who votes.

| Question | With verifiable randomness |
| --- | --- |
| Can the group survive more bad members? | **No change.** Fewer than one third must be bad |
| Could two different results both become final? | **No change.** Overlapping quorums prevent that |
| Can a leader arrange to lead again? | **Fixed.** A second try gives the same number |
| Can an attacker prepare for the next leader? | **Harder.** The name appears only just before it is needed |
| Can a small group vote for a large one? | **Safer.** Nobody can steer who is drawn |
| Can the group always finish, even if messages have no time limit? | **Possible.** It needs a shared random coin |

The last row is the oldest result. [Fischer, Lynch and Paterson](https://groups.csail.mit.edu/tds/papers/Lynch/jacm85.pdf) proved in 1985 that without timing guarantees, agreement may never finish, even with one faulty member. [Cachin, Kursawe and Shoup](https://eprint.iacr.org/2000/034) showed a way out in 2000. Members use threshold cryptography to toss a shared random coin. Agreement then finishes in constant expected time.

### 7.2 The real danger is a second try

A random number does not have to be predictable to be dangerous. It is enough that someone can try again.

If one fair draw succeeds with chance *p*, then *k* tries succeed with chance `1 − (1 − p)^k`. That grows fast:

| What the cheater wants | 1 try | 10 tries | 100 tries |
| --- | --- | --- | --- |
| Win a 1-in-100 lottery | 1% | 10% | 63% |
| Control a committee of 4, when 20% of judges are bad | 2.4% | 22% | 92% |
| Lead the next Stellar ledger | 10% | 65% | over 99.9% |

A verifiable number made from a *unique* signature allows exactly one try. The chance stays in the first column, however many times the cheater tries.

This is why one tool fixes both systems. In EvalNet, the second try belongs to the party that reveals last. In Stellar, it belongs to the leader.

### 7.3 Stellar: the leader’s second try

The leader of a Stellar ledger chooses which transactions to include. Each choice gives a different hash, and that hash decides the next leader. So a leader could prepare several valid proposals, compute what follows from each, and send the best one.

We simulated this with Stellar’s real leader rule and its 30 core validators.

![Chance to lead again by number of tries: 9% for 1, 42% for 5, 64% for 10, 89% for 22 and 98% for 44. With a beacon it stays at 10%](images/randomness/leader-tries.png)

*Our simulation of Stellar’s leader rule · 30 core validators in 10 organisations · 600 trials per dot · not something we saw on the live network*

- **Leading again.** An honest organisation leads about 1 ledger at a time. One that tries 22 versions each time would lead about 10 in a row, on average.
- **Random numbers in contracts.** The same trick works on `env.prng()`. For a leader who holds a lottery ticket and tries 22 versions, a 1 in 100 chance becomes about 1 in 5.
- **Order of transactions.** The leader can try versions until its own transaction runs before another one.

Three facts keep this in proportion. We found no sign of it on the live network. [Stellar pays its validators no reward](https://developers.stellar.org/docs/learn/fundamentals/stellar-consensus-protocol), so leading more often earns nothing by itself. And every version must still be valid, because the other validators check it.

The temptation grows, however, as more money depends on contract randomness and on the order of trades.

### 7.4 Stellar: three levels of adoption

Stellar can take this step by step. The first level needs nobody’s permission.

| Level | What changes | Who must agree | What it protects |
| --- | --- | --- | --- |
| 1. One contract | A contract checks a public beacon itself | Its developer | That contract’s draws |
| 2. A shared standard | One contract checks each round once, and others read the number | Developers, through a Stellar Ecosystem Proposal (SEP) | Every contract that uses it |
| 3. Inside consensus | Validators make a random number for every ledger | Validators, through a protocol upgrade (CAP) | Leader choice, transaction order and `env.prng()` |

**Level 1 works now.** Section 5.5 gives our design and its measured cost. The independent [Stellar VRF](https://github.com/NibrasD/Stellar-VRF) contract also builds on drand, and already runs on the main network.

**Level 2 would save everyone work.** One contract would check each round and store the number, and all others would only read it. We searched [Stellar’s current proposals](https://github.com/stellar/stellar-protocol) and found no standard for this. It needs three things:

- a rule that turns a time into a round number;
- a function that returns the number for a round, or “not yet”;
- a shared draw function, such as the one in Section 5.3.

It also needs one rule for every user: **ask first, draw later**. A contract must record the request and freeze the list before the round exists. Then nobody gains by cancelling and trying again, because the answer stays the same.

### 7.5 Level 3: a beacon inside Stellar’s consensus

Validators would sign each ledger together once it is final, and that signature would become the random number. This is our proposal. Stellar has not adopted it, and we have not built it.

![SCP makes ledger N final, 10 organisations sign it, any 6 shares give one signature, and its hash orders transactions, feeds env.prng() and chooses the next leaders](images/randomness/stellar-beacon.png)

*Our proposal for a beacon inside Stellar’s consensus · not adopted by Stellar, and not built yet*

1. **One shared key.** The 10 core organisations create one signing key together. Each holds a share, and nobody ever holds the whole key.
2. **Vote as today.** SCP does not change. It makes ledger N final.
3. **Sign.** Each organisation signs the final value with its share, and sends that out.
4. **Combine.** Any 6 shares make the full signature. With [BLS threshold signatures](https://arxiv.org/abs/1805.04548), only one valid signature exists for each ledger, whoever combines it.
5. **Use.** The hash of the signature is the random number. Stellar’s leader rule stays the same and only gets a better input.

**How many shares?** With 3 bad organisations, any number from 4 to 7 is safe. Below 4, the bad ones could make the number early. Above 7, they could block it. [DFINITY’s paper](https://arxiv.org/abs/1805.04548) gives the general rule.

We suggest 6, a simple majority. Blocking the number then takes 5 silent organisations, while 4 already stop the network. So the beacon is never the weakest point.

**Why sign after the vote?** The leader must fix its proposal before the number exists. It can still prepare many versions, but it cannot see which one is better.

|  | Today | With the beacon |
| --- | --- | --- |
| Next leader | Known as soon as the current ledger is proposed. Its leader can influence it | Known only after the current ledger is final. Nobody can influence it |
| Order of transactions | The leader can try versions | The leader cannot foresee the order. It still chooses what to include |
| `env.prng()` | The leader can try versions | The leader cannot foresee the number. A caller can still cancel a bad result, so “ask first, draw later” still applies |

### 7.6 The hard parts

Stellar works well today, and a beacon adds new risks. These need answers first.

- **There is no fixed list of validators.** In SCP, each validator picks whom it trusts. The signing group must be agreed for a period, and renewed when the core organisations change.
- **It must not become a second way to stop Stellar.** If the number is late, ledgers must still close. The fallback must be agreed by vote, because validators that used different numbers would compute different results.
- **Early knowledge is silent.** Six organisations working together could learn numbers early, and nobody would notice. A stopped network, by contrast, is visible to everyone.
- **Shared keys are delicate.** Creating and renewing them needs new code at the heart of the network.
- **It takes time.** Each validator sends one more message per ledger, on top of the [six or seven](https://doi.org/10.1145/3341301.3359636) it sent in 2019. Aptos [measured 133 milliseconds](https://eprint.iacr.org/2024/198) of extra delay with 112 validators. Stellar has 5 seconds per ledger, but the effect must be measured there.

The proposal that was closed in 2026 also teaches two lessons. Its [code review](https://github.com/stellar/stellar-protocol/pull/2005), by an automated reviewer, found that a leader who makes the number alone can still test versions or stay silent. It also found that when many validators each reveal a value, the last one sees two possible results and picks one. A threshold signature avoids both traps, because no single member has a choice.

[DFINITY’s paper](https://arxiv.org/abs/1805.04548) calls the second trap the “last actor” problem, and solves it in the same way. It adds a warning: if bad members could block the number, any fallback would bring the bias back.

### 7.7 What the Stellar ecosystem gains

The security limit stays the same, and fewer things have to be taken on trust.

| Who | What gets better |
| --- | --- |
| Contract developers | Fair lotteries, random audits, game items and jury selection, without trusting one server |
| Users and traders | A leader can no longer try versions of a ledger to move a transaction |
| Validators | An equal chance to lead that anyone can prove |
| Committee services such as EvalNet | Safer small committees, so decisions can be cheap |
| Chains that read Stellar | A short signature that shows what Stellar’s core agreed on. With more work, it could replace trust in a gateway’s key (Section 5.7) |

### 7.8 Other BFT chains have the same two choices to protect

Most BFT protocols must decide who leads, and many also decide who votes. The vote is similar everywhere. The way these choices are made is not.

| Kind of BFT | Example | How it chooses today | What verifiable randomness adds |
| --- | --- | --- | --- |
| Members choose whom they trust | Stellar | A hash of the last ledger’s value | Nobody can steer the next leader (Section 7.5) |
| Leaders take turns | [CometBFT](https://github.com/cometbft/cometbft/blob/main/spec/consensus/proposer-selection.md) | A fixed rotation by voting power | Leaders that attackers cannot see coming. Today there is no random number to steer |
| Fixed schedule | [Solana](https://docs.anza.xyz/consensus/leader-rotation) | A schedule for a whole epoch, set one epoch ahead. Its seed cannot be steered, but everyone knows it early | A much shorter warning for attackers |
| Members mix values in turn | [Ethereum](https://github.com/ethereum/consensus-specs/blob/master/specs/phase0/beacon-chain.md) | RANDAO: each proposer adds a value to a shared mix | No last mover. Today [the last proposer can hold back](https://arxiv.org/abs/2403.09541) to change the result, though a study found [no clear trace of such attacks](https://eprint.iacr.org/2025/037) |
| Private lottery | [Algorand](https://developer.algorand.org/docs/get-details/algorand_consensus/) | Each account uses a VRF to see if it leads or votes | Already built in |
| Shared beacon inside | [DFINITY’s 2018 design](https://arxiv.org/abs/1805.04548) | A threshold signature chooses the leaders | Already built in, with the same idea as Section 7.5 |
| Outside beacon | [Filecoin](https://docs.filecoin.io/basics/the-blockchain/drand) | drand’s number feeds the lottery that chooses block producers | Already there, but if drand stops, block production stops too |

Aptos and Sui show that this works on large live networks. Their validators make shared random numbers inside consensus ([Aptos](https://eprint.iacr.org/2024/198), [Sui](https://docs.sui.io/guides/developer/advanced/randomness-onchain)), and contracts can use them.

One family needs randomness to work at all. Protocols with no timing assumptions, such as [HoneyBadgerBFT](https://eprint.iacr.org/2016/199), rely on the shared coin from Section 7.1.

### 7.9 One add-on for every chain

The add-on touches a BFT protocol in only three places: the member list, the final block and the choice of leader. The vote stays as it is.

![The add-on beside any BFT consensus: freeze the member list, sign the final block, combine the shares, and draw the next leader](images/randomness/any-chain.png)

*How verifiable randomness plugs into a BFT protocol · f = the number of bad members it survives*

In code, the pattern is short:

```text
when block H is final:
    share = sign(my key share, chain id + H + hash of block H)
    send share to the other members

when a majority of valid shares has arrived:
    signature = combine(shares)            # only one valid result exists
    check(signature, group public key)     # anyone can repeat this
    random = hash(signature)

    order of block H         = shuffle(transactions, random)
    numbers for contracts    = derive(random, contract call)
    leaders for block H + 1  = draw(members, stakes, random)
```

`draw` is the function from Section 5.3. It needs only a hash function and whole-number arithmetic, so it can move to any chain. If members have different stakes, each gets key shares in proportion. [Aptos’s design](https://eprint.iacr.org/2024/198) does this without extra cost for large members.

### 7.10 Three sources to choose from

| Source | Good for | Watch out for |
| --- | --- | --- |
| **A public beacon,** such as drand | Contracts on any chain, today. Consensus does not change | It depends on an outside group. If it stops, your draw stops |
| **The validators’ own beacon** | Leaders, transaction order and all contracts. It runs whenever consensus runs | Shared keys must be created, and renewed when validators change |
| **One lottery per member** (a VRF) | Hiding the next leader until it speaks | A member can stay silent after seeing its ticket, and the input must already be unbiased |

We recommend the first for single contracts and the second for consensus itself.

### 7.11 How to add it

| Where | How | What must change |
| --- | --- | --- |
| A contract on any chain | Check a drand signature, then run the draw | Nothing in the chain, if it can check the signature |
| CometBFT chains (Cosmos) | Send each share in a [vote extension](https://docs.cosmos.network/sdk/latest/guides/abci/vote-extensions), extra data attached to a validator’s vote. The next proposer receives them and combines them | The chain’s application. CometBFT has supported this since version 0.38 |
| Stellar | Send each share once the ledger is final | A protocol upgrade |
| Chains with RANDAO | Replace each proposer’s value with a threshold signature from a drawn group | A protocol upgrade |

Three details differ from chain to chain:

- **Silent leaders.** The draw gives an ordered list. If the first leader is silent, the second takes over, and no new number is needed.
- **Overlapping blocks.** Some chains start a block before the last one is final. They must choose leaders from an older, final block, a few blocks ahead.
- **Results before the vote.** Some chains run a block’s transactions before they vote on it. There, contracts can use the number only in a later block.

Checking the signature is getting easier. [Ethereum added the needed functions](https://docs.drand.love/blog/2025/08/26/verifying-bls12-on-ethereum) for drand’s main curve in 2025. drand also runs a second beacon on an older curve, BN254. It serves chains that support only that one.

### 7.12 Six rules that keep it safe

1. **Freeze the list first.** Members and stakes must be fixed before the number exists. Otherwise someone can join after seeing it.
2. **Finish the vote first.** Make the number only from a block that is already final.
3. **Allow one valid result.** If signers can produce several valid signatures, they can try again.
4. **Ask for a majority of shares.** If fewer than a third are bad, they can neither make the number early nor block it.
5. **Agree on the fallback.** If the number is late, members must switch by vote, not by their own clocks. Bad members alone must never be able to cause this.
6. **Publish the proof.** Put the signature in the next block, so that anyone can repeat the check and the draw.

One limit remains. If a majority of members work together, they can learn numbers early. They still [cannot change them](https://docs.drand.love/docs/security-model/).

### 7.13 Conclusion and next steps

BFT decides how many must agree. Verifiable randomness decides who may speak first and who may judge, in a way that nobody can arrange. Networks that hold other people’s money need both.

For Stellar, the vote is already strong and leadership looks fair today. What is missing is a guarantee that it stays fair. For EvalNet, the draw can already be checked, and the random number behind it comes next.

We suggest three next steps, and none of them is done yet:

1. **Fix our own draw.** Replace our seed with a drand round in `CaseManager`, so that nobody can retry it, including us.
2. **Share it.** Publish the beacon check and the draw as a small open contract for other Stellar projects.
3. **Bring the numbers to Stellar.** Add our measurements to the [open discussion](https://github.com/stellar/stellar-core/issues/4388), and ask whether the community wants to go further.

## References

We opened all of these on 29 December 2026. For papers on arXiv and ePrint we used the abstract page, except DFINITY’s, where we used the full text.

### Stellar

- M. Lokhava and others, [Fast and secure global payments with Stellar](https://doi.org/10.1145/3341301.3359636), SOSP 2019
- N. Barry and others, [The Stellar Consensus Protocol](https://www.ietf.org/archive/id/draft-mazieres-dinrg-scp-05.txt), IETF draft, 2018
- M. Kim, Y. Kwon and Y. Kim, [Is Stellar As Secure As You Think?](https://arxiv.org/abs/1904.13302), 2019
- Stellar documentation: [Stellar Consensus Protocol](https://developers.stellar.org/docs/learn/fundamentals/stellar-consensus-protocol) and [random numbers in contracts](https://developers.stellar.org/docs/learn/fundamentals/contract-development/environment-concepts)
- Stellar source code: [leader choice in stellar-core](https://github.com/stellar/stellar-core/blob/master/src/scp/SCPDriver.cpp)
- [Issue 4388: switching to a VRF](https://github.com/stellar/stellar-core/issues/4388), 2024, and the [closed 2026 proposal](https://github.com/stellar/stellar-protocol/pull/2005)
- [CAP-0059: BLS12-381 functions](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0059.md)
- [Stellar VRF](https://github.com/NibrasD/Stellar-VRF), an independent randomness contract

### Research papers

- M. Fischer, N. Lynch and M. Paterson, [Impossibility of Distributed Consensus with One Faulty Process](https://groups.csail.mit.edu/tds/papers/Lynch/jacm85.pdf), 1985
- C. Cachin, K. Kursawe and V. Shoup, [Random Oracles in Constantinople](https://eprint.iacr.org/2000/034), 2000
- A. Miller and others, [The Honey Badger of BFT Protocols](https://eprint.iacr.org/2016/199), 2016, and its [source code](https://github.com/initc3/HoneyBadgerBFT-Python)
- T. Hanke, M. Movahedi and D. Williams, [DFINITY Consensus System](https://arxiv.org/abs/1805.04548), 2018
- S. Das, B. Pinkas, A. Tomescu and Z. Xiang, [Distributed Randomness using Weighted VUFs](https://eprint.iacr.org/2024/198), 2024
- Do Hai Son and others, [Last Revealer Attacks in Ethereum 2.0 Randomness](https://arxiv.org/abs/2403.09541), 2024
- Á. Nagy and others, [Forking the RANDAO](https://eprint.iacr.org/2025/037), 2025

### Other chains

- CometBFT: [proposer selection](https://github.com/cometbft/cometbft/blob/main/spec/consensus/proposer-selection.md) and [vote extensions](https://docs.cosmos.network/sdk/latest/guides/abci/vote-extensions)
- Solana: [leader rotation](https://docs.anza.xyz/consensus/leader-rotation)
- Ethereum: [consensus specification](https://github.com/ethereum/consensus-specs/blob/master/specs/phase0/beacon-chain.md)
- Algorand: [consensus overview](https://developer.algorand.org/docs/get-details/algorand_consensus/)
- Sui: [onchain randomness](https://docs.sui.io/guides/developer/advanced/randomness-onchain)
- Filecoin: [how it uses drand](https://docs.filecoin.io/basics/the-blockchain/drand)

### drand and data

- drand: [security model](https://docs.drand.love/docs/security-model/) and [checking drand on Ethereum](https://docs.drand.love/blog/2025/08/26/verifying-bls12-on-ethereum)
- [OBSRVR Radar](https://radar.withobsrvr.com) and [Horizon](https://horizon.stellar.org), for live Stellar data
- [EvalNet source code](https://github.com/Zeddli/evalnet)

### How we measured

- **Leader test (3.4).** Ledgers 66,245,066 to 66,250,065, from Horizon. We applied the rule from stellar-core commit 3c9814a3 with the validator list from Radar, and compared our answer with the validator that signed each ledger’s value.
- **Leader simulation (7.3).** The same rule and validators, 600 trials. One organisation leads the current ledger and may try up to 44 versions.
- **Committee odds (4.3, 7.2).** Exact odds for drawing without replacement from 100 judges with equal stakes. The limit per model family is not included.
- **Retry and drand tests (5.4, 5.5).** Run with Stellar’s contract test tools, version 30.0.0, on one computer. This test code is not in our public repository yet.
