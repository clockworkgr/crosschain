# 2. Hashing, keys and signature verification

This part gives the node its three cryptographic tools: SHA-256 for naming things (`src/crypto/hash.ts`), digital signatures for proving who said them (`src/crypto/keys.ts`, which offers three schemes, post-quantum ML-DSA-44 and Falcon-512 and classical secp256k1, with genesis fixing which one a chain uses), and a pool of worker threads that checks signatures without stalling consensus (`src/crypto/verifier.ts` and `src/crypto/verify-worker.ts`). It consumes the bytes produced by [the codec](01-codec.md): every hash is a hash of an encoding, every signature is over an encoding. It feeds almost everything above it: [the chain types](03-types.md) take their address size and their key and signature decoders from here, [consensus](04-consensus.md) signs votes and proposals through the private validator and verifies them through a `Verifier`, [the p2p layer](06-p2p.md) authenticates peers with the same keys, [the application](11-application.md) verifies transaction signatures in batches, and [the light client](13-light-client.md) checks commits.

## Concepts

### Hashes as names

A cryptographic hash turns any byte string into a fixed 32-byte digest such that finding two inputs with the same digest is infeasible. A blockchain uses that property to give every object a short, unforgeable name. In this chain a block is named by the hash of its header (`headerHash` in `src/types/block.ts`), a transaction by the hash of its bytes (`txHash`), a validator by the hash of its public key (`addressOf` here), and a whole validator set by the hash of its members' public keys and powers in the set's order (`ValidatorSet.hash`, [chapter 3](03-types.md)); the priorities and the proposer index, which the set's stored encoding also carries, are not in it. Merkle trees ([chapter 9](09-database.md)) stack hashes to name a whole state with one digest. Because a hash names bytes, not objects, the canonical encoding of [chapter 1](01-codec.md) is a precondition for all of this.

The hash is SHA-256 from Node's built-in `node:crypto`, the same function Bitcoin, Tendermint and Cosmos use. The only question a post-quantum design has to ask about it is answered in the source comment: Grover's algorithm gives a quantum computer a quadratic speed-up on preimage search, which halves SHA-256's 256-bit preimage strength to 128 bits. 128 bits is still far beyond reach, so SHA-256 stays. (`DESIGN.md` section 4 says the same.)

### Three signature schemes, and why one of them is so large

A digital signature scheme has a key pair. The holder of the secret key produces a signature over a message; anyone with the public key can check it, and nobody without the secret key can forge one. Validators sign votes with it, users sign transactions, and nodes sign their p2p handshake.

Most chains use Ed25519 or secp256k1, whose keys are 32 or 33 bytes and signatures 64 bytes. Both rest on the hardness of discrete logarithms, which Shor's algorithm breaks on a large enough quantum computer. This chain was built around ML-DSA-44, the lattice-based scheme standardized by NIST in FIPS 204 (the scheme was called Dilithium before standardization; the `44` is a parameter set at NIST security level 2), and that is still its default. It also offers secp256k1, the ECDSA curve of Bitcoin and Ethereum, for a chain that would rather have classical compactness than quantum resistance, and Falcon-512, a second lattice scheme, for a chain that wants quantum resistance in signatures less than a third the size of ML-DSA-44's. A genesis file names which of the three its chain uses. The header comment of `src/crypto/keys.ts` sets them side by side:

```ts
 *   ML-DSA-44   FIPS 204, NIST level 2, post-quantum. Public key 1312 B,
 *               signature 2420 B, about a millisecond to verify in pure
 *               JavaScript, which is why verification goes through a worker
 *               pool (see verifier.ts).
 *   secp256k1   ECDSA over the Bitcoin curve, RFC 6979 deterministic, low-S
 *               signatures only (a high-S twin of a valid signature is
 *               refused, so no one but the signer can make a second one).
 *               Public key 33 B compressed, signature 64 B compact.
 *   Falcon-512  the lattice scheme of the NIST round 3 submission, level 1,
 *               post-quantum, in its padded form: public key 897 B,
 *               signature 666 B always, about half a millisecond to verify
 *               and sixty to make a key. FN-DSA (FIPS 206) is to be the
 *               standard made from it and is not final; what it changes,
 *               this scheme will follow.
 *               Signing is randomised: one message signed twice gives two
 *               signatures, both valid. It draws on floating point and takes
 *               a time that depends on the key; verifying is whole numbers
 *               only, so every node reaches the same answer.
```

Falcon-512 here is Falcon as its authors submitted it to the third round of NIST's competition, taken from `@noble/post-quantum/falcon.js` as `falcon512padded`. It is not FN-DSA. NIST is making a standard from Falcon under that name, FIPS 206; it is not final, and it is expected not to be compatible with the submission. The chain is prerelease, so when FN-DSA is final the scheme will be changed in place, and nothing promises that a key or a signature made today verifies afterwards. The `512` names the parameter set, which is at NIST security level 1, one below ML-DSA-44's level 2.

Every public key, secret key and signature carries a one-byte *scheme tag* in front of those raw bytes, 1 for ML-DSA-44, 2 for secp256k1 and 3 for Falcon-512, so a tagged ML-DSA-44 public key is 1,313 bytes and its signature 2,421, against 898 and 667 for Falcon-512 and 34 and 65 for secp256k1. The tag tells a decoder how many bytes follow and a verifier which scheme to run, and it is what lets the chain refuse the other schemes wherever a key or a signature enters it. That needs every signature of a scheme to have one length, which is why Falcon is used in its padded form: a Falcon signature is compressed and its length varies from one signature to the next, and the padded form fills each out to 666 bytes, so the codec reads it by the tag as it reads the others. An ML-DSA-44 key is 39 times the size of a secp256k1 key and a signature 37 times; a Falcon-512 key is about two thirds the size of an ML-DSA-44 key and a signature a little over a quarter. Those sizes are what every later design decision on an ML-DSA-44 chain has to live with. `DESIGN.md` section 5 lists the consequences it accepts: a simple transfer is about 2.5 KB, nearly all of it the one signature, and a commit grows by a full signature per validator. The same section explains why validators are referenced by 32-byte address and why accounts are referenced by id rather than key in the application: the key is stored once and never sent again.

None of the schemes aggregates signatures the way BLS does. A commit is therefore a list of individual signatures, one per validator, which is why `Commit.signatures` in [chapter 3](03-types.md) is an array and why the light client downloads full commits.

The sizes compound through the data structures above this layer. With the tag included:

| object | ML-DSA-44 | Falcon-512 | secp256k1 | where it comes from |
|---|---|---|---|---|
| address | 32 B | 32 B | 32 B | `sha256(publicKey)`, tag included |
| public key | 1,313 B | 898 B | 34 B | tag + 1,312, tag + 897 (a header byte and 512 numbers of 14 bits), or tag + 33 (compressed point) |
| signature | 2,421 B | 667 B | 65 B | tag + 2,420, tag + 666 (padded), or tag + 64 (compact `r` and `s`) |
| validator in a stored set | 1,329 B | 914 B | 50 B | key + power 8 + priority 8 (`ValidatorSet.encode`) |
| vote on the wire | 2,447 B or 2,479 B | 693 B or 725 B | 91 B or 123 B | 26 B of fields (nil) or 58 B (block hash) + the signature |
| commit, N slots, S signatures | 48 + N + 2,421 × S B | 48 + N + 667 × S B | 48 + N + 65 × S B | height, round, hash, count, one presence byte per slot, one signature per signer |
| commit, 4 validators, all signing | about 9.7 KB | about 2.7 KB | 312 B | |
| commit, 100 validators, all signing | about 242 KB | about 67 KB | about 6.6 KB | |
| signed transfer | about 2.5 KB | about 760 B | about 150 B | a 41-byte operation, 48 bytes of framing and signer address, one signature |

Under ML-DSA-44 every number in the Performance section of `README.md` traces back to this table: "Signatures set every limit." Under secp256k1 the same structures are a few percent of the size, and the commit and transaction sizes and the per-account memory that later chapters quote for ML-DSA-44 shrink with them. Under Falcon-512 they lie between: what is made of signatures (votes, commits, transactions) is a little over a quarter of its ML-DSA-44 size, and what is made of keys (validator sets, accounts) about two thirds. The block size limit and the frame limit do not: the first is the genesis's and the second is fixed at 32 MiB whatever the scheme, so the same limits hold many more transactions and signatures. What does not shrink much is verification time, as the last of these concepts shows.

### One scheme per chain, one address format

Genesis names the scheme (`signatureScheme`, ML-DSA-44 when absent, so every genesis file written before there was a choice keeps its meaning), and on a given chain validator votes, proposals, transactions and node identity all use it. The chain refuses the other schemes wherever a key or a signature enters it: genesis validators and accounts, validator-set updates, account authorities, consensus keys, transaction signatures, and the validator sets a state-synced node is served ([chapter 3](03-types.md), [chapter 7](07-sync.md), [chapter 11](11-application.md)). The application also keeps the scheme in its global properties, so it is part of the app hash: two nodes whose genesis files name different schemes never agree on a root. An address is `sha256(publicKey)` over the tagged key, all 32 bytes, so one seed yields a different address under each scheme. Cosmos SDK derives validator addresses the same way but truncates to 20 bytes; keeping the full digest here costs 12 bytes and avoids the question of whether truncation is safe against a quantum adversary.

### Domain separation

A signature proves "this key signed these bytes". It does not by itself say what the bytes meant. If the bytes a validator signs for a vote could also be read as a transaction, an attacker could replay the vote signature as a transaction. If the same bytes could be a vote on a different chain with the same validator key, a signature could be replayed across chains. The usual defence is to prefix the message with a tag; Tendermint puts the chain id inside the vote's sign bytes, and the Cosmos SDK signs a document that names the chain.

FIPS 204 builds the mechanism in: ML-DSA's `sign` and `verify` take a *context* string of up to 255 bytes that is bound into the signature. ECDSA has no such parameter, so for secp256k1 the context is hashed in ahead of the message, length first (`secpDigest` below), which binds it just as firmly. Falcon has no such parameter either, but it signs a message of any length, so there the chain signs the context's length, the context and the message as one message (`falconMessage` below). Whichever the scheme, a signature made with one context never verifies under another. This chain uses the context `"<chainId>/<purpose>"` with four purposes, so the domain separation is enforced by the signing layer rather than by every caller remembering a prefix. `signContext` in `src/crypto/keys.ts` is the only place the string is built.

### Deterministic signing, and no malleable twins

FIPS 204 allows the signer to mix in fresh randomness ("hedged" signing) or not. With randomness, signing the same message twice yields two different signatures, so a signed transaction would have many valid byte forms and many hashes. `DESIGN.md` section 5 chooses `extraEntropy: false` for ML-DSA-44, so on an ML-DSA-44 chain the chain's own signer gives one body one signature. That is a property of the signer, not of the scheme: verification accepts a hedged ML-DSA signature too, and a key holder who signs with other software can produce as many valid signatures over one body as they like (`test/review.test.ts` accepts both kinds). The double-sign guard in [chapter 4](04-consensus.md) does not lean on it. Asked to sign again the bytes it last signed, it returns the signature it stored, and it refuses anything different; whether a second signing would have given the same bytes never comes into it.

ECDSA raises the same question twice. Textbook ECDSA draws a random nonce for every signature; RFC 6979 derives the nonce from the key and the message instead, and noble's signer does that, so secp256k1 signing here is deterministic too. Then there is a second source of multiple encodings that ML-DSA does not have: an ECDSA signature is a pair `(r, s)`, and `(r, n - s)`, with `n` the curve order, verifies just as well. Anyone, not only the signer, can flip `s` on a signature in flight and produce a second valid byte form of the same transaction with a different hash. Bitcoin lived through that as "transaction malleability" (BIP 62, BIP 146), and the cure is the same here: *low-S*. The signer always emits the smaller of the two `s` values and the verifier refuses the other, so no third party can turn a signature into a second valid one. Low-S does not make the signature unique: the key holder can still sign the same body again with another nonce and get a different, equally valid low-S signature. Two hashes are involved and it helps to keep them apart. A transaction's *body id* (`txIdOf`, the hash of the unsigned body) is what replay protection and the signature cache key on, so a second signature over a body is still the same transaction there and is refused as a replay once the first lands. Its *wire hash* (`txHash`, over the bytes with signatures) is what the mempool, gossip and the transaction index key on, so two signatures over one body are two transactions by that hash. A node does not hold both: a check applies a transaction to the pending state ([chapter 11](11-application.md)), where the replay check already sees the first, so the second is refused there as `duplicate transaction` and only two nodes that each met a different one first hold different entries, of which one lands. Low-S keeps strangers from minting those other forms; only the signer can.

### Randomised signing under Falcon

Falcon leaves the signer no such choice. The scheme requires a fresh nonce for every signature, and the comment on the signer in `keys.ts` says why: "a nonce used for two messages gives the key away." So one message signed twice under Falcon-512 gives two different signatures, both valid, and no option turns that off. ML-DSA-44 and secp256k1 sign deterministically here; Falcon-512 does not and cannot.

That is safe because nothing in the chain relied on equal bytes:

- Votes and proposal heads are compared by what they say, not by their signatures (`sameVoteContent`, `sameHead`, [chapter 4](04-consensus.md)), so the same vote under two signatures is one vote and not a conflict.
- The signing guard (`src/consensus/privval.ts`) keeps the bytes it last signed with their signature, and returns that signature when asked to sign the same bytes again. A validator therefore sends one signature for one vote however often it is asked.
- A transaction's id covers the body and not the signatures, so replay protection sees two signings of one body as one transaction.
- The signature cache keeps every verified signature of a body by a key, up to a bound, and not only the first ([chapter 11](11-application.md)).

One thing does differ, as it already could under ML-DSA-44 with a hedged signer: `txHash` is over a transaction's bytes, signatures included, so a wallet that signs one body twice under Falcon-512 has made two transactions as far as gossip and the transaction index are concerned, of which one can land. A node that has checked one into its mempool refuses the other as `duplicate transaction`, since the replay check runs against the pending state as well. The tests that used to sign a content twice and compare the results now sign it once and keep the signature.

### What Falcon-512 costs and saves, against ML-DSA-44

Both are lattice schemes meant to outlast a quantum computer, and a chain that wants that picks between them. The figures are from `bench/crypto.bench.ts`, measured on 2026-12-03 on an Apple M4 Pro under node v24.13, in pure JavaScript, over a 256-byte message:

| | ML-DSA-44 | Falcon-512 |
|---|---|---|
| standing | FIPS 204, final | the round 3 submission; FN-DSA (FIPS 206) is not final and is expected to differ |
| NIST level | 2 | 1 |
| public key, with tag | 1,313 B | 898 B |
| signature, with tag | 2,421 B | 667 B |
| key from a seed | 0.85 ms | 63 ms |
| sign | 2.8 ms and 8.0 ms in two runs that day (a rejection loop, whose length follows from the message) | 1.47 ms |
| verify, one thread | 0.83 ms | 0.49 ms |
| signing | deterministic here | randomised always |
| arithmetic | whole numbers | floating point to sign, whole numbers to verify |

Falcon-512 wins on what a chain pays for most: a signature a little over a quarter of the size, verified in six tenths of the time. It loses on three counts. It is not yet a standard, and the standard will not be this. Making a key takes about sixty milliseconds, over seventy times ML-DSA-44's, because key generation is a search for short polynomials that starts over until it finds a pair; the chain remembers the keys it has made lately for that reason (`madeKeys` below). And signing draws on floating point and takes a time that depends on the key; the library does not claim constant time. A validator signs on a machine whose response times its peers can observe, which is the setting such a dependence matters in, and it is listed among the limitations at the end of this chapter.

Floating point in consensus code would be a worse problem, since two machines that round differently would disagree about what is valid. That does not arise: verification uses whole-number arithmetic only, so every node reaches the same answer about the same signature, and a signature is checked far more often than it is made.

### Why verification leaves the main thread

Node runs JavaScript on one thread. `DESIGN.md` section 4 keeps the whole consensus state machine on that thread with no locks. Verifying one ML-DSA-44 signature in pure JavaScript costs about 0.9 ms of CPU, and one secp256k1 signature, also in pure JavaScript, about 0.7 ms (`bench/crypto.bench.ts`: 0.89 and 0.73 ms mean); the classical scheme is nearly forty times smaller on the wire but not much cheaper to check here. A Falcon-512 signature costs about 0.5 ms (0.49 ms mean in the run of 2026-12-03), the cheapest of the three and still half a second of the one thread for a thousand. So the pool earns its keep under all of them. A block of a thousand transactions would hold the event loop for most of a second, during which no consensus timer fires and no vote is processed. The header comment of `src/crypto/verifier.ts` states the policy:

```ts
/**
 * Signature verification is the one CPU-heavy operation in the node, and it
 * sits on the hot path of consensus. On the main thread a block of a thousand
 * transactions would stall the event loop, and with it every consensus timer,
 * for about a second. So verification is the only thing that leaves the main
 * thread. Signing stays on the main thread: it happens once per consensus
 * step and keeping it inline makes the persist-then-broadcast ordering of the
 * double-sign guard trivial.
 */
```

Node's `worker_threads` run JavaScript in parallel with their own event loops; messages between them are copied (structured clone). The pool here is a fixed set of workers that each take a batch of `(signature, message, publicKey, context)` jobs and return booleans. The benchmark suite measures 1,130 ML-DSA-44 verifications per second on one thread and 7,781 per second on the pool with 11 threads; for secp256k1, 1,367 and 9,188. Falcon-512, measured later (2026-12-03, the same machine), took 0.49 ms a signature on one thread and 14.9 ms for 256 on the 11 threads, about 2,000 and 17,000 a second. Signing stays inline because it happens once per consensus step (about 3 ms for ML-DSA-44 in that run, a quarter of a millisecond for secp256k1, a millisecond and a half for Falcon-512) and because the private validator must persist its last signed vote to disk *before* the signature exists anywhere else; an asynchronous signer would complicate that ordering.

## The code, file by file

### src/crypto/hash.ts

Pure functions over bytes; no state. Seven exports.

**`HASH_SIZE = 32`** and **`ZERO_HASH`**, a fresh 32-byte array of zeros. `ZERO_HASH` is the value of hash fields that have nothing to point at: the `lastBlockHash` of block 1, `commitHash(null)`, and the `evidenceHash` of an empty evidence list in `src/types/block.ts`. It is distinct from the Merkle tree's empty value `EMPTY = sha256(0x02)` in `src/db/merkle.ts`, which is what an empty *tree* hashes to. An empty block's `dataHash` is `EMPTY`, not `ZERO_HASH`; the two should not be confused.

**`sha256(...parts)`** streams any number of byte arrays into one digest:

```ts
export function sha256(...parts: Uint8Array[]): Uint8Array {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
}
```

The parts are concatenated as far as the hash is concerned; `sha256(a, b)` equals `sha256(concat(a, b))`. That means a caller must not rely on the part boundaries for meaning: `sha256(x, yz)` and `sha256(xy, z)` collide. Every caller in the chain either hashes a single canonical encoding (where the codec's length prefixes delimit fields) or, in `src/db/merkle.ts`, hashes fixed-size pieces behind a one-byte prefix and varint lengths, which is the ICS23 shape. The return is a fresh `Uint8Array` wrapping the digest.

**`toHex(b)`** and **`fromHex(s)`** convert for display, JSON-RPC and log output. `fromHex` validates before converting:

```ts
export function fromHex(s: string): Uint8Array {
  if (s.length % 2 !== 0 || /[^0-9a-fA-F]/.test(s)) throw new Error(`bad hex: ${s}`);
  return new Uint8Array(Buffer.from(s, 'hex'));
}
```

Without the check, `Buffer.from('zz', 'hex')` returns an empty buffer and `Buffer.from('abc', 'hex')` silently drops the odd nibble. Both would turn malformed RPC or genesis input into a wrong value rather than an error.

**`bytesEqual(a, b)`** compares two arrays, treating `null` as a value: two `null`s are equal, a `null` and an array are not. That is why it can compare vote block hashes, where `null` means a nil vote. It is a plain loop, not constant-time; nothing secret is compared with it (addresses, hashes, signatures that have already been verified), so timing does not matter.

**`compareBytes(a, b)`** is `memcmp`: it returns the difference of the first differing byte, or the length difference if one is a prefix of the other. It gives the total order used to sort validators by address in `src/types/validator.ts` and to put duplicate-vote evidence in canonical order in `src/types/evidence.ts`.

### src/crypto/keys.ts

Wraps three schemes from two libraries behind one interface: `@noble/post-quantum/ml-dsa.js` for ML-DSA-44, `@noble/post-quantum/falcon.js` for Falcon-512 and `@noble/curves/secp256k1.js` for ECDSA over secp256k1, all pure JavaScript from the noble cryptography libraries (`package.json` pins `^0.7.1` and `^2.4.0`). The file is a table of scheme implementations, a set of helpers that read the tag, and the operations every caller uses: derive a key pair, sign, verify, build a context.

**`Scheme`, `SchemeTag`, `SchemeName`.** The tag is the one byte in front of every key and signature; the name is what genesis, the keystore and the RPC use:

```ts
export const SEED_SIZE = 32;
export const ADDRESS_SIZE = 32;

export const Scheme = { mlDsa44: 1, secp256k1: 2, falcon512: 3 } as const;
export type SchemeTag = (typeof Scheme)[keyof typeof Scheme];
export type SchemeName = 'ml-dsa-44' | 'secp256k1' | 'falcon-512';
export const SCHEME_NAMES: readonly SchemeName[] = ['ml-dsa-44', 'secp256k1', 'falcon-512'];
```

**`schemeTag(name)`** and **`schemeName(tag)`** convert between the two. An unknown name throws `unknown signature scheme "x"; one of ml-dsa-44, secp256k1, falcon-512`, which is the error a genesis file with a misspelt scheme produces when it is loaded.

**`interface SchemeImpl`** (private) is what a scheme has to provide: its tag and name, its three raw sizes, a seed check, a public key check, key generation, and sign and verify taking a context:

```ts
interface SchemeImpl {
  readonly tag: SchemeTag;
  readonly name: SchemeName;
  /** Raw sizes, without the tag byte. */
  readonly publicKeySize: number;
  readonly secretKeySize: number;
  readonly signatureSize: number;
  validSeed(seed: Uint8Array): boolean;
  /** Whether raw bytes of the right size are a key the scheme can verify with. */
  validPublicKey(raw: Uint8Array): boolean;
  keygen(seed: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array };
  sign(msg: Uint8Array, secretKey: Uint8Array, context: Uint8Array): Uint8Array;
  verify(sig: Uint8Array, msg: Uint8Array, publicKey: Uint8Array, context: Uint8Array): boolean;
}
```

The ML-DSA-44 entry is a thin wrapper over noble, with the context passed natively and `extraEntropy: false`:

```ts
const mlDsa44: SchemeImpl = {
  tag: Scheme.mlDsa44,
  name: 'ml-dsa-44',
  publicKeySize: 1312,
  secretKeySize: 2560,
  signatureSize: 2420,
  validSeed: () => true,
  // Every byte string of the size decodes to a key (a seed and packed coefficients); none is refused.
  validPublicKey: () => true,
  keygen: (seed) => ml_dsa44.keygen(seed),
  // Deterministic signing (no extra entropy): the same message signed twice yields identical bytes.
  sign: (msg, secretKey, context) => ml_dsa44.sign(msg, secretKey, { context, extraEntropy: false }),
  verify: (sig, msg, publicKey, context) => ml_dsa44.verify(sig, msg, publicKey, { context }),
};
```

Every seed is valid, because ML-DSA key generation is a deterministic expansion of any 32 bytes, and so is every public key of the right size. The secp256k1 entry has more to say:

```ts
/** ECDSA signs a digest; the context is bound in by hashing it, length first, ahead of the message. */
function secpDigest(context: Uint8Array, msg: Uint8Array): Uint8Array {
  return sha256(new Uint8Array([context.length]), context, msg);
}

const secp: SchemeImpl = {
  tag: Scheme.secp256k1,
  name: 'secp256k1',
  publicKeySize: 33,
  secretKeySize: 32,
  signatureSize: 64,
  // A 32-byte seed is the secret key itself; the few values at or beyond the curve order are not keys.
  validSeed: (seed) => secp256k1.utils.isValidSecretKey(seed),
  // A compressed point: x below the field prime, and on the curve. Without this an account authority or a validator
  // could be given a key nothing can ever sign for.
  validPublicKey: (raw) => secp256k1.utils.isValidPublicKey(raw, true),
  keygen: (seed) => {
    if (!secp256k1.utils.isValidSecretKey(seed)) throw new Error('seed is not a valid secp256k1 secret key');
    return { publicKey: secp256k1.getPublicKey(seed, true), secretKey: seed.slice() };
  },
  sign: (msg, secretKey, context) => secp256k1.sign(secpDigest(context, msg), secretKey, { prehash: false, lowS: true }),
  verify: (sig, msg, publicKey, context) => secp256k1.verify(sig, secpDigest(context, msg), publicKey, { prehash: false, lowS: true }),
};
```

Five things to notice. ECDSA signs a 32-byte digest, not a message, so the context has to be folded into the digest: `secpDigest` hashes the context's length, the context and the message, in that order. The length byte keeps the boundary unambiguous (recall from `sha256` above that parts are concatenated as far as the hash is concerned, so without it a context ending in some byte followed by a message, and the shorter context followed by that byte and the message, would collide); a context is at most 255 bytes, so one byte holds it, and `prehash: false` tells noble the digest is already made. `lowS: true` on both calls is the malleability rule from the Concepts section: the signer canonicalises, the verifier refuses the twin. Third, the seed: there is no derivation step, the 32-byte seed *is* the secret key, and the handful of 32-byte values at or beyond the curve order are not keys, so `validSeed` reports them and `keygen` refuses them. Fourth, the public key: not every 33 bytes are a compressed point on the curve, so `validPublicKey` asks noble, and a key that nothing could ever sign for is refused where it enters the chain. Last, the formats: the public key is the 33-byte compressed point and the signature the 64-byte compact `r` and `s`, the smallest encodings the curve has.

The Falcon-512 entry is the longest of the three, because the scheme leaves the most to its caller:

```ts
const FALCON_Q = 12289;
const FALCON_SEED_DOMAIN = new TextEncoder().encode('crosschain/falcon-512/seed');

/** Falcon takes no context: it is signed over, length first, ahead of the message. */
function falconMessage(context: Uint8Array, msg: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + context.length + msg.length);
  out[0] = context.length;
  out.set(context, 1);
  out.set(msg, 1 + context.length);
  return out;
}

const falcon: SchemeImpl = {
  tag: Scheme.falcon512,
  name: 'falcon-512',
  publicKeySize: 897,
  secretKeySize: 1281,
  signatureSize: 666,
  validSeed: () => true,
  // A header byte naming the degree, then 512 numbers of 14 bits each, every one below q. Anything else no
  // signature verifies against.
  validPublicKey: (raw) => {
    if (raw[0] !== 0x09) return false;
    let acc = 0;
    let bits = 0;
    for (let i = 1; i < raw.length; i++) {
      acc = (acc << 8) | raw[i]!;
      bits += 8;
      if (bits >= 14) {
        bits -= 14;
        if ((acc >>> bits) >= FALCON_Q) return false;
        acc &= (1 << bits) - 1;
      }
    }
    return true;
  },
  // The scheme's key generation wants 48 bytes; the chain keeps 32 for every scheme, and stretches them here.
  keygen: (seed) => falcon512padded.keygen(new Uint8Array(createHash('sha512').update(FALCON_SEED_DOMAIN).update(seed).digest().subarray(0, 48))),
  // Fresh randomness for every signature, as the scheme requires: a nonce used for two messages gives the key away.
  sign: (msg, secretKey, context) => falcon512padded.sign(falconMessage(context, msg), secretKey),
  verify: (sig, msg, publicKey, context) => falcon512padded.verify(sig, falconMessage(context, msg), publicKey),
};
```

Five things here too. The context: Falcon's `sign` and `verify` take a message and nothing else, so `falconMessage` builds the message the scheme sees, the context's length in one byte, the context, then the message. It is the layout `secpDigest` hashes, for the same reason: without the length a context `ab` before a message `c` and a context `a` before a message `bc` would be the same bytes, and a signature for one would verify as the other. Nothing is hashed here, because Falcon hashes the message itself and takes one of any length.

The seed: every scheme's seed is 32 bytes (`SEED_SIZE`), so that the keystore, the node's configuration and the test helpers need not know the scheme, but Falcon's key generation wants 48. The chain stretches the one into the other: the first 48 bytes of `sha512('crosschain/falcon-512/seed' ‖ seed)`. The prefix names the purpose, so nothing else that hashes the same seed arrives at the same bytes. Any 32 bytes will do, hence `validSeed: () => true`.

The sizes: the public key is 897 bytes, a header byte and 512 numbers of 14 bits each packed end to end (512 × 14 = 7,168 bits, 896 bytes); the secret key 1,281; the signature 666, because `falcon512padded` is the padded form of the Concepts section.

The public key check: unlike ML-DSA-44, not every byte string of the right size is a key. The header byte names the degree and must be `0x09` (2 to the 9th is 512; Falcon-1024's keys begin `0x0a`), and each of the 512 numbers is a coefficient modulo q = 12,289, so it must be below q, while 14 bits can hold up to 16,383. `validPublicKey` walks the bytes with an accumulator, takes 14 bits whenever it holds that many, and refuses the key at the first number that is q or more. As with secp256k1, the point is to refuse where the key enters the chain a key that no signature verifies against.

Signing: no option and no extra argument. The library draws a fresh nonce for each signature, which is the randomised signing of the Concepts section, and the comment says what reusing one would cost.

**`SCHEMES`** maps tag to implementation, and the private `impl(tag)` looks one up or throws `unknown signature scheme N`:

```ts
const SCHEMES: Record<SchemeTag, SchemeImpl> = { [Scheme.mlDsa44]: mlDsa44, [Scheme.secp256k1]: secp, [Scheme.falcon512]: falcon };
```

**`DEFAULT_SCHEME`** is what `keyPairFromSeed` and `generateSeed` use when no scheme is passed:

```ts
/**
 * The scheme keyPairFromSeed and generateSeed use when none is given: ML-DSA-44, unless an entry point that wants
 * another set it (useSchemeFromEnvironment). A node always passes its genesis scheme.
 */
export let DEFAULT_SCHEME: SchemeTag = Scheme.mlDsa44;

export function setDefaultScheme(tag: SchemeTag): void {
  DEFAULT_SCHEME = impl(tag).tag;
}

/**
 * Take the default scheme from CHAIN_SCHEME, so the test suite, the benchmarks and the local network can run under
 * any scheme. Only those entry points call it: a node follows its genesis, and a stray or mistyped CHAIN_SCHEME in
 * its environment must not stop it from starting.
 */
export function useSchemeFromEnvironment(): void {
  if (process.env.CHAIN_SCHEME) setDefaultScheme(schemeTag(process.env.CHAIN_SCHEME));
}
```

The environment variable exists for the tests (`test/setup.ts`), the benchmarks (`bench/scheme.ts`) and `scripts/localnet.ts`, which call `useSchemeFromEnvironment()` before anything else, build their genesis with `signatureScheme: schemeName(DEFAULT_SCHEME)` and so run wholly on secp256k1 under `CHAIN_SCHEME=secp256k1` and on Falcon-512 under `CHAIN_SCHEME=falcon-512`. The node code never reads the variable, and nothing in the node relies on the default: `Node` reads `genesis.signatureScheme` and passes the tag when it derives its node key and its validator key ([chapter 8](08-node.md)), and the keystore records each key's scheme ([chapter 14](14-wallet-cli.md)).

**The size helpers.** `publicKeySize(tag)` and `signatureSize(tag)` give the tagged sizes; `MAX_PUBLIC_KEY_SIZE` and `MAX_SIGNATURE_SIZE` are the ML-DSA-44 ones, for anything that must budget for the largest case, which ML-DSA-44 remains with three schemes:

```ts
/** Tagged sizes: the tag byte plus the raw key or signature. */
export function publicKeySize(tag: SchemeTag): number {
  return 1 + impl(tag).publicKeySize;
}

export function signatureSize(tag: SchemeTag): number {
  return 1 + impl(tag).signatureSize;
}

export const MAX_PUBLIC_KEY_SIZE = 1 + mlDsa44.publicKeySize;
export const MAX_SIGNATURE_SIZE = 1 + mlDsa44.signatureSize;
```

**The tag readers.** `isSchemeTag(n)` says whether a number is a known tag; `schemeOf(bytes)` returns the tag a key or signature starts with, or `null`; `isPublicKey(bytes)` and `isSignature(bytes)` require a known tag *and* exactly that scheme's size, and `isPublicKey` also asks the scheme's `validPublicKey`. It remembers the secp256k1 keys it has found valid, so that a key seen again costs a lookup; a Falcon-512 key is checked each time, being 898 bytes to turn into a string for the lookup and quick to walk:

```ts
export function isSchemeTag(tag: number): tag is SchemeTag {
  return SCHEMES[tag as SchemeTag] !== undefined;
}

/** The scheme a tagged key or signature names, or null when the tag is unknown. */
export function schemeOf(bytes: Uint8Array): SchemeTag | null {
  const s = bytes.length > 0 ? SCHEMES[bytes[0] as SchemeTag] : undefined;
  return s ? s.tag : null;
}

/** Keys found valid lately, so a key seen again (a validator set read back, one genesis key on many accounts) costs a lookup. */
const validKeys = new Set<string>();
const VALID_KEYS_MAX = 8192;

/**
 * A known tag followed by exactly that scheme's key, and a key the scheme accepts (a point on the curve for
 * secp256k1, numbers in range for Falcon): what every place a key enters the chain checks, genesis, account authorities, validator sets and their
 * updates, and the p2p handshake.
 */
export function isPublicKey(bytes: Uint8Array): boolean {
  const s = schemeOf(bytes);
  if (s === null || bytes.length !== publicKeySize(s)) return false;
  if (s === Scheme.mlDsa44) return true; // nothing to check, and a key too large to be worth remembering
  if (s === Scheme.falcon512) return impl(s).validPublicKey(bytes.subarray(1)); // large as well, and quick to check
  const hex = toHex(bytes);
  if (validKeys.has(hex)) return true;
  if (!impl(s).validPublicKey(bytes.subarray(1))) return false;
  if (validKeys.size >= VALID_KEYS_MAX) validKeys.delete(validKeys.values().next().value!);
  validKeys.add(hex);
  return true;
}

export function isSignature(bytes: Uint8Array): boolean {
  const s = schemeOf(bytes);
  return s !== null && bytes.length === signatureSize(s);
}
```

These replace what used to be comparisons against a size constant. `ValidatorSet.create` and `applyUpdates` ([chapter 3](03-types.md)), the network's `vetHello` ([chapter 6](06-p2p.md)), the key-value test application and the core application's authority check ([chapter 11](11-application.md)) call `isPublicKey`; `genesisState` and `nextState`, state sync and the application's signature verifier call `schemeOf` to refuse a key or a signature of another scheme with a clear message before any verification work.

**The decoders.** A key or a signature is written with the codec's `fixed`, tag included, and read back by `decodePublicKey(r)` or `decodeSignature(r)`, which read the tag and then that scheme's number of bytes; an unknown tag is a `CodecError`, so a peer's bad byte is a malformed message like any other ([chapter 1](01-codec.md)):

```ts
function tagged(tag: SchemeTag, raw: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + raw.length);
  out[0] = tag;
  out.set(raw, 1);
  return out;
}

/** Read a tagged public key: the tag says how many bytes follow. */
export function decodePublicKey(r: Reader): Uint8Array {
  const tag = r.u8();
  const s = SCHEMES[tag as SchemeTag];
  if (!s) throw new CodecError(`unknown signature scheme ${tag}`);
  return tagged(s.tag, r.fixed(s.publicKeySize));
}

export function decodeSignature(r: Reader): Uint8Array {
  const tag = r.u8();
  const s = SCHEMES[tag as SchemeTag];
  if (!s) throw new CodecError(`unknown signature scheme ${tag}`);
  return tagged(s.tag, r.fixed(s.signatureSize));
}
```

This is the one place the crypto layer reaches down into the codec (`CodecError` and the `Reader` type come from `src/codec/reader.ts`); every decoder of a vote, a proposal, a commit, a validator set, a hello, a handshake signature, an authority or a transaction calls these two where it used to call `fixed` with a constant. The encoding is self-delimiting: a reader that knows nothing about the chain's scheme can still walk the bytes, and the tag costs one byte where a length prefix would cost four.

**`zeroSignature(tag)`** is all zeros of the scheme's signature size behind the tag, "for a stand-in that is never verified": consensus uses it for the proposal it builds around a block fetched from peers ([chapter 4](04-consensus.md)), and a review test uses it to corrupt a transaction.

**`interface KeyPair`** holds `scheme`, `seed`, `publicKey`, `secretKey` and `address`:

```ts
export interface KeyPair {
  readonly scheme: SchemeTag;
  readonly seed: Uint8Array;
  /** Tagged. */
  readonly publicKey: Uint8Array;
  /** Tagged. */
  readonly secretKey: Uint8Array;
  /** sha256(publicKey), tag included. Keys are too big to use directly as identifiers. */
  readonly address: Uint8Array;
}
```

**`generateSeed(scheme)`** draws 32 bytes from `node:crypto`'s `randomBytes` until the scheme accepts them, which is at once for ML-DSA-44 and Falcon-512 and all but a vanishing fraction of the time for secp256k1. **`keyPairFromSeed(seed, scheme)`** derives everything else and tags the keys, and for Falcon-512 remembers what it made:

```ts
export function generateSeed(scheme: SchemeTag = DEFAULT_SCHEME): Uint8Array {
  for (;;) {
    const seed = new Uint8Array(randomBytes(SEED_SIZE));
    if (impl(scheme).validSeed(seed)) return seed;
  }
}

/**
 * Falcon keys made lately, by seed. Making one takes some sixty milliseconds (a search for short polynomials that
 * starts over until it finds a pair), and a wallet, a node and the command line each make the key of a seed they
 * hold more than once. The other schemes take a fraction of a millisecond and are made each time.
 */
const madeKeys = new Map<string, KeyPair>();
const MADE_KEYS_MAX = 256;

/** Key generation is deterministic from the seed, so only the seed is ever stored. */
export function keyPairFromSeed(seed: Uint8Array, scheme: SchemeTag = DEFAULT_SCHEME): KeyPair {
  if (seed.length !== SEED_SIZE) throw new Error(`seed must be ${SEED_SIZE} bytes`);
  const s = impl(scheme);
  const remembered = s.tag === Scheme.falcon512 ? toHex(seed) : null;
  if (remembered !== null) {
    const made = madeKeys.get(remembered);
    // A copy of each array: what a caller does to its key does not reach the next one's.
    if (made) return { scheme: made.scheme, seed, publicKey: made.publicKey.slice(), secretKey: made.secretKey.slice(), address: made.address.slice() };
  }
  const { publicKey, secretKey } = s.keygen(seed);
  const pk = tagged(s.tag, publicKey);
  const pair: KeyPair = { scheme: s.tag, seed, publicKey: pk, secretKey: tagged(s.tag, secretKey), address: addressOf(pk) };
  if (remembered !== null) {
    if (madeKeys.size >= MADE_KEYS_MAX) madeKeys.delete(madeKeys.keys().next().value!);
    madeKeys.set(remembered, { ...pair, seed: seed.slice(), publicKey: pk.slice(), secretKey: pair.secretKey.slice(), address: pair.address.slice() });
  }
  return pair;
}
```

For ML-DSA-44 and secp256k1 the function is the four lines it always was: check the seed's size, generate, tag, hash the public key for the address. For Falcon-512 it keeps the last 256 key pairs it made in `madeKeys`, by the seed's hex, and a seed seen again is answered from there. A Falcon key takes about 60 ms to make (63 ms mean, measured) where the others take a fraction of a millisecond, and, as the comment says, a wallet, a node and the command line each expand a seed they hold more than once. Two details keep the memory from being a hazard. What is handed out is a copy of the public key, the secret key and the address, and what is kept is a copy of each too (the `seed` of the pair handed out is the caller's own array, as under every scheme), so a caller that overwrites its secret key (the test in `test/schemes.test.ts` fills one with zeros) changes nobody else's. And the map is bounded: at 256 entries the oldest goes. The key is still a function of the seed alone, so the memory changes how long a call takes and never what it returns.

Key generation is deterministic from the seed under every scheme (Falcon-512's signing is randomised; its key generation, given the 48 stretched bytes, is not), so `DESIGN.md` section 5 rules "persist the 32-byte seed only, with the scheme beside it in the keystore. Derive the keypair at startup." That is visible in the node's configuration: `NodeConfig` in `src/node/node.ts` takes a `nodeKeySeed` for the p2p identity and an optional `validatorSeed` for the consensus key (`null` for a full node that does not vote), and the constructor derives both with `keyPairFromSeed(seed, scheme)`, where `scheme` is `schemeTag(cfg.genesis.signatureScheme ?? 'ml-dsa-44')`. The keystore in [chapter 14](14-wallet-cli.md) encrypts seeds, never expanded keys, and records each key's scheme beside the ciphertext. The test helper `seedFor(label)` in `test/helpers.ts` makes a seed as `sha256('seed:' + label)` so every test validator has a reproducible key, and `makeTestnet` derives validator and node seeds from the chain id and the node index and expands them with the testnet's scheme. One seed under the three schemes gives three unrelated key pairs with three different addresses, which `test/schemes.test.ts` checks.

**`addressOf(publicKey)`** is `sha256(publicKey)`, over the tagged key.

**`type SignPurpose = 'vote' | 'proposal' | 'tx' | 'p2p'`** enumerates the four domains, and **`signContext(chainId, purpose)`** builds the context:

```ts
export function signContext(chainId: string, purpose: SignPurpose): Uint8Array {
  const ctx = new TextEncoder().encode(`${chainId}/${purpose}`);
  if (ctx.length > 255) throw new Error('sign context too long');
  return ctx;
}
```

The 255-byte limit is FIPS 204's, and `secpDigest` and `falconMessage` lean on it to fit the length in one byte. A chain id of up to about 245 bytes fits. For a chain named `demo`, `signContext('demo', 'vote')` is the nine bytes `64656d6f2f766f7465`, the ASCII of `demo/vote`. Callers build the context once and keep it: `src/consensus/privval.ts` stores `voteCtx` and `proposalCtx` in its constructor, `src/p2p/network.ts` stores `p2pCtx`, and `src/app/core/app.ts` stores the `tx` context.

Who signs and who verifies, by purpose:

| purpose | signer | message | verifier |
|---|---|---|---|
| `vote` | `PrivValidator.signVote` in `src/consensus/privval.ts` | `voteSignBytes(chainId, vote)` | consensus on every received vote; `verifyEvidence` in `src/consensus/evidence.ts`; the light client on commits |
| `proposal` | `PrivValidator.signProposal` | `proposalSignBytes(chainId, proposal)` | consensus on every received proposal; `verifyEvidence` on the two heads of duplicate-proposal evidence, over `proposalHeadSignBytes`, the same bytes made from a head |
| `tx` | `signTransaction` in `src/app/core/client.ts` (the wallet side) | the transaction body | `CoreApp` in `src/app/core/app.ts`, at mempool admission and in blocks, after refusing any signature tagged with another scheme than the chain's |
| `p2p` | `Network` in `src/p2p/network.ts` during the handshake | `handshakeSignBytes` over both hello messages, each carrying a fresh nonce (`DESIGN.md` section 3) | the other side of the handshake |

One scheme serves all four rows on a given chain, but a validator's consensus key, a node's p2p identity key and a user's account keys are separate key pairs; the context only prevents one *signature* from being read in another role.

**`sign(msg, secretKey, context)`** reads the tag from the secret key, signs with that scheme and tags the signature:

```ts
/** Sign with the scheme the secret key is tagged with; the signature carries the same tag. */
export function sign(msg: Uint8Array, secretKey: Uint8Array, context: Uint8Array): Uint8Array {
  const s = impl(secretKey[0] ?? 0);
  if (secretKey.length !== 1 + s.secretKeySize) throw new Error('bad secret key size');
  return tagged(s.tag, s.sign(msg, secretKey.subarray(1), context));
}
```

There is no scheme argument: a secret key knows what it is. It is never called with a raw object; the message is always a dedicated sign-bytes encoding such as `voteSignBytes` or `proposalSignBytes` from [chapter 3](03-types.md), or a transaction body.

**`verify(sig, msg, publicKey, context)`** never throws, and refuses a mismatch before any work:

```ts
/** False for a signature of another scheme than the key, or of a size that is not the scheme's. */
export function verify(sig: Uint8Array, msg: Uint8Array, publicKey: Uint8Array, context: Uint8Array): boolean {
  const scheme = schemeOf(publicKey);
  if (scheme === null || schemeOf(sig) !== scheme || !isPublicKey(publicKey) || !isSignature(sig)) return false;
  try {
    return impl(scheme).verify(sig.subarray(1), msg, publicKey.subarray(1), context);
  } catch {
    return false;
  }
}
```

The key's tag chooses the scheme. A signature tagged otherwise, an unknown tag, or a key or signature of the wrong size for its tag is `false` without a library being called, so a peer cannot make the node do work on garbage, nor pass a secp256k1 signature off against an ML-DSA-44 key. The `try/catch` turns any library exception on a malformed key or signature into "invalid"; a verifier that could throw would be a denial-of-service lever in a worker thread, where an uncaught exception kills the worker. Because the dispatch lives here, the verifier pool in the next file knows nothing about schemes, and a batch may even mix them.

### src/crypto/verifier.ts

Defines the job and the interface consensus, the network and the application depend on, and two implementations.

**`interface VerifyJob`** is one check: `sig`, `msg`, `publicKey`, `context`, all `Uint8Array`. **`interface Verifier`** has three methods:

```ts
export interface Verifier {
  verify(jobs: VerifyJob[]): Promise<boolean[]>;
  verifyOne(job: VerifyJob): Promise<boolean>;
  close(): Promise<void>;
}
```

`verify` is the batch form: it returns one boolean per job in order and never rejects a whole batch because one signature is bad. `verifyOne` is sugar for a single job. Both are asynchronous even in the inline implementation, so callers are written once and work with either. Everything above this layer takes a `Verifier` by dependency injection (`NodeConfig.verifier`, `CoreApp` options, `LightClient.trust`), which is what lets tests swap in a slow or inline one.

**`class InlineVerifier`** verifies on the calling thread:

```ts
/** Verifies on the calling thread. Used in tests and small simulations. */
export class InlineVerifier implements Verifier {
  async verify(jobs: VerifyJob[]): Promise<boolean[]> {
    return jobs.map((j) => verify(j.sig, j.msg, j.publicKey, j.context));
  }
  async verifyOne(job: VerifyJob): Promise<boolean> {
    return verify(job.sig, job.msg, job.publicKey, job.context);
  }
  async close(): Promise<void> {}
}
```

The whole test suite shares one instance (`export const verifier = new InlineVerifier()` in `test/helpers.ts`). A `Node` constructed without a verifier does not fall back to it: `src/node/node.ts` makes a `WorkerVerifier` of its own (`this.ownVerifier = cfg.verifier ? null : new WorkerVerifier()`) and closes it in `stop()`, so what `DESIGN.md` section 4 says, "The main thread never calls verify directly outside tests", holds for a node built from code as it does for one started by the CLI. Several nodes in one process should share one pool and pass it, which `src/cli.ts`, `scripts/localnet.ts` and the benchmarks do with a `WorkerVerifier` and the test helper does with the inline one.

**`class WorkerVerifier`** spreads batches across a fixed pool. Its state is the `workers` array (one slot per thread; a slot's worker may be replaced), an `inflight` count per slot, a `pending` map from job id to the promise callbacks and the slot that holds the job, a job id counter, a round-robin cursor and a `closed` flag. The constructor fills the slots:

```ts
  constructor(size = Math.max(1, cpus().length - 1)) {
    for (let i = 0; i < size; i++) {
      this.workers.push(this.spawn(i));
      this.inflight.push(0);
    }
  }
```

The default size is one fewer than the CPU count, leaving a core for the main thread (`DESIGN.md` section 4: "size = cpu count - 1"). The private **`spawn(index)`** creates one worker for a slot and wires its three events:

```ts
  private spawn(index: number): Worker {
    const w = new Worker(new URL('./verify-worker.ts', import.meta.url));
    w.on('message', (m: { id: number; results: boolean[] }) => {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      this.settle(p.worker);
      p.resolve(m.results);
    });
    // A worker that dies fails only the jobs it held, and is replaced so the pool keeps its size.
    const failed = (e: Error) => {
      if (this.workers[index] !== w) return;
      for (const [id, p] of this.pending) {
        if (p.worker !== index) continue;
        this.pending.delete(id);
        p.reject(e);
      }
      this.inflight[index] = 0;
      if (!this.closed) this.workers[index] = this.spawn(index);
    };
    w.on('error', failed);
    w.on('exit', (code) => {
      if (!this.closed) failed(new Error(`verification worker exited with code ${code}`));
    });
    // Workers must not keep the process alive on their own, only while a caller waits on them.
    w.unref();
    return w;
  }
```

The worker file is referenced by a `.ts` URL, which works because Node 24 strips types natively; there is no build step anywhere in this repository. A `'message'` answers one batch: look the id up, forget it, settle the slot, resolve. A `'error'` (an uncaught exception in the worker) or any `'exit'` while the pool is open runs `failed`, which rejects only the batches that slot held, zeroes its in-flight count and spawns a replacement into the same slot, so the pool keeps its size and the round-robin cursor never points at a dead thread. The exit code is not consulted: a worker that leaves with code 0 (its event loop ran dry, or something called `process.exit()` inside it) is just as gone as one that crashed, and the batches it held would otherwise wait forever, since nothing else ever resolves them. The first line of `failed` guards against a stale event from a worker that has already been replaced, and the `closed` check stops a pool that is shutting down from respawning. This is the resolution of review finding 40; before it, one worker's error rejected every pending job in the pool and the dead worker stayed in rotation, so later jobs sent to it never completed.

The `ref`/`unref` dance is the fix for the earlier review finding 34. A referenced worker keeps the Node process alive; an unreferenced one does not. Workers start unreferenced (the `w.unref()` at the end of `spawn`) so an idle pool never prevents exit, but the first job sent to a slot references its worker (`if (this.inflight[worker]!++ === 0) w.ref()` in `submit`) and the private `settle` unreferences it again when its last job completes:

```ts
  private settle(worker: number): void {
    if (--this.inflight[worker]! === 0) this.workers[worker]!.unref();
  }
```

Before the fix, a CLI command whose only pending work was a verification would exit before the answer arrived, with the promise never settled.

The private **`submit(jobs)`** posts one batch to the next worker round-robin and returns a promise keyed by id. If the pool is closed it rejects at once with `'verifier closed'`. **`verify(jobs)`** splits a batch so every worker gets a share:

```ts
  async verify(jobs: VerifyJob[]): Promise<boolean[]> {
    if (jobs.length === 0) return [];
    // Chunk large batches so every worker gets a share.
    const chunk = Math.max(1, Math.ceil(jobs.length / this.workers.length));
    const parts: Promise<boolean[]>[] = [];
    for (let i = 0; i < jobs.length; i += chunk) parts.push(this.submit(jobs.slice(i, i + chunk)));
    return (await Promise.all(parts)).flat();
  }
```

A batch of 1,500 transaction signatures on an 11-worker pool becomes eleven chunks of up to 137 jobs, posted to eleven workers at once, and the results are flattened back into the original order. This is why batching matters so much upstream: review finding 32 found that after an unrelated fix the application was handing the pool one signature at a time, running a cold block at single-thread speed (930 transfers per second); batching the block's uncached signatures first restored 6,300 per second on the build that made the fix. **`verifyOne(job)`** is `submit([job])` and takes the first result. **`close()`** settles everything before it stops the threads:

```ts
  async close(): Promise<void> {
    this.closed = true;
    const e = new Error('verifier closed');
    for (const p of this.pending.values()) p.reject(e);
    this.pending.clear();
    await Promise.all(this.workers.map((w) => w.terminate()));
  }
```

Every batch still in flight is rejected with `'verifier closed'`, the same error a `submit` after closing gets, so a caller awaiting a result across shutdown sees a rejection rather than a promise that never settles. The `closed` flag is set first, so the `'exit'` events the terminations produce do not trigger `failed` and respawn anything.

Each `postMessage` copies the job arrays into the worker (a signature, a key, the message and the context: about 4 KB per ML-DSA-44 transaction, under 2 KB per Falcon-512 one, a few hundred bytes per secp256k1 one) and copies only booleans back. The copying is a real cost but far below the verification itself.

A batch through the pool, step by step, for a block of 500 transactions on a pool of 4 workers:

1. The application collects the 500 uncached `VerifyJob`s and calls `verifier.verify(jobs)` once.
2. `verify` computes `chunk = ceil(500 / 4) = 125` and calls `submit` four times with `jobs.slice(0, 125)`, `(125, 250)`, `(250, 375)`, `(375, 500)`.
3. Each `submit` takes the next worker in round-robin order, increments that worker's `inflight` (calling `ref()` on the transition from 0), records the promise under a fresh `id`, and posts `{ id, jobs }`.
4. Each worker runs `verify` 125 times, about 100 ms of CPU each, in parallel, and posts `{ id, results }` back.
5. Each `'message'` handler looks the `id` up, deletes it, calls `settle` (decrementing `inflight` and calling `unref()` at 0), and resolves the promise with the 125 booleans.
6. `Promise.all` waits for all four, `.flat()` joins them in submission order, and the application gets 500 booleans in the order it sent the jobs.

The main thread was free for the whole of step 4; consensus timers and incoming votes ran as usual. Had the application instead called `verifyOne` 500 times in a loop awaiting each, the pool would have been used one worker at a time, which is precisely what review finding 32 observed.

Failure modes worth knowing:

- A worker that dies takes the batches it held with it: those promises reject with the worker's error, and the caller decides whether to resubmit. Nothing is retried automatically. Worker errors should not happen in practice, because `verify` in `keys.ts` catches everything the library can throw, so this is a recovery path for the unexpected (an out-of-memory in the thread, a killed thread), not for bad signatures, which are ordinary `false` results.
- A batch is rejected as a whole, not per job; `Promise.all` in `verify` then rejects the caller's whole call even if the other chunks succeeded.
- A worker that exits while the pool is open is replaced whatever its exit code, and the batches it held are rejected with `verification worker exited with code N`. The worker script never exits on its own, so this arises only when something ends the thread.
- `close()` rejects what is pending and then terminates; a `submit` after `close()` rejects immediately.

### src/crypto/verify-worker.ts

The body of each worker thread, seventeen lines with its header comment:

```ts
import { parentPort } from 'node:worker_threads';
import { verify } from './keys.ts';
import type { VerifyJob } from './verifier.ts';

interface Request {
  id: number;
  jobs: VerifyJob[];
}

parentPort!.on('message', (req: Request) => {
  const results = req.jobs.map((j) => verify(j.sig, j.msg, j.publicKey, j.context));
  parentPort!.postMessage({ id: req.id, results });
});
```

It imports the same `verify` as the inline verifier, so the two implementations cannot disagree. The `import type` of `VerifyJob` is erased, so the worker does not load `verifier.ts` and does not try to construct a pool of its own. The `id` is echoed back so the main thread can match an answer to its promise regardless of the order in which workers finish.

## How it is tested

`test/units.test.ts`, `describe('keys and signatures')`, has three cases, all on a key derived from `seedFor('k')` with the default scheme, so under `CHAIN_SCHEME=secp256k1` or `CHAIN_SCHEME=falcon-512` the same three cases run on that scheme.

**`signs deterministically, or with fresh randomness under Falcon, and binds the context`** signs the same message twice and asserts the signatures are byte-identical unless the key is a Falcon-512 one, where they must differ, and that the second verifies as the first does; then it checks that the signature verifies under its own context and fails under `signContext('c', 'vote')` (different purpose), `signContext('other', 'tx')` (different chain) and a different message. This is the domain-separation guarantee in four lines:

```ts
    expect(verify(s1, msg, kp.publicKey, ctx)).toBe(true);
    expect(verify(s1, msg, kp.publicKey, signContext('c', 'vote'))).toBe(false);
    expect(verify(s1, msg, kp.publicKey, signContext('other', 'tx'))).toBe(false);
    expect(verify(s1, new Uint8Array([0]), kp.publicKey, ctx)).toBe(false);
```

**`derives the same key from the same seed and addresses are hashes`** proves `keyPairFromSeed` is deterministic and that `addressOf` is `sha256` of the tagged public key.

**`verifies in worker threads`** builds a two-worker `WorkerVerifier`, makes five valid signatures, zeroes the first eight bytes of the third (its tag among them, so it is refused as a signature of no known scheme), and asserts the pool returns `[true, true, false, true, true]`. With two workers and five jobs the chunk size is three, so the batch is split across both workers and reassembled in order; the corrupted signature proves that a bad job yields `false` rather than an exception or a rejected batch. The pool is closed in a `finally`.

`test/schemes.test.ts` is the suite for the schemes beside the default and for the tags, seven cases, the last of them run once for secp256k1 and once for Falcon-512:

- **`signs and verifies under each scheme, with tagged keys and signatures that tell them apart`** loops over the three schemes: the key pair reports its scheme, the public key and the signature start with the tag and are `publicKeySize` and `signatureSize` bytes long, the signature verifies under its context and fails under another purpose, another message and a flipped bit, signing twice gives identical bytes under ML-DSA-44 and secp256k1 and other bytes under Falcon-512, the second signature verifying in every case, and a key and a signature written with `fixed` come back through `decodePublicKey` and `decodeSignature`. Then one seed is expanded under the three schemes: three different addresses, and each key verifies its own signature and neither of the others'. `isPublicKey` refuses a truncated key, and the decoders throw `unknown signature scheme 9` and `unknown signature scheme 0` on tags nothing claims.
- **`takes a Falcon key only with its header and every number in range, a signature only whole, and makes a key once for a seed`** is the Falcon-512 case. The tagged sizes are 898, 1,282 and 667 bytes, and eight signatures of one message are all 667 long, which is the padded form at work. A key with another header byte (`0x0a`, Falcon-1024's, `0x00` or `0x08`) is not a public key. With the first, the 256th or the last of the 512 numbers set to q = 12,289 or to 16,383, all fourteen bits, `isPublicKey` refuses the key and `verify` returns false; set to 12,288, the largest allowed, it is a key, decodes, and does not verify this signer's signature. A key one byte short or one byte long is refused. A signature cut to 666 bytes, lengthened by one, with a bit flipped in its padding, its header or its nonce, or all zeros behind the tag, does not verify. A signature over the context `ab` and the message `c` does not verify for the context `a` and the message `bc`, which is `falconMessage`'s length byte. Last, the memory of made keys: a key pair is made from a seed and its secret and public keys are filled with zeros; the pair made next from the same seed has the same public key, and after that one's arrays are zeroed too, a third has it still, an address that is the hash of its key, and a secret key that signs. Fifty more for that seed then take less time together than making the key took, which they could not if the search for it were run again. The case ends on a fixed vector, the address of the key the seed of thirty-two 7s makes, so that a change in the library or in the seed stretch that moved any key would be seen.
- **`refuses the high-S twin of a secp256k1 signature, so no one but the signer can make a second valid one`** takes a valid signature, replaces `s` with `n - s` using the curve order from noble, and asserts the original verifies and the twin does not.
- **`keeps each key's scheme in the keystore, reads a version 1 file as ML-DSA-44 and writes it as version 2`** adds one key of each of the three schemes to a keystore, reopens it and checks each comes back with its scheme, the Falcon-512 one as the key its seed makes and able to sign; then sets the file's version to 1 and deletes the `scheme` field from one key by hand, as a file written before there were two schemes lacks it, and checks the key reads as ML-DSA-44, that reading left the file alone and that the next `add` writes it as version 2 with every key's scheme named, also from a handle whose version 1 file was removed after it was opened; a key with no scheme in a version 2 file is refused as damaged ([chapter 14](14-wallet-cli.md)).
- **`refuses a genesis whose validator keys are not of the scheme it names`** calls `genesisState` with an ML-DSA-44 key under `signatureScheme: 'secp256k1'` and with a secp256k1 key under no scheme at all, expecting `/not a secp256k1 key/` and `/not a ml-dsa-44 key/`, and checks that the matching cases set `state.scheme` ([chapter 3](03-types.md)).
- **`runs on its keys end to end and refuses keys and signatures of another scheme`** is declared under `describe.each` and so runs twice, as `a chain on secp256k1` and `a chain on falcon-512`. It starts a four-validator testnet with that scheme, waits for height 3, and checks the chain state's and the node key's scheme, that `signatureSize` of the scheme is 65 or 667, that every signature in a stored commit is of that size and at least three are there, and that the RPC `status` reports the scheme's name. It then creates an account with a key of the chain's scheme, and has the application refuse an ML-DSA-44 authority key (`must be a secp256k1 key`, or `a falcon-512 key`), an ML-DSA-44 consensus key in a `validatorCreate` (`consensus key must be a ... key`), and an ML-DSA-44 signature relabelled with the address of an account of the chain's scheme (`signature of another scheme than the chain uses`, [chapter 11](11-application.md)).

`test/review.test.ts`, **`settles pending verifications when the worker pool closes`**, is the regression for review finding 40's second half. It builds a one-worker pool, submits a batch of 500 copies of one valid job (several hundred milliseconds of work for a single thread), attaches a `rejects.toThrow(/verifier closed/)` expectation *before* calling `close()`, so that the rejection is observed rather than unhandled, then closes the pool and awaits the expectation. Before the fix that promise never settled. Its neighbour, **`replaces a verification worker that dies, failing only the jobs it held`**, builds a one-worker pool, queues 300 `verifyOne` calls, then reaches into the pool and calls `terminate()` on the worker, which ends it with exit code 1. At least one of the pending promises rejects with `/exited/`, and a fresh `verifyOne` on the same pool resolves `true`: the replacement in the same slot answers it.

`test/network.test.ts`, **`delivers a message sent the instant a peer connects, while the other side is still verifying the handshake`**, wraps the inline verifier in a custom `Verifier` whose `verifyOne` sleeps 100 ms. It exists to reproduce review finding 33 (a frame arriving while the handshake signature was still in the pool was dropped), and it shows that the `Verifier` interface is the seam the network depends on: any object with `verify`, `verifyOne` and `close` will do.

Every other suite depends on this layer through the shared `InlineVerifier` in `test/helpers.ts` and through `keyPairFromSeed`, `sign` and `signContext`, which the engine, recovery and sync tests use to forge conflicting votes for evidence. `test/review.test.ts`, **`does not let a cached verification vouch for different signature bytes`**, replaces a valid signature with `zeroSignature(DEFAULT_SCHEME)` and checks the application rejects it on both a warm and a cold node (review finding 2). Its neighbour, **`accepts both valid signatures a key can make over one body, whichever was seen first`**, needs a second valid signature over one body. Under ML-DSA-44 it strips the tag from the secret key, signs the body with noble's hedged signer and re-tags the result, a second valid signature the deterministic signer would never produce; under Falcon-512 it signs again, which is enough. It is declared with `it.skipIf(DEFAULT_SCHEME === Scheme.secp256k1)`: a secp256k1 key holder can make a second low-S signature too, with another nonce, but the test does not build one, so the case is not exercised under that scheme. It is the one test the suite skips under `CHAIN_SCHEME=secp256k1` (33 files; 346 tests under ML-DSA-44 and under Falcon-512, 345 run and one skipped under secp256k1).

`test/review4.test.ts`, **`makes a verifier pool of its own when it is given none, and closes it when it stops`**, creates a one-validator `Node` with no `verifier` in its configuration, checks that `node.verifier` is a `WorkerVerifier`, lets it reach height 2 so that blocks are signed and checked through the pool, stops the node, and asserts that a `verify` on the pool afterwards rejects with `/closed/`.

`bench/crypto.bench.ts` measures, for each scheme in turn, `keyPairFromSeed`, `sign`, inline `verify`, `WorkerVerifier.verify` over 256 signatures and the round trip of `verifyOne`, then `sha256` over 2.5 KB; it also prints the tagged sizes. On an Apple M4 Pro with 11 verification threads:

| benchmark | ML-DSA-44 | secp256k1 |
|---|---|---|
| public key / signature / secret key, tag included | 1313 / 2421 / 2561 B | 34 / 65 / 33 B |
| `keyPairFromSeed` | 1,479/s (0.68 ms) | 5,008/s (0.20 ms) |
| `sign`, 256-byte message | 351/s (2.85 ms) | 4,296/s (0.23 ms) |
| `verify`, inline | 1,130/s (0.89 ms) | 1,367/s (0.73 ms) |
| `WorkerVerifier.verify`, 256 signatures on 11 threads | 7,781/s (32.9 ms per 256) | 9,188/s (27.9 ms per 256) |
| `WorkerVerifier.verifyOne`, round trip | 940/s (1.06 ms) | 1,261/s (0.79 ms) |

`sha256` over 2.5 KB runs at 784,962 per second. Signing is where secp256k1 is an order of magnitude cheaper, twelve times, and key generation more than three times; verification, the operation the node performs by the thousand, is only about a fifth faster, because both schemes run in pure JavaScript. Through the pool that is 129 microseconds per ML-DSA-44 signature and 109 microseconds per secp256k1 one across 11 threads.

A later run, of 2026-12-03, has the third scheme. It was made on the same machine (Apple M4 Pro, node v24.13, pure JavaScript, a 256-byte message, `npm run bench -- crypto`), and its ML-DSA-44 and secp256k1 figures are that day's, not the table's above; ML-DSA-44 signing in particular is a rejection loop whose mean moves from run to run. Since Falcon-512 remembers the keys it makes, the benchmark now gives `keyPairFromSeed` a seed it has not seen each time, for every scheme.

| benchmark, mean | ML-DSA-44 | secp256k1 | Falcon-512 |
|---|---|---|---|
| public key / signature / secret key, tag included | 1313 / 2421 / 2561 B | 34 / 65 / 33 B | 898 / 667 / 1282 B |
| `keyPairFromSeed` | 0.85 ms | 0.20 ms | 63 ms |
| `sign`, 256-byte message | 8.0 ms | 0.22 ms | 1.47 ms |
| `verify`, inline | 0.83 ms | 0.73 ms | 0.49 ms |
| `WorkerVerifier.verify`, 256 signatures on 11 threads | 30.9 ms | 28.2 ms | 14.9 ms |

Falcon-512 verifies fastest of the three, inline and through the pool, where 256 signatures take half the time of either other scheme. It signs in under a fifth of ML-DSA-44's time in this run and nearly seven times secp256k1's. Its key generation is the outlier: 63 ms, about seventy times ML-DSA-44's and three hundred times secp256k1's, which is what `madeKeys` is for.

## Limitations and ideas

Known simplifications:

- A batch on a worker that dies is rejected, not retried; the caller must resubmit.
- Jobs are copied to workers by structured clone; there is no transfer of ownership and no shared memory.
- `bytesEqual` is not constant-time. That is fine for the values it compares today; it would not be fine for comparing secrets.
- Signing is synchronous and in pure JavaScript, about 3 ms per ML-DSA-44 signature (8 ms in the latest run), about 1.5 ms per Falcon-512 one and about 0.2 ms per secp256k1 one; a validator signs at most a few times per block, so this is acceptable, but a wallet signing thousands of ML-DSA-44 transactions would notice.
- A chain's scheme is fixed by its genesis. There is no migration from one scheme to another on a running chain, and no chain accepts more than one at once: the tag is a dispatch byte, not a negotiation.
- `falcon-512` is Falcon as submitted to NIST's third round and not FN-DSA. FIPS 206 is not final and is expected to be incompatible; the chain being prerelease, the scheme will be changed in place when it is, with no provision for chains begun on today's.
- Falcon-512 signing uses floating point and takes a time that depends on the key; the library does not claim constant time. A validator signs on a machine whose response times its peers can observe. Verification is whole-number arithmetic and is not affected.
- Falcon-512 signing is randomised, so a body signed twice is two transactions by `txHash`. Nothing in the chain needs otherwise, but a wallet that signs again where it meant to send again has sent another transaction by hash: a node that holds the first refuses it as `duplicate transaction`, and a node that met it first holds it in place of the first until one of the two lands.
- The memory of Falcon-512 key pairs (`madeKeys`) holds up to 256 secret keys in the process for as long as it runs; nothing clears it.
- secp256k1 verification is pure JavaScript, like ML-DSA-44's, and nearly as slow. A native binding would make the classical scheme far cheaper to check, as it is on most chains; nothing here uses one.

Exercises:

1. Write the test that review finding 40 did not: kill a worker from inside a job (a job whose `msg` is a sentinel that makes the worker call `process.exit(1)`), and assert that only that batch rejects, that the pool still has its size, and that a batch submitted afterwards succeeds on the replacement.
2. Make `verify` retry a chunk once on the replacement worker when its first attempt is rejected by a worker death, and argue whether a retry can ever change the answer for a signature.
3. Measure the structured-clone overhead: time `verify` on 256 jobs through the pool against 256 inline verifications divided by the thread count. Then try passing the job buffers as transferables and see what changes.
4. Add a `SignPurpose` for a new message type (say `'snapshot'`) and trace every place a context is built to see what would have to change. Note that nothing stops two purposes from using the same string; make `signContext` reject unknown purposes at runtime.
5. Add ML-DSA-65 as a fourth scheme (noble exports `ml_dsa65`): a tag, a `SchemeImpl` entry with its sizes, a name. Run the suite under `CHAIN_SCHEME=ml-dsa-65` and find the tests and fixtures that assume one of the three existing sizes, starting with `MAX_PUBLIC_KEY_SIZE` and `MAX_SIGNATURE_SIZE`.
6. Write a constant-time `bytesEqual` and benchmark it against the current one over 32-byte inputs.

## Where to next

[Chapter 3](03-types.md) uses these primitives to define what a validator set, a vote, a block, a commit, evidence, a proposal and the chain state are, and how each is encoded and hashed.
