/**
 * Gate reads (INFRA-6812 R9, PR c3, D6; design `c3lead.PAf0Bj/design.md`
 * section 3.1 "Gates become reads", section 5 row "Gate reads", risk 7.8).
 *
 * Once a pass's activity comes from its captured reads, a pass its gate left out
 * of the base build must still become active when an edit adds the first file of
 * its gate language: its gate records `('language-kind', [language, 'file'])`
 * reads, and the selection touches that address for the new file's `file` node.
 * Two kinds of row:
 * - per registry pass whose gate is off for the base (only a Python file): add
 *   the first file of a language that turns the gate on, over a base that holds
 *   the gate's other languages (a compound gate), and the pass must be active:
 *   the sync refuses naming it; or it falls back for another reason, runs
 *   `synthesizeCallbackEdges` over the whole graph (the pass runs there) and
 *   publishes a graph equal to a fresh index; or it stays keyed with
 *   `replayWork.synthesis.passes[P].active` and that parity. A keyed sync that
 *   leaves the pass inactive fails.
 * - every indexed file has a `file` node whose language is the file's language,
 *   so the languages `synthesizeCallbackEdges` reads
 *   (`QueryBuilder.getDistinctFileLanguages`, over `files`) are the languages of
 *   file nodes an edit changes.
 * Languages come from the gates at run time (a recording `has`), each file from
 * the large-file benchmark's shapes or the pass fixtures (c3 and tail), and its
 * language from `detectLanguage`; nothing here lists a language or a pass.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';
import { more } from '../scripts/benchmarks/large-files/kernel-shapes.mjs';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import { QueryBuilder } from '../src/db/queries';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import { detectLanguage, EXTENSION_MAP } from '../src/extraction/grammars';
import { SYNTH_PASSES, type SynthPassDef } from '../src/resolution/callback-synthesizer';
import { openSharedIndex } from '../src/shared/store';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';
import { C3_PASS_FIXTURES, LEGION_LANGUAGES } from './shared-synthesis-pass-fixtures';
import { TAIL_PASS_FIXTURES } from './shared-synthesis-pass-fixtures-tail';
import {
  baseAndInit, freshIndex, keyedOnly, measuredSync, message, routesText, sharedFixture, UNRELATED_FILE, UNRELATED_TEXT,
  writeFiles, type Files,
} from './shared-synthesis-pass-harness';

const FILE_NODE_ROW = 'gate reads: every indexed file has a file node of the language getDistinctFileLanguages reports';
const passRow = (pass: string) => `gate reads: adding the first file of ${pass}'s gate language makes ${pass} active`;

// Expected-red table (INFRA-6812 R9 repair plan, section 1): every pattern is the
// failure seen in Jobs c3-tab3-mark6 and c3-tab3-mark7. The passes below stay keyed when their first
// language arrives, and their activity is readable only from
// ReplayWork.synthesis.passes, which C3Activity adds (c3), whichever PR owns the
// pass. Rows green at this head, each with its reason: the sync refuses the pass
// by name (active, no partitioner yet), or it falls back with whole-graph
// synthesis and parity (changed-post-extract-scope: the first file of the
// language changes the post-extract scope); the file-node row (every indexed
// file has one file node of its language); the gated-set row.
const KEYED_ON_ARRIVAL = ['tierEdges', 'testRequestEdges', 'jsxEdges', 'rnEventEdgesList', 'rnXPlatEdges', 'thunkEdges', 'constAliasEdges', 'rtkEdges', 'piniaEdges', 'vuexEdges', 'laravelEdges', 'cFnPtrEdges', 'expoRouterReturnEdges', 'nextLinkEdges', 'nextProxyEdges', 'reactRouterLinkEdges', 'tanstackLinkEdges', 'vueRouterLinkEdges', 'angularTemplateEdges'];
const EXPECTED_RED: ExpectedRedTable = Object.fromEntries(KEYED_ON_ARRIVAL.map(pass => [passRow(pass), {
  pr: 'c3',
  reason: /^counter absent: ReplayWork\.synthesis\.passes \(keyed; base \[[^\]]*\], added \w+; routes \[\{"route":"keyed"\}\]; refused no; parity equal\)$/,
}]));
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

const BASE_LANGUAGE = detectLanguage(UNRELATED_FILE, UNRELATED_TEXT);

/** Every language a gate asks about, whatever the answers (a recording `has`, once answering no and once yes). */
function gateLanguages(pass: Pick<SynthPassDef, 'gate'>): string[] {
  const asked = new Set<string>();
  for (const answer of [false, true]) pass.gate((...ls: string[]) => { for (const l of ls) asked.add(l); return answer; });
  return [...asked].sort();
}

const holds = (pass: Pick<SynthPassDef, 'gate'>, languages: ReadonlySet<string>) => pass.gate((...ls: string[]) => ls.some(l => languages.has(l)));

/**
 * The languages to put in the base and the one language the edit adds, for a pass
 * whose gate is off with only the base language: of the languages that turn it on
 * alone, a Legion language first (what the Legion workload adds), then the one
 * that turns on the fewest other gated-off passes, then sorted order; else the
 * first pair. Undefined when the gate is on for the base already or no pair turns
 * it on.
 */
function gatePlan(pass: SynthPassDef): { base: string[]; added: string } | undefined {
  const start = new Set([BASE_LANGUAGE]);
  if (holds(pass, start)) return undefined;
  const languages = gateLanguages(pass).filter(l => l !== BASE_LANGUAGE);
  const others = (added: string) => GATED.filter(other => other !== pass && holds(other, new Set([...start, added]))).length;
  const alone = languages.filter(added => holds(pass, new Set([...start, added])))
    .map(added => ({ added, others: others(added) }))
    .sort((a, b) => Number(LEGION_LANGUAGES.has(b.added)) - Number(LEGION_LANGUAGES.has(a.added)) || a.others - b.others || a.added.localeCompare(b.added));
  if (alone.length) return { base: [], added: alone[0]!.added };
  for (const first of languages) {
    for (const added of languages) {
      if (added !== first && holds(pass, new Set([...start, first, added])) && !holds(pass, new Set([...start, first]))) return { base: [first], added };
    }
  }
  return undefined;
}

type Shapes = Record<string, Record<string, () => string>>;
const SHAPES = more((unit: (i: number) => string, head = '', tail = '') => head + unit(0) + tail, 0) as Shapes;

/**
 * One file of `language`: the benchmark's mixed shape (plain code that turns on no
 * framework, so the first file of a language does not change the post-extract
 * scope and force the fallback), else the first fixture file of it (registry
 * order, then path).
 */
function fileOf(language: string): [string, string] | undefined {
  const shape = SHAPES[language]?.mixed;
  const extension = Object.entries(EXTENSION_MAP).find(([, value]) => value === language)?.[0];
  if (shape && extension) {
    const file = `gate/shape/first${extension}`;
    const text = shape();
    if (detectLanguage(file, text) === language) return [file, text];
  }
  const fixtures = { ...TAIL_PASS_FIXTURES, ...C3_PASS_FIXTURES };
  for (const { name } of SYNTH_PASSES) {
    const fixture = fixtures[name];
    if (!fixture) continue;
    for (const file of Object.keys(fixture.files).sort()) {
      if (detectLanguage(file, fixture.files[file]) === language) return [`gate/${name}/${file}`, fixture.files[file]!];
    }
  }
  return undefined;
}

interface GateRun {
  readonly routes: string;
  readonly keyed: boolean;
  readonly reason?: string;
  readonly refused?: string;
  readonly passes?: Readonly<Record<string, { active?: boolean }>>;
  readonly wholeGraphCalls: number;
  readonly parity: string;
}

const gateRuns = new Map<string, Promise<GateRun>>();

/** Base of the base language plus `base` languages' files, then an edit that adds the first file of `added`. */
function gateRun(base: readonly string[], added: string): Promise<GateRun> {
  const key = JSON.stringify([base, added]);
  let run = gateRuns.get(key);
  if (!run) gateRuns.set(key, run = measureGate(base, added));
  return run;
}

async function measureGate(base: readonly string[], added: string): Promise<GateRun> {
  const files: Record<string, string> = { [UNRELATED_FILE]: UNRELATED_TEXT };
  for (const language of base) {
    const file = fileOf(language);
    if (!file) throw new Error(`UNKNOWN: no fixture file or shape of language ${language}`);
    files[file[0]] = file[1];
  }
  const addedFile = fileOf(added);
  if (!addedFile) throw new Error(`UNKNOWN: no fixture file or shape of language ${added}`);
  const edit: Files = { [addedFile[0]]: addedFile[1] };
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c3-gate-reads-'));
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    const shared = sharedFixture(directory, `github.com/example/c3-gate-${[...base, added].join('-')}`, files);
    const targetPath = await freshIndex(shared, 'target', edit);
    const { generation } = await baseAndInit(shared);
    writeFiles(shared.root, edit);
    const sync = await measuredSync(shared.checkout, generation);
    let parity = 'not compared';
    if (sync.refused === undefined) {
      const target = createDatabase(targetPath, { readOnly: true }).db;
      const { connection, status } = openSharedIndex(shared.checkout);
      try {
        if (!connection) throw new Error(`the published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
        compareRows(target, connection.getDb(), 'temp', `gate ${added} overlay`, { published: true, zero: ['unresolved_refs'] });
        parity = 'equal';
      } catch (error) {
        parity = `differs: ${message(error)}`;
      } finally {
        connection?.close();
        target.close();
      }
    }
    return { routes: routesText(sync), keyed: keyedOnly(sync), reason: sync.runs[0]?.reason, refused: sync.refused,
      passes: sync.runs[0]?.synthesis?.passes, wholeGraphCalls: sync.wholeGraphCalls, parity };
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

const GATED = SYNTH_PASSES.filter(pass => !holds(pass, new Set([BASE_LANGUAGE])));

test('gate reads: some registry pass is gated off on a base of the base language alone', () => {
  // The rows below come from this set; an empty one would pass every row by having none.
  if (GATED.length === 0) throw new Error(`UNKNOWN: every gate holds with only ${BASE_LANGUAGE}`);
});

for (const pass of GATED) {
  test.runIf(process.platform === 'linux')(passRow(pass.name), async () => {
    const plan = gatePlan(pass);
    if (!plan) throw new Error(`UNKNOWN: no one or two languages turn on the gate of ${pass.name} (asks ${gateLanguages(pass).join(', ')})`);
    const run = await gateRun(plan.base, plan.added);
    const named = (run.reason ?? '').startsWith('unproved-synthesis-passes: ') &&
      run.reason!.slice('unproved-synthesis-passes: '.length).split(', ').includes(pass.name);
    if (run.refused === undefined && !run.keyed && named) return; // active: the sync refuses it by name
    const where = `base ${JSON.stringify([BASE_LANGUAGE, ...plan.base])}, added ${plan.added}; routes ${run.routes}; refused ${run.refused ?? 'no'}`;
    if (run.refused !== undefined) throw new Error(`${pass.name}: the sync failed: ${where}`);
    if (!run.keyed) {
      // Any other fallback runs synthesizeCallbackEdges over the whole graph with
      // the new language present, so the pass runs there: it needs that call and a
      // published graph equal to a fresh index. Only the keyed route can leave the
      // pass inactive, which the counter below checks.
      if (run.wholeGraphCalls > 0 && run.parity === 'equal') return;
      throw new Error(`${pass.name} fell back without whole-graph synthesis or parity: calls ${run.wholeGraphCalls}; ${where}; parity ${run.parity}`);
    }
    if (!run.passes) throw new Error(`counter absent: ReplayWork.synthesis.passes (keyed; ${where}; parity ${run.parity})`);
    if (run.passes[pass.name]?.active !== true || run.parity !== 'equal') {
      throw new Error(`${pass.name} inactive or no parity: active ${String(run.passes[pass.name]?.active)}; ${where}; parity ${run.parity}`);
    }
  }, 300_000);
}

test.runIf(process.platform === 'linux')(FILE_NODE_ROW, async () => {
  // Every fixture file (each pass's tree under its own directory) plus one shape per
  // gate language: the languages an edit can add.
  const files: Record<string, string> = { [UNRELATED_FILE]: UNRELATED_TEXT };
  for (const [name, fixture] of Object.entries({ ...TAIL_PASS_FIXTURES, ...C3_PASS_FIXTURES })) {
    for (const [file, text] of Object.entries(fixture.files)) files[`all/${name}/${file}`] = text;
  }
  for (const language of new Set(SYNTH_PASSES.flatMap(gateLanguages))) {
    const file = fileOf(language);
    if (file) files[file[0]] = file[1];
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c3-file-nodes-'));
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    const shared = sharedFixture(directory, 'github.com/example/c3-gate-file-nodes', files);
    const db = createDatabase(await freshIndex(shared, 'all', {}), { readOnly: true }).db;
    try {
      const indexed = db.prepare('SELECT path, language FROM main.files ORDER BY path').all() as Array<{ path: string; language: string }>;
      if (indexed.length < 2) throw new Error(`UNKNOWN: the fresh index holds ${indexed.length} files`);
      const fileNodes = new Map<string, string[]>();
      for (const row of db.prepare("SELECT file_path, language FROM main.nodes WHERE kind = 'file'").all() as Array<{ file_path: string; language: string }>) {
        (fileNodes.get(row.file_path) ?? fileNodes.set(row.file_path, []).get(row.file_path)!).push(row.language);
      }
      const problems = indexed.filter(row => JSON.stringify(fileNodes.get(row.path) ?? []) !== JSON.stringify([row.language]))
        .map(row => `${row.path} (${row.language}): file nodes ${JSON.stringify(fileNodes.get(row.path) ?? [])}`);
      const reported = [...new QueryBuilder(db).getDistinctFileLanguages()].sort();
      const ofNodes = [...new Set(indexed.filter(row => fileNodes.has(row.path)).flatMap(row => fileNodes.get(row.path)!))].sort();
      if (JSON.stringify(reported) !== JSON.stringify(ofNodes)) problems.push(`getDistinctFileLanguages ${JSON.stringify(reported)}, file-node languages ${JSON.stringify(ofNodes)}`);
      if (problems.length) throw new Error(`files without a file node of their language: ${problems.join('; ')}`);
    } finally { db.close(); }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 300_000);
