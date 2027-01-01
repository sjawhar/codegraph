import type { IntactReason } from './replay-refusals';

/**
 * Repair plan D2: the exact replay seed seals the keyed receipts or ends in a typed class. An exact
 * rebuild that publishes no keyed receipts records its cause on the overlay (`project_metadata`, key
 * UNORDERED_PREDECESSOR_KEY in replay-predecessor-proof.ts), and the next edit's predecessor proof reads
 * it back before any other check.
 *
 * The causes form one closed list (D1, b1's closed taxonomy): each names the class its next edit leaves on.
 * - 'edit-shape': an edit the seed cannot order yet; its comment names the pull request that closes it.
 *   The next edit is an edit-shape exit with the cause as its reason.
 * - an IntactReason: a base receipt that the keyed route reads, and exact replay does not, is damaged.
 *   The exact graph still publishes; the next edit raises IncompatibleOrDamaged with that reason, as the
 *   keyed route does on the same base.
 * A seed check that the engine's own writes make true is an invariant, a thrown Error, never a cause.
 * A stored value outside this list is damage (`damaged-unsealed-cause`).
 */
const UNSEALED_CAUSES = {
  /** A checkout with a Ruby file: the seed orders no Ruby parameter-flow producer (b3, ruby-flow). */
  'unsupported-ruby-reference-order': 'edit-shape',
  /** The checkout's framework set differs from the base's (b3, framework-suffix: keyed replay takes the base set). */
  'unsealed-exact-framework-change': 'edit-shape',
  /** A post-extract hook appended references to the base's suffix (b3, framework-suffix). */
  'unsealed-exact-appended-references': 'edit-shape',
  /** The post-extract pass left its streamed scope (b2, the post-extract seed). */
  'unsealed-exact-post-extract-scope': 'edit-shape',
  /**
   * The overlay hides a base deferred producer's output (review MEDIUM-1). L5DefCtl2's 8952bb69 (the deferred
   * seed, b2) seals this case and deletes its only writer: delete this member with it.
   */
  'unsealed-exact-hidden-deferred-outputs': 'edit-shape',
  /**
   * A deferred reference with no producer to name: the capture settles a deferred reference by its row ID,
   * and a reference may carry none (resolution/index.ts deferReference). No fixture reaches it (b2, the deferred seed).
   */
  'unproved-initial-deferred-producers': 'edit-shape',
  /**
   * A derived partition of a pass that is not synthesis in the stage before the seed publishes: another
   * writer's reads, which the synthesis seed cannot tell from the base's. No fixture reaches it (b2, the post-extract seed).
   */
  'unproved-initial-synthesis-reads': 'edit-shape',
  /** A changed Go method-ownership partition: keyed replay orders it by pair reads the capture does not store (b2). */
  'unproved-initial-go-ownership-order': 'edit-shape',
  /** A base with synthesis whose schedule records no sealed synthesis edge span: the base seal declined it (b2). */
  'unproved-initial-synthesis-span': 'edit-shape',
  /** A Go structural proposal with no stored order whose target the base lacks: the base build's order has no position for it (b2). */
  'unproved-initial-synthesis-owner': 'edit-shape',
  /** The base's schedule records a sealed synthesis span that its span row no longer certifies (F9). */
  'damaged-base-synthesis-span': 'damaged-predecessor-synthesis-span',
  /** The base's synthesis proposal receipt has an older version, another registry or ICU stamp, or no scoped emitters. */
  'incompatible-base-synthesis-receipt': 'unproved-synthesis-proposal-receipt',
  /** A stored base synthesis proposal is not the JSON its writer stores. */
  'damaged-base-synthesis-receipt': 'damaged-synthesis-proposal-receipt',
} as const satisfies Record<string, 'edit-shape' | IntactReason>;

export type UnsealedCause = keyof typeof UNSEALED_CAUSES;

/** Why the seed cannot seal this exact replay; the caller records it on the overlay. */
export interface Unsealed { readonly unsealed: UnsealedCause }

/**
 * The exit an overlay's recorded cause takes. `row` is its `project_metadata` row, undefined when it
 * records none. A value no writer stores is damage.
 */
export function unsealedCauseExit(row: { value?: unknown } | undefined): { editShape?: UnsealedCause; intact?: IntactReason } {
  if (row === undefined) return {};
  const cause = row.value;
  if (typeof cause !== 'string' || !Object.hasOwn(UNSEALED_CAUSES, cause)) return { intact: 'damaged-unsealed-cause' };
  const kind: 'edit-shape' | IntactReason = UNSEALED_CAUSES[cause as UnsealedCause];
  return kind === 'edit-shape' ? { editShape: cause as UnsealedCause } : { intact: kind };
}
