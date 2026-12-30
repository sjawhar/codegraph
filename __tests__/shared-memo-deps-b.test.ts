import { describe, test } from 'vitest';
import { expectKeyedTargetParity, runMemoCase, type MemoCase } from './shared-memo-fixture';

// Ruling 190, group B: a memo in src/resolution posts its dependencies for
// every reader that uses it. In each case two readers sit in one file, the
// first in source order fills the memo and keeps its outcome, the change edits
// only the input the memo read, and the later reader's outcome changes.
const cases: Record<string, MemoCase> = {
  // ReferenceResolver.razorUsingsCache (getRazorUsings): `CatalogBrand` reads the
  // folder `_Imports.razor` and fills the cache; `Kind` takes the cached usings.
  'ReferenceResolver.razorUsingsCache': {
    before: {
      'Models/CatalogBrand.cs': 'namespace App.Models { public class CatalogBrand { } }\n',
      'Entities/Kind.cs': 'namespace App.Entities { public class Kind { } }\n',
      'Data/Kind.cs': 'namespace App.Data { public class Kind { } }\n',
      'Pages/_Imports.razor': '@using App.Entities\n',
      'Pages/List.razor': '@using App.Models\n<h1>List</h1>\n@code {\n' +
        '  private CatalogBrand _b = new CatalogBrand();\n  private Kind _k = new Kind();\n}\n',
    },
    change: { 'Pages/_Imports.razor': '@using App.Data\n' },
  },
  // ambient-modules memo `declarationIds` (ambientModuleDeclarations): `other()`
  // fills it from pkg/types.d.ts; `helper()` asks it whether its candidate is a
  // member of another package's `declare module` block. The change ends the
  // block before `helper`, which keeps its line and column.
  'ambient-modules declarationIds': {
    before: {
      'pkg/package.json': '{ "name": "pkg" }\n',
      'pkg/types.d.ts': "declare module 'x' {\n  function other(): void;\n  function helper(): void;\n}\n",
      'main.ts': 'other();\nhelper();\n',
    },
    change: { 'pkg/types.d.ts': "declare module 'x' {\n  function other(): void;\n} function helper(): void;\n\n" },
  },
};

describe.runIf(process.platform === 'linux')('group B memo reads reach every reader', () => {
  test.each(Object.keys(cases))('a later reader of %s sees the change through the keyed patch', async name => {
    expectKeyedTargetParity(await runMemoCase(cases[name]!));
  }, 120_000);
});
