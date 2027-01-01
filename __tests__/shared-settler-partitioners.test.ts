/**
 * The scoped settlers of C3Settle2's group as partitioners on the evaluator
 * registry (INFRA-6812 R9, PR c3, D6, task-c3activity item 6; design 3.5
 * "Existing settlers"). For each converted pass:
 * - registry: the pass's registry evaluator has a `partitioner` and stores its
 *   reads under the pass's own boundary; the base build stores the pass as a
 *   scoped run stores it (`partitionerCapture`): one `SYNTH_PASS_PAIR_KIND` row per
 *   partition and proposed pair, no settler receipt row in `RECEIPT_PARTITION`, and
 *   no settler pair row;
 * - each case: an edit of the shared fixture, synced in its own checkout of one
 *   base, stays keyed, evaluates exactly the partitions the case names (the met
 *   partitions plus `candidates`), runs no whole-graph synthesis, and the
 *   published overlay equals a fresh index of the edited tree. The cases are the
 *   defects a partitioner can have: a deleted item (met through its own reads),
 *   an item that moves to another partition (the new one named by `candidates`);
 * - growth: one edit with 2, 4 and 8 copies of the fixture in the background
 *   evaluates the same partitions at every size.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import { FIELD_CHANNEL_PASS } from '../src/resolution/field-channel-synthesizer';
import { RECEIPT_PARTITION, synthPassEvaluators } from '../src/resolution/synthesis-pass-evaluators';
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

interface SettlerCase {
  readonly title: string;
  readonly edit: Files;
  /** The partitions the edit must evaluate: its met partitions plus the partitioner's candidates. */
  readonly evaluated: readonly string[];
}

interface Settler {
  /** The `SYNTH_PASSES` name; its base files are its pass-table fixture's. */
  readonly pass: string;
  /** Settler rows that a base build of the pass must no longer store, by lookup kind. */
  readonly settlerKinds: readonly string[];
  readonly cases: readonly SettlerCase[];
  /** A meeting edit for the growth row, with the partitions it evaluates at every size. */
  readonly growth: SettlerCase;
}

const SETTLERS: readonly Settler[] = [
  {
    pass: FIELD_CHANNEL_PASS,
    settlerKinds: ['proposal-pair', 'complete'],
    cases: [
      {
        title: 'a deleted dispatcher is met through its own reads',
        edit: { 'bus.ts': 'export class Bus {\n  listeners = new Set<Function>();\n  listen(cb: Function) { this.listeners.add(cb); }\n}\n' },
        evaluated: ['bus.ts'],
      },
      {
        title: 'a channel that moves to another file re-runs the old partition and the new one',
        edit: {
          'bus.ts': 'export class Bus {\n  size = 0;\n}\n',
          'radio.ts': 'export class Radio {\n  listeners = new Set<Function>();\n  listen(cb: Function) { this.listeners.add(cb); }\n' +
            '  fire() { this.listeners.forEach(l => l()); }\n  tune() { this.listen(this.onSignal); }\n  onSignal() {}\n}\n',
        },
        evaluated: ['bus.ts', 'radio.ts'],
      },
    ],
    // Not the meeting edit: a changed call site touches the incoming calls of every
    // method of its name, so each background copy's Store::subscribe partition is
    // met (Job c3-set2-red1: [3,5,9] partitions at 2, 4, 8, with the legacy settler
    // too). That is the touched set's name breadth, not the partitioner's selection.
    growth: {
      title: 'a deleted dispatcher',
      edit: { 'bus.ts': 'export class Bus {\n  listeners = new Set<Function>();\n  listen(cb: Function) { this.listeners.add(cb); }\n}\n' },
      evaluated: ['bus.ts'],
    },
  },
];

const SIZES = [2, 4, 8] as const;

interface CaseRun {
  readonly sync: MeasuredSync;
  readonly parity: string;
}

interface SettlerRun {
  readonly base: DerivedRead[];
  readonly cases: ReadonlyMap<string, CaseRun>;
}

const runs = new Map<string, Promise<SettlerRun>>();

function settlerRun(settler: Settler): Promise<SettlerRun> {
  let run = runs.get(settler.pass);
  if (!run) runs.set(settler.pass, run = measureSettler(settler));
  return run;
}

function fixtureOf(pass: string) {
  const fixture = C3_PASS_FIXTURES[pass];
  if (!fixture) throw new Error(`UNKNOWN: no pass-table fixture for ${pass}`);
  return fixture;
}

/** One base of the pass's fixture; each case in its own checkout, with a fresh index of its edited tree. */
async function measureSettler(settler: Settler): Promise<SettlerRun> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-settler-partitioners-'));
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    const shared = sharedFixture(directory, `github.com/example/settler-${settler.pass.toLowerCase()}`, fixtureFiles(fixtureOf(settler.pass)));
    const targets = new Map<string, string>();
    for (const [i, item] of settler.cases.entries()) targets.set(item.title, await freshIndex(shared, `target-${i}`, item.edit));
    const { generation } = await baseAndInit(shared);
    const baseDb = createDatabase(path.join(generationDirectory(shared.checkout.repoDir, generation), 'codegraph.db'), { readOnly: true }).db;
    let base: DerivedRead[];
    try {
      base = allDerivedReads(baseDb, 'main').filter(read => read.pass === settler.pass);
    } finally { baseDb.close(); }
    const cases = new Map<string, CaseRun>();
    for (const [i, item] of settler.cases.entries()) {
      const checkout = await secondCheckout(shared, `case-${i}`, generation);
      writeFiles(checkout.root, item.edit);
      const sync = await measuredSync(checkout, generation);
      let parity = 'not compared';
      if (sync.refused === undefined) {
        const target = createDatabase(targets.get(item.title)!, { readOnly: true }).db;
        const { connection, status } = openSharedIndex(checkout);
        try {
          if (!connection) throw new Error(`the published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
          compareRows(target, connection.getDb(), 'temp', `${settler.pass} ${item.title}`, { published: true, zero: ['unresolved_refs'] });
          parity = 'equal';
        } catch (error) {
          parity = `differs: ${message(error)}`;
        } finally {
          connection?.close();
          target.close();
        }
      }
      cases.set(item.title, { sync, parity });
    }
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

/** Keyed, no whole-graph synthesis, and the pass evaluated exactly `wanted`, each once. */
function checkScoped(pass: string, sync: MeasuredSync, wanted: readonly string[]): string[] {
  const problems: string[] = [];
  if (!keyedOnly(sync)) {
    problems.push(`not keyed: routes ${routesText(sync)}; refused ${sync.refused ?? 'no'}`);
    return problems;
  }
  if (sync.wholeGraphCalls !== 0) problems.push(`whole-graph synthesis calls ${sync.wholeGraphCalls}`);
  const work = passWork(sync, pass);
  const evaluated = [...work.partitionsEvaluated ?? []].sort();
  const selected = [...work.partitionsSelected ?? []].sort();
  if (JSON.stringify(evaluated) !== JSON.stringify([...wanted].sort())) problems.push(`evaluated ${JSON.stringify(evaluated)}, wanted ${JSON.stringify([...wanted].sort())}`);
  if (JSON.stringify(evaluated) !== JSON.stringify(selected)) problems.push(`evaluated ${JSON.stringify(evaluated)} is not the selected ${JSON.stringify(selected)}`);
  if ((work.evaluatorCalls ?? 0) !== (wanted.length ? 1 : 0)) problems.push(`evaluator calls ${work.evaluatorCalls ?? 'absent'}`);
  return problems;
}

for (const settler of SETTLERS) {
  test.runIf(process.platform === 'linux')(`${settler.pass}: the registry evaluator is a partitioner, and the base stores the pass as a scoped run does`, async () => {
    const evaluator = synthPassEvaluators().find(candidate => candidate.pass === settler.pass);
    if (!evaluator) throw new Error(`UNKNOWN: no registry evaluator for ${settler.pass}`);
    const run = await settlerRun(settler);
    const problems: string[] = [];
    if (!evaluator.partitioner) problems.push('the registry evaluator has no partitioner');
    const own = run.base.filter(read => read.boundary === evaluator.boundary);
    if (own.length === 0) problems.push(`no base read under the evaluator's boundary ${evaluator.boundary}`);
    if (!own.some(read => read.lookupKind === SYNTH_PASS_PAIR_KIND)) problems.push(`no ${SYNTH_PASS_PAIR_KIND} row in the base`);
    const settlerRows = own.filter(read => settler.settlerKinds.includes(read.lookupKind) ||
      (read.partition === RECEIPT_PARTITION && read.boundary !== 'synthesis-pass-v1'));
    if (settlerRows.length) problems.push(`settler rows in the base: ${JSON.stringify(settlerRows.map(read => [read.partition, read.lookupKind, read.lookupKey]))}`);
    if (problems.length) throw new Error(problems.join('; '));
  }, 600_000);

  for (const item of settler.cases) {
    test.runIf(process.platform === 'linux')(`${settler.pass}: ${item.title}: keyed, the named partitions, parity with a fresh index`, async () => {
      const run = await settlerRun(settler);
      const measured = run.cases.get(item.title);
      if (!measured) throw new Error(`UNKNOWN: the case ${item.title} did not run`);
      const problems = checkScoped(settler.pass, measured.sync, item.evaluated);
      if (measured.parity !== 'equal') problems.push(`parity ${measured.parity}`);
      if (problems.length) throw new Error(problems.join('; '));
    }, 600_000);
  }

  test.runIf(process.platform === 'linux')(`${settler.pass}: growth: ${settler.growth.title} with a growing background evaluates the same partitions`, async () => {
    const problems: string[] = [];
    const seen: string[][] = [];
    for (const size of SIZES) {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-settler-growth-'));
      vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
      try {
        const files: Files = { ...fixtureFiles(fixtureOf(settler.pass)) };
        const own = fixtureOf(settler.pass).files;
        for (let copy = 0; copy < size; copy++) {
          for (const [file, text] of Object.entries(own)) files[`zz_background_${copy}/${file}`] = text;
        }
        const shared = sharedFixture(directory, `github.com/example/settler-growth-${settler.pass.toLowerCase()}-${size}`, files);
        const { generation } = await baseAndInit(shared);
        const checkout = await secondCheckout(shared, 'grow', generation);
        writeFiles(checkout.root, settler.growth.edit);
        const sync = await measuredSync(checkout, generation);
        for (const problem of checkScoped(settler.pass, sync, settler.growth.evaluated)) problems.push(`at ${size}: ${problem}`);
        if (keyedOnly(sync)) seen.push([...passWork(sync, settler.pass).partitionsEvaluated ?? []]);
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }
    console.log(`C3_SETTLER_GROWTH ${settler.pass} ${JSON.stringify(seen)}`);
    if (problems.length) throw new Error(problems.join('; '));
  }, 900_000);
}
