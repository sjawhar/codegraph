/**
 * Growth test (c) for synthesis (INFRA-6812 R9 repair plan, section 3, step 2,
 * last paragraph; design `c3lead.PAf0Bj/design.md` section 5 row "Growth (c)").
 *
 * A file addition in the background population may not re-run a synthesis pass
 * over its whole domain (ruling 191 item 1): an empty-key read such as
 * `getAllFiles` (`source-order ''`) met by every addition would re-run every
 * partition that made it. For each pass family of the Legion languages (the
 * Legion languages grouped by the gates that ask them together, at run time),
 * the background is SIZES copies of every c3 fixture of the family, each under
 * its own directory, and the edit adds one more file of the family. Per size the
 * sync must stay keyed, run no whole-graph synthesis, and each family pass's
 * evaluations must stay at the smallest size's value; the activity seeks
 * (`replayWork.synthesis.activitySeeks`) may not grow past ACTIVITY_SEEK_GROWTH.
 *
 * Evaluations of a pass P in one sync: the partitions it evaluated
 * (`replayWork.synthesis.passes[P].partitionsEvaluated`), plus, for each
 * whole-graph synthesis call, every partition of P in the base (a whole-graph
 * call evaluates them all). Two controls show the instrument sees growth:
 * - a forced exact replay of the same edit grows the family's evaluations;
 * - a read of `source-order ''` planted in every partition (what an in-partition
 *   `getAllFiles` records) grows them on the keyed route.
 * Each row logs one `C3_SYNTH_GROWTH <title> <json>` line.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import { extractFromSource } from '../src/extraction';
import { detectLanguage, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { C_FN_PTR_PASS } from '../src/resolution/c-fnptr-synthesizer';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import { SynthesisReads } from '../src/resolution/synthesis-reads';
import { SYNTHESIS_ADMISSION_BOUNDARY } from '../src/shared/scoped-synthesis-admission';
import { SYNTHESIS_MEMBERSHIP } from '../src/shared/scoped-synthesis-membership';
import { generationDirectory, openSharedIndex } from '../src/shared/store';
import { expectedRedTableTest, expectedRedTest, type ExpectedRed, type ExpectedRedTable } from './expected-red';
import { C3_PASS_FIXTURES, LEGION_LANGUAGES, synthPassSplit } from './shared-synthesis-pass-fixtures';
import {
  allDerivedReads, baseAndInit, freshIndex, keyedOnly, measuredSync, message, routesText, secondCheckout, sharedFixture, writeFiles,
  type MeasuredSync,
} from './shared-synthesis-pass-harness';

/** Copies of the family's fixtures in the background, per base. */
const SIZES = [2, 4, 8] as const;
/** The activity seeks at the largest size may be at most this factor of the smallest size's. */
const ACTIVITY_SEEK_GROWTH = 1.5;
const RESERVED_PARTITIONS: ReadonlySet<string> = new Set(['', '#domain']);
/** Boundaries whose rows are not a pass's own partitions. */
const NOT_PASS_READS: ReadonlySet<string> = new Set([SYNTHESIS_ADMISSION_BOUNDARY, SYNTHESIS_MEMBERSHIP.boundary]);

const keyedRow = (family: Family) =>
  `synthesis growth (c): a file addition in the ${familyName(family)} background keeps each pass's evaluations flat, no whole-graph synthesis, bounded activity seeks`;
const forcedRow = (family: Family) => `synthesis growth control: a forced exact replay grows the ${familyName(family)} evaluations`;
const plantedRow = (family: Family) => `synthesis growth control: a planted in-partition getAllFiles read grows the ${familyName(family)} evaluations`;
const JOIN_ROW = `synthesis growth (c) join: an added C file that shares a struct.field key with the background re-evaluates exactly the partitions it joins, keyed, with parity with a fresh index`;
/** The suffix every name the added file declares takes, so it shares no name with a background file. */
const ADDED_NAME_SUFFIX = 'Added';
/** Node kinds whose names are not names the file declares in its language. */
const NOT_DECLARED: ReadonlySet<string> = new Set(['file', 'import', 'export', 'route']);

// Expected-red table (INFRA-6812 R9 repair plan, section 1): every pattern is the
// failure seen in Job c3-tab3-red3, and the family names are the ones `families()`
// computes from the c3 fixtures at this head (a family that changes leaves an
// entry that names no test, which the table test reports).
// Rows green at this head, each with its reason:
// - the family row: the c3 fixtures give every Legion language a family;
// - the forced control for c, go, javascript/jsx and tsx/typescript: a forced
//   exact replay runs whole-graph synthesis over base partitions that grow with
//   the background, so the instrument sees the growth;
// - the c keyed row: the added file's names take ADDED_NAME_SUFFIX, so it joins
//   no background partition and cFnPtrEdges stays flat (C3Lead4's decision,
//   10:1xZ); JOIN_ROW measures an added file that joins the background.
// The planted control cannot fail for growth until the planted read lands in a
// pass's own partition on a keyed sync that reports ReplayWork.synthesis.passes.
// Since every pass captures through its evaluator (C3Driver4, Job c3-drv4-i7-m2h)
// the planted read is in a base partition; the control stays red while the
// family's syncs refuse a pass with no partitioner (c, whose cFnPtr settler does
// not read through SynthesisReads, is still UNKNOWN).
const EXPECTED_RED: ExpectedRedTable = growthEntries();
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

function growthEntries(): ExpectedRedTable {
  const c3 = (reason: RegExp): ExpectedRed => ({ pr: 'c3', reason });
  const family = (name: string) => ({ languages: name.split('/'), passes: [] as string[] });
  const refusedEverySize = c3(/^not keyed at 2: \[\{"route":"fallback","reason":"unproved-synthesis-passes: [^"]+"\}\]; refused no; whole-graph synthesis at 2: 1; not keyed at 4: /);
  const plantedRefused = c3(/^not keyed at 2: \[\{"route":"fallback","reason":"unproved-synthesis-passes: [^"]+"\}\]; refused no; not keyed at 4: /);
  return {
    [plantedRow(family('c'))]: c3(/^UNKNOWN: the planted read is in no base partition: \[0,0,0\]$/),
    // No partitioner for goGrpcEdges and ginEdges: every size refuses them.
    [keyedRow(family('go'))]: refusedEverySize,
    [plantedRow(family('go'))]: plantedRefused,
    [keyedRow(family('javascript/jsx'))]: refusedEverySize,
    // The planted read fails derived-edge synthesis before the refusal.
    [plantedRow(family('javascript/jsx'))]: c3(/^not keyed at 2: \[\{"route":"fallback","reason":"failed-derived-edge-synthesis"\}\]; /),
    // celeryEdges has no partitioner: its default evaluator has one whole-run partition at every size.
    [keyedRow(family('python'))]: refusedEverySize,
    [forcedRow(family('python'))]: c3(/^control did not grow: evaluations \[1,1,1\]$/),
    [plantedRow(family('python'))]: plantedRefused,
    [keyedRow(family('tsx/typescript'))]: refusedEverySize,
    [plantedRow(family('tsx/typescript'))]: c3(/^not keyed at 2: \[\{"route":"fallback","reason":"unproved-synthesis-passes: /),
  };
}

/** Every language a gate asks about, whatever the answers. */
const GATE_LANGUAGES: ReadonlySet<string> = new Set(SYNTH_PASSES.flatMap(pass => {
  const asked: string[] = [];
  for (const answer of [false, true]) pass.gate((...ls: string[]) => { asked.push(...ls); return answer; });
  return asked;
}));

/** The gate languages of a c3 fixture's files, when every one is a Legion language (else undefined: the fixture would gate a c4 pass on). */
function legionLanguages(pass: string): Set<string> | undefined {
  const fixture = C3_PASS_FIXTURES[pass];
  if (!fixture) return undefined;
  const languages = new Set(Object.entries(fixture.files).map(([file, text]) => detectLanguage(file, text)).filter(l => GATE_LANGUAGES.has(l)));
  return languages.size > 0 && [...languages].every(l => LEGION_LANGUAGES.has(l)) ? languages : undefined;
}

/**
 * The pass families: the c3 passes whose fixtures hold only Legion gate languages,
 * joined where two fixtures share a language (connected components), each with its
 * languages. Computed from the split and the fixtures at run time.
 */
function families(): { languages: string[]; passes: string[] }[] {
  const groups: { languages: Set<string>; passes: string[] }[] = [];
  for (const pass of synthPassSplit().c3) {
    const languages = legionLanguages(pass);
    if (!languages) continue;
    const joined = groups.filter(group => [...languages].some(l => group.languages.has(l)));
    const merged = { languages: new Set([...languages, ...joined.flatMap(group => [...group.languages])]),
      passes: [...joined.flatMap(group => group.passes), pass] };
    for (const group of joined) groups.splice(groups.indexOf(group), 1);
    groups.push(merged);
  }
  return groups.map(group => ({ languages: [...group.languages].sort(), passes: group.passes }))
    .sort((a, b) => a.languages[0]!.localeCompare(b.languages[0]!));
}

function background(passes: readonly string[], copies: number): Record<string, string> {
  const files: Record<string, string> = {};
  for (let k = 0; k < copies; k++) {
    for (const pass of passes) for (const [file, text] of Object.entries(C3_PASS_FIXTURES[pass]!.files)) files[`bg${k}/${pass}/${file}`] = text;
  }
  return files;
}

/** The first family pass's first file of a family language, in a new directory, as the fixture holds it. */
function joiningFile(passes: readonly string[], family: readonly string[]): [string, string] {
  for (const pass of passes) {
    for (const [file, text] of Object.entries(C3_PASS_FIXTURES[pass]!.files).sort()) {
      if (family.includes(detectLanguage(file, text))) return [`bgnew/${pass}/${file}`, text];
    }
  }
  throw new Error(`UNKNOWN: no file of ${family.join('/')} in the family's fixtures`);
}

/**
 * The added file: `joiningFile` with every name the extractor gives a node in it
 * (not its file, imports, exports or routes) suffixed with ADDED_NAME_SUFFIX
 * wherever it occurs as a whole word, the same rule for every family. So the added
 * file shares no name, and no key made of names (a cFnPtr `struct.field`), with a
 * background file; JOIN_ROW measures an added file that does.
 */
async function addedFile(passes: readonly string[], family: readonly string[]): Promise<[string, string]> {
  const [file, text] = joiningFile(passes, family);
  const language = detectLanguage(file, text);
  await initGrammars();
  await loadGrammarsForLanguages([language]);
  const names = new Set(extractFromSource(file, text, language).nodes
    .filter(node => !NOT_DECLARED.has(node.kind) && /^[A-Za-z_$][\w$]*$/.test(node.name)).map(node => node.name));
  if (names.size === 0) throw new Error(`UNKNOWN: the extractor names nothing in ${file}`);
  const alternatives = [...names].sort((a, b) => b.length - a.length).map(name => name.replace(/\$/g, '\\$'));
  const pattern = new RegExp(`(?<![\\w$])(?:${alternatives.join('|')})(?![\\w$])`, 'g');
  return [file, text.replace(pattern, name => `${name}${ADDED_NAME_SUFFIX}`)];
}

interface Sample {
  readonly size: number;
  readonly route: string;
  readonly keyed: boolean;
  readonly refused?: string;
  readonly wholeGraphCalls: number;
  readonly activitySeeks?: number;
  readonly counter: boolean;
  /** Per family pass: evaluated partitions plus whole-graph calls times its base partitions. */
  readonly evaluations: Record<string, number>;
  readonly basePartitions: Record<string, number>;
  readonly planted?: number;
}

function evaluations(sync: MeasuredSync, passes: readonly string[], basePartitions: Record<string, number>): Record<string, number> {
  const work = sync.runs[0]?.synthesis?.passes;
  return Object.fromEntries(passes.map(pass => [pass,
    (work?.[pass]?.partitionsEvaluated?.length ?? 0) + sync.wholeGraphCalls * (basePartitions[pass] ?? 0)]));
}

/**
 * Plant a `source-order ''` read in every non-reserved partition of a pass's own
 * reads (not the admission or input-membership boundary) that a `SynthesisReads`
 * opens, sync or async; returns the undo.
 */
function plantAllFilesRead(): () => void {
  type Reads = SynthesisReads & { readonly boundary: string };
  type Opener = (this: Reads, partition: string, run: () => unknown) => unknown;
  const prototype = SynthesisReads.prototype as unknown as Record<string, Opener>;
  const spies = (['inPartition', 'inPartitionAsync'] as const).filter(name => typeof prototype[name] === 'function').map(name => {
    const original = prototype[name]!;
    return vi.spyOn(prototype, name).mockImplementation(function (this: Reads, partition: string, run: () => unknown) {
      return original.call(this, partition, () => {
        if (!RESERVED_PARTITIONS.has(partition) && !NOT_PASS_READS.has(this.boundary)) this.read('source-order', '', false);
        return run();
      });
    });
  });
  if (spies.length === 0) throw new Error('UNKNOWN: SynthesisReads opens no partition to plant a read in');
  return () => { for (const spy of spies) spy.mockRestore(); };
}

type Mode = 'keyed' | 'forced' | 'planted';

async function measure(family: readonly string[], passes: readonly string[], size: number, mode: Mode): Promise<Sample> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c3-synth-growth-'));
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const undo = mode === 'planted' ? plantAllFilesRead() : undefined;
  try {
    const shared = sharedFixture(directory, `github.com/example/c3-synth-growth-${family.join('-')}-${size}`, background(passes, size));
    const { generation } = await baseAndInit(shared);
    const basePartitions: Record<string, number> = Object.fromEntries(passes.map(pass => [pass, 0]));
    let planted = 0;
    const baseDb = createDatabase(path.join(generationDirectory(shared.checkout.repoDir, generation), 'codegraph.db'), { readOnly: true }).db;
    try {
      const seen = new Set<string>();
      for (const read of allDerivedReads(baseDb, 'main')) {
        if (!Object.hasOwn(basePartitions, read.pass) || RESERVED_PARTITIONS.has(read.partition) || NOT_PASS_READS.has(read.boundary)) continue;
        if (read.lookupKind === 'source-order' && read.lookupKey === '') planted++;
        const key = JSON.stringify([read.pass, read.boundary, read.partition]);
        if (seen.has(key)) continue;
        seen.add(key);
        basePartitions[read.pass]!++;
      }
    } finally { baseDb.close(); }
    const checkout = mode === 'forced' ? await secondCheckout(shared, 'forced', generation) : shared.checkout;
    const [file, text] = await addedFile(passes, family);
    writeFiles(checkout.root, { [file]: text });
    const sync = await measuredSync(checkout, generation, mode === 'forced');
    return {
      size, route: routesText(sync), keyed: keyedOnly(sync), refused: sync.refused, wholeGraphCalls: sync.wholeGraphCalls,
      activitySeeks: sync.runs[0]?.synthesis?.activitySeeks, counter: Boolean(sync.runs[0]?.synthesis?.passes),
      evaluations: evaluations(sync, passes, basePartitions), basePartitions, ...(mode === 'planted' ? { planted } : {}),
    };
  } finally {
    undo?.();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

type Family = ReturnType<typeof families>[number];

async function samples(title: string, family: Family, mode: Mode): Promise<{ passes: string[]; samples: Sample[] }> {
  const passes = family.passes;
  if (passes.length === 0) throw new Error(`UNKNOWN: no c3 fixture is all ${familyName(family)}`);
  const measured: Sample[] = [];
  for (const size of SIZES) measured.push(await measure(family.languages, passes, size, mode));
  console.log(`C3_SYNTH_GROWTH ${title} ${JSON.stringify({ passes, samples: measured })}`);
  return { passes, samples: measured };
}

const total = (sample: Sample) => Object.values(sample.evaluations).reduce((sum, count) => sum + count, 0);
const growing = (values: readonly number[]) => values.every((value, i) => i === 0 || value > values[i - 1]!);

const FAMILIES = families();
function familyName(family: Family): string { return family.languages.join('/'); }

test('synthesis growth: every Legion language is in a family of the c3 fixtures', () => {
  // JS/TS, Go, Python and C at least (the task's floor). Families come from the fixtures at run time; an empty or merged set would drop rows.
  const covered = new Set(FAMILIES.flatMap(family => family.languages));
  const uncovered = [...LEGION_LANGUAGES].filter(language => !covered.has(language));
  if (FAMILIES.length < 4 || uncovered.length) throw new Error(`UNKNOWN: families ${JSON.stringify(FAMILIES.map(familyName))}; no family for ${uncovered.join(', ')}`);
});

for (const family of FAMILIES) {
  test.runIf(process.platform === 'linux')(keyedRow(family), async () => {
    const { passes, samples: measured } = await samples(keyedRow(family), family, 'keyed');
    const problems: string[] = [];
    for (const sample of measured) {
      if (!sample.keyed) problems.push(`not keyed at ${sample.size}: ${sample.route}; refused ${sample.refused ?? 'no'}`);
      else if (!sample.counter) problems.push(`counter absent at ${sample.size}: ReplayWork.synthesis.passes`);
      if (sample.wholeGraphCalls !== 0) problems.push(`whole-graph synthesis at ${sample.size}: ${sample.wholeGraphCalls}`);
    }
    if (problems.length === 0) {
      for (const pass of passes) {
        const values = measured.map(sample => sample.evaluations[pass]!);
        if (values.some(value => value !== values[0])) problems.push(`${pass} evaluations grow: ${JSON.stringify(values)}`);
      }
      const seeks = measured.map(sample => sample.activitySeeks);
      if (seeks.some(value => value === undefined)) problems.push(`activity seeks absent: ${JSON.stringify(seeks)}`);
      else if (seeks.at(-1)! > seeks[0]! * ACTIVITY_SEEK_GROWTH) problems.push(`activity seeks grow: ${JSON.stringify(seeks)}`);
    }
    if (problems.length) throw new Error(problems.join('; '));
  }, 900_000);

  test.runIf(process.platform === 'linux')(forcedRow(family), async () => {
    const { samples: measured } = await samples(forcedRow(family), family, 'forced');
    const problems: string[] = [];
    if (measured.some(sample => sample.wholeGraphCalls === 0)) {
      problems.push(`UNKNOWN: a forced replay ran no whole-graph synthesis: ${JSON.stringify(measured.map(sample => sample.wholeGraphCalls))}`);
    }
    const totals = measured.map(total);
    if (!growing(totals)) problems.push(`control did not grow: evaluations ${JSON.stringify(totals)}`);
    if (problems.length) throw new Error(problems.join('; '));
  }, 900_000);

  test.runIf(process.platform === 'linux')(plantedRow(family), async () => {
    const { samples: measured } = await samples(plantedRow(family), family, 'planted');
    const problems: string[] = [];
    if (measured.some(sample => !sample.planted)) problems.push(`UNKNOWN: the planted read is in no base partition: ${JSON.stringify(measured.map(sample => sample.planted))}`);
    for (const sample of measured) {
      if (!sample.keyed) problems.push(`not keyed at ${sample.size}: ${sample.route}; refused ${sample.refused ?? 'no'}`);
    }
    // On the keyed route no whole-graph synthesis runs, so the evaluations are the
    // per-pass counter alone: until C3Activity adds it this control cannot fail
    // for growth, and it says so instead of passing or failing on zeros.
    if (problems.length === 0 && measured.some(sample => !sample.counter)) {
      problems.push(`UNKNOWN: counter absent: ReplayWork.synthesis.passes, so the keyed evaluations read 0 at every size: ${JSON.stringify(measured.map(total))}`);
    }
    const totals = measured.map(total);
    if (problems.length === 0 && !growing(totals)) problems.push(`control did not grow: evaluations ${JSON.stringify(totals)}`);
    if (problems.length) throw new Error(problems.join('; '));
  }, 900_000);
}

// The cFnPtr key is global (`struct.field`, c-fnptr-synthesizer.ts): an added C
// file that registers under a key the background dispatches through changes those
// background partitions, so they must re-run (Job c3-act3-cfn-probe3, UID
// de97929b-3262-44b3-a215-a9b9e015163a). The partitions it joins are read from a
// fresh index of the grown tree: the files at the other end of a cFnPtr edge that
// has an end in the added file, and the added file.
test.runIf(process.platform === 'linux')(JOIN_ROW, async () => {
  const family = FAMILIES.find(candidate => candidate.passes.includes(C_FN_PTR_PASS));
  if (!family) throw new Error(`UNKNOWN: no family holds ${C_FN_PTR_PASS}`);
  const synthesizedBy = C3_PASS_FIXTURES[C_FN_PTR_PASS]!.edge.synthesizedBy;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c3-synth-join-'));
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    const shared = sharedFixture(directory, 'github.com/example/c3-synth-growth-join', background(family.passes, SIZES[0]));
    const { generation } = await baseAndInit(shared);
    const [file, text] = joiningFile(family.passes, family.languages);
    const targetPath = await freshIndex(shared, 'joined', { [file]: text });
    writeFiles(shared.checkout.root, { [file]: text });
    const sync = await measuredSync(shared.checkout, generation);
    const problems: string[] = [];
    if (!keyedOnly(sync)) problems.push(`not keyed: ${routesText(sync)}; refused ${sync.refused ?? 'no'}`);
    if (sync.wholeGraphCalls !== 0) problems.push(`whole-graph synthesis: ${sync.wholeGraphCalls}`);
    const target = createDatabase(targetPath, { readOnly: true }).db;
    let joined: string[] = [];
    try {
      const ends = target.prepare(`SELECT s.file_path AS source, t.file_path AS target FROM main.edges e
          JOIN main.nodes s ON s.id = e.source JOIN main.nodes t ON t.id = e.target
        WHERE e.metadata IS NOT NULL AND json_valid(e.metadata) AND json_extract(e.metadata, '$.synthesizedBy') = ?`)
        .all(synthesizedBy ?? null) as unknown as { source: string; target: string }[];
      joined = [...new Set([file, ...ends.flatMap(end => end.source === file ? [end.target] : end.target === file ? [end.source] : [])])].sort();
      if (sync.refused === undefined) {
        const { connection, status } = openSharedIndex(shared.checkout);
        try {
          if (!connection) throw new Error(`the published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
          compareRows(target, connection.getDb(), 'temp', 'join overlay', { published: true, zero: ['unresolved_refs'] });
        } catch (error) {
          problems.push(`no parity: ${message(error)}`);
        } finally { connection?.close(); }
      }
    } finally { target.close(); }
    if (joined.length < 2) throw new Error(`UNKNOWN: the added file joins no background partition in a fresh index: ${JSON.stringify(joined)}`);
    const evaluated = [...(sync.runs[0]?.synthesis?.passes?.[C_FN_PTR_PASS]?.partitionsEvaluated ?? [])].sort();
    if (JSON.stringify(evaluated) !== JSON.stringify(joined)) {
      problems.push(`${C_FN_PTR_PASS} evaluated ${JSON.stringify(evaluated)}; joined ${JSON.stringify(joined)}`);
    }
    console.log(`C3_SYNTH_GROWTH ${JOIN_ROW} ${JSON.stringify({ joined, evaluated, route: routesText(sync) })}`);
    if (problems.length) throw new Error(problems.join('; '));
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 900_000);
