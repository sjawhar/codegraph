/**
 * Constants of the synthesis pass evaluators (INFRA-6812 R9, PR c3, D6), in a
 * module that imports nothing: c4's tail evaluators load inside the import
 * cycle of `TAIL_EVALUATORS` (synthesis-pass-evaluators -> tail-synthesis ->
 * callback-synthesizer -> synthesis-pass-evaluators), where a constant read
 * from a module still loading is undefined. `synthesis-pass-evaluators.ts`
 * re-exports them.
 */

/**
 * The partition that holds a pass's receipt (its `version`) and its gate reads. It
 * holds no proposal, and a scoped sync never selects it for a re-run.
 */
export const RECEIPT_PARTITION = '';

/**
 * The partition that holds a partitioned pass's domain enumeration reads (which
 * files, nodes or keys the pass looks at). It holds no proposal, and a scoped sync
 * never selects it for a re-run: a met domain read is answered by the
 * partitioner's `candidates`.
 */
export const DOMAIN_PARTITION = '#domain';

/** The boundary of every pass's receipt and gate reads, and of the default evaluator's reads. */
export const SYNTH_PASS_BOUNDARY = 'synthesis-pass-v1';
/** The receipt version of the default evaluator. */
export const DEFAULT_SYNTH_PASS_VERSION = 1;
