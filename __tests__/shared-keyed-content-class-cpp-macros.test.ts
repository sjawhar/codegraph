import { describeContentClass } from './shared-keyed-content-class-fixture';

// CPP_NS_MACROS (cpp-namespaces.ts cppNamespaceMacros; c1 review M1): the
// project's namespace-opening and closing macros, from every header that
// defines one. buf.h opens its namespace with NS_BEGIN; the first header in
// path order that defines NS_BEGIN names it. a_ns.h (before gns.h) defines it
// as `namespace fmt {`, so buffer is fmt::detail::buffer and each background
// reader's base resolves; without it, gns.h's `namespace gmt {` stands and
// fmt::detail::buffer names nothing.
const readers = [0, 1, 2, 3].map(k => `src/c${k}.cpp`);

describeContentClass({
  language: 'C++ (namespace macros)',
  classId: 'cpp-namespace-macros',
  sites: ['cppNamespaceMacros'],
  // The C++ synthesis passes have no scoped planner (shared-memo-deps-c.test.ts).
  disabledPasses: ['cppEdges', 'cppTemplateEdges'],
  fixed: {
    'gns.h': '#define NS_BEGIN namespace gmt {\n#define NS_END }\n',
    'buf.h': 'NS_BEGIN\nnamespace detail { class buffer {}; }\nNS_END\n',
    'plain.h': 'namespace plain { int p(); }\n',
    ...Object.fromEntries(readers.map((file, k) => [file, `#include "../buf.h"\nclass C${k} : public fmt::detail::buffer {};\n`])),
  },
  readers,
  plain: 'plain.h',
  member: 'a_ns.h',
  matching: '#define NS_BEGIN namespace fmt {\n',
  notMatching: '/* NS_BEGIN opens fmt */\n',
  outside: 'a_ns.txt',
  fixedMembers: ['gns.h'],
});
