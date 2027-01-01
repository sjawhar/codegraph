import { describeContentClass, type ClassCase } from './shared-keyed-content-class-fixture';
import { describeResolverFileListClass } from './shared-keyed-resolver-file-lists';

// c-macro-renames.ts renameIndex (ruling 214 item 6): the renames
// (`#define sds hisds`) the project's headers write, by macro name. Each
// background reader includes src/compat.h; while it renames sds to hisds, the
// reader's `sds v` is a hisds, and otherwise the sds it writes, which names no
// type. src/plain.h renames nothing.
//
// A rename reaches only the files that include the header, so the readers'
// `#include "compat.h"` names the member. The text that does not match has one
// more line, so the edit between the two moves compat.h's file node (its end
// line) and selects the readers' includes, whose edges into it the keyed route
// then carries: a same-line-count edit of an included header falls back
// `unselected-incident-edge` before b2's D3 (diagnostic Jobs c2l3-c2rltext2-diag1
// and -diag2).
const readers = [0, 1, 2, 3].map(k => `src/c${k}.c`);

const cRenames: ClassCase = {
  language: 'C (macro renames)',
  classId: 'c-rename-headers',
  sites: ['renameIndex'],
  disabledPasses: [],
  fixed: {
    'src/types.h': 'typedef char *hisds;\n',
    'src/plain.h': 'struct plain { int p; };\n',
    ...Object.fromEntries(readers.map((file, k) => [file, `#include "types.h"\n#include "compat.h"\nstruct C${k} { sds v; };\n`])),
  },
  readers,
  plain: 'src/plain.h',
  member: 'src/compat.h',
  matching: '#define sds hisds\n',
  notMatching: '/* no rename */\n\n',
  outside: 'src/compat.txt',
  memberIncluded: 'the readers include src/compat.h: a rename reaches only the files that include the header',
};

describeContentClass(cRenames);
describeResolverFileListClass(cRenames);
