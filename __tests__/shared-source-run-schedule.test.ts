import { expect, it } from 'vitest';
import { sourceClosedRuns } from '../src/shared/reference-groups';

const raw = [
  { source: 'imports', batch: 0, eligible: false },
  { source: 'first', batch: 1, eligible: true },
  { source: 'straddles', batch: 1, eligible: true },
  { source: 'straddles', batch: 2, eligible: true },
  { source: 'other', batch: 2, eligible: true },
];

it('partitions a closed cohort at its actual batch boundary but excludes a source if any piece is exact', () => {
  expect(sourceClosedRuns(raw)).toEqual([{ first: 1, last: 2 }, { first: 3, last: 4 }]);
  expect(sourceClosedRuns(raw.map((row, i) => i === 3 ? { ...row, eligible: false } : row)))
    .toEqual([{ first: 1, last: 1 }, { first: 4, last: 4 }]);
});

it('leaves an interleaved interval exact when an unsupported source spans it', () => {
  expect(sourceClosedRuns([
    { source: 'outer', batch: 1, eligible: true },
    { source: 'nested', batch: 1, eligible: true },
    { source: 'outer', batch: 1, eligible: false },
    { source: 'unrelated', batch: 1, eligible: true },
  ])).toEqual([{ first: 3, last: 3 }]);
});
