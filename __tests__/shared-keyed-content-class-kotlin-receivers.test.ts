import { describeContentClass, type ClassCase } from './shared-keyed-content-class-fixture';
import { describeResolverFileListClass } from './shared-keyed-resolver-file-lists';

// KOTLIN_RECEIVER_TYPES (name-matcher.ts kotlinReceiverTypes; ruling 214 item 6):
// every type a Kotlin function type in the project takes as its receiver, from
// the .kt and .kts files that write one (comments aside). z_lambdas.kt's
// `Module.() -> Unit` makes Module a receiver, so each background reader's bare
// `setup()` reaches Module's; with `val block = 1`, no file names a receiver
// and the call reaches nothing. plain.kt writes no receiver.
const readers = [0, 1, 2, 3].map(k => `src/c${k}.kt`);

const kotlinReceivers: ClassCase = {
  language: 'Kotlin (receiver types)',
  classId: 'kotlin-receiver-types',
  sites: ['kotlinReceiverTypesUncached'],
  // The keyed route refuses these passes, gated on by Kotlin, as unproved (shared-memo-deps-a1.test.ts).
  disabledPasses: ['closureCollEdges', 'kotlinExpectActual', 'rnEventEdgesList', 'rnXPlatEdges'],
  fixed: {
    'Module.kt': 'class Module {\n    fun setup() {}\n}\n',
    'plain.kt': 'fun plain() {\n    val x = 1\n}\n',
    ...Object.fromEntries(readers.map((file, k) => [file, `fun c${k}() {\n    setup()\n}\n`])),
  },
  readers,
  plain: 'plain.kt',
  member: 'z_lambdas.kt',
  matching: 'fun holder() {\n    val block: Module.() -> Unit = {}\n}\n',
  notMatching: 'fun holder() {\n    val block = 1\n}\n',
  outside: 'z_lambdas.txt',
};

describeContentClass(kotlinReceivers);
describeResolverFileListClass(kotlinReceivers);
