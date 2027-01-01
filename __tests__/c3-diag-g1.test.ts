// Scratch diagnostic (C3PartG1, not for push): the cause of each G1 fixture's arm (ii) synthesis failure.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import * as bundleSynthesis from '../src/shared/replay-bundle-synthesis';
import { C3_PASS_FIXTURES } from './shared-synthesis-pass-fixtures';
import { baseAndInit, fixtureFiles, measuredSync, routesText, secondCheckout, sharedFixture, writeFiles } from './shared-synthesis-pass-harness';

const G1 = ['vueRouterLinkEdges', 'expoRouterReturnEdges', 'nextLinkEdges', 'nextProxyEdges', 'tanstackLinkEdges', 'angularTemplateEdges'];

for (const pass of G1) {
  test.runIf(process.platform === 'linux')(`diag ${pass}`, async () => {
    const fixture = C3_PASS_FIXTURES[pass]!;
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c3-diag-'));
    vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
    const original = bundleSynthesis.settleBundleSynthesis;
    vi.spyOn(bundleSynthesis, 'settleBundleSynthesis').mockImplementation(async (...args: Parameters<typeof original>) => {
      try {
        return await original(...args);
      } catch (error) {
        const e = error as Error;
        console.log(`R9_G1_DIAG ${pass} settleBundleSynthesis threw ${e?.constructor?.name}: ${e?.message}\n${(e?.stack ?? '').split('\n').slice(0, 25).join('\n')}`);
        throw error;
      }
    });
    try {
      const shared = sharedFixture(directory, `github.com/example/c3-diag-${pass.toLowerCase()}`, fixtureFiles(fixture));
      const { generation } = await baseAndInit(shared);
      const meeting = await secondCheckout(shared, 'meeting', generation);
      writeFiles(meeting.root, fixture.meetingEdit);
      const met = await measuredSync(meeting, generation);
      console.log(`R9_G1_DIAG ${pass} routes ${routesText(met)} refused ${met.refused ?? 'no'} passes ${JSON.stringify(met.runs[0]?.synthesis?.passes ?? null)}`);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 300_000);
}
