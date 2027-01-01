import { describeContentClass, type ClassCase } from './shared-keyed-content-class-fixture';
import { describeResolverFileListClass } from './shared-keyed-resolver-file-lists';

// dart-libraries.ts libraryFilesNamed (ruling 214 item 6): the files that
// declare `library <name>;`, by name, for a part that names its library by
// name. Each background reader is a part of app.named and calls the private
// `_seed` of lib/seed.dart, another part of app.named. While lib/named.dart
// declares `library app.named;` (and lists seed.dart as its part), both parts
// are in its library and the call reaches seed.dart's `_seed`; otherwise the
// parts' library is unknown and the private name reaches nothing. The
// member's texts differ only in the directive, so its edit moves no node: the
// readers see it through the class alone. lib/plain.dart declares no library.
const readers = [0, 1, 2, 3].map(k => `lib/part_${k}.dart`);

const dartLibraries: ClassCase = {
  language: 'Dart (library names)',
  classId: 'dart-named-libraries',
  sites: ['libraryFilesNamed'],
  // The keyed route refuses Flutter's pass as unproved (shared-memo-deps-c2-dart.test.ts).
  disabledPasses: ['flutterEdges'],
  fixed: {
    'lib/plain.dart': 'int plain() => 1;\n',
    'lib/seed.dart': 'part of app.named;\n\nint _seed() => 6;\n',
    ...Object.fromEntries(readers.map((file, k) => [file, `part of app.named;\n\nint usesSeed${k}() => _seed();\n`])),
  },
  readers,
  plain: 'lib/plain.dart',
  member: 'lib/named.dart',
  matching: "library app.named;\n\npart 'seed.dart';\n",
  notMatching: "// library app.named;\n\npart 'seed.dart';\n",
  outside: 'lib/named.txt',
};

describeContentClass(dartLibraries);
describeResolverFileListClass(dartLibraries);
