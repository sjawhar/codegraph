/**
 * The passes with no settler before c3 as partitioners by item (INFRA-6812 R9,
 * PR c3, D6 step 3, design 3.5; group G3: closureCollEdges, pascalEdges,
 * goGrpcEdges, ginEdges, celeryEdges, goframeEdges). The pass table's meeting
 * edit meets a partition through its stored reads; these cases reach the other
 * defects a partitioner can have. For each pass:
 * - registry: the pass's registry evaluator has a `partitioner`; the base stores
 *   its item partitions (never the default evaluator's whole-run `'*'`), one
 *   `SYNTH_PASS_PAIR_KIND` row per proposed pair, and only `language-kind` reads
 *   in `'#domain'`;
 * - each case: an edit of the pass-table fixture, synced in its own checkout of
 *   one base, stays keyed, evaluates exactly the partitions the case names (the
 *   met partitions plus `candidates`), runs no whole-graph synthesis, and the
 *   published overlay equals a fresh index of the edited tree. The cases: a
 *   partition the change creates or an item it adds (named only by
 *   `candidates`), an item deleted or moved (met through the partition's own
 *   reads);
 * - growth: the candidates case with 2, 4 and 8 copies of the fixture in the
 *   background evaluates the same partitions at every size.
 * A partition named by a struct is its node id, computed from its file, kind,
 * name and line as the extractor makes it; each case checks that the id is a
 * node of the base or of the edited tree, so a wrong line is UNKNOWN, not a pass.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { generateNodeId } from '../src/extraction/tree-sitter-helpers';
import { DOMAIN_PARTITION, RECEIPT_PARTITION, SYNTH_PASS_BOUNDARY } from '../src/resolution/synthesis-pass-constants';
import { synthPassEvaluators, WHOLE_RUN_PARTITION } from '../src/resolution/synthesis-pass-evaluators';
import { SYNTH_PASS_PAIR_KIND } from '../src/shared/scoped-synthesis';
import { generationDirectory, openSharedIndex } from '../src/shared/store';
import type { DerivedRead } from '../src/shared/resolution-dependencies';
import { expectedRedTableTest, expectedRedTest } from './expected-red';
import { C3_PASS_FIXTURES } from './shared-synthesis-pass-fixtures';
import {
  allDerivedReads, baseAndInit, fixtureFiles, freshIndex, keyedOnly, measuredSync, message, routesText, secondCheckout,
  sharedFixture, writeFiles, type Files, type MeasuredSync,
} from './shared-synthesis-pass-harness';

const EXPECTED_RED = {};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

/** A partition: its name, or the Go struct whose node id names it. */
type PartitionRef = string | { readonly struct: string; readonly file: string; readonly line: number };

interface ItemCase {
  readonly title: string;
  readonly edit: Files;
  /** The partitions the edit must evaluate: its met partitions plus the partitioner's candidates. */
  readonly evaluated: readonly PartitionRef[];
}

interface ItemPass {
  /** The `SYNTH_PASSES` name; its base files are its pass-table fixture's. */
  readonly pass: string;
  readonly cases: readonly ItemCase[];
  /** The title of the case the growth row repeats with a growing background. */
  readonly growth: string;
}

const partitionName = (ref: PartitionRef) => typeof ref === 'string' ? ref : generateNodeId(ref.file, 'struct', ref.struct, ref.line);

/** The pass-table fixture's text of `file` with `from` replaced by `to` (UNKNOWN when `from` is not in it). */
function edited(pass: string, file: string, from: string, to: string): string {
  const text = C3_PASS_FIXTURES[pass]?.files[file];
  if (text === undefined || !text.includes(from)) throw new Error(`UNKNOWN: the ${pass} fixture's ${file} holds no ${JSON.stringify(from)}`);
  return text.replace(from, to);
}

const STREAM_SWIFT = 'class Stream {\n    var sinks: [() -> Void] = []\n\n    func flush() {\n        sinks.forEach { $0() }\n    }\n\n' +
  '    func attach(_ sink: @escaping () -> Void) {\n        sinks.append(sink)\n    }\n}\n';
const GRPC_TRANSFER = 'func (UnimplementedMsgServer) Transfer(ctx context.Context, req *MsgSend) (*MsgSendResponse, error) { return nil, nil }\n';
const GOFRAME_ADD_HANDLER = '\nfunc (c *sysDeptController) Add(ctx context.Context, req *system.DeptAddReq) (res *system.DeptAddRes, err error) {\n\treturn\n}\n';

const ITEM_PASSES: readonly ItemPass[] = [
  {
    pass: 'closureCollEdges',
    cases: [
      {
        title: 'a field that a new file dispatches and fills is named by candidates',
        edit: { 'Stream.swift': STREAM_SWIFT },
        evaluated: ['sinks'],
      },
      {
        title: 'a registrar that moves to another field re-runs the old field and names the new one',
        edit: { 'DataRequest.swift': edited('closureCollEdges', 'DataRequest.swift', 'validators.append', 'handlers.append') },
        evaluated: ['handlers', 'validators'],
      },
      {
        title: 'a deleted dispatcher is met through the reads of every field its file holds',
        edit: { 'Request.swift': edited('closureCollEdges', 'Request.swift', '    func didCompleteTask() {\n        validators.forEach { $0() }\n    }\n\n', '') },
        evaluated: ['handlers', 'validators'],
      },
    ],
    growth: 'a field that a new file dispatches and fills is named by candidates',
  },
  {
    pass: 'pascalEdges',
    cases: [
      {
        title: 'a new form is named by candidates',
        edit: {
          'UFRMNew.pas': "unit UFRMNew;\n\ninterface\n\nuses Forms;\n\ntype\n  TFRMNew = class(TForm)\n  end;\n\nimplementation\n\n{$R *.dfm}\n\nend.\n",
          'UFRMNew.dfm': "object FRMNew: TFRMNew\n  Caption = 'New'\nend\n",
        },
        evaluated: ['UFRMNew.dfm'],
      },
      {
        // Not a deleted unit: removing a Pascal class activates ifaceEdges, which has no partitioner (Job c3-g3-item1).
        title: 'a new form with no unit is named by candidates and proposes nothing',
        edit: { 'UFRMSolo.dfm': "object FRMSolo: TFRMSolo\n  Caption = 'Solo'\nend\n" },
        evaluated: ['UFRMSolo.dfm'],
      },
    ],
    growth: 'a new form is named by candidates',
  },
  {
    pass: 'goGrpcEdges',
    cases: [
      {
        title: 'a new implementer is named by candidates',
        // Not mock_server.go: isGeneratedFile counts a mock_ file as generated, so it implements nothing (Job c3-g3-item1).
        edit: { 'alt_server.go': 'package bank\n\ntype altServer struct{}\n\n' +
          'func (m altServer) Send(ctx context.Context, req *MsgSend) (*MsgSendResponse, error) {\n  return nil, nil\n}\n' },
        evaluated: [{ struct: 'altServer', file: 'alt_server.go', line: 3 }],
      },
      {
        title: "a stub that gains an RPC its implementer lacks is met through the implementer's reads",
        edit: { 'tx_grpc.pb.go': `${C3_PASS_FIXTURES.goGrpcEdges?.files['tx_grpc.pb.go'] ?? ''}${GRPC_TRANSFER}` },
        evaluated: [{ struct: 'msgServer', file: 'msg_server.go', line: 3 }],
      },
    ],
    growth: 'a new implementer is named by candidates',
  },
  {
    pass: 'ginEdges',
    cases: [
      {
        title: 'a new registration file is named by candidates',
        edit: { 'routes.go': 'package gin\n\nfunc Recovery(c *Context) {}\n\nfunc routes() {\n\te := &Engine{}\n\te.GET("/health", Recovery)\n}\n' },
        evaluated: ['chain'],
      },
      {
        title: "a deleted dispatcher is met through the chain's reads",
        edit: { 'gin.go': edited('ginEdges', 'gin.go', '\tfor c.index < int8(len(c.handlers)) {\n\t\tc.handlers[c.index](c)\n\t\tc.index++\n\t}\n', '') },
        evaluated: ['chain'],
      },
    ],
    growth: 'a new registration file is named by candidates',
  },
  {
    pass: 'celeryEdges',
    cases: [
      {
        title: 'a dispatch that moves to a new file re-runs the old file and names the new one',
        edit: {
          'views.py': edited('celeryEdges', 'views.py', '    send_email.delay(req.addr)\n', '    return req\n'),
          // In a new directory: a new top-level module took the initial exact replay (Job c3-g3-item1).
          'svc/api.py': 'from tasks import send_email\n\n\ndef api_send(addr):\n    send_email.delay(addr)\n',
        },
        evaluated: ['svc/api.py', 'views.py'],
      },
      {
        title: "a renamed task is met through the dispatching files' reads",
        edit: { 'tasks.py': edited('celeryEdges', 'tasks.py', 'def send_email(to):', 'def send_mail(to):') },
        evaluated: ['jobs.py', 'views.py'],
      },
    ],
    growth: 'a dispatch that moves to a new file re-runs the old file and names the new one',
  },
  {
    pass: 'goframeEdges',
    cases: [
      {
        title: "a new route and its handler are named by candidates (each pointer type of the handler's signature)",
        edit: {
          'api/system/dept.go': `${C3_PASS_FIXTURES.goframeEdges?.files['api/system/dept.go'] ?? ''}\ntype DeptDelReq struct {\n` +
            '\tg.Meta `path:"/dept/del" method:"post"`\n\tId     int\n}\ntype DeptDelRes struct{}\n',
          'internal/controller/dept.go': `${C3_PASS_FIXTURES.goframeEdges?.files['internal/controller/dept.go'] ?? ''}\n` +
            'func (c *sysDeptController) Del(ctx context.Context, req *system.DeptDelReq) (res *system.DeptDelRes, err error) {\n\treturn\n}\n',
        },
        evaluated: ['DeptDelReq', 'DeptDelRes'],
      },
      {
        title: "a deleted handler is met through its request type's reads, and names its pointer types",
        edit: { 'internal/controller/dept.go': edited('goframeEdges', 'internal/controller/dept.go', GOFRAME_ADD_HANDLER, '') },
        evaluated: ['DeptAddReq', 'DeptAddRes'],
      },
    ],
    growth: "a new route and its handler are named by candidates (each pointer type of the handler's signature)",
  },
];

const SIZES = [2, 4, 8] as const;

interface CaseRun {
  readonly sync: MeasuredSync;
  readonly parity: string;
  /** The struct partitions the case names that are nodes of neither the base nor the edited tree. */
  readonly unknownNodes: string[];
}

interface ItemRun {
  readonly base: DerivedRead[];
  readonly cases: ReadonlyMap<string, CaseRun>;
}

const runs = new Map<string, Promise<ItemRun>>();

function itemRun(item: ItemPass): Promise<ItemRun> {
  let run = runs.get(item.pass);
  if (!run) runs.set(item.pass, run = measureItemPass(item));
  return run;
}

function fixtureOf(pass: string) {
  const fixture = C3_PASS_FIXTURES[pass];
  if (!fixture) throw new Error(`UNKNOWN: no pass-table fixture for ${pass}`);
  return fixture;
}

function hasNode(db: SqliteDatabase, id: string): boolean {
  return db.prepare('SELECT 1 FROM nodes WHERE id = ?').get(id) !== undefined;
}

/** One base of the pass's fixture; each case in its own checkout, with a fresh index of its edited tree. */
async function measureItemPass(item: ItemPass): Promise<ItemRun> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-item-partitioners-'));
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    const shared = sharedFixture(directory, `github.com/example/item-${item.pass.toLowerCase()}`, fixtureFiles(fixtureOf(item.pass)));
    const targets = new Map<string, string>();
    for (const [i, one] of item.cases.entries()) targets.set(one.title, await freshIndex(shared, `target-${i}`, one.edit));
    const { generation } = await baseAndInit(shared);
    const baseDb = createDatabase(path.join(generationDirectory(shared.checkout.repoDir, generation), 'codegraph.db'), { readOnly: true }).db;
    let base: DerivedRead[];
    const cases = new Map<string, CaseRun>();
    try {
      base = allDerivedReads(baseDb, 'main').filter(read => read.pass === item.pass);
      for (const [i, one] of item.cases.entries()) {
        const checkout = await secondCheckout(shared, `case-${i}`, generation);
        writeFiles(checkout.root, one.edit);
        const sync = await measuredSync(checkout, generation);
        const target = createDatabase(targets.get(one.title)!, { readOnly: true }).db;
        let parity = 'not compared';
        try {
          const unknownNodes = one.evaluated.filter(ref => typeof ref !== 'string').map(partitionName)
            .filter(id => !hasNode(baseDb, id) && !hasNode(target, id));
          if (sync.refused === undefined) {
            const { connection, status } = openSharedIndex(checkout);
            try {
              if (!connection) throw new Error(`the published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
              compareRows(target, connection.getDb(), 'temp', `${item.pass} ${one.title}`, { published: true, zero: ['unresolved_refs'] });
              parity = 'equal';
            } catch (error) {
              parity = `differs: ${message(error)}`;
            } finally {
              connection?.close();
            }
          }
          cases.set(one.title, { sync, parity, unknownNodes });
        } finally { target.close(); }
      }
    } finally { baseDb.close(); }
    return { base, cases };
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function passWork(sync: MeasuredSync, pass: string) {
  const work = sync.runs[0]?.synthesis?.passes?.[pass];
  if (!work) throw new Error(`UNKNOWN: no ReplayWork.synthesis.passes.${pass}; routes ${routesText(sync)}; refused ${sync.refused ?? 'no'}`);
  return work;
}

/** Keyed, no whole-graph synthesis, and the pass evaluated exactly `wanted`, in one evaluator call. */
function checkScoped(pass: string, sync: MeasuredSync, wanted: readonly PartitionRef[]): string[] {
  const problems: string[] = [];
  if (!keyedOnly(sync)) {
    problems.push(`not keyed: routes ${routesText(sync)}; refused ${sync.refused ?? 'no'}`);
    return problems;
  }
  if (sync.wholeGraphCalls !== 0) problems.push(`whole-graph synthesis calls ${sync.wholeGraphCalls}`);
  const work = passWork(sync, pass);
  const names = wanted.map(partitionName).sort();
  const evaluated = [...work.partitionsEvaluated ?? []].sort();
  const selected = [...work.partitionsSelected ?? []].sort();
  if (JSON.stringify(evaluated) !== JSON.stringify(names)) problems.push(`evaluated ${JSON.stringify(evaluated)}, wanted ${JSON.stringify(names)}`);
  if (JSON.stringify(evaluated) !== JSON.stringify(selected)) problems.push(`evaluated ${JSON.stringify(evaluated)} is not the selected ${JSON.stringify(selected)}`);
  if ((work.evaluatorCalls ?? 0) !== (names.length ? 1 : 0)) problems.push(`evaluator calls ${work.evaluatorCalls ?? 'absent'}`);
  return problems;
}

for (const item of ITEM_PASSES) {
  test.runIf(process.platform === 'linux')(`${item.pass}: the registry evaluator is a partitioner, and the base stores item partitions and a narrowed domain`, async () => {
    const evaluator = synthPassEvaluators().find(candidate => candidate.pass === item.pass);
    if (!evaluator) throw new Error(`UNKNOWN: no registry evaluator for ${item.pass}`);
    const run = await itemRun(item);
    const problems: string[] = [];
    if (!evaluator.partitioner) problems.push('the registry evaluator has no partitioner');
    const own = run.base.filter(read => read.boundary === SYNTH_PASS_BOUNDARY);
    const items = new Set(own.map(read => read.partition).filter(partition => partition !== RECEIPT_PARTITION && partition !== DOMAIN_PARTITION));
    if (items.size === 0) problems.push(`no item partition in the base under ${SYNTH_PASS_BOUNDARY}`);
    if (items.has(WHOLE_RUN_PARTITION)) problems.push(`the default evaluator's whole-run partition '${WHOLE_RUN_PARTITION}' is in the base`);
    if (!own.some(read => read.lookupKind === SYNTH_PASS_PAIR_KIND)) problems.push(`no ${SYNTH_PASS_PAIR_KIND} row in the base`);
    const domain = own.filter(read => read.partition === DOMAIN_PARTITION);
    if (domain.length === 0) problems.push(`no read in ${DOMAIN_PARTITION}`);
    const wide = domain.filter(read => read.lookupKind !== 'language-kind');
    if (wide.length) problems.push(`domain reads that are not language-kind: ${JSON.stringify(wide.map(read => [read.lookupKind, read.lookupKey]))}`);
    if (problems.length) throw new Error(problems.join('; '));
  }, 600_000);

  for (const one of item.cases) {
    test.runIf(process.platform === 'linux')(`${item.pass}: ${one.title}: keyed, the named partitions, parity with a fresh index`, async () => {
      const run = await itemRun(item);
      const measured = run.cases.get(one.title);
      if (!measured) throw new Error(`UNKNOWN: the case ${one.title} did not run`);
      if (measured.unknownNodes.length) throw new Error(`UNKNOWN: partitions that name no node of the base or the edited tree: ${JSON.stringify(measured.unknownNodes)}`);
      const problems = checkScoped(item.pass, measured.sync, one.evaluated);
      if (measured.parity !== 'equal') problems.push(`parity ${measured.parity}`);
      if (problems.length) throw new Error(problems.join('; '));
    }, 600_000);
  }

  test.runIf(process.platform === 'linux')(`${item.pass}: growth: ${item.growth} with a growing background evaluates the same partitions`, async () => {
    const grown = item.cases.find(one => one.title === item.growth);
    if (!grown) throw new Error(`UNKNOWN: no case ${item.growth}`);
    const problems: string[] = [];
    const seen: string[][] = [];
    for (const size of SIZES) {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-item-growth-'));
      vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
      try {
        const files: Files = { ...fixtureFiles(fixtureOf(item.pass)) };
        const own = fixtureOf(item.pass).files;
        for (let copy = 0; copy < size; copy++) {
          for (const [file, text] of Object.entries(own)) files[`zz_background_${copy}/${file}`] = text;
        }
        const shared = sharedFixture(directory, `github.com/example/item-growth-${item.pass.toLowerCase()}-${size}`, files);
        const { generation } = await baseAndInit(shared);
        const checkout = await secondCheckout(shared, 'grow', generation);
        writeFiles(checkout.root, grown.edit);
        const sync = await measuredSync(checkout, generation);
        for (const problem of checkScoped(item.pass, sync, grown.evaluated)) problems.push(`at ${size}: ${problem}`);
        if (keyedOnly(sync)) seen.push([...passWork(sync, item.pass).partitionsEvaluated ?? []]);
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }
    console.log(`C3_ITEM_GROWTH ${item.pass} ${JSON.stringify(seen)}`);
    if (problems.length) throw new Error(problems.join('; '));
  }, 900_000);
}
