import { describe, test } from 'vitest';
import { expectKeyedTargetParity, runMemoCase, type MemoCase } from './shared-memo-fixture';

// R9 repair plan D4 (PR c2): every read the resolver makes through the
// observed context posts a typed key, so the keyed patch selects the readers
// an edit reaches without ('scope','project'). Each case edits only a file
// the later reader never reads itself; the reader's answer changes only
// through a read of the whole project's index (every C / C++ `#include`, every
// PHP `$_SERVER['DOCUMENT_ROOT']` include and the files those name).

// cpp-includers.ts reads context.getCppIncludeNodes: every include of the
// project, by the name it spells. Nothing includes lib/helper.hpp before the
// change, so the reader asks about no include by name. The change adds the
// include two levels down reader.cpp's includes, which puts
// lib/helper.hpp:helper in reader.cpp's translation unit
// (name-matcher.ts withinCppTranslationUnit). Parent: no candidate is in
// the unit, and other.cpp:helper beside the reader wins. Target:
// lib/helper.hpp:helper.
const cppIncludeAdded: MemoCase = {
  before: {
    'lib/helper.hpp': 'void helper() {}\n',
    'other.cpp': 'void helper() {}\n',
    'deep.hpp': '// deep\n',
    'mid.hpp': '#include "deep.hpp"\n',
    'reader.cpp': '#include "mid.hpp"\nvoid run() { helper(); }\n',
  },
  change: { 'deep.hpp': '#include "lib/helper.hpp"\n// deep\n' },
};
const cppPasses = { disabledPasses: ['cppEdges', 'cppTemplateEdges', 'rnXPlatEdges'] };

// index.ts inferredPhpWebRoots: the web root of public/ is the folder under
// which the paths public/'s includes write name the most files
// (php-web-root.ts). a_page.php fills it, b_reader.php takes it.
const fn = (name: string) => `<?php\nfunction ${name}() {}\n`;
const page = (count: number) => ['<?php', ...Array.from({ length: count },
  (_, i) => `require_once $_SERVER['DOCUMENT_ROOT'] . '/lib/f${i + 1}.php';`), ''].join('\n');
const site = (count: number) => ({
  'public/a_page.php': page(count),
  ...Object.fromEntries(Array.from({ length: count }, (_, i) => [`public/lib/f${i + 1}.php`, fn(`f${i + 1}`)])),
  'public/config.php': fn('public_config'),
  'config.php': fn('private_config'),
  'public/b_reader.php': "<?php\nrequire $_SERVER['DOCUMENT_ROOT'] . '/config.php';\n",
});
const phpPasses = { disabledPasses: ['laravelEdges', 'testRequestEdges'] };

// An edited include: a_page.php writes 3 paths, b_reader.php 1, and all 4 name
// files under public/ (1 at the root): public/ is the web root. The change
// leaves a_page.php 1 path, so 2 name files under public/, fewer than
// MIN_WEB_ROOT_EVIDENCE: no web root, and b_reader.php's include links
// nothing.
const phpIncludeEdited: MemoCase = { before: site(3), change: { 'public/a_page.php': page(1) } };

// A removed file: a_page.php writes 2 paths, b_reader.php 1, all 3 name files
// under public/. The change removes public/lib/f2.php, a file with no include,
// so only the file probes of the fill that a_page.php made see it.
const phpFileRemoved: MemoCase = { before: site(2), change: { 'public/lib/f2.php': null } };

describe.runIf(process.platform === 'linux')('D4: a read of the whole project index selects its later readers', () => {
  test('C++ include added below a reader includes', async () => {
    expectKeyedTargetParity(await runMemoCase(cppIncludeAdded, cppPasses));
  }, 180_000);

  test('PHP web root moved by an edited include', async () => {
    expectKeyedTargetParity(await runMemoCase(phpIncludeEdited, phpPasses));
  }, 180_000);

  test('PHP web root moved by a removed file', async () => {
    expectKeyedTargetParity(await runMemoCase(phpFileRemoved, phpPasses));
  }, 180_000);
});
