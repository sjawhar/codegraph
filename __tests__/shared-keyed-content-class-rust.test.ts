import { describeContentClass } from './shared-keyed-content-class-fixture';

// RUST_PATH_LOADS (name-matcher rustPathLoads) and RUST_FILES_BY_DIR
// (rustFilesIn): the files a `#[path]` mod loads, from every file that writes
// one, and the Rust files of a directory. src/zz_loader.rs loads src/bg0.rs by
// path, so bg0's `super` is zz_loader and its helper1 is
// src/zz_loader/impl_x.rs's; unclaimed, `super` is the crate root and
// helper1 is src/impl_x.rs's. Every background reader asks who loads it.
const reader = (k: number) => `pub fn bg${k}() {\n    use super::impl_x::helper1 as pick;\n    pick();\n}\n`;
const readers = [0, 1, 2, 3].map(k => `src/bg${k}.rs`);

describeContentClass({
  language: 'Rust',
  classId: 'rust-path-modules',
  sites: ['rustPathLoads', 'rustFilesIn'],
  // memo-a1-r5c: the route fell back with `unproved-synthesis-passes: tauriEdges`.
  disabledPasses: ['tauriEdges'],
  fixed: {
    'src/lib.rs': 'mod zz_loader;\nmod impl_x;\n',
    'src/impl_x.rs': 'pub fn helper1() {}\n',
    'src/zz_loader/impl_x.rs': 'pub fn helper1() {}\n',
    'src/plain.rs': 'pub fn plain() {}\n',
    ...Object.fromEntries(readers.map((file, k) => [file, reader(k)])),
  },
  readers,
  plain: 'src/plain.rs',
  member: 'src/zz_loader.rs',
  matching: '#[path = "bg0.rs"]\nmod first_mod;\n',
  notMatching: '#[allow(unused)]\nmod first_mod;\n',
  outside: 'src/zz_loader.txt',
});
