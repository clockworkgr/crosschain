/**
 * The heights that are over, as consensus keeps them to find evidence in, written to the store: the votes and the
 * proposal heads a node held when each height ended and those that reached it afterwards. Without it a node that
 * was restarted holds nothing of the heights before, and the second half of a proof that reaches it then is dropped
 * for want of the first.
 *
 * One entry for each thing kept, under the height first, so that a vote that comes late is one small write and a
 * height that falls out of the window is one range to delete:
 *
 *   height | 0                          the round the height ended in
 *   height | 1 | round                  what the round's proposer signed
 *   height | 2 | round | type | index   the vote held in that place
 *   height | 3 | round | type | index   the other vote of a validator that signed two for it
 *
 * Which rounds' proposers were already reported for two proposals is not written. The proof may have been waiting
 * in the evidence pool when the node stopped, and the pool is not kept: a node that remembered the report and not
 * the proof would turn the second proposal away when it came again, and the proof would be lost.
 *
 * Nothing here is verified again when it is read back: it was verified before it was kept, and the store is the
 * node's own.
 */
import { decode } from '../codec/reader.ts';
import { encode } from '../codec/writer.ts';
import { key } from '../db/keys.ts';
import { prefixEnd, type KvStore, type KvWriter } from '../store/kv.ts';
import { decodeHead, encodeHead, type ProposalHead } from '../types/evidence.ts';
import { decodeVote, encodeVote, type Vote } from '../types/vote.ts';

const KIND = { maxRound: 0, head: 1, vote: 2, other: 3 } as const;

/** What was kept of one height. */
export interface KeptRecord {
  height: bigint;
  maxRound: number;
  heads: Map<number, ProposalHead>;
  /** The votes held in their places, then the second votes of validators that signed two. */
  votes: Vote[];
  others: Vote[];
}

/** Where consensus writes the heights it keeps. */
export interface KeptHeights {
  /** The whole of a height as it ended, in place of anything held for it. */
  save(record: KeptRecord): void;
  /** One place of a kept height as it stands after a vote came for it late: the vote held there and the one put aside, if any. */
  putPlace(held: Vote, other: Vote | null): void;
  putHead(height: bigint, round: number, head: ProposalHead): void;
  /** Let go of every height below this one. */
  prune(below: bigint): void;
  /** The heights held, lowest first. One without the round it ended in was not written whole and is left out. */
  load(): KeptRecord[];
}

const heightPrefix = (height: bigint) => key((k) => k.u64(height));
const voteKey = (v: Vote, other: boolean) => key((k) => k.u64(v.height).u8(other ? KIND.other : KIND.vote).u32(v.round).u8(v.type).u32(v.validatorIndex));
const roundKey = (height: bigint, kind: number, round: number) => key((k) => k.u64(height).u8(kind).u32(round));
const u32 = (n: number) => encode((w) => w.u32(n));

export class KvKeptHeights implements KeptHeights {
  private readonly kv: KvStore;

  constructor(kv: KvStore) {
    this.kv = kv;
  }

  private clear(w: KvWriter, start: Uint8Array, end: Uint8Array): void {
    for (const [k] of [...this.kv.range(start, end)]) w.del(k);
  }

  save(r: KeptRecord): void {
    this.kv.write((w) => {
      const prefix = heightPrefix(r.height);
      this.clear(w, prefix, prefixEnd(prefix));
      w.put(key((k) => k.u64(r.height).u8(KIND.maxRound)), u32(r.maxRound));
      for (const [round, head] of r.heads) w.put(roundKey(r.height, KIND.head, round), encode((e) => encodeHead(e, head)));
      for (const v of r.votes) w.put(voteKey(v, false), encode((e) => encodeVote(e, v)));
      for (const v of r.others) w.put(voteKey(v, true), encode((e) => encodeVote(e, v)));
    });
  }

  putPlace(held: Vote, other: Vote | null): void {
    this.kv.write((w) => {
      w.put(voteKey(held, false), encode((e) => encodeVote(e, held)));
      if (other) w.put(voteKey(other, true), encode((e) => encodeVote(e, other)));
      else w.del(voteKey(held, true));
    });
  }

  putHead(height: bigint, round: number, head: ProposalHead): void {
    this.kv.write((w) => w.put(roundKey(height, KIND.head, round), encode((e) => encodeHead(e, head))));
  }

  prune(below: bigint): void {
    if (below <= 0n) return;
    this.kv.write((w) => this.clear(w, heightPrefix(0n), heightPrefix(below)));
  }

  load(): KeptRecord[] {
    const byHeight = new Map<bigint, KeptRecord & { whole: boolean }>();
    for (const [k, value] of this.kv.range(heightPrefix(0n), new Uint8Array(9).fill(0xff))) {
      const view = new DataView(k.buffer, k.byteOffset, k.byteLength);
      const height = view.getBigUint64(0);
      const kind = k[8]!;
      let r = byHeight.get(height);
      if (!r) byHeight.set(height, (r = { height, maxRound: 0, heads: new Map(), votes: [], others: [], whole: false }));
      if (kind === KIND.maxRound) {
        r.maxRound = decode(value, (d) => d.u32());
        r.whole = true;
      } else if (kind === KIND.head) r.heads.set(view.getUint32(9), decode(value, decodeHead));
      else if (kind === KIND.vote) r.votes.push(decode(value, decodeVote));
      else if (kind === KIND.other) r.others.push(decode(value, decodeVote));
    }
    return [...byHeight.values()].filter((r) => r.whole).map(({ whole: _whole, ...r }) => r);
  }
}
