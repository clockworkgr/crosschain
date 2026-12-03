import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CoreApp } from '../src/app/core/app.ts';
import { appGenesisBytes, authorityJson } from '../src/app/core/genesis.ts';
import { KvStoreApp } from '../src/app/kvstore.ts';
import { MemorySignStateStore } from '../src/consensus/privval.ts';
import { toHex } from '../src/crypto/hash.ts';
import { sign, signContext, keyPairFromSeed } from '../src/crypto/keys.ts';
import { MemoryBlockStore } from '../src/store/blockstore.ts';
import { MemoryEnv, MemoryKv, type KvEnv } from '../src/store/kv.ts';
import { blockHash } from '../src/types/block.ts';
import { proposalSignBytes } from '../src/types/proposal.ts';
import { VoteType, voteSignBytes, type Vote } from '../src/types/vote.ts';
import { makeTestnet, seedFor, tx, verifier, waitFor, waitForHeight, type Testnet } from './helpers.ts';

let net: Testnet | null = null;
let tmp: string | null = null;
afterEach(async () => {
  await net?.stop();
  net = null;
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = null;
});

describe('persistence and recovery', () => {
  it('a validator restarted from disk resumes with its state, key guard and app intact', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'crosschain-'));
    const dir = tmp;
    net = await makeTestnet({ validators: 4, dataDirFor: (i) => (i === 0 ? join(dir, 'n0') : null) });
    await waitForHeight(net.nodes, 2n);
    await net.nodes[0]!.submitTx(tx('persist=yes'));
    await waitFor(() => (net!.nodes[0]!.app as KvStoreApp).get('persist') === 'yes', 15_000, 'tx applied');
    const stoppedAt = net.nodes[0]!.height;
    await net.nodes[0]!.stop();

    // The rest keep going without it.
    await waitForHeight(net.nodes.slice(1), stoppedAt + 3n);

    const restarted = await net.makeNode(0, { dataDir: join(dir, 'n0') });
    net.nodes[0] = restarted;
    expect(restarted.height).toBe(stoppedAt);
    expect((restarted.app as KvStoreApp).get('persist')).toBe('yes');
    await restarted.start();
    await waitFor(() => restarted.height >= stoppedAt + 5n, 20_000, () => `restarted node to catch up (at ${restarted.height})`);
    // It must now be signing again: within a few blocks a commit carries its signature.
    const h = restarted.height;
    const idx = net.nodes[1]!.executor.state.validators.indexOf(restarted.privValidator!.address);
    const signedAt = (): bigint | null => {
      for (let x = h; x <= net!.nodes[1]!.height; x++) {
        const stored = net!.nodes[1]!.store.loadBlock(x);
        if (stored && stored.commit.signatures[idx] !== null) return x;
      }
      return null;
    };
    await waitFor(() => signedAt() !== null, 15_000, () => `restarted validator to sign (restarted at ${h}, now ${net!.nodes[1]!.height})`);
    expect(signedAt()! - h).toBeLessThan(20n);
    expect(toHex(blockHash(restarted.store.loadBlock(h)!.block))).toBe(toHex(blockHash(net.nodes[1]!.store.loadBlock(h)!.block)));
  });

  it('a node restarted from disk still holds what the proposers of the last heights signed, and reports one that signed another', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'crosschain-'));
    const dir = tmp;
    // Four validators and a node without a key, which is the one stopped: nothing of this is about its own signing.
    net = await makeTestnet({ validators: 4, fullNodes: 1, dataDirFor: (i) => (i === 4 ? join(dir, 'n4') : null) });
    await waitForHeight(net.nodes, 4n);
    await net.nodes[4]!.stop();

    const restarted = await net.makeNode(4, { dataDir: join(dir, 'n4') });
    net.nodes[4] = restarted;
    // The last height it committed before it stopped.
    const late = restarted.height;
    const stored = restarted.store.loadBlock(late)!.block;
    await restarted.start();
    // The heights it kept are held again, the last one it committed among them.
    expect(restarted.consensus.messagesForPeer().pastHeads.some((h) => h.height === late && toHex(h.head.blockHash) === toHex(blockHash(stored)))).toBe(true);

    // The proposer of that height signed another proposal for its round and shows it to this node alone, now.
    // Whose round that was is the node's to say: the same proposal is signed with each validator's key, and only
    // the one by the proposer of the round verifies. (The block may be one an earlier round's proposer made.)
    const round = restarted.consensus.messagesForPeer().pastHeads.find((h) => h.height === late)!.round;
    const unsigned = { height: late, round, polRound: -1, block: { ...stored, header: { ...stored.header, time: stored.header.time + 1n } } };
    const chainId = net.genesis.chainId;
    for (const k of [0, 1, 2, 3].map((i) => keyPairFromSeed(net!.validatorSeed(i)))) {
      await restarted.consensus.handleProposal({ ...unsigned, signature: sign(proposalSignBytes(chainId, unsigned), k.secretKey, signContext(chainId, 'proposal')) }, null);
    }
    const apps = net.nodes.slice(0, 4).map((n) => n.app as KvStoreApp);
    await waitFor(() => apps.every((a) => a.slashed.some((x) => x.kind === 'duplicateProposal' && x.height === late)), 30_000, 'the two proposals to reach every application');
    expect(apps.every((a) => a.slashed.length === 1)).toBe(true);

    // Restarted once more and shown the same again, it makes no second proof of it: it holds the heights it kept,
    // and it knows what the blocks since then carried.
    await restarted.stop();
    const again = await net.makeNode(4, { dataDir: join(dir, 'n4') });
    net.nodes[4] = again;
    await again.start();
    expect(again.consensus.messagesForPeer().pastHeads.some((h) => h.height === late)).toBe(true);
    // The store marked the one block that carried the proof, and the pool was told of it from there: however far
    // back that block lies, as long as it is held.
    const marked = again.store.evidenceHeights();
    expect(marked.length).toBe(1);
    const carried = again.store.loadBlock(marked[0]!)!;
    expect(carried.block.evidence.map((e) => e.kind)).toEqual(['duplicateProposal']);
    expect(again.evidencePool.held.committed).toBe(1);
    // The mark goes with the block.
    const other = new MemoryBlockStore();
    other.saveBlock(carried.block, carried.commit);
    expect(other.evidenceHeights()).toEqual(marked);
    other.deleteBlock(marked[0]!);
    expect(other.evidenceHeights()).toEqual([]);
    for (const k of [0, 1, 2, 3].map((i) => keyPairFromSeed(net!.validatorSeed(i)))) {
      await again.consensus.handleProposal({ ...unsigned, signature: sign(proposalSignBytes(chainId, unsigned), k.secretKey, signContext(chainId, 'proposal')) }, null);
    }
    expect(again.evidencePool.held.pending).toBe(0);
    await waitForHeight(net.nodes.slice(0, 4), net.nodes[0]!.height + 3n);
    expect(apps.every((a) => a.slashed.length === 1)).toBe(true);
  });

  it("saves a block and the application's state in one store transaction when the node holds the application, and in two otherwise", async () => {
    const faucet = keyPairFromSeed(seedFor('onetx/faucet'));
    const appState = new TextDecoder().decode(appGenesisBytes({ accounts: [{ name: 'faucet', owner: authorityJson([faucet.publicKey]), active: authorityJson([faucet.publicKey]), balance: '1000000000' }], staking: { inflationMinBps: 0, inflationMaxBps: 0 } }));
    net = await makeTestnet({ validators: 1, skipStart: [0], chainId: 'onetx', appState });
    await net.nodes[0]!.stop();
    // An environment that notes, for every write to one of its stores, whether a transaction of the environment was open.
    const noting = () => {
      const inner = new MemoryEnv();
      const writes: string[] = [];
      let open = 0;
      let transactions = 0;
      const env: KvEnv = {
        store: (name) => {
          const kv = inner.store(name);
          return { get: (k) => kv.get(k), range: (a, b) => kv.range(a, b), write: (fn) => (writes.push(`${name} ${open > 0 ? 'inside' : 'alone'}`), kv.write(fn)) };
        },
        transaction: (fn) => {
          open++;
          transactions++;
          try {
            fn();
          } finally {
            open--;
          }
        },
        close: () => inner.close(),
      };
      return { env, writes, transactions: () => transactions };
    };
    const run = async (env: KvEnv, app: CoreApp | undefined): Promise<void> => {
      // Each run is a chain from genesis in an environment of its own, so it starts with nothing signed either.
      const node = await net!.makeNode(0, { env, app, signState: new MemorySignStateStore() });
      net!.nodes[0] = node;
      await node.start();
      await waitForHeight([node], 3n);
      await node.stop();
    };
    // The node's own application, in the node's environment: each block is one transaction holding the chain's writes, then the application's.
    const own = noting();
    await run(own.env, undefined);
    const applied = own.writes.filter((w) => w.endsWith('inside'));
    expect(applied.length).toBeGreaterThanOrEqual(9);
    expect(own.transactions()).toBe(applied.length / 3);
    // Between the two, the height as consensus keeps it for evidence: a crash leaves the block and what its validators signed, or neither.
    applied.forEach((w, i) => expect(w).toBe(['chain inside', 'kept inside', 'app inside'][i % 3]));
    // Every write of the application after genesis was inside one.
    expect(own.writes.filter((w) => w === 'app alone').length).toBe(1);
    // An application handed to the node keeps its state where the node cannot see: the chain's writes commit on their own, as before,
    // and the kept height on its own after each.
    const other = noting();
    await run(other.env, new CoreApp({ genesis: net.genesis, verifier, kv: new MemoryKv() }));
    expect(other.transactions()).toBe(0);
    expect(other.writes.every((w) => w === 'chain alone' || w === 'kept alone')).toBe(true);
    const blocks = other.writes.map((w, i) => (w === 'chain alone' && other.writes[i + 1] === 'kept alone' ? i : -1)).filter((i) => i >= 0);
    expect(blocks.length).toBeGreaterThanOrEqual(3);
  });

  it('double-sign evidence is built, included in a block, and handed to the app', async () => {
    net = await makeTestnet({ validators: 4 });
    await waitForHeight(net.nodes, 2n);
    const victim = keyPairFromSeed(net.validatorSeed(3));
    const observer = net.nodes[0]!;
    const height = observer.consensus.height;
    const set = observer.executor.state.validators;
    const idx = set.indexOf(victim.address);
    const ctx = signContext(net.genesis.chainId, 'vote');
    const forge = (hash: Uint8Array): Vote => {
      const unsigned = { type: VoteType.Prevote, height, round: 0, blockHash: hash, polRound: -1, validatorIndex: idx };
      return { ...unsigned, signature: sign(voteSignBytes(net!.genesis.chainId, unsigned), victim.secretKey, ctx) };
    };
    const a = forge(new Uint8Array(32).fill(1));
    const b = forge(new Uint8Array(32).fill(2));
    await observer.consensus.handleVote(a, 'forged');
    await observer.consensus.handleVote(b, 'forged');
    expect(observer.evidencePool.size).toBe(1);

    await waitFor(
      () => net!.nodes.every((n) => (n.app as KvStoreApp).slashed.some((m) => toHex(m.address) === toHex(victim.address))),
      20_000,
      'evidence to reach every app',
    );
    const m = (net.nodes[2]!.app as KvStoreApp).slashed[0]!;
    expect(m.height).toBe(height);
    expect(observer.evidencePool.size).toBe(0);
  });
});
