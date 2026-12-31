import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { ExtractionOrchestrator } from '../src/extraction';
import { clearProjectConfigCache, loadWebRoot } from '../src/project-config';
import type { InputOperation } from '../src/resolution/input-reader';

let root: string;
let db: DatabaseConnection | undefined;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-detector-php-')));
});

afterEach(() => {
  db?.close();
  db = undefined;
  clearProjectConfigCache();
  fs.rmSync(root, { recursive: true, force: true });
});

function write(rel: string, contents: string): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

function recordDetection() {
  db = DatabaseConnection.initialize(path.join(root, '.codegraph', 'codegraph.db'));
  const queries = new QueryBuilder(db.getDb());
  const reads: { operation: InputOperation; answer: unknown }[] = [];
  const orchestrator = new ExtractionOrchestrator(root, queries, (operation, answer) => {
    reads.push({ operation, answer });
  });
  return { queries, reads, orchestrator };
}

function syncEditedSource(orchestrator: ExtractionOrchestrator, source: string) {
  fs.appendFileSync(path.join(root, source), '\n/* edit */\n');
  return orchestrator.sync(undefined, [source]);
}

it('records the absent and empty workspace folder during framework refresh', async () => {
  const source = 'main.c';
  write(source, 'int main(void) { return 0; }\n');
  const { reads, orchestrator } = recordDetection();
  const folderAnswers = () => reads.splice(0)
    .filter(({ operation }) => operation.op === 'list' && operation.path === 'packages')
    .map(({ answer }) => answer);

  await orchestrator.indexAll();
  const absent = folderAnswers();

  fs.mkdirSync(path.join(root, 'packages'));
  const empty = await syncEditedSource(orchestrator, source);
  const emptyAnswers = folderAnswers();
  expect(empty.filesModified).toBe(1);
  expect(empty.detectedFrameworks).toBeDefined();

  const unchanged = await syncEditedSource(orchestrator, source);
  expect(unchanged.filesModified).toBe(1);
  expect(unchanged.detectedFrameworks).toBeUndefined();
  const unchangedAnswers = folderAnswers();

  write('packages/mobile/package.json', '{"dependencies":{"react-native":"0.81.0"}}');
  const populated = await syncEditedSource(orchestrator, source);
  expect(populated.detectedFrameworks).toContain('fabric-view');
  const populatedAnswers = folderAnswers();

  expect(absent).toEqual([null, []]);
  expect(emptyAnswers).toEqual([[], [], []]);
  expect(unchangedAnswers).toEqual([[]]);
  expect(populatedAnswers).toEqual([['mobile'], ['mobile'], ['mobile']]);
});

it('records an unindexed app manifest stamp before reading it and checks it again on sync', async () => {
  const source = 'site/app/lib/main.c';
  const manifest = 'site/app/lib/package.json';
  write(source, 'int main(void) { return 0; }\n');
  write('package.json', '{"dependencies":{"next":"16.0.0"}}');
  write(manifest, '{}');
  const { queries, reads, orchestrator } = recordDetection();
  const manifestOperations = () => reads.splice(0)
    .filter(({ operation }) => operation.path === manifest)
    .map(({ operation }) => operation.op);

  await orchestrator.indexAll();
  const detectorProbe = reads.find(({ operation }) =>
    operation.path === 'package.json' && operation.profile === 'resolver');
  const initial = manifestOperations();
  expect([...queries.getAllFilePaths()]).toEqual([source]);
  expect(orchestrator.getDetectedFrameworkNames()).toContain('nextjs');

  write(manifest, '{"dependencies":{"next":"16.0.0"}}');
  const changed = await syncEditedSource(orchestrator, source);
  const refreshed = manifestOperations();
  expect(changed.changedFilePaths).toEqual([source]);
  expect(changed.detectedFrameworks).toContain('nextjs');

  const unchanged = await syncEditedSource(orchestrator, source);
  expect(unchanged.detectedFrameworks).toBeUndefined();

  expect(initial).toEqual(['kind', 'readText']);
  expect(detectorProbe).toEqual({
    operation: { op: 'kind', path: 'package.json', profile: 'resolver' },
    answer: 'file',
  });
  expect(refreshed).toEqual(['kind', 'kind', 'readText']);
  expect(manifestOperations()).toEqual(['kind']);
});

it('uses reader metadata to cache a virtual PHP web root independently of the disk config', () => {
  const config = path.join(root, 'codegraph.json');
  const saved = path.join(root, 'saved-config.json');
  write('codegraph.json', '{"webRoot":"disk"}');
  expect(loadWebRoot(root)).toBe('disk');
  let metadata: fs.Stats | undefined = fs.statSync(config);
  fs.renameSync(config, saved);
  expect(fs.existsSync(config)).toBe(false);

  let contents = '{"webRoot":"./virtual/"}';
  const input = {
    stat: vi.fn((file: string) => file === config ? metadata : undefined),
    readText: vi.fn((file: string) => file === config ? contents : null),
  };
  expect(loadWebRoot(root, input)).toBe('virtual');
  expect(loadWebRoot(root, input)).toBe('virtual');
  expect(input.stat.mock.calls).toEqual([[config], [config]]);
  expect(input.readText.mock.calls).toEqual([[config]]);

  metadata = fs.statSync(saved);
  metadata.mtimeMs += 60_000;
  contents = '{"webRoot":"updated"}';
  expect(loadWebRoot(root, input)).toBe('updated');

  fs.renameSync(saved, config);
  metadata = undefined;
  expect(loadWebRoot(root, input)).toBeNull();
  expect(input.readText.mock.calls).toEqual([[config], [config]]);
  expect(loadWebRoot(root)).toBe('disk');
});
