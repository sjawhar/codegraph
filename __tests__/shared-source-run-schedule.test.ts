import { expect, it } from 'vitest';
import { sourceClosedRuns } from '../src/shared/reference-groups';

const raw = [
  { source: 'imports', line: 1, col: 0, batch: 0, eligible: false },
  { source: 'first', line: 4, col: 2, batch: 1, eligible: true },
  { source: 'straddles', line: 7, col: 2, batch: 1, eligible: true },
  { source: 'straddles', line: 7, col: 2, batch: 2, eligible: true },
  { source: 'other', line: 7, col: 2, batch: 2, eligible: true },
];

it('splits a closed cohort at its batch boundary and excludes all colliding positions if one goes exact', () => {
  expect(sourceClosedRuns(raw)).toEqual([{ first: 1, last: 2 }, { first: 3, last: 4 }]);
  expect(sourceClosedRuns(raw.map((row, i) => i === 3 ? { ...row, eligible: false } : row)))
    .toEqual([{ first: 1, last: 1 }, { first: 4, last: 4 }]);
});

it('leaves an interleaved interval exact when a collision cohort spans it', () => {
  const facts = [
    { source: 'outer', line: 2, col: 2, batch: 1, eligible: true },
    { source: 'nested', line: 2, col: 9, batch: 1, eligible: true },
    { source: 'outer', line: 2, col: 2, batch: 1, eligible: false },
    { source: 'unrelated', line: 2, col: 2, batch: 1, eligible: true },
  ];
  expect(sourceClosedRuns(facts)).toEqual([{ first: 3, last: 3 }]);
});

it('admits the same source at other columns and other lines', () => {
  const facts = [
    { source: 'caller', line: 4, col: 2, batch: 1, eligible: true },
    { source: 'caller', line: 4, col: 14, batch: 1, eligible: false },
    { source: 'caller', line: 5, col: 14, batch: 1, eligible: true },
  ];
  expect(sourceClosedRuns(facts)).toEqual([{ first: 0, last: 0 }, { first: 2, last: 2 }]);
});

it.each([
  [null, 3, -1, 3],
  [7, -1, 7, null],
])('keeps mixed eligibility exact for coalescing coordinates (%s, %s) and (%s, %s)', (line, col, exactLine, exactCol) => {
  // The proposed edges may have the same target and kind. Their provenance
  // can differ, but SQLite's edge identity ignores it and coalesces NULL to -1.
  const facts = [
    { source: 'caller', line, col, batch: 1, eligible: true },
    { source: 'caller', line: exactLine, col: exactCol, batch: 1, eligible: false },
    { source: 'other', line, col, batch: 1, eligible: true },
  ];
  expect(sourceClosedRuns(facts)).toEqual([{ first: 2, last: 2 }]);
});
