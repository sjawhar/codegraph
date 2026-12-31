/**
 * INFRA-6812 R9 repair plan, section 10 (eleventh change log, c3 item, D6):
 * `SynthesisReads.captureMemo` keeps no reads for a memo filled while no
 * partition records reads (`if (!this.active) return run();`), so a later hit
 * inside a partition (`memo()` and `replayMemo`, also reached through the
 * view's `captureDependencyMemo` and `replayDependencyMemo`) gives that
 * partition none of the fill's reads. A derived pass partition that hits such
 * an entry then posts no read of what the entry depends on, and an edit of it
 * selects nothing. Ruling 190 asks the same of the resolver's capture
 * (`ResolutionDependencyCapture.captureMemo`, fixed in c2 with a detached
 * fill); PR c3 fixes this one.
 */
import { SynthesisReads } from '../src/resolution/synthesis-reads';
import type { ResolutionContext } from '../src/resolution/types';
import type { DerivedRead } from '../src/shared/resolution-dependencies';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

// Expected-red table (INFRA-6812 R9 repair plan, section 1): each red test of this
// file, the pull request that turns it green, and the failure it shows until then.
// `expectedRedTest` checks the reason on every run; the PR that turns a test green
// deletes its entry.
const NO_FILL_READS = /^memo hit in partition P recorded none of the fill's reads: wanted \{"lookupKind":"source","lookupKey":"a\.ts","empty":false\}; reads\(P\) = \[\]$/;
const EXPECTED_RED: ExpectedRedTable = {
  'a memo filled outside any partition gives its reads to the partition that hits it (memo)': { pr: 'c3', reason: NO_FILL_READS },
  'a memo filled outside any partition gives its reads to the partition that hits it (captureDependencyMemo)': { pr: 'c3', reason: NO_FILL_READS },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

const BOUNDARY = 'memo-test-boundary';
const PASS = 'memoTestPass';
const SOURCES: Record<string, string> = { 'a.ts': 'export const a = 1;\n' };
const WANTED = { lookupKind: 'source', lookupKey: 'a.ts', empty: false };

/** The context the view wraps: only `readFile` and `input` are read. */
function stubContext(): ResolutionContext {
  const input = { readText: (file: string) => SOURCES[file] ?? null };
  return { input, readFile: (file: string) => SOURCES[file] ?? null } as unknown as ResolutionContext;
}

/** The partition's recorded reads must hold the fill's read of `a.ts`, with the pass's identity. */
function expectFillReads(reads: SynthesisReads, partition: string): void {
  const got: DerivedRead[] = reads.reads(partition);
  const found = got.some(read => read.boundary === BOUNDARY && read.pass === PASS && read.partition === partition &&
    read.lookupKind === WANTED.lookupKind && read.lookupKey === WANTED.lookupKey && read.empty === WANTED.empty);
  if (!found) {
    throw new Error(`memo hit in partition ${partition} recorded none of the fill's reads: wanted ${JSON.stringify(WANTED)}; ` +
      `reads(${partition}) = ${JSON.stringify(got)}`);
  }
}

function expectOneFill(fills: number): void {
  if (fills !== 1) throw new Error(`UNKNOWN: the memo ran its fill ${fills} times, so the hit is not a memo hit`);
}

test('a memo filled outside any partition gives its reads to the partition that hits it (memo)', () => {
  const reads = new SynthesisReads(BOUNDARY, PASS);
  const view = reads.context(stubContext());
  const memo = new Map<string, string | null>();
  let fills = 0;
  const fill = () => {
    fills++;
    return view.readFile('a.ts');
  };
  // A fill while no partition is active: a pass that reads a shared answer before its partitions.
  reads.memo(memo, 'a', fill);
  const answer = reads.inPartition('P', () => reads.memo(memo, 'a', fill));
  expectOneFill(fills);
  if (answer !== SOURCES['a.ts']) throw new Error(`UNKNOWN: the memo hit returned ${JSON.stringify(answer)}`);
  expectFillReads(reads, 'P');
});

test('a memo filled outside any partition gives its reads to the partition that hits it (captureDependencyMemo)', () => {
  // The path a shared resolver helper takes (for example `resolveImportPath`):
  // `captureDependencyMemo` on a fill, `replayDependencyMemo` on a hit.
  const reads = new SynthesisReads(BOUNDARY, PASS);
  const view = reads.context(stubContext());
  const memo = new Map<string, string | null>();
  let fills = 0;
  const lookup = () => {
    if (memo.has('a')) {
      view.replayDependencyMemo!(memo, 'a');
      return memo.get('a')!;
    }
    const value = view.captureDependencyMemo!(memo, 'a', () => {
      fills++;
      return view.readFile('a.ts');
    });
    memo.set('a', value);
    return value;
  };
  lookup();
  const answer = reads.inPartition('P', lookup);
  expectOneFill(fills);
  if (answer !== SOURCES['a.ts']) throw new Error(`UNKNOWN: the memo hit returned ${JSON.stringify(answer)}`);
  expectFillReads(reads, 'P');
});

// Positive control: the same check passes when the fill runs in another
// partition, so the red tests above fail on the missing reads, not on the check.
test('control: a memo filled in one partition gives its reads to another partition that hits it', () => {
  const reads = new SynthesisReads(BOUNDARY, PASS);
  const view = reads.context(stubContext());
  const memo = new Map<string, string | null>();
  let fills = 0;
  const fill = () => {
    fills++;
    return view.readFile('a.ts');
  };
  reads.inPartition('Q', () => reads.memo(memo, 'a', fill));
  reads.inPartition('P', () => reads.memo(memo, 'a', fill));
  expectOneFill(fills);
  expectFillReads(reads, 'Q');
  expectFillReads(reads, 'P');
});
