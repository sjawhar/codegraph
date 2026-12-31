import { describe, test } from 'vitest';
import { expectKeyedTargetParity, expectSecondReaderPostings, type MemoCase, runMemoCase } from './shared-memo-fixture';

// Ruling 190, PR c1, group a2 (src/resolution/name-matcher.ts from line 19751):
// second-reader cases that shared-memo-deps-a2.test.ts lacks. The Python cases
// have the later reader in another file than the reader that fills the memo;
// the TS and Pascal cases have it in the filler's file, as another producer
// (memoHit 'same-file-producer'), where the a2 file's shape cannot take plan
// 1.6's posting check (expectSecondReaderPostings).

// --- Python ---
{
  // A Python framework in the project (flask) makes every Python reference share
  // the stable dependency view (plainPythonScope is false), so the memos keyed by
  // the view are shared between readers. ReferenceResolver itself posts
  // ('scope','project') for such a reader (resolution/index.ts, c2's file), which
  // hides a hit that posts nothing; the posting check skips only that clause
  // (resolverScopeProject 'c2') and still needs each later reader's own keys.
  const flask = { 'requirements.txt': 'flask\n' };

  // PY_ATTR_CALL_MEMO (pythonAttrCallOn, key owner id + attribute + method): two
  // calls of `ship` through `Svc.client`, in two files, share one answer, which
  // factory.py decides. The docstring edit changes the `make` row, so the refs
  // that import and call `make` (in svc.py) are selected and the keyed patch
  // keeps its incident edges.
  const pyAttrCallFlask: MemoCase = {
    before: {
      ...flask,
      'alpha.py': 'class Alpha:\n    def ship(self):\n        pass\n\n    def dock(self):\n        pass\n',
      'beta.py': 'class Beta:\n    def ship(self):\n        pass\n\n    def dock(self):\n        pass\n',
      'factory.py': 'from alpha import Alpha\nfrom beta import Beta\n\n\ndef make():\n    """Make a client (v1)."""\n    return Alpha()\n',
      'svc.py': 'from factory import make\n\n\nclass Svc:\n    def __init__(self):\n        self.client = make()\n',
      'b_first.py': 'from svc import Svc\n\n\ndef first():\n    Svc.client.ship()\n',
      'c_second.py': 'from svc import Svc\n\n\ndef second():\n    Svc.client.ship()\n',
    },
    change: {
      'factory.py': 'from alpha import Alpha\nfrom beta import Beta\n\n\ndef make():\n    """Make a client (v2)."""\n    return Beta()\n',
    },
  };

  // PY_ATTR_MEMO (pythonAttrClass, key owner id + attribute): `Svc.client.ship()`
  // and `Svc.client.dock()` have their own attribute-call keys but share the
  // attribute's class, which factory.py decides.
  const pyAttrFlask: MemoCase = {
    before: {
      ...flask,
      'alpha.py': 'class Alpha:\n    def ship(self):\n        pass\n\n    def dock(self):\n        pass\n',
      'beta.py': 'class Beta:\n    def ship(self):\n        pass\n\n    def dock(self):\n        pass\n',
      'factory.py': 'from alpha import Alpha\nfrom beta import Beta\n\n\ndef make():\n    """Make a client (v1)."""\n    return Alpha()\n',
      'svc.py': 'from factory import make\n\n\nclass Svc:\n    def __init__(self):\n        self.client = make()\n',
      'b_first.py': 'from svc import Svc\n\n\ndef first():\n    Svc.client.ship()\n',
      'c_second.py': 'from svc import Svc\n\n\ndef second():\n    Svc.client.dock()\n',
    },
    change: {
      'factory.py': 'from alpha import Alpha\nfrom beta import Beta\n\n\ndef make():\n    """Make a client (v2)."""\n    return Beta()\n',
    },
  };

  // PY_STATEMENTS_MEMO (pythonAttrStatements, key owner id + attribute):
  // First(Mid) and Second(Mid), Mid(Svc); the later walk hits what Svc's body
  // says of `client` (a list, then an Alpha). The Svc docstring edit selects
  // mid.py's import and base refs (incident edges into svc.py).
  const pyStatementsFlask: MemoCase = {
    before: {
      ...flask,
      'alpha.py': 'class Alpha:\n    def ship(self):\n        pass\n\n    def dock(self):\n        pass\n',
      'svc.py': 'from alpha import Alpha\n\n\nclass Svc:\n    """Service v1."""\n\n    def __init__(self):\n        self.client = []\n',
      'mid.py': 'from svc import Svc\n\n\nclass Mid(Svc):\n    pass\n',
      'b_first.py': 'from mid import Mid\n\n\nclass First(Mid):\n    pass\n\n\ndef first():\n    First.client.ship()\n',
      'c_second.py': 'from mid import Mid\n\n\nclass Second(Mid):\n    pass\n\n\ndef second():\n    Second.client.ship()\n',
    },
    change: {
      'svc.py': 'from alpha import Alpha\n\n\nclass Svc:\n    """Service v2."""\n\n    def __init__(self):\n        self.client = Alpha()\n',
    },
  };

  // PY_BASES_MEMO (pythonClassBases, key class id): `Top(Mid)`, `Mid(BaseA)` becomes `Mid(BaseB)`.
  // b_first.py's builtin-named call fills the bases of Top and Mid; c_second.py's
  // call, in another file, hits them. The docstring edit keeps the row change on
  // Mid, which top.py's import and base refs read.
  const pyBasesTwoFiles: MemoCase = {
    before: {
      'base_a.py': 'class BaseA:\n    def get(self):\n        pass\n\n    def update(self):\n        pass\n',
      'base_b.py': 'class BaseB:\n    def get(self):\n        pass\n\n    def update(self):\n        pass\n',
      'mid.py': 'from base_a import BaseA\nfrom base_b import BaseB\n\n\nclass Mid(BaseA):\n    """Mid v1."""\n',
      'top.py': 'from mid import Mid\n\n\nclass Top(Mid):\n    pass\n',
      'b_first.py': 'from top import Top\n\n\ndef first():\n    reg = Top()\n    reg.get()\n',
      'c_second.py': 'from top import Top\n\n\ndef second():\n    box = Top()\n    box.update()\n',
    },
    change: {
      'mid.py': 'from base_a import BaseA\nfrom base_b import BaseB\n\n\nclass Mid(BaseB):\n    """Mid v2."""\n',
    },
  };

  describe.runIf(process.platform === 'linux')('memoized python type answers (c1 a2, later reader in another file)', () => {
    test('Python PY_ATTR_CALL_MEMO: a factory change reaches a later framework-scope call in another file', async () => {
      const run = await runMemoCase(pyAttrCallFlask);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, pyAttrCallFlask, [], { resolverScopeProject: 'c2' });
    }, 120_000);

    test('Python PY_ATTR_MEMO: a factory change reaches a later framework-scope call of another method in another file', async () => {
      const run = await runMemoCase(pyAttrFlask);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, pyAttrFlask, [], { resolverScopeProject: 'c2' });
    }, 120_000);

    test('Python PY_STATEMENTS_MEMO: a base body change reaches a later framework-scope subclass call in another file', async () => {
      const run = await runMemoCase(pyStatementsFlask);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, pyStatementsFlask, [], { resolverScopeProject: 'c2' });
    }, 120_000);

    test('Python PY_BASES_MEMO: a changed base list reaches a later call in another file through the memoized class bases', async () => {
      const run = await runMemoCase(pyBasesTwoFiles);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, pyBasesTwoFiles);
    }, 120_000);
  });
}

// --- TS/JS and Pascal: two producers in one file ---
{
  // JS_SCOPE_READS `narrowed` (jsNarrowedReading): what a guard narrows a binding
  // to, read once per guard and kept per reader's file. `e.activate()` fills it
  // and `e.reset()`, another producer in the same file, hits it; the fill reads
  // active.ts, where ActiveEditor comes to extend Editor, so the guard narrows
  // `e` to it. ActiveEditor overrides no method of Editor, so the change adds no
  // interface override edge (an edge no reference makes); Decoy declares the
  // same two methods, so before the change no name match picks ActiveEditor's.
  // The manual mock puts every reference in the one mock-free view, where the
  // memo is shared (see shared-memo-deps-a2.test.ts, part jsa).
  const tsNarrowedNewMethods: MemoCase = {
    before: {
      '__mocks__/mocked.ts': 'export function mockedOnly() {}\n',
      'base.ts': "import type { ActiveEditor } from './active';\nexport class Base {\n  hasModel(): this is ActiveEditor { return true; }\n}\n",
      'editor.ts': "import { Base } from './base';\nexport class Editor extends Base {\n  save() {}\n}\n",
      'active.ts': "import { Editor } from './editor';\nexport const unusedA = 1;\nexport class ActiveEditor {\n  activate() {}\n  reset() {}\n}\n",
      'decoy.ts': 'export class Decoy {\n  activate() {}\n  reset() {}\n}\n',
      'b_first.ts': "import { Editor } from './editor';\nexport function first(e: Editor) {\n  if (!e.hasModel()) { return; }\n  e.activate();\n  e.reset();\n}\n",
    },
    change: { 'active.ts': "import { Editor } from './editor';\nexport const unusedB = 1;\nexport class ActiveEditor extends Editor {\n  activate() {}\n  reset() {}\n}\n" },
  };

  // INFER_SCAN_STATES (inferLocalReceiverType), Pascal: the scan state of a
  // routine's own lines, keyed by the reader's file and the routine. Both calls
  // are on one line, so the second asks the state about the line the first
  // scanned to and hits it (a later line would extend the scan and capture the
  // key again). The answer went through pascalPointee, which read ptrs.pas.
  const pascalPointerOneLine: MemoCase = {
    before: {
      'widgets.pas': 'unit Widgets;\ninterface\ntype\n  TWidget = class\n    procedure Run;\n  end;\nimplementation\nprocedure TWidget.Run; begin end;\nend.\n',
      'gadgets.pas': 'unit Gadgets;\ninterface\ntype\n  TGadget = class\n    procedure Run;\n  end;\nimplementation\nprocedure TGadget.Run; begin end;\nend.\n',
      'ptrs.pas': 'unit Ptrs;\ninterface\ntype\n  PWidget = ^TWidget;\nimplementation\nend.\n',
      'b_first.pas': 'unit B_First;\ninterface\nuses Widgets, Gadgets;\nprocedure First;\nimplementation\nprocedure First;\nvar\n  P: PWidget;\nbegin\n  P.Run; P.Run;\nend;\nend.\n',
    },
    change: { 'ptrs.pas': 'unit Ptrs;\ninterface\ntype\n  PWidget = ^TGadget;\nimplementation\nend.\n' },
  };

  describe.runIf(process.platform === 'linux')('memoized name-matcher reads (c1 a2, two producers in one file)', () => {
    test('JS_SCOPE_READS narrowed: a second call after one guard reaches a method only the new subtype declares', async () => {
      const run = await runMemoCase(tsNarrowedNewMethods);
      expectKeyedTargetParity(run);
      // Same-file producers (H1b): the memo is kept per reader's file and guard; the fill reads active.ts.
      expectSecondReaderPostings(run, tsNarrowedNewMethods, [], { memoHit: 'same-file-producer' });
    }, 120_000);

    test('INFER_SCAN_STATES (Pascal): a second call on the same line reaches the changed pointer type', async () => {
      const run = await runMemoCase(pascalPointerOneLine);
      expectKeyedTargetParity(run);
      // Same-file producers (H1b): the state's key holds the reader's file and routine; the fill reads ptrs.pas.
      expectSecondReaderPostings(run, pascalPointerOneLine, [], { memoHit: 'same-file-producer' });
    }, 120_000);
  });
}
