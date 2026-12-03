# 5. Mempool and executor

This chapter covers the two pieces that sit between [consensus](04-consensus.md) and the application: the mempool (`src/mempool.ts`), where transactions wait to be put into a block, and the block executor (`src/node/executor.ts`), the only component that advances chain state. It also covers the interface the application implements (`src/app/types.ts`) and the small key-value application the engine tests run against (`src/app/kvstore.ts`). The mempool is fed by the [RPC](12-rpc.md) and by [p2p](06-p2p.md) transaction gossip, and feeds consensus through `reapTxs`. The executor is fed decided blocks by consensus and downloaded blocks by [sync](07-sync.md), persists through the [block store](10-store.md), and drives the real application of [chapter 11](11-application.md) through the interface defined here. The [node](08-node.md) constructs both and wires their callbacks.

## Concepts

### Transactions are opaque to the engine

A transaction is a byte string. The consensus engine never parses it; it hashes it (`txHash` in `src/types/block.ts` is `sha256(tx)`), checks its size, asks the application whether it is acceptable, stores it, gossips it, and eventually puts it in a block. What the bytes mean, whether a signature inside them is valid, whether an account has the balance it spends: all of that belongs to the application. `DESIGN.md` section 2 states the split: "Txs are opaque bytes to consensus."

### What a mempool is and why admission is checked

The *mempool* (memory pool) is the set of transactions a node has received but that are not yet in a block. Every node has its own; they are similar but not identical, because gossip takes time. When a validator becomes proposer it fills a block from its mempool.

Admission is checked for three reasons. The first is spam: a node that stored and forwarded every byte string anyone sent it would be a free amplifier for garbage. The second is dead transactions: a transaction that can never execute (bad signature, insufficient balance, an expiration already passed) would still take block space. This chain charges a transaction that fails in a block the fees it states ([chapter 11](11-application.md)), but only where its signers agreed to them and can pay, so one with a bad signature or a payer without the balance would still fill blocks for nothing. The third is gossip loops: nodes forward what they accept, so the same transaction would circulate forever unless each node remembered what it had seen. The application's `checkTx` answers the first two; a bounded *seen cache* of hashes answers the third. This is the CometBFT model: `CheckTx` at admission, a cache of recent hashes, and a *recheck* of everything still pending after each block, because validity depends on state and state just changed.

Ordering is first in, first out: a block takes the oldest transactions first, since a later one may spend what an earlier one brought. CometBFT's default mempool is also FIFO; fee-priority ordering of what goes into a block is an optional feature there and not implemented here. What a transaction pays counts in one place only. When the pool holds more than its limits allow, which happens only after the node has lowered them, the transactions that pay least for each byte are put out first (`settle`, below).

### The consensus / application split (ABCI)

Cosmos separates the consensus engine from the application through ABCI, the Application Blockchain Interface. The engine handles networking, consensus, mempool admission and block storage; the application handles the transaction format, state and state transitions, and tells the engine who the validators are. In Cosmos the two are separate processes talking over a socket; here they are one process and the interface is a TypeScript interface, `Application` in `src/app/types.ts`. The method names follow ABCI 2.0: `InitChain`, `CheckTx`, `FinalizeBlock`, `Commit`, `Info`. ABCI's `PrepareProposal`, `ProcessProposal` and vote extensions are not implemented: the engine builds blocks itself and the application sees a block only once it is decided.

### Deferred execution

The header of block `N` carries `appHash`, the hash of application state, and `lastResultsHash`, the Merkle root of transaction results. Both describe the state *after executing block N-1*, not block N. `src/types/block.ts` says why:

```ts
/**
 * Block header. Execution is deferred by one block: `appHash` and
 * `lastResultsHash` describe the state and the transaction results after
 * executing the *previous* block, because this block is proposed before
 * anyone has run it.
 */
```

The proposer assembles a block from the mempool and chain state and broadcasts it at once; nobody runs its transactions until it is decided. A validator checks the header's `appHash` against the chain state it already holds (chapter 4, `validateBlockStructure`). The cost is that a proof of a transaction's *result* needs the next header (`RPC-SYNC-PROOFS.md` section 2.1); the benefit is that proposing and validating are cheap and the application runs each block exactly once. This is the Tendermint model; Cosmos SDK chains work the same way.

### Validator set changes take effect at H+2

When the application returns validator updates from `finalizeBlock` for block `H`, they take effect at height `H+2`. Chain state therefore carries three sets, documented in `src/types/state.ts`:

```ts
 * Three validator sets are kept because set changes take effect two heights
 * after the block that requested them:
 *   lastValidators  signed block lastHeight
 *   validators      will sign block lastHeight + 1
 *   nextValidators  will sign block lastHeight + 2
 * This keeps the set that commits a block equal to the one named in its
 * header, and gives light clients one header's notice of every change.
```

The header of block `H+1` names `validatorsHash` (the set that signs it) and `nextValidatorsHash` (the set that signs `H+2`), so a light client sees every change one header before it happens, and the set that signs a block is always the one its own header names. The executor's `nextState` call is where the shift happens.

### The app hash and determinism

Every node runs the same blocks through the same application and must produce the same `appHash`, or the next proposal fails validation on the nodes that disagree and the chain halts. So the application must be deterministic: no wall clock, no randomness, no iteration order that depends on memory layout, integer arithmetic only. The key-value application sorts its entries before hashing for exactly this reason. The executor checks the hash on replay after a crash and refuses to start if it differs.

### Crash recovery

A node can die at any instruction. What has to hold on restart: no block is applied twice, no decided block is lost, and application state and chain state describe the same height. The executor's file header gives the persistence order:

```ts
 * Persistence order matters for crash recovery:
 *   1. app.finalizeBlock      (in memory, gives app hash and validator updates)
 *   2. save block, commit, new chain state   (fsync), and with them what
 *      the caller hands over to be written alongside (consensus: the height
 *      as it keeps it for evidence)
 *   3. app.commit             (app persists)
 * If the process dies between 2 and 3 the app is one block behind the chain
 * state on restart. `open` detects this through app.info() and replays the
 * missing blocks, checking that the app hash comes out the same.
```

Dying before step 2 loses nothing: the block was decided by the network and will be fetched by block sync, and the validator's own votes are protected by the signing guard of chapter 4. Dying between 2 and 3 is the case `replayToApp` handles. Dying after 3 is a clean state.

The header goes on to say when steps 2 and 3 are one write:

```ts
 * When the application keeps its state in the same store environment as the
 * chain (a node with its own CoreApp), steps 2 and 3 run inside one store
 * transaction (ExecutorDeps.transaction): both land or neither does, and the
 * device is flushed once per block instead of twice, which is most of what a
 * commit costs. The order inside it is the same, and so is the recovery: an
 * application that writes later than that, or elsewhere, is still never
 * ahead of the chain state.
```

Every store transaction ends with a flush to the device (`F_FULLFSYNC` on macOS), and the flush measured as the larger and by far the noisier part of a commit: the application's commit of a 500-transfer block at 192,000 accounts was 17 to 26 ms of LMDB's own work and 40 to 120 ms with the flush when this was measured (15 to 19 ms of LMDB's own work since the account history became a log, [chapter 11](11-application.md)). With steps 2 and 3 in separate transactions a block paid for two flushes; in one it pays for one, and the block and the application state it produced land atomically, so for such a node there is no "between 2 and 3" on disk. The case does not go away. An application that keeps its state somewhere else (the key-value application's JSON file, a `CoreApp` handed to the node with its own store) still commits after the chain store has, and a failure there leaves the chain's writes in place, so `open` still compares heights through `info()` and replays. `DESIGN.md` section 2 calls this the "crash recovery handshake" and section 4 confirms the order. The application's `info()` is the handshake: it reports the height and hash it last committed.

### Retention

A node need not keep every block. `RPC-SYNC-PROOFS.md` section 4.7 defines `retain.blocks`: after each commit, blocks below `lastHeight - blocks` are deleted, never below the newest snapshot height, so a node that joined by state sync and a node that serves snapshots both keep what they must, and never a block whose time is still within the evidence window of the last block, so evidence for it can still be checked against the validator set and time of its height. A node that joined by state sync holds something lighter below its lowest block: the headers of the heights the evidence window could still name, fetched at the join ([chapter 7](07-sync.md)) and kept without their blocks. They serve the same two lookups, the set a header names and its time, and they go the same way, once the window has moved past them. The executor's `prune` implements both, as `pruneBlocks` and `pruneHeaders`.

### One commit, end to end

Block 9 with three transactions is decided. `Consensus.decide` calls `applyBlock(block, commit, alongside)`, where `alongside` is a function that writes the height as consensus keeps it for evidence ([chapter 4](04-consensus.md)). The executor queues it behind any apply in flight, then: checks the height is `lastHeight + 1`; builds a `FinalizeBlockRequest` with the three transactions, the proposer's address, the addresses of every validator whose signature is in block 9's `lastCommit` (the signers of block 8), and any evidence translated to `{ kind, address, height }`; calls `app.finalizeBlock`, which returns the new app hash, three results and zero or more validator updates; computes the new chain state with `nextState` (height 9, block 9's hash and time, the app hash, the results root, the three sets shifted); saves, in one store transaction, the block with its commit and results, the new `nextValidators` set by hash and by height 11, and the state; runs `alongside`, in the same store transaction where the node holds the application; calls `app.commit`; swaps in the new state; prunes; marks the evidence committed and lets go of what the pool holds that is now too old; logs; removes the three transactions from the mempool and rechecks the rest; and calls the committed listeners, which in the node broadcast a `status` message with the new height and refresh the evidence age from the staking parameters. Consensus then stores a fuller commit if more precommits came in, waits `commitMs`, and starts height 10 with the chain state the executor just published.

## The code, file by file

Dependency order: `src/app/types.ts` has no dependencies beyond types; `src/app/kvstore.ts` implements it; `src/mempool.ts` depends on the interface; `src/node/executor.ts` depends on the interface and the mempool, plus the block store, the evidence pool and consensus's `StaleHeightError`.

### src/app/types.ts

The file header gives the call order and should be kept in mind when reading the executor:

```ts
 * Call order during normal operation:
 *   initChain       once, on a fresh data directory
 *   checkTx         for every transaction entering the mempool, and again
 *                   for everything still pending after each commit
 *   finalizeBlock   once per committed block, with all its transactions
 *   commit          immediately after, to persist
 *   info            on startup, so consensus can replay blocks the app missed
```

Every exported symbol:

- **`CheckTxOptions`**: one optional field, `admit?: () => string | null`. It is "Asked after the check's last wait, just before the transaction would go into the pending state: why the caller no longer takes it (the mempool paused or filled while it was checked), or null. A refusal leaves nothing behind." The mempool passes it from `addTx` (below); the recheck after a commit passes none.
- **`CheckTxResult`**: `{ ok: boolean; error?: string; fee?: bigint }`. The mempool stores the transaction only if `ok`, and returns `error` to the submitter. `fee` is "What the transaction pays in fees, for one that passed. The mempool reads nothing else of a transaction: when it holds more than it has room for, the ones that pay least for each byte go first. Left out, it counts as zero." The core application gives the sum of the fees the transaction's operations state ([chapter 11](11-application.md)); the key-value application gives none.
- **`TxResult`**: `{ ok: boolean; error?: string }`, one per transaction in a block. The executor hashes these into the results root (`resultsRoot` in `src/types/txproof.ts`, which encodes each as `u8 ok, string error`) and stores them with the block so the RPC can serve result proofs.
- **`Misbehavior`**: `{ kind: 'duplicateVote' | 'amnesia' | 'duplicateProposal' | 'falseCitation'; address: Uint8Array; height: bigint }`, "A validator proven at fault by evidence in the block, for the app to slash: two votes in one place, two proposals for one round, a lock forgotten, or a prevote on a majority that never was." The executor resolves evidence to this form so the application never parses votes; the kind is passed on because an application may punish them differently.
- **`FinalizeBlockRequest`**: `height`, `time` (the proposer's block time, the application's only clock), `txs`, `proposerAddress`, `lastCommitSigners` ("Addresses whose precommits were included in this block's lastCommit. For rewards.") and `misbehavior`. Compare ABCI's `RequestFinalizeBlock`, which carries the same information as `decided_last_commit` and `misbehavior`.
- **`FinalizeBlockResult`**: `appHash`, `txResults` (same length and order as `txs`), `validatorUpdates` (`ValidatorUpdate` from chapter 3: public key and power, power 0 removes).
- **`InitChainResult`**: `appHash` and optional `validators`; "If non-empty, replaces the genesis validator set." This is `STAKING.md` section 2.3: the core application derives the set from its own genesis (operators, consensus keys, self-bonds), and the engine's `Genesis.validators` is optional.
- **`Application`**: the five methods, all async. `checkTx(tx, opts?)` takes the optional `CheckTxOptions`; `info()` returns `{ lastHeight, lastAppHash }`.

`DESIGN.md` section 2 carries the same five methods as a sketch, without `checkTx`'s options. The interface hands the application a request it can consume without knowing the block format ("what the executor extracts from a decided block"), and lets `initChain` decline to supply validators.

### src/app/kvstore.ts

`KvStoreApp` is "a deliberately trivial application used to exercise the engine". Its transaction grammar is UTF-8 text: `key=value` sets a key; `val:<hex public key>:<n>` sets a validator's power to `n`, with 0 removing it. It keeps two maps, `committed` and `working`, a `lastHeight`, a `lastAppHash`, a `validators` map (public key to power) of the set as the application knows it, seeded from the genesis list in `initChain`, updated on every `commit` and kept in the snapshot file, the `pendingUpdates` of the block in progress, an optional JSON snapshot `file`, and a public `slashed` list of every `Misbehavior` it was given, which the evidence tests read.

The app hash:

```ts
  private hashOf(m: Map<string, string>): Uint8Array {
    const entries = [...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return sha256(
      encode((w) =>
        w.array(entries, (w, [k, v]) => {
          w.string(k);
          w.string(v);
        }),
      ),
    );
  }
```

Sorted entries through the deterministic codec, then `sha256`: every node that applied the same blocks reports the same hash, whatever order the keys were inserted in. The initial hash is `sha256` of nothing.

`parse(tx)` decodes with `TextDecoder('utf-8', { fatal: true })` so invalid UTF-8 is an error rather than replacement characters, then recognises the two forms and validates the public key with `isPublicKey` (a known scheme tag followed by exactly that scheme's key, which for secp256k1 must also be a point on the curve and for Falcon-512 have its numbers in range, [chapter 2](02-crypto.md)), that the key is of the scheme the validator set's keys are of, and that the power is decimal digits. The scheme is read from the first key of the application's `validators` map, "which the set's own keys show", and a key of the other one is refused as `key must be a <scheme> key`; an application whose map is empty has nothing to compare with and takes either. `checkTx` is `parse` and nothing more. The one thing `parse` reads from the state is that scheme, which no block changes (every member is of it and the last member cannot be removed), so the post-commit recheck can never evict anything for this application. `initChain` loads `genesis.appState` as a JSON object of string keys into `committed`, persists, and returns the app hash with no validators (the engine uses the genesis list). `finalizeBlock`:

```ts
  async finalizeBlock(req: FinalizeBlockRequest): Promise<FinalizeBlockResult> {
    this.working = new Map(this.committed);
    for (const m of req.misbehavior) this.slashed.push(m);
    // One update per key per block (the last wins). Each is tried on the set as the block has made it so far, and
    // the transaction fails if the engine would refuse the set that results: a removal of a validator it does not
    // have, a set left empty, or a total power beyond the engine's limit. The engine halts on such an update.
    const updates = new Map<string, ValidatorUpdate>();
    const set = new Map(this.validators);
    let total = 0n;
    for (const power of set.values()) total += power;
    const txResults = req.txs.map((tx) => {
      const p = this.parse(tx);
      if (p.kind === 'bad') return { ok: false, error: p.error };
      if (p.kind === 'set') {
        this.working.set(p.key, p.value);
        return { ok: true };
      }
      const k = toHex(p.update.publicKey);
      const { power } = p.update;
      if (power === 0n && !set.has(k)) return { ok: false, error: 'unknown validator' };
      if (power === 0n && set.size === 1) return { ok: false, error: 'the last validator cannot be removed' };
      const next = total - (set.get(k) ?? 0n) + power;
      if (power > 0n && !set.has(k) && set.size >= MAX_VALIDATORS) return { ok: false, error: `the set already holds the limit of ${MAX_VALIDATORS} validators` };
      if (next > MAX_TOTAL_POWER) return { ok: false, error: `total power ${next} would exceed the limit ${MAX_TOTAL_POWER}` };
      total = next;
      if (power === 0n) set.delete(k);
      else set.set(k, power);
      // A validator added and removed within the block was never the engine's to remove.
      if (power === 0n && !this.validators.has(k)) updates.delete(k);
      else updates.set(k, p.update);
      return { ok: true };
    });
    this.pendingUpdates = [...updates.values()];
    this.working.set('__height', req.height.toString());
    this.lastHeight = req.height;
    return { appHash: this.hashOf(this.working), txResults, validatorUpdates: this.pendingUpdates };
  }
```

Even a toy application has to respect what the engine demands of the update list (`applyUpdates` and the `ValidatorSet` constructor in chapter 3), or the executor throws while applying a decided block and consensus halts. So each `val:` transaction is tried against `set`, a working copy of the application's `validators` map as the block's earlier transactions have left it, with `total` its total power, and the transaction fails if the engine would refuse the set that results. A removal (`power 0`) of a validator the working set does not hold fails as `'unknown validator'`, where the engine would say `'cannot remove unknown validator'`. A removal of the only validator left fails as `'the last validator cannot be removed'`, where the engine would say `'updates would empty the validator set'`. An addition to a set that already holds `MAX_VALIDATORS` members fails with `the set already holds the limit of 2000 validators`, where the `ValidatorSet` constructor would say `2001 validators exceed the limit 2000`. An update that would take the total power past `MAX_TOTAL_POWER` fails with `total power ... would exceed the limit ...`, where the `ValidatorSet` constructor would refuse the set. The last of the engine's refusals is met earlier, in `parse`: `nextState` throws on an update whose key is not of the chain's scheme ([chapter 3](03-types.md)), so a `val:` transaction with such a key is refused as `key must be a <scheme> key`, in `checkTx` and, since `finalizeBlock` parses each transaction again, in a block, where it fails and adds no update. `test/review5-app.test.ts`, `refuses a validator key of another scheme than the set's`, sends one such transaction through `checkTx` and then in a block ahead of a good one: the first fails, the second succeeds, and the block's updates hold the second key alone. A transaction is the right place for these refusals: each is the sender's mistake, and a failed result is what a mistake costs.

The update list is kept apart from the working set because the engine wants one entry per key, and a removal only of a validator it knows (an update with power may bring a new one). Two `val:` transactions for one key in a block would be a duplicate address in the updates, so they are coalesced in the `updates` map and the last one wins. A key the committed set does not hold that is added and then removed within the block gets no entry at all: both transactions succeed, and the engine, which never held that validator, is told nothing.

The working copy starts as a copy of the committed map, so a block's effects are invisible until `commit()` promotes `working` to `committed`, applies the pending updates to the `validators` map, recomputes the hash and persists. Writing `__height` means the app hash changes every block even when the block is empty, which gives the tests a hash that moves. `lastHeight` is set in `finalizeBlock`, before `commit`, so `info()` between the two would report the new height with the old hash; the executor only calls `info()` at startup, after a restart, when the two are consistent again because `persist()` runs in `commit`. `persist()` writes `{ height, entries, validators }` as JSON through `writeAtomic` from `src/store/files.ts` (temp file, fsync, rename), so a crash mid-write leaves the old snapshot rather than a torn one. The `validators` map is in the snapshot, as pairs of key hex and decimal power, because `initChain` does not run again for an application reopened from its file, and without the set every removal would be refused as `'unknown validator'`; a file written before the set was kept has none to give back, and the constructor refuses it with `<file> was written before the validator set was kept in it and cannot be used: remove the data directory and sync again`, since an empty set in its place would refuse every removal and pass totals the engine does not accept. This is the toy; the core application of chapter 11 persists through LMDB. `get(key)` reads the committed map and is what the tests use to observe that a transaction landed.

### src/mempool.ts

**`MempoolOptions`**: `maxTxs` (10 000), `maxBytes` (64 MiB, the most bytes of transactions the pool holds: the count alone would let in ten thousand of the largest, 10 GiB), `maxTxBytes` (1 MiB; the node passes the smaller of that and four bytes under half the chain's block size, so that an admitted transaction always fits the half of a block the builder keeps for transactions, [chapter 8](08-node.md)), `cacheSize` (100 000 hashes). **`AddTxStatus`** is `'added' | 'seen' | 'invalid' | 'full' | 'too-large' | 'paused'` and **`AddTxResult`** carries the status, the hash (for `too-large` a getter that works it out only when it is read), and the application's error for `invalid`, for `paused` the reason the pool is not admitting, or for `full` whether the pool is simply full or full at a limit that was lowered. `Node.submitTx` returns this result, and the RPC's `broadcastTx` method answers from it.

**`Mempool`** extends `EventEmitter` with two typed events. `tx: [hash, tx, source]` is emitted on every admission; `Node.init` listens and broadcasts an inventory announcement to every peer except `source`, the peer the transaction came from. `evicted: [count]` is emitted when a pass started by `shed` (below) put transactions out, which is what lowered limits lead to, and the node logs it. State: `txs`, a `Map` from hex hash to bytes whose insertion order is the FIFO order; `fees`, a `Map` from hex hash to what the transaction pays, as the application's check gave it, with no entry for one the check gave nothing or zero for; `cache`, a `Map` from the hex hashes seen lately to the place in the ring that stands for each; `cacheOrder` and `cacheHead`, the ring itself, the hashes in the order they came and the position of the oldest, which let the cache evict its oldest entry; `reserved`, the number of checks the application has admitted that are not in the pool yet, each holding a place; `pausedReason`, null while the pool admits and otherwise the reason it does not; `pooledBytes` and `reservedBytes`, the bytes of the pooled transactions and of those that hold a place; `limit`, how many transactions the pool admits up to just now, `maxTxs` unless the node has lowered it, and `byteLimit`, the same share of `maxBytes`; `settling`, the promise of the last pass over the pool, behind which the next one waits (`update`, below); `whenNoneReserved`, the passes waiting for the checks that hold a place to be done with it; `shedQueued`, true while a pass that `shed` started has not begun its work.

- `size`: pending count.
- `has(hash)`: in the pool.
- `seen(hash)`: in the cache or in the pool (the private `known(key)`). The cache holds the most recent `cacheSize` hashes given to `addTx` and kept: pooled, rejected as invalid, or since committed. It forgets by age, whether or not the transaction is still in the pool, which is why the pool is asked as well: "the cache may have let go of a transaction that is still pooled", and a pooled transaction must be neither checked nor announced a second time. `addTx`'s duplicate check asks the same question. The node's inventory handler fetches only hashes that are not seen.
- `get(hash)`: the bytes, for serving a peer's fetch.
- `remember(key)` (private): add to the cache, and once the cache holds `cacheSize` hashes, forget the oldest to make room. `forget(key)` (private) takes a hash out again when nothing was decided about it.

```ts
  private remember(key: string): void {
    if (this.cache.has(key) || this.opts.cacheSize === 0) return;
    if (this.cacheOrder.length < this.opts.cacheSize) {
      this.cache.set(key, this.cacheOrder.push(key) - 1);
      return;
    }
    // Full: the newest takes the oldest's place. Shifting an array of this size for every transaction instead cost
    // a node under load a twelfth of its time (docs/benchmarks.md section 4.13).
    const place = this.cacheHead;
    // The hash at this place leaves the cache only if this is still its place. One that was forgotten and came
    // again stands further on, and the place it left behind must not take it out early.
    const oldest = this.cacheOrder[place]!;
    if (this.cache.get(oldest) === place) this.cache.delete(oldest);
    this.cacheOrder[place] = key;
    this.cache.set(key, place);
    this.cacheHead = (place + 1) % this.opts.cacheSize;
  }

  /**
   * Forget a hash nothing was decided about, so its next submission is checked again. Its place in the ring stays
   * behind unused until the ring comes round to it.
   */
  private forget(key: string): void {
    this.cache.delete(key);
  }
```

`cacheOrder` is a ring, an array of fixed length used in a circle. Until the cache is full a hash is appended, and `cache` records the place it was given. From then on `cacheHead` is the position of the oldest hash: the new hash is written over it and the head moves on one place, wrapping at `cacheSize`, so the next oldest is under it. Each step costs the same whatever the size. The first version appended to the array and removed the oldest with `cacheOrder.shift()`, which moves every remaining element down one place: with 100,000 hashes that is 100,000 moves for each transaction once the cache is full. A profile of a ten-minute run found the shift taking about 8% of the node's CPU from the 100,000th transaction on. A `cacheSize` of 0 means no cache: nothing is remembered.

The place recorded in `cache` is what keeps the ring and the map in step. Where `addTx` forgets a hash (after a `checkTx` that threw, or a refusal as `full` or `paused` once the check has run) `forget` deletes it from `cache` only, and its name stays written at its old place in `cacheOrder`. If the same hash is given again, `remember` gives it a second, newer place and records that one. When the head reaches the older place, the hash written there leaves the cache only if that place is still the one `cache` holds for it (`this.cache.get(oldest) === place`); here it is not, so the hash stays until the head reaches its newer place, as long as any other hash would. With `cacheSize` 3, a transaction X whose first check threw and which is then admitted, followed by A and B, is still seen once B is in, and gone once C is. The place a forgotten hash left behind stands for nothing until the head passes it, so for that long the cache holds one hash fewer than `cacheSize`.

The pool's size is a dial the node turns as its heap fills ([chapter 8](08-node.md)): every pooled transaction holds its bytes and, in the core application, its writes in the pending state, so a node short of memory admits fewer.

```ts
  /** The most the pool may hold, whatever it admits up to just now. */
  get maxTxs(): number {
    return this.opts.maxTxs;
  }

  /** How many transactions the pool admits up to just now. */
  get currentLimit(): number {
    return this.limit;
  }

  /**
   * Admit up to this many transactions from now on (never more than maxTxs), and the same share of maxBytes. The
   * memory guard lowers it as the heap fills, since every pooled transaction holds its bytes and its writes in the
   * pending state. What the pool holds above the new limits is put out, the lowest fee for each byte first, as soon as the pass that
   * may be running is done (update), and the pending state rebuilt without it: a chain that has stopped committing
   * is where the memory is needed most. `evicted` is emitted with how many went.
   */
  setLimit(limit: number): void {
    this.limit = Math.max(0, Math.min(this.opts.maxTxs, Math.floor(limit)));
    this.byteLimit = this.opts.maxTxs === 0 ? 0 : Math.floor((this.opts.maxBytes * this.limit) / this.opts.maxTxs);
    this.shed();
  }

  /** Start a pass if the pool holds more than it admits up to; `evicted` is emitted with how many it put out. */
  private shed(): void {
    if (!this.over || this.shedQueued) return;
    // One pass waiting to begin is enough for all that lands above the limits until it does: it puts out whatever
    // is over them then. Without this, a thousand checks that held a place when the limits fell would each start
    // a pass of their own as they were pooled, and every pass checks the whole pool again.
    this.shedQueued = true;
    const pass = this.settling.then(() => this.settle([], () => void (this.shedQueued = false)));
    this.settling = pass.catch(() => {});
    // A failure here is the application's (a check that throws): the transactions stay pooled and the next commit's pass meets it.
    pass.then(
      (evicted) => void (evicted > 0 && this.emit('evicted', evicted)),
      () => void (this.shedQueued = false),
    );
  }
  private shedQueued = false;

  /** Passes waiting for the checks that hold a place to be done with it. */
  private readonly whenNoneReserved: (() => void)[] = [];

  /** Whether the pool holds more than it admits up to just now. */
  private get over(): boolean {
    return this.txs.size > this.limit || this.pooledBytes > this.byteLimit;
  }

  /** The passes over the pool, one after another: each begins the application's pending state again, so two at once would apply a transaction twice. */
  private settling: Promise<unknown> = Promise.resolve();

  /** Whether there is a place and the bytes for a transaction of this length, beside what is pooled and what holds a place. */
  private room(length: number): boolean {
    return this.txs.size + this.reserved < this.limit && this.pooledBytes + this.reservedBytes + length <= this.byteLimit;
  }

  /** Whether a transaction arriving now could be admitted: not paused, and room under the limits for one byte at least. */
  get accepting(): boolean {
    return this.pausedReason === null && this.room(1);
  }
```

`setLimit` clamps to between zero and `maxTxs` and rounds down, and sets `byteLimit` to the same share of `maxBytes`: half the places is half the bytes. Then it calls `shed`. If the pool now holds more than it admits (`over`: more transactions than `limit` or more bytes than `byteLimit`) and no pass of `shed`'s is already waiting to begin, `shed` queues a pass with no committed transactions, as `update` (below) does, behind `settling`, which puts out what the limits have no room for. `shedQueued` is set when the pass is queued and cleared by the `begun` callback `settle` is given, once the pass is past its wait for held places (and if the pass fails): "One pass waiting to begin is enough for all that lands above the limits until it does: it puts out whatever is over them then. Without this, a thousand checks that held a place when the limits fell would each start a pass of their own as they were pooled, and every pass checks the whole pool again." A `shed` called after the pass has begun queues another. The pass runs as soon as any pass already under way is done, not at the next commit: the limits are lowered because the heap is filling, and "a chain that has stopped committing is where the memory is needed most". `shed`, and `setLimit` with it, is synchronous and does not wait for the pass; when the pass ends having put something out, `evicted` is emitted with the count. A pass that fails does so because the application's `checkTx` threw; the rejection is swallowed here, the transactions stay pooled, and the next commit's pass meets the same failure where the executor can see it. A limit raised, or lowered to where the pool still fits, starts nothing. `addTx` calls `shed` as well, right after it has pooled a transaction: `over` counts what is pooled, not the places checks hold, so limits lowered while a check held its place may find the pool not yet above them, and it is the transaction's arrival in the pool that takes it there. `room(length)` is the one comparison with the two limits: a place free, counting the pool's size and the places held by checks in flight (`reserved`, below), and the bytes for a transaction of that length, counting the pooled bytes and those of the checks in flight. `accepting` is the question the node's inventory handler asks before fetching what a peer announces: there is no point fetching a transaction that would be refused. It asks `room` for a single byte, since the handler does not know the announced transaction's length; `addTx` asks it for the transaction's own. `fullReason` is the `error` of a `full` result, and it differs when the limit is lowered, because that refusal is the node's doing and not the transaction's, and the RPC answers it differently ([chapter 12](12-rpc.md)).

Admission can also be suspended as a whole. The node pauses the pool only at the memory guard's last level, when it is about to stop; what is pooled stays, is still reaped by the proposer and still rechecked after each commit, and only new admissions are refused:

```ts
  /** While paused nothing new is admitted (the node is shedding load); what is pooled stays and is still reaped. */
  get paused(): boolean {
    return this.pausedReason !== null;
  }

  pause(reason: string): void {
    this.pausedReason = reason;
  }

  resume(): void {
    this.pausedReason = null;
  }
```

```ts
  async addTx(tx: Uint8Array, source: string | null = null): Promise<AddTxResult> {
    // Before the hash: a transaction refused for its size costs nothing in proportion to it. Its hash is worked
    // out only if the caller reads it.
    if (tx.length > this.opts.maxTxBytes) {
      return {
        status: 'too-large',
        get hash() {
          return txHash(tx);
        },
      };
    }
    const hash = txHash(tx);
    const key = toHex(hash);
    if (this.pausedReason !== null) return { status: 'paused', hash, error: this.pausedReason };
    if (this.known(key)) return { status: 'seen', hash };
    if (!this.room(tx.length)) return { status: 'full', hash, error: this.fullReason };
    // Mark before the await so a concurrent duplicate is not checked twice.
    this.remember(key);
    // The application asks this again after its last wait, so a transaction refused here is not applied to its
    // pending state either. One it admits holds a place in the pool from that moment: the pool's size rises only
    // once the check has returned, and without the place a second check could be admitted to the same last one,
    // applied to the pending state and then refused as full with its writes left there.
    let holdsPlace = false;
    let refused: 'paused' | 'full' | 'passing' | null = null;
    const admit = () => {
      if (this.pausedReason !== null) {
        refused = 'paused';
        return this.pausedReason;
      }
      if (holdsPlace) return null;
      // A pass over the pool is waiting or under way: applied now, the transaction would be in the pending state
      // ahead of older ones not checked again yet, which might then pass on what it brought and fail in a block,
      // where they come first. It is checked again when the pass is done.
      if (this.passing) {
        refused = 'passing';
        return 'the pool is being checked again';
      }
      if (!this.room(tx.length)) {
        refused = 'full';
        return this.fullReason;
      }
      holdsPlace = true;
      this.reserved++;
      this.reservedBytes += tx.length;
      return null;
    };
    const release = () => {
      if (holdsPlace) {
        this.reserved--;
        this.reservedBytes -= tx.length;
        // A pass that waited for this goes on once the lines after this call have run: with the transaction pooled, if it is to be.
        if (this.reserved === 0) for (const go of this.whenNoneReserved.splice(0)) go();
      }
      holdsPlace = false;
    };
    try {
      let res: Awaited<ReturnType<Application['checkTx']>>;
      try {
        do {
          // Passes always end, and `passing` is down before the promise of the last one resolves.
          while (this.passing) await this.settling;
          refused = null;
          res = await this.app.checkTx(tx, { admit });
        } while (refused === 'passing');
      } catch (e) {
        this.forget(key); // nothing was decided about it; the next submission checks again
        throw e;
      }
      // Load shedding may have begun while it was checked: it is refused as one arriving now would be, neither
      // pooled nor gossiped, and forgotten, so it is checked again once the node admits again.
      // Not one that holds a place, though: the application applied it before the pause, and turned away now its
      // writes would stay in the pending state with no transaction in the pool to account for them.
      if (!holdsPlace && (this.pausedReason !== null || refused === 'paused')) {
        this.forget(key);
        return { status: 'paused', hash, error: this.pausedReason ?? 'paused while the transaction was checked' };
      }
      // A check that holds a place has room whatever came since. One that holds none (the application did not
      // ask, or refused the transaction before asking) is measured against the pool and the places others hold.
      if (refused === 'full' || (!holdsPlace && !this.room(tx.length))) {
        this.forget(key); // the pool filled while we checked; let the sender try again rather than hear "seen"
        return { status: 'full', hash, error: this.fullReason };
      }
      if (!res.ok) return { status: 'invalid', hash, error: res.error };
      release(); // the place it held becomes its place in the pool
      // Checked twice at once (the cache had let go of it, or holds nothing): it is pooled once and counted once.
      if (this.txs.has(key)) return { status: 'seen', hash };
      this.txs.set(key, tx);
      if (res.fee !== undefined && res.fee > 0n) this.fees.set(key, res.fee);
      this.pooledBytes += tx.length;
      this.emit('tx', hash, tx, source);
      // The limits may have been lowered while it held its place, with the pool not yet above them for a pass to start.
      this.shed();
      return { status: 'added', hash };
    } finally {
      release();
    }
  }
```

Order of the checks: size first, a comparison, so a transaction refused for its size costs nothing in proportion to it. Every result carries the hash, and the `too-large` one carries it as a getter, so the bytes are hashed only if the caller reads it. Then the transaction is hashed, whatever the pool's condition; then paused, so a pool that is not admitting does nothing beyond that hash and leaves no trace in the cache, and the reason travels back in `error` (the RPC turns it into `-32004`, [chapter 12](12-rpc.md)); then seen (in the cache or in the pool), full (`room`: the pool's size and the places held by checks in flight against `limit`, and their bytes with this transaction's against `byteLimit`), then the application. The hash is cached *before* the await so that a second copy arriving while `checkTx` runs is answered `seen` rather than checked again; that also means an `invalid` transaction stays in the cache and is not re-checked when a peer announces it again. A `checkTx` that *throws* (the verifier pool closed underneath it, say) decided nothing, so the `catch` has `forget` remove the hash from the cache before rethrowing; otherwise the transaction would be `seen` on this node for as long as the cache remembered it without ever having been judged, and a client resubmitting a perfectly good transaction would be told it was already known. The second `full` check, after the await, covers the pool filling, or its limit being lowered, while this transaction was being checked; because the hash was already cached, that refusal forgets it again, so a resubmission hears `full` (and `added` once there is room) rather than `seen` (review finding 38). The check before it does the same for a pause that began during the await, with one exception: a check that holds a place is not turned away as `paused`. The application applied its transaction before the pause, "and turned away now its writes would stay in the pending state with no transaction in the pool to account for them", so it is pooled all the same; one that had not been admitted when the pause began is refused by `admit` and answered `paused`. Both come before the application's verdict is looked at, so a transaction the pool would not take is refused as `paused` or `full`, which a sender may retry, whatever the application said.

The `admit` function handed to `checkTx` asks the same two questions, and a third (whether a pass over the pool is on, below), from inside the application, after its last wait and just before the transaction would be applied to the pending state (`CoreApp.checkTx` in `src/app/core/app.ts`; the key-value test app ignores the option): a transaction the pool no longer takes must not leave its writes there for later checks to run against. A transaction enters `txs` only when `addTx` resumes after `checkTx` has returned, so the pool's size alone would let two transactions checked at the same time both be admitted to the last place and both be applied to the pending state. That is what `reserved` prevents. An `admit` that finds room takes a place and the transaction's bytes (`holdsPlace`, `reserved++`, `reservedBytes += tx.length`), and every comparison with the limits, in `admit`, in `addTx` and in `accepting`, is `room`, which counts `txs.size + reserved` and `pooledBytes + reservedBytes`. The second of the two is therefore refused by its own `admit`, before the application applies it; `admit` notes the refusal in `refused`, and `addTx` answers `paused` or `full` from it and forgets the hash, whatever result the application made of the refusal. A check that holds a place has room whatever came since and is not measured again; one that holds none, because the application never asked or refused the transaction before asking, is measured against the pool and the places others hold. Just before a transaction is pooled the pool is asked once more whether it holds it, and answers `seen` if it does: with a cache of no entries, or one that has let go of a hash while its check was still running, the same transaction can be checked twice at once, and pooled a second time it would be counted twice in `pooledBytes` and taken off once. A place is given back on every way out: `release()` runs just before the transaction is pooled, when the place it held becomes its place in the pool, and again in the `finally`, where it does nothing unless the place is still held, which covers a transaction the application admitted and then found invalid and a `checkTx` that threw after admitting. When the last place is given back, `release` wakes the passes that wait for it (`whenNoneReserved`, `pass` below). They go on only after the synchronous lines that follow the `release()` call have run, "with the transaction pooled, if it is to be". A transaction that is pooled has its fee noted in `fees` when the check's result carried one above zero; nothing else of the result is kept, and each re-check that passes notes it afresh (`pass`, below). The last thing `addTx` does for a transaction it pooled is `shed` (above).

The third question is `passing`, which is true from the moment a pass over the pool begins (`settle`, below), its wait for held places included, until it has re-checked the last transaction. While it is true no check is admitted. `admit` answers 'the pool is being checked again' and notes `passing` in `refused`; the application returns that as a failed check, having applied nothing, and `addTx` does not take it for a verdict. The check runs in a loop: `while (this.passing) await this.settling` waits for the passes queued so far ("Passes always end, and `passing` is down before the promise of the last one resolves"), `refused` is cleared, the application is asked again, and the loop ends when the answer was not a refusal for a pass. The same wait stands before the first check, so a transaction that arrives during a pass does not start its check until the pass is over. The hash stays in the cache all the while, so a second copy that arrives is answered `seen`; the caller of `addTx` sees only that the call took longer. A check that held a place before the pass began is not affected: `admit` answers such a check before it asks about the pass, and the pass waits for it.

There are two reasons, and the comment in `admit` gives the first: "applied now, the transaction would be in the pending state ahead of older ones not checked again yet, which might then pass on what it brought and fail in a block, where they come first." A pass begins the pending state again and applies the pool to it oldest first. A transaction admitted between two of those re-checks is applied before the pooled transactions the pass has not come to, yet it is pooled behind them. An older one that spends what the newcomer brought would pass its re-check, and then fail in a block, which takes the older one first. The second reason is the wait for held places: with admissions open, a steady stream of them could keep `reserved` above zero and the pass waiting for as long as it lasted. Now the checks that hold a place when the pass begins finish, no other takes one, and the pass goes on.

```ts
  /** Take transactions in FIFO order up to a byte budget. They stay in the pool until committed. */
  reap(maxBytes: number): Uint8Array[] {
    const out: Uint8Array[] = [];
    let used = 0;
    for (const tx of this.txs.values()) {
      const cost = tx.length + 4;
      if (used + cost > maxBytes) break;
      out.push(tx);
      used += cost;
    }
    return out;
  }
```

`Consensus.createBlock` calls this with `maxBlockBytes` less `blockDataBytes({ txs: [], evidence })`, the size of the block's data before any transaction is in it, and less 1 KiB of slack; the header and the last commit do not count against the limit ([chapter 4](04-consensus.md)). The `+ 4` is the codec's length prefix per `bytes` element; the count prefixes of the two arrays are already in that measurement. Reaping does not remove: the proposal may fail, and the transactions must still be there for the next proposer. The loop breaks at the first transaction that does not fit rather than skipping it, which keeps strict FIFO at the cost of a partially filled block when a large transaction is at the head. The fee plays no part here. A transaction may spend what an earlier one brought (a transfer out of an account the earlier one paid into), and taken in another order it would fail in the block, so a block takes the pool's oldest first whatever each pays.

```ts
  private drop(key: string): void {
    const tx = this.txs.get(key);
    if (tx === undefined) return;
    this.txs.delete(key);
    this.fees.delete(key);
    this.pooledBytes -= tx.length;
  }

  /**
   * Called after a block commits, and when the limits are lowered: drop what was included, put out what the limits
   * no longer have room for, re-check what remains. One pass runs at a time.
   *
   * The pool is above its limits only after they were lowered. The transactions that pay least for each byte go
   * first, and of those that pay the same the newest, as the oldest are the next a block takes. The ones put out are
   * forgotten, so they are checked again when they come again. Returns how many were put out. One that spent what
   * a transaction put out had brought fails the re-check and leaves with it, uncounted.
   *
   * The application begins its pending state again before the re-check, whether anything was put out or not. After
   * a block it did so itself, but a transaction checked since then is in that state already, and checked there a
   * second time it would be refused as one seen before and leave a pool it belongs in.
   */
  update(committed: Uint8Array[]): Promise<number> {
    const pass = this.settling.then(() => this.settle(committed));
    this.settling = pass.catch(() => {});
    return pass;
  }

  private async settle(committed: Uint8Array[], begun?: () => void): Promise<number> {
    // From here to the end of the pass no check is admitted (addTx): the ones that hold a place already finish,
    // so a stream of them cannot keep the pass waiting, and none is applied between two re-checks.
    this.passing = true;
    try {
      return await this.pass(committed, begun);
    } finally {
      this.passing = false;
    }
  }
  private passing = false;

  private async pass(committed: Uint8Array[], begun?: () => void): Promise<number> {
    // A check that holds a place has applied its transaction to the pending state and not pooled it yet. Begun
    // again now, that state would lose it, and the pool would then hold a transaction the checks after it are not
    // judged against. So the pass waits for those checks; from here to the first re-check nothing else runs, and
    // what is pooled is exactly what was applied.
    while (this.reserved > 0) await new Promise<void>((go) => this.whenNoneReserved.push(go));
    begun?.();
    for (const tx of committed) this.drop(toHex(txHash(tx)));
    let evicted = 0;
    if (this.over) {
      // Fee for each byte, compared without dividing: a.fee / a.length < b.fee / b.length. The sort is stable and
      // starts from the newest, so equal payers leave newest first.
      const held = [...this.txs].reverse().map(([key, tx]) => ({ key, fee: this.fees.get(key) ?? 0n, length: BigInt(tx.length) }));
      held.sort((a, b) => {
        const left = a.fee * b.length;
        const right = b.fee * a.length;
        return left < right ? -1 : left > right ? 1 : 0;
      });
      for (const { key } of held) {
        if (!this.over) break;
        this.drop(key);
        this.forget(key);
        evicted++;
      }
    }
    if (this.txs.size > 0 || evicted > 0) this.app.resetPending?.();
    for (const [key, tx] of [...this.txs]) {
      const res = await this.app.checkTx(tx);
      if (!res.ok) this.drop(key);
      // What it pays may follow from the state, for an application that reckons it so.
      else if (res.fee !== undefined && res.fee > 0n) this.fees.set(key, res.fee);
      else this.fees.delete(key);
    }
    return evicted;
  }
```

The executor calls `update` with the block's transactions after `app.commit`; `shed` queues a pass of its own in the same way. `update` itself only queues: each call chains its pass (`settle`, which raises `passing`, runs `pass`, the work, and lowers `passing` in a `finally`, so also when the pass throws) behind `settling`, the pass before it, and returns the promise of its own, so passes run one after another in the order they were asked for, and a pass that rejects does not stop the next (`settling` holds the promise with its rejection caught; the caller still gets the rejection). The reason is in the field's comment: each pass "begins the application's pending state again, so two at once would apply a transaction twice". A commit's pass asked for while the pass of a lowered limit is still checking waits for it, and then finds nothing above the limits.

`pass` begins by waiting until no check holds a place (`while (this.reserved > 0)`, each turn a promise that `release` in `addTx` resolves). A check that holds a place "has applied its transaction to the pending state and not pooled it yet". A pass that began the pending state again in that window would undo the transaction's writes, and the re-check, which goes by what is pooled, would not apply it; a moment later `addTx` would pool it, and the pool would hold a transaction that the checks after it are not judged against: two spends of one balance could both be admitted. So the pass waits, and "from here to the first re-check nothing else runs, and what is pooled is exactly what was applied", since everything from the end of the wait to the first `await` of the re-check is synchronous. No check takes a place while the pass waits, since `passing` is up by then (`admit`, above), so the wait ends once the checks that held one when the pass began have returned.

Then committed transactions leave the pool but stay in the seen cache, so a re-gossiped copy is ignored. `drop` is the one way out of `txs`, and takes the transaction's bytes off `pooledBytes` and its entry out of `fees`.

The middle part is the eviction, and runs only when the pool is above a limit, which it can be only after `setLimit` lowered them. The pooled transactions are listed from the newest to the oldest, each with its fee (from `fees`, zero where there is no entry) and its length, and the list is sorted by fee for each byte, lowest first. Two rates are compared without dividing: `a.fee / a.length < b.fee / b.length` is asked as `a.fee * b.length < b.fee * a.length`, in bigints, so nothing is rounded. The sort is stable, so transactions that pay the same for each byte stay in the order the list had, newest first. The loop then puts out one after another from the front of the list and stops as soon as the pool is within both limits (`over` is asked before each). So the ones that pay least for a byte go first, and of those that pay the same the newest, "as the oldest are the next a block takes". The rate is for each byte, not the fee as a whole, because bytes are what the pool holds: a transaction of 40 bytes that pays 40 takes the room of four of 10 bytes that pay 10 each, and is worth no more than one of them. What stays keeps its place in `txs`, so the order a proposer reaps in is unchanged. With an application that reports no fee every transaction counts as zero, all pay the same, and the newest go first, which is what the pool did before it read fees. The fees compared are those the last check of each transaction gave: the eviction runs before this pass's re-check, so what a re-check in this pass says a transaction pays counts from the next pass on.

A transaction that was not chosen may still have to go: one that spent what a transaction put out had brought. The recheck that follows runs it against a pending state without the other, the application refuses it, and it leaves the pool as any transaction does that fails a recheck. It is not in the count returned, and it is not forgotten either, so its hash stays in the seen cache.

A transaction can leave cleanly only in a pass. `checkTx` applied each pooled transaction to the application's pending state, and the recheck that follows rebuilds that state from the pool: one put out before the recheck leaves no writes behind, where one taken out at any other moment would leave its writes for later checks to run against until the next block. Each one put out is also forgotten (`forget`), so that it is checked again when a client or a peer sends it again, and not answered `seen`. The count is returned; the executor logs it at `warn` for a commit's pass (`mempool: transactions put out, its limits are lowered`), and the node logs the same line for the pass a lowered limit started, from the `evicted` event ([chapter 8](08-node.md)).

Before the recheck the pool asks the application to begin its pending state again (`resetPending`, an optional method of `Application`; `CoreApp` undoes the pending session and opens another, [chapter 11](11-application.md)), in every pass over a pool that holds something, and in one that put something out even if nothing is left. After a block the application has already done so itself, and that is not enough. The application opens its new pending state when it has finalized the block, and the executor reaches `update` only after the block is saved, so a transaction checked in between is applied to the new pending state and pooled. The recheck would then check it in a state that already holds it, the application would answer `duplicate transaction`, and the pool would drop a valid transaction that nothing was wrong with; until the reset was made unconditional it did, and the reset was asked for only when something had been put out (so that the writes of an evicted transaction did not stay). With the reset the recheck applies every pooled transaction once to a clean state, in the pool's order. A pass started by `setLimit` between two blocks needs it for the same reason: every pooled transaction is in the pending state by then. A check that had applied its transaction and not yet pooled it is what the wait at the top of `pass` is for, and between two re-checks nothing new is admitted (`passing`, above), so the pending state the pass builds holds the pooled transactions in the pool's order and nothing else.

The recheck is one `checkTx` per remaining transaction, sequential; on the commit path the executor awaits it before notifying its listeners. A transaction that fails is dropped. One that passes has its fee taken from this check: set in `fees` when the result names one above zero, and deleted from it when the result names none or zero, whatever it paid before ("What it pays may follow from the state, for an application that reckons it so"). The core application's answer is the sum of the fees the operations state and does not change between checks. The file's header comment: "Without this the proposer would fill blocks with dead transactions." (`DESIGN.md` section 2 has the rule: "After every commit, all pending txs are re-checked and failures evicted.") `list()` returns the contents in FIFO order for tests and status.

There is no expiry by time or height in the mempool itself; a transaction that stays valid forever stays pending forever. The core application gives transactions an expiration and `checkTx` rejects expired ones, so the recheck evicts them (chapter 11).

### src/node/executor.ts

**`ExecutorDeps`**: `app`, `store` (a `BlockStore`, chapter 10), `mempool`, `evidencePool`, `log`, optional `retainBlocks` ("Keep only this many blocks behind the latest; undefined keeps all"), `protectedHeight` ("A height that pruning must not pass (the newest snapshot)"), `evidenceAgeMs` (how old evidence may be, asked each time it is needed; pruning keeps every block the window can still name and drops the headers kept alone once it has passed them, and after every commit the evidence pool lets go of what is older) and `transaction`:

```ts
  /**
   * Runs writes to the chain store and to the application's store as one transaction (KvEnv.transaction), for an
   * application whose store is in the chain store's environment. Without it each commits, and flushes, on its own.
   */
  transaction?: (fn: () => void) => void;
```

The node supplies the core application's newest snapshot height, `() => this.evidenceAge()`, which reads the unbonding period from the application at that moment (unless the operator configured an age) and writes it into the same limits object consensus reads, and its environment's `transaction` when the application is the one it created itself ([chapter 8](08-node.md)); the engine tests, which build an executor over the key-value application, leave `transaction` out.

**`BlockExecutor`** has a public `state: ChainState`, the chain's view between blocks, read by consensus (`getState`) and the node (`height`). The constructor is private; instances come from `open`.

```ts
  static async open(deps: ExecutorDeps, genesis: Genesis): Promise<BlockExecutor> {
    let state = deps.store.loadState();
    if (!state) {
      const init = await deps.app.initChain(genesis);
      state = genesisState(genesis, init.appHash, init.validators);
      deps.store.saveValidatorSet(state.validators);
      deps.store.saveValidatorSet(state.nextValidators);
      deps.store.saveValidatorsAt(1n, state.validators);
      deps.store.saveValidatorsAt(2n, state.nextValidators);
      deps.store.saveState(state);
      deps.log('info', 'initialised from genesis', { chainId: state.chainId, validators: state.validators.size });
    } else if (state.chainId !== genesis.chainId) {
      throw new Error(`data directory is for chain ${state.chainId}, genesis is for ${genesis.chainId}`);
    } else if (state.scheme !== schemeTag(genesis.signatureScheme ?? 'ml-dsa-44')) {
      // The node and validator keys are derived under genesis's scheme; under another one they are other keys, and
      // the validator would no longer be one of the set it was in.
      throw new Error(`data directory is for a ${schemeName(state.scheme)} chain, genesis names ${genesis.signatureScheme ?? 'ml-dsa-44'}`);
    }
    const exec = new BlockExecutor(deps, state);
    await exec.replayToApp();
    return exec;
  }
```

A fresh data directory runs `initChain` and builds genesis state (chapter 3's `genesisState`, which takes the application's validators if it supplied any). Validator sets are saved twice: by hash, because headers name sets by hash and evidence verification looks them up that way, and by the height they sign *with their proposer priorities*, because a node joining by state sync must continue consensus with the exact priorities (`RPC-SYNC-PROOFS.md`, settled during implementation). An existing directory for another chain is refused, and so is one whose state was made under another signature scheme than the one genesis names. Then `replayToApp` reconciles the application.

- `onCommitted(fn)`: register a listener for `(block, commit, results, updates)`, and return a function that takes the listener back, which the RPC's event streams call when they close; the node (`src/node/node.ts`) and the RPC event streams (`src/rpc/events.ts`) hang off this.
- `getLastCommit()`: the stored commit of `lastHeight`, or null at genesis. Consensus builds the next block's `lastCommit` from it; because `updateCommit` rewrites the stored commit, this is where late precommits reach the next block.
- `headerAt(h)`: the header of a height, from the stored block, or from the header record a state-synced node keeps below its lowest block (`loadHeader`, [chapter 10](10-store.md)). Null when the node holds neither.
- `validatorSetAtHeight(h)`: "The set that signs (or signed) height h": `validators` for `lastHeight + 1`, `nextValidators` for `lastHeight + 2`, `lastValidators` for `lastHeight`, and for anything older the record the store keeps by height (`loadValidatorsAt(h)`), or, when that is gone, the `validatorsHash` of `headerAt(h)` resolved through the store. Returns null for a height that has neither a record nor a header. Consensus uses it for evidence; the node for gossiped evidence; the RPC for its `validators` method ([chapter 12](12-rpc.md)); the tests to find a validator's index at a past height.
- `hasProposerAt(h)`: whether `validatorSetAtHeight(h)` is "the set with the proposer that height had": true for the three heights whose sets the state holds and for any height whose record by height exists, false where only the copy by hash answers.

```ts
  /** The header of a height: from the stored block, or kept alone below the lowest block a state-synced node holds. */
  headerAt(h: bigint): Header | null {
    return this.d.store.loadBlock(h)?.block.header ?? this.d.store.loadHeader(h);
  }

  /**
   * Whether validatorSetAtHeight(h) is the set with the proposer that height had: the three sets the state holds,
   * or a record kept by height. A block that was backfilled, or a header kept alone, has only the record by hash.
   */
  hasProposerAt(h: bigint): boolean {
    const last = this.state.lastHeight;
    return (h >= last && h <= last + 2n) || this.d.store.loadValidatorsAt(h) !== null;
  }

  /** The set that signs (or signed) height h. */
  validatorSetAtHeight(h: bigint): ValidatorSet | null {
    const s = this.state;
    if (h === s.lastHeight + 1n) return s.validators;
    if (h === s.lastHeight + 2n) return s.nextValidators;
    if (h === s.lastHeight) return s.lastValidators;
    // The record kept by height is the set as that height had it, proposer and priorities included. The record by
    // hash names the same members and powers (the hash covers no more) and is rewritten as later heights save it,
    // so its proposer is a later one: it answers for a height whose own record is gone, which is enough to check
    // signatures with.
    const at = this.d.store.loadValidatorsAt(h);
    if (at) return at;
    const header = this.headerAt(h);
    if (!header) return null;
    return this.d.store.loadValidatorSet(header.validatorsHash);
  }
```

The two records of a past height's set are not the same thing. The one by height is the set as that height had it, with its proposer and priorities: the executor saves it once, two heights ahead, and nothing writes it again. The one by hash is shared by every height that has those members and powers, since the hash covers no more, and it is saved again each time a later height has the same set, so its proposer is that later height's. The record by height is therefore asked first, and a caller that reads the proposer, as the RPC's `validators` method does, gets the proposer of the height's first round. The record by height goes with its block when the block is pruned ([chapter 10](10-store.md)), and a block backfilled below a state-sync join never had one, nor has a header kept alone; for those heights the set comes by hash, "which is enough to check signatures with". Its proposer is not that height's, and `hasProposerAt(h)` lets a caller tell the two apart: `(h >= last && h <= last + 2n) || this.d.store.loadValidatorsAt(h) !== null`, with `last` the state's `lastHeight`. The RPC's `validators` method asks it and returns `proposer: null` where it is false, so a later height's proposer is not passed off as that height's ([chapter 12](12-rpc.md)). That lookup goes through `headerAt`, so a node that joined from a snapshot answers for the heights below its join for as long as it holds their headers, which is what lets it apply a block carrying evidence of a double sign from before the join. `test/review5-node.test.ts`, `answers for a past height with the set as that height had it, proposer included`, runs four validators to height 8 and checks, for every height below the latest, that the set's hash is the header's `validatorsHash`, that `hasProposerAt` is true and, for each block decided in round 0 (more than four of them), that the set's proposer is the block's `proposerAddress`.

```ts
  /** `alongside` is run with the block's writes, inside their store transaction where there is one (doApply). */
  applyBlock(block: Block, commit: Commit, alongside?: () => void): Promise<void> {
    const run = this.chain.then(() => this.doApply(block, commit, alongside));
    this.chain = run.catch(() => {});
    return run;
  }

  /** Resolves once every block handed to applyBlock so far has finished, so a store can be closed safely. */
  idle(): Promise<void> {
    return this.chain.then(() => undefined);
  }
```

Consensus and block sync both call this, possibly for the same height. The promise chain serialises every apply; the caller gets the real promise (and its rejection), while the chain itself swallows failures so one bad block does not block every later apply. `doApply` begins with the height check that produces `StaleHeightError` for the loser. `idle()` is the tail of that chain as a promise: it settles once every block handed over so far has finished, which is what `Node.stop` awaits before closing the stores, so a block half way through its store batch or `app.commit` is never cut off by the environment closing under it.

```ts
  updateCommit(height: bigint, commit: Commit): void {
    if (height !== this.state.lastHeight) return;
    const stored = this.d.store.loadBlock(height);
    if (!stored || !bytesEqual(stored.commit.blockHash, commit.blockHash)) return;
    const count = (c: Commit) => c.signatures.filter((s) => s !== null).length;
    if (count(commit) <= count(stored.commit)) return;
    this.d.store.saveBlock(stored.block, commit);
    this.d.log('debug', 'commit updated with late precommits', { h: height, signatures: count(commit) });
  }
```

Only the last applied height, only for the same block hash, only if the new commit has more signatures. `saveBlock` is called without results, which the store treats as "leave the results and transaction index alone" (`results !== undefined` in `src/store/blockstore.ts`). The height check is why consensus calls this once more after `applyBlock` resolves (chapter 4, review finding 21).

`blockTimeAt(height)`: `lastBlockTime` for the last height, else the time of `headerAt(height)`, else null. This is the `BlockTimeLookup` for evidence age, for consensus and for block sync alike.

`buildRequest(block)` (private) turns a block into a `FinalizeBlockRequest`: `lastCommitSigners` are the addresses at the non-null indices of `block.lastCommit.signatures` in the set that signed `h - 1` (`STAKING.md` section 9 notes that the application simply skips a signer removed since); `misbehavior` resolves each evidence item's accused (`evidenceValidator`, an index) through the set of its height (`evidenceHeight`), whichever kind of evidence it is:

```ts
    const misbehavior: Misbehavior[] = [];
    for (const ev of block.evidence) {
      // Every node must hand the application the same offender, so a set this node cannot find is a halt with a
      // reason, never a silent omission that would leave it computing a different state from everyone else.
      const at = evidenceHeight(ev);
      const set = this.validatorSetAtHeight(at);
      if (!set) throw new Error(`block ${h} carries evidence for height ${at}, whose validator set this node does not hold; its history does not reach that far`);
      const val = set.byIndex(evidenceValidator(ev));
      if (!val) throw new Error(`block ${h} carries evidence naming validator ${evidenceValidator(ev)}, outside the set of height ${at}`);
      misbehavior.push({ kind: ev.kind, address: val.address, height: at });
    }
```

Evidence this node cannot place, because it holds neither the block nor the header of that height, or because the index is outside the set, is a thrown error, not a skipped entry. An earlier version skipped it, which looks forgiving and is the opposite: every other node resolves that evidence and hands its application a slash, so a node that quietly handed over one offender fewer would compute a different app hash from the same block, and the next block's `appHash` would then be refused as if the node had a bug, with nothing in the log to say why. A decided block is valid by definition, so evidence in it that this node cannot check means this node's history is too short, which is a condition to stop on with a reason rather than diverge on in silence. With the header walk of chapter 7 a state-synced node holds every header the evidence window can name, so in normal operation the case does not arise.

```ts
  private async doApply(block: Block, commit: Commit, alongside?: () => void): Promise<void> {
    const h = block.header.height;
    if (h !== this.state.lastHeight + 1n) throw new StaleHeightError(`block ${h} but state is at ${this.state.lastHeight}`);

    const res = await this.d.app.finalizeBlock(this.buildRequest(block));
    const failed = res.txResults.filter((r) => !r.ok).length;
    const newState = nextState(this.state, block, res.validatorUpdates, res.appHash, resultsRoot(res.txResults));

    // Block, commit, results, the next set and the new state land together or not at all.
    const save = () =>
      this.d.store.batch(() => {
        this.d.store.saveBlock(block, commit, res.txResults);
        this.d.store.saveValidatorSet(newState.nextValidators);
        this.d.store.saveValidatorsAt(h + 2n, newState.nextValidators);
        this.d.store.saveState(newState);
      });
    let persisted: Promise<void>;
    if (this.d.transaction) {
      // One transaction and one flush for the chain's writes and the application's. An application with a
      // synchronous commit (commitSync) is committed through it: if it throws, the transaction is aborted and
      // neither the block nor the chain state is stored, so the node is where it was before the block. Otherwise
      // commit() is called inside the transaction: what the application writes before its first await joins it,
      // and a commit() that throws where it is called (the core application's does when its write fails) aborts
      // the transaction the same way. What it writes after an await lands on its own afterwards, as without a
      // shared transaction, and failing there rejects the promise, not the transaction: the chain's writes stay,
      // and the restart replays the block.
      const app = this.d.app as Application & SyncCommit;
      let inside: Promise<void> = Promise.resolve();
      this.d.transaction(() => {
        save();
        alongside?.();
        if (typeof app.commitSync === 'function') app.commitSync();
        else inside = app.commit();
      });
      persisted = inside;
    } else {
      save();
      alongside?.(); // a write of its own, next to the block's
      persisted = this.d.app.commit();
    }
    await persisted;

    this.state = newState;
    this.prune();
    this.d.evidencePool.markCommitted(block.evidence);
    // What the pool holds that is now too old for any later block goes, on every node: the proposer prunes before
    // it picks evidence, but a node that never proposes would otherwise keep all it ever saw. A height whose time
    // is no longer held was pruned as older than evidence may be (prune keeps the evidence window), so it is stale.
    const age = this.d.evidenceAgeMs?.();
    if (age !== undefined) {
      this.d.evidencePool.pruneIf((ev) => {
        const at = evidenceHeight(ev) === newState.lastHeight ? newState.lastBlockTime : this.blockTimeAt(evidenceHeight(ev));
        return at === null || newState.lastBlockTime - at > age;
      });
    }
    this.d.log('info', 'committed', {
      h,
      hash: blockHash(block),
      txs: block.txs.length,
      failed,
      evidence: block.evidence.length,
      appHash: res.appHash,
      valUpdates: res.validatorUpdates.length,
    });
    const evicted = await this.d.mempool.update(block.txs);
    if (evicted > 0) this.d.log('warn', 'mempool: transactions put out, its limits are lowered', { evicted, left: this.d.mempool.size });
    for (const fn of [...this.committedListeners]) fn(block, commit, res.txResults, res.validatorUpdates);
  }
```

This is the persistence order from the file header. `nextState` (chapter 3) applies the updates to `nextValidators` to get the set for `h + 2`, increments its proposer priority once, and shifts the three sets down: the block's validators become `lastValidators`, `nextValidators` becomes `validators`. The new `h + 2` set is saved by hash and by height. The chain store's batch is the write that advances the chain; `alongside`, when the caller gave one, runs right after it; `app.commit()` follows, inside the same transaction when the executor was given one and after it otherwise; `this.state` is replaced only after both, so a caller that reads `state` during the apply still sees the old height (block sync relies on this: it reads `getState().lastHeight` to decide what block to apply next). Then pruning, evidence bookkeeping, the mempool update, and the listeners. The evidence bookkeeping is two steps: `markCommitted` moves the block's evidence out of the pending set, and, when an evidence age is configured, `pruneIf` drops from the pool everything whose height's block time is more than that age before the block just committed, pending or committed, with its inventory entry. Evidence whose height's time the node no longer holds goes too (`at === null`): `prune()` keeps every block and header inside the evidence window, so a height whose time the lookup cannot find was pruned as older than evidence may be, and the evidence is stale. On a pruning node that is how evidence that has just expired leaves: `prune()` runs before this step, and where the evidence window is what holds block pruning back, it deletes a block in the same apply in which the block's time leaves the window (`pruneHeaders` does the same for header records), so the lookup returns null for exactly the evidence that became too old, and this prune drops it in that same apply. The proposer's prune counts an unknown height as stale in the same way. The proposer prunes before it picks evidence (chapter 4); this prune runs on every node, since a node that never proposes would otherwise keep all it ever saw. The executor does not check `res.appHash` against anything here; the check is social, by every other validator at the next proposal, and local, on replay.

The four saves run inside `store.batch`, one store transaction: `KvBlockStore.batch` opens a single `kv.write` and every save called inside it joins that writer instead of opening its own ([chapter 10](10-store.md) documents the method). This is what `DESIGN.md` section 4 promises ("save block + commit + results + the set for height+2 + new chain state (one batch of the chain store)") and what review finding 39 restored: before it, a crash between four separate writes could leave a block and its transaction index entries without the state that goes with them.

`save` is that batch as a function, so that it can run in either of two places. Without `d.transaction` it runs, the chain store's transaction commits and flushes, and then `app.commit()` runs and the application commits and flushes its own: two transactions and two flushes per block, the order of the file header. With `d.transaction` both calls are made inside the callback. `KvEnv.transaction` opens a write transaction on the environment's root, and a `write` made by any named store while it is open becomes a child of it (chapter 10), so the chain store's batch and the application's write are one transaction on disk with one flush at its end, the chain's writes first and the application's after them.

`alongside` is a write of the caller's that is to go with the block's. `Consensus.decide` passes one that writes the height as consensus keeps it for evidence, the votes and proposal heads it holds at the decision (`writeHeight`, [chapter 4](04-consensus.md)); block sync passes none. It runs right after `save()`. With `d.transaction` that is inside the callback, between the chain's batch and the application's commit, so the kept height is part of the block's transaction: after a crash the store holds the block and what its validators signed up to the decision, or neither. Before this the height was written when the next one began, and a process killed in between came back with the block and without its votes. Without `d.transaction` it runs once the chain's batch has committed, "a write of its own, next to the block's"; a crash between the two leaves the block without the kept height, which is the gap the shared transaction closes. The function consensus passes does not throw, since consensus catches and logs a write to the kept heights that fails.

`commit()` is asynchronous and the transaction is not: the callback returns when `commit()` returns its promise, which is at its first `await`. What the application wrote before that point is inside the transaction and what it writes after is not. That is the contract `Application.commit` states in `src/app/types.ts`:

```ts
  /**
   * Persist the block just finalized. An application that keeps its state in the engine's store environment does
   * its writes before its first await, so that they join the transaction the engine saves the block in (executor.ts).
   */
  commit(): Promise<void>;
```

The same line divides what a failure does. A throw out of the callback aborts the transaction, the chain's writes with the application's; a promise can only reject after the callback has returned and the transaction has ended. So an application's write must fail by throwing, inside the callback, for the block to be taken back with it, and the executor offers two ways. An application that has a `commitSync()` method is committed through it and `commit()` is not called:

```ts
/**
 * An application that can persist a block without a promise in between. Under a shared transaction the executor
 * calls this instead of commit(): a throw out of it leaves the transaction's callback, which aborts the chain's
 * writes with the application's, where a promise can only reject after the transaction has ended.
 */
interface SyncCommit {
  commitSync?: () => void;
}
```

Otherwise `commit()` is called in the callback, and one that throws where it is called, instead of returning a promise that rejects, aborts the transaction in the same way. `CoreApp.commit` is written for this: it is not an `async` function, it does all of its writing to the store before it returns its promise, and a store write that fails throws out of the call ([chapter 11](11-application.md)). In either case nothing of the block is stored, neither the block and its commit nor the set for `h + 2` nor the chain state; `doApply` rejects before `this.state` is replaced, and consensus halts on the rejection (chapter 4). The application's memory is then one block ahead of the store, so the node needs a restart, which finds chain and application at the same height, the one before the block. That is so on both backends. LMDB's transaction aborts every write made inside it, and `MemoryEnv.transaction` undoes, in every store of the environment, the writes made inside a callback that throws ([chapter 10](10-store.md)), so on a node without a data directory too the chain's batch, written first, is gone when the application's commit throws.

A failure that comes after the write is a rejected promise. `CoreApp.commit` rejects when the snapshot it takes after writing the block fails: the block, the chain state and the application's state are all stored by then, `doApply` rejects with `this.state` unchanged, and a restart finds both at the new height. An application that awaits before it writes loses the saving: its writes land in a transaction of their own after the chain's, which is the two-transaction order again, a failure there leaves the chain's writes in place, and the next start finds the application one block behind and replays it.

```ts
  private prune(): void {
    const age = this.d.evidenceAgeMs?.();
    // The time before which evidence can no longer name a height, as of the latest block.
    const oldest = age === undefined ? null : this.state.lastBlockTime - age;
    // The validator sets the removed heights were signed by; one that nothing left names goes with them.
    const sets = new Map<string, Uint8Array>();
    this.pruneBlocks(oldest, sets);
    this.pruneHeaders(oldest, sets);
    this.pruneValidatorSets(sets);
  }

  /** Where a set was last found named by a header still held, so the search is not made again while that header stays. */
  private readonly setNamedAt = new Map<string, bigint>();

  /**
   * Remove the sets, stored by hash, that no header still held and no state names. A set usually outlives the
   * heights removed (the height above them has the same one), which the first header looked at shows; only a set
   * that changed at the boundary costs a walk over the headers held, and what the walk finds is remembered.
   */
  private pruneValidatorSets(sets: Map<string, Uint8Array>): void {
    if (sets.size === 0) return;
    const st = this.state;
    const bottom = this.d.store.lowestHeaderHeight() ?? this.d.store.lowestHeight();
    const gone: Uint8Array[] = [];
    for (const [k, hash] of sets) {
      if ([st.validators, st.nextValidators, st.lastValidators].some((v) => bytesEqual(v.hash(), hash))) continue;
      const known = this.setNamedAt.get(k);
      if (known !== undefined && known >= bottom) continue;
      let namedAt: bigint | null = null;
      for (let h = bottom; h <= st.lastHeight; h++) {
        const header = this.d.store.loadHeader(h) ?? this.d.store.loadBlock(h)?.block.header;
        if (header && (bytesEqual(header.validatorsHash, hash) || bytesEqual(header.nextValidatorsHash, hash))) {
          namedAt = h;
          break;
        }
      }
      if (namedAt === null) {
        this.setNamedAt.delete(k);
        gone.push(hash);
      } else this.setNamedAt.set(k, namedAt);
    }
    if (gone.length === 0) return;
    this.d.store.batch(() => {
      for (const hash of gone) this.d.store.deleteValidatorSet(hash);
    });
    this.d.log('debug', 'pruned validator sets', { count: gone.length });
  }

  /** Drop blocks older than the retention window, never past the newest snapshot nor into the evidence window. */
  private pruneBlocks(oldest: bigint | null, sets: Map<string, Uint8Array>): void {
    const keep = this.d.retainBlocks;
    if (keep === undefined) return;
    let floor = this.state.lastHeight - BigInt(keep);
    const protect = this.d.protectedHeight?.() ?? 0n;
    if (protect > 0n && protect < floor) floor = protect;
    const lowest = this.d.store.lowestHeight();
    if (floor <= lowest) return;
    if (oldest !== null) {
      // Walk down from the proposed floor until the block below it is older than evidence may be.
      while (floor > lowest && (this.d.store.loadBlock(floor - 1n)?.block.header.time ?? 0n) >= oldest) floor--;
      if (floor <= lowest) return;
    }
    // One transaction for the pass: the blocks go with the marker that says they are gone, or none of it does.
    this.d.store.batch(() => {
      for (let h = lowest; h < floor; h++) {
        const hash = this.d.store.loadBlock(h)?.block.header.validatorsHash;
        if (hash) sets.set(toHex(hash), hash);
        this.d.store.deleteBlock(h);
      }
      this.d.store.setLowestHeight(floor);
    });
    this.d.log('debug', 'pruned blocks', { below: floor });
  }

  /** Headers kept alone below the lowest block serve evidence checks; once older than evidence may be, they go too. */
  private pruneHeaders(oldest: bigint | null, sets: Map<string, Uint8Array>): void {
    if (oldest === null) return;
    const lowest = this.d.store.lowestHeaderHeight();
    if (lowest === null) return;
    const top = this.d.store.lowestHeight();
    let h = lowest;
    // A record that is missing (the block backfill replaced it) is passed over like one that has aged out.
    while (h < top && (this.d.store.loadHeader(h)?.time ?? oldest - 1n) < oldest) h++;
    if (h === lowest) return;
    // One transaction for the pass, as for blocks.
    this.d.store.batch(() => {
      for (let d = lowest; d < h; d++) {
        const hash = this.d.store.loadHeader(d)?.validatorsHash;
        if (hash) sets.set(toHex(hash), hash);
        this.d.store.deleteHeader(d);
      }
      this.d.store.setLowestHeaderHeight(h < top ? h : null);
    });
    this.d.log('debug', 'pruned headers', { below: h });
  }
```

`prune` computes `oldest`, the block time before which evidence can no longer name a height (`lastBlockTime - evidenceAgeMs`, or null when no age is configured), and hands it to `pruneBlocks` and `pruneHeaders`, each of which also notes in `sets` the `validatorsHash` of every height it removes; `pruneValidatorSets` then deals with those. In `pruneBlocks` the floor is `lastHeight - retainBlocks`, lowered to the newest snapshot height if that is older, and then lowered again, one block at a time, while the block just below it is younger than `oldest`. `deleteBlock` removes the block, its commit, its results, its transaction index entries (`RPC-SYNC-PROOFS.md` section 4.7) and the validator set stored under its height, the record `doApply` writes at every block with `saveValidatorsAt`: that record serves a state-sync join at a snapshot height, which needs the block of that height too, so without the block it answers nothing. The records by hash are not `deleteBlock`'s to remove, since headers still held name them; `pruneValidatorSets`, described after the two passes, removes them. The deletions of a pass and the new lowest-height marker go into one `store.batch`, one store transaction, so a crash leaves the blocks with the old marker or neither. `pruneHeaders` is guarded by the age alone, not by `retainBlocks`: it walks up from the lowest header record towards the lowest block past each record older than `oldest`, passing over a record that is already missing (block sync's backfill deletes the record of every height it fills in), and then, in one batch as for blocks, deletes the records it passed and moves the marker to the first record it kept, or clears it when none is left below the lowest block. A pruned height makes `validatorSetAtHeight` and `blockTimeAt` return null, so evidence for it is rejected as "evidence for an unknown height" (chapter 4). That is exactly why the evidence window is kept: evidence is accepted for as long as `maxEvidenceAgeMs` (the unbonding period, once the application has set it) says it may be, and checking it needs the validator set and the block time of the height it names, both of which come from the stored block or header. A node that pruned inside the window would refuse valid evidence that every other node accepts, and would then reject the block that carries it. So `retain.blocks` is a floor only outside the evidence window; with the default seven-day age a short test chain never prunes at all, which is why `test/sync.test.ts`'s pruning node passes `limits: { maxEvidenceAgeMs: 0n }`, and why `test/review2.test.ts`, "keeps blocks the evidence window may still name, whatever the retention setting", gives a node `retain: { blocks: 2 }` and expects `lowestHeight()` to stay at 1. The guard is the age in force when `prune` runs, and the age can grow: governance can lengthen the unbonding period ([chapter 11](11-application.md)). `prune` asks for the age through `evidenceAgeMs()`, which the node answers from the application as it stands after the block just applied, so the block that adopts a longer period is already pruned behind with the longer age. Heights a pruning node deleted under the shorter age are inside the longer window all the same and are not fetched back. Until a full new window has passed, evidence that names such a height is refused by that node as "evidence for an unknown height", along with the block that carries it, while a node that kept the height accepts both.

`pruneValidatorSets` removes the sets stored by hash that nothing left names. Its candidates are the hashes the two passes collected, the `validatorsHash` of each block and header record they deleted. A candidate stays if the current state uses it (`validators`, `nextValidators` or `lastValidators`), or if a header still held, from the lowest header record or the lowest block up to the last height, names it as `validatorsHash` or `nextValidatorsHash`. A set usually outlives the heights removed, because the height above them was signed by the same one, and then the first header looked at settles it; `setNamedAt` remembers the height where a set was found named, so the search is not made again while that header is still held. Only a set that changed at the boundary costs a walk over every header held, and one that is found nowhere is deleted, with the others of the pass, in one batch (`BlockStore.deleteValidatorSet`, [chapter 10](10-store.md)). The condition is what keeps evidence checkable: `validatorSetAtHeight` goes from a held header's `validatorsHash` to the set, so a set is removed only when no held height can lead to it.

```ts
  /** Crash recovery: the app may be behind the chain state. */
  private async replayToApp(): Promise<void> {
    const info = await this.d.app.info();
    if (info.lastHeight > this.state.lastHeight) {
      throw new Error(`app is at height ${info.lastHeight}, ahead of chain state ${this.state.lastHeight}; data is inconsistent`);
    }
    if (info.lastHeight === this.state.lastHeight) {
      if (!bytesEqual(info.lastAppHash, this.state.appHash)) throw new Error('app hash does not match chain state');
      return;
    }
    for (let h = info.lastHeight + 1n; h <= this.state.lastHeight; h++) {
      const stored = this.d.store.loadBlock(h);
      if (!stored) throw new Error(`missing block ${h} needed for replay`);
      const res = await this.d.app.finalizeBlock(this.buildRequest(stored.block));
      const expected = h === this.state.lastHeight ? this.state.appHash : this.d.store.loadBlock(h + 1n)!.block.header.appHash;
      if (!bytesEqual(res.appHash, expected)) {
        throw new Error(`replay of block ${h} produced app hash ${toHex(res.appHash)}, expected ${toHex(expected)}`);
      }
      await this.d.app.commit();
      this.d.log('info', 'replayed block to app', { h });
    }
  }
```

Three cases. The application ahead of the chain is impossible under the persistence order and means the data directory was tampered with or mixed: refuse. Equal heights must have equal hashes: refuse otherwise, because a node whose application disagrees with its own chain state would vote for blocks nobody else accepts. Behind: replay each missing block from the store through `finalizeBlock` and `commit`, checking each resulting app hash against the value the chain committed to (the next header's `appHash`, or chain state for the last one). Under the normal persistence order the gap is at most one block; the loop handles any gap the store can serve. The mempool and evidence pool are not touched during replay: both start empty at process start.

## How it is tested

`test/units.test.ts`, `describe('mempool')`, "dedupes, rejects invalid, reaps FIFO, and drops committed transactions": with `maxTxBytes: 64` and the key-value application, `a=1` is `added`, a second `a=1` is `seen`, `bad` (no `=`) is `invalid`, 100 zero bytes are `too-large`, `b=2` is `added`; `reap` with a large budget returns `[a=1, b=2]` in order and with a budget of 8 bytes returns one (`a=1` costs 3 + 4 = 7; adding `b=2` would exceed 8); `update([a=1])` leaves one.

`test/units.test.ts`, "holds no more bytes than its limit, and puts out the newest of equal payers that lowered limits have no room for, with no commit to wait for": the key-value application reports no fee, so every transaction pays the same. A pool of ten places and 100 bytes takes five transactions of 20 bytes and is then full with half its places free: `accepting` is false, and a sixth is answered `full` without reaching the application. After `update` commits one, the sixth is `added`. `setLimit(3)` lowers the byte limit to 30 and starts a pass of its own; an `update([])` asked for right after waits for that pass and returns 0, having found nothing left to put out, and the `evicted` event has fired once with 4. A further `update([])` returns 0 too, the oldest transaction is alone in the pool, and only that one was checked again. One of those put out is not `seen`, and is `added` again once the limit is raised. A second pool, with bytes to spare, is lowered from four places to two and keeps its two oldest; raised to four and lowered to two again, where the pool fits, it keeps them.

`test/units.test.ts`, "puts out first what pays least for each byte, the newest first among equals, and what spent what those brought": the application reads a transaction's first byte as the fee it reports (none for 0), and its second as the id of a transaction that must have been applied before it since the last `resetPending`. Six are pooled, in this order: `cheap` (fee 10, 10 bytes, 1 a byte), `dear` (60, 20 bytes, 3 a byte), `large` (40, 40 bytes, 1 a byte), `free` (no fee, 10 bytes), `middling` (20, 10 bytes, 2 a byte) and `child` (90, 10 bytes, 9 a byte, needing `large`). `setLimit(5)` puts out `free`, though three are newer and one is larger. `setLimit(4)` puts out `large`, the newer of the two that pay 1 a byte, and `child` then fails its recheck and leaves as well, so three stay; `evicted` fired with 1 each time, `child` uncounted. `reap` returns the three in the order they came. A second pool of four places and 40 bytes holds `cheap`, `dear` and `middling`, 40 bytes; `setLimit(3)` leaves places enough and 30 bytes, and `cheap` goes, the cheapest for each byte.

`test/units.test.ts`, "remembers the last transactions it saw, the newest taking the oldest one's place": with `cacheSize: 3`, three transactions are added and committed through `update`; submitted again, each is `seen`, since a committed transaction stays in the cache. Seven more transactions take the ring round more than twice. The three newest are still `seen`. The one before them has left the cache and is `seen` all the same, because it is still pooled; once `update` has committed the seven, `seen(hash)` is false for it and for the first transaction of all.

`test/consensus.test.ts`:

- "transactions gossip to every node and land in state": `submitTx` returns `added`, every node's `KvStoreApp.get('hello')` becomes `'world'`, and `no-equals-sign` is `invalid`. This covers admission, the `tx` event into inventory gossip, reaping, `finalizeBlock` and `commit` on every node.
- "adds a validator through the application and it starts signing" and "removes a validator and the set shrinks": `val:` transactions produce validator updates that `nextState` applies, visible in `executor.state.validators.size` and in the commit signature count two heights later. These are the H+2 tests.
- "a late-joining full node catches up through block sync": block sync drives `applyBlock` for a node that was never in consensus; `StaleHeightError` protects the hand-over to live consensus.

`test/recovery.test.ts`, "a validator restarted from disk resumes with its state, key guard and app intact": after a stop and a rebuild from the same data directory, `height` equals the stopped height and the application still holds the key written before the stop; `open` found the store's state and `replayToApp` found the application at the same height. "saves a block and the application's state in one store transaction when the node holds the application, and in two otherwise": a one-validator chain of the core application is run twice over an environment that wraps `MemoryEnv` and notes, for every `write` to one of its stores, the store's name and whether one of the environment's transactions was open. With the node's own application every block is one transaction holding a `chain` write, then a `kept` write, then an `app` write, in that order: the block, the height as consensus keeps it for evidence (`alongside`), and the application's commit. The only application write outside a transaction is the one genesis made. With a `CoreApp` built over a separate `MemoryKv` and handed to the node, the environment sees no transaction at all and only `chain` and `kept` writes, each alone, with a `chain` write followed directly by a `kept` one at least three times, which is the path `doApply` takes when `d.transaction` is absent. "double-sign evidence is built, included in a block, and handed to the app" checks `buildRequest`'s `misbehavior` translation: every `KvStoreApp.slashed` entry carries the victim's address and the infraction height, and `markCommitted` empties the pool.

`test/engine.test.ts`:

- "folds a precommit that arrives after the decision into the stored commit": `updateCommit` replaces the stored commit and `getLastCommit` serves the fuller one.
- "rejects a block from another protocol version": incidentally asserts that `header.lastResultsHash` is 32 bytes, the results root the executor computes.
- "refuses a genesis with no validators from either side": `genesisState` with neither an engine list nor application validators throws, the path `open` would take on a bad genesis.

`test/sync.test.ts`, "catches up a node that missed many blocks by batched requests across peers, and prunes behind a retention window": a node with `retain: { blocks: 10 }` and `limits: { maxEvidenceAgeMs: 0n }` (so the evidence window keeps nothing) ends with `store.lowestHeight() >= height - 10`, the block below the lowest absent and the lowest present. This is `pruneBlocks`. "fetches at a join only the headers evidence may still name, and lets them go as the window moves on": a node joined by state sync with `limits: { maxEvidenceAgeMs: 1500n }` holds only header records within that window of its join height, and once the chain's time has moved a window past the join, `lowestHeaderHeight()` is null and the record below the join is gone. This is `pruneHeaders`.

`test/chain.test.ts` (the core application on a live network), "gossips signed transactions, agrees on state, and proves it against the next header": among its steps, a transaction signed by the wrong key never enters the mempool, which shows `checkTx` doing real work; `submitTx` of a forged transfer returns `invalid`.

`test/review.test.ts`, "keeps per-block results so a repeated transaction proves its real outcome at each position": the `results` array the executor passes to `saveBlock` is stored per block, and a transaction repeated within a block has one index entry, at the first position where it succeeded (review finding 18). "does not remember a transaction it refused because the pool filled while checking it": with `maxTxs: 1` and a `checkTx` held open by a gate, two transactions are admitted concurrently; the first is `added`, the second `full`, resubmitting the second is `full` again rather than `seen`, and after `update` removes the first it is `added` (finding 38). "saves everything a height needs to the block store in one transaction": a counting `MemoryKv` sees one `write` for a `batch` of three saves and a second for a save outside it (finding 39; `doApply` is the batch's caller). "persists a decided height to the chain store in one transaction" is the same on a running node: a one-validator chain over a `MemoryKv` that records the key prefixes of every write sees, for each of three blocks, one write holding the block, the set by height and the chain state together, and no write holding a block without the other two. "has the test application refuse a validator update the engine could not apply, and fold repeated ones": `KvStoreApp.finalizeBlock` given a removal of an unknown validator and then two updates of that key returns results `[false, true, true]` and a single update with the last power. "checks a transaction again after a check that threw, instead of calling it seen": an application whose first `checkTx` throws makes `addTx` reject, and the same bytes submitted again are checked and `added` rather than answered `seen`.

`test/app.test.ts`, "keeps in the mempool a transaction checked between a block and the pass over the pool that follows it", is the reset before every recheck, on the core application: a transfer is pooled, an empty block is applied to the application without the pool being told, a second transfer is added (and so applied to the new pending state), and only then `update([])` runs. Both transfers are still pooled, in order; the pending state holds each once, which a third transfer for exactly what is left of the balance shows by being admitted and a fourth for one unit more by being refused; and a block of the three succeeds and leaves the balance at zero. The third block of `test/review5-net.test.ts`, "counts the bytes of a transaction once: while it is checked, when it is pooled, and when the same one is checked twice at once", records the calls an application gets: `reset` before the three checks of a pass that puts nothing out, and, when `setLimit(2)` is followed at once by `update([])`, `reset, check 1, check 2` twice over, the pass of the lowered limit and then the commit's, the second returning 0 with two transactions pooled.

The same group's "lets a check that holds a place finish before a pass begins the pending state again, and puts out one that lands above lowered limits" uses an application with a pending state of its own (a list of what was applied since `resetPending`) and a hook that runs when a check has applied its transaction and not returned. With the hook asking for `update([])` during the second transaction's check, the pass waits for that check: both transactions are pooled and the pending state holds each once, in order. With the hook calling `setLimit(0)` during the first check of an empty pool, no pass starts then, the transaction is `added`, and the pass `addTx` starts through `shed` puts it out: the pool is empty, `evicted` fired once with 1, the pending state is empty and the hash is forgotten. Two more blocks: twenty checks hold a place when the limit falls to ten, and they end with ten pooled after at most three resets of the pending state, one pass between them and not one each; and a pool paused by the hook after a check applied its transaction pools that one (`added`) and answers the next `paused`.

"admits nothing between two re-checks of a pass, and takes what a re-check says a transaction pays", in the same group, has an application in which transaction 2 passes only when 0 or 3 was applied before it, and whose re-check of 1 waits at a gate. 0, 1 and 2 are pooled and `update` is called with 0 as committed; while the re-check of 1 waits, 3 is given to `addTx`, and 5 ms later the application has applied nothing. Once the gate opens, 2 is judged without 3 and leaves, 3 is `added` after the pass, the pool is 1 then 3 and the pending state holds them in that order. The second half changes what the application says each pays between passes: after a pass has re-checked them, a lowered limit puts out the one that pays least by the new figures, and a transaction the application no longer names a fee for counts as paying nothing.

`test/review5-net.test.ts`, `describe('the mempool')`, uses an application that waits on a gate, then asks `admit` as the core application does and records what it applied. "admits one of two transactions checked at once for the last place, and applies only that one": with `maxTxs: 1`, two transactions checked together end as `added` and `full`, the application applied only the first, `accepting` is false until `update` removes the first, and the second is then `added`. "gives back the place of a transaction that was admitted and then refused": a transaction the application admits and then answers as invalid leaves `accepting` true and the next one is `added`. "keeps a transaction it forgot and saw again for as long as any other, and never forgets one that is pooled": with `cacheSize: 3`, X's first check throws, X is then added and committed, and A and B follow; X is still `seen` after B, which took the place X's first coming left behind, and is gone after C. With `cacheSize: 1`, A and then B are added, A is still seen and answered `seen` when given again, and the `tx` event has fired twice, not three times.

`test/review5-node.test.ts`, `describe('the executor')`. "reads the evidence age from the application when asked, not at the commit before": on a node of the core application, the function the executor was given answers the application's unbonding period, and three times that as soon as the application's staking parameters say so, with no commit in between. "stores nothing of a block whose application commit throws inside the shared transaction": an executor over LMDB with a key-value application whose `commitSync` throws `disk full` rejects `applyBlock`, its state stays at height 0, and the store holds no block 1, a chain state at height 0 and no validator set for height 3. "prunes blocks and headers in one transaction each, the set by height going with its block": a store that records the key prefixes of every write shows that each write deleting a block also moves the lowest-height marker and deletes as many sets by height as blocks, that the sets of the heights still held and the genesis set by hash remain, and that two aged header records planted below the lowest block go in a single write with their marker. "answers for a past height with the set as that height had it, proposer included" is described with `validatorSetAtHeight` above. "removes a validator set by hash once no header held names it": a one-validator node with `retain: { blocks: 2 }` and an evidence age of 1 ms takes a `val:` transaction that adds a second validator of power 1, so the set changes while the first validator goes on signing alone; the first set is still stored when the new one takes effect, is gone once every block that names it has been pruned, and every block still held finds both of the sets its header names. In `describe('the stores')`, "indexes a transaction repeated in one block where it succeeded" is the `saveBlock` rule above, and "undoes the writes of a memory environment transaction that throws, in every store" is the memory environment's side of the shared transaction ([chapter 10](10-store.md)).

`test/review5-app.test.ts`, `describe('the toy application and its validator set')`. "fails a transaction whose update the engine could not apply to the set": a validator added and removed in one block gives two successes and no update; removing the only validator and raising the total past `MAX_TOTAL_POWER` fail while an update within the limit passes; with two validators the first may be removed and the second is then the last. "refuses a validator key of another scheme than the set's" is described with `finalizeBlock` above. "has its validator set back from its file": an application reopened from its JSON file removes a validator added before the restart and refuses to remove the last one, and a file with no `validators` in it makes the constructor throw `written before the validator set was kept`.

`test/memory.test.ts`, "sheds load, keeps following the chain, and resumes when the heap eases": a node whose memory guard is fed a heap at 90% of its limit has `mempool.paused` false and `mempool.currentLimit` a tenth of `maxTxs`; with the limit set to zero by the test, `submitTx` answers `full`. Back at `ok` the limit is `maxTxs` again and a transaction is no longer refused as `full`. The limit is the node's doing (chapter 8); the pool only honours it.

## Limitations and ideas

- Blocks are filled FIFO only: no fee priority in what a proposer takes, no per-sender ordering, no replacement of a pending transaction by a better-paid one. A large transaction at the head of the queue that does not fit the remaining budget stops the reap.
- No expiry in the mempool itself; eviction depends on the application's `checkTx` saying no after a commit.
- `addTx` checks the size before it hashes a transaction, but hashes it before it looks at the pause, so a paused pool still hashes what it refuses.
- A hash that `addTx` forgot after a failed or refused check leaves its old place in the cache's ring unused until the ring comes round to it, so the cache can hold fewer than `cacheSize` hashes for a while.
- After an application commit that threw inside the shared transaction, nothing of the block is stored but the application's memory holds it; the node has to be restarted.
- The post-commit recheck is sequential and runs inside `doApply`, so a 10 000-transaction pool adds 10 000 `checkTx` calls to the commit path before the listeners (and the `status` broadcast) run.
- No `PrepareProposal` or `ProcessProposal`: the application cannot reorder, drop or veto transactions in a proposal; it sees them when decided and can only mark them failed.
- The validator set by height, a whole set written at every block, goes with its block when the block is pruned, so on a node that keeps every block that part of the store grows with the chain even when the membership does not change; records below the lowest block of a store pruned before the two were deleted together stay. `pruneValidatorSets` looks only at the sets of the heights a pass removes, so sets by hash that only heights pruned by an earlier build carried stay as well.
- Lengthening the unbonding period does not bring back what a pruning node deleted under the shorter evidence window. Until a full new window has passed, such a node refuses evidence for those heights, and the block that carries it.
- The pool is bounded by count and by bytes, 10 000 transactions and 64 MiB, and no node option changes either. What lowered limits have no room for leaves when they are lowered, once a pass already running is done; that pass re-checks every transaction that stays, so lowering the limits of a large pool costs as many `checkTx` calls as it keeps.
- Every pass begins the application's pending state again and applies the whole pool to it, also when nothing was put out and no block changed anything.
- No check is admitted while a pass is waiting or under way, and `addTx` holds a transaction that arrives then until the pass is done. That rests on the application calling `admit`. One that never calls it (the key-value application) is held only before its check starts: a check already running when a pass begins is not stopped, is not waited for, and may apply its transaction between two re-checks.
- A pass waits for every check that holds a place, and such a check waits on nothing but its own return; a `checkTx` that never returned after admitting would hold every later pass, the commit's among them, and with the passes every admission that waits for them.
- The fee counts only when lowered limits put transactions out. A full pool does not admit a better-paying transaction by putting out a cheaper one: `addTx` refuses as `full` before the application is asked, so the pool does not know what the newcomer pays.
- The fee is whatever the application's check reports, and an application that reports none gets the newest put out first, whatever they pay.
- A transaction that leaves because the one it depended on was put out is not forgotten as that one is. Sent again while the cache holds its hash, it is answered `seen`.
- Without a shared store transaction (an application handed to the node) the kept height is written after the block's transaction, so a crash between the two leaves the block without it.

Exercises:

1. Add a `maxAge` in blocks to `Mempool`: record the height at admission, and in `update` drop transactions older than the limit before rechecking. Write a unit test with a stateless application that proves age alone evicts.
2. Make `reap` skip, rather than stop at, a transaction that does not fit, and measure block fill on the four-validator benchmark with mixed transaction sizes.
3. Move the recheck off the commit path: run `update`'s recheck after the listeners, or in batches between blocks, and show with a timer that `applyBlock` resolves sooner.
4. `pruneValidatorSets` considers only the sets of the heights a pass removed. Write a sweep, run once when a store is opened, that removes every set by hash that no retained header and no state names (the sets a store pruned by an earlier build still holds), and prove with a test that `validatorSetAtHeight` still answers for every retained height and that evidence for a pruned one is refused.
5. Write a crash test: an `Application` wrapper whose `commit()` throws once; restart the executor on the same store and assert that `replayToApp` replays exactly one block and that the app hash check passes. Then corrupt the stored block and assert it refuses.
6. Implement a `ProcessProposal`-style hook: add an optional `checkBlock(req)` to `Application`, call it from `Consensus.handleProposal` before marking a proposal valid, and have the key-value application reject blocks containing a transaction it would fail.
7. Let a full pool take a transaction that pays more for each byte than the cheapest it holds, by putting that one out. The check must run before the pool knows the fee, so decide what holds the place meanwhile, and what happens to transactions that depended on the one put out.

## Where to next

[Chapter 6, p2p](06-p2p.md): the transport, handshake and gossip that carry the proposals, votes, transaction and evidence announcements this chapter and the last one produce.
