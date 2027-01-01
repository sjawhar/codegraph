/**
 * INFRA-6812 R9 PR c2, ruling 214 item 6 on ruling 199's path-only content classes: a resolver
 * reader whose answer depends only on which paths are indexed reads the members of a class that has
 * extensions and no text test, and posts ('content-class', id) instead of ('source-order', ''), which
 * every added or deleted file touches.
 *
 * Selection: a class the path alone decides changes exactly when a path enters or leaves the indexed
 * set. A path that leaves touches each class it was in, as a path that enters does, since the readers
 * read no member's source; an edit in place touches none of them.
 *
 * For each converted reader:
 * - keyed syncs that add, and that delete, 4, 16 and 64 unrelated files select no posting of it;
 * - a keyed sync that adds, and one that deletes, a member its answer depends on selects every reader
 *   and publishes a fresh index's graph, which the change moves;
 * - without the ('content-class', id) postings, the member add leaves the published graph stale,
 *   where the member's own nodes do not also reach the readers.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as contentClassStage from '../src/shared/content-class-stage';
import * as selection from '../src/shared/replay-dependency-selection';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { expectKeyedTargetParity, runMemoCase, type MemoCase, type MemoCaseOptions, type MemoRun } from './shared-memo-fixture';

afterEach(() => {
  vi.restoreAllMocks();
});

const SIZES = [4, 16, 64] as const;

/** Every selection a sync made: what changed, as posting addresses. */
function captureSelections(): Array<readonly (readonly [string, string])[]> {
  const lookups: Array<readonly (readonly [string, string])[]> = [];
  const seek = selection.seekChangedReferenceDependencies;
  vi.spyOn(selection, 'seekChangedReferenceDependencies').mockImplementation((...args) => {
    const result = seek(...args);
    if (result) lookups.push(result.changedLookups as readonly (readonly [string, string])[]);
    return result;
  });
  return lookups;
}

const changedOf = (lookups: Array<readonly (readonly [string, string])[]>) =>
  new Set(lookups.flat().map(([kind, key]) => `${kind}\0${key}`));

const keyed = (run: MemoRun) => run.routes.length > 0 && run.routes.every(route => route.route === 'keyed' && route.reason === undefined);

/** Rows of the target oracle the parent lacks, and the other way round: what the change moves. */
function moved(run: MemoRun): { added: string[]; removed: string[] } {
  const parent = new Set([...run.parent.edges, ...run.parent.refs]);
  const target = new Set([...run.target.edges, ...run.target.refs]);
  return { added: [...target].filter(row => !parent.has(row)), removed: [...parent].filter(row => !target.has(row)) };
}

// ---- Selection: a path-only class and a path that enters, leaves or stays --------------------------

/** The classes the base lists each path under (its member rows), read as the base build seals them. */
function captureBaseClasses(): Map<string, string[]> {
  const classes = new Map<string, string[]>();
  const seal = contentClassStage.sealBaseContentClasses;
  vi.spyOn(contentClassStage, 'sealBaseContentClasses').mockImplementation((db, classesOf) => {
    const sealed = seal(db, classesOf);
    const rows = db.prepare(`SELECT class, path FROM ${contentClassStage.BASE_CONTENT_CLASS_MEMBERS} ORDER BY class, path`)
      .all() as Array<{ class: string; path: string }>;
    for (const row of rows) classes.set(row.path, [...(classes.get(row.path) ?? []), row.class]);
    return sealed;
  });
  return classes;
}

// Files whose class the path decides: a Jest manual mock and a declaration file. Their text is in no
// class that reads text, so every class the base lists them under is one the path alone decides.
const pathMembers: Record<string, { text: string; edited: string; renamed: string }> = {
  '__mocks__/api.ts': { text: 'export const api = 1;\n', edited: 'export const api = 2;\n', renamed: 'mocks/api.ts' },
  'types/env.d.ts': { text: 'declare const env: string;\n', edited: 'declare const env: number;\n', renamed: 'types/env.ts' },
};

const leaving: Array<[string, string, MemoCase['change']]> = Object.entries(pathMembers).flatMap(([file, m]) => [
  [`${file} deleted`, file, { [file]: null }],
  [`${file} renamed out`, file, { [file]: null, [m.renamed]: m.text }],
  [`${file} ignored`, file, { '.gitignore': `${file}\n` }],
]);

describe.runIf(process.platform === 'linux')('a path-only content class changes only when a path enters or leaves', () => {
  test.each(leaving)('%s: every class of the path is touched', async (name, file, change) => {
    const classes = captureBaseClasses();
    const lookups = captureSelections();
    const run = await runMemoCase({ before: { [file]: pathMembers[file]!.text }, change });
    const changed = changedOf(lookups);
    const listed = classes.get(file) ?? [];
    console.log(JSON.stringify({ check: 'path-class-leave', case: name, routes: run.routes, listed,
      touched: [...changed].filter(key => key.startsWith('content-class\0')).map(key => key.slice('content-class\0'.length)) }));
    expect(listed.length, `the base lists ${file} under a class`).toBeGreaterThan(0);
    expect(listed.filter(id => !changed.has(`content-class\0${id}`)), 'classes the base lists the leaving path under that the sync did not touch')
      .toEqual([]);
    expect(keyed(run), `the sync took the keyed route: ${JSON.stringify(run.routes)}`).toBe(true);
    expect(run.synced.edges, 'published edges against a fresh index of the target').toEqual(run.target.edges);
    expect(run.synced.refs, 'published references against a fresh index of the target').toEqual(run.target.refs);
  }, 300_000);

  test.each(Object.keys(pathMembers))('%s edited in place: no class of the path is touched', async file => {
    const classes = captureBaseClasses();
    const lookups = captureSelections();
    const run = await runMemoCase({ before: { [file]: pathMembers[file]!.text }, change: { [file]: pathMembers[file]!.edited } });
    const changed = changedOf(lookups);
    const listed = classes.get(file) ?? [];
    console.log(JSON.stringify({ check: 'path-class-edit', file, routes: run.routes, listed,
      touched: [...changed].filter(key => key.startsWith('content-class\0')).map(key => key.slice('content-class\0'.length)) }));
    expect(listed.length, `the base lists ${file} under a class`).toBeGreaterThan(0);
    expect(keyed(run), `the sync took the keyed route: ${JSON.stringify(run.routes)}`).toBe(true);
    expect(changed.size, 'the keyed sync selected').toBeGreaterThan(0);
    expect(listed.filter(id => changed.has(`content-class\0${id}`)), 'classes of the path an edit in place touched').toEqual([]);
    expect(run.synced.edges, 'published edges against a fresh index of the target').toEqual(run.target.edges);
    expect(run.synced.refs, 'published references against a fresh index of the target').toEqual(run.target.refs);
  }, 300_000);
});

// ---- Readers ---------------------------------------------------------------------------------------

interface ReaderCase {
  /** Files committed in the parent. */
  before: Record<string, string>;
  /** The readers: the files their references are in, and a test of the references' names. */
  readers: { files: readonly string[]; name: RegExp };
  /** Unrelated file i: its path and text. No reader's answer depends on it. */
  unrelated: (i: number) => readonly [string, string];
  /** A class member the readers' answer depends on: the add case adds it, the delete case deletes it. */
  member: readonly [string, string];
  options?: MemoCaseOptions;
  /** False when the member's own nodes also reach the readers, so no posting of the class alone carries the add. */
  control?: false;
}

// A PHP function file: a Go file outside a module moves the post-extract scope, which takes the keyed route away.
const phpFile = (i: number) => [`grown/u${i}.php`, `<?php\nfunction grown_u${i}() {}\n`] as const;
const vbproj = (root: string) => `<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <RootNamespace>${root}</RootNamespace>\n  </PropertyGroup>\n</Project>\n`;

const vueBefore = {
  'package.json': '{"name":"app","dependencies":{"vue":"^3.4.0"}}\n',
  'components/Button.vue': '<template>\n  <button>ok</button>\n</template>\n',
  'src/main.ts': 'export function main() {\n  return Button();\n}\n',
};

// The keyed route refuses Vue's and Pinia's passes as unproved.
const vueOptions: MemoCaseOptions = { disabledPasses: ['vueEdges', 'piniaEdges'] };

const cases: Record<string, ReaderCase> = {
  // name-matcher csharpFileBasenames: a .cs file named after an extension call's receiver type
  // (lib/Mailer.cs) stops the match of `m.Shout()` to Ext's `Shout(this Mailer m)`.
  'C# file names': {
    before: {
      'b_first.cs': 'public class First\n{\n  public void F(Mailer m)\n  {\n    m.Shout();\n  }\n}\n',
      'c_second.cs': 'public class Second\n{\n  public void G(Mailer m)\n  {\n    m.Shout();\n  }\n}\n',
      'lib/Decoy.cs': 'public class Decoy\n{\n  public void Shout()\n  {\n  }\n}\n',
      'lib/Ext.cs': 'public static class Ext\n{\n  public static void Shout(this Mailer m)\n  {\n  }\n}\n',
    },
    readers: { files: ['b_first.cs', 'c_second.cs'], name: /Shout/ },
    unrelated: phpFile,
    member: ['lib/Mailer.cs', 'public class Unrelated\n{\n}\n'],
    options: { disabledPasses: ['mediatrEdges'] },
  },
  // import-resolver luaBasenameIndex: `require("helper")` finds helper.lua by its name.
  'Lua file names': {
    before: {
      'util.lua': 'local U = {}\nreturn U\n',
      'a.lua': 'local u = require("util")\nreturn u\n',
      'b.lua': 'local h = require("helper")\nreturn h\n',
    },
    readers: { files: ['b.lua'], name: /helper/ },
    unrelated: phpFile,
    member: ['helper.lua', 'local H = {}\nreturn H\n'],
  },
  // vue resolveComponent: `Button()` is the component of the one Button.vue, and a second one outside
  // the caller's folder makes the name ambiguous. Its component node is named Button too, which the
  // call reads by name, so the add selects the call without the class: no control. A Button.vue with
  // no node (over the size limit) does not move this graph: the name matcher answers the call too.
  'Vue component files': {
    before: vueBefore,
    readers: { files: ['src/main.ts'], name: /^Button$/ },
    unrelated: phpFile,
    member: ['legacy/Button.vue', '<template>\n  <div></div>\n</template>\n'],
    options: vueOptions,
    control: false,
  },
  // codeigniter filesByController: the route admin/users/list reaches Admin::users until a controller
  // file at admin/Users.php answers for admin/users.
  'CodeIgniter controllers': {
    before: {
      'system/core/CodeIgniter.php': '<?php\n',
      'application/config/routes.php': "<?php\n$route['admin/users/list'] = 'admin/users/list';\n",
      'application/controllers/Admin.php': '<?php\nclass Admin extends CI_Controller {\n  public function users() {}\n}\n',
    },
    readers: { files: ['application/config/routes.php'], name: /^ci:route:/ },
    unrelated: i => [`application/helpers/h${i}_helper.php`, `<?php\nfunction h${i}() {}\n`],
    member: ['application/controllers/admin/Users.php', '<?php\nclass Users extends CI_Controller {\n  public function index() {}\n}\n'],
  },
  // pascal-scope unitFileNamed's unitsByName: a .pas file with no unit header is the unit its name
  // names, and app/u.pas is nearer app/a.pas than lib/u.pas. The bare call `Foo()` links only to what
  // the units in its scope declare (gatePascalCall), and app/u.pas declares nothing.
  'Pascal unit files': {
    before: {
      'lib/u.pas': 'unit u;\n\ninterface\n\nprocedure Foo;\n\nimplementation\n\nprocedure Foo;\nbegin\nend;\n\nend.\n',
      'app/a.pas': 'unit a;\n\ninterface\n\nuses u;\n\nprocedure Bar;\n\nimplementation\n\nprocedure Bar;\nbegin\n  Foo();\nend;\n\nend.\n',
    },
    readers: { files: ['app/a.pas'], name: /^Foo$/ },
    unrelated: phpFile,
    member: ['app/u.pas', '{ No unit header. }\n'],
  },
  // dart-libraries packagesNamed: the packages that hold a .dart file. r2's first .dart file makes a
  // second package named repo, and `package:repo/x.dart` ambiguous.
  'Dart packages': {
    before: {
      'app/pubspec.yaml': 'name: app\n',
      'app/lib/c.dart': "import 'package:repo/x.dart';\n\nvoid c() {\n  foo();\n}\n",
      'r1/pubspec.yaml': 'name: repo\n',
      'r1/lib/x.dart': 'void foo() {}\n',
      'r2/pubspec.yaml': 'name: repo\n',
    },
    readers: { files: ['app/lib/c.dart'], name: /^package:repo\/x\.dart$/ },
    unrelated: phpFile,
    member: ['r2/lib/zed.dart', 'void zed() {}\n'],
    // The keyed route refuses Flutter's pass as unproved (shared-memo-deps-c2-dart.test.ts).
    options: { disabledPasses: ['flutterEdges'] },
  },
  // vbnet-receivers knownNamespaces: the root namespace of each project that holds a .vb file. The
  // App.Tools project's first .vb file makes App.Tools a namespace, and `Tools` in App's code names it:
  // `Tools.Helper` reads App.Tools's Helper, which there is none of.
  'VB.NET root namespaces': {
    before: {
      'tools/Tools.vbproj': vbproj('Tools'),
      'tools/Helper.vb': 'Public Class Helper\n    Public Shared Sub Run()\n    End Sub\nEnd Class\n',
      'app/App.vbproj': vbproj('App'),
      'app/Main.vb': 'Public Class Main\n    Public Sub Go()\n        Tools.Helper.Run()\n    End Sub\nEnd Class\n',
      'apptools/AppTools.vbproj': vbproj('App.Tools'),
    },
    readers: { files: ['app/Main.vb'], name: /^Tools\.Helper$/ },
    unrelated: phpFile,
    member: ['apptools/Empty.vb', "' No code.\n"],
  },
};

/** The readers' base postings that the sync's changed lookups select, ('scope','project') aside, each with its reference. */
function selectedPostings(run: MemoRun, readers: ReaderCase['readers'], changed: ReadonlySet<string>): string[] {
  expect(run.base?.unreadable, 'the base postings were read').toBeUndefined();
  const root = run.base?.sourceRoot;
  const references = (run.base?.references ?? []).filter(reference => readers.files.includes(reference.file) && readers.name.test(reference.referenceName));
  expect([...new Set(references.map(reference => reference.file))].sort(), 'the base holds a reader reference in each reader file')
    .toEqual([...readers.files].sort());
  return references.flatMap(reference => reference.postings
    .map(posting => ({ ...posting, key: root && posting.key.startsWith(`${root}/`) ? posting.key.slice(root.length + 1) : posting.key }))
    .filter(posting => !(posting.kind === 'scope' && posting.key === 'project') && changed.has(`${posting.kind}\0${posting.key}`))
    .map(posting => `${reference.file}:${reference.line}:${reference.column} ${reference.referenceName} <- ${posting.kind} ${posting.key}`));
}

/** One keyed sync of `spec`: the readers' selected postings, with the route and published parity checked. */
async function syncSelecting(c: ReaderCase, spec: MemoCase, what: string): Promise<{ run: MemoRun; selected: string[] }> {
  const lookups = captureSelections();
  try {
    const run = await runMemoCase(spec, c.options);
    expect(keyed(run), `${what}: the sync took the keyed route: ${JSON.stringify(run.routes)}`).toBe(true);
    const changed = changedOf(lookups);
    expect(changed.size, `${what}: the keyed sync selected`).toBeGreaterThan(0);
    const selected = selectedPostings(run, c.readers, changed);
    expect(run.synced.edges, `${what}: published edges against a fresh index of the target`).toEqual(run.target.edges);
    expect(run.synced.refs, `${what}: published references against a fresh index of the target`).toEqual(run.target.refs);
    return { run, selected };
  } finally {
    vi.restoreAllMocks();
  }
}

const none = Object.fromEntries(SIZES.map(size => [size, []]));

describe.runIf(process.platform === 'linux')('a path-only class reader is not selected by unrelated files', () => {
  test.each(Object.keys(cases))('%s: 4/16/64 unrelated adds and deletes', async name => {
    const c = cases[name]!;
    const selectedAt: Record<'add' | 'delete', Record<number, string[]>> = { add: {}, delete: {} };
    for (const size of SIZES) {
      const unrelated = Object.fromEntries(Array.from({ length: size }, (_, i) => c.unrelated(i)));
      const gone = Object.fromEntries(Object.keys(unrelated).map(file => [file, null]));
      selectedAt.add[size] = (await syncSelecting(c, { before: c.before, change: unrelated }, `add ${size}`)).selected;
      selectedAt.delete[size] = (await syncSelecting(c, { before: { ...c.before, ...unrelated }, change: gone }, `delete ${size}`)).selected;
    }
    console.log(JSON.stringify({ check: 'path-class-growth', case: name, selectedAt }));
    expect(selectedAt, 'the readers\' postings that the unrelated files select, by sync and number of files').toEqual({ add: none, delete: none });
  }, 900_000);
});

describe.runIf(process.platform === 'linux')('a path-only class reader is selected by a member it depends on', () => {
  test.each(Object.keys(cases))('%s: a member added', async name => {
    const c = cases[name]!;
    const [file, text] = c.member;
    const { run, selected } = await syncSelecting(c, { before: c.before, change: { [file]: text } }, 'member added');
    console.log(JSON.stringify({ check: 'path-class-member-added', case: name, selected, moved: moved(run) }));
    expect(c.readers.files.filter(reader => selected.some(row => row.startsWith(`${reader}:`))), 'reader files the added member selects').toEqual([...c.readers.files]);
    expectKeyedTargetParity(run);
  }, 300_000);

  test.each(Object.keys(cases))('%s: a member deleted', async name => {
    const c = cases[name]!;
    const [file, text] = c.member;
    const { run, selected } = await syncSelecting(c, { before: { ...c.before, [file]: text }, change: { [file]: null } }, 'member deleted');
    console.log(JSON.stringify({ check: 'path-class-member-deleted', case: name, selected, moved: moved(run) }));
    expect(c.readers.files.filter(reader => selected.some(row => row.startsWith(`${reader}:`))), 'reader files the deleted member selects').toEqual([...c.readers.files]);
    expectKeyedTargetParity(run);
  }, 300_000);

  // ('scope','project') is dropped too: it selects every reader for every change.
  test.each(Object.keys(cases).filter(name => cases[name]!.control !== false))('%s: control, no content-class posting', async name => {
    const c = cases[name]!;
    const read = ResolutionDependencyCapture.prototype.read;
    vi.spyOn(ResolutionDependencyCapture.prototype, 'read').mockImplementation(function (this: ResolutionDependencyCapture, kind, key, empty) {
      if (kind === 'content-class' || (kind === 'scope' && key === 'project')) return;
      return read.call(this, kind, key, empty);
    });
    const lookups = captureSelections();
    const [file, text] = c.member;
    const run = await runMemoCase({ before: c.before, change: { [file]: text } }, c.options);
    expect(keyed(run), `the sync took the keyed route: ${JSON.stringify(run.routes)}`).toBe(true);
    const changed = changedOf(lookups);
    const selecting = (run.base?.references ?? []).filter(reference => c.readers.files.includes(reference.file) && c.readers.name.test(reference.referenceName))
      .flatMap(reference => reference.postings.filter(posting => changed.has(`${posting.kind}\0${posting.key}`))
        .map(posting => `${reference.file}:${reference.line}:${reference.column} ${reference.referenceName} <- ${posting.kind} ${posting.key}`));
    console.log(JSON.stringify({ check: 'path-class-control', case: name, selecting }));
    expect(() => expectKeyedTargetParity(run),
      `parity without the content-class postings (reader postings the add selected: ${JSON.stringify(selecting)})`).toThrow();
  }, 300_000);
});
