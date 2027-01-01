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
 *   for a settler adapter, a settler that skips a met partition takes the typed
 *   exit `unsettled-synthesis-partition: <pass>` (the driver's check, per adapter);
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
import { GO_FUNC_FIELD_PASS } from '../src/resolution/go-func-field-synthesizer';
import { IFACE_OVERRIDE_PASS } from '../src/resolution/interface-override-synthesis';
import { REACT_RENDER_PASS } from '../src/resolution/react-render-synthesizer';
import { TIER_PASS } from '../src/resolution/tier-synthesizer';
import * as evaluatorRegistry from '../src/resolution/synthesis-pass-evaluators';
import { RECEIPT_PARTITION, synthPassEvaluators, type SynthPassEvaluator } from '../src/resolution/synthesis-pass-evaluators';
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
  /**
   * The partitions the edit must evaluate (the met partitions plus the candidates,
   * and a settler's growth), or their number where partitions are node IDs.
   */
  readonly evaluated: readonly string[] | number;
  /** The pass's settler drops its first replaced partition: the sync must take `unsettled-synthesis-partition: <pass>`. */
  readonly skipsMet?: true;
}

interface Settler {
  /** The `SYNTH_PASSES` name; its base files are its pass-table fixture's. */
  readonly pass: string;
  /** A partitioner (base stored as a scoped run stores it) or a settler adapter (base capture its own). */
  readonly shape: 'partitioner' | 'settler';
  /** Settler rows that a base build of a partitioned pass must no longer store, by lookup kind. */
  readonly settlerKinds: readonly string[];
  readonly cases: readonly SettlerCase[];
  /** A meeting edit for the growth row, with the partitions it evaluates at every size. */
  readonly growth: SettlerCase;
}

const SETTLERS: readonly Settler[] = [
  {
    pass: FIELD_CHANNEL_PASS,
    shape: 'partitioner',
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
  {
    // Partitions are class node IDs: the cases name how many.
    pass: REACT_RENDER_PASS,
    shape: 'settler',
    settlerKinds: [],
    cases: [
      {
        title: 'a deleted render is met through its class partition',
        edit: { 'src/Counter.tsx': "import React from 'react';\nexport class Counter extends React.Component {\n  increment() { this.setState({ n: 1 }); }\n}\n" },
        evaluated: 1,
      },
      {
        // Switch is a new class: no stored read meets it, so only the settler's
        // candidates (a changed class node) can select it.
        title: 'a setState caller that moves to a new class re-runs the old class and the new one',
        edit: {
          'src/Counter.tsx': "import React from 'react';\nexport class Counter extends React.Component {\n  render() { return <div />; }\n}\n",
          'src/Switch.tsx': "import React from 'react';\nexport class Switch extends React.Component {\n" +
            "  increment() { this.setState({ n: 1 }); }\n  render() { return <b />; }\n}\n",
        },
        evaluated: 2,
      },
      {
        title: 'a settler that skips a met partition takes the typed exit',
        edit: { 'src/Counter.tsx': "import React from 'react';\nexport class Counter extends React.Component {\n  increment() { this.setState({ n: 2 }); }\n  render() { return <div />; }\n}\n" },
        evaluated: 1,
        skipsMet: true,
      },
    ],
    growth: {
      title: 'a deleted render',
      edit: { 'src/Counter.tsx': "import React from 'react';\nexport class Counter extends React.Component {\n  increment() { this.setState({ n: 1 }); }\n}\n" },
      evaluated: 1,
    },
  },
  {
    // Partitions are owner (class) node IDs: the cases name how many.
    pass: IFACE_OVERRIDE_PASS,
    shape: 'settler',
    settlerKinds: [],
    cases: [
      {
        title: 'a deleted override is met through its owner partition',
        edit: { 'src/pdf-exporter.ts': "import type { Exporter } from './exporter';\nexport class PdfExporter implements Exporter {\n}\n" },
        evaluated: 1,
      },
      {
        title: 'an override that moves to a new class re-runs the old owner and the new one',
        edit: {
          'src/pdf-exporter.ts': "import type { Exporter } from './exporter';\nexport class PdfExporter implements Exporter {\n}\n",
          'src/csv-exporter.ts': "import type { Exporter } from './exporter';\nexport class CsvExporter implements Exporter {\n  exportReport(data: string): string {\n    return data;\n  }\n}\n",
        },
        evaluated: 2,
      },
      {
        title: 'a settler that skips a met partition takes the typed exit',
        edit: C3_PASS_FIXTURES[IFACE_OVERRIDE_PASS]!.meetingEdit,
        evaluated: 1,
        skipsMet: true,
      },
    ],
    growth: {
      title: 'a deleted override',
      edit: { 'src/pdf-exporter.ts': "import type { Exporter } from './exporter';\nexport class PdfExporter implements Exporter {\n}\n" },
      evaluated: 1,
    },
  },
  {
    // Partitions span three boundaries: files, tier facts (JSON[file, kind,
    // ordinal]) and groups (one per HTTP method and path). The cases name how many.
    pass: TIER_PASS,
    shape: 'settler',
    settlerKinds: [],
    cases: [
      {
        // The client file, its one fact, and the fact's group.
        title: 'a deleted fetch is met through its file partition',
        edit: { 'src/client.js': "async function loadUsers () { return [] }\nmodule.exports = { loadUsers }\n" },
        evaluated: 3,
      },
      {
        // Both files, the old fact and the new one, and their one group.
        title: 'a fetch that moves to a new file re-runs both files and its group',
        edit: {
          'src/client.js': "async function loadUsers () { return [] }\nmodule.exports = { loadUsers }\n",
          'src/users.js': "async function fetchUsers () { return fetch('/api/users') }\nmodule.exports = { fetchUsers }\n",
        },
        evaluated: 5,
      },
      {
        title: 'a settler that skips a met partition takes the typed exit',
        edit: C3_PASS_FIXTURES[TIER_PASS]!.meetingEdit,
        evaluated: 0,
        skipsMet: true,
      },
    ],
    // Every background copy's loadUsers joins the one /api/users group: the group is
    // one partition at every size.
    growth: {
      title: 'a deleted fetch',
      edit: { 'src/client.js': "async function loadUsers () { return [] }\nmodule.exports = { loadUsers }\n" },
      evaluated: 3,
    },
  },  {
    // Partitions span boundaries: files (FILE and SELECTOR share the path), struct
    // owners (TYPE and LITERAL share the node ID), channels, and Go directories
    // (the first indexed Go file of each). The cases name how many distinct keys.
    pass: GO_FUNC_FIELD_PASS,
    shape: 'settler',
    settlerKinds: [],
    cases: [
      {
        // job.go, the Job struct, and its fn channel.
        title: 'a deleted func-field assignment is met through its file and owner partitions',
        edit: { 'job.go': "package runs\n\ntype Job struct{ fn func() int }\n\nfunc Handler() int { return 1 }\nfunc Fallback() int { return 2 }\nfunc newJob() *Job { return &Job{} }\nfunc (j *Job) Run() int { return j.fn() }\n" },
        evaluated: 3,
      },
      {
        // Both files, the Job struct, its fn channel (the literal's site moved), and
        // directory '.' (factory.go is now its first Go file).
        title: 'a func-field literal that moves to a new file re-runs both files, its owner and its channel',
        edit: {
          'job.go': "package runs\n\ntype Job struct{ fn func() int }\n\nfunc Handler() int { return 1 }\nfunc Fallback() int { return 2 }\nfunc (j *Job) Run() int { return j.fn() }\n",
          'factory.go': 'package runs\n\nfunc newJob() *Job { return &Job{fn: Handler} }\n',
        },
        evaluated: 5,
      },
      {
        title: 'a settler that skips a met partition takes the typed exit',
        edit: C3_PASS_FIXTURES[GO_FUNC_FIELD_PASS]!.meetingEdit,
        evaluated: 0,
        skipsMet: true,
      },
    ],
    growth: {
      title: 'a deleted func-field assignment',
      edit: { 'job.go': "package runs\n\ntype Job struct{ fn func() int }\n\nfunc Handler() int { return 1 }\nfunc Fallback() int { return 2 }\nfunc newJob() *Job { return &Job{} }\nfunc (j *Job) Run() int { return j.fn() }\n" },
      evaluated: 3,
    },
  },
];

/** The registry with `pass`'s settler dropping the first met partition it replaced (a settler that shrinks its selection). */
function skippingRegistry(pass: string): readonly SynthPassEvaluator[] {
  return evaluatorRegistry.synthPassEvaluators().map(evaluator => {
    const settler = evaluator.settler;
    if (evaluator.pass !== pass || !settler) return evaluator;
    return { ...evaluator, settler: { ...settler, async settle(input) {
      const settled = await settler.settle(input);
      const skipped = settled.derivedPartitions.findIndex(update => input.met.get(update.boundary)?.has(update.partition));
      if (skipped < 0) throw new Error(`the ${pass} settler replaced no met partition`);
      return { ...settled, derivedPartitions: settled.derivedPartitions.filter((_, i) => i !== skipped) };
    } } };
  });
}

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
      const skipping = item.skipsMet ? skippingRegistry(settler.pass) : undefined;
      const spy = skipping ? vi.spyOn(evaluatorRegistry, 'synthPassEvaluators').mockReturnValue(skipping) : undefined;
      let sync: MeasuredSync;
      try {
        sync = await measuredSync(checkout, generation);
      } finally { spy?.mockRestore(); }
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

/** Keyed, no whole-graph synthesis, and the pass evaluated exactly `wanted` (or that many partitions), in one call. */
function checkScoped(pass: string, sync: MeasuredSync, wanted: readonly string[] | number): string[] {
  const problems: string[] = [];
  if (!keyedOnly(sync)) {
    problems.push(`not keyed: routes ${routesText(sync)}; refused ${sync.refused ?? 'no'}`);
    return problems;
  }
  if (sync.wholeGraphCalls !== 0) problems.push(`whole-graph synthesis calls ${sync.wholeGraphCalls}`);
  const work = passWork(sync, pass);
  const evaluated = [...work.partitionsEvaluated ?? []].sort();
  const selected = [...work.partitionsSelected ?? []].sort();
  const count = typeof wanted === 'number' ? wanted : wanted.length;
  if (typeof wanted === 'number' ? evaluated.length !== wanted : JSON.stringify(evaluated) !== JSON.stringify([...wanted].sort())) {
    problems.push(`evaluated ${JSON.stringify(evaluated)}, wanted ${JSON.stringify(typeof wanted === 'number' ? wanted : [...wanted].sort())}`);
  }
  if (JSON.stringify(evaluated) !== JSON.stringify(selected)) problems.push(`evaluated ${JSON.stringify(evaluated)} is not the selected ${JSON.stringify(selected)}`);
  if ((work.evaluatorCalls ?? 0) !== (count ? 1 : 0)) problems.push(`evaluator calls ${work.evaluatorCalls ?? 'absent'}`);
  return problems;
}

for (const settler of SETTLERS) {
  test.runIf(process.platform === 'linux')(`${settler.pass}: the registry evaluator is ${settler.shape === 'settler' ? 'a settler adapter, and the base keeps the pass\'s own capture' : 'a partitioner, and the base stores the pass as a scoped run does'}`, async () => {
    const evaluator = synthPassEvaluators().find(candidate => candidate.pass === settler.pass);
    if (!evaluator) throw new Error(`UNKNOWN: no registry evaluator for ${settler.pass}`);
    const run = await settlerRun(settler);
    const problems: string[] = [];
    if (settler.shape === 'settler') {
      if (!evaluator.settler || evaluator.partitioner) problems.push('the registry evaluator is not a settler adapter');
      if (!run.base.some(read => read.partition !== RECEIPT_PARTITION)) problems.push('the base stores no partition of the pass');
      if (problems.length) throw new Error(problems.join('; '));
      return;
    }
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
      if (item.skipsMet) {
        const reason = `unsettled-synthesis-partition: ${settler.pass}`;
        const run0 = measured.sync.runs[0];
        if (run0?.route !== 'fallback' || run0.reason !== reason) throw new Error(`wanted fallback ${reason}; routes ${routesText(measured.sync)}; refused ${measured.sync.refused ?? 'no'}`);
        return;
      }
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
