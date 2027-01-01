import { describe, expect, test } from 'vitest';
import {
  expectKeyedTargetParity, runMemoCase, type MemoCase, type MemoCaseOptions,
} from './shared-memo-fixture';

// R9 repair plan PR c2: a reader of a deferred pass is selected by what the
// deferred pass read, not only by what its first attempt read.
//
// `this.handle` passed as a value is first looked up on the enclosing class
// alone (resolveThisMemberFnRef). That attempt reads the class's own member
// by its qualified name and the member's spelling (the name pre-filter), and
// sends the reference to the this-member pass (resolveDeferredThisMemberRefs).
// Only the deferred pass walks the supertype chain: Listener's supertype Base,
// then Base's own supertypes and their members.
//
// Each edit changes Base's supertypes in Base's own file and nothing else:
// Base gains, or loses, a supertype that declares the member. The member's
// declaration and its file do not change, so no key of the first attempt is
// touched. Only the deferred pass's reads can select the reader, and the
// published graph must still equal a fresh index of the target.

const tsMid = 'export class Mid { handle(): void {} }\n';
// The import stays in both versions, so Base keeps its line (and node id) and
// only its supertype list changes.
const tsBase = "import { Mid } from './mid';\nexport class Base {}\n";
const tsBaseOnMid = "import { Mid } from './mid';\nexport class Base extends Mid {}\n";
const tsListener = "import { Base } from './base';\nfunction register(cb: () => void): void {}\n" +
  'export class Listener extends Base { run(): void { register(this.handle); } }\n';
const tsReader: ReaderEdge = { source: 'src/listener.ts:run', target: 'src/mid.ts:handle' };

const tsGains: MemoCase = {
  before: { 'src/mid.ts': tsMid, 'src/base.ts': tsBase, 'src/listener.ts': tsListener },
  change: { 'src/base.ts': tsBaseOnMid },
};
const tsLoses: MemoCase = {
  before: { 'src/mid.ts': tsMid, 'src/base.ts': tsBaseOnMid, 'src/listener.ts': tsListener },
  change: { 'src/base.ts': tsBase },
};

// Go: a receiver named `this` passes `this.Handle`; Server embeds Base, and
// the edit makes Base embed Mid, which declares Handle, or stops it.
const goModule = 'module example.com/m\n\ngo 1.22\n';
const goServer = 'package p\n\ntype Server struct {\n\tBase\n}\n\nfunc register(f func()) {}\n\n' +
  'func (this *Server) Start() {\n\tregister(this.Handle)\n}\n';
const goMid = 'package p\n\ntype Mid struct{}\n\nfunc (m *Mid) Handle() {}\n';
const goBase = 'package p\n\ntype Base struct{}\n';
const goBaseOnMid = 'package p\n\ntype Base struct {\n\tMid\n}\n';
const goReader: ReaderEdge = { source: 'p/server.go:Start', target: 'p/mid.go:Handle' };

const goGains: MemoCase = {
  before: { 'go.mod': goModule, 'p/mid.go': goMid, 'p/base.go': goBase, 'p/server.go': goServer },
  change: { 'p/base.go': goBaseOnMid },
};
const goLoses: MemoCase = {
  before: { 'go.mod': goModule, 'p/mid.go': goMid, 'p/base.go': goBaseOnMid, 'p/server.go': goServer },
  change: { 'p/base.go': goBase },
};

/** The `this.member` reference's edge, as the fixture names an edge row's ends (`file:name`). */
interface ReaderEdge {
  source: string;
  target: string;
}

/** Rows `a` holds more times than `b` does. */
function surplus(a: readonly string[], b: readonly string[]): string[] {
  const count = new Map<string, number>();
  for (const row of a) count.set(row, (count.get(row) ?? 0) + 1);
  for (const row of b) count.set(row, (count.get(row) ?? 0) - 1);
  return [...count].filter(([, n]) => n > 0).map(([row]) => row);
}

/**
 * The sync takes the keyed patch, the edit adds or drops the reader's own edge
 * in a fresh index, and the published graph equals a fresh index of the
 * target. A reader the sync did not select keeps its old answer: the published
 * graph lacks the edge a fresh index gains, or keeps the edge it drops.
 */
async function expectReaderSelected(spec: MemoCase, memberFile: string, reader: ReaderEdge,
  options: MemoCaseOptions = {}): Promise<void> {
  expect(Object.keys(spec.change), 'the edit leaves the member\'s file as it was').not.toContain(memberFile);
  const run = await runMemoCase(spec, options);
  const evidence = JSON.stringify(run.routes);
  expect(run.routes.length, `sync replay runs ${evidence}`).toBeGreaterThan(0);
  for (const route of run.routes) expect(route, `sync replay routes ${evidence}`).toEqual({ route: 'keyed', reason: undefined });
  const changed = { added: surplus(run.target.edges, run.parent.edges), dropped: surplus(run.parent.edges, run.target.edges) };
  const moved = [...changed.added, ...changed.dropped].filter(row => {
    const [source, , target] = JSON.parse(row) as unknown[];
    return source === reader.source && target === reader.target;
  });
  expect(moved, `a fresh index adds or drops the reader's edge between the parent and the target: ${JSON.stringify(changed)}`)
    .toHaveLength(1);
  // The rows go in the message: the assertion's own display cuts a long row.
  const unshared = { missing: surplus(run.target.edges, run.synced.edges), stale: surplus(run.synced.edges, run.target.edges) };
  expect(unshared, `edges of a fresh index of the target the published graph lacks, and published edges it lacks: ${JSON.stringify(unshared)}`)
    .toEqual({ missing: [], stale: [] });
  expectKeyedTargetParity(run);
}

describe.runIf(process.platform === 'linux')('a this-member reader is selected by its deferred reads', () => {
  test.each([
    ['gains', tsGains],
    ['loses', tsLoses],
  ] as const)('TypeScript: the supertype %s a supertype that declares the member', async (_edit, spec) => {
    await expectReaderSelected(spec, 'src/mid.ts', tsReader);
  }, 240_000);

  test('TypeScript: the supertype gains a supertype after an earlier published edit', async () => {
    await expectReaderSelected(tsGains, 'src/mid.ts', tsReader, { established: true });
  }, 240_000);

  test.each([
    ['starts', goGains],
    ['stops', goLoses],
  ] as const)('Go: the embedded type %s embedding a type that declares the method', async (_edit, spec) => {
    await expectReaderSelected(spec, 'p/mid.go', goReader);
  }, 240_000);
});
