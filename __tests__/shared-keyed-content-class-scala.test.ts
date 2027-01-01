import { describeContentClass } from './shared-keyed-content-class-fixture';

// SCALA_PACKAGE_OBJECTS (name-matcher scalaPackageObjects): every `package
// object X extends Y` in the project, comments included. Each background
// reader in package util calls helper(), which Owner declares and a package
// object util extends Owner brings into scope.
const reader = (k: number) => `package util\n\nclass B${k} {\n  def run(): Unit = helper()\n}\n`;
const readers = [0, 1, 2, 3].map(k => `bg/B${k}.scala`);

describeContentClass({
  language: 'Scala',
  classId: 'scala-package-objects',
  sites: ['scalaPackageObjects'],
  disabledPasses: [],
  fixed: {
    'Owner.scala': 'class Owner {\n  def helper(): Unit = ()\n}\n',
    'Plain.scala': 'object Plain {\n}\n',
    ...Object.fromEntries(readers.map((file, k) => [file, reader(k)])),
  },
  readers,
  plain: 'Plain.scala',
  member: 'Notes.scala',
  matching: 'object Notes {\n}\n// package object util extends Owner\n',
  notMatching: 'object Notes {\n}\n// a note about package util only\n',
  outside: 'Notes.txt',
});
