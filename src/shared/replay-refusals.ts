// Ruling 136 §5 names the only routes on which a shared sync may leave the
// keyed route. Each is one of two kinds:
// - IncompatibleOrDamaged: the base is missing or withdrawn, the engine or a
//   receipt has an incompatible format, or corruption was verified. The sync
//   rebuilds the overlay from the base or rebases.
// - RetryOrRefuse: the checkout changed during the sync, a lock failed, or a
//   required input could not be read. The sync retries or refuses and
//   publishes nothing.
// Every other exit from the keyed route is an edit-shape exit, which ruling
// 136 §5 does not allow on a healthy, compatible base.
//
// Each class takes a reason from its own closed list. Each list maps every
// reason to the §5 condition it is an instance of, so a reason cannot be
// added without saying which condition it is. A reason names the check that
// failed, not the route the caller takes next.
//
// This module is a leaf: it imports nothing, so any module can raise these
// refusals without loading the replay driver.

/** Conditions under which ruling 136 §5 rebuilds or rebases. */
export type IntactCondition =
  | 'missing-base'
  | 'withdrawn-base'
  | 'engine-format'
  | 'receipt-format'
  | 'verified-corruption';

/** Conditions under which ruling 136 §5 retries or refuses without publishing. */
export type StableCondition = 'concurrent-change' | 'lock-failure' | 'unreadable-input';

const INTACT_REASONS = {
  /** The base's dependency postings or seal row are missing or invalid. */
  'damaged-dependency-receipt': 'verified-corruption',
  /** The prior overlay's dependency postings or seal row are missing or invalid. */
  'damaged-prior-dependency-receipt': 'verified-corruption',
  /** A trigger that the prior overlay's seal created is missing. */
  'damaged-prior-dependency-guard': 'verified-corruption',
  /** The prior overlay's recorded source order does not match its own recorded source paths. */
  'unproved-predecessor-source-order': 'verified-corruption',
  /**
   * The prior overlay's coverage row records no source paths (a row written
   * before they were recorded), and its source order is not the checkout's.
   */
  'unrecorded-predecessor-source-paths': 'receipt-format',
  /** The base has no valid dependency schedule receipt, which every base build seals. */
  'missing-base-dependency-schedule': 'receipt-format',
  /** The base has no source-path receipt, which every base build writes. */
  'missing-base-source-paths': 'receipt-format',
  /** The base's raw reference files disagree with its own recorded source order. */
  'damaged-base-reference-population': 'verified-corruption',
  /** The prior overlay's input receipt has no root, or a row that is missing or does not match its digest. */
  'damaged-overlay-input-receipt': 'verified-corruption',
  /** The prior overlay has no readable resolver input witnesses, which every publication with a delta writes. */
  'missing-replay-input-witnesses': 'receipt-format',
  /** The prior overlay's bundle order receipt exists but some of its tables do not. */
  'incomplete-bundle-reference-order': 'verified-corruption',
  /** The prior overlay's bundle order receipt has another version, base extent or batch size. */
  'incompatible-bundle-reference-order': 'receipt-format',
  /** A sealed base or overlay lacks a table, index or column that its format has (SQLite "no such ..."). */
  'damaged-sealed-schema': 'verified-corruption',
  /**
   * The base's synthesis proposal receipt has a version, registry or ICU stamp
   * this engine does not read, or is an older receipt without scoped emitters,
   * or the prior overlay's proposal replacements have another format.
   */
  'unproved-synthesis-proposal-receipt': 'receipt-format',
  /** The base lacks the raw reference bundle index, which every shared base build creates with its raw facts. */
  'missing-base-reference-bundle-index': 'engine-format',
  /** The base has no hierarchy visibility marker posting, which its resolution seals before the dependency seal. */
  'missing-hierarchy-visibility-receipt': 'receipt-format',
  /** A stored source-order receipt (the base's source paths or a coverage row's) is not JSON of a duplicate-free path list. */
  'invalid-source-order-receipt': 'verified-corruption',
  /** The base's sealed reference schedule (batches, file runs, producers, framework postings) contradicts what its writer proved. */
  'damaged-base-reference-schedule': 'verified-corruption',
  /** The prior overlay's bundle reference order (runs, ranks, occurrences, tree nodes) contradicts its sealed rows' invariants. */
  'damaged-predecessor-reference-order': 'verified-corruption',
  /** The prior overlay has reference proof tables without the proof row that their writer inserts with them. */
  'damaged-overlay-reference-proof': 'receipt-format',
  /** A stored Ruby parameter-flow input, write or output order receipt has a shape its only writer never stores. */
  'damaged-ruby-flow-receipt': 'verified-corruption',
  /**
   * A Ruby flow input receipt names an ordinary winner (a prior overlay attempt row, a base admission, or a
   * prior edge order winner) that the predecessor does not hold with the receipt's payload; the flow pass records
   * the owner and the payload's fingerprint from that row, and no later publication changes one without the other.
   */
  'damaged-ruby-flow-ordinary-winner': 'verified-corruption',
  /**
   * A published Ruby flow edge or marked failure (the prior overlay's or the base's) has no single stored output
   * order; the flow pass stores each output with its order.
   */
  'unproved-ruby-flow-output-order': 'verified-corruption',
  /**
   * The prior overlay has no edge order winners table, as a publication from a predecessor without the edge order
   * receipt leaves it (it keeps the physical edge order), so a Ruby flow cannot name the owner of its own call edge.
   */
  'unrecorded-prior-edge-order-winners': 'receipt-format',
  /** A stored hierarchy visibility posting is not one a writer stores: a contribution (producer 0) whose key starts with a producer raw ID, or a reader (producer > 0). */
  'damaged-hierarchy-visibility-receipt': 'verified-corruption',
  /** The Go patch donor kept its proof or batch row after a write that its guard triggers clear them on. */
  'damaged-go-donor-guard': 'verified-corruption',
  /** The base lacks a table, index or column this engine reads (SQLite "no such ..." naming base.): an older base layout. */
  'incompatible-base-schema': 'receipt-format',
  /** The prior overlay's edge order receipt has no row, no winner or anchor table, or no reference order receipt; its seal writes them together. */
  'damaged-edge-order-receipt': 'verified-corruption',
  /** A stored synthesis proposal (a base receipt row or a prior replacement) is not the JSON its writer stores, or a base synthesis edge has none. */
  'damaged-synthesis-proposal-receipt': 'verified-corruption',
  /** A stored derived dependency posting key is not the five encoded fields its only writer stores. */
  'damaged-derived-dependency-posting': 'verified-corruption',
  /** A stored scoped synthesis read (base build or keyed publication) has a shape the pass's capture never writes. */
  'damaged-synthesis-derived-read': 'verified-corruption',
  /** A live predecessor reference has no settled producer outcome; the base schedule seal and every keyed bundle publication store one. */
  'damaged-predecessor-reference-outcome': 'verified-corruption',
  /** A prior overlay extraction receipt's reference range holds another file's reference; every writer keeps a file's references in its own range. */
  'damaged-overlay-extraction-receipt': 'verified-corruption',
  /** The base's version 1 dependency schedule sits beside deferred producers; its writer stores version 2 exactly when they exist. */
  'damaged-base-deferred-schedule': 'verified-corruption',
  /** The prior overlay's coverage table has no edge_order column: a row written before the edge order was recorded. */
  'unrecorded-predecessor-edge-order': 'receipt-format',
  /** The prior overlay's coverage row records a synthesis edge span other than its base's sealed span. */
  'damaged-predecessor-synthesis-span': 'verified-corruption',
  /** The prior overlay's coverage table has no edge_closure column: a row written before the derived edge closure was recorded. */
  'unrecorded-predecessor-derived-output': 'receipt-format',
  /**
   * The prior overlay's coverage row records another edge order version than its own base edge order
   * table gives; the seal writes the version from that table, and no later publication changes either.
   */
  'damaged-predecessor-edge-order': 'verified-corruption',
  /** The prior overlay holds a raw file with no raw extraction receipt, as an older engine published it. */
  'missing-prior-extraction-receipt': 'receipt-format',
  /** The keyed route was given neither a prior overlay nor the base; with no overlay, the base is the predecessor. */
  'missing-predecessor': 'missing-base',
  /** The prior overlay has no dependency coverage table, which every publication route writes (repair plan D2). */
  'missing-prior-dependency-coverage': 'receipt-format',
  /**
   * The prior overlay records `overlay_unordered_reason` with this value: an engine before the Ruby lift published it
   * by exact replay in a checkout with a Ruby file, without keyed receipts. No writer of this engine records it.
   */
  'unsupported-ruby-reference-order': 'receipt-format',
  /** A published prior overlay is not in WAL mode, so this runtime cannot patch it in place. */
  'prior-overlay-not-wal': 'engine-format',
  /** Exact replay from the base read facts that disagree with a sealed receipt the bundle order seed checks. */
  'unproved-initial-reference-order': 'verified-corruption',
  /** The prior overlay has no bundle reference order, as an older engine published it; bundle replacement needs it (S-e, D3). */
  'missing-predecessor-bundle-order': 'receipt-format',
  /**
   * The base has no input-operation ownership record, which a base build writes when it posts its
   * unowned resolver inputs; an older base cannot prove which readers own a changed input (D5).
   */
  'missing-base-input-operation-ownership': 'receipt-format',
  /** The prior overlay's framework reference table lacks one of its three seal triggers (review M2). */
  'damaged-prior-framework-reference-guard': 'verified-corruption',
  /**
   * The predecessor's framework reference table lacks a reference, or holds another payload, at a
   * coordinate its React route table partition records say it wrote (review M3).
   */
  'damaged-predecessor-framework-reference': 'verified-corruption',
  /** The predecessor records no frameworks its extraction ran with (`frameworks_at_index`), which every publication stamps. */
  'missing-predecessor-extraction-frameworks': 'receipt-format',
  /** The predecessor's record of frameworks detected since its last full extraction (`frameworks_since_index`) is not readable. */
  'damaged-predecessor-extraction-frameworks': 'verified-corruption',
} as const satisfies Record<string, IntactCondition>;


const STABLE_REASONS = {
  /** The checkout's inputs changed between discovery and publication. */
  'checkout-changed-during-sync': 'concurrent-change',
  /** Another process holds the overlay's lock. */
  'overlay-lock-unavailable': 'lock-failure',
  /** An I/O or SQLite error stopped the read of an input the sync requires. */
  'unreadable-required-input': 'unreadable-input',
  /** The base file's identity (device, inode, size, times) changed between a patch's proof and its publication. */
  'base-changed-during-sync': 'concurrent-change',
  /** The keyed patch's predecessor lost its dependency seal between its proof and the publication. */
  'predecessor-changed-during-sync': 'concurrent-change',
} as const satisfies Record<string, StableCondition>;

export type IntactReason = keyof typeof INTACT_REASONS;
export type StableReason = keyof typeof STABLE_REASONS;

/** The base or the prior overlay cannot be kept: rebuild from the base, or rebase. */
export class IncompatibleOrDamaged extends Error {
  override readonly name = 'IncompatibleOrDamaged';
  readonly condition: IntactCondition;
  constructor(readonly reason: IntactReason) {
    super(reason);
    this.condition = INTACT_REASONS[reason];
  }
}

/** The sync cannot finish now: retry, or refuse without publishing. */
export class RetryOrRefuse extends Error {
  override readonly name = 'RetryOrRefuse';
  readonly condition: StableCondition;
  constructor(readonly reason: StableReason) {
    super(reason);
    this.condition = STABLE_REASONS[reason];
  }
}

/** Raise IncompatibleOrDamaged with `reason` unless `held` is truthy. */
export function requireIntact(held: unknown, reason: IntactReason): asserts held {
  if (!held) throw new IncompatibleOrDamaged(reason);
}

/** Parse stored JSON that every writer stores as JSON.stringify output: text that is not JSON is damage. */
export function parseIntact(text: string, reason: IntactReason): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) throw Object.assign(new IncompatibleOrDamaged(reason), { cause: error });
    throw error;
  }
}

/** Raise RetryOrRefuse with `reason` unless `held` is truthy. */
export function requireStable(held: unknown, reason: StableReason): asserts held {
  if (!held) throw new RetryOrRefuse(reason);
}
