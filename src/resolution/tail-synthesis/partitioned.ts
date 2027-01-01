/**
 * The shared key loop of the c4 evaluators (INFRA-6812 R9, D6, PR c4; design
 * rule 1): a pass is split into a domain (its partition keys, in the pass's
 * order) and an item (everything one key needs). `evaluateAll` runs the item over
 * every key of the domain, and `evaluate` over the selected keys only, through the
 * same code, so a scoped re-run of a key gives what the full run gave for it.
 */
import type { Edge } from '../../types';
import type { MaybeYield } from '../cooperative-yield';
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

/** A c4 evaluator built by {@link partitionedEvaluator}: always with a partitioner, and its domain for tests and drivers. */
export interface PartitionedEvaluator extends SynthPassEvaluator {
  readonly partitioner: SynthPartitioner;
  /** The domain's partition keys, read inside `DOMAIN_PARTITION`, as `evaluateAll` reads them. */
  domain(view: CapturedView): string[];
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
