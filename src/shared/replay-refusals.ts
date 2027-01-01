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
  /** The base has no raw reference bundle index (`raw_unresolved_refs_file`), so no bundle can be replaced (S-e). */
  'missing-base-reference-bundle-index': 'receipt-format',
  /** The prior overlay holds a raw file with no raw extraction receipt, as an older engine published it. */
  'missing-prior-extraction-receipt': 'receipt-format',
  /** The keyed route was given neither a prior overlay nor the base; with no overlay, the base is the predecessor. */
  'missing-predecessor': 'missing-base',
  /** The prior overlay has no dependency coverage table, which every publication route writes (repair plan D2). */
  'missing-prior-dependency-coverage': 'receipt-format',
  /** A published prior overlay is not in WAL mode, so this runtime cannot patch it in place. */
  'prior-overlay-not-wal': 'engine-format',
  /** Exact replay from the base read facts that disagree with a sealed receipt the bundle order seed checks. */
  'unproved-initial-reference-order': 'verified-corruption',
  /** The prior overlay has no bundle reference order, as an older engine published it; bundle replacement needs it (S-e, D3). */
  'missing-predecessor-bundle-order': 'receipt-format',
  /** The prior overlay's framework reference table lacks one of its three seal triggers (review M2). */
  'damaged-prior-framework-reference-guard': 'verified-corruption',
  /**
   * The predecessor's framework reference table lacks a reference, or holds another payload, at a
   * coordinate its React route table partition records say it wrote (review M3).
   */
  'damaged-predecessor-framework-reference': 'verified-corruption',

  /** The predecessor records no frameworks its extraction ran with
 (`frameworks_at_index`), which every publication stamps. */
  'missing-predecessor-extraction-frameworks': 'receipt-format',
  /** The predecessor's record of frameworks detected since its last full extraction (`frameworks_since_index`) is not readable. */
  'damaged-predecessor-extraction-frameworks': 'verified-corruption',
  /** The predecessor records no resolver frameworks (`resolver_frameworks_at_index`), which every publication stamps. */
  'missing-predecessor-resolver-frameworks': 'receipt-format',
} as const satisfies Record<string, IntactCondition>;


const STABLE_REASONS = {
  /** The checkout's inputs changed between discovery and publication. */
  'checkout-changed-during-sync': 'concurrent-change',
  /** Another process holds the overlay's lock. */
  'overlay-lock-unavailable': 'lock-failure',
  /** An I/O or SQLite error stopped the read of an input the sync requires. */
  'unreadable-required-input': 'unreadable-input',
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

/** Raise RetryOrRefuse with `reason` unless `held` is truthy. */
export function requireStable(held: unknown, reason: StableReason): asserts held {
  if (!held) throw new RetryOrRefuse(reason);
}
