import { describe } from 'vitest';
import { expectKeyedTargetParity, runMemoCase, type MemoCase, type MemoCaseOptions } from './shared-memo-fixture';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

// Expected-red table (INFRA-6812 R9 repair plan, section 1): each red test of this
// file, the pull request that turns it green, and the failure it shows until then.
// `expectedRedTest` checks the reason on every run; the PR that turns a test green
// deletes its entry.
const PARENT_UNCHANGED = /^the published graph differs from the parent index: expected [\s\S]* to not deeply equal /;
// PLANT 1 needs the edges pattern too.
const PUBLISHED_EDGES = /^published edges against a fresh index of the target: expected [\s\S]* to deeply equal /;
const EXPECTED_RED: ExpectedRedTable = {
  // PLANT 1: wrong reason (this test fails with PARENT_UNCHANGED's text).
  'a later reader of ReferenceResolver.razorUsingsCache sees the change through the keyed patch': { pr: 'c2', reason: PUBLISHED_EDGES },
  'a later reader of import-resolver luaFileBasenameIndexes sees the change through the keyed patch': { pr: 'c1', reason: PARENT_UNCHANGED },
  // PLANT 2: a listed body that hangs past the test timeout; its pattern matches any message.
  'PLANT: a listed body that hangs past the test timeout': { pr: 'c2', reason: /[\s\S]*/ },
  // PLANT 3: an entry that names no test of this file.
  'PLANT: no test of this file has this name': { pr: 'c1', reason: PARENT_UNCHANGED },
};
const test = expectedRedTest(EXPECTED_RED);
test('PLANT: a listed body that hangs past the test timeout', async () => {
  await new Promise(() => {});
}, 2_000);
expectedRedTableTest(EXPECTED_RED);

// Ruling 190, group B: a memo in src/resolution posts its dependencies for
// every reader that uses it. In each case two readers sit in one file, the
// first in source order fills the memo and keeps its outcome, the change edits
// only the input the memo read, and the later reader's outcome changes. Each
// control has the changing reader alone, so it fills the memo itself: it shows
// the fill posts the read, and that a failing case fails on the memo hit.
interface Case { spec: MemoCase; control: MemoCase; options?: MemoCaseOptions }

const razorClasses = {
  'Models/CatalogBrand.cs': 'namespace App.Models { public class CatalogBrand { } }\n',
  'Entities/Kind.cs': 'namespace App.Entities { public class Kind { } }\n',
  'Data/Kind.cs': 'namespace App.Data { public class Kind { } }\n',
  'Pages/_Imports.razor': '@using App.Entities\n',
};
const razorChange = { 'Pages/_Imports.razor': '@using App.Data\n' };
const luaChange = { 'helper.lua': 'local H = {}\nreturn H\n' };
const cobolRecord = (name: string) => `       01 ${name}-REC.\n          05 ${name}-ID PIC 9(5).\n`;
const cobolMain = (copies: string) => '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. MAIN.\n       DATA DIVISION.\n' +
  `       WORKING-STORAGE SECTION.\n${copies}       PROCEDURE DIVISION.\n           STOP RUN.\n`;
const cobolChange = { 'NEWREC.cpy': cobolRecord('NEW') };
const ambientBefore = "declare module 'x' {\n  export {};\n  class Other {}\n  class Helper {}\n}\n";
const ambientChange = { 'pkg/types.d.ts': "declare module 'x' {\n  export {};\n  class Other {}\n} class Helper {}\n\n" };

const cases: Record<string, Case> = {
  // ReferenceResolver.razorUsingsCache (getRazorUsings): `CatalogBrand` reads the
  // folder `_Imports.razor` and fills the cache; `Kind` takes the cached usings.
  // The C# fixture turns on the mediatrEdges gate, whose reads are not scoped
  // (route `unproved-synthesis-passes: mediatrEdges`), so the pass is off.
  'ReferenceResolver.razorUsingsCache': {
    spec: {
      before: {
        ...razorClasses,
        'Pages/List.razor': '@using App.Models\n<h1>List</h1>\n@code {\n' +
          '  private CatalogBrand _b = new CatalogBrand();\n  private Kind _k = new Kind();\n}\n',
      },
      change: razorChange,
    },
    control: {
      // One reference: a field type with no `new`, which would read the cache again.
      before: { ...razorClasses, 'Pages/List.razor': '@using App.Models\n<h1>List</h1>\n@code {\n  private Kind _k;\n}\n' },
      change: razorChange,
    },
    options: { disabledPasses: ['mediatrEdges'] },
  },
  // import-resolver luaFileBasenameIndexes (luaBasenameIndex): `require("util")`
  // fills the basename index from the file list; `require("helper")` takes it
  // and finds no helper.lua. The change adds helper.lua.
  'import-resolver luaFileBasenameIndexes': {
    spec: {
      before: {
        'util.lua': 'local U = {}\nreturn U\n',
        'main.lua': 'local u = require("util")\nlocal h = require("helper")\nreturn { u, h }\n',
      },
      change: luaChange,
    },
    control: {
      before: { 'util.lua': 'local U = {}\nreturn U\n', 'main.lua': 'local h = require("helper")\nreturn h\n' },
      change: luaChange,
    },
  },
  // import-resolver cobolCopybookIndexes (resolveCobolCopybook): `COPY UTILREC`
  // fills the stem index from the file nodes; `COPY NEWREC` takes it and finds
  // no NEWREC.cpy. The change adds NEWREC.cpy. Today both readers also post
  // ('scope', 'project') from the COBOL framework pass, which selects the later
  // reader for any change, so this holds; once D4 deletes that key it fails
  // unless the index posts node-kind `file` for every reader.
  'import-resolver cobolCopybookIndexes': {
    spec: {
      before: { 'UTILREC.cpy': cobolRecord('UTIL'), 'MAIN.cbl': cobolMain('       COPY UTILREC.\n       COPY NEWREC.\n') },
      change: cobolChange,
    },
    control: {
      before: { 'UTILREC.cpy': cobolRecord('UTIL'), 'MAIN.cbl': cobolMain('       COPY NEWREC.\n') },
      change: cobolChange,
    },
  },
  // ambient-modules memo `declarationIds` (ambientModuleDeclarations), keyed by
  // the context handed in. `new Other()` fills it from pkg/types.d.ts; `new
  // Helper()` asks it whether its candidate is a member of another package's
  // `declare module` block. A `new` is no witnessed reference kind, so both
  // read through the one shared observed context and share the memo: the
  // later reader posts no read of pkg/types.d.ts. The change ends the block
  // before `Helper`, whose node row stays the same. This holds today only
  // because the later reader posts (ambient, declaration-files) elsewhere on
  // its path, which any .d.ts change selects.
  'ambient-modules declarationIds': {
    spec: {
      before: {
        'pkg/package.json': '{ "name": "pkg" }\n',
        'pkg/types.d.ts': ambientBefore,
        'main.ts': 'new Other();\nnew Helper();\n',
      },
      change: ambientChange,
    },
    control: {
      before: { 'pkg/package.json': '{ "name": "pkg" }\n', 'pkg/types.d.ts': ambientBefore, 'main.ts': 'new Helper();\n' },
      change: ambientChange,
    },
  },
};

describe.runIf(process.platform === 'linux')('group B memo reads reach every reader', () => {
  test.each(Object.keys(cases))('a later reader of %s sees the change through the keyed patch', async name => {
    const { spec, options } = cases[name]!;
    expectKeyedTargetParity(await runMemoCase(spec, options));
  }, 120_000);

  // The same memo read by calls, which the witness resolves through a view of
  // their own: each call fills its own memo and posts the read, so this holds
  // today. It fails if the memo is keyed by the view's owner without the
  // ruling 190 route.
  test('a later witnessed call reader of ambient-modules declarationIds sees the change through the keyed patch', async () => {
    expectKeyedTargetParity(await runMemoCase({
      before: {
        'pkg/package.json': '{ "name": "pkg" }\n',
        'pkg/types.d.ts': "declare module 'x' {\n  export {};\n  function other(): void;\n  function helper(): void;\n}\n",
        'main.ts': 'other();\nhelper();\n',
      },
      change: { 'pkg/types.d.ts': "declare module 'x' {\n  export {};\n  function other(): void;\n} function helper(): void;\n\n" },
    }));
  }, 120_000);

  test.each(Object.keys(cases))('control: the only reader of %s sees the change through the keyed patch', async name => {
    const { control, options } = cases[name]!;
    expectKeyedTargetParity(await runMemoCase(control, options));
  }, 120_000);
});
