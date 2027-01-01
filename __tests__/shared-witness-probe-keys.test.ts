/**
 * A base build observes every probe a witnessed reference makes, millions on
 * this repository's own tree, and keys each one by its method and arguments
 * as JSON. Most probes repeat: the same file read, name looked up or import
 * list asked for, by many references and many times by one. Each observation
 * serialized its key again: a CPU profile put 63% of the observation's own
 * time on that serialization. A probe key is serialized once and reused for
 * the same method and arguments, and the stored witness is unchanged.
 */
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import type { ResolutionContext, UnresolvedRef } from '../src/resolution/types';
import { ReferenceWitnesses } from '../src/shared/reference-witnesses';

const REFS = 10;

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
const MIB = 2 ** 20;

function heapAfterCollection(): number {
  gc();
  gc();
  return process.memoryUsage().heapUsed;
}

/** One reference's probes: two names, one twice, a file check, an import list, and one method with no argument and with an empty one. */
function probe(view: ResolutionContext): void {
  view.getNodesByName('helper');
  view.getNodesByName('helper');
  view.getNodesByName('other');
  view.fileExists('lib.ts');
  view.getImportMappings('app.ts', 'typescript');
  view.getProjectRoot();
  (view.getProjectRoot as (arg: string) => string)('');
}

it('serializes each distinct probe key once across references', () => {
  const { db } = createDatabase(':memory:');
  try {
    const witnesses = new ReferenceWitnesses(db, 'capture');
    const context = {
      getNodesByName: () => [],
      fileExists: () => true,
      getImportMappings: () => [],
      getProjectRoot: () => '/repo',
    } as unknown as ResolutionContext;
    const stringify = JSON.stringify;
    let keys = 0;
    JSON.stringify = function (this: JSON, ...args: Parameters<typeof JSON.stringify>) {
      const [value] = args;
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && Array.isArray(value[1]) &&
          /at (?:ReferenceWitnesses\.)?observe /.test(new Error().stack!)) keys++;
      return stringify.apply(this, args);
    } as typeof JSON.stringify;
    try {
      for (let i = 0; i < REFS; i++) {
        const ref: UnresolvedRef = { filePath: 'app.ts', line: i + 1, column: 2, fromNodeId: 'function:drive',
          language: 'typescript', referenceKind: 'calls', referenceName: 'helper' };
        witnesses.capture(ref, undefined, context, () => undefined, view => {
          probe(view);
          return { result: null };
        });
      }
    } finally {
      JSON.stringify = stringify;
    }
    witnesses.flush();
    // At 5bb52cd8 every observation serializes its key: 7 per reference, 70 here.
    expect(keys).toBe(6);
    const expected = [
      ['getNodesByName', ['helper']], ['getNodesByName', ['other']], ['fileExists', ['lib.ts']],
      ['getImportMappings', ['app.ts', 'typescript']], ['getProjectRoot', []], ['getProjectRoot', ['']],
    ].map(key => JSON.stringify(key));
    const rows = db.prepare('SELECT probes FROM reference_witness ORDER BY key').all() as Array<{ probes: string }>;
    expect(rows).toHaveLength(REFS);
    for (const { probes } of rows) expect((JSON.parse(probes) as Array<[string, string]>).map(([key]) => key)).toEqual(expected);
  } finally {
    db.close();
  }
});

// The store lives as long as the build. A probe's argument is often a name a
// regex read from a file's text, and V8 keeps such a name as a slice that
// holds the whole text, so the store must keep a copy of it, not the name.
it('keeps no text alive through a probe argument read from it', () => {
  const { db } = createDatabase(':memory:');
  try {
    const witnesses = new ReferenceWitnesses(db, 'capture');
    const context = {
      getNodesByName: () => [],
      getImportMappings: () => [],
    } as unknown as ResolutionContext;
    const refs = 64;
    const before = heapAfterCollection();
    for (let i = 1; i <= refs; i++) {
      // A distinct 1 MiB text per reference; the names a regex reads from it are slices of it.
      const text = `// copy ${i}\n${'x'.repeat(MIB)}\nexport function probeKeyRetentionName${i}() {}\nimport './probeKeyRetentionPath${i}';\n`;
      const name = /function ([A-Za-z_$][\w$]*)/.exec(text)![1]!;
      const file = /import '([^']+)'/.exec(text)![1]!;
      const ref: UnresolvedRef = { filePath: 'app.ts', line: i, column: 0, fromNodeId: 'function:drive',
        language: 'typescript', referenceKind: 'calls', referenceName: 'helper' };
      witnesses.capture(ref, undefined, context, () => undefined, view => {
        view.getNodesByName(name);
        view.getImportMappings(file, name);
        return { result: null };
      });
    }
    const growth = heapAfterCollection() - before;
    witnesses.flush();
    const rows = db.prepare('SELECT probes FROM reference_witness ORDER BY key').all() as Array<{ probes: string }>;
    expect(rows).toHaveLength(refs);
    const keys = rows.flatMap(({ probes }) => (JSON.parse(probes) as Array<[string, string]>).map(([key]) => key));
    expect(keys).toContain(JSON.stringify(['getNodesByName', ['probeKeyRetentionName7']]));
    expect(keys).toContain(JSON.stringify(['getImportMappings', ['./probeKeyRetentionPath7', 'probeKeyRetentionName7']]));
    // Pinned, the texts are 64 MiB; the keys alone are a few KiB.
    expect(growth).toBeLessThan(8 * MIB);
  } finally {
    db.close();
  }
});

// One argument keys the store under the method, and two under the method and
// the first, so neither another method's probe nor another second argument
// can take a key it did not make.
it('keeps the probe keys of different methods and of different second arguments apart', () => {
  const { db } = createDatabase(':memory:');
  try {
    const witnesses = new ReferenceWitnesses(db, 'capture');
    const context = {
      getNodesByName: () => [],
      fileExists: () => true,
      getImportMappings: () => [],
    } as unknown as ResolutionContext;
    for (let i = 1; i <= 2; i++) {
      const ref: UnresolvedRef = { filePath: 'app.ts', line: i, column: 0, fromNodeId: 'function:drive',
        language: 'typescript', referenceKind: 'calls', referenceName: 'helper' };
      witnesses.capture(ref, undefined, context, () => undefined, view => {
        view.getNodesByName('lib.ts');
        view.fileExists('lib.ts');
        view.getImportMappings('app.ts', 'typescript');
        view.getImportMappings('app.ts', 'python');
        return { result: null };
      });
    }
    witnesses.flush();
    const expected = [
      ['getNodesByName', ['lib.ts']], ['fileExists', ['lib.ts']],
      ['getImportMappings', ['app.ts', 'typescript']], ['getImportMappings', ['app.ts', 'python']],
    ].map(key => JSON.stringify(key));
    const rows = db.prepare('SELECT probes FROM reference_witness ORDER BY key').all() as Array<{ probes: string }>;
    expect(rows).toHaveLength(2);
    for (const { probes } of rows) expect((JSON.parse(probes) as Array<[string, string]>).map(([key]) => key)).toEqual(expected);
  } finally {
    db.close();
  }
});
