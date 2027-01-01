import { describe, test } from 'vitest';
import {
  expectKeyedTargetParity, expectSecondReaderPostings, runMemoCase, type MemoCase, type MemoCaseOptions, type PostingKey,
} from './shared-memo-fixture';

// Ruling 190, PR c1 group C: second-reader tests for memos in pascal-scope.ts
// and vbnet-receivers.ts that had no red test, and the two VB.NET group cases
// with their readers in two files. Each case: the first reader in source order
// fills the memo; the change edits only the input the memo read; a later reader
// in another file hits it, and expectSecondReaderPostings reads from the base
// that it posts what the fill read and no ('scope','project').
// From /work/r9-memo-c-scratch.eEL7iR/fixtures-pascal.md (P12) and
// fixtures-vbnet.md (F-C, F-F). The other proposed fixtures fall back on
// `unselected-incident-edge`, change no edge, or throw `Missing raw extraction
// receipt` (P8, P15); the PR c1 group C report lists each.

/** Parity with a fresh index of the target, then the second reader's postings (plan 1.6). */
async function expectSecondReader(spec: MemoCase, options: MemoCaseOptions = {},
  inputKeys: ReadonlyArray<PostingKey> = []): Promise<void> {
  const run = await runMemoCase(spec, options);
  expectKeyedTargetParity(run);
  expectSecondReaderPostings(run, spec, inputKeys);
}

describe.runIf(process.platform === 'linux')('group C memoized resolver reads, census rows without a test', () => {
  // pascal-scope.ts Memos.helpers: a.pas's `R.Total` fills the project's
  // helpers (a scan of every class, key ('node-kind', 'class')); b.pas's reads
  // them. The change adds a helper class in h2.pas, which b.pas uses.
  test('Pascal helpers: a helper added in a used unit reaches a later call in another file', async () => {
    await expectSecondReader({
      before: {
        'r.pas': 'unit r;\ninterface\ntype\n  TRec = record\n    N: Integer;\n  end;\nimplementation\nend.\n',
        'h1.pas': 'unit h1;\ninterface\nuses r;\ntype\n  TRecHelper1 = record helper for TRec\n    function Total(N: Integer): Integer;\n  end;\nimplementation\nfunction TRecHelper1.Total(N: Integer): Integer;\nbegin\n  Result := N;\nend;\nend.\n',
        'h2.pas': 'unit h2;\ninterface\nuses r;\ntype\n  TOther = class\n  end;\nimplementation\nend.\n',
        'a.pas': 'unit a;\ninterface\nuses r, h1;\nprocedure RunA;\nimplementation\nprocedure RunA;\nvar R: TRec;\nbegin\n  R.Total(3);\nend;\nend.\n',
        'b.pas': 'unit b;\ninterface\nuses r, h1, h2;\nprocedure RunB;\nimplementation\nprocedure RunB;\nvar R: TRec;\nbegin\n  R.Total(3);\nend;\nend.\n',
      },
      change: {
        'h2.pas': 'unit h2;\ninterface\nuses r;\ntype\n  TOther = class\n  end;\n  TRecHelper2 = record helper for TRec\n    function Total(N: Integer): Integer;\n  end;\nimplementation\nfunction TRecHelper2.Total(N: Integer): Integer;\nbegin\n  Result := N;\nend;\nend.\n',
      },
    }, { established: true }, [['node-kind', 'class']]);
  }, 180_000);

  // vbnet-receivers.ts VB_ANCESTRIES, with the readers in two files: c.vb's
  // `x.Own` builds Base's ancestry (Base, Common1); d.vb's `y.Ping` hits it.
  test('VB.NET ancestries: a changed Inherits reaches a later member call in another file', async () => {
    const aBefore = 'Public Class Base\n    Inherits Common1\n    Public Sub Own()\n    End Sub\nEnd Class\n';
    await expectSecondReader({
      before: {
        'a.vb': aBefore,
        'c.vb': 'Public Class C1\n    Public Sub Go()\n        Dim x As Base\n        x.Own()\n    End Sub\nEnd Class\n',
        'd.vb': 'Public Class D1\n    Public Sub Go()\n        Dim y As Base\n        y.Ping()\n    End Sub\nEnd Class\n',
        't.vb': 'Public Class Common1\n    Public Sub Ping()\n    End Sub\nEnd Class\n',
        'u.vb': 'Public Class Common2\n    Public Sub Ping()\n    End Sub\nEnd Class\n',
      },
      change: { 'a.vb': aBefore.replace('Common1', 'Common2') },
    });
  }, 180_000);

  // vbnet-receivers.ts VB_ALIASES and VB_FILE_IMPORTS, with the readers in two
  // files: c.vb's `x.Own` reads a.vb's import aliases; d.vb's `y.Ping` on
  // Base2 reads them from the memo.
  test('VB.NET import aliases: a retargeted alias reaches a later member call in another file', async () => {
    const aBefore = 'Imports C = Lib1.Common\nPublic Class Base\n    Inherits C\n    Public Sub Own()\n    End Sub\nEnd Class\n' +
      'Public Class Base2\n    Inherits C\nEnd Class\n';
    await expectSecondReader({
      before: {
        'a.vb': aBefore,
        'c.vb': 'Public Class C1\n    Public Sub Go()\n        Dim x As Base\n        x.Own()\n    End Sub\nEnd Class\n',
        'd.vb': 'Public Class D1\n    Public Sub Go()\n        Dim y As Base2\n        y.Ping()\n    End Sub\nEnd Class\n',
        't.vb': 'Namespace Lib1\n    Public Class Common\n        Public Sub Ping()\n        End Sub\n    End Class\nEnd Namespace\n',
        'u.vb': 'Namespace Lib2\n    Public Class Common\n        Public Sub Ping()\n        End Sub\n    End Class\nEnd Namespace\n',
      },
      change: { 'a.vb': aBefore.replace('Lib1.Common', 'Lib2.Common') },
    });
  }, 180_000);

  // vbnet-receivers.ts VB_FILE_QNS and VB_MEMBERS: c.vb's `x.Own` reads the
  // types a.vb declares and Base's members; d.vb's `y.Count` reads them. The
  // field is renamed on its own line, so Base's row keeps its lines. Without the
  // route d.vb's answer is still right (the new Count node selects it), but it
  // posts no key naming a.vb: the red is the posting check's.
  test('VB.NET file types and members: a renamed field reaches a later member read in another file', async () => {
    const aBefore = 'Public Class Base\n    Inherits Common\n    Public Other As Integer\n    Public Sub Own()\n    End Sub\nEnd Class\n';
    await expectSecondReader({
      before: {
        'a.vb': aBefore,
        'c.vb': 'Public Class C1\n    Public Sub Go()\n        Dim x As Base\n        x.Own()\n    End Sub\nEnd Class\n',
        'd.vb': 'Public Class D1\n    Public Sub Go()\n        Dim y As Base\n        Dim n = y.Count\n    End Sub\nEnd Class\n',
        't.vb': 'Public Class Common\n    Public Count As Integer\nEnd Class\n',
      },
      change: { 'a.vb': aBefore.replace('Public Other As', 'Public Count As') },
    });
  }, 180_000);

  // vbnet-receivers.ts VB_EXTENSIONS: c.vb's `s.Shout()` fills Shout's
  // extended type (Foo); d.vb's `b.Shout()` on a Bar reads it. The change
  // makes Shout extend Bar.
  test('VB.NET extensions: a changed extended type reaches a later call in another file', async () => {
    const mBefore = 'Imports System.Runtime.CompilerServices\nPublic Module Ext\n    <Extension>\n' +
      '    Public Function Shout(s As Foo) As String\n        Return ""\n    End Function\nEnd Module\n';
    await expectSecondReader({
      before: {
        'm.vb': mBefore,
        't.vb': 'Public Class Bar\nEnd Class\nPublic Class Foo\n    Inherits Bar\nEnd Class\nPublic Class Sub1\n    Inherits Foo\nEnd Class\n',
        'c.vb': 'Public Class C1\n    Public Sub Go()\n        Dim s As Sub1\n        s.Shout()\n    End Sub\nEnd Class\n',
        'd.vb': 'Public Class D1\n    Public Sub Go()\n        Dim b As Bar\n        b.Shout()\n    End Sub\nEnd Class\n',
      },
      change: { 'm.vb': mBefore.replace('s As Foo', 's As Bar') },
    });
  }, 180_000);
});
