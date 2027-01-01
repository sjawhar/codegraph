/**
 * INFRA-6812 R9 PR c2, C2Review M4 (ruling 199 item 6): adding unrelated files of a language selects no
 * reader of a content class of that language, at 4, 16 and 64 files. The classes with no
 * describeContentClass file (shared-keyed-content-class-fixture.ts holds the growth test of the others):
 * - declaration-files: TypeScript references that resolve through an ambient module;
 * - manual-mocks: the same references in a project with a Jest manual mock of the module;
 * - spring-marked-java: framework detection (springResolver.detect) reads the class's members, so a keyed
 *   sync detects again only when a recorded read changed (ruling 200).
 * Every added file is in no class and in a directory no reader lists. Each sync must take the keyed route
 * and publish a fresh index's graph.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as detection from '../src/shared/framework-detection';
import * as selection from '../src/shared/replay-dependency-selection';
import { runMemoCase, type MemoCase, type MemoCaseOptions, type MemoRun } from './shared-memo-fixture';

afterEach(() => {
  vi.restoreAllMocks();
});

const SIZES = [4, 16, 64] as const;

interface GrowthCase {
  before: Record<string, string>;
  /** The files whose references read the class. */
  readers: readonly string[];
  /** Added file i: its path and text. */
  added: (i: number) => readonly [string, string];
  options?: MemoCaseOptions;
}

const ambient = "declare module 'example' { export function ping(): number; }\n";
const caller = (name: string) => `import { ping } from 'example';\nexport function ${name}() { return ping(); }\n`;
const typescript: Pick<GrowthCase, 'readers' | 'added'> = {
  readers: ['a_first.ts', 'b_second.ts'],
  added: i => [`grown/unrelated_${i}.ts`, `export const independent${i} = ${i};\n`],
};

const cases: Record<string, GrowthCase> = {
  'declaration-files (TypeScript)': {
    ...typescript,
    before: { 'types.d.ts': ambient, 'a_first.ts': caller('first'), 'b_second.ts': caller('second') },
  },
  'manual-mocks (TypeScript)': {
    ...typescript,
    before: {
      'types.d.ts': ambient, 'a_first.ts': caller('first'), 'b_second.ts': caller('second'),
      '__mocks__/example.ts': 'export function ping() { return -1; }\n',
    },
  },
  'spring-marked-java (Java)': {
    before: {
      'src/main/java/app/HelloController.java': 'package app;\n\nimport org.springframework.web.bind.annotation.*;\n\n' +
        '@RestController\npublic class HelloController {\n  private final Greeter greeter = new Greeter();\n\n' +
        '  @GetMapping("/hello")\n  public String hello() { return greeter.greet(); }\n}\n',
      'src/main/java/app/Greeter.java': 'package app;\n\npublic class Greeter {\n  public String greet() { return "hi"; }\n}\n',
    },
    readers: ['src/main/java/app/HelloController.java'],
    added: i => [`grown/Unrelated${i}.java`, `package grown;\n\npublic class Unrelated${i} {\n}\n`],
    // Synthesis passes with no scoped planner that Java gates on (shared-memo-deps-a2.test.ts javaPasses).
    options: { disabledPasses: ['springEdges', 'rnEventEdgesList', 'rnXPlatEdges'] },
  },
};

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

/** Each detection part's staleness a keyed sync decided ('' for reuse). */
function captureDetection(): string[] {
  const reasons: string[] = [];
  const stale = detection.detectionStale;
  vi.spyOn(detection, 'detectionStale').mockImplementation((...args) => {
    const reason = stale(...args);
    reasons.push(reason ?? '');
    return reason;
  });
  return reasons;
}

const keyed = (run: MemoRun) => run.routes.length > 0 && run.routes.every(route => route.route === 'keyed' && route.reason === undefined);

/** The base references in `readers` that a posting of theirs in `changed` selects, ('scope','project') aside. */
function selectedReaders(run: MemoRun, readers: readonly string[], changed: ReadonlySet<string>): string[] {
  expect(run.base?.unreadable, 'the base postings were read').toBeUndefined();
  const root = run.base?.sourceRoot;
  const references = (run.base?.references ?? []).filter(reference => readers.includes(reference.file));
  expect(references.length, 'base references in the readers').toBeGreaterThan(0);
  return references.flatMap(reference => reference.postings
    .map(posting => ({ ...posting, key: root && posting.key.startsWith(`${root}/`) ? posting.key.slice(root.length + 1) : posting.key }))
    .filter(posting => !(posting.kind === 'scope' && posting.key === 'project') && changed.has(`${posting.kind}\0${posting.key}`))
    .map(posting => `${reference.file}:${reference.line}:${reference.column} ${reference.referenceName} <- ${posting.kind} ${posting.key}`));
}

interface Grown {
  /** The readers the added files select (their posting), by the number of files added. */
  selectedAt: Record<number, string[]>;
  /** The detection parts the added files made stale (the reason), by the number of files added. */
  detectedAt: Record<number, string[]>;
}

const grown = new Map<string, Promise<Grown>>();

/** The three syncs of one case, run once for both tests. */
function grow(name: string): Promise<Grown> {
  let result = grown.get(name);
  if (!result) grown.set(name, (result = (async () => {
    const c = cases[name]!;
    const lookups = captureSelections();
    const reasons = captureDetection();
    const measured: Grown = { selectedAt: {}, detectedAt: {} };
    for (const size of SIZES) {
      const seen = lookups.length;
      const decided = reasons.length;
      const spec: MemoCase = { before: c.before, change: Object.fromEntries(Array.from({ length: size }, (_, i) => c.added(i))) };
      const run = await runMemoCase(spec, c.options);
      expect(keyed(run), `${size} files: the sync took the keyed route: ${JSON.stringify(run.routes)}`).toBe(true);
      const changed = new Set(lookups.slice(seen).flat().map(([kind, key]) => `${kind}\0${key}`));
      expect(changed.size, `${size} files: the keyed sync selected`).toBeGreaterThan(0);
      measured.selectedAt[size] = selectedReaders(run, c.readers, changed);
      expect(reasons.length, `${size} files: the keyed sync decided whether detection is stale`).toBeGreaterThan(decided);
      measured.detectedAt[size] = reasons.slice(decided).filter(reason => reason !== '');
      expect(run.synced.edges, `${size} files: published edges against a fresh index of the target`).toEqual(run.target.edges);
      expect(run.synced.refs, `${size} files: published references against a fresh index of the target`).toEqual(run.target.refs);
    }
    console.log(JSON.stringify({ check: 'class-growth', case: name, ...measured }));
    return measured;
  })()));
  return result;
}

const none = Object.fromEntries(SIZES.map(size => [size, []]));

describe.runIf(process.platform === 'linux')('adding unrelated files of a language selects no content-class reader (C2Review M4)', () => {
  test.each(Object.keys(cases))('%s: no reader is selected, at 4, 16 and 64 files', async name => {
    expect((await grow(name)).selectedAt, 'readers the added files select (their posting), by the number of files added').toEqual(none);
  }, 900_000);

  // Framework detection reads the class's members (springResolver.detect), and other detectors read the
  // whole file list, which any added file changes (framework-detection.ts detectionStale 'files').
  test.each(Object.keys(cases))('%s: no detection part goes stale, at 4, 16 and 64 files', async name => {
    expect((await grow(name)).detectedAt, 'detection parts the added files made stale (the reason), by the number of files added').toEqual(none);
  }, 900_000);
});

// The listing rustFilesIn reads (name-matcher rustPlacedByName): a crate root in the directory of a Rust
// file may declare it by name. src/zz_loader.rs loads src/bg0.rs by `#[path]`, so bg0's `super` is
// zz_loader and `pick` is src/zz_loader/impl_x.rs's helper1. A src/main.rs that declares `mod bg0;` places
// bg0 by name, so its `super` is the crate root and `pick` is src/impl_x.rs's helper1. Only the listing of
// src/ finds src/main.rs, so the reader must be selected through the directory it listed (ruling 206 in
// the resolver view), and the sync must publish a fresh index's graph.
const rustListed = {
  'src/lib.rs': 'mod zz_loader;\nmod impl_x;\n',
  'src/impl_x.rs': 'pub fn helper1() {}\n',
  'src/zz_loader.rs': '#[path = "bg0.rs"]\nmod first_mod;\n',
  'src/zz_loader/impl_x.rs': 'pub fn helper1() {}\n',
  'src/bg0.rs': 'pub fn bg0() {\n    use super::impl_x::helper1 as pick;\n    pick();\n}\n',
};
const crateRoot = 'mod bg0;\nfn main() {}\n';
const listedCases: Record<string, MemoCase> = {
  'a crate root enters the listed directory': { before: rustListed, change: { 'src/main.rs': crateRoot } },
  'a crate root leaves the listed directory': { before: { ...rustListed, 'src/main.rs': crateRoot }, change: { 'src/main.rs': null } },
};

describe.runIf(process.platform === 'linux')('a Rust file entering or leaving a listed directory selects its listing reader (C2Review M4)', () => {
  test.each(Object.keys(listedCases))('%s', async name => {
    const lookups = captureSelections();
    const run = await runMemoCase(listedCases[name]!, { disabledPasses: ['tauriEdges'] });
    expect(keyed(run), `the sync took the keyed route: ${JSON.stringify(run.routes)}`).toBe(true);
    expect(run.parent, 'the change moves the fresh graph').not.toEqual(run.target);
    const changed = new Set(lookups.flat().map(([kind, key]) => `${kind}\0${key}`));
    expect(selectedReaders(run, ['src/bg0.rs'], changed).filter(row => row.includes(' pick <- ')),
      'the reader is selected').not.toEqual([]);
    expect(run.synced.edges, 'published edges against a fresh index of the target').toEqual(run.target.edges);
    expect(run.synced.refs, 'published references against a fresh index of the target').toEqual(run.target.refs);
  }, 300_000);
});
