/**
 * The receipt version of the c4 evaluators (INFRA-6812 R9, D6, PR c4; wave B test
 * 2). A c4 evaluator stores its reads per key, where a base built by c3's default
 * evaluator holds one partition for the whole pass, so the c4 version must differ
 * from the default evaluator's: a base whose receipt for a c4 pass has the
 * default version then refuses and is rebuilt. Each pass's own entry is checked
 * the same way by `describeTailPassCapture` (tail-synthesis-harness.ts).
 */
import { describe, expect, test } from 'vitest';
import * as synthesisPassEvaluators from '../src/resolution/synthesis-pass-evaluators';
import {
  DEFAULT_SYNTH_PASS_VERSION_STAND_IN,
  partitionedEvaluator,
  TAIL_SYNTH_PASS_BOUNDARY,
  TAIL_SYNTH_PASS_VERSION,
} from '../src/resolution/tail-synthesis/partitioned';
import { defaultSynthPassVersion } from './tail-synthesis-harness';

const c3 = synthesisPassEvaluators as unknown as Record<string, unknown>;

describe('c4 evaluator version', () => {
  test('an evaluator the shared helper builds has the default boundary and a version other than the default evaluator\'s', () => {
    const evaluator = partitionedEvaluator({ pass: 'versionProbe', domain: () => [], item: () => [], candidates: () => [] });
    expect(evaluator.boundary).toBe(TAIL_SYNTH_PASS_BOUNDARY);
    expect(evaluator.version).toBe(TAIL_SYNTH_PASS_VERSION);
    expect(evaluator.version).not.toBe(defaultSynthPassVersion());
  });

  // Until c3's evaluator registry lands, c3 exports neither constant and this is
  // skipped (UNKNOWN); on the rebase onto the registry the stand-ins become imports.
  test.runIf(typeof c3.SYNTH_PASS_BOUNDARY === 'string' || typeof c3.DEFAULT_SYNTH_PASS_VERSION === 'number')(
    'the stand-ins are c3\'s boundary and default version',
    () => {
      expect(TAIL_SYNTH_PASS_BOUNDARY).toBe(c3.SYNTH_PASS_BOUNDARY);
      expect(DEFAULT_SYNTH_PASS_VERSION_STAND_IN).toBe(c3.DEFAULT_SYNTH_PASS_VERSION);
    },
  );
});
