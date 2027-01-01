/**
 * INFRA-6812 R9 PR c2 (C2Review M2): the keyed route's own refusals are typed. A keyed sync that meets
 * one of these conditions refuses the patch as requirePatch does, so the sync takes the recorded exact
 * fallback, with the condition as its reason, and publishes the graph a fresh index has; before, each
 * threw a plain Error, which replay.ts rethrows, and the sync crashed:
 * - a resolver memo hit with no saved reads while an occurrence records reads (resolution-dependencies.ts
 *   replayMemo);
 * - a post-extract memo hit with no fill recorded through a post-extract view;
 * - an unkeyed post-extract read: a context method no post-extract lookup covers, and input.derived.
 * Each condition is made inside the keyed patch only (tryDependencyPatch), once, by a test hook; the
 * fallback runs without it. Each case checks that the hook fired, so a pass means the condition was met.
 *
 * The Razor usings cache (resolution/index.ts getRazorUsings): an entry filled through a context without
 * captureDependencyMemo saved no reads, so a reader under a capture reads it again, as the PHP web roots
 * do, and posts the files the fill reads, instead of a hit with no saved reads.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { PostExtractPartitions } from '../src/resolution/frameworks/post-extract-partitions';
import type { ResolutionContext, ResolutionResult, UnresolvedRef } from '../src/resolution/types';
import * as patchModule from '../src/shared/replay-dependency-patch';
import { ReplayDependencyOutcomes } from '../src/shared/replay-dependency-outcomes';
import { DEPENDENCY_POSTINGS, ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import type { UnresolvedReference } from '../src/types';
import { runSteps, type StepsCase } from './shared-keyed-steps-fixture';

afterEach(() => {
  vi.restoreAllMocks();
});

const FAULT = 'c2review-m2-fault';

type Fault = 'resolver memo hit with no saved reads' | 'post-extract memo hit with no recorded fill' |
  'unkeyed post-extract context read' | 'unkeyed post-extract input read';

/** Make `fault` once, inside the keyed patch only. Returns how many times it was made. */
function inject(fault: Fault): () => number {
  let keyed = false;
  let fired = 0;
  const tryPatch = patchModule.tryDependencyPatch;
  vi.spyOn(patchModule, 'tryDependencyPatch').mockImplementation(async options => {
    keyed = true;
    try { return await tryPatch(options); } finally { keyed = false; }
  });
  if (fault === 'resolver memo hit with no saved reads') {
    const begin = ResolutionDependencyCapture.prototype.begin;
    vi.spyOn(ResolutionDependencyCapture.prototype, 'begin').mockImplementation(function (
      this: ResolutionDependencyCapture, ...args: Parameters<ResolutionDependencyCapture['begin']>
    ) {
      begin.apply(this, args);
      // An entry no fill of this capture saved, hit while the occurrence records reads.
      if (keyed && args[0] !== undefined && fired === 0) {
        fired++;
        this.replayMemo({}, FAULT);
      }
    });
    return () => fired;
  }
  const evaluate = PostExtractPartitions.prototype.evaluate;
  vi.spyOn(PostExtractPartitions.prototype, 'evaluate').mockImplementation(function <T>(
    this: PostExtractPartitions, partition: string, read: (context: ResolutionContext) => T,
    mode?: 'partition' | 'seek' | 'cohort',
  ): T {
    // 'seek' hands the pass the context itself, not the observed view.
    if (!keyed || mode === 'seek' || fired > 0) return evaluate.call(this, partition, read, mode) as T;
    return evaluate.call(this, partition, (view: ResolutionContext) => {
      fired++;
      if (fault === 'post-extract memo hit with no recorded fill') view.replayDependencyMemo!({}, FAULT);
      else if (fault === 'unkeyed post-extract context read') view.getCargoCrates!();
      else view.input.derived('csharp-project-usings', FAULT);
      return read(view);
    }, mode) as T;
  });
  return () => fired;
}

// A keyed FastAPI sync (shared-keyed-scan-paths.test.ts 'a keyed FastAPI sync and the staged root set'):
// the added route is mounted by FastAPI's post-extract pass, which evaluates a partition through the
// post-extract view, and svc/items.py's references are resolved under the patch's capture.
const fastapiApp = {
  'requirements.txt': 'fastapi\n',
  'app/main.py': 'from fastapi import FastAPI\nfrom items import router\n\napp = FastAPI()\napp.include_router(router, prefix="/api")\n',
  'svc/items.py': 'from fastapi import APIRouter\n\nrouter = APIRouter()\n\n@router.get("/items")\ndef list_items():\n    return []\n',
  'svc/setup.py': 'from setuptools import setup\nsetup(name="svc")\n',
};
const routeAdded: StepsCase = {
  before: fastapiApp,
  steps: [{ 'svc/items.py': `${fastapiApp['svc/items.py']}\n@router.get("/items/{item_id}")\ndef get_item(item_id: int):\n    return item_id\n` }],
};
const reasons: Record<Fault, RegExp> = {
  'resolver memo hit with no saved reads': new RegExp(`${FAULT}.*no saved reads`),
  'post-extract memo hit with no recorded fill': new RegExp(`post-extract memo hit on "${FAULT}"`),
  'unkeyed post-extract context read': /post-extract read getCargoCrates is unkeyed/,
  'unkeyed post-extract input read': /post-extract read input\.derived\(csharp-project-usings\) is unkeyed/,
};

describe.runIf(process.platform === 'linux')('a keyed sync that meets an unproved read takes the recorded fallback (C2Review M2)', () => {
  test.each(Object.keys(reasons) as Fault[])('%s: the fallback with its reason, at parity with a fresh index', async fault => {
    const fired = inject(fault);
    const [step] = (await runSteps(routeAdded)).steps;
    expect(fired(), `${fault}: the condition was met inside the keyed patch`).toBe(1);
    expect(step!.routes, `${fault}: routes`).toHaveLength(1);
    expect(step!.routes[0]!.route, `${fault}: route`).toBe('fallback');
    expect(step!.routes[0]!.reason, `${fault}: the recorded reason`).toMatch(reasons[fault]);
    expect(step!.synced.edges, `${fault}: published edges against a fresh index`).toEqual(step!.target.edges);
    expect(step!.synced.refs, `${fault}: published references against a fresh index`).toEqual(step!.target.refs);
  }, 240_000);

  test('control: without a fault the same sync takes the keyed route', async () => {
    const [step] = (await runSteps(routeAdded)).steps;
    expect(step!.routes).toEqual([{ route: 'keyed', reason: undefined }]);
    expect(step!.synced.edges, 'published edges against a fresh index').toEqual(step!.target.edges);
  }, 240_000);
});

// resolution/index.ts getRazorUsings on one resolver: a batch with no capture fills List.razor's usings,
// then a batch under a capture resolves the same references. CatalogBrand and Kind both take the usings.
const razor = {
  'Models/CatalogBrand.cs': 'namespace App.Models { public class CatalogBrand { } }\n',
  'Entities/Kind.cs': 'namespace App.Entities { public class Kind { } }\n',
  'Pages/_Imports.razor': '@using App.Entities\n',
  'Pages/List.razor': '@using App.Models\n<h1>List</h1>\n@code {\n' +
    '  private CatalogBrand _b = new CatalogBrand();\n  private Kind _k = new Kind();\n}\n',
};

describe('the Razor usings cache filled outside a capture (C2Review M2)', () => {
  test('a reader under a capture reads the usings again and posts the files they come from', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-razor-capture-'));
    try {
      for (const [file, text] of Object.entries(razor)) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), text);
      }
      const graph = await CodeGraph.init(root);
      try { expect((await graph.indexAll({ captureRawFacts: true })).success).toBe(true); }
      finally { graph.close(); }
      const { db } = createDatabase(getDatabasePath(root));
      try {
        const refs = db.prepare(`SELECT id AS rowId, from_node_id AS fromNodeId, reference_name AS referenceName,
          reference_kind AS referenceKind, line, col AS column, file_path AS filePath, language
          FROM raw_unresolved_refs WHERE file_path = 'Pages/List.razor' AND reference_name IN ('CatalogBrand', 'Kind')
          ORDER BY id`).all() as unknown as UnresolvedReference[];
        expect(new Set(refs.map(ref => ref.referenceName)), 'the razor references').toEqual(new Set(['CatalogBrand', 'Kind']));
        const resolver = new ReferenceResolver(root, new QueryBuilder(db));
        const targets = (result: ResolutionResult) =>
          result.resolved.map(at => `${at.original.referenceName}->${at.targetNodeId}`).sort();
        // No capture: the fill reads through a context without captureDependencyMemo.
        const plain = targets(await resolver['resolveBatchYielding'](refs, () => undefined));
        expect(plain.length, 'the plain batch resolves through the usings').toBeGreaterThan(0);
        const capture = new ResolutionDependencyCapture(db);
        const producer = (at: UnresolvedRef) => at.rowId;
        resolver.referenceDependencies = { capture, producer, exact: () => true,
          outcomes: new ReplayDependencyOutcomes(db, producer, () => false) };
        const captured = targets(await resolver['resolveBatchYielding'](refs, () => undefined));
        capture.flush();
        expect(captured, 'the same answers under the capture').toEqual(plain);
        const posted = (producerId: number) => (db.prepare(`SELECT key FROM main.${DEPENDENCY_POSTINGS}
          WHERE producer = ? AND kind = 'source' ORDER BY key`).all(producerId) as Array<{ key: string }>).map(row => row.key);
        for (const ref of refs) {
          expect(posted(ref.rowId!), `${ref.referenceName}: the files its usings come from`)
            .toEqual(expect.arrayContaining(['Pages/List.razor', 'Pages/_Imports.razor']));
        }
      } finally { db.close(); }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 120_000);
});
