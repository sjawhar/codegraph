/**
 * INFRA-6812 R9, PR c3 (D6), design sections 3.1 and 3.4: what `SynthesisReads`
 * records for a synthesis pass, and where it must refuse instead of recording
 * nothing.
 */
import { describe, expect, test } from 'vitest';
import { SynthesisReads } from '../src/resolution/synthesis-reads';

// Design 3.4, as the resolver's capture (resolution-dependencies.ts replayMemo):
// a hit on an entry that no fill of this capture saved has no reads to give. While
// a partition records reads it is an unkeyed read and fails loudly; with none,
// nothing is recorded and the hit is free.
describe('a synthesis memo hit with no saved reads', () => {
  test('throws while a partition records reads', () => {
    const reads = new SynthesisReads('capture-test', 'capturePass');
    expect(() => reads.inPartition('P', () => reads.replayMemo({}, 'aliases'))).toThrow(/"aliases"/);
  });

  test('throws inside a fill outside every partition, whose saved reads would miss it', () => {
    const reads = new SynthesisReads('capture-test', 'capturePass');
    expect(() => reads.captureMemo({}, 'layout', () => reads.replayMemo({}, 'aliases'))).toThrow(/"aliases"/);
  });

  test('control: records nothing and does not throw while no partition records reads', () => {
    const reads = new SynthesisReads('capture-test', 'capturePass');
    expect(() => reads.replayMemo({}, 'aliases')).not.toThrow();
    expect(reads.reads('')).toEqual([]);
  });

  test('control: a capture that is off never throws', () => {
    const reads = new SynthesisReads('capture-test', 'capturePass', false);
    expect(() => reads.inPartition('P', () => reads.replayMemo({}, 'aliases'))).not.toThrow();
  });
});
