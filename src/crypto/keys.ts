/**
 * Signatures: three schemes, one per chain.
 *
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
 *
 * Genesis names the chain's scheme. Every public key, secret key and signature
 * carries a one-byte scheme tag in front of its raw bytes, so a decoder knows
 * the size that follows and a verifier knows which scheme to run; the chain
 * refuses the other schemes wherever a key or a signature enters it (genesis,
 * validator sets and their updates, account authorities, transactions). One
 * scheme serves validator votes and proposals, transactions and p2p identity.
 */
import { createHash, randomBytes } from 'node:crypto';
import { falcon512padded } from '@noble/post-quantum/falcon.js';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { CodecError, type Reader } from '../codec/reader.ts';
import { sha256, toHex } from './hash.ts';

export const SEED_SIZE = 32;
export const ADDRESS_SIZE = 32;

export const Scheme = { mlDsa44: 1, secp256k1: 2, falcon512: 3 } as const;
export type SchemeTag = (typeof Scheme)[keyof typeof Scheme];
export type SchemeName = 'ml-dsa-44' | 'secp256k1' | 'falcon-512';
export const SCHEME_NAMES: readonly SchemeName[] = ['ml-dsa-44', 'secp256k1', 'falcon-512'];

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

const SCHEMES: Record<SchemeTag, SchemeImpl> = { [Scheme.mlDsa44]: mlDsa44, [Scheme.secp256k1]: secp, [Scheme.falcon512]: falcon };

function impl(tag: number): SchemeImpl {
  const s = SCHEMES[tag as SchemeTag];
  if (!s) throw new Error(`unknown signature scheme ${tag}`);
  return s;
}

export function schemeTag(name: string): SchemeTag {
  for (const s of Object.values(SCHEMES)) if (s.name === name) return s.tag;
  throw new Error(`unknown signature scheme "${name}"; one of ${SCHEME_NAMES.join(', ')}`);
}

export function schemeName(tag: SchemeTag): SchemeName {
  return impl(tag).name;
}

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

/** Tagged sizes: the tag byte plus the raw key or signature. */
export function publicKeySize(tag: SchemeTag): number {
  return 1 + impl(tag).publicKeySize;
}

export function signatureSize(tag: SchemeTag): number {
  return 1 + impl(tag).signatureSize;
}

export const MAX_PUBLIC_KEY_SIZE = 1 + mlDsa44.publicKeySize;
export const MAX_SIGNATURE_SIZE = 1 + mlDsa44.signatureSize;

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

/** All zero bytes of a scheme's signature size, for a stand-in that is never verified. */
export function zeroSignature(tag: SchemeTag): Uint8Array {
  return tagged(tag, new Uint8Array(impl(tag).signatureSize));
}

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

export function addressOf(publicKey: Uint8Array): Uint8Array {
  return sha256(publicKey);
}

export type SignPurpose = 'vote' | 'proposal' | 'tx' | 'p2p';

/**
 * A context string (max 255 bytes) bound into every signature: ML-DSA takes
 * it natively, ECDSA gets it hashed in ahead of the message, Falcon signs it
 * ahead of the message. Using
 * "<chainId>/<purpose>" means a vote signature can never be replayed as a
 * transaction, or on another chain, without any manual message prefixing.
 */
export function signContext(chainId: string, purpose: SignPurpose): Uint8Array {
  const ctx = new TextEncoder().encode(`${chainId}/${purpose}`);
  if (ctx.length > 255) throw new Error('sign context too long');
  return ctx;
}

/** Sign with the scheme the secret key is tagged with; the signature carries the same tag. */
export function sign(msg: Uint8Array, secretKey: Uint8Array, context: Uint8Array): Uint8Array {
  const s = impl(secretKey[0] ?? 0);
  if (secretKey.length !== 1 + s.secretKeySize) throw new Error('bad secret key size');
  return tagged(s.tag, s.sign(msg, secretKey.subarray(1), context));
}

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
