/**
 * `SynthesisReads.inPartitionAsync` (INFRA-6812 R9, PR c3, design section 3.1):
 * the default synthesis pass evaluator runs a pass's async `run` in one
 * partition, so a read the pass makes after its first `await` must land in that
 * partition. The synchronous `inPartition` leaves the partition when `run`
 * returns its promise, which is the defect the async form exists for; the
 * second test shows it, so a reader can see what the first one guards.
 */
import { expect, test } from 'vitest';
import { SynthesisReads } from '../src/resolution/synthesis-reads';

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

test('a read after the first await inside inPartitionAsync lands in its partition', async () => {
  const reads = new SynthesisReads('boundary', 'pass');
  const result = await reads.inPartitionAsync('P', async () => {
    reads.read('source', 'before.ts');
    await tick();
    reads.read('source', 'after.ts');
    return 7;
  });
  reads.read('source', 'outside.ts');
  expect(result).toBe(7);
  expect(reads.reads('P').map(read => read.lookupKey).sort()).toEqual(['after.ts', 'before.ts']);
});

test('the synchronous inPartition drops a read an async run makes after its first await', async () => {
  const reads = new SynthesisReads('boundary', 'pass');
  await reads.inPartition('P', async () => {
    reads.read('source', 'before.ts');
    await tick();
    reads.read('source', 'after.ts');
  });
  expect(reads.reads('P').map(read => read.lookupKey)).toEqual(['before.ts']);
});

test('inPartitionAsync restores the enclosing partition when its run throws', async () => {
  const reads = new SynthesisReads('boundary', 'pass');
  await reads.inPartitionAsync('outer', async () => {
    await expect(reads.inPartitionAsync('inner', async () => {
      await tick();
      throw new Error('planted');
    })).rejects.toThrow('planted');
    reads.read('source', 'outer.ts');
  });
  expect(reads.reads('outer').map(read => read.lookupKey)).toEqual(['outer.ts']);
  expect(reads.reads('inner')).toEqual([]);
});
