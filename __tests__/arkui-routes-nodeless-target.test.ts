/**
 * arkuiRoutes after its wave A split (INFRA-6812 R9, D6, PR c4): the page a
 * router url names is found through the file nodes named by its basename, not
 * by a suffix match over every indexed path. An indexed `.ets` file that has no
 * file node (it is over MAX_SOURCE_FILE_SIZE_BYTES, or its parse timed out, so
 * the index stores it with no nodes) is then no candidate page. Before the
 * split such a file still counted: its tie with the real page dropped the edge.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import type { QueryBuilder } from '../src/db/queries';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

const DETAIL = '@Entry\n@Component\nstruct Detail {\n  build() {\n    Column() {\n      Text("detail")\n    }\n  }\n}\n';
const HOME = [
  "import router from '@ohos.router';",
  '',
  '@Entry',
  '@Component',
  'struct Home {',
  '  openDetail(id: string): void {',
  "    router.pushUrl({ url: 'pages/Detail', params: { id: id } });",
  '  }',
  '',
  '  build() {',
  '    Column() {',
  "      Button('go').onClick(this.openDetail)",
  '    }',
  '  }',
  '}',
  '',
].join('\n');
/** A second module's `pages/Detail.ets`, one byte over the size limit: indexed, never parsed. */
const NODELESS = 'feature/src/main/ets/pages/Detail.ets';

describe('arkuiRoutes: an indexed .ets file with no file node is no candidate page', () => {
  let tmpDir: string | undefined;
  let cg: CodeGraph | undefined;
  afterEach(() => {
    cg?.close();
    cg = undefined;
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  });

  /** Home::openDetail's arkui-route edges to the entry module's Detail page. */
  async function routeEdges(withNodeless: boolean): Promise<{ edges: number; queries: QueryBuilder }> {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-arkui-nodeless-'));
    const files: Record<string, string> = {
      'entry/src/main/ets/pages/Detail.ets': DETAIL,
      'entry/src/main/ets/pages/Home.ets': HOME,
    };
    if (withNodeless) files[NODELESS] = `// ${'x'.repeat(MAX_SOURCE_FILE_SIZE_BYTES - 2)}\n`;
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(tmpDir, file)), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, file), text);
    }
    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();
    const openDetail = cg.getNodesByKind('method').find((n) => n.qualifiedName === 'Home::openDetail')!;
    const detail = cg.getNodesByKind('struct').find((n) => n.name === 'Detail' && n.filePath.startsWith('entry/'))!;
    const edges = cg.getOutgoingEdges(openDetail.id).filter((e) =>
      e.target === detail.id && (e.metadata as Record<string, unknown> | undefined)?.synthesizedBy === 'arkui-route').length;
    return { edges, queries: (cg as unknown as { queries: QueryBuilder }).queries };
  }

  it('links the navigating method to the real page with no other Detail.ets', async () => {
    expect((await routeEdges(false)).edges).toBe(1);
  });

  it('still links it beside an indexed Detail.ets over the size limit, which has no file node', async () => {
    const { edges, queries } = await routeEdges(true);
    expect(queries.getAllFilePaths(), 'the oversize file is indexed').toContain(NODELESS);
    expect(fs.statSync(path.join(tmpDir!, NODELESS)).size).toBeGreaterThan(MAX_SOURCE_FILE_SIZE_BYTES);
    expect(queries.getNodesByFile(NODELESS), 'the oversize file has no node').toEqual([]);
    expect(edges).toBe(1);
  });
});
