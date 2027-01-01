import { describe, expect, test } from 'vitest';
import { expectKeyedTargetParity, runMemoCase, type MemoCase, type MemoRun } from './shared-memo-fixture';

// R9 repair plan D4 (PR c2). A reference the first pass cannot settle waits for
// a deferred pass of resolution/index.ts: the conformance pass
// (resolveChainedCallsViaConformance) for a chain call whose method may live on
// a supertype, the this-member pass (resolveDeferredThisMemberRefs) for
// `this.member` passed as a value. Each case below has readers in one of them
// and an edit that changes their answer. What the pass reads is posted under
// typed keys, so the keyed patch must select the readers with no
// ('scope','project') and no ('scope','deferred').

// Conformance pass: `Factory.make().method()` is deferred when the factory's
// type has no such method in the first pass. Two readers in two files, so one
// fills what the pass memoizes and the other hits it. A same-named method on an
// unrelated type passes the resolver's name pre-filter and must never be
// chosen. The edit gives the factory's supertype the method in the supertype's
// own file.
const goChain: MemoCase = {
  before: {
    'go.mod': 'module example.com/m\n\ngo 1.22\n',
    'p/a_first.go': 'package p\n\nfunc first() {\n\tNewBig().Run()\n}\n',
    'p/b_second.go': 'package p\n\nfunc second() {\n\tNewBig().Run()\n}\n',
    'p/big.go': 'package p\n\ntype Big struct {\n\tOther\n}\n\nfunc NewBig() *Big { return &Big{} }\n',
    'p/other.go': 'package p\n\ntype Other struct{}\n',
    'q/decoy.go': 'package q\n\ntype Decoy struct{}\n\nfunc (Decoy) Run() {}\n',
  },
  change: { 'p/other.go': 'package p\n\ntype Other struct{}\n\nfunc (Other) Run() {}\n' },
};

const csharpReader = (name: string) =>
  `using Shapes;\n\nnamespace App {\n  public class ${name} {\n    public void Go() { Factory.Make().Draw(); }\n  }\n}\n`;
const csharpChain: MemoCase = {
  before: {
    'Shapes/Factory.cs': 'namespace Shapes {\n  public static class Factory {\n    public static Shape Make() { return new Shape(); }\n  }\n}\n',
    'Shapes/Shape.cs': 'namespace Shapes {\n  public class Shape : BaseShape {}\n}\n',
    'Shapes/BaseShape.cs': 'namespace Shapes {\n  public class BaseShape {}\n}\n',
    'App/First.cs': csharpReader('First'),
    'App/Second.cs': csharpReader('Second'),
    'Other/Decoy.cs': 'namespace Other {\n  public class Decoy {\n    public void Draw() {}\n  }\n}\n',
  },
  change: { 'Shapes/BaseShape.cs': 'namespace Shapes {\n  public class BaseShape {\n    public void Draw() {}\n  }\n}\n' },
};

const swiftChain: MemoCase = {
  before: {
    'Sources/Card.swift': 'class Card: Base {\n  static func make() -> Card { return Card() }\n}\n',
    'Sources/Base.swift': 'class Base {}\n',
    'Sources/First.swift': 'func first() {\n  Card.make().glow()\n}\n',
    'Sources/Second.swift': 'func second() {\n  Card.make().glow()\n}\n',
    'Sources/Decoy.swift': 'class Decoy {\n  func glow() {}\n}\n',
  },
  change: { 'Sources/Base.swift': 'class Base {\n  func glow() {}\n}\n' },
};

// Swift's source-only conformance (swift-type-visibility.ts
// swiftExtendedConformances): Card conforms to View, which the project only
// extends, so no edge records the conformance; the conformance pass reads it
// from Card's declaration. The edit adds the method to the extension.
const swiftExtended: MemoCase = {
  before: {
    'Sources/Card.swift': 'class Card: View {\n  static func make() -> Card { return Card() }\n}\n',
    'Sources/ViewExtras.swift': 'extension View {\n  func shine() {}\n}\n',
    'Sources/First.swift': 'func first() {\n  Card.make().glow()\n}\n',
    'Sources/Second.swift': 'func second() {\n  Card.make().glow()\n}\n',
    'Sources/Decoy.swift': 'class Decoy {\n  func glow() {}\n}\n',
  },
  change: { 'Sources/ViewExtras.swift': 'extension View {\n  func shine() {}\n  func glow() {}\n}\n' },
};

const dartReader = (name: string) => `import 'card.dart';\n\nvoid ${name}() {\n  Card.make().glow();\n}\n`;
const dartChain: MemoCase = {
  before: {
    'pubspec.yaml': 'name: app\n',
    'lib/card.dart': "import 'base.dart';\n\nclass Card extends Base {\n  static Card make() => Card();\n}\n",
    'lib/base.dart': 'class Base {}\n',
    'lib/first.dart': dartReader('first'),
    'lib/second.dart': dartReader('second'),
    'lib/decoy.dart': 'class Decoy {\n  void glow() {}\n}\n',
  },
  change: { 'lib/base.dart': 'class Base {\n  void glow() {}\n}\n' },
};

// This-member pass: a Go receiver named `this` passes `this.Handle` as a
// value. Handle is no method of Server, so the reference waits for the pass,
// which walks Server's embedded Base and reads Base's members by its contains
// edges. Go declares a method apart from its type, so a member can be in
// another file of the package than its type. The first edit moves Handle into
// Base's own file; the next two add Handle to, and drop it from, the file that
// holds Base's other method, and leave Base's own file as it is.
const goModule = 'module example.com/m\n\ngo 1.22\n';
const goServer = 'package p\n\ntype Server struct {\n\tBase\n}\n\nfunc register(f func()) {}\n\n' +
  'func (this *Server) Start() {\n\tregister(this.Handle)\n}\n';
const goBase = 'package p\n\ntype Base struct{}\n';
const goOther = 'package p\n\nfunc (b *Base) Other() {}\n';
const goOtherAndHandle = `${goOther}\nfunc (b *Base) Handle() {}\n`;
const goThisMember: MemoCase = {
  before: {
    'go.mod': goModule,
    'p/base.go': goBase,
    'p/base_handle.go': 'package p\n\nfunc (b *Base) Handle() {}\n',
    'p/server.go': goServer,
  },
  change: { 'p/base.go': `${goBase}\nfunc (b *Base) Handle() {}\n`, 'p/base_handle.go': null },
};
const goThisMemberAdded: MemoCase = {
  before: { 'go.mod': goModule, 'p/base.go': goBase, 'p/base_more.go': goOther, 'p/server.go': goServer },
  change: { 'p/base_more.go': goOtherAndHandle },
};
const goThisMemberDropped: MemoCase = {
  before: { 'go.mod': goModule, 'p/base.go': goBase, 'p/base_more.go': goOtherAndHandle, 'p/server.go': goServer },
  change: { 'p/base_more.go': goOther },
};

// TypeScript readers of both passes: `register(this.handle)` (a function_ref)
// and `new Sub().draw()` (a call), whose member the supertype gains in its own
// file. A same-named method on an unrelated class passes the name pre-filter.
const tsThisMember: MemoCase = {
  before: {
    'src/base.ts': 'export class Base {}\n',
    'src/listener.ts': "import { Base } from './base';\nfunction register(cb: () => void): void {}\n" +
      'export class Listener extends Base { run(): void { register(this.handle); } }\n',
    'src/noise.ts': 'export class Noise { handle(): void {} }\n',
  },
  change: { 'src/base.ts': 'export class Base { handle(): void {} }\n' },
};
const tsNewReceiver: MemoCase = {
  before: {
    'src/base.ts': 'export class Base {}\n',
    'src/sub.ts': "import { Base } from './base';\nexport class Sub extends Base {}\n",
    'src/reader.ts': "import { Sub } from './sub';\nexport function cold() { new Sub().draw(); }\n" +
      'export function warm() { new Sub().draw(); }\n',
    'src/decoy.ts': 'export class Decoy { draw(): void {} }\n',
  },
  change: { 'src/base.ts': 'export class Base { draw(): void {} }\n' },
};

/**
 * A C#, Dart or Swift project never takes the keyed patch: the synthesis pass
 * its language gates on (mediatrEdges, flutterEdges; rnEventEdgesList for a
 * Swift file, since closureCollEdges is a partitioner: C3PartG3, Job c3-g3-rega)
 * has no scoped provider, so the replay falls back
 * (replay-bundle-synthesis.ts, `unproved-synthesis-passes`). No keyed
 * selection reads what their conformance readers post. The published graph
 * still equals a fresh index of the target.
 */
function expectRefusedKeyedPatch(run: MemoRun, pass: RegExp): void {
  const evidence = JSON.stringify(run.routes);
  expect(run.routes.length, `sync replay runs ${evidence}`).toBeGreaterThan(0);
  for (const route of run.routes) {
    expect(route.route, `sync replay routes ${evidence}`).toBe('fallback');
    expect(route.reason ?? '', `sync replay routes ${evidence}`).toMatch(/^unproved-synthesis-passes: /);
    expect(route.reason ?? '', `sync replay routes ${evidence}`).toMatch(pass);
  }
  expect(run.parent, 'the fixture changes the fresh graph, so the parent oracle must differ').not.toEqual(run.target);
  expect(run.synced.edges, 'published edges against a fresh index of the target').toEqual(run.target.edges);
  expect(run.synced.refs, 'published references against a fresh index of the target').toEqual(run.target.refs);
}

describe.runIf(process.platform === 'linux')('D4: readers of the deferred passes are selected by typed keys', () => {
  test('conformance pass: Go chain call', async () => {
    expectKeyedTargetParity(await runMemoCase(goChain));
  }, 240_000);

  test.each([
    ['C#', csharpChain, /\bmediatrEdges\b/],
    ['Swift', swiftChain, /\brnEventEdgesList\b/],
    ['Swift source-only conformance', swiftExtended, /\brnEventEdgesList\b/],
    ['Dart', dartChain, /\bflutterEdges\b/],
  ] as const)('conformance pass: a %s project falls back from the keyed patch', async (_language, spec, pass) => {
    expectRefusedKeyedPatch(await runMemoCase(spec), pass);
  }, 240_000);

  test('conformance pass: TypeScript new-receiver call', async () => {
    expectKeyedTargetParity(await runMemoCase(tsNewReceiver));
  }, 240_000);

  test('this-member pass: TypeScript member the supertype gains', async () => {
    expectKeyedTargetParity(await runMemoCase(tsThisMember));
  }, 240_000);

  test('this-member pass: Go method moved into its receiver type file', async () => {
    expectKeyedTargetParity(await runMemoCase(goThisMember));
  }, 240_000);

  test('this-member pass after an earlier published edit', async () => {
    expectKeyedTargetParity(await runMemoCase(goThisMember, { established: true }));
  }, 240_000);

  test.each([
    ['added to', goThisMemberAdded],
    ['dropped from', goThisMemberDropped],
  ] as const)('this-member pass: Go method %s a file of its type other than the type file', async (_edit, spec) => {
    expectKeyedTargetParity(await runMemoCase(spec));
  }, 240_000);
});
