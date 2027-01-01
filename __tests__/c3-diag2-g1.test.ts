// Scratch diagnostic (C3PartG1, not for push): why the JSX settler reads src/views/Home.jsx as null.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import * as callbackSynthesis from '../src/resolution/callback-synthesizer';
import { C3_PASS_FIXTURES } from './shared-synthesis-pass-fixtures';
import { baseAndInit, fixtureFiles, measuredSync, routesText, secondCheckout, sharedFixture, writeFiles } from './shared-synthesis-pass-harness';

test.runIf(process.platform === 'linux')('diag vue jsx read', async () => {
  const fixture = C3_PASS_FIXTURES.vueRouterLinkEdges!;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c3-diag2-'));
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  let root = '';
  const original = callbackSynthesis.reactJsxChildEdges;
  vi.spyOn(callbackSynthesis, 'reactJsxChildEdges').mockImplementation(async (context, onYield, scope) => {
    if (scope?.files) {
      for (const file of scope.files) {
        const text = context.readFile(file);
        console.log(`R9_G1_DIAG2 file ${file} readFile ${text === null ? 'null' : `len ${text.length}`} lines ${context.getFileLines?.(file)?.length ?? 'none'} indexed ${context.isIndexedFile?.(file)} exists ${fs.existsSync(path.join(root, file))} root ${context.getProjectRoot()} same ${context.getProjectRoot() === root}`);
        const other = context.readFile(file.replace(/\.jsx$/, '.tsx'));
        console.log(`R9_G1_DIAG2 other-ext ${other === null ? 'null' : 'text'}; router ${context.readFile('src/router/index.js') === null ? 'null' : 'text'}; login ${context.readFile('src/views/Login.jsx') === null ? 'null' : 'text'}`);
      }
    }
    return original(context, onYield, scope);
  });
  try {
    const shared = sharedFixture(directory, 'github.com/example/c3-diag2-vue', fixtureFiles(fixture));
    const { generation } = await baseAndInit(shared);
    const meeting = await secondCheckout(shared, 'meeting', generation);
    root = meeting.root;
    writeFiles(meeting.root, fixture.meetingEdit);
    const met = await measuredSync(meeting, generation);
    console.log(`R9_G1_DIAG2 routes ${routesText(met)} refused ${met.refused ?? 'no'}`);
    // The same edit on a .tsx copy of the fixture, for contrast.
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 300_000);
