import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';
import { attachBase } from '../src/shared/attachment';
import { replayOverlay } from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';

const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it('reuses the unread Go method veto for unchanged bytes and rebinds after its declaration disappears', async () => {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-go-unread-witness-'));
  temporary.push(workArea);
  const checkoutRoot = path.join(workArea, 'checkout');
  fs.mkdirSync(checkoutRoot);
  execFileSync('git', ['init', '-q', checkoutRoot]);
  const write = (file: string, content: string) => {
    const full = path.join(checkoutRoot, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };
  write('go.mod', 'module example.com/app\n\ngo 1.22\n');
  write('api/types.go', 'package api\ntype Meta struct{}\nfunc (*Meta) String() string { return "" }\ntype Pod struct { Meta }\n');
  const generated = (method: string) => `package api\nfunc (*Pod) ${method}() string { return "" }\n/*${' '.repeat(MAX_SOURCE_FILE_SIZE_BYTES)}*/\n`;
  write('api/generated.pb.go', generated('String'));
  write('client/caller.go', 'package client\nimport "example.com/app/api"\nfunc caller(pod *api.Pod) string { return pod.String() }\n');
  const graph = await CodeGraph.init(checkoutRoot);
  try {
    const build = await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true });
    expect(build.success).toBe(true);
    expect(build.filesErrored).toBe(0);
  } finally { graph.close(); }
  const baseDbPath = path.join(workArea, 'base.db');
  fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
  const base = createDatabase(baseDbPath).db;
  try {
    expect(base.prepare(`SELECT key FROM reference_witness WHERE json_extract(key, '$[0]') = 'client/caller.go'
      AND json_extract(key, '$[3]') = 'pod.String' AND probes LIKE '%goUnreadMethod%'`).get()).toBeDefined();
    base.pragma('journal_mode = DELETE');
  } finally { base.close(); }

  const callTargets = (database: string) => {
    const db = createDatabase(database, { readOnly: true }).db;
    try {
      attachBase(db, baseDbPath);
      return db.prepare(`SELECT t.qualified_name AS target FROM edges e JOIN nodes s ON s.id = e.source
        JOIN nodes t ON t.id = e.target WHERE s.name = 'caller' AND e.kind = 'calls'`).all();
    } finally { db.close(); }
  };
  write('other/irrelevant.go', 'package other\nfunc Irrelevant() {}\n');
  const retained = await replayOverlay({ checkoutRoot, baseDbPath, workArea, added: ['other/irrelevant.go'], changed: [], deleted: [], verificationInputs: snapshot(checkoutRoot).inputs });
  expect(retained.referenceReuse.reused).toBeGreaterThan(0);
  expect(callTargets(retained.stageDbPath)).toEqual([]);

  write('api/generated.pb.go', generated('Hidden'));
  const changed = await replayOverlay({ checkoutRoot, baseDbPath, workArea, added: ['other/irrelevant.go'], changed: ['api/generated.pb.go'], deleted: [], verificationInputs: snapshot(checkoutRoot).inputs });
  expect(changed.referenceReuse.invalidated).toBeGreaterThan(0);
  expect(callTargets(changed.stageDbPath)).toEqual([{ target: 'Meta::String' }]);
});
