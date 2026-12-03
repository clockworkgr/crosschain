import { describe, expect, it } from 'vitest';
import { txHash } from '../src/types/block.ts';
import { decode, CodecError } from '../src/codec/reader.ts';
import { encode } from '../src/codec/writer.ts';
import { bytesEqual, sha256, toHex } from '../src/crypto/hash.ts';
import { addressOf, keyPairFromSeed, Scheme, sign, signContext, verify } from '../src/crypto/keys.ts';
import { WorkerVerifier } from '../src/crypto/verifier.ts';
import { DoubleSignError, MemorySignStateStore, PrivValidator } from '../src/consensus/privval.ts';
import { KvStoreApp } from '../src/app/kvstore.ts';
import { Mempool } from '../src/mempool.ts';
import { decodeMessage, encodeMessage, type Message } from '../src/p2p/messages.ts';
import { ValidatorSet } from '../src/types/validator.ts';
import { VoteType } from '../src/types/vote.ts';
import { seedFor, tx } from './helpers.ts';

describe('codec', () => {
  it('round-trips every primitive', () => {
    const bytes = encode((w) => {
      w.u8(255).bool(true).u32(0xdeadbeef).u64(2n ** 64n - 1n).i64(-5n).bytes(new Uint8Array([1, 2, 3])).string('héllo');
      w.option(null, (w, v: number) => w.u8(v)).option(7, (w, v) => w.u8(v));
      w.array([1n, 2n], (w, x) => w.u64(x));
    });
    const out = decode(bytes, (r) => ({
      a: r.u8(),
      b: r.bool(),
      c: r.u32(),
      d: r.u64(),
      e: r.i64(),
      f: r.bytes(),
      g: r.string(),
      h: r.option((r) => r.u8()),
      i: r.option((r) => r.u8()),
      j: r.array((r) => r.u64()),
    }));
    expect(out).toEqual({ a: 255, b: true, c: 0xdeadbeef, d: 2n ** 64n - 1n, e: -5n, f: new Uint8Array([1, 2, 3]), g: 'héllo', h: null, i: 7, j: [1n, 2n] });
  });

  it('rejects truncated input, trailing bytes, and hostile lengths', () => {
    expect(() => decode(new Uint8Array([0, 0]), (r) => r.u32())).toThrow(CodecError);
    expect(() => decode(new Uint8Array([1, 2]), (r) => r.u8())).toThrow(/trailing/);
    expect(() => decode(new Uint8Array([0xff, 0xff, 0xff, 0xff]), (r) => r.bytes())).toThrow(CodecError);
    expect(() => decode(new Uint8Array([0xff, 0xff, 0xff, 0xff]), (r) => r.array((r) => r.u8()))).toThrow(CodecError);
  });

  it('round-trips p2p messages', () => {
    const msgs: Message[] = [
      { type: 'addrRequest' },
      { type: 'addrResponse', addrs: ['a:1', 'b:2'] },
      { type: 'status', height: 99n },
      { type: 'inv', kind: 1, hashes: [sha256(new Uint8Array([1]))] },
      { type: 'reject', code: 3, reason: 'nope' },
    ];
    for (const m of msgs) expect(decodeMessage(encodeMessage(m))).toEqual(m);
  });
});

describe('keys and signatures', () => {
  const kp = keyPairFromSeed(seedFor('k'));
  const msg = new TextEncoder().encode('msg');

  it('signs deterministically, or with fresh randomness under Falcon, and binds the context', () => {
    const ctx = signContext('c', 'tx');
    const s1 = sign(msg, kp.secretKey, ctx);
    const s2 = sign(msg, kp.secretKey, ctx);
    expect(bytesEqual(s1, s2)).toBe(kp.scheme !== Scheme.falcon512);
    expect(verify(s2, msg, kp.publicKey, ctx)).toBe(true);
    expect(verify(s1, msg, kp.publicKey, ctx)).toBe(true);
    expect(verify(s1, msg, kp.publicKey, signContext('c', 'vote'))).toBe(false);
    expect(verify(s1, msg, kp.publicKey, signContext('other', 'tx'))).toBe(false);
    expect(verify(s1, new Uint8Array([0]), kp.publicKey, ctx)).toBe(false);
  });

  it('derives the same key from the same seed and addresses are hashes', () => {
    expect(toHex(keyPairFromSeed(seedFor('k')).publicKey)).toBe(toHex(kp.publicKey));
    expect(toHex(addressOf(kp.publicKey))).toBe(toHex(sha256(kp.publicKey)));
  });

  it('verifies in worker threads', async () => {
    const pool = new WorkerVerifier(2);
    try {
      const ctx = signContext('c', 'tx');
      const jobs = Array.from({ length: 5 }, (_, i) => ({ sig: sign(msg, kp.secretKey, ctx), msg, publicKey: kp.publicKey, context: ctx }));
      jobs[2]!.sig = new Uint8Array(jobs[2]!.sig).fill(0, 0, 8);
      expect(await pool.verify(jobs)).toEqual([true, true, false, true, true]);
    } finally {
      await pool.close();
    }
  });
});

describe('validator set', () => {
  const keys = [0, 1, 2].map((i) => keyPairFromSeed(seedFor(`v${i}`)));

  it('picks proposers in proportion to voting power', () => {
    const set = ValidatorSet.create([
      { publicKey: keys[0]!.publicKey, power: 1n },
      { publicKey: keys[1]!.publicKey, power: 2n },
      { publicKey: keys[2]!.publicKey, power: 3n },
    ]);
    const counts = new Map<string, number>();
    let s = set;
    for (let i = 0; i < 600; i++) {
      const p = toHex(s.proposer().address);
      counts.set(p, (counts.get(p) ?? 0) + 1);
      s = s.copy();
      s.incrementProposerPriority(1);
    }
    expect(counts.get(toHex(keys[0]!.address))).toBe(100);
    expect(counts.get(toHex(keys[1]!.address))).toBe(200);
    expect(counts.get(toHex(keys[2]!.address))).toBe(300);
  });

  it('applies updates, hashes independently of priorities, and survives a codec round-trip', () => {
    const set = ValidatorSet.create([
      { publicKey: keys[0]!.publicKey, power: 5n },
      { publicKey: keys[1]!.publicKey, power: 5n },
    ]);
    const grown = set.applyUpdates([{ publicKey: keys[2]!.publicKey, power: 5n }]);
    expect(grown.size).toBe(3);
    expect(grown.byAddress(keys[2]!.address)!.priority).toBeLessThan(0n);
    const shrunk = grown.applyUpdates([{ publicKey: keys[0]!.publicKey, power: 0n }]);
    expect(shrunk.size).toBe(2);
    expect(() => shrunk.applyUpdates([{ publicKey: keys[0]!.publicKey, power: 0n }])).toThrow(/unknown/);
    const bumped = set.copy();
    bumped.incrementProposerPriority(3);
    expect(toHex(bumped.hash())).toBe(toHex(set.hash()));
    const back = decode(encode((w) => bumped.encode(w)), ValidatorSet.decode);
    expect(toHex(back.proposer().address)).toBe(toHex(bumped.proposer().address));
    expect(back.validators.map((v) => v.priority)).toEqual(bumped.validators.map((v) => v.priority));
  });
});

describe('private validator', () => {
  it('refuses to sign backwards or conflicting content, allows identical re-signs', () => {
    const pv = new PrivValidator(keyPairFromSeed(seedFor('pv')), new MemorySignStateStore(), 'c');
    const base = { type: VoteType.Prevote, height: 5n, round: 1, blockHash: null, polRound: -1, validatorIndex: 0 };
    const sig = pv.signVote('c', base);
    expect(bytesEqual(pv.signVote('c', base), sig)).toBe(true);
    expect(() => pv.signVote('c', { ...base, blockHash: new Uint8Array(32) })).toThrow(DoubleSignError);
    expect(() => pv.signVote('c', { ...base, round: 0 })).toThrow(DoubleSignError);
    expect(() => pv.signVote('c', { ...base, height: 4n })).toThrow(DoubleSignError);
    expect(() => pv.signVote('c', { ...base, type: VoteType.Precommit })).not.toThrow();
    expect(() => pv.signVote('c', { ...base, type: VoteType.Prevote })).toThrow(DoubleSignError);
    expect(() => pv.signVote('c', { ...base, height: 6n, round: 0 })).not.toThrow();
  });
});

describe('mempool', () => {
  it('dedupes, rejects invalid, reaps FIFO, and drops committed transactions', async () => {
    const mp = new Mempool(new KvStoreApp(), { maxTxBytes: 64 });
    expect((await mp.addTx(tx('a=1'))).status).toBe('added');
    expect((await mp.addTx(tx('a=1'))).status).toBe('seen');
    expect((await mp.addTx(tx('bad'))).status).toBe('invalid');
    expect((await mp.addTx(new Uint8Array(100))).status).toBe('too-large');
    expect((await mp.addTx(tx('b=2'))).status).toBe('added');
    expect(mp.reap(1_000_000).map((t) => new TextDecoder().decode(t))).toEqual(['a=1', 'b=2']);
    expect(mp.reap(8).length).toBe(1);
    await mp.update([tx('a=1')]);
    expect(mp.size).toBe(1);
  });

  it('holds no more bytes than its limit, and puts out the newest of equal payers that lowered limits have no room for, with no commit to wait for', async () => {
    // Each transaction is 'kNN=' and a value: 20 bytes.
    const t = (i: number) => tx(`k${String(i).padStart(2, '0')}=${'x'.repeat(16)}`);
    expect(t(0).length).toBe(20);
    const checked: string[] = [];
    const app = new KvStoreApp();
    const check = app.checkTx.bind(app);
    app.checkTx = async (bytes: Uint8Array) => {
      checked.push(new TextDecoder().decode(bytes).slice(0, 3));
      return check(bytes);
    };
    const mp = new Mempool(app, { maxTxs: 10, maxBytes: 100 });
    for (let i = 0; i < 5; i++) expect((await mp.addTx(t(i))).status).toBe('added');
    expect(mp.bytes).toBe(100);
    // Half the places are free and none of the bytes: the pool is full, and says it takes no more.
    expect(mp.accepting).toBe(false);
    checked.length = 0;
    expect((await mp.addTx(t(5))).status).toBe('full');
    expect(checked).toEqual([]);
    // A refused one is not remembered: with room it gets in.
    await mp.update([t(0)]);
    expect(mp.bytes).toBe(80);
    expect((await mp.addTx(t(5))).status).toBe('added');

    // The limit lowered to three places, and with it to three tenths of the bytes: one transaction's worth. The
    // oldest stays, the rest go without a block to wait for, and only what stays is checked again.
    const evictions: number[] = [];
    mp.on('evicted', (n) => evictions.push(n));
    checked.length = 0;
    mp.setLimit(3);
    expect(mp.currentByteLimit).toBe(30);
    expect(await mp.update([])).toBe(0); // the pass the lowering started runs first, and leaves this one nothing
    expect(evictions).toEqual([4]);
    checked.length = 0;
    expect(await mp.update([])).toBe(0);
    expect(mp.list()).toEqual([t(1)]);
    expect(mp.bytes).toBe(20);
    expect(checked).toEqual(['k01']);
    // What was put out is forgotten, so it is taken again when there is room for it.
    expect(mp.seen(txHash(t(2)))).toBe(false);
    mp.setLimit(10);
    expect((await mp.addTx(t(2))).status).toBe('added');
    // By count alone: two places, bytes to spare.
    const few = new Mempool(new KvStoreApp(), { maxTxs: 4, maxBytes: 1_000 });
    for (let i = 0; i < 4; i++) expect((await few.addTx(t(i))).status).toBe('added');
    few.setLimit(2);
    await few.update([]);
    expect(few.list()).toEqual([t(0), t(1)]);
    // Raised or left where the pool fits, nothing is put out and no pass is started.
    few.setLimit(4);
    few.setLimit(2);
    await few.update([]);
    expect(few.list()).toEqual([t(0), t(1)]);
  });


  it('puts out first what pays least for each byte, the newest first among equals, and what spent what those brought', async () => {
    // The first byte is what the transaction pays, the second what it needs to have been applied before it (0 for
    // nothing), the rest make up its length.
    const t = (fee: number, length: number, id: number, needs = 0) => new Uint8Array([fee, needs, id, ...new Array<number>(length - 3).fill(0)]);
    const applied = new Set<number>();
    const app: KvStoreApp & { resetPending?: () => void } = new KvStoreApp();
    app.checkTx = async (bytes: Uint8Array) => {
      if (bytes[1] !== 0 && !applied.has(bytes[1]!)) return { ok: false, error: 'spends what is not there' };
      applied.add(bytes[2]!);
      return bytes[0] === 0 ? { ok: true } : { ok: true, fee: BigInt(bytes[0]!) };
    };
    app.resetPending = () => applied.clear();
    const mp = new Mempool(app, { maxTxs: 10, maxBytes: 1000 });
    const cheap = t(10, 10, 1); // 1 a byte
    const dear = t(60, 20, 2); // 3 a byte: it pays most in all, and is not the oldest
    const large = t(40, 40, 3); // 1 a byte, and newer than the other that pays so
    const free = t(0, 10, 4); // the application says nothing of what it pays
    const middling = t(20, 10, 5); // 2 a byte
    const child = t(90, 10, 6, 3); // 9 a byte, and it spends what `large` brought
    for (const x of [cheap, dear, large, free, middling, child]) expect((await mp.addTx(x)).status).toBe('added');
    const evictions: number[] = [];
    mp.on('evicted', (n) => evictions.push(n));

    // Room for five: the one that pays nothing goes, though three are newer and one is larger.
    mp.setLimit(5);
    await mp.update([]);
    expect(mp.list()).toEqual([cheap, dear, large, middling, child]);
    // Room for four: of the two that pay 1 a byte the newer goes, and with it the one that spent what it brought,
    // which is not counted among those put out.
    mp.setLimit(4);
    await mp.update([]);
    expect(mp.list()).toEqual([cheap, dear, middling]);
    expect(evictions).toEqual([1, 1]);
    // What stays keeps the order it came in, which is the order a block takes it in.
    expect(mp.reap(1000)).toEqual([cheap, dear, middling]);
    // Bytes count as places do: 30 of the 40 held are allowed, and the cheapest for each byte makes the room.
    const narrow = new Mempool(app, { maxTxs: 4, maxBytes: 40 });
    applied.clear();
    for (const x of [cheap, dear, middling]) expect((await narrow.addTx(x)).status).toBe('added');
    narrow.setLimit(3);
    await narrow.update([]);
    expect(narrow.list()).toEqual([dear, middling]);
    expect(narrow.bytes).toBe(30);
  });
  it('remembers the last transactions it saw, the newest taking the oldest one\'s place', async () => {
    const mp = new Mempool(new KvStoreApp(), { cacheSize: 3 });
    const seen = async (t: string) => (await mp.addTx(tx(t))).status === 'seen';
    for (const t of ['a=1', 'b=1', 'c=1']) expect((await mp.addTx(tx(t))).status).toBe('added');
    await mp.update(['a=1', 'b=1', 'c=1'].map(tx));
    // Committed and gone from the pool, yet still remembered: gossip need not bring them again.
    for (const t of ['a=1', 'b=1', 'c=1']) expect(await seen(t)).toBe(true);
    // Seven more go round the ring more than twice; the three newest are what is left.
    for (let i = 0; i < 7; i++) expect((await mp.addTx(tx(`d=${i}`))).status).toBe('added');
    expect(await seen('d=6')).toBe(true);
    expect(await seen('d=5')).toBe(true);
    expect(await seen('d=4')).toBe(true);
    // What is still pooled counts as seen whatever the cache holds; once committed, only the cache speaks.
    expect(mp.seen(txHash(tx('d=3')))).toBe(true);
    await mp.update(Array.from({ length: 7 }, (_, i) => tx(`d=${i}`)));
    expect(mp.seen(txHash(tx('d=3')))).toBe(false);
    expect(mp.seen(txHash(tx('a=1')))).toBe(false);
  });
});
