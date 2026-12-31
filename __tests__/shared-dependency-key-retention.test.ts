/**
 * A batch keeps each reference's dependency reads until it flushes them. A
 * read's key is often a piece of a file's text (a name a regex captured), and
 * V8 keeps such a piece as a slice that holds the whole text. A base build at
 * 39a206ad gave each witnessed reference its own copy of the file's text, so a
 * 5,000-reference batch held thousands of copies of one file through these
 * keys: 4.3 GB of heap on this repository's own tree, until the build died.
 * The pending reads must hold only their keys.
 */
import { expect, it } from 'vitest';
import { runInNewContext } from 'node:vm';
import { setFlagsFromString } from 'node:v8';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
const MIB = 2 ** 20;

function heapAfterCollection(): number {
  gc();
  gc();
  return process.memoryUsage().heapUsed;
}

it('holds only the keys of a batch\'s pending reads, not the text each key was read from', () => {
  const { db } = createDatabase(':memory:');
  try {
    const capture = new ResolutionDependencyCapture(db);
    const producers = 64;
    const before = heapAfterCollection();
    for (let producer = 1; producer <= producers; producer++) {
      // A distinct 1 MiB text per reference, as each witnessed view joined its own.
      const text = `// copy ${producer}\n${'x'.repeat(MIB)}\nexport function readWitnessedSourceText${producer}() {}\n`;
      const name = /function ([A-Za-z_$][\w$]*)/.exec(text)![1]!;
      capture.begin(producer, `node:${producer}`);
      capture.read('name', name);
      capture.end(true);
    }
    const growth = heapAfterCollection() - before;
    capture.flush();
    expect(db.prepare("SELECT count(*) AS count FROM resolution_dependency_posting WHERE kind = 'name'").get())
      .toEqual({ count: producers });
    expect(db.prepare("SELECT key FROM resolution_dependency_posting WHERE kind = 'name' AND producer = 7").get())
      .toEqual({ key: 'readWitnessedSourceText7' });
    // Pinned, the texts are 64 MiB; the keys alone are a few KiB.
    expect(growth).toBeLessThan(8 * MIB);
  } finally {
    db.close();
  }
});
