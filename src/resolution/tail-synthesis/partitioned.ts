/**
 * The shared key loop of the c4 evaluators (INFRA-6812 R9, D6, PR c4; design
 * rule 1): a pass is split into a domain (its partition keys, in the pass's
 * order) and an item (everything one key needs). `evaluateAll` runs the item over
 * every key of the domain, and `evaluate` over the selected keys only, through the
 * same code, so a scoped re-run of a key gives what the full run gave for it.
 */
import type { Edge } from '../../types';
import type { ChannelEdge, ChannelSite, ChannelSitesOf } from '../callback-synthesizer';
import type { MaybeYield } from '../cooperative-yield';
import { compareSynthesisPaths } from '../event-emitter-synthesizer';
import {
  DOMAIN_PARTITION,
  RECEIPT_PARTITION,
  type CapturedView,
  type SynthesisChange,
  type SynthesisEmit,
  type SynthesisSelection,
  type SynthPartitioner,
  type SynthPassEvaluator,
} from '../synthesis-pass-evaluators';

/**
 * The derived-read boundary of a c4 evaluator: the default evaluator's. It must
 * equal c3's `SYNTH_PASS_BOUNDARY` ('synthesis-pass-v1'); when c3's evaluator
 * registry lands, this becomes that import.
 */
export const TAIL_SYNTH_PASS_BOUNDARY = 'synthesis-pass-v1';

/**
 * The receipt version of c3's default evaluator (`DEFAULT_SYNTH_PASS_VERSION`),
 * which runs a whole pass in one partition. It must equal c3's constant; when
 * c3's evaluator registry lands, this becomes that import.
 */
export const DEFAULT_SYNTH_PASS_VERSION_STAND_IN = 1;

/**
 * The receipt version of every c4 evaluator. A c4 evaluator stores its reads per
 * key, where a base the default evaluator built holds one partition for the whole
 * pass, so a receipt at the default version must not open for a c4 evaluator: the
 * version differs, the receipt refuses, and the base is rebuilt.
 */
export const TAIL_SYNTH_PASS_VERSION = DEFAULT_SYNTH_PASS_VERSION_STAND_IN + 1;

/** Keys between two yields, as the legacy loops yield every 64 rows. */
const KEYS_PER_YIELD = 64;

/**
 * Throws when `key` is a partition the driver reserves: `RECEIPT_PARTITION` ('')
 * or `DOMAIN_PARTITION` ('#domain'). A pass whose raw key can be either gives its
 * keys a prefix ({@link prefixedKeys}).
 */
export function assertPartitionKey(pass: string, key: string): void {
  if (key === RECEIPT_PARTITION || key === DOMAIN_PARTITION) {
    throw new Error(`${pass}: ${JSON.stringify(key)} is a reserved synthesis partition, not a key`);
  }
}

/**
 * A pass-specific prefix for raw keys that can be empty or reserved (a qualified
 * name, a name from source text): `key(raw)` is the partition, and `raw(key)` the
 * raw value back, or undefined for a partition without the prefix.
 */
export function prefixedKeys(prefix: string): { key(raw: string): string; raw(key: string): string | undefined } {
  if (!prefix) throw new Error('prefixedKeys needs a non-empty prefix');
  return {
    key: (raw) => `${prefix}${raw}`,
    raw: (key) => (key.startsWith(prefix) ? key.slice(prefix.length) : undefined),
  };
}

/** A pass split into a domain and one key (design rule 1), as the shared loop runs it. */
export interface KeyedPass {
  /** The `SYNTH_PASSES` name. */
  readonly pass: string;
  /**
   * The partition keys, in the pass's order, each once. Runs inside
   * `DOMAIN_PARTITION`, so its reads are the domain's (design rule 3).
   */
  domain(view: CapturedView): readonly string[];
  /**
   * Everything one key needs: its edges, in the pass's order. Runs inside the
   * key's partition and is synchronous (`inPartition` records no read after an
   * `await`); it reads only keyed addresses (design rule 2), and a key that is
   * gone gives no edge and still makes the read that would see it come back.
   */
  item(key: string, view: CapturedView): readonly Edge[];
  /** The keys the changed files and nodes can create or join; never enumerates the domain (design rule 4). */
  candidates(change: SynthesisChange, view: CapturedView): Iterable<string>;
}

/**
 * A c4 evaluator built by {@link partitionedEvaluator}, {@link partitionedTableEvaluator}
 * or {@link channelEvaluator}: always with a partitioner, and its domain for tests
 * and drivers.
 */
export interface PartitionedEvaluator extends SynthPassEvaluator {
  readonly partitioner: SynthPartitioner;
  /** The domain's partition keys, read inside `DOMAIN_PARTITION`, as `evaluateAll` reads them. */
  domain(view: CapturedView): string[];
  /**
   * True for a channel evaluator ({@link channelEvaluator}): `evaluate` finds a
   * key's files in its stored reads and the change, and a key whose sites are all
   * gone emits nothing and reads nothing, as on a fresh index (a file that gains a
   * site again is a changed file, so `candidates` brings the key back).
   */
  readonly channel?: boolean;
}

/**
 * Runs `pass.item` for each key in order, each inside its own partition, and
 * emits each edge with its key as the partition. Proposals are unordered: no two
 * keys of a keyed pass emit the same (source, target) pair, so the run order
 * decides no duplicate (design rule 6). Yields between keys, never inside a
 * partition.
 */
export async function runKeys(
  pass: KeyedPass,
  keys: Iterable<string>,
  view: CapturedView,
  emit: SynthesisEmit,
  onYield: MaybeYield,
): Promise<void> {
  let ordinal = 0;
  let count = 0;
  for (const key of keys) {
    assertPartitionKey(pass.pass, key);
    if (++count % KEYS_PER_YIELD === 0) await onYield();
    const edges = view.reads.inPartition(key, () => pass.item(key, view));
    for (const edge of edges) {
      emit({ partition: key, source: edge.source, target: edge.target, edge, ordered: false, ordinal: ordinal++ });
    }
  }
}

/** The domain's partition keys, read inside `DOMAIN_PARTITION`. */
function domainKeys(pass: KeyedPass, view: CapturedView): string[] {
  const keys = view.reads.inPartition(DOMAIN_PARTITION, () => [...pass.domain(view)]);
  for (const key of keys) assertPartitionKey(pass.pass, key);
  return keys;
}

/**
 * The evaluator of a keyed pass: `evaluateAll` is `runKeys` over the domain, and
 * `evaluate` is `runKeys` over the selected partitions in sorted order; no other
 * code path.
 */
export function partitionedEvaluator(pass: KeyedPass): PartitionedEvaluator {
  return {
    pass: pass.pass,
    boundary: TAIL_SYNTH_PASS_BOUNDARY,
    version: TAIL_SYNTH_PASS_VERSION,
    domain: (view) => domainKeys(pass, view),
    evaluateAll: (view, emit, onYield) => runKeys(pass, domainKeys(pass, view), view, emit, onYield),
    partitioner: {
      candidates: (change, view) => pass.candidates(change, view),
      evaluate: (selection: SynthesisSelection, view, emit, onYield) =>
        runKeys(pass, [...selection.partitions].sort(), view, emit, onYield),
    },
  };
}

/**
 * A keyed pass whose items all read one table built from the whole domain (a
 * route table, a component map): design rule 2's "moves to `#domain` with
 * `candidates` answering its changes". The table's reads belong to the domain, so
 * no key's partition records them, and each item records by key what it asked of
 * the table.
 */
export interface KeyedTablePass<T> {
  /** The `SYNTH_PASSES` name. */
  readonly pass: string;
  /**
   * The table every item reads. `evaluateAll` builds it inside `DOMAIN_PARTITION`;
   * `evaluate` builds it with no partition active, so a scoped re-run records no
   * domain read (the stored domain reads stay the base build's). It must make all
   * its reads before its first `await`: `inPartition` stops recording when `run`
   * returns its promise.
   */
  table(view: CapturedView, onYield: MaybeYield): T | Promise<T>;
  /**
   * The partition keys, in the pass's order, each once; runs inside
   * `DOMAIN_PARTITION`. `evaluateAll` passes the table it built; the evaluator's
   * own `domain(view)` passes none, and a pass whose keys come from the table then
   * builds it here, synchronously.
   */
  domain(view: CapturedView, table?: T): readonly string[];
  /** As {@link KeyedPass.item}, with the table: synchronous, keyed reads only. */
  item(key: string, table: T, view: CapturedView): readonly Edge[];
  /** As {@link KeyedPass.candidates}. */
  candidates(change: SynthesisChange, view: CapturedView): Iterable<string>;
}

/** The domain's partition keys of a table pass, read inside `DOMAIN_PARTITION`. */
function tableDomainKeys<T>(pass: KeyedTablePass<T>, view: CapturedView, table?: T): string[] {
  const keys = view.reads.inPartition(DOMAIN_PARTITION, () => [...pass.domain(view, table)]);
  for (const key of keys) assertPartitionKey(pass.pass, key);
  return keys;
}

/**
 * The table, built synchronously or by a promise. The `then` callback gets it as
 * `T` (an `await` of a generic table would type it `Awaited<T>`).
 */
async function builtTable<T>(built: T | Promise<T>): Promise<T> {
  return await built;
}

/** The table pass's items over one built table, as the shared loop runs them. */
function withTable<T>(pass: KeyedTablePass<T>, table: T): KeyedPass {
  return {
    pass: pass.pass,
    domain: (view) => pass.domain(view, table),
    item: (key, view) => pass.item(key, table, view),
    candidates: (change, view) => pass.candidates(change, view),
  };
}

/**
 * The evaluator of a keyed table pass: `evaluateAll` builds the table and the
 * keys inside `DOMAIN_PARTITION` and runs `runKeys` over the keys; `evaluate`
 * builds the table with no partition active and runs `runKeys` over the selected
 * partitions in sorted order. Each item gets the table; no other code path.
 */
export function partitionedTableEvaluator<T>(pass: KeyedTablePass<T>): PartitionedEvaluator {
  return {
    pass: pass.pass,
    boundary: TAIL_SYNTH_PASS_BOUNDARY,
    version: TAIL_SYNTH_PASS_VERSION,
    domain: (view) => tableDomainKeys(pass, view),
    evaluateAll: (view, emit, onYield) =>
      builtTable<T>(view.reads.inPartition(DOMAIN_PARTITION, () => pass.table(view, onYield)))
        .then((table) => runKeys(withTable(pass, table), tableDomainKeys(pass, view, table), view, emit, onYield)),
    partitioner: {
      candidates: (change, view) => pass.candidates(change, view),
      evaluate: (selection: SynthesisSelection, view, emit, onYield) =>
        builtTable<T>(pass.table(view, onYield))
          .then((table) => runKeys(withTable(pass, table), [...selection.partitions].sort(), view, emit, onYield)),
    },
  };
}

/** Files between two yields of a channel pass's domain scan, as the legacy channel loop yields every 16 files. */
const FILES_PER_YIELD = 16;

/**
 * A channel pass (design rule 5): sites in several files join one channel (an
 * event type, a request type, a bucket), and a channel's edges come from its
 * sites alone. {@link channelEvaluator} keeps one partition per channel.
 */
export interface ChannelPass<S extends ChannelSite, P = undefined> {
  /** The `SYNTH_PASSES` name. */
  readonly pass: string;
  /** The prefix of the pass's partition keys: a channel named from source text can be '' or start with '#'. */
  readonly prefix: string;
  /** The files the pass scans: `evaluate` and `candidates` take only the changed and stored files that match. */
  readonly fileRe: RegExp;
  /** The `priorReads` kinds that name a channel's files (default `['source']`: the scan reads each file's text). */
  readonly fileKinds?: readonly string[];
  /**
   * The emit order: `'merged'` is the legacy channel merge (by the file of the
   * site that orders an edge, in path order, then that site's offset; a channel's
   * own order breaks ties); `'keys'` is each channel's edges in turn, channels in
   * first-seen order. A comparator can order proposals by pass-specific sites.
   */
  readonly order: 'merged' | 'keys' | ((a: ChannelEdge, b: ChannelEdge) => number);
  /**
   * For a pass whose order decides a (source, target) pair that two channels both
   * propose (design rule 6): the proposal's ordinal, stable within its partition
   * and lowest for the proposal the legacy run keeps. Absent, proposals are
   * unordered and the ordinal is the run order.
   */
  readonly ordinal?: (edge: ChannelEdge) => number;
  /**
   * Context the scan and the channels need that belongs to no one channel:
   * `evaluateAll` reads it inside `DOMAIN_PARTITION`, `evaluate` and `candidates`
   * outside every partition.
   */
  prepare?(view: CapturedView): P;
  /** The domain's files, in the index's path order. Runs inside `DOMAIN_PARTITION`. */
  files(view: CapturedView, prepared: P): readonly string[];
  /** One file's sites, each keyed by its channel's raw name, in the file's order. */
  scan(file: string, view: CapturedView, prepared: P): readonly S[];
  /**
   * One channel's edges from its files (in path order), each file's sites read
   * through `sitesOf`. Synchronous: it runs inside the channel's partition.
   */
  channel(raw: string, files: readonly string[], view: CapturedView, prepared: P, sitesOf: ChannelSitesOf<S>): readonly ChannelEdge[];
  /**
   * More candidate channels (raw names) than the changed files' scans give, for a
   * pass whose channel names depend on more than one file's text (arkuiEmitter's
   * scope comes from the workspace manifests). Runs outside every partition.
   */
  candidates?(change: SynthesisChange, view: CapturedView, prepared: P): Iterable<string>;
}

/**
 * One run of a channel pass: its prepared context, and its file scans, each
 * through `reads.memo`, so a channel that uses a scan replays that scan's reads
 * into its own partition, whichever partition (or none) made the scan first.
 */
interface ChannelRun<S extends ChannelSite, P> {
  readonly pass: ChannelPass<S, P>;
  readonly view: CapturedView;
  readonly prepared: P;
  readonly scans: Map<string, readonly S[]>;
}

function channelRun<S extends ChannelSite, P>(pass: ChannelPass<S, P>, view: CapturedView, prepared: P): ChannelRun<S, P> {
  return { pass, view, prepared, scans: new Map() };
}

function scanOf<S extends ChannelSite, P>(run: ChannelRun<S, P>, file: string): readonly S[] {
  return run.view.reads.memo(run.scans, file, () => run.pass.scan(file, run.view, run.prepared));
}

/**
 * The domain scan: each domain file scanned once inside `DOMAIN_PARTITION`, and
 * its sites grouped by channel (channels in first-seen order, each channel's files
 * in domain order, once each), as the legacy channel loop groups them. Yields
 * between files, never inside a partition.
 */
function* scanChannelDomain<S extends ChannelSite, P>(run: ChannelRun<S, P>): Generator<void, Map<string, string[]>> {
  const { pass, view } = run;
  const files = view.reads.inPartition(DOMAIN_PARTITION, () => [...pass.files(view, run.prepared)]);
  const channelFiles = new Map<string, string[]>();
  let scanned = 0;
  for (const file of files) {
    if (++scanned % FILES_PER_YIELD === 0) yield;
    for (const site of view.reads.inPartition(DOMAIN_PARTITION, () => scanOf(run, file))) {
      const known = channelFiles.get(site.key);
      if (!known) channelFiles.set(site.key, [file]);
      else if (known[known.length - 1] !== file) known.push(file);
    }
  }
  return channelFiles;
}

function drain<T>(steps: Generator<void, T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

async function drainYielding<T>(steps: Generator<void, T>, onYield: MaybeYield): Promise<T> {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    await onYield();
  }
}

/** The legacy merge order: the ordering site's file in path order, then its offset. */
function byOrderingSite(a: ChannelEdge, b: ChannelEdge): number {
  return compareSynthesisPaths(a.file, b.file) || a.offset - b.offset;
}

/** One channel's edges, from its files' sites, inside the channel's partition. */
function channelItem<S extends ChannelSite, P>(run: ChannelRun<S, P>, raw: string, files: readonly string[]): readonly ChannelEdge[] {
  const sitesOf: ChannelSitesOf<S> = (file, key) => scanOf(run, file).filter((site) => site.key === key);
  return run.pass.channel(raw, files, run.view, run.prepared, sitesOf);
}

/**
 * Emits the channels' edges, each with its channel's partition, in the pass's
 * order ('merged': one stable sort over every channel's edges).
 */
function emitChannels<S extends ChannelSite, P>(
  pass: ChannelPass<S, P>,
  channels: ReadonlyArray<readonly [string, readonly ChannelEdge[]]>,
  emit: SynthesisEmit,
): void {
  const proposals = channels.flatMap(([partition, edges]) => edges.map((edge) => ({ partition, edge })));
  const compare = pass.order === 'merged' ? byOrderingSite : pass.order;
  if (typeof compare === 'function') proposals.sort((a, b) => compare(a.edge, b.edge));
  let ordinal = 0;
  for (const { partition, edge } of proposals) {
    emit({
      partition,
      source: edge.edge.source,
      target: edge.edge.target,
      edge: edge.edge,
      ordered: pass.ordinal !== undefined,
      ordinal: pass.ordinal ? pass.ordinal(edge) : ordinal++,
    });
  }
}

/**
 * The evaluator of a channel pass (design rule 5). `evaluateAll` scans the
 * domain's files once and runs each channel on the files that hold its sites;
 * `evaluate` runs each selected channel on the files that hold its sites among the
 * selected channels' stored files (`priorReads` of the pass's `fileKinds`) and the
 * changed files, each scanned once outside every partition. Both run a channel through the same
 * code, and the channel's partition replays the scans of exactly its files, so a
 * scoped re-run of a channel reads and emits what a fresh index does for it.
 * `candidates` scans each changed file of the pass for the channels its new text
 * names, plus the pass's own `candidates`; it never enumerates the domain (but
 * see arkuiEmitter's manifest edit in ./channel.ts).
 */
export function channelEvaluator<S extends ChannelSite, P = undefined>(pass: ChannelPass<S, P>): PartitionedEvaluator {
  const keys = prefixedKeys(pass.prefix);
  const fileKinds = new Set(pass.fileKinds ?? ['source']);
  const keyOf = (raw: string): string => {
    const key = keys.key(raw);
    assertPartitionKey(pass.pass, key);
    return key;
  };
  const prepareInDomain = (view: CapturedView): P =>
    view.reads.inPartition(DOMAIN_PARTITION, () => pass.prepare?.(view) as P);
  return {
    pass: pass.pass,
    boundary: TAIL_SYNTH_PASS_BOUNDARY,
    version: TAIL_SYNTH_PASS_VERSION,
    channel: true,
    domain: (view) => [...drain(scanChannelDomain(channelRun(pass, view, prepareInDomain(view)))).keys()].map(keyOf),
    evaluateAll: async (view, emit, onYield) => {
      const run = channelRun(pass, view, prepareInDomain(view));
      const channels: Array<readonly [string, readonly ChannelEdge[]]> = [];
      let count = 0;
      for (const [raw, files] of await drainYielding(scanChannelDomain(run), onYield)) {
        const key = keyOf(raw);
        if (++count % KEYS_PER_YIELD === 0) await onYield();
        channels.push([key, view.reads.inPartition(key, () => channelItem(run, raw, files))]);
      }
      emitChannels(pass, channels, emit);
    },
    partitioner: {
      candidates: (change, view) => {
        const prepared = pass.prepare?.(view) as P;
        const found = new Set<string>();
        for (const file of change.changedFiles) {
          if (!pass.fileRe.test(file)) continue;
          for (const site of pass.scan(file, view, prepared)) found.add(keyOf(site.key));
        }
        for (const raw of pass.candidates?.(change, view, prepared) ?? []) found.add(keyOf(raw));
        return found;
      },
      evaluate: async (selection: SynthesisSelection, view, emit, onYield) => {
        const run = channelRun(pass, view, pass.prepare?.(view) as P);
        const selected: Array<readonly [string, string]> = [...selection.partitions].sort().map((key) => {
          assertPartitionKey(pass.pass, key);
          const raw = keys.raw(key);
          if (raw === undefined) throw new Error(`${pass.pass}: ${JSON.stringify(key)} is not one of its channel partitions`);
          return [key, raw];
        });
        // The selected channels' stored files and the changed files, pooled: a
        // file that held one selected channel's sites can hold another's now
        // without a change of its own (a manifest edit moves arkuiEmitter's named
        // buckets to a new scope). Each is scanned once outside every partition;
        // a channel's partition replays the scans of its own files only.
        const pool = new Set(selection.change.changedFiles.filter((file) => pass.fileRe.test(file)));
        for (const [key] of selected) {
          for (const read of selection.priorReads(key)) {
            if (fileKinds.has(read.kind) && pass.fileRe.test(read.key)) pool.add(read.key);
          }
        }
        const channelFiles = new Map<string, string[]>();
        let scanned = 0;
        for (const file of [...pool].sort(compareSynthesisPaths)) {
          if (++scanned % FILES_PER_YIELD === 0) await onYield();
          for (const site of scanOf(run, file)) {
            const known = channelFiles.get(site.key);
            if (!known) channelFiles.set(site.key, [file]);
            else if (known[known.length - 1] !== file) known.push(file);
          }
        }
        const channels: Array<readonly [string, readonly ChannelEdge[]]> = [];
        let count = 0;
        for (const [key, raw] of selected) {
          if (++count % KEYS_PER_YIELD === 0) await onYield();
          const files = channelFiles.get(raw) ?? [];
          channels.push([key, view.reads.inPartition(key, () => channelItem(run, raw, files))]);
        }
        emitChannels(pass, channels, emit);
      },
    },
  };
}
