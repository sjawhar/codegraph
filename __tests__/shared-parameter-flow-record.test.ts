/**
 * A shared index publishes the parameter-flow record a fresh index writes
 * (INFRA-6812 t2b, c-r2 parity; L9Par2, tester l9par-f3 UID 9269f576).
 *
 * `parameter_flow_record_<language>` is what the stock parameter-flow pass
 * leaves for the next stock sync (src/resolution/parameter-flow.ts,
 * `FlowRecord`). The shared planner keeps its flow state in receipts instead:
 * the base build and an exact replay stamped an empty record, and a keyed
 * overlay, which holds only the metadata its replay stamps, had none. On every
 * step of the codegraph-tree tester the published reader read "" where a fresh
 * index reads `{"flows":[],"written":[]}`. The rows check
 * (`scripts/shared-graph/rows.mjs`, compareReaderAnswers) requires every key a
 * fresh index writes to read the same through the published reader.
 */
import * as fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { openPublished, openReadOnly, type Route, scratch, sharedFixture, stockIndex, syncOnce, writeFiles } from './shared-metadata-fixture';

const KEY = 'parameter_flow_record_ruby';
const log = (step: string, data: Record<string, unknown>) => console.log(`R9_FLOW_RECORD ${JSON.stringify({ step, ...data })}`);

// parameter-flow.test.ts's fixture: `Reference#add_to(table)` is called with
// `self` from `TableDefinition#references`, so a flow types `table` and moves
// `table.column` / `table.index` off the guess `Table`.
const REFERENCE = 'class Reference\n  def add_to(table)\n    table.column(:a)\n    table.index(:a)\n  end\nend\n';
const TABLES = 'class TableDefinition\n  def references(name)\n    Reference.new.add_to(self)\n  end\n\n'
  + '  def column(name)\n    name\n  end\n\n  def index(name)\n    name\n  end\nend\n\n'
  + 'class OtherDefinition\n  def column(name)\n    name\n  end\n\n  def index(name)\n    name\n  end\nend\n';
const GUESS = 'class Table\n  def column(name)\n    name\n  end\n\n  def index(name)\n    name\n  end\nend\n';
const FILES = {
  'lib/reference.rb': REFERENCE, 'lib/tables.rb': TABLES, 'lib/guess.rb': GUESS, 'tools/helper.py': 'def helper():\n    return 1\n',
};
/**
 * Edits: a Ruby file and a file of another language that leave the record as it
 * was, and a second `add_to(self)` call, which moves the record (lib/tables.rb
 * now writes `add_to` twice), so a keyed sync that kept its predecessor's record
 * would be stale.
 */
const EDITS = {
  ruby: { 'lib/guess.rb': `# a note\n${GUESS}` },
  python: { 'tools/helper.py': 'def helper():\n    return 2\n' },
  moved: { 'lib/tables.rb': TABLES.replace('  def column(name)', '  def more(name)\n    Reference.new.add_to(self)\n  end\n\n  def column(name)') },
} as const;

const directories: string[] = [];
beforeEach(() => {
  // The native scorer is built by the bundle tests; these readers need no FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/** The published record and a fresh index's record of the same tree, after `route` syncs an edit (none: the clean overlay). */
async function records(id: string, route: Route | null, edit: keyof typeof EDITS) {
  const directory = scratch(`codegraph-flow-record-${id}-`);
  directories.push(directory);
  const fixture = await sharedFixture(directory, id, FILES);
  if (route) {
    writeFiles(fixture.root, EDITS[edit]);
    log('sync', { id, route, edit, run: await syncOnce(fixture, route) });
  }
  const freshDb = openReadOnly(await stockIndex(fixture.root, fixture.stock('.codegraph-fresh')));
  const published = await openPublished(fixture);
  try {
    const value = {
      published: new QueryBuilder(published.getDb(), true).getAllMetadata()[KEY],
      fresh: new QueryBuilder(freshDb, false).getAllMetadata()[KEY],
    };
    log('record', { id, ...value });
    return value;
  } finally {
    published.close();
    freshDb.close();
  }
}

describe.runIf(process.platform === 'linux')('the published parameter-flow record equals a fresh index', () => {
  const cells = [['clean overlay', null, 'ruby'], ['exact replay of a Ruby edit', 'exact', 'ruby'],
    ['keyed sync of a Ruby edit', 'keyed', 'ruby'], ['keyed sync of a Python edit', 'keyed', 'python'],
    ['keyed sync of a Ruby edit that moves the record', 'keyed', 'moved']] as const;
  for (const [name, route, edit] of cells) {
    test(`${name}: ${KEY} reads what a fresh index writes`, async () => {
      const { published, fresh } = await records(name.replaceAll(' ', '-'), route, edit);
      // Control: the fresh record holds the flow, so an empty or missing value cannot match it.
      expect(fresh, `UNKNOWN: the fresh index wrote no ${KEY}`).toBeTypeOf('string');
      const parsed: unknown = JSON.parse(fresh!);
      const flows = parsed !== null && typeof parsed === 'object' && 'flows' in parsed && Array.isArray(parsed.flows) ? parsed.flows : [];
      expect(flows.length, 'UNKNOWN: the fresh record holds no flow').toBeGreaterThan(0);
      if (edit === 'moved') {
        // Control: the edit moved the record, so the predecessor's cannot match it.
        expect(fresh, 'UNKNOWN: the fresh record does not count the second add_to').toContain('["lib/tables.rb",2]');
      }
      expect(published, `${name}: published ${KEY}`).toBe(fresh);
    }, 300_000);
  }
});
