import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileDifferences } from './fixtures.mjs';

const [bundle, freshDatabasePath, baseDatabasePath] = process.argv.slice(2);
const baseFiles = JSON.parse(readFileSync(0, 'utf8'));
const require = createRequire(import.meta.url);
const { ExtractionOrchestrator } = require(join(bundle, 'extraction', 'index.js'));
const { QueryBuilder } = require(join(bundle, 'db', 'queries.js'));
const freshDb = new DatabaseSync(freshDatabasePath, { readOnly: true });
try {
  const baseDb = new DatabaseSync(baseDatabasePath, { readOnly: true });
  try {
    const content = fileDifferences(baseFiles, freshDb);
    const effective = new Map(content);
    const signatures = new Map(baseDb.prepare('SELECT path, signature FROM raw_extraction_context').all()
      .map(({ path, signature }) => [path, signature]));
    assert(signatures.size, 'UNKNOWN: base has no extraction signatures');
    const orchestrator = new ExtractionOrchestrator(process.cwd(), new QueryBuilder(freshDb));
    for (const { path, language } of freshDb.prepare('SELECT path, language FROM main.files ORDER BY path').iterate()) {
      if (content.has(path)) continue;
      const before = signatures.get(path);
      assert(typeof before === 'string' && before, `UNKNOWN: missing base extraction signature for ${path}`);
      const after = orchestrator.extractionSignature(path, language);
      assert(typeof after === 'string' && after, `UNKNOWN: missing fresh extraction signature for ${path}`);
      if (before !== after) effective.set(path, 'M');
    }
    process.stdout.write(JSON.stringify({ content: [...content], effective: [...effective] }));
  } finally {
    baseDb.close();
  }
} finally {
  freshDb.close();
}
