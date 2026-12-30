import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import CodeGraph from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import * as emitter from '../src/resolution/event-emitter-synthesizer';
import { attachImmutableBase } from '../src/shared/attachment';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as synthesis from '../src/shared/replay-bundle-synthesis';
import { attachPriorOverlay } from '../src/shared/replay-extraction';
import { openPriorSynthesisProposals } from '../src/shared/replay-synthesis-proposals';
import * as replay from '../src/shared/replay';
import { seekDerivedReadsByPartition } from '../src/shared/resolution-dependencies';
import * as snapshots from '../src/shared/snapshot';
import { generationDirectory, openSharedIndex, overlayPath } from '../src/shared/store';
import { compareSynthesisProposalOrders, openSynthesisProposalReceipt, type SynthesisProposalReceipt } from '../src/shared/synthesis-proposals';
import type { Edge } from '../src/types';

const repo = 'github.com/example/synthesis-work-growth';
const registry = SYNTH_PASSES.map(({ name }) => name);
const { EMITTER_BOUNDARY, EMITTER_FILE, EMITTER_PASS } = emitter;
const sendFile = 'send.ts';
const originalSend = "import { bus } from './bus';\nexport function send() { bus.emit('zulu'); bus.emit('alpha'); }\n";
const editedSend = originalSend.replace("'zulu'); bus.emit('alpha'", "'alpha'); bus.emit('zulu'");
const write = (root: string, file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
const isBackground = (file: string) => file.startsWith('background-');

async function fixture(directory: string, background: number, fanout: number) {
  const root = path.join(directory, 'keyed');
  const full = path.join(directory, 'whole');
  const config = path.join(directory, 'config');
  const store = path.join(directory, 'store');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  write(path.join(config, 'codegraph'), 'shared.json', JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  write(root, 'bus.ts', "import { EventEmitter } from 'events';\nexport const bus = new EventEmitter();\n");
  write(root, sendFile, originalSend);
  for (let i = 0; i < fanout; i++) {
    write(root, `listen-${i}.ts`, `import { bus } from './bus';\nexport function receive${i}() {}\n` +
      `bus.on('zulu', receive${i});\nbus.on('alpha', receive${i});\n`);
  }
  for (let i = 0; i < background; i++) {
    const id = String(i).padStart(2, '0');
    write(root, `background-${id}.ts`, "import { EventEmitter } from 'events';\n" +
      `const archiveBus${id} = new EventEmitter();\n` +
      `function archiveHelper${id}() {}\n` +
      `export function archiveHandler${id}() { archiveHelper${id}(); }\n` +
      `archiveBus${id}.on('archive-${id}', archiveHandler${id});\n` +
      `export function archiveSend${id}() { archiveBus${id}.emit('archive-${id}'); }\n`);
  }
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  git(root, ['-c', 'core.autocrlf=false', 'clone', '-q', root, full]);
  git(full, ['remote', 'set-url', 'origin', `https://${repo}.git`]);
  const keyed = sharedCheckout(root);
  const whole = sharedCheckout(full);
  if (!keyed || !whole) throw new Error('The fixture checkouts did not select the shared repository');
  const { generation } = await buildBase(repo);
  for (const checkout of [keyed, whole]) expect(await initShared(checkout)).toBe(generation);
  return { keyed, whole, generation, base: path.join(generationDirectory(keyed.repoDir, generation), 'codegraph.db') };
}

interface EmitterCall {
  source: string;
  target: string;
  sourceFile: string;
  targetFile: string;
  sourceName: string;
  targetName: string;
  kind: Edge['kind'];
  line: number;
  column: number | null;
  provenance: Edge['provenance'];
  metadata: { synthesizedBy: string; event: string; registeredAt: string };
}

function emitterCalls(db: SqliteDatabase) {
  return db.prepare(`SELECT e.source, e.target, s.file_path AS sourceFile, t.file_path AS targetFile,
      s.name AS sourceName, t.name AS targetName, e.kind, e.line, e.col AS column, e.provenance, e.metadata
    FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE e.kind = 'calls' AND json_extract(e.metadata, '$.synthesizedBy') = 'event-emitter'
    ORDER BY sourceFile, targetFile, sourceName, targetName`).all()
    .map(({ metadata, ...key }) => ({ ...key, metadata: JSON.parse(metadata) })) as EmitterCall[];
}

function expectProposals(receipt: SynthesisProposalReceipt | undefined, call: EmitterCall, channels: readonly string[], send: string) {
  const proposals = receipt?.seek(call.source, call.target);
  expect(proposals, `${call.sourceFile} → ${call.targetFile} proposal receipt`).toHaveLength(channels.length);
  const ordered = [...proposals!].sort((a, b) => compareSynthesisProposalOrders(a.order!, b.order!));
  expect(ordered.map(({ pass, edge, order }) => ({
    pass, partition: order?.partition, file: order?.file, offset: order?.offset,
    source: edge.source, target: edge.target, kind: edge.kind, line: edge.line,
    column: edge.column ?? null, provenance: edge.provenance, metadata: edge.metadata,
  }))).toEqual(channels.map(event => ({
    pass: EMITTER_PASS, partition: event, file: call.sourceFile, offset: send.indexOf(`.emit('${event}')`),
    source: call.source, target: call.target, kind: 'calls', line: call.line, column: null, provenance: 'heuristic',
    metadata: { ...call.metadata, event, registeredAt: call.sourceFile === sendFile
      ? `${call.targetFile}:${event === 'zulu' ? 3 : 4}` : call.metadata.registeredAt },
  })));
  return ordered.length;
}

function readBase(base: string, root: string, background: number, fanout: number) {
  const db = createDatabase(base, { readOnly: true }).db;
  try {
    const files: string[] = db.prepare("SELECT path FROM files WHERE path GLOB 'background-*.ts' ORDER BY path").all().map(row => row.path);
    const references = db.prepare(`SELECT file_path AS file, count(*) AS n FROM raw_unresolved_refs
      WHERE file_path GLOB 'background-*.ts' AND reference_kind = 'calls' GROUP BY file_path ORDER BY file`).all();
    const receipt = openSynthesisProposalReceipt(db, registry, 'main');
    const calls = emitterCalls(db);
    const archive = calls.filter(call => isBackground(call.sourceFile));
    const foreground = calls.filter(call => call.sourceFile === sendFile);
    expect(files).toHaveLength(background);
    expect(references.map(row => row.file)).toEqual(files);
    expect(archive.map(call => call.sourceFile)).toEqual(files);
    let proposals = 0;
    let postingRows = 0;
    for (const call of archive) {
      const id = call.sourceFile.slice('background-'.length, -'.ts'.length);
      const event = `archive-${id}`;
      expect(call).toMatchObject({ sourceName: `archiveSend${id}`, targetName: `archiveHandler${id}`,
        targetFile: call.sourceFile, line: 6, column: null, provenance: 'heuristic',
        metadata: { synthesizedBy: 'event-emitter', event, registeredAt: `${call.sourceFile}:5` } });
      proposals += expectProposals(receipt, call, [event], fs.readFileSync(path.join(root, call.sourceFile), 'utf8'));
      const reads = [...seekDerivedReadsByPartition(db, 'main', EMITTER_BOUNDARY, EMITTER_PASS, event)];
      expect(reads).toContainEqual({ boundary: EMITTER_BOUNDARY, pass: EMITTER_PASS, partition: event,
        lookupKind: EMITTER_FILE, lookupKey: call.sourceFile, empty: false });
      postingRows += reads.length;
    }
    expect(foreground).toHaveLength(fanout);
    for (const [i, call] of foreground.entries()) {
      expect(call).toMatchObject({ sourceName: 'send', targetName: `receive${i}`, targetFile: `listen-${i}.ts`,
        line: 2, column: null, provenance: 'heuristic', metadata: { synthesizedBy: 'event-emitter', event: 'zulu',
          registeredAt: `listen-${i}.ts:3` } });
      expectProposals(receipt, call, ['zulu', 'alpha'], originalSend);
    }
    return { files, archive, foreground, population: { parsedFiles: files.length,
      rawCallReferences: references.reduce((sum, row) => sum + row.n, 0), activeChannels: archive.length,
      archivedProposals: proposals, archivedPartitionPostings: postingRows } };
  } finally { db.close(); }
}

async function observeSync(checkout: SharedCheckout, generation: string, forceWhole: boolean) {
  write(checkout.root, sendFile, editedSend);
  expect(git(checkout.root, ['diff', '--name-only']).trim()).toBe(sendFile);
  const run = replay.replayOverlay;
  const measure = vi.spyOn(replay, 'replayOverlay').mockImplementation(options =>
    run({ ...options, measureReplayWork: true, ...(forceWhole ? { forceExactReplay: true } : {}) }));
  const resolve = vi.spyOn(ReferenceResolver.prototype, 'resolveOne');
  const settle = vi.spyOn(synthesis, 'settleBundleSynthesis');
  const lateSnapshot = vi.spyOn(snapshots, 'snapshot');
  const evaluate = emitter.eventEmitterEdges;
  const emitterReads: string[] = [];
  const evaluateSpy = vi.spyOn(emitter, 'eventEmitterEdges').mockImplementation(async (queries, context, yieldNow, capture, scope) => {
    const readFile = context.readFile.bind(context);
    const read = vi.spyOn(context, 'readFile').mockImplementation(file => {
      emitterReads.push(file);
      return readFile(file);
    });
    try { return await evaluate(queries, context, yieldNow, capture, scope); }
    finally { read.mockRestore(); }
  });
  try {
    expect(await syncShared(checkout)).toBe(generation);
    expect(measure).toHaveBeenCalledTimes(1);
    const options = measure.mock.calls[0]![0];
    const result = await measure.mock.results[0]!.value;
    const publication = result.publication?.work;
    const [settled] = await Promise.allSettled(settle.mock.results.map(({ value }) => value));
    const settlement = settled?.status === 'fulfilled' ? settled.value : undefined;
    const replacements = settlement?.proposalReplacements.filter(update => update.pass === EMITTER_PASS) ?? [];
    const partitions = settlement?.derivedPartitions.filter(update => update.pass === EMITTER_PASS) ?? [];
    const attempts = resolve.mock.calls.map(([ref]) =>
      [ref.filePath, ref.referenceKind, ref.referenceName, ref.line, ref.column] as const);
    const emitterScopes = evaluateSpy.mock.calls.map(([, , , , scope]) => scope
      ? [...scope].map(([file, channels]) => ({ file, channels: [...channels].sort() })).sort((a, b) => a.file.localeCompare(b.file))
      : null);
    return { result, attempts, emitterReads, emitterScopes, settlements: settle.mock.calls.length,
      settlementError: settled?.status === 'rejected' ? String(settled.reason) : undefined,
      derivedKeys: partitions.map(({ partition }) => partition).sort(),
      discovery: { ...options.discovery, verificationInputs: options.verificationInputs.length,
        sourcePaths: result.sourcePaths.length },
      revalidation: lateSnapshot.mock.results.map(({ value }) => ({
        inputs: value.inputs.length, sourcePaths: value.sourcePaths.length,
      })),
      sourceVerification: publication?.source,
      scopedWork: { dependency: result.replayWork.dependencyExecution, emitter: settlement?.work.emitter,
        derivedPostings: settlement?.work.derivedPostings, priorProposals: settlement?.work.priorProposals,
        emitterDerivedReads: partitions.reduce((sum, partition) => sum + partition.reads.length, 0),
        emitterProposals: replacements.reduce((sum, replacement) => sum + replacement.proposals.length, 0),
        synthesisWrites: settlement?.writes, edgeWrites: publication?.tables.edges?.written,
        candidateRows: result.replayWork.sealEdgesVisited, receipt: publication?.tables.overlay_input_receipt },
      wholeWork: { rawVisits: result.replayWork.rawReferencesVisited, sealReferenceVisits: result.replayWork.sealReferencesVisited,
        sealEdgeVisits: result.replayWork.sealEdgesVisited, emitterReadVisits: emitterReads.length,
        emitterArchiveReadFiles: new Set(emitterReads.filter(isBackground)).size } };
  } finally {
    evaluateSpy.mockRestore(); lateSnapshot.mockRestore(); settle.mockRestore(); resolve.mockRestore(); measure.mockRestore();
  }
}

function openPublished(checkout: SharedCheckout, generation: string) {
  const { connection, status } = openSharedIndex(checkout);
  if (!connection) throw new Error(`Could not reopen ${checkout.root} (${status.state})`);
  expect(status).toMatchObject({ state: 'ready', generation, differences: 1 });
  return connection;
}

async function measureArm(directory: string, background: number, fanout: number) {
  const { keyed, whole, generation, base } = await fixture(directory, background, fanout);
  const before = readBase(base, keyed.root, background, fanout);
  const expected = before.foreground.map(call => ({ ...call,
    metadata: { ...call.metadata, event: 'alpha', registeredAt: `${call.targetFile}:4` } }));
  // Run the exact control before the keyed replay of the same base and dirty file.
  const full = await observeSync(whole, generation, true);
  const scoped = await observeSync(keyed, generation, false);
  console.info('Shared emitter work', JSON.stringify({ background, fanout, populations: before.population,
    whole: full.wholeWork, scoped: scoped.scopedWork, resolverCalls: scoped.attempts,
    emitterReadVisits: scoped.emitterReads.length, emitterScopes: scoped.emitterScopes,
    discovery: { whole: full.discovery, scoped: scoped.discovery },
    revalidation: { whole: full.revalidation, scoped: scoped.revalidation }, sourceVerification: scoped.sourceVerification,
    settlementError: scoped.settlementError, publicationFallback: scoped.result.replayWork.sparsePublicationFallback }));

  const exact = openPublished(whole, generation);
  const candidate = openPublished(keyed, generation);
  try {
    expect(full.result.replayWork.grouped).toBe(false);
    expect(full.result.publication).toBeUndefined();
    expect(full.emitterScopes).toEqual([null]);
    expect([...new Set(full.emitterReads.filter(isBackground))].sort()).toEqual(before.files);
    expect(emitterCalls(exact.getDb())).toEqual([...before.archive, ...expected]);
    expect(emitterCalls(candidate.getDb())).toEqual(emitterCalls(exact.getDb()));

    const fresh = path.join(directory, 'fresh');
    fs.mkdirSync(fresh);
    for (const file of git(keyed.root, ['ls-files']).trim().split('\n')) {
      fs.copyFileSync(path.join(keyed.root, file), path.join(fresh, file));
    }
    const oracle = await CodeGraph.init(fresh, { silent: true });
    try {
      expect(await oracle.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
      compareRows(oracle['db'].getDb(), candidate.getDb(), 'temp', 'reopened emitter growth', { only: ['edges'], ordered: true });
    } finally { oracle.close(); }
  } finally { candidate.close(); exact.close(); }

  expect.soft(scoped.result.replayWork.dependencyExecution).toMatchObject({ route: 'keyed', donorBytes: 0 });
  expect.soft(scoped.result.publication?.kind).toBe('patched');
  expect.soft(scoped.settlements).toBe(1);
  expect.soft(scoped.derivedKeys).toEqual(['alpha', 'zulu']);
  expect.soft(scoped.scopedWork.emitter?.wholeFileInventoryReaders).toBe(0);
  const members = [sendFile, ...expected.map(call => call.targetFile)].sort();
  expect.soft(scoped.emitterScopes).toEqual([members.map(file => ({ file, channels: ['alpha', 'zulu'] }))]);
  expect.soft([...new Set(scoped.emitterReads)].sort()).toEqual(members);
  expect.soft(scoped.scopedWork.dependency?.exactAttempts).toBe(scoped.attempts.length);
  expect.soft(scoped.attempts.filter(([file, kind]) => file === sendFile && kind === 'calls')
    .map(([, , name]) => name)).toEqual(['bus.emit', 'bus.emit']);
  expect.soft(scoped.attempts.filter(([file]) => file && isBackground(file)).length,
    'resolver attempts in unrelated archive files').toBe(0);
  expect.soft(scoped.discovery.paths).toEqual([sendFile]);
  expect.soft(full.discovery.paths).toEqual([sendFile]);
  expect.soft(scoped.revalidation).toEqual([{ inputs: scoped.discovery.verificationInputs, sourcePaths: scoped.discovery.sourcePaths }]);
  const reader = createDatabase(':memory:').db;
  try {
    attachImmutableBase(reader, base);
    attachPriorOverlay(reader, overlayPath(keyed));
    const receipt = openPriorSynthesisProposals(reader, registry);
    if (scoped.result.publication?.kind === 'patched') {
      for (const call of expected) expectProposals(receipt, call, ['alpha', 'zulu'], editedSend);
    }
  } finally { reader.close(); }
  return { population: before.population, liveFanout: before.foreground.length, full, scoped };
}

function expectGrowth(values: number[], label: string) {
  let previous = 0;
  for (const value of values) {
    expect.soft(value, label).toBeGreaterThan(previous);
    previous = value;
  }
}

// Five pairs of real indexes can exceed two minutes on a shared test runner.
it.runIf(process.platform === 'linux')('bounds shared emitter work by dirty inputs and live channel fanout', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-synthesis-work-growth-'));
  // This follows the source-only winner fixture. Ranked search is outside the measured path.
  const scorer = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    const small = await measureArm(path.join(scratch, 'background-2'), 2, 1);
    const medium = await measureArm(path.join(scratch, 'background-8'), 8, 1);
    const large = await measureArm(path.join(scratch, 'background-24'), 24, 1);
    const fanout3 = await measureArm(path.join(scratch, 'fanout-3'), 2, 3);
    const fanout5 = await measureArm(path.join(scratch, 'fanout-5'), 2, 5);
    const sizes = [small, medium, large];
    for (const metric of Object.keys(small.population) as Array<keyof typeof small.population>) {
      expectGrowth(sizes.map(arm => arm.population[metric]), metric);
    }
    expectGrowth(sizes.map(arm => arm.full.wholeWork.emitterReadVisits), 'whole emitter source read visits');
    expectGrowth(sizes.map(arm => arm.full.wholeWork.rawVisits), 'whole raw reference visits');
    expectGrowth(sizes.map(arm => arm.scoped.discovery.verificationInputs), 'discovery input population');
    for (const { scoped } of sizes) {
      expect.soft(scoped.attempts).toEqual(small.scoped.attempts);
      expect.soft(scoped.emitterReads).toEqual(small.scoped.emitterReads);
      expect.soft(scoped.scopedWork).toEqual(small.scoped.scopedWork);
      const work = scoped.scopedWork;
      for (const counter of [work.dependency?.exactAttempts, work.dependency?.producerVisits, work.dependency?.postingReads,
        work.emitter?.partitions, work.emitter?.files, work.emitter?.postingRows, work.derivedPostings?.postingRowsRead,
        work.priorProposals?.baseRows, work.emitterDerivedReads, work.emitterProposals, work.synthesisWrites,
        work.edgeWrites, work.receipt?.written]) {
        expect.soft(counter).toBeGreaterThan(0);
      }
    }
    const fanouts = [small, fanout3, fanout5]; // Each competing event has at most five handlers. The cap is six.
    expectGrowth(fanouts.map(arm => arm.liveFanout), 'live handlers of each competing event');
    for (const arm of fanouts) {
      expect.soft(arm.population).toEqual(small.population);
      expect.soft(arm.scoped.attempts).toEqual(small.scoped.attempts);
    }
    expectGrowth(fanouts.map(arm => arm.scoped.emitterReads.length), 'scoped emitter source read visits');
    expectGrowth(fanouts.map(arm => arm.scoped.scopedWork.emitter?.postingRows ?? 0), 'scoped emitter posting rows');
    expectGrowth(fanouts.map(arm => arm.scoped.scopedWork.emitterProposals), 'scoped emitter proposals');
    expectGrowth(fanouts.map(arm => arm.scoped.scopedWork.synthesisWrites ?? 0), 'scoped synthesis graph writes');
  } finally {
    scorer.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}, 240_000);
