import { describeContentClass } from './shared-keyed-content-class-fixture';

// CPP_NS_ALIASES (cpp-namespaces.ts cppNamespaceAliases; c1 review M1): the
// project's `namespace al = other;` declarations, from every C and C++ file
// that writes one. Each background reader derives from al::buffer; with the
// alias, al::buffer is other::buffer. The readers and the plain file are .cpp
// files, which the namespace macro scan (headers only) does not read.
const readers = [0, 1, 2, 3].map(k => `src/c${k}.cpp`);

describeContentClass({
  language: 'C++ (namespace aliases)',
  classId: 'cpp-namespace-aliases',
  sites: ['cppNamespaceAliases'],
  // The C++ synthesis passes have no scoped planner (shared-memo-deps-c.test.ts).
  disabledPasses: ['cppEdges', 'cppTemplateEdges'],
  fixed: {
    'lib.h': 'namespace lib { class buffer {}; }\n',
    'other.h': 'namespace other { class buffer {}; }\n',
    'plain.cpp': 'int plain() { return 0; }\n',
    ...Object.fromEntries(readers.map((file, k) => [file, `#include "../lib.h"\n#include "../other.h"\nclass C${k} : public al::buffer {};\n`])),
  },
  readers,
  plain: 'plain.cpp',
  member: 'alias.h',
  matching: 'namespace al = other;\n',
  notMatching: '/* al names other */\n',
  outside: 'alias.txt',
});
