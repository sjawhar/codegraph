import { describe, test } from 'vitest';
import {
  expectKeyedTargetParity, expectSecondReaderPostings, runMemoCase, type MemoCase, type PostingKey, type SecondReaderOptions,
} from './shared-memo-fixture';

// Ruling 190, census group b, PR c1: each memo of c1's files that group b
// routes, read by two readers in two files. The first reader is in the file
// that sorts first, so the base build resolves it first and it fills the memo
// (as the fixture's own two-file case does, shared-memo-postings.test.ts); the
// change edits only the input the memo read; the later reader, in a file the
// change does not touch, takes the memo and its outcome changes.
// expectSecondReaderPostings reads the base's dependency rows: the later
// reader posts a key that names the change or the memo's input and no
// ('scope', 'project'), and it hit the memo that a reader in the other file
// filled once (plan 1.6). Each control has the later reader alone, so it
// fills the memo itself.
interface Case { spec: MemoCase; control: MemoCase; inputKeys?: PostingKey[]; options?: SecondReaderOptions }

const utilLua = 'local U = {}\nreturn U\n';
const laterLua = 'local h = require("helper")\nreturn h\n';
const luaChange = { 'helper.lua': 'local H = {}\nreturn H\n' };
const record = (name: string) => `       01 ${name}-REC.\n          05 ${name}-ID PIC 9(5).\n`;
const paragraph = (name: string, member: string) => `       ${name}-PARA.\n           COPY ${member}.\n`;
const program = (name: string, member: string) => `       IDENTIFICATION DIVISION.\n       PROGRAM-ID. ${name}.\n` +
  `       DATA DIVISION.\n       WORKING-STORAGE SECTION.\n       COPY ${member}.\n       PROCEDURE DIVISION.\n           STOP RUN.\n`;
const cobolChange = { 'NEWREC.cpy': record('NEW') };
const fileNodes: PostingKey[] = [['node-kind', 'file']];
const ambientBefore = "declare module 'x' {\n  export {};\n  class Other {}\n  class Helper {}\n}\n";
const ambientPackage = { 'pkg/package.json': '{ "name": "pkg" }\n', 'pkg/types.d.ts': ambientBefore };
const ambientChange = { 'pkg/types.d.ts': "declare module 'x' {\n  export {};\n  class Other {}\n} class Helper {}\n\n" };

const cases: Record<string, Case> = {
  // import-resolver luaFileBasenameIndexes (luaBasenameIndex): `require("util")`
  // in a.lua fills the basename index from the file list, ('source-order', '');
  // `require("helper")` in b.lua takes it and finds no helper.lua. The change
  // adds helper.lua.
  'import-resolver luaFileBasenameIndexes': {
    spec: { before: { 'util.lua': utilLua, 'a.lua': 'local u = require("util")\nreturn u\n', 'b.lua': laterLua }, change: luaChange },
    control: { before: { 'util.lua': utilLua, 'b.lua': laterLua }, change: luaChange },
    inputKeys: [['source-order', '']],
  },
  // import-resolver cobolCopybookIndexes (resolveCobolCopybook): `COPY UTILREC`
  // in A.cpy fills the stem index from the file nodes, ('node-kind', 'file');
  // `COPY NEWREC` in B.cpy takes it and finds no NEWREC.cpy. The change adds
  // NEWREC.cpy. The project holds copybooks only, so no COBOL program is
  // indexed, the CICS framework is not detected, and ReferenceResolver posts
  // no ('scope', 'project') for a COBOL reader from its framework loop.
  'import-resolver cobolCopybookIndexes from procedure copybooks': {
    spec: {
      before: { 'UTILREC.cpy': record('UTIL'), 'A.cpy': paragraph('A', 'UTILREC'), 'B.cpy': paragraph('B', 'NEWREC') },
      change: cobolChange,
    },
    control: { before: { 'UTILREC.cpy': record('UTIL'), 'B.cpy': paragraph('B', 'NEWREC') }, change: cobolChange },
    inputKeys: fileNodes,
  },
  'import-resolver cobolCopybookIndexes from data copybooks': {
    spec: {
      before: {
        'UTILREC.cpy': record('UTIL'),
        'A.cpy': `${record('A')}          COPY UTILREC.\n`,
        'B.cpy': `${record('B')}          COPY NEWREC.\n`,
      },
      change: cobolChange,
    },
    control: { before: { 'UTILREC.cpy': record('UTIL'), 'B.cpy': `${record('B')}          COPY NEWREC.\n` }, change: cobolChange },
    inputKeys: fileNodes,
  },
  // The same index read from two COBOL programs. Any COBOL program turns the
  // CICS framework on (frameworks/cics.ts, detect), and ReferenceResolver
  // posts ('scope', 'project') for every COBOL reader from its framework loop
  // (resolution/index.ts, c2's file; D4 deletes it), so the check skips only
  // that clause here.
  'import-resolver cobolCopybookIndexes from COBOL programs': {
    spec: {
      before: { 'UTILREC.cpy': record('UTIL'), 'A.cbl': program('A', 'UTILREC'), 'B.cbl': program('B', 'NEWREC') },
      change: cobolChange,
    },
    control: { before: { 'UTILREC.cpy': record('UTIL'), 'B.cbl': program('B', 'NEWREC') }, change: cobolChange },
    inputKeys: fileNodes,
    options: { resolverScopeProject: 'c2' },
  },
  // ambient-modules memo `declarationIds` (ambientModuleDeclarations), keyed by
  // the context handed in. `new Other()` in a.ts fills it from pkg/types.d.ts;
  // `new Helper()` in b.ts asks it whether its candidate is a member of
  // another package's `declare module` block. A `new` is no witnessed
  // reference kind, so both read through the one shared observed context and
  // share the memo. a.ts and b.ts sort before pkg/. The change ends the block
  // before `Helper`, whose node row stays the same.
  'ambient-modules declarationIds': {
    spec: { before: { ...ambientPackage, 'a.ts': 'new Other();\n', 'b.ts': 'new Helper();\n' }, change: ambientChange },
    control: { before: { ...ambientPackage, 'b.ts': 'new Helper();\n' }, change: ambientChange },
  },
};

describe.runIf(process.platform === 'linux')('group B memo reads reach every reader (PR c1)', () => {
  test.each(Object.keys(cases))('a later reader of %s in another file posts the memo reads and sees the change', async name => {
    const { spec, inputKeys, options } = cases[name]!;
    const run = await runMemoCase(spec);
    expectKeyedTargetParity(run);
    expectSecondReaderPostings(run, spec, inputKeys, options);
  }, 120_000);

  test.each(Object.keys(cases))('control: the only reader of %s sees the change through the keyed patch', async name => {
    expectKeyedTargetParity(await runMemoCase(cases[name]!.control));
  }, 120_000);
});
