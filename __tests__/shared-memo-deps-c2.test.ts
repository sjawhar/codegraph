import { describe, test } from 'vitest';
import { expectKeyedTargetParity, expectSecondReaderPostings, runMemoCase, type MemoCase } from './shared-memo-fixture';

// Ruling 190 in PR c2's files (INFRA-6812 R9 repair plan 1.4 and 2.4): a memoized resolver read
// posts its dependency for every reader that uses it. Each case runs the posting check first, so a
// red names the reader that posts nothing for the memo it hit, then parity with a fresh index of
// the target through the keyed patch.

// src/resolution/index.ts razorUsingsCache (getRazorUsings). The key is the reader's own file, and
// the fill reads that file and every `_Imports.razor` above it, so only another producer in the same
// file can hit it (memoHit 'same-file-producer'). `CatalogBrand` comes first in source order and
// fills the usings; `Kind` hits them. The change edits only Pages/_Imports.razor, so `Kind` moves
// from App.Entities to App.Data. The C# fixture turns on the mediatrEdges gate, whose reads are not
// scoped (route `unproved-synthesis-passes: mediatrEdges`), so the pass is off.
const razorShared: MemoCase = {
  before: {
    'Models/CatalogBrand.cs': 'namespace App.Models { public class CatalogBrand { } }\n',
    'Entities/Kind.cs': 'namespace App.Entities { public class Kind { } }\n',
    'Data/Kind.cs': 'namespace App.Data { public class Kind { } }\n',
    'Pages/_Imports.razor': '@using App.Entities\n',
    'Pages/List.razor': '@using App.Models\n<h1>List</h1>\n@code {\n' +
      '  private CatalogBrand _b = new CatalogBrand();\n  private Kind _k = new Kind();\n}\n',
  },
  change: { 'Pages/_Imports.razor': '@using App.Data\n' },
};

describe.runIf(process.platform === 'linux')('PR c2 memo rows: every reader of a memoized read posts its reads', () => {
  test('index.ts razorUsingsCache: a later reader in the same file posts the _Imports.razor it took from the memo', async () => {
    const run = await runMemoCase(razorShared, { disabledPasses: ['mediatrEdges'] });
    expectSecondReaderPostings(run, razorShared, [], { memoHit: 'same-file-producer' });
    expectKeyedTargetParity(run);
  }, 120_000);
});
