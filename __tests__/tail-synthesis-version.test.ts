/**
 * The receipt version of the c4 evaluators (INFRA-6812 R9, D6, PR c4; wave B test
 * 2). A c4 evaluator stores its reads per key, where a base built by c3's default
 * evaluator holds one partition for the whole pass, so the c4 version must differ
 * from the default evaluator's: a base whose receipt for a c4 pass has the
 * default version then refuses and is rebuilt. Each pass's own entry is checked
 * the same way by `describeTailPassCapture` (tail-synthesis-harness.ts).
 */
import { describe, expect, test } from 'vitest';
import {
  DEFAULT_SYNTH_PASS_VERSION,
  SYNTH_PASS_BOUNDARY,
  synthPassEvaluators,
} from '../src/resolution/synthesis-pass-evaluators';
import { TAIL_EVALUATORS } from '../src/resolution/tail-synthesis/evaluators';
import { partitionedEvaluator, TAIL_SYNTH_PASS_VERSION } from '../src/resolution/tail-synthesis/partitioned';

describe('c4 evaluator version', () => {
  test('an evaluator the shared helper builds has the default boundary and a version other than the default evaluator\'s', () => {
    const evaluator = partitionedEvaluator({ pass: 'versionProbe', domain: () => [], item: () => [], candidates: () => [] });
    expect(evaluator.boundary).toBe(SYNTH_PASS_BOUNDARY);
    expect(evaluator.version).toBe(TAIL_SYNTH_PASS_VERSION);
    expect(evaluator.version).not.toBe(DEFAULT_SYNTH_PASS_VERSION);
  });

  // The registry's c4 entries, as a base build and a receipt check read them. They
  // are built while synthesis-pass-evaluators loads (it imports TAIL_EVALUATORS), so
  // a c4 module that read c3's constants from that module would see them unset.
  test('every c4 entry of the registry has c3\'s boundary and an integer version other than c3\'s default', () => {
    const tail = Object.keys(TAIL_EVALUATORS);
    expect(tail.length).toBeGreaterThan(0);
    const registry = new Map(synthPassEvaluators().map((evaluator) => [evaluator.pass, evaluator]));
    const problems = tail.flatMap((pass) => {
      const evaluator = registry.get(pass);
      if (!evaluator) return [`${pass}: not in the registry`];
      const wrong: string[] = [];
      if (evaluator.boundary !== SYNTH_PASS_BOUNDARY) wrong.push(`boundary ${String(evaluator.boundary)}`);
      if (!Number.isInteger(evaluator.version) || evaluator.version === DEFAULT_SYNTH_PASS_VERSION) wrong.push(`version ${evaluator.version}`);
      return wrong.length ? [`${pass}: ${wrong.join(', ')}`] : [];
    });
    expect(problems).toEqual([]);
  });
});
