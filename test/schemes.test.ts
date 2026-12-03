import { secp256k1 } from '@noble/curves/secp256k1.js';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CoreApp } from '../src/app/core/app.ts';
import { makeAuthority } from '../src/app/core/authority.ts';
import { signedTxBytes, withFees } from '../src/app/core/client.ts';
import { appGenesisBytes, authorityJson, DEFAULT_FEES } from '../src/app/core/genesis.ts';
import { TYPE } from '../src/app/core/types.ts';
import { decode } from '../src/codec/reader.ts';
import { encode } from '../src/codec/writer.ts';
import { toHex } from '../src/crypto/hash.ts';
import { addressOf, decodePublicKey, decodeSignature, generateSeed, isPublicKey, keyPairFromSeed, publicKeySize, Scheme, schemeOf, sign, signContext, signatureSize, verify } from '../src/crypto/keys.ts';
import { objectId } from '../src/db/id.ts';
import { RpcClient } from '../src/rpc/client.ts';
import { RpcServer } from '../src/rpc/server.ts';
import { genesisState } from '../src/types/state.ts';
import { Keystore } from '../src/wallet/keystore.ts';
import { makeTestnet, seedFor, verifier, waitFor, waitForHeight, type Testnet } from './helpers.ts';

const FAUCET_ID = objectId(TYPE.account, 0);
const msg = new TextEncoder().encode('a message to sign');

describe('signature schemes', () => {
  it('signs and verifies under each scheme, with tagged keys and signatures that tell them apart', () => {
    const ctx = signContext('chain', 'tx');
    for (const scheme of [Scheme.mlDsa44, Scheme.secp256k1, Scheme.falcon512]) {
      const kp = keyPairFromSeed(seedFor(`schemes/${scheme}`), scheme);
      expect(kp.scheme).toBe(scheme);
      expect(kp.publicKey[0]).toBe(scheme);
      expect(kp.publicKey.length).toBe(publicKeySize(scheme));
      const sig = sign(msg, kp.secretKey, ctx);
      expect(sig[0]).toBe(scheme);
      expect(sig.length).toBe(signatureSize(scheme));
      expect(verify(sig, msg, kp.publicKey, ctx)).toBe(true);
      expect(verify(sig, msg, kp.publicKey, signContext('chain', 'vote'))).toBe(false);
      expect(verify(sig, new Uint8Array([...msg, 1]), kp.publicKey, ctx)).toBe(false);
      const tampered = sig.slice();
      tampered[7] ^= 1;
      expect(verify(tampered, msg, kp.publicKey, ctx)).toBe(false);
      // Deterministic: one message, one signature, one hash of anything signed. Not so under Falcon, which draws
      // fresh randomness for each: another signature, as valid as the first.
      const again = sign(msg, kp.secretKey, ctx);
      if (scheme === Scheme.falcon512) expect(toHex(again)).not.toBe(toHex(sig));
      else expect(again).toEqual(sig);
      expect(verify(again, msg, kp.publicKey, ctx)).toBe(true);
      // The tag is what a decoder reads the size from.
      const back = decode(encode((w) => w.fixed(kp.publicKey).fixed(sig)), (r) => ({ publicKey: decodePublicKey(r), sig: decodeSignature(r) }));
      expect(back.publicKey).toEqual(kp.publicKey);
      expect(back.sig).toEqual(sig);
      expect(keyPairFromSeed(generateSeed(scheme), scheme).scheme).toBe(scheme);
    }
    // One seed, three schemes: three keys, three addresses, and none verifies another's signature.
    const seed = seedFor('schemes/shared');
    const ml = keyPairFromSeed(seed, Scheme.mlDsa44);
    const ec = keyPairFromSeed(seed, Scheme.secp256k1);
    const fn = keyPairFromSeed(seed, Scheme.falcon512);
    expect(new Set([ml, ec, fn].map((k) => toHex(k.address))).size).toBe(3);
    for (const a of [ml, ec, fn]) for (const b of [ml, ec, fn]) expect(verify(sign(msg, a.secretKey, ctx), msg, b.publicKey, ctx)).toBe(a === b);
    expect(schemeOf(ec.publicKey)).toBe(Scheme.secp256k1);
    expect(isPublicKey(ec.publicKey.subarray(0, 20))).toBe(false);
    expect(() => decode(new Uint8Array([9, 1, 2, 3]), decodePublicKey)).toThrow(/unknown signature scheme 9/);
    expect(() => decode(new Uint8Array([0, 1, 2, 3]), decodeSignature)).toThrow(/unknown signature scheme 0/);
  });

  it('takes a Falcon key only with its header and every number in range, a signature only whole, and makes a key once for a seed', () => {
    const ctx = signContext('chain', 'tx');
    const kp = keyPairFromSeed(seedFor('schemes/falcon'), Scheme.falcon512);
    // 1 + 897 and 1 + 666 with the tag: the signature is padded to one length whatever it compresses to.
    expect([kp.publicKey.length, kp.secretKey.length, signatureSize(Scheme.falcon512)]).toEqual([898, 1282, 667]);
    expect(new Set(Array.from({ length: 8 }, () => sign(msg, kp.secretKey, ctx).length))).toEqual(new Set([667]));
    expect(isPublicKey(kp.publicKey)).toBe(true);
    // The header names the degree: that of Falcon-1024, or none, is not this scheme's key.
    for (const header of [0x0a, 0x00, 0x08]) {
      const other = kp.publicKey.slice();
      other[1] = header;
      expect(isPublicKey(other)).toBe(false);
    }
    // Each number is 14 bits and below q = 12289. The first and the last set to all ones (16383), and to q exactly.
    const sig = sign(msg, kp.secretKey, ctx);
    const withNumber = (index: number, value: number) => {
      const pk = kp.publicKey.slice();
      for (let bit = 0; bit < 14; bit++) {
        const at = 16 + index * 14 + bit; // bits from the start of the tagged key: a tag and a header come first
        const on = (value >> (13 - bit)) & 1;
        pk[at >> 3] = (pk[at >> 3]! & ~(0x80 >> (at & 7))) | (on ? 0x80 >> (at & 7) : 0);
      }
      return pk;
    };
    for (const index of [0, 255, 511]) {
      for (const value of [12289, 16383]) {
        const pk = withNumber(index, value);
        expect(isPublicKey(pk)).toBe(false);
        expect(verify(sig, msg, pk, ctx)).toBe(false);
      }
      // The largest allowed is a key, though not this signer's.
      const pk = withNumber(index, 12288);
      expect(isPublicKey(pk)).toBe(true);
      expect(verify(sig, msg, pk, ctx)).toBe(false);
      expect(() => decode(encode((w) => w.fixed(pk)), decodePublicKey)).not.toThrow();
    }
    expect(isPublicKey(kp.publicKey.subarray(0, 897))).toBe(false);
    expect(isPublicKey(new Uint8Array([...kp.publicKey, 0]))).toBe(false);
    // A signature: cut short, lengthened, with a bit set in its padding, with its header or its nonce changed.
    expect(verify(sig.subarray(0, 666), msg, kp.publicKey, ctx)).toBe(false);
    expect(verify(new Uint8Array([...sig, 0]), msg, kp.publicKey, ctx)).toBe(false);
    for (const at of [666, 1, 2, 41]) {
      const bad = sig.slice();
      bad[at]! ^= 1;
      expect(verify(bad, msg, kp.publicKey, ctx)).toBe(false);
    }
    expect(verify(new Uint8Array(667).fill(0, 1).fill(Scheme.falcon512, 0, 1), msg, kp.publicKey, ctx)).toBe(false);
    // The context is signed over with its length: one that ends where the message begins is not the same.
    const split = (c: string, m: string) => [new TextEncoder().encode(c), new TextEncoder().encode(m)] as const;
    const [c1, m1] = split('ab', 'c');
    const [c2, m2] = split('a', 'bc');
    expect(verify(sign(m1, kp.secretKey, c1), m2, kp.publicKey, c2)).toBe(false);
    // One seed, one key, whether it is made or remembered; and a caller that changes what it was given changes only that.
    const started = performance.now();
    const first = keyPairFromSeed(seedFor('schemes/falcon/again'), Scheme.falcon512);
    const making = performance.now() - started;
    const pub = toHex(first.publicKey);
    first.secretKey.fill(0);
    first.publicKey.fill(0);
    const second = keyPairFromSeed(seedFor('schemes/falcon/again'), Scheme.falcon512);
    expect(toHex(second.publicKey)).toBe(pub);
    second.secretKey.fill(0);
    second.publicKey.fill(0);
    second.address.fill(0);
    const third = keyPairFromSeed(seedFor('schemes/falcon/again'), Scheme.falcon512);
    expect(toHex(third.publicKey)).toBe(pub);
    expect(toHex(third.address)).toBe(toHex(addressOf(third.publicKey)));
    expect(verify(sign(msg, third.secretKey, ctx), msg, third.publicKey, ctx)).toBe(true);
    // The search for the key was run once: fifty more for the seed take less together than making it took (some
    // sixty milliseconds, against a lookup and three copies each).
    const again = performance.now();
    for (let i = 0; i < 50; i++) keyPairFromSeed(seedFor('schemes/falcon/again'), Scheme.falcon512);
    expect(performance.now() - again).toBeLessThan(making);
    // The key of a seed is fixed for good: what a chain's genesis names must be what the seed makes on any machine.
    expect(toHex(keyPairFromSeed(new Uint8Array(32).fill(7), Scheme.falcon512).address)).toBe('b69b57207aba7a7027fa68ed1b3f3b09052aeb41dd3387a7d5791ad246453b2c');
  });

  it('refuses the high-S twin of a secp256k1 signature, so no one but the signer can make a second valid one', () => {
    const ctx = signContext('chain', 'tx');
    const kp = keyPairFromSeed(seedFor('schemes/lowS'), Scheme.secp256k1);
    const sig = sign(msg, kp.secretKey, ctx);
    const n = secp256k1.Point.Fn.ORDER;
    const s = BigInt('0x' + toHex(sig.subarray(33)));
    const twin = new Uint8Array(sig);
    twin.set(Buffer.from((n - s).toString(16).padStart(64, '0'), 'hex'), 33);
    expect(verify(sig, msg, kp.publicKey, ctx)).toBe(true);
    expect(verify(twin, msg, kp.publicKey, ctx)).toBe(false);
  });

  it('keeps each key\'s scheme in the keystore, reads a version 1 file as ML-DSA-44 and writes it as version 2', () => {
    const dir = mkdtempSync(join(tmpdir(), 'schemes-'));
    try {
      const path = join(dir, 'keystore.json');
      const ks = Keystore.create(path, 'pw');
      // ML-DSA-44 whatever CHAIN_SCHEME says, since the file is made to look like one from before secp256k1 below.
      const ml = ks.add('ml', undefined, Scheme.mlDsa44);
      const ec = ks.add('ec', undefined, Scheme.secp256k1);
      const fn = ks.add('fn', undefined, Scheme.falcon512);
      const again = Keystore.open(path, 'pw');
      expect(again.get('ml').scheme).toBe(ml.scheme);
      expect(again.get('ec').scheme).toBe(Scheme.secp256k1);
      expect(toHex(again.get('ec').publicKey)).toBe(toHex(ec.publicKey));
      // A Falcon key comes back as the key its seed makes, and signs.
      expect(again.get('fn').scheme).toBe(Scheme.falcon512);
      expect(toHex(again.get('fn').publicKey)).toBe(toHex(fn.publicKey));
      expect(verify(sign(msg, again.get('fn').secretKey, signContext('chain', 'tx')), msg, fn.publicKey, signContext('chain', 'tx'))).toBe(true);
      expect(again.list().map((k) => [k.name, k.scheme])).toEqual([
        ['ml', 'ml-dsa-44'],
        ['ec', 'secp256k1'],
        ['fn', 'falcon-512'],
      ]);
      // A file from before there were two schemes names none; its keys are ML-DSA-44.
      const file = JSON.parse(readFileSync(path, 'utf8')) as { version: number; keys: Record<string, { scheme?: string }> };
      expect(file.version).toBe(2);
      file.version = 1;
      delete file.keys['ml']!.scheme;
      writeFileSync(path, JSON.stringify(file));
      const old = Keystore.open(path, 'pw');
      expect(old.version).toBe(1);
      expect(old.get('ml').scheme).toBe(Scheme.mlDsa44);
      expect(old.list()[0]!.scheme).toBe('ml-dsa-44');
      // Reading left the file as it was; the next change writes it as version 2, with the scheme of every key named.
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(file);
      old.add('new', undefined, Scheme.secp256k1);
      const upgraded = JSON.parse(readFileSync(path, 'utf8')) as { version: number; keys: Record<string, { scheme?: string }> };
      expect(upgraded.version).toBe(2);
      expect(Object.entries(upgraded.keys).map(([name, k]) => [name, k.scheme])).toEqual([
        ['ml', 'ml-dsa-44'],
        ['ec', 'secp256k1'],
        ['fn', 'falcon-512'],
        ['new', 'secp256k1'],
      ]);
      expect(toHex(Keystore.open(path, 'pw').get('ml').publicKey)).toBe(toHex(ml.publicKey));
      // A handle that read a version 1 file and writes after the file has gone still names every key's scheme.
      const gone = join(dir, 'gone.json');
      writeFileSync(gone, JSON.stringify(file));
      const handle = Keystore.open(gone, 'pw');
      rmSync(gone);
      handle.add('later', undefined, Scheme.secp256k1);
      const rewritten = JSON.parse(readFileSync(gone, 'utf8')) as { version: number; keys: Record<string, { scheme?: string }> };
      expect(rewritten.version).toBe(2);
      expect(Object.values(rewritten.keys).map((k) => k.scheme)).toEqual(['ml-dsa-44', 'secp256k1', 'falcon-512', 'secp256k1']);
      expect(toHex(Keystore.open(gone, 'pw').get('ml').publicKey)).toBe(toHex(ml.publicKey));
      // In a version 2 file a key that names no scheme is damaged, not assumed to be ML-DSA-44.
      delete upgraded.keys['ec']!.scheme;
      writeFileSync(path, JSON.stringify(upgraded));
      const damaged = Keystore.open(path, 'pw');
      expect(() => damaged.get('ec')).toThrow(/names no scheme/);
      expect(() => damaged.list()).toThrow(/key ec names no scheme/);
      expect(toHex(damaged.get('ml').publicKey)).toBe(toHex(ml.publicKey));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a genesis whose validator keys are not of the scheme it names', () => {
    const ml = keyPairFromSeed(seedFor('schemes/genesis'), Scheme.mlDsa44);
    const ec = keyPairFromSeed(seedFor('schemes/genesis'), Scheme.secp256k1);
    const base = { chainId: 'g', genesisTime: 0n, appState: new Uint8Array() };
    expect(() => genesisState({ ...base, signatureScheme: 'secp256k1', validators: [{ publicKey: ml.publicKey, power: 1n }] }, new Uint8Array(32))).toThrow(/not a secp256k1 key/);
    expect(() => genesisState({ ...base, validators: [{ publicKey: ec.publicKey, power: 1n }] }, new Uint8Array(32))).toThrow(/not a ml-dsa-44 key/);
    expect(genesisState({ ...base, signatureScheme: 'secp256k1', validators: [{ publicKey: ec.publicKey, power: 1n }] }, new Uint8Array(32)).scheme).toBe(Scheme.secp256k1);
    expect(genesisState({ ...base, validators: [{ publicKey: ml.publicKey, power: 1n }] }, new Uint8Array(32)).scheme).toBe(Scheme.mlDsa44);
  });
});

describe.each([
  { name: 'secp256k1', scheme: Scheme.secp256k1, size: 65 },
  { name: 'falcon-512', scheme: Scheme.falcon512, size: 667 },
] as const)('a chain on $name', ({ name, scheme, size }) => {
  let net: Testnet | null = null;
  let server: RpcServer | null = null;
  afterEach(async () => {
    await server?.stop();
    server = null;
    await net?.stop();
    net = null;
  });

  it('runs on its keys end to end and refuses keys and signatures of another scheme', async () => {
    const faucet = keyPairFromSeed(seedFor('schemes/faucet'), scheme);
    const alice = keyPairFromSeed(seedFor('schemes/alice'), scheme);
    const stranger = keyPairFromSeed(seedFor('schemes/alice'), Scheme.mlDsa44);
    net = await makeTestnet({
      validators: 4,
      scheme,
      appFor: (_i, _d, genesis) => new CoreApp({ genesis, verifier }),
      appState: new TextDecoder().decode(appGenesisBytes({ accounts: [{ name: 'faucet', owner: authorityJson([faucet.publicKey]), active: authorityJson([faucet.publicKey]), balance: '1000000000' }], staking: { inflationMinBps: 0, inflationMaxBps: 0 } })),
    });
    const node = net.nodes[0]!;
    const chainId = net.genesis.chainId;
    await waitForHeight(net.nodes, 3n);
    expect(node.executor.state.scheme).toBe(scheme);
    expect(node.nodeKey.scheme).toBe(scheme);
    // Commits are made of this scheme's signatures: a tag and 64 bytes, or a tag and 666, against 2421 for ML-DSA-44.
    const commit = node.store.loadBlock(2n)!.commit;
    expect(signatureSize(scheme)).toBe(size);
    expect(commit.signatures.filter((s) => s !== null).map((s) => s.length)).toEqual(commit.signatures.filter((s) => s !== null).map(() => size));
    expect(commit.signatures.filter((s) => s !== null).length).toBeGreaterThanOrEqual(3);
    server = new RpcServer(node, { port: 0 });
    await server.start();
    const rpc = new RpcClient(server.url);
    expect(((await rpc.call('status', {})) as { signatureScheme: string }).signatureScheme).toBe(name);

    // A transaction signed with a key of the chain's scheme lands.
    const exp = () => BigInt(Date.now()) + 60_000n;
    const create = signedTxBytes(chainId, { expiration: exp(), operations: withFees([{ type: 'accountCreate', registrar: FAUCET_ID, name: 'alice', owner: makeAuthority([alice.publicKey]), active: makeAuthority([alice.publicKey]) }], DEFAULT_FEES) }, [faucet]);
    expect((await node.submitTx(create)).status).toBe('added');
    await waitFor(() => node.store.txLocation(new Uint8Array(32)) === null && (node.app as CoreApp).accountByName('alice') !== null, 15_000, 'alice to be created');

    // The same operation with an ML-DSA key in the authority is refused for its scheme, before anything else.
    const wrongKey = signedTxBytes(chainId, { expiration: exp(), operations: withFees([{ type: 'accountCreate', registrar: FAUCET_ID, name: 'bob', owner: makeAuthority([stranger.publicKey]), active: makeAuthority([stranger.publicKey]) }], DEFAULT_FEES) }, [faucet]);
    expect((await node.submitTx(wrongKey)).error).toMatch(new RegExp(`must be a ${name} key`));
    // A validator whose consensus key is of the other scheme, likewise.
    const wrongValidator = signedTxBytes(chainId, { expiration: exp(), operations: withFees([{ type: 'validatorCreate', operator: FAUCET_ID, consensusKey: stranger.publicKey, selfBond: 1000n }], DEFAULT_FEES) }, [faucet]);
    expect((await node.submitTx(wrongValidator)).error).toMatch(new RegExp(`consensus key must be a ${name} key`));
    // A signature of the other scheme, even under the right address, is refused for its scheme.
    const body = { expiration: exp(), operations: withFees([{ type: 'transfer' as const, from: FAUCET_ID, to: objectId(TYPE.account, 1), asset: objectId(TYPE.asset, 0), amount: 1n }], DEFAULT_FEES) };
    const mlTwin = keyPairFromSeed(seedFor('schemes/faucet'), Scheme.mlDsa44);
    const forged = signedTxBytes(chainId, body, [mlTwin]);
    const { decodeTransaction, encodeTransaction } = await import('../src/app/core/tx.ts');
    const parsed = decodeTransaction(forged);
    const relabelled = encodeTransaction({ ...parsed, signatures: [{ address: faucet.address, signature: parsed.signatures[0]!.signature }] });
    expect((await node.submitTx(relabelled)).error).toMatch(/another scheme/);
  });
});
