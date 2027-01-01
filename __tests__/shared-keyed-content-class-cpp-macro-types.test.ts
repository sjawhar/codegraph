import { describeContentClass, type ClassCase } from './shared-keyed-content-class-fixture';
import { describeResolverFileListClass } from './shared-keyed-resolver-file-lists';

// CPP_MACRO_TYPE_NAMES (name-matcher.ts cppMacroTypeNames; ruling 214 item 6):
// the type names each of the project's macros declares where it is expanded,
// from the headers whose `#define` body says using, typedef or template. m.hpp's
// DECL_THING declares `thing` as Thing, so each background reader's
// `thing::go()` reaches Thing::go; with DECL_THING's body empty, `thing` names
// no type. plain.hpp defines nothing.
const readers = [0, 1, 2, 3].map(k => `src/c${k}.cpp`);

const cppMacroTypes: ClassCase = {
  language: 'C++ (macro type names)',
  classId: 'cpp-macro-type-names',
  sites: ['cppMacroTypeNamesRead'],
  // The C++ synthesis passes have no scoped planner (shared-memo-deps-c.test.ts), and
  // Thing::go, a C++ method, gates rnXPlatEdges on: the keyed route refuses it as unproved
  // (red Job c2l3-c2rltext-red1; shared-d4-typed-keys.test.ts cppPasses).
  disabledPasses: ['cppEdges', 'cppTemplateEdges', 'rnXPlatEdges'],
  fixed: {
    't.hpp': 'struct Thing {\n  void go() {}\n};\n',
    'plain.hpp': 'struct Plain {\n  int p;\n};\n',
    ...Object.fromEntries(readers.map((file, k) => [file, `void f${k}() {\n  DECL_THING;\n  thing::go();\n}\n`])),
  },
  readers,
  plain: 'plain.hpp',
  member: 'm.hpp',
  matching: '#define DECL_THING using thing = Thing;\n',
  notMatching: '#define DECL_THING\n',
  outside: 'm.txt',
};

describeContentClass(cppMacroTypes);
describeResolverFileListClass(cppMacroTypes);
