/**
 * The JSX settler (INFRA-6812 R9, PR c3): a scoped JSX file that is indexed but
 * whose content cannot be read still fails the settle, through
 * `reactJsxChildEdges`, after the settler's own check of empty `source` reads
 * was removed (that check also fired on a readable file with no import, whose
 * empty import list the read observer records as an empty `source` read; Job
 * c3-g1-diag2).
 */
import { expect, test } from 'vitest';
import { reactJsxChildEdges } from '../src/resolution/callback-synthesizer';
import type { ResolutionContext } from '../src/resolution/types';
import type { DerivedRead } from '../src/shared/resolution-dependencies';
import { JSX_SYNTHESIS_BOUNDARY, JSX_SYNTHESIS_PASS, JSX_SYNTHESIS_RECEIPT, planScopedJsxSynthesis } from '../src/shared/scoped-jsx-synthesis';

const FILE = 'src/views/Home.jsx';

test('an indexed JSX file whose content is null fails the scoped settle', async () => {
  // The file is indexed (getFileByPath finds it) and readFile gives null.
  const context = { input: { readText: () => null }, readFile: () => null, getAllFiles: () => [FILE] } as unknown as ResolutionContext;
  const receipt: DerivedRead = { boundary: JSX_SYNTHESIS_BOUNDARY, pass: JSX_SYNTHESIS_PASS, ...JSX_SYNTHESIS_RECEIPT };
  const settle = planScopedJsxSynthesis({
    queries: { getFileByPath: (file: string) => (file === FILE ? { path: FILE } : null) } as never,
    context,
    priorReads: {
      byPartition: (_boundary: string, _pass: string, partition: string) => (partition === receipt.partition ? [receipt] : []),
      byLookup: () => [],
    } as never,
    changedFiles: [FILE],
    changedLookups: [],
    activePasses: new Set([JSX_SYNTHESIS_PASS]),
    previousJsxActive: true,
    jsxActive: true,
    onYield: () => undefined,
  }, reactJsxChildEdges);
  await expect(settle).rejects.toThrow(`Cannot read indexed JSX source ${FILE}`);
});
