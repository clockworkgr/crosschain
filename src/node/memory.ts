/**
 * Memory guard and collection scheduling.
 *
 * The state lives in the heap, so the ceiling that matters is V8's heap
 * limit: past it the process aborts with no chance to stop cleanly. The guard
 * samples the heap and, by how full it is, moves through four levels:
 *
 *   ok         nothing
 *   warn       logged, a major collection started; the node pages what its
 *              blocks do not need (the index trees, most of the history window)
 *   pressure   load is shed: the mempool's limit is lowered, costly RPC methods
 *              and new event streams are refused, the signature cache is
 *              dropped; consensus keeps running on whatever is pooled
 *   critical   a clean stop with a reason, so a supervisor restarts the node
 *              with a larger limit instead of finding a dead process
 *
 * Levels are hysteretic: one is left only a step below where it was entered,
 * so a heap hovering at a threshold does not flap.
 *
 * The scheduler moves collections to known moments. Right after a block
 * commits, when the node is idle until the next proposal, it runs a minor
 * collection (the young generation, a few milliseconds) and, when the heap has
 * grown enough since the last one, starts a major collection asynchronously,
 * so V8 rarely has to pick its own moment inside a round. Both need
 * --expose-gc; without it the scheduler does nothing and says so. Every
 * collection V8 runs, scheduled or not, is observed through perf_hooks and
 * counted, so an operator can see the pauses.
 */
import { PerformanceObserver, constants as perf } from 'node:perf_hooks';
import { totalmem } from 'node:os';
import { getHeapSpaceStatistics, getHeapStatistics } from 'node:v8';
import type { Logger } from '../util/log.ts';

export interface MemoryStats {
  /** Bytes of the V8 heap in use, and the limit past which the process aborts. */
  heapUsed: number;
  heapLimit: number;
  heapTotal: number;
  /**
   * Bytes of the old generation in use, given when the limit is the old generation's (--max-old-space-size): the
   * heap without the young generation, whose garbage the limit does not bound. The levels are taken from it.
   */
  heapOld?: number;
  /**
   * The most the whole heap may take, when that is more than heapLimit: under an old-generation limit V8 adds the
   * young generation's reserve to it. The levels do not count it; what is sized beside the heap does.
   */
  heapCeiling?: number;
  /** Bytes outside the heap: ArrayBuffers (keys, hashes, stored bytes) and other external memory. */
  arrayBuffers: number;
  external: number;
  rss: number;
  /**
   * Bytes of memory the process may use at all: the machine's, or its control group's limit where that is less.
   * Absent when the sample does not say; nothing is sized by the machine then.
   */
  physical?: number;
}

/**
 * NODE_OPTIONS split as Node splits it: at spaces, with double quotes grouping and, inside them, a backslash taking
 * the next character as it is.
 */
export function splitNodeOptions(options: string): string[] {
  const out: string[] = [];
  let arg = '';
  let started = false;
  let quoted = false;
  for (let i = 0; i < options.length; i++) {
    let c = options[i]!;
    if (c === '\\' && quoted && i + 1 < options.length) c = options[++i]!;
    else if (c === ' ' && !quoted) {
      if (started) out.push(arg);
      arg = '';
      started = false;
      continue;
    } else if (c === '"') {
      quoted = !quoted;
      started = true;
      continue;
    }
    arg += c;
    started = true;
  }
  if (started) out.push(arg);
  return out;
}

/**
 * The --max-old-space-size the process runs under, in MiB, or null when none was given. Node reads NODE_OPTIONS
 * first and its command line after, so a flag on the command line wins, and the last of several wins; V8 takes the
 * flag with dashes or underscores alike. Shared with the CLI's `start`, which must not put a limit of its own over
 * one the operator set.
 */
export function heapLimitFlag(execArgv: readonly string[] = process.execArgv, nodeOptions: string = process.env.NODE_OPTIONS ?? ''): number | null {
  const flags = [...splitNodeOptions(nodeOptions), ...execArgv];
  let mib: number | null = null;
  for (const f of flags) {
    const m = /^--max[-_]old[-_]space[-_]size=(\d+)$/.exec(f);
    // A size of 0 is V8's way of saying none was set: it sizes the heap itself, and the last flag wins.
    if (m) mib = Number(m[1]) || null;
  }
  return mib;
}

/**
 * The old generation's limit in bytes, when the process was started with one (--max-old-space-size, as the CLI does).
 * V8's heap_size_limit adds the young generation's reserve to it (three semi-spaces, 192 MiB with 64 MiB ones), which
 * long-lived objects never fill: the process aborts when the old generation is full, so on a heap of 744 MiB the
 * levels' lines, taken from 936 MiB, would sit past the point of the abort and `pressure` would never come.
 */
function oldGenerationLimit(): number | null {
  const mib = heapLimitFlag();
  return mib === null ? null : mib * 1048576;
}

const OLD_LIMIT = oldGenerationLimit();

/**
 * Bytes in use in every space but the young generation's two. Between two minor collections the young generation
 * holds up to a semi-space of garbage (64 MiB as `start` runs the node) that never reaches the old generation: counted
 * against an old-generation limit, it read as a full heap on a node with a small one, 162 MiB "of 153" a moment
 * before a collection left 42.
 */
function oldGenerationUsed(): number {
  let used = 0;
  for (const s of getHeapSpaceStatistics()) if (s.space_name !== 'new_space' && s.space_name !== 'new_large_object_space') used += s.space_used_size;
  return used;
}

/**
 * The memory the process may use: the machine's, or what a control group allows of it where that is less (Node gives
 * 0 where nothing constrains it, and some systems a figure above the machine's). Shared with the CLI's `start`, whose
 * heap limit is a share of the same figure.
 */
export function physicalMemory(total: number = totalmem(), constrained: number = process.constrainedMemory?.() ?? 0): number {
  return constrained > 0 && constrained < total ? constrained : total;
}

const PHYSICAL = physicalMemory();

/** What the process holds outside the heap beside the arena, allowed for when the arena is sized: the dropped trees' chunk cache (128 MiB at most), keys, buffers of the store and the network. */
export const OFF_HEAP_RESERVE = 256 * 1048576;
/** The least an arena is held to: one full slab. */
export const ARENA_FLOOR = 16 * 1048576;

/**
 * The most the arena of encoded objects may take on this machine: what its memory leaves beside a full heap and the
 * reserve, a slab at least. Infinity when the sample does not say what the machine has. The heap's ceiling is the
 * figure to plan with, not the heap in use: the heap may fill to it, and the slabs must still fit then. So the bound
 * is a reservation against the heap the node was allowed, and a node whose heap stays well below its limit may read
 * objects from the store with memory unused; a larger arenaBytes or a smaller heap limit is the answer to that.
 */
export function arenaRoom(s: MemoryStats): number {
  if (s.physical === undefined) return Infinity;
  return Math.max(ARENA_FLOOR, s.physical - (s.heapCeiling ?? s.heapLimit) - OFF_HEAP_RESERVE);
}

export function memoryStats(): MemoryStats {
  const h = getHeapStatistics();
  const m = process.memoryUsage();
  const heapLimit = OLD_LIMIT !== null ? Math.min(OLD_LIMIT, h.heap_size_limit) : h.heap_size_limit;
  const stats: MemoryStats = { heapUsed: h.used_heap_size, heapLimit, heapTotal: h.total_heap_size, arrayBuffers: m.arrayBuffers, external: m.external, rss: m.rss, physical: PHYSICAL };
  if (OLD_LIMIT !== null) stats.heapOld = oldGenerationUsed();
  if (h.heap_size_limit > heapLimit) stats.heapCeiling = h.heap_size_limit;
  return stats;
}

/** The bytes a sample's level is taken from, against its heapLimit: the old generation's when the limit is its, else the whole heap's. */
export function heapInUse(s: MemoryStats): number {
  return s.heapOld ?? s.heapUsed;
}

export type MemoryLevel = 'ok' | 'warn' | 'pressure' | 'critical';
const LEVELS: readonly MemoryLevel[] = ['ok', 'warn', 'pressure', 'critical'];

export interface MemoryGuardOptions {
  /** How often the heap is sampled. */
  intervalMs?: number;
  /** Fractions of the heap limit at which each level is entered. */
  warnAt?: number;
  pressureAt?: number;
  criticalAt?: number;
  /** How far below its threshold a level is left again. */
  hysteresis?: number;
  /** Where the numbers come from; tests inject theirs. */
  stats?: () => MemoryStats;
  log: Logger;
  /** Called on every level change, with the sample that caused it. */
  onLevel?: (level: MemoryLevel, stats: MemoryStats) => void;
  /** Called after every sample, with the level it left the guard at. */
  onSample?: (level: MemoryLevel, stats: MemoryStats) => void;
}

const MiB = (n: number) => Math.round(n / 1048576);

export class MemoryGuard {
  readonly o: Required<Omit<MemoryGuardOptions, 'onLevel' | 'onSample'>> & Pick<MemoryGuardOptions, 'onLevel' | 'onSample'>;
  private levelIndex = 0;
  private timer: NodeJS.Timeout | null = null;
  private last: MemoryStats;

  constructor(opts: MemoryGuardOptions) {
    this.o = { intervalMs: 1000, warnAt: 0.7, pressureAt: 0.85, criticalAt: 0.95, hysteresis: 0.05, stats: memoryStats, ...opts };
    if (!(this.o.warnAt < this.o.pressureAt && this.o.pressureAt < this.o.criticalAt && this.o.criticalAt <= 1)) throw new Error('memory guard thresholds must rise and stay at or below 1');
    this.last = this.o.stats();
  }

  get level(): MemoryLevel {
    return LEVELS[this.levelIndex]!;
  }

  /** The most recent sample. */
  get stats(): MemoryStats {
    return this.last;
  }

  private running = false;

  start(): void {
    if (this.running) return;
    this.running = true;
    this.check();
    // A listener told of the first sample may have stopped the guard: it then stays stopped.
    if (!this.running) return;
    this.timer = setInterval(() => this.check(), this.o.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Take a sample and move the level; returns the level afterwards. */
  check(): MemoryLevel {
    const s = (this.last = this.o.stats());
    const fraction = heapInUse(s) / s.heapLimit;
    const thresholds = [this.o.warnAt, this.o.pressureAt, this.o.criticalAt];
    let idx = this.levelIndex;
    while (idx < thresholds.length && fraction >= thresholds[idx]!) idx++;
    while (idx > 0 && fraction < thresholds[idx - 1]! - this.o.hysteresis) idx--;
    if (idx !== this.levelIndex) {
      const rising = idx > this.levelIndex;
      this.levelIndex = idx;
      const level = this.level;
      const fields = { level, heap: `${MiB(heapInUse(s))}/${MiB(s.heapLimit)} MiB`, arrayBuffers: `${MiB(s.arrayBuffers)} MiB`, rss: `${MiB(s.rss)} MiB` };
      if (level === 'critical') this.o.log('error', 'memory: heap at the limit; stopping before the process aborts (raise --max-old-space-size or --heap)', fields);
      else if (rising) this.o.log('warn', level === 'pressure' ? 'memory: shedding load' : 'memory: heap filling', fields);
      else this.o.log('info', 'memory: easing', fields);
      this.o.onLevel?.(level, s);
    }
    this.o.onSample?.(this.level, s);
    return this.level;
  }
}

/** V8's global gc, present under --expose-gc. */
export type GcFunction = (opts?: { type?: 'major' | 'minor'; execution?: 'sync' | 'async' }) => void | Promise<void>;

export interface GcSchedulerOptions {
  /** Defaults to the global gc when the process exposes it; null disables scheduling. */
  gc?: GcFunction | null;
  stats?: () => MemoryStats;
  /** A major collection is scheduled once the heap has grown this much since the last one, or by this fraction of the limit, whichever is less. */
  majorGrowthBytes?: number;
  majorGrowthFraction?: number;
  /** Count V8's collections through perf_hooks (on by default). */
  observe?: boolean;
  log: Logger;
}

export interface GcStats {
  /** Whether collections can be scheduled at all (--expose-gc). */
  available: boolean;
  /** Collections V8 ran since start, by kind, with their pauses in milliseconds. */
  collections: number;
  minor: number;
  major: number;
  incremental: number;
  totalMs: number;
  maxMs: number;
  lastMs: number;
  /** Collections this scheduler asked for. */
  scheduledMinor: number;
  scheduledMajor: number;
}

export class GcScheduler {
  private readonly gc: GcFunction | null;
  private readonly stats_: () => MemoryStats;
  private readonly growthBytes: number;
  private readonly growthFraction: number;
  private readonly observe: boolean;
  private readonly log: Logger;
  private observer: PerformanceObserver | null = null;
  private heapAtLastMajor: number;
  private majorRunning = false;
  private counts: GcStats;

  constructor(opts: GcSchedulerOptions) {
    const exposed = (globalThis as { gc?: GcFunction }).gc ?? null;
    this.gc = opts.gc === undefined ? exposed : opts.gc;
    this.stats_ = opts.stats ?? memoryStats;
    this.growthBytes = opts.majorGrowthBytes ?? 256 * 1048576;
    this.growthFraction = opts.majorGrowthFraction ?? 0.1;
    this.observe = opts.observe ?? true;
    this.log = opts.log;
    this.heapAtLastMajor = heapInUse(this.stats_());
    this.counts = { available: this.gc !== null, collections: 0, minor: 0, major: 0, incremental: 0, totalMs: 0, maxMs: 0, lastMs: 0, scheduledMinor: 0, scheduledMajor: 0 };
  }

  get available(): boolean {
    return this.gc !== null;
  }

  stats(): GcStats {
    return { ...this.counts };
  }

  start(): void {
    if (!this.observe || this.observer) return;
    this.observer = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        const kind = (e as unknown as { detail?: { kind?: number } }).detail?.kind ?? 0;
        this.counts.collections++;
        if (kind & perf.NODE_PERFORMANCE_GC_MINOR) this.counts.minor++;
        else if (kind & perf.NODE_PERFORMANCE_GC_MAJOR) this.counts.major++;
        else if (kind & perf.NODE_PERFORMANCE_GC_INCREMENTAL) this.counts.incremental++;
        this.counts.totalMs += e.duration;
        this.counts.lastMs = e.duration;
        if (e.duration > this.counts.maxMs) this.counts.maxMs = e.duration;
      }
    });
    this.observer.observe({ entryTypes: ['gc'] });
    if (!this.gc) this.log('info', 'gc: not exposed; collections run when V8 decides (start with --expose-gc to schedule them after commits)');
  }

  stop(): void {
    this.observer?.disconnect();
    this.observer = null;
  }

  /**
   * The moment after a commit: the previous version's garbage is fresh and the node idles until the next
   * proposal. A minor collection always; a major one when the heap has grown enough since the last.
   */
  afterCommit(): void {
    if (!this.gc) return;
    try {
      this.gc({ type: 'minor', execution: 'sync' });
      this.counts.scheduledMinor++;
    } catch (e) {
      this.log('warn', 'gc: minor collection failed', { err: (e as Error).message });
    }
    const s = this.stats_();
    const due = Math.min(this.growthBytes, this.growthFraction * s.heapLimit);
    if (heapInUse(s) - this.heapAtLastMajor >= due) void this.major();
  }

  /** Start a major collection now, without blocking the caller on it; one at a time. */
  async major(): Promise<void> {
    if (!this.gc || this.majorRunning) return;
    this.majorRunning = true;
    try {
      await this.gc({ type: 'major', execution: 'async' });
      this.counts.scheduledMajor++;
    } catch (e) {
      this.log('warn', 'gc: major collection failed', { err: (e as Error).message });
    } finally {
      this.majorRunning = false;
      this.heapAtLastMajor = heapInUse(this.stats_());
    }
  }
}
