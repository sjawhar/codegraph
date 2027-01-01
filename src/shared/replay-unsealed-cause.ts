import type { IntactReason } from './replay-refusals';

/**
 * Repair plan D2: the exact replay seed seals the keyed receipts or ends in a typed class. An exact rebuild that
 * publishes no keyed receipts records its cause on the overlay (`project_metadata`, key UNORDERED_PREDECESSOR_KEY in
 * replay-predecessor-proof.ts), and the next edit's predecessor proof reads it back before any other check.
 *
 * The causes form one closed list per class (D1, b1's closed taxonomy). A seed check that this replay's own writes
 * make true is an invariant: it throws, and is never a cause. A stored value outside the list is damage.
 */

/**
 * Edits the seed cannot seal yet. The next edit is an edit-shape exit named by the cause. Each comment names the
 * pull request that closes it.
 */
const EDIT_SHAPE_CAUSES = [
  /** A checkout with a Ruby file: the seed orders no Ruby parameter-flow producer (b3, ruby-flow). */
  'unsupported-ruby-reference-order',
  /** The checkout's framework set differs from the base's (b3, cause c, B3Lead2's agreement 06:3xZ). */
  'unsealed-exact-framework-change',
  /** A post-extract hook changed the base's framework reference suffix (b3, changed-suffix seal). */
  'unsealed-exact-appended-references',
  /** A post-extract hook left its streamed scope (b2, the post-extract seed; L6PostX3 named b2). */
  'unsealed-exact-post-extract-scope',
  /** A changed Go method-ownership partition: keyed replay orders it by pair reads the capture orders in c3 (ruling 211, decision 2a). */
  'unproved-initial-go-ownership-order',
  /**
   * The seed's derived edges do not close (an overlay edge no seeded receipt accounts for, or a hidden base synthesis
   * edge the seed does not explain), so the seed rolls back (review MEDIUM-4). No fixture reaches it: L5SealFix's
   * probes and surveys (142 closure checks) and C3GoOwn's 51 pass bases, each with a control that fired (b2).
   */
  'unproved-initial-derived-outputs',
  /** A deferred reference with no producer row ID to settle it by (ReplayDependencyOutcomes). No fixture reaches it (b2). */
  'unproved-initial-deferred-producers',
  /** A Go structural proposal with no stored order whose target the base lacks: no base-build position. No fixture reaches it (b2). */
  'unproved-initial-synthesis-owner',
] as const;

/**
 * Damage and older formats of a base receipt that the keyed route reads and exact replay does not: the exact graph
 * publishes, and the next edit raises IncompatibleOrDamaged with the same reason the keyed route raises on that base.
 */
const INTACT_CAUSES = [
  'damaged-synthesis-proposal-receipt',
  'damaged-predecessor-synthesis-span',
  'missing-base-synthesis-span',
  'unproved-synthesis-proposal-receipt',
  'unsafe-base-reference-id',
] as const satisfies readonly IntactReason[];

export type EditShapeCause = (typeof EDIT_SHAPE_CAUSES)[number];
export type UnsealedCause = EditShapeCause | (typeof INTACT_CAUSES)[number];

/** Why the seed cannot seal this exact replay; the caller records it on the overlay. */
export interface Unsealed { readonly unsealed: UnsealedCause }

const editShapes: ReadonlySet<string> = new Set(EDIT_SHAPE_CAUSES);
const intact: ReadonlySet<string> = new Set(INTACT_CAUSES);

/** The exit a stored cause takes: an edit shape, or IncompatibleOrDamaged with its reason. A value no writer stores is damage. */
export function recordedCauseExit(value: unknown): { editShape: EditShapeCause } | { intact: IntactReason } {
  if (typeof value === 'string' && editShapes.has(value)) return { editShape: value as EditShapeCause };
  if (typeof value === 'string' && intact.has(value)) return { intact: value as IntactReason };
  return { intact: 'damaged-unsealed-cause' };
}
